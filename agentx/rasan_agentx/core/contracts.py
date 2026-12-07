"""contracts — عقود النواة المشتركة (نمط CoALA وReAct).

كل ما يمر بين الوحدات يمر بهذه العقود: المهمة، الخطوة، الملاحظة، الدرس،
الناتج. لا قواميس فضفاضة بين الطبقات — الحقول مسماة وموثقة، وكل ناتج يحمل
سلسلة الأدلة الكاملة حتى يُعاد بناء القرار خطوة بخطوة.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class Task:
    """مهمة الوكيل: نص حر + بيانات مهيكلة اختيارية."""
    id: str
    text: str
    data: Dict[str, Any] = field(default_factory=dict)


@dataclass
class Step:
    """خطوة في الخطة: فكرة + استدعاء أداة بمدخلات مقيدة."""
    index: int
    thought: str
    tool: str
    params: Dict[str, Any] = field(default_factory=dict)


@dataclass
class Observation:
    """ملاحظة ناتجة عن تنفيذ أداة — دائماً بناتج أو بخطئ مُعلَن.

    reason_code (اختياري): رمز سبب مهيكل للحالات التي تحتاج قراراً
    برمجياً (مثلاً «destructive_blocked» لحجب بوابة الموافقة) — فلا
    تُقرأ الرسائل النصية البشرية كعقد واجهة بين الطبقات.
    """
    tool: str
    ok: bool
    result: Any = None
    error: Optional[str] = None
    elapsed_ms: float = 0.0
    reason_code: Optional[str] = None

    def as_dict(self) -> Dict[str, Any]:
        return {"tool": self.tool, "ok": self.ok,
                "result": self.result, "error": self.error,
                "elapsed_ms": self.elapsed_ms,
                "reason_code": self.reason_code}


@dataclass
class Lesson:
    """درس مكتسب من التأمل — شرط ثم تصرف، بلا تعميم بلا سند."""
    condition: str
    action: str
    source_task: str


@dataclass
class Outcome:
    """ناتج المهمة: جواب + سلسلة الأدلة + الخطة + الدروس + إعلان المجهول."""
    task_id: str
    ok: bool
    answer: Any = None
    evidence: List[Dict[str, Any]] = field(default_factory=list)
    plan: List[Dict[str, Any]] = field(default_factory=list)
    lessons: List[Lesson] = field(default_factory=list)
    declared_unknown: Optional[str] = None

    def as_dict(self) -> Dict[str, Any]:
        return {
            "task_id": self.task_id, "ok": self.ok, "answer": self.answer,
            "evidence": self.evidence, "plan": self.plan,
            "declared_unknown": self.declared_unknown,
            "lessons": [{"condition": l.condition, "action": l.action,
                         "source_task": l.source_task} for l in self.lessons],
        }
