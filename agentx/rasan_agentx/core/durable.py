"""durable — التنفيذ الدائم (البند 3 من خريطة الإثراء — نمط LangGraph 1.0).

العقد المقفل:
- **حفظ عند كل خطوة**: كل خطوة (فكرة + أداة + مدخلات + ملاحظة) تُكتب
  فوراً في سجل JSONL للمهمة — انقطاع العملية لا يفقد شيئاً.
- **الاستئناف من السجل لا من الذاكرة**: الخطوات المسجلة تُعاد قراءتها
  حرفياً بلا إعادة تنفيذ (إثبات: سجل التدقيق لا ينمو)، والبقية تُكمل.
- **رفض السجل المتضارب**: إذا تغيرت الخطة تحت سجل قائم يُرفض الاستئناف
  برسالة تصلح المسار — لا دمج صامت لمسارين.
- **المكتمل يعيد ناتجه المحفوظ**: استئناف مهمة منجزة يعيد الناتج المخزن
  حرفياً — لا تشغيل ثانٍ ولا جواب مختلف.
السجل ثلاثة أنواع أحداث: task (بداية بمخطط) → step (لكل خطوة) →
outcome (الناتج النهائي). لا حالة سحرية خارج الملف.
"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional

from rasan_agentx.core.contracts import Outcome, Task

JOURNAL_SCHEMA = "rasan-journal/1"


def _safe_name(task_id: str) -> str:
    """اسم ملف آمن ومفرد من معرف المهمة: قاعدة ASCII + بصمة تجزئة ثابتة.

    المعرفات العربية/الرمزية كانت تنهار كلها على نفس الاسم — «سارة#1»
    و«خالد#1» و«منى#1» كلها «_1» — فتتصادم سجلات مستخدمين مختلفين
    ويقرأ كل منهم سجل الآخر. القاعدة تبقى ASCII آمنة للأنظمة كلها،
    والبصمة الثابتة (4 بايت blake2b) تفرد الملف لكل معرف حرفياً —
    نفس المعرف يعطي نفس الاسم دائماً عبر العمليات."""
    base = re.sub(r"[^0-9A-Za-z_.-]+", "_", task_id) or "task"
    digest = hashlib.blake2b(task_id.encode("utf-8"),
                             digest_size=4).hexdigest()
    return f"{base}__{digest}"


class DurableJournal:
    """سجل تنفيذ دائم لمهمة واحدة: ملف JSONL واحد، كتابة فورية."""

    def __init__(self, root_dir: str, task_id: str) -> None:
        self.task_id = task_id
        self.root_dir = Path(root_dir)
        self.path = self.root_dir / f"{_safe_name(task_id)}.jsonl"

    # ------------------------------------------------------- الكتابة
    def start(self, task: Task) -> None:
        """فتح السجل: حدث task عند أول إنشاء فقط — الاستئناف لا يكرره."""
        if self.exists():
            return
        self.append("task", {
            "schema": JOURNAL_SCHEMA,
            "task_id": task.id, "text": task.text, "data": task.data,
        })

    def append(self, kind: str, payload: Dict[str, Any]) -> None:
        """كتابة فورية بفتح-إغلاق كل مرة — الانقطاع لا يفقد سطراً."""
        self.root_dir.mkdir(parents=True, exist_ok=True)
        line = json.dumps({"kind": kind, **payload},
                          ensure_ascii=False, default=str)
        with open(self.path, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")

    def record_step(self, index: int, tool: str, params: Dict[str, Any],
                    thought: str, observation: Dict[str, Any]) -> None:
        """كتابة فورية — والفهرس المسجل سابقاً يُستبدل لا يُكرر: إعادة
        تنفيذ خطوة فاشلة (بعد إذن موافقة مثلاً) تستبدل ملاحظتها، فالسجل
        يوثق آخر تنفيذ فعلي لكل فهرس ويبقى متسلسلاً بلا ازدواج."""
        for ev in self.load():
            if ev.get("kind") == "step" and ev.get("index") == index:
                self._replace_step(index, tool, params, thought,
                                   observation)
                return
        self.append("step", {"index": index, "tool": tool,
                             "params": params, "thought": thought,
                             "observation": observation})

    def _replace_step(self, index: int, tool: str, params: Dict[str, Any],
                      thought: str, observation: Dict[str, Any]) -> None:
        """استبدال حدث خطوة قائم — إعادة كتابة ذرية للملف كله."""
        import os
        events = self.load()
        for ev in events:
            if ev.get("kind") == "step" and ev.get("index") == index:
                ev.update({"tool": tool, "params": params,
                           "thought": thought, "observation": observation})
                break
        tmp = self.path.with_suffix(".jsonl.tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            for ev in events:
                fh.write(json.dumps(ev, ensure_ascii=False, default=str)
                         + "\n")
        os.replace(tmp, self.path)

    def record_outcome(self, outcome: Outcome) -> None:
        """كتابة الناتج — والناتج المسجل سابقاً يُستبدل لا يُكرر: استئناف
        مكتمل متكرر يعيد كتابة نفس الناتج مكانه، فحدث outcome واحد
        دائماً وحجم السجل لا ينمو بالتكرار."""
        if self._first_of_kind("outcome") is not None:
            self._replace_outcome(outcome)
            return
        self.append("outcome", {"outcome": outcome.as_dict()})

    def _replace_outcome(self, outcome: Outcome) -> None:
        """استبدال حدث الناتج القائم — إعادة كتابة ذرية للملف كله."""
        import os
        events = self.load()
        payload = outcome.as_dict()
        for ev in events:
            if ev.get("kind") == "outcome":
                ev["outcome"] = payload
                break
        tmp = self.path.with_suffix(".jsonl.tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            for ev in events:
                fh.write(json.dumps(ev, ensure_ascii=False, default=str)
                         + "\n")
        os.replace(tmp, self.path)

    # ------------------------------------------------------- القراءة
    def exists(self) -> bool:
        return self.path.exists()

    def load(self) -> List[Dict[str, Any]]:
        """قراءة الأحداث كلها — ملف تالف يُرفض برسالة تصلح المسار."""
        if not self.exists():
            return []
        events: List[Dict[str, Any]] = []
        for i, line in enumerate(self.path.read_text(
                encoding="utf-8").splitlines()):
            if not line.strip():
                continue
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise ValueError(
                    f"سجل التنفيذ تالف في السطر {i + 1} "
                    f"({self.path.name}): {exc} — احذف الملف أو أصلحه "
                    f"قبل الاستئناف")
        return events

    def _first_of_kind(self, kind: str) -> Optional[Dict[str, Any]]:
        for ev in self.load():
            if ev.get("kind") == kind:
                return ev
        return None

    def task_event(self) -> Optional[Dict[str, Any]]:
        ev = self._first_of_kind("task")
        if ev is not None and ev.get("schema") != JOURNAL_SCHEMA:
            raise ValueError(
                f"سجل التنفيذ بمخطط غير معروف ({self.path.name}) — "
                f"المطلوب: '{JOURNAL_SCHEMA}'")
        return ev

    def steps(self) -> List[Dict[str, Any]]:
        return [ev for ev in self.load() if ev.get("kind") == "step"]

    def outcome_event(self) -> Optional[Dict[str, Any]]:
        return self._first_of_kind("outcome")

    def recorded_tools(self) -> List[str]:
        return [ev.get("tool", "") for ev in self.steps()]


def resume(agent, journal: DurableJournal) -> Outcome:
    """استئناف مهمة من سجلها الدائم.

    - مهمة منجزة → الناتج المحفوظ يعاد حرفياً (بلا أي تنفيذ).
    - مهمة مقطوعة → الخطوات المسجلة تُقرأ، والبقية تُنفذ وتُكتب.
    """
    done = journal.outcome_event()
    if done is not None:
        d = done["outcome"]
        return Outcome(task_id=d["task_id"], ok=d["ok"],
                       answer=d["answer"], evidence=d["evidence"],
                       plan=d["plan"],
                       declared_unknown=d.get("declared_unknown"))
    ev = journal.task_event()
    if ev is None:
        raise ValueError(
            f"لا يمكن الاستئناف: السجل '{journal.path.name}' بلا حدث "
            f"بداية 'task' — افتح مهمة جديدة أو أصلح السجل")
    task = Task(id=ev["task_id"], text=ev["text"], data=ev.get("data", {}))
    return agent.solve(task, journal=journal)
