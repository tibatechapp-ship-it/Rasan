"""registry — سجل الأدوات على نمط ACI (واجهة الوكيل-الحاسوب).

المبادئ المقفلة (من خطة البناء، المرحلة 3):
- **دخول مقيد**: كل أداة تعلن مخطط معاملاتها؛ ما خرج عن المخطط يُرفض قبل
  التنفيذ برسالة خطأ **تصلح المسار** (ما المقبول + مثال) لا رسالة غامضة.
- **مخرج قابل للتحقق**: كل استدعاء يعيد Observation موحدة الحقول، والتنفيذ
  يُسجل في سجل تدقيق كامل.
- **إعلان المجهول**: أداة غير معروفة لا تفشل بصمت — تُرجع الأقرب اقتراحاً.
"""
from __future__ import annotations

import difflib
import json
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from rasan_agentx.core.contracts import Observation

_TYPES = {"int": int, "float": (int, float), "str": str,
          "list": list, "dict": dict, "bool": bool}

# سقف سجل التدقيق في الذاكرة — الأقدم يُسقط عند التجاوز (نفس عقد
# _MAX_DELIVERED في الجسر): الخدمة طويلة العمر لا تتضخم بلا حد،
# والأرشفة الكاملة خارج العملية مسؤولية طبقة النشر
_MAX_AUDIT = 2000


@dataclass
class ParamSpec:
    """مواصفة معامل واحد: نوع وحدود ومثال — كلها معلنة للوكيل مسبقاً."""
    name: str
    type: str                       # int|float|str|list|dict
    required: bool = True
    min_value: Optional[float] = None
    max_value: Optional[float] = None
    max_len: Optional[int] = None   # للنصوص والقوائم
    choices: Optional[List[str]] = None
    description: str = ""

    def doc(self) -> str:
        parts = [self.type]
        if self.choices:
            parts.append("من " + "/".join(self.choices))
        if self.min_value is not None:
            parts.append(f">= {self.min_value}")
        if self.max_value is not None:
            parts.append(f"<= {self.max_value}")
        if self.max_len is not None:
            parts.append(f"طول <= {self.max_len}")
        if not self.required:
            parts.append("(اختياري)")
        return "، ".join(parts)


@dataclass
class ToolSpec:
    """مواصفة أداة كاملة — هي ما يراه المخطِّط والوكيل قبل التنفيذ."""
    name: str
    description: str
    params: List[ParamSpec]
    fn: Callable[..., Any]
    destructive: bool = False   # لا رجعة فيها (إرسال/حذف/دفع) → بوابة موافقة

    def example(self) -> Dict[str, Any]:
        ex: Dict[str, Any] = {}
        for p in self.params:
            if p.type == "int" or p.type == "float":
                ex[p.name] = p.min_value if p.min_value is not None else 1
            elif p.type == "str":
                ex[p.name] = p.choices[0] if p.choices else "نص"
            elif p.type == "list":
                ex[p.name] = []
            elif p.type == "dict":
                ex[p.name] = {}
        return ex

    def describe(self) -> Dict[str, Any]:
        return {
            "name": self.name, "description": self.description,
            "params": {p.name: {"type": p.type, "required": p.required,
                                "doc": p.doc(), "description": p.description}
                       for p in self.params},
        }


class ToolRegistry:
    """السجل الوحيد لكل الأدوات: تسجيل، وصف، وتنفيذ مقيد بالتدقيق."""

    def __init__(self) -> None:
        self._tools: Dict[str, ToolSpec] = {}
        self.audit_log: List[Dict[str, Any]] = []
        self.approval_gate = None          # بوابة الموافقة (اختيارية)
        self._bypass_tool: Optional[str] = None   # إذن مرة واحدة
        # أرشفة التدقيق خارج العملية (توصية نشر 2): ملف JSONL يُلحق
        # فوراً بكل مدخل — ذاكرة العملية مكفوفة بالسقف المعلن، والأرشيف
        # باقية عبر إعادة التشغيل
        self._audit_sink_path: Optional[str] = None
        self._audit_sink_errors = 0

    def set_audit_sink(self, path: str) -> None:
        """تسليح الأرشيف: كل مدخل تدقيق يُلحق بملف JSONL معلن — فشل
        الكتابة يُعلن في audit_status ولا يهدم تنفيذ الأداة."""
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        self._audit_sink_path = str(target)

    def audit_status(self) -> Dict[str, Any]:
        """حالة التدقيق: عدد المدخلات بالذاكرة + الأرشيف + أخطاء كتابته."""
        return {"entries": len(self.audit_log),
                "sink": self._audit_sink_path,
                "sink_write_errors": self._audit_sink_errors}

    def set_approval_gate(self, gate) -> None:
        """تسليح البوابة: الأدوات destructive تُحجب حتى الموافقة."""
        self.approval_gate = gate

    def arm_bypass(self, tool: str) -> None:
        """إذن مرة واحدة: يُستهلك على أول استدعاء للأداة المسموحة."""
        self._bypass_tool = tool

    def register(self, spec: ToolSpec) -> None:
        if spec.name in self._tools:
            raise ValueError(f"الأداة '{spec.name}' مسجلة مسبقاً")
        self._tools[spec.name] = spec

    def names(self) -> List[str]:
        return sorted(self._tools)

    def get(self, name: str) -> Optional[ToolSpec]:
        return self._tools.get(name)

    def describe_all(self) -> List[Dict[str, Any]]:
        return [self._tools[n].describe() for n in self.names()]

    def validate(self, name: str,
                 params: Optional[Dict[str, Any]] = None) -> List[str]:
        """فحص جاف (بلا تنفيذ) — تستخدمه الخطة قبل القفل."""
        spec = self._tools.get(name)
        if spec is None:
            return [f"أداة غير معروفة: '{name}'. المتاح: {self.names()}."]
        return self._validate(spec, dict(params or {}))

    # ------------------------------------------------------- التقييد
    def _validate(self, spec: ToolSpec, params: Dict[str, Any]) -> List[str]:
        errors: List[str] = []
        for p in spec.params:
            if p.name not in params or params[p.name] is None:
                if p.required:
                    errors.append(
                        f"معامل مطلوب مفقود: '{p.name}' ({p.description}). "
                        f"المقبول: {p.doc()}. مثال: {p.name}="
                        f"{spec.example().get(p.name)!r}")
                continue
            v = params[p.name]
            want = _TYPES[p.type]
            # bool ليس رقماً هنا: True تمر بصمت في isinstance(True, int)
            if p.type in ("int", "float") and isinstance(v, bool):
                errors.append(f"نوع المعامل '{p.name}' يجب أن يكون "
                              f"{p.type}، وصل bool.")
                continue
            if not isinstance(v, want):
                errors.append(f"نوع المعامل '{p.name}' يجب أن يكون "
                              f"{p.type}، وصل {type(v).__name__}.")
                continue
            if p.type in ("int", "float"):
                if p.min_value is not None and v < p.min_value:
                    errors.append(f"قيمة '{p.name}'={v} أقل من المسموح "
                                  f"{p.min_value}.")
                if p.max_value is not None and v > p.max_value:
                    errors.append(f"قيمة '{p.name}'={v} أكبر من المسموح "
                                  f"{p.max_value}.")
            if p.type == "str":
                if p.choices and v not in p.choices:
                    errors.append(f"قيمة '{p.name}'='{v}' خارج المقبول. "
                                  f"الخيارات: {'/'.join(p.choices)}.")
                if p.max_len and len(v) > p.max_len:
                    errors.append(f"طول '{p.name}'={len(v)} يتجاوز الحد "
                                  f"{p.max_len}.")
            if p.type == "list" and p.max_len and len(v) > p.max_len:
                errors.append(f"طول '{p.name}'={len(v)} يتجاوز الحد "
                              f"{p.max_len}.")
        extra = set(params) - {p.name for p in spec.params}
        if extra:
            errors.append(f"معاملات غير معلنة في المخطط: {sorted(extra)} — "
                          f"المخطط يقبل: {sorted(p.name for p in spec.params)}.")
        return errors

    # ------------------------------------------------------- التنفيذ
    def run(self, name: str, params: Optional[Dict[str, Any]] = None,
            actor: str = "agent") -> Observation:
        """تنفيذ مقيد: تحقق → تنفيذ → تدقيق. لا استثناءات تخرج للوكيل."""
        params = dict(params or {})
        t0 = time.time()
        spec = self._tools.get(name)
        if spec is None:
            near = difflib.get_close_matches(name, self.names(), n=3)
            err = (f"أداة غير معروفة: '{name}'. المتاح: {self.names()}."
                   + (f" الأقرب: {near}." if near else ""))
            return self._audit(actor, name, params, Observation(
                tool=name, ok=False, error=err), t0)
        errors = self._validate(spec, params)
        if errors:
            return self._audit(actor, name, params, Observation(
                tool=name, ok=False,
                error="المدخلات مرفوضة قبل التنفيذ: " + " | ".join(errors)),
                t0)
        # بوابة الموافقة البشرية: الخطوات التي لا رجعة فيها تُحجب قبل
        # التنفيذ — الملاحظة تعلن الحجب برمز سبب مهيكل (تقرأه الطبقات
        # برمجياً بلا مطابقة نصية)، ولا أثر جانبي إطلاقاً
        if spec.destructive and self.approval_gate is not None:
            if self._bypass_tool == name:
                self._bypass_tool = None   # الإذن مرة واحدة يُستهلك
            else:
                return self._audit(actor, name, params, Observation(
                    tool=name, ok=False,
                    error="أداة لا رجعة فيها (إرسال/حذف/دفع): التنفيذ "
                          "محجوب ببوابة الموافقة البشرية — لم يُنفذ "
                          "ولا أثر جانبي. اطلب الموافقة صراحة ثم أعد "
                          "المحاولة",
                    reason_code="destructive_blocked"), t0)
        # المعامل الاختياري الصريح بـNone يُعامل كغائب: التحقق اعتبره
        # غائباً فالتنفيذ يرى ما رأى التحقق — عقد واحد لا تفسيرين
        params = {k: v for k, v in params.items() if v is not None}
        try:
            result = spec.fn(**params)
            return self._audit(actor, name, params, Observation(
                tool=name, ok=True, result=result), t0)
        except Exception as exc:  # noqa: BLE001 — الخطأ يصلح المسار لا يهدمه
            return self._audit(actor, name, params, Observation(
                tool=name, ok=False,
                error=f"فشل التنفيذ: {type(exc).__name__}: {exc}"), t0)

    def _audit(self, actor: str, name: str, params: Dict[str, Any],
               obs: Observation, t0: float) -> Observation:
        obs.elapsed_ms = round(1000 * (time.time() - t0), 2)
        entry = {"actor": actor, "tool": name, "params": params,
                 **obs.as_dict()}
        self.audit_log.append(entry)
        if self._audit_sink_path:
            try:
                with open(self._audit_sink_path, "a",
                          encoding="utf-8") as fh:
                    fh.write(json.dumps({**entry, "ts": time.time()},
                                        ensure_ascii=False, default=str)
                             + "\n")
            except OSError:
                self._audit_sink_errors += 1   # الفشل معلن لا صامت
        if len(self.audit_log) > _MAX_AUDIT:
            del self.audit_log[:-_MAX_AUDIT]
        return obs
