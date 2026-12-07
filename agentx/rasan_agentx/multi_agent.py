"""multi_agent — التنسيق متعدد الوكلاء: مخطِّط + عامل + ناقد.

الناقد ليس رأياً بل فحوصات قابلة لإعادة الحساب: كل خطوة مقبولة؟ سلسلة
الأدلة مكتملة بطول الخطة؟ الجواب حاضر؟ كل الأدوات مسجلة؟ الفشل في أي
فحص يفتح جولة مراجعة واحدة (الدرس يعود للعامل عبر الذاكرة الدلالية) —
فلا دورة لا نهاية لها، ولا موافقة بلا فحص.

الموجة الثالثة (v0.5.0): السجلان المزدوجان (نمط Magentic-One) — سجل
المهمة (معطيات معلنة تُشتق مرة) وسجل التقدم (قرار معلن لكل جولة وحارس
انحشار) — يخرجان مع الناتج قابلين للفحص (`ledgers`) والعقد القديم صامد.
"""
from __future__ import annotations

from typing import Dict, Optional

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Lesson, Outcome, Task
from rasan_agentx.core.ledgers import ProgressLedger, TaskLedger
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.core.planning import make_plan
from rasan_agentx.tools.builtin import make_registry
from rasan_agentx.tools.registry import ToolRegistry


class Orchestrator:
    """تنسيق ثلاثي الأدوار فوق سجل أدوات وذاكرة مشتركة."""

    MAX_REVISIONS = 1

    def __init__(self, registry: Optional[ToolRegistry] = None,
                 memory: Optional[AgentMemory] = None) -> None:
        self.registry = registry or make_registry()
        self.memory = memory or AgentMemory()
        self.planner = ReActAgent(self.registry, self.memory, role="planner")
        self.worker = ReActAgent(self.registry, self.memory, role="worker")

    def _critique(self, outcome: Outcome) -> Dict:
        """فحوصات الناقد — كلها قابلة لإعادة الحساب من الناتج وحده."""
        checks = {
            "all_steps_ok": bool(outcome.evidence)
            and all(e.get("ok") is True for e in outcome.evidence),
            "evidence_complete": len(outcome.evidence) == len(outcome.plan)
            and bool(outcome.plan),
            "answer_present": outcome.ok and outcome.answer is not None,
            "tools_registered": all(
                self.registry.get(s["tool"]) is not None
                for s in outcome.plan),
        }
        failed = [k for k, v in checks.items() if not v]
        return {"approved": not failed, "failed_checks": failed,
                "checks": checks}

    def run(self, task: Task) -> Dict:
        steps, ptype, reason = make_plan(task, self.registry)
        task_ledger = TaskLedger(task, ptype, len(steps) if steps else 0)
        progress = ProgressLedger()
        if not steps:
            outcome = self.planner.solve(task)
            verdict = {"approved": False,
                       "failed_checks": ["no_plan"],
                       "checks": {"no_plan": True},
                       "note": reason}
            progress.record(0, ["no_plan"], "توقف مع إعلان")
            return {"approved": False, "plan_type": None, "outcome": outcome,
                    "critic": verdict, "revisions": 0,
                    "ledgers": {"task": task_ledger.as_dict(),
                                "progress": progress.as_dict()}}
        outcome = self.worker.solve(task)
        verdict = self._critique(outcome)
        revisions = 0
        progress.record(0, verdict["failed_checks"],
                        "اكتمال" if verdict["approved"] else "مراجعة")
        while not verdict["approved"] and revisions < self.MAX_REVISIONS:
            note = "الناقد رفض: " + ", ".join(verdict["failed_checks"])
            self.memory.semantic.add_lesson(
                Lesson(condition=f"عند مهمة: {task.text[:60]}",
                       action=note, source_task=f"{task.id}#rev{revisions}"))
            outcome = self.worker.solve(task)
            verdict = self._critique(outcome)
            revisions += 1
            if verdict["approved"]:
                progress.record(revisions, [], "اكتمال")
            elif progress.stall():
                progress.record(revisions, verdict["failed_checks"],
                                "توقف: انحشار بنفس الإخفاقات")
            else:
                progress.record(revisions, verdict["failed_checks"],
                                "مراجعة")
        self.memory.log_reflection(
            task.id,
            "الناقد وافق" if verdict["approved"]
            else f"الناقد رفض بعد {revisions} مراجعة: "
                 f"{verdict['failed_checks']}",
            verdict["approved"])
        return {"approved": verdict["approved"], "plan_type": ptype,
                "outcome": outcome, "critic": verdict,
                "revisions": revisions,
                "ledgers": {"task": task_ledger.as_dict(),
                            "progress": progress.as_dict()}}
