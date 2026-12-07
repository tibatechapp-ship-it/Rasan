"""a2a — بروتوكول وكيل-إلى-وكيل (البند 2 من الموجة الثالثة — نمط
Google A2A).

العقد المقفل:
- **بطاقة قدرة معلنة**: كل وكيل مسجل يعلن من هو ونطاق مهاراته (أدواته
  المسموحة) وعقد إجابته — والاكتشاف عبر `cards()` لا عبر تخمين.
- **مظروف نتيجة بمخطط**: كل تفويض يعيد `rasan-a2a/1` بالطالب والمستقبل
  والمهمة والجواب وعدد الأدلة — قابل للتسجيل والفحص.
- **الرفض قبل التنفيذ**: وكيل غير مسجل، أو نص فارغ، أو لا خطة، أو
  أدوات مطلوبة خارج نطاق البطاقة — كلها تُرفض بلا أي تنفيذ ولا أثر
  جانبي، برسالة تصلح المسار.
- **دفتر تفويضات**: كل طلب يُسجل بالطالب والمستقبل والنتيجة — التفويض
  ليس استدعاءً ضمنياً بل حدث معلن.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Task
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.core.planning import make_plan
from rasan_agentx.specialists import SPECIALISTS
from rasan_agentx.tools.full import make_full_registry
from rasan_agentx.tools.registry import ToolRegistry

A2A_SCHEMA = "rasan-a2a/1"


@dataclass
class AgentCard:
    """بطاقة قدرة: هوية معلنة + نطاق مهارات + عقد إجابة."""
    agent_id: str
    name_ar: str
    role: str
    skills: Optional[List[str]] = None   # None = كل الأدوات (الوكيل العام)
    contract: List[str] = field(default_factory=list)
    endpoint: str = "local-bus"

    def describe(self) -> Dict[str, Any]:
        return {"agent_id": self.agent_id, "name_ar": self.name_ar,
                "role": self.role,
                "skills": self.skills if self.skills is not None
                else ["*"], "endpoint": self.endpoint}


@dataclass
class A2AResult:
    """مظروف نتيجة التفويض: كل حقل معلن ولا نتيجة بلا سياق."""
    requester: str
    agent_id: str
    task_id: str
    ok: bool
    answer: Any = None
    evidence_count: int = 0
    error: Optional[str] = None
    schema: str = A2A_SCHEMA

    def as_dict(self) -> Dict[str, Any]:
        return {"schema": self.schema, "requester": self.requester,
                "agent_id": self.agent_id, "task_id": self.task_id,
                "ok": self.ok, "answer": self.answer,
                "evidence_count": self.evidence_count, "error": self.error}


class DelegationBus:
    """ناقل التفويض: بطاقات مسجلة + رفض قبل التنفيذ + دفتر معلن."""

    def __init__(self, registry: Optional[ToolRegistry] = None) -> None:
        self.registry = registry or make_full_registry(
            search_provider="local")
        self._cards: Dict[str, AgentCard] = {}
        self.log: List[Dict[str, Any]] = []

    # ----------------------------------------------------- الاكتشاف
    def register_card(self, card: AgentCard) -> None:
        if card.agent_id in self._cards:
            raise ValueError(
                f"بطاقة '{card.agent_id}' مسجلة مسبقاً — بطاقة لكل "
                f"معرف، والتعديل ببطاقة جديدة بمعرف مختلف")
        self._cards[card.agent_id] = card

    def cards(self) -> List[Dict[str, Any]]:
        return [c.describe() for c in self._cards.values()]

    # ----------------------------------------------------- التفويض
    def _reject(self, requester: str, agent_id: str, task: Task,
                error: str) -> A2AResult:
        self.log.append({"requester": requester, "agent_id": agent_id,
                         "task_id": task.id, "ok": False, "error": error,
                         "executed": False})
        return A2AResult(requester=requester, agent_id=agent_id,
                         task_id=task.id, ok=False, error=error)

    def delegate(self, requester: str, agent_id: str, task: Task) -> A2AResult:
        """تفويض مهمة لوكيل مسجل — الرفض قبل التنفيذ دائماً."""
        card = self._cards.get(agent_id)
        if card is None:
            return self._reject(
                requester, agent_id, task,
                f"وكيل غير مسجل: '{agent_id}' — المسجلون: "
                f"{sorted(self._cards)} — اكتشف القدرات عبر cards()")
        if not (task.text or "").strip():
            return self._reject(requester, agent_id, task,
                                "مهمة بلا نص — المظروف يتطلب نصاً "
                                "غير فارغ في task.text")
        steps, _ptype, reason = make_plan(task, self.registry)
        if not steps:
            return self._reject(requester, agent_id, task,
                                f"لا خطة للمهمة: {reason}")
        if card.skills is not None:
            outside = sorted({t for t, _, _ in steps
                              if t not in card.skills})
            if outside:
                return self._reject(
                    requester, agent_id, task,
                    f"مطلوب أدوات خارج نطاق '{agent_id}': {outside} — "
                    f"نطاقه المعلن: {card.skills} — لا تنفيذ ولا أثر "
                    f"جانبي")
        # بوابة النطاق داخل الوكيل أيضاً (حزام أمان ثانٍ)
        agent = ReActAgent(
            self.registry, AgentMemory(),
            allowed_tools=(set(card.skills)
                           if card.skills is not None else None))
        outcome = agent.solve(task)
        self.log.append({"requester": requester, "agent_id": agent_id,
                         "task_id": task.id, "ok": bool(outcome.ok),
                         "error": outcome.declared_unknown,
                         "executed": True,
                         "evidence_count": len(outcome.evidence)})
        return A2AResult(requester=requester, agent_id=agent_id,
                         task_id=task.id, ok=bool(outcome.ok),
                         answer=outcome.answer,
                         evidence_count=len(outcome.evidence),
                         error=outcome.declared_unknown)


def build_default_bus(registry: Optional[ToolRegistry] = None) -> DelegationBus:
    """الناقل الافتراضي: بطاقة لكل أخصائي من الخمسة، مهاراته = نطاقه."""
    bus = DelegationBus(registry)
    for domain, profile in SPECIALISTS.items():
        bus.register_card(AgentCard(
            agent_id=domain, name_ar=profile["name_ar"],
            role=f"specialist:{domain}",
            skills=(list(profile["allowed"])
                    if profile["allowed"] else None),
            contract=list(profile["contract"])))
    return bus
