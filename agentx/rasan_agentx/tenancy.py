"""tenancy — الخدمة متعددة المستأجرين (البند 3 من الموجة الثالثة —
نمط AgentScope 2.0).

العقد المقفل:
- **عزل مطلق لا عزل منطقي**: كل مستأجر جسر كامل مستقل — ذاكرة لكل
  مستخدم، ومجلدات مشاريع وPDF وسجلات دوام تحت مجلد المستأجر — لا
  حالة مشتركة بين مستأجرين حتى لو تطابق معرف المستخدم.
- **التسجيل الصريح**: مستأجر غير مسجل يُرفض برسالة تصلح المسار تحمل
  المسجلين؛ ومعرف مكرر يُرفض عند التسجيل.
- **حصة معلنة لكل مستأجر**: سقف رسائل معلن (افتراضي 50) — تجاوزه يُرد
  معلناً بلا تشغيل وكيل، والرسائل المرفوضة لا تستهلك الحصة.
- **الحالة قابلة للتصدير والاستعادة**: seq والجلسات لكل مستأجر في
  مظروف واحد بمخطط — لا حالة سحرية في الخدمة.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

from rasan_agentx.rasan_bridge import RasanBridge, Reply

TENANT_STATE_SCHEMA = "rasan-tenant-state/1"


@dataclass
class TenantHandle:
    """مستأجر واحد: هوية + جسر معزول + حصة معلنة."""
    tenant_id: str
    name: str
    bridge: RasanBridge
    max_messages: int = 50
    used: int = 0
    rejected: int = 0


class TenantService:
    """خدمة موحدة تضيف فوق الجسور المعزولة: تسجيل، توجيه، حصص، حالة."""

    def __init__(self, root_dir: Optional[str] = None,
                 default_quota: int = 50) -> None:
        self.root = Path(root_dir or "rasan_tenants_data")
        self.default_quota = max(1, int(default_quota))
        self._tenants: Dict[str, TenantHandle] = {}
        # عداد رفض المستأجرين غير المسجلين — موظف في service_stats
        # وحالة الخدمة (كان عداءً ميتاً بلا قارئ)
        self.unknown_tenant_rejected = 0

    # ------------------------------------------------------- التسجيل
    def register_tenant(self, tenant_id: str, name: str = "",
                        max_messages: Optional[int] = None) -> None:
        if tenant_id in self._tenants:
            raise ValueError(
                f"المستأجر '{tenant_id}' مسجل مسبقاً — معرف لكل مستأجر "
                f"بلا إعادة تسجيل")
        base = self.root / tenant_id
        bridge = RasanBridge(
            projects_dir=str(base / "projects"),
            pdf_dir=str(base / "pdf"),
            search_provider="local",
            journals_dir=str(base / "journals"),
            # عقود طبقة النشر (الموجة السادسة): قراءة PDF محصورة بمجلد
            # pdf الخاص بالمستأجر حصراً — مستأجر لا يقرأ ملفات مستأجر —
            # والتدقيق مؤرشف خارج العملية في ملف المستأجر
            pdf_roots=[str(base / "pdf")],
            audit_dir=str(base / "audit"))
        # مساحة عمل المستأجر تتجسد عند التسجيل — لا مفاجآت عند الكتابة
        for sub in ("projects", "pdf", "journals", "audit"):
            (base / sub).mkdir(parents=True, exist_ok=True)
        self._tenants[tenant_id] = TenantHandle(
            tenant_id=tenant_id, name=name or tenant_id, bridge=bridge,
            max_messages=max(1, int(max_messages or self.default_quota)))

    # ------------------------------------------------------- التوجيه
    def handle(self, tenant_id: str, user_id: str, text: str,
               data: Optional[Dict[str, Any]] = None) -> Reply:
        """رسالة مستخدم داخل مستأجر — الرفض معلن قبل أي تشغيل."""
        t = self._tenants.get(tenant_id)
        if t is None:
            self._bump_rejected(tenant_id)
            return Reply(
                text=(f"مستأجر غير مسجل: '{tenant_id}' — المسجلون: "
                      f"{sorted(self._tenants)} — سجّل المستأجر أولاً"),
                ok=False, specialist="tenancy", evidence_count=0,
                meta={"tenant_rejected": True, "tenant_id": tenant_id})
        if t.used >= t.max_messages:
            t.rejected += 1
            return Reply(
                text=(f"حصة المستأجر '{tenant_id}' استُنفدت "
                      f"({t.max_messages} رسالة) — ارفع الحصة أو انتظر "
                      f"دورة جديدة؛ هذه الرسالة لم تُعالج"),
                ok=False, specialist="tenancy", evidence_count=0,
                meta={"tenant_quota_exceeded": True,
                      "tenant_id": tenant_id, "used": t.used,
                      "quota": t.max_messages})
        reply = t.bridge.handle_message(user_id, text, data)
        # رسالة حدود المعدل لم تُشغّل الوكيل — لا تستهلك حصة المستأجر
        if not reply.meta.get("rate_limited"):
            t.used += 1
        reply.meta["tenant_id"] = tenant_id
        return reply

    def _bump_rejected(self, tenant_id: str) -> None:
        self.unknown_tenant_rejected += 1

    # ------------------------------------------------------- الفحص
    def service_stats(self) -> Dict[str, Any]:
        """إحصاء الخدمة كلها: عدد المستأجرين + رفض غير المسجلين +
        الحصة الافتراضية — لوحة فحص لرسان."""
        return {"tenants": len(self._tenants),
                "unknown_tenant_rejected": self.unknown_tenant_rejected,
                "default_quota": self.default_quota}
    def tenant_status(self, tenant_id: str) -> Dict[str, Any]:
        t = self._tenants.get(tenant_id)
        if t is None:
            raise ValueError(
                f"مستأجر غير مسجل: '{tenant_id}' — المسجلون: "
                f"{sorted(self._tenants)}")
        return {"tenant_id": t.tenant_id, "name": t.name,
                "used": t.used, "quota": t.max_messages,
                "remaining": max(0, t.max_messages - t.used),
                "quota_rejected": t.rejected}

    def tenants(self) -> List[str]:
        return sorted(self._tenants)

    # ------------------------------------------------------- الحالة
    def export_state(self) -> Dict[str, Any]:
        """حالة الخدمة كلها: حالة كل جسر + عدادات الحصة + إعدادات
        المستأجر — مظروف بمخطط، والمفاتيح الجديدة إضافية لا كاسرة."""
        return {
            "schema": TENANT_STATE_SCHEMA,
            "tenants": {tid: t.bridge.export_state()
                        for tid, t in self._tenants.items()},
            "usage": {tid: {"used": t.used, "rejected": t.rejected}
                      for tid, t in self._tenants.items()},
            "config": {tid: {"name": t.name, "max_messages": t.max_messages}
                       for tid, t in self._tenants.items()},
            "service": self.service_stats(),
        }

    def restore_state(self, state: Dict[str, Any]) -> None:
        """استعادة حالة المستأجرين المسجلين — المخطط يُفحص، وعدادات
        الحصة تُستعاد إن وُجدت."""
        if not isinstance(state, dict) \
                or state.get("schema") != TENANT_STATE_SCHEMA:
            raise ValueError(
                f"حالة المستأجرين بمخطط غير معروف — المطلوب: "
                f"'{TENANT_STATE_SCHEMA}' مع قاموس tenants")
        for tid, bridge_state in (state.get("tenants") or {}).items():
            if tid in self._tenants:
                self._tenants[tid].bridge.restore_state(bridge_state)
        usage = state.get("usage") or {}
        for tid, u in usage.items():
            t = self._tenants.get(tid)
            if t is not None and isinstance(u, dict):
                t.used = max(0, int(u.get("used", 0)))
                t.rejected = max(0, int(u.get("rejected", 0)))
        service = state.get("service") or {}
        if isinstance(service, dict):
            self.unknown_tenant_rejected = max(0, int(
                service.get("unknown_tenant_rejected", 0)))

    # ----------------------------------- البقاء عبر إعادة التشغيل الباردة
    def persist_state(self, path: str) -> str:
        """كتابة المظروف على القرص ذرياً (ملف مؤقت ثم استبدال) —
        أساس إعادة التشغيل الباردة."""
        import json
        import os
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(target.suffix + ".tmp")
        tmp.write_text(json.dumps(self.export_state(),
                                  ensure_ascii=False, indent=1),
                       encoding="utf-8")
        os.replace(tmp, target)
        return str(target)

    def cold_restore(self, state: Dict[str, Any]) -> List[str]:
        """استعادة باردة كاملة: يسجل المستأجرين الواردين في الحالة
        (من إعداداتهم المحفوظة) ثم يستعيد حالة كل جسر وعداداته —
        الخدمة تعود كما كانت بلا افتراضات."""
        if not isinstance(state, dict) \
                or state.get("schema") != TENANT_STATE_SCHEMA:
            raise ValueError(
                f"حالة المستأجرين بمخطط غير معروف — المطلوب: "
                f"'{TENANT_STATE_SCHEMA}' مع قاموس tenants")
        config = state.get("config") or {}
        for tid, cfg in config.items():
            if tid not in self._tenants:
                if not isinstance(cfg, dict) \
                        or not isinstance(cfg.get("max_messages"), int):
                    raise ValueError(
                        f"المستأجر '{tid}' في الحالة بلا إعدادات سليمة "
                        f"— المطلوب: config{tid}.max_messages عدد صحيح")
                self.register_tenant(tid, name=str(cfg.get("name") or tid),
                                     max_messages=cfg["max_messages"])
        self.restore_state(state)
        return sorted({tid for tid in (state.get("tenants") or {})
                       if tid in self._tenants})
