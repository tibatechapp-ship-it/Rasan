"""ledgers — السجلان المزدوجان للتنسيق (البند 1 من الموجة الثالثة —
نمط Magentic-One من Microsoft Research).

العقد المقفل:
- **سجل المهمة** (TaskLedger): معطيات معلنة تُشتق مرة واحدة من المهمة
  والخطة (النوع، عدد الخطوات، وجود بيانات مهيكلة ومفاتيحها) — لا تخمين
  ولا إعادة اشتقاق صامتة.
- **سجل التقدم** (ProgressLedger): قرار معلن لكل جولة — «اكتمال» أو
  «مراجعة» أو «توقف مع إعلان» أو «توقف: انحشار بنفس الإخفاقات».
- **حارس الانحشار**: جولتان متتاليتان بنفس قائمة الإخفاقات بالضبط = لا
  تطور — يُعلن ويُوقف بدل الدوران بلا نهاية.
- السجلان يخرجان في ناتج التنسيق (`ledgers`) قابلان للفحص والتسلسل —
  لا حالة سحرية داخل المنسق.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

SCHEMA = "rasan-ledger/1"


class TaskLedger:
    """سجل المهمة: معطيات معلنة تُشتق مرة واحدة عند التخطيط."""

    def __init__(self, task, plan_type: Optional[str],
                 steps_count: int) -> None:
        self.facts: Dict[str, Any] = {
            "task_id": task.id,
            "text_len": len(task.text or ""),
            "has_structured_data": bool(task.data),
            "data_keys": sorted(task.data.keys()),
            "plan_type": plan_type,
            "steps_count": steps_count,
        }

    def as_dict(self) -> Dict[str, Any]:
        return {"schema": SCHEMA, "kind": "task", "facts": dict(self.facts)}


class ProgressLedger:
    """سجل التقدم: قرار معلن لكل جولة + حارس الانحشار."""

    DECISIONS = ("اكتمال", "مراجعة", "توقف مع إعلان",
                 "توقف: انحشار بنفس الإخفاقات")

    def __init__(self) -> None:
        self.rounds: List[Dict[str, Any]] = []
        self.complete = False

    def record(self, round_no: int, failed_checks: List[str],
               decision: str) -> None:
        if decision not in self.DECISIONS:
            raise ValueError(
                f"قرار غير معلن: '{decision}' — المعلن: {self.DECISIONS}")
        if decision == "اكتمال":
            self.complete = True
        self.rounds.append({"round": round_no,
                            "failed_checks": list(failed_checks),
                            "decision": decision})

    def stall(self) -> bool:
        """انحشار: جولتان متتاليتان بنفس الإخفاقات — لا تطور."""
        if len(self.rounds) < 2:
            return False
        prev = self.rounds[-2]["failed_checks"]
        last = self.rounds[-1]["failed_checks"]
        return bool(prev) and prev == last

    def as_dict(self) -> Dict[str, Any]:
        return {"schema": SCHEMA, "kind": "progress",
                "complete": self.complete,
                "rounds": [dict(r) for r in self.rounds]}
