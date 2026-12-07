"""agent — حلقة ReAct المقيدة: فكرة → فعل → ملاحظة، بأدلة كاملة.

القواعد المقفلة:
- لا فعل بلا فكرة معلنة، ولا تنفيذ بلا تحقق مخطط (السجل يفرضه).
- فشل خطوة يوقف الخطة فوراً — لا تكرار أعمى ولا تجربة قيم مخترعة.
- ما لا توجد له خطة يُعلن مجهولاً مع أقرب القدرات — ولا جواب مصطنع.
- كل ناتج يحمل سلسلة أدلة قابلة لإعادة البناء خطوة بخطوة.
"""
from __future__ import annotations

import json
from typing import Any, Dict, Optional

from rasan_agentx.core.contracts import Observation, Outcome, Task
from rasan_agentx.core.llm import DeterministicProvider
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.core.planning import make_plan
from rasan_agentx.core.reflection import review
from rasan_agentx.tools.builtin import make_registry
from rasan_agentx.tools.registry import ToolRegistry


class ReActAgent:
    """وكيل بحلقة ReAct على أدوات ACI — بذاكرة ثلاثية الطبقات.

    allowed_tools (اختياري): بوابة نطاق تُفحص بعد بناء الخطة وقبل تنفيذ
    أي خطوة — الأداة خارج المجموعة تُرفض بلا تنفيذ ولا أثر جانبي.
    """

    def __init__(self, registry: Optional[ToolRegistry] = None,
                 memory: Optional[AgentMemory] = None,
                 provider=None, role: str = "worker",
                 allowed_tools: Optional[set] = None) -> None:
        self.registry = registry or make_registry()
        self.memory = memory or AgentMemory()
        self.provider = provider or DeterministicProvider()
        self.role = role
        self.allowed_tools = set(allowed_tools) if allowed_tools else None

    def solve(self, task: Task, journal=None) -> Outcome:
        """حل مهمة — وjournal اختياري يجعل التنفيذ دائماً: كل خطوة تُكتب
        فوراً، والمقطوع يُستأنف من السجل بلا إعادة تنفيذ الخطوات المسجلة."""
        self.memory.working.clear()
        self.memory.working.set("task_id", task.id)
        if journal is not None:
            journal.start(task)
        # الدروس المكتسبة تُسترجع قبل التخطيط (تظهر في الأدلة)
        lessons = self.memory.semantic.retrieve_lessons(task.text)
        steps, ptype, reason = make_plan(task, self.registry)
        if not steps:
            outcome = Outcome(task_id=task.id, ok=False,
                              declared_unknown=reason)
            outcome.evidence = [{
                "step": 0,
                "thought": "لا يوجد قالب خطة مطابق — إعلان مجهول بدل "
                           "اختراع جواب",
                "tool": None, "ok": False,
                "error": reason,
            }]
            review(self, task, outcome)
            if journal is not None:
                journal.record_outcome(outcome)
            return outcome
        # بوابة النطاق: رفض قبل التنفيذ — الأداة الخارجة لا تلمس شيئاً
        if self.allowed_tools is not None:
            outside = sorted({t for t, _, _ in steps
                              if t not in self.allowed_tools})
            if outside:
                outcome = Outcome(task_id=task.id, ok=False,
                                  declared_unknown=(
                                      "الخطة مرفوضة قبل التنفيذ: الأدوات "
                                      f"{outside} خارج نطاق هذا الأخصائي "
                                      f"— المسموح: "
                                      f"{sorted(self.allowed_tools)} — لا "
                                      f"تنفيذ ولا أثر جانبي"))
                outcome.evidence = [{
                    "step": 0,
                    "thought": "بوابة النطاق: رفض قبل التنفيذ لا بعده",
                    "tool": None, "ok": False,
                    "error": outcome.declared_unknown,
                }]
                review(self, task, outcome)
                if journal is not None:
                    journal.record_outcome(outcome)
                return outcome
        # الاستئناف: الخطوات المسجلة الناجحة تُقرأ حرفياً ولا تُنفذ
        # ثانية، والفاشلة تُعاد تنفيذاً (الفشل ليس دليلاً على تنفيذ —
        # ومثاله: خطوة حُجبت ببوابة الموافقة ثم مُنح الإذن). وتغير
        # الخطة تحت سجل قائم يُرفض بلا دمج صامت
        recorded: Dict[int, Dict[str, Any]] = {}
        if journal is not None:
            for idx, ev in enumerate(journal.steps()):
                planned = steps[idx][0] if idx < len(steps) else "خارج الخطة"
                if idx >= len(steps) or ev.get("tool") != steps[idx][0]:
                    raise ValueError(
                        f"سجل التنفيذ غير متطابق مع الخطة الحالية عند "
                        f"الخطوة {idx}: مسجل '{ev.get('tool')}' والمخطط "
                        f"'{planned}' — الخطة تحت هذا السجل تغيرت؛ ابدأ "
                        f"مهمة جديدة أو احذف السجل")
                if ev["observation"].get("ok") is True:
                    recorded[idx] = ev["observation"]
        last_result = recorded[max(recorded)].get("result") \
            if recorded else None
        evidence = []
        plan_dicts = []
        ok_all = True
        for i, (tool, params, goal) in enumerate(steps):
            thought = self.provider.think(task.text, tool, goal)
            if lessons:
                thought += f" (دروس مسترجعة: {len(lessons)})"
            if i in recorded:
                obs = Observation(**{**recorded[i], "tool": tool})
                thought = recorded[i].get("thought") or thought
            else:
                # إحلال "$prev": ناتج الخطوة السابقة يدخل مدخلات الخطوة
                # التالية — ومن سجل مقطوع يبدأ من ناتج آخر خطوة مسجلة
                prev = evidence[-1]["result"] if evidence else last_result
                resolved = {
                    k: (prev if isinstance(prev, str)
                        else json.dumps(prev, ensure_ascii=False))
                    if v == "$prev" else v
                    for k, v in params.items()}
                obs = self.registry.run(tool, resolved, actor=self.role)
                if journal is not None:
                    journal.record_step(i, tool, params, thought,
                                        obs.as_dict())
            plan_dicts.append({"index": i, "thought": thought,
                               "tool": tool, "params": params})
            evidence.append({"step": i, "thought": thought, **obs.as_dict()})
            ok_all = ok_all and obs.ok
            if not obs.ok:
                break   # فشل سريع: الخطأ يُعلن ولا يُكرر أعمى
        outcome = Outcome(
            task_id=task.id,
            ok=ok_all and bool(evidence),
            answer=evidence[-1]["result"] if ok_all else None,
            evidence=evidence, plan=plan_dicts)
        if not ok_all:
            outcome.declared_unknown = evidence[-1].get("error")
        review(self, task, outcome)
        if journal is not None:
            journal.record_outcome(outcome)
        return outcome
