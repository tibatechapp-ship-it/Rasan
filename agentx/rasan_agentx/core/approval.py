"""approval — بوابة الموافقة البشرية (البند 2 من خريطة الإثراء — نمط
Magentic-One وLangGraph HITL).

العقد المقفل:
- **الأدوات التي لا رجعة فيها** (إرسال/حذف/دفع) تُعلن بمخططها
  (destructive=True) — والسجل يمنع تنفيذها ما دامت البوابة مسلحة:
  الملاحظة تعود ok=False برسالة معلنة، والوكيل يكمل بإعلان لا بتنفيذ.
- **الموافقة برمز مرتبط بالمستخدم**: الرمز لا يصحح لمستخدم آخر،
  والمجهول يُرفض برسالة تصلح المسار.
- **الإذن مرة واحدة**: تفعيل الاستثناء (bypass) يُستهلك على أول استدعاء
  — الموافقة على إجراء واحد ليست تفويضاً دائماً.
- **الرمز قصير العمر بمهلة معلنة** (ttl_s، افتراضي 600 ثانية): المنقضي
  يُرفض برسالة تصلح المسار ويُسقط من المعلقات — طلب موافقة مهجور لا
  يبقى صالحاً إلى الأبد.
- **الرفض معلن**: الرفض يسجل ولم يُنفذ شيء.
"""
from __future__ import annotations

import secrets
import time
from typing import Any, Dict, List, Optional

SCHEMA = "rasan-approval/1"


class ApprovalGate:
    """سجل طلبات الموافقة: رمز قصير العمر مرتبط بمستخدم وأداة ومهمة."""

    def __init__(self, max_pending: int = 100,
                 ttl_s: int = 600) -> None:
        self._pending: Dict[str, Dict[str, Any]] = {}
        self._rejected: List[Dict[str, Any]] = []
        self._max = max_pending
        self._ttl = max(1, int(ttl_s))

    def request(self, user_id: str, tool: str, task_id: str,
                text: str = "", data: Optional[Dict] = None) -> str:
        """طلب موافقة: يولد رمزاً جديداً مرتبطاً بالمستخدم والمهمة."""
        if len(self._pending) >= self._max:
            raise ValueError(
                f"عدد طلبات الموافقة المعلقة بلغ الحد {self._max} — "
                f"فصل الطلبات القديمة أولاً (approve/reject)")
        token = "ap-" + secrets.token_hex(4)
        self._pending[token] = {
            "user_id": user_id, "tool": tool, "task_id": task_id,
            "text": text, "data": dict(data or {}), "ts": time.time(),
            "ttl_s": self._ttl,
        }
        return token

    def _expired(self, rec: Dict[str, Any]) -> bool:
        return (time.time() - rec.get("ts", 0)) > rec.get("ttl_s",
                                                          self._ttl)

    def _pop(self, user_id: str, token: str) -> Dict[str, Any]:
        if token not in self._pending:
            mine = len(self.pending_for(user_id))
            raise ValueError(
                f"رمز الموافقة '{token}' غير موجود — طلباتك المعلقة "
                f"حالياً: {mine}. اطلب رمزاً جديداً بإعادة الإجراء")
        rec = self._pending[token]
        if rec["user_id"] != user_id:
            raise ValueError(
                "رمز الموافقة لا يخص هذا المستخدم — الرفض أو القبول "
                "من صاحب الطلب فقط")
        if self._expired(rec):
            self._pending.pop(token, None)
            raise ValueError(
                f"انتهت صلاحية رمز الموافقة '{token}' (المهلة "
                f"{rec.get('ttl_s', self._ttl)} ثانية) — أعد الإجراء "
                f"لتوليد رمز جديد")
        self._pending.pop(token)
        return rec

    def approve(self, user_id: str, token: str) -> Dict[str, Any]:
        """قبول: يُعاد سجل الطلب لتنفيذه مرة واحدة عبر الاستثناء."""
        return self._pop(user_id, token)

    def reject(self, user_id: str, token: str) -> Dict[str, Any]:
        """رفض: يُسجل قرار الرفض ولم يُنفذ شيء."""
        rec = self._pop(user_id, token)
        self._rejected.append({**rec, "rejected_ts": time.time()})
        if len(self._rejected) > 200:
            self._rejected = self._rejected[-200:]
        return rec

    def pending_for(self, user_id: str) -> List[Dict[str, Any]]:
        """المعلقات الصالحة فقط — المنقضي مهلته يُسقط معلناً من السجل."""
        expired = [t for t, r in self._pending.items()
                   if r["user_id"] == user_id and self._expired(r)]
        for t in expired:
            self._pending.pop(t, None)
        return [{"token": t, "tool": r["tool"], "task_id": r["task_id"]}
                for t, r in self._pending.items()
                if r["user_id"] == user_id]

    def rejected_count(self) -> int:
        return len(self._rejected)

    def __len__(self) -> int:
        return len(self._pending)

    # ------------------------------------- الحالة عبر إعادة التشغيل
    def export_state(self) -> Dict[str, Any]:
        """حالة البوابة قابلة للفحص: الطلبات المعلقة والرفض المسجل."""
        return {"schema": SCHEMA,
                "pending": {t: dict(r) for t, r in self._pending.items()},
                "rejected": [dict(r) for r in self._rejected]}

    def restore_state(self, state: Dict[str, Any]) -> None:
        """استعادة الطلبات المعلقة بعد إعادة تشغيل العملية — المخطط
        يُفحص وكل طلب يتطلب مستخدماً وأداة ومهمة."""
        if not isinstance(state, dict) or state.get("schema") != SCHEMA:
            raise ValueError(
                f"حالة بوابة الموافقة بمخطط غير معروف — المطلوب: "
                f"'{SCHEMA}' مع pending وrejected")
        pending = state.get("pending") or {}
        rejected = state.get("rejected") or []
        if not isinstance(pending, dict) or not isinstance(rejected, list):
            raise ValueError(
                "حالة البوابة مشوهة — المطلوب: pending قاموس و"
                "rejected قائمة")
        restored: Dict[str, Dict[str, Any]] = {}
        for token, rec in pending.items():
            if not isinstance(token, str) or not token.startswith("ap-") \
                    or not isinstance(rec, dict) \
                    or not rec.get("user_id") or not rec.get("tool") \
                    or not rec.get("task_id"):
                raise ValueError(
                    f"طلب موافقة مشوه في الحالة: {token!r} — المطلوب: "
                    f"رمز ap-… مع user_id وtool وtask_id")
            restored[token] = {**rec, "data": dict(rec.get("data") or {})}
        self._pending = restored
        self._rejected = [dict(r) for r in rejected][-200:]
