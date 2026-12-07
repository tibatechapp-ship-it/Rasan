"""memory — الذاكرة الحتمية ثلاثية الطبقات (نمط CoALA).

- عامل (working): مسودة المهمة الحالية — تُمسح بين المهام.
- عرضية (episodic): نواتج المهام السابقة — استرجاع بالتقاطع مع حداثة.
- تصريحية (semantic): حقائق مسندة ودروس مكتسبة من التأمل — استرجاع
  بالقرب المعجمي، لا بالتشابه الدلالي الغامض.
كل شيء قابل للتفريغ (snapshot) — لا حالة سحرية خارج السجل.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from rasan_agentx.arabic import keywords
from rasan_agentx.core.contracts import Lesson, Outcome


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class WorkingMemory:
    """مسودة المهمة الجارية — بمفتاح وقيمة، وتُمسح عند بدء مهمة جديدة."""

    def __init__(self) -> None:
        self._scratch: Dict[str, Any] = {}

    def set(self, key: str, value: Any) -> None:
        self._scratch[key] = value

    def get(self, key: str, default: Any = None) -> Any:
        return self._scratch.get(key, default)

    def clear(self) -> None:
        self._scratch.clear()


class EpisodicMemory:
    """سجل نواتج المهام: نص + نجاح + ملخص + كلمات مفتاحية."""

    def __init__(self, max_episodes: int = 500) -> None:
        self._episodes: List[Dict[str, Any]] = []
        self._max = max_episodes

    def record(self, task_id: str, text: str, outcome: Outcome) -> None:
        self._episodes.append({
            "task_id": task_id, "text": text, "ok": outcome.ok,
            "answer_summary": str(outcome.answer)[:300],
            "declared_unknown": outcome.declared_unknown,
            "ts": _now(), "keywords": keywords(text),
        })
        if len(self._episodes) > self._max:
            self._episodes = self._episodes[-self._max:]

    def retrieve(self, query: str, k: int = 3) -> List[Dict[str, Any]]:
        """الأحدث أولاً ثم درجة التقاطع مع الكلمات المفتاحية — حتمي.
        ما لا يتقاطع لا يُعاد أبداً (حتى لو كان الأحدث أو الأقدم) —
        القاعدة واحدة لكل المواضع بلا استثناءات صامتة."""
        qk = set(keywords(query))
        scored = []
        for i, ep in enumerate(self._episodes):
            overlap = len(qk & set(ep["keywords"]))
            # الأحدث في نهاية القائمة — تقدم زمني بسيط ثابت
            recency = i / max(1, len(self._episodes))
            scored.append((overlap + 0.1 * recency, i, ep))
        scored.sort(key=lambda t: (-t[0], t[1]))
        hits = [ep for score, _, ep in scored if score > 0.1]
        return hits[:k]

    def __len__(self) -> int:
        return len(self._episodes)


class SemanticMemory:
    """حقائق مسندة + دروس مكتسبة — الاسترجاع بالقرب المعجمي."""

    def __init__(self, max_lessons: int = 500) -> None:
        self.facts: List[Dict[str, Any]] = []
        self.lessons: List[Lesson] = []
        self._max_lessons = max_lessons

    def add_fact(self, key: str, value: Any, source: str) -> None:
        self.facts.append({"key": key, "value": value,
                           "source": source, "ts": _now()})

    def add_lesson(self, lesson: Lesson) -> None:
        """درس جديد — والسقف المعلن يسقط الأقدم: الخدمة طويلة العمر
        لا تتضخم بلا حد (نفس عقد السجلات الأخرى في الإطار)."""
        self.lessons.append(lesson)
        if len(self.lessons) > self._max_lessons:
            self.lessons = self.lessons[-self._max_lessons:]

    def retrieve_lessons(self, query: str, k: int = 3) -> List[Lesson]:
        """دروس ذات صلة بالطلب — تقاطع كلمات مفتاحية، الأحدث يفوز بالتعادل."""
        qk = set(keywords(query))
        scored = []
        for i, l in enumerate(self.lessons):
            overlap = len(qk & (set(keywords(l.condition))
                                | set(keywords(l.action))))
            scored.append((overlap, i, l))
        scored.sort(key=lambda t: (-t[0], t[1]))
        return [l for ov, _, l in scored[:k] if ov > 0]

    def __len__(self) -> int:
        return len(self.lessons)


class UserScopedMemory:
    """الطبقة الرابعة (v0.3.0 — البند 6 من خريطة الإثراء): حقائق وتفضيلات
    مقيّسة بالمستخدم — النمط المنقول من Mem0 وZep محلياً وبلا شبكة.

    العقود المقفلة:
    - **العزل**: حقيقة مستخدم لا تظهر لآخر — الاسترجاع داخل نطاق
      user_id حصراً، والعزل قابل للاختبار.
    - **التحديث معلن**: إعادة نفس المفتاح تحفظ التاريخ وتوسم القديم
      superseded — الأحدث يفوز ولا يُطمس بصمت.
    - **الاسترجاع حتمي**: بالقرب المعجمي (نفس مفاتيح arabic.keywords) —
      لا تشابه دلالي غامض.
    - **الحد المعلن**: سقف حقائق لكل مستخدم — ما تجاوزه يُسقط الأقدم
      معلناً.
    """

    def __init__(self, max_per_user: int = 200) -> None:
        self._by_user: Dict[str, List[Dict[str, Any]]] = {}
        self._prefs: Dict[str, Dict[str, Any]] = {}
        self._max = max_per_user

    def remember(self, user_id: str, key: str, value: Any,
                 source: str = "user") -> Dict[str, Any]:
        """تخزين حقيقة في نطاق مستخدم — إعادة المفتاح تُعلن الاستبدال."""
        entries = self._by_user.setdefault(user_id, [])
        superseded = 0
        for e in entries:
            if e["key"] == key and not e["superseded"]:
                e["superseded"] = True
                superseded += 1
        entries.append({"key": key, "value": value, "source": source,
                        "ts": _now(), "superseded": False})
        dropped = 0
        while len(entries) > self._max:
            entries.pop(0)
            dropped += 1
        return {"stored": True, "user_id": user_id, "key": key,
                "superseded": superseded, "dropped_oldest": dropped}

    def recall(self, user_id: str, query: str, k: int = 3) -> List[Dict]:
        """أحدث الحقائق غير المستبدلة بتقاطع معجمي داخل نطاق المستخدم."""
        qk = set(keywords(query))
        entries = [e for e in self._by_user.get(user_id, [])
                   if not e["superseded"]]
        scored = []
        for i, e in enumerate(entries):
            overlap = len(qk & set(keywords(e["key"]))
                          | qk & set(keywords(str(e["value"]))))
            recency = i / max(1, len(entries))
            scored.append((overlap + 0.1 * recency, i, e))
        scored.sort(key=lambda t: (-t[0], t[1]))
        return [{"key": e["key"], "value": e["value"], "source": e["source"],
                 "ts": e["ts"]}
                for score, _, e in scored[:k] if score > 0]

    def forget(self, user_id: str, key: str) -> bool:
        """نسيان كل إصدارات مفتاح لمستخدم — النسيان معلن لا صامت."""
        entries = self._by_user.get(user_id, [])
        kept = [e for e in entries if e["key"] != key]
        removed = len(entries) - len(kept)
        self._by_user[user_id] = kept
        return removed > 0

    def set_preference(self, user_id: str, key: str, value: Any) -> None:
        self._prefs.setdefault(user_id, {})[key] = value

    def get_preference(self, user_id: str, key: str,
                       default: Any = None) -> Any:
        return self._prefs.get(user_id, {}).get(key, default)

    def facts_count(self, user_id: str) -> int:
        return sum(1 for e in self._by_user.get(user_id, [])
                   if not e["superseded"])

    def user_count(self) -> int:
        return len(self._by_user)


class AgentMemory:
    """تركيب الطبقات الأربع + سجل التأمل — الواجهة الوحيدة للوكيل."""

    def __init__(self) -> None:
        self.working = WorkingMemory()
        self.episodic = EpisodicMemory()
        self.semantic = SemanticMemory()
        self.user_scoped = UserScopedMemory()
        self.reflection_log: List[Dict[str, Any]] = []

    def log_reflection(self, task_id: str, note: str, accepted: bool) -> None:
        self.reflection_log.append({"task_id": task_id, "note": note,
                                    "accepted": accepted, "ts": _now()})

    def snapshot(self) -> Dict[str, Any]:
        return {
            "episodes": len(self.episodic),
            "facts": len(self.semantic.facts),
            "lessons": len(self.semantic.lessons),
            "reflections": len(self.reflection_log),
            "working_keys": sorted(self.working._scratch),
            "user_scoped": {"users": self.user_scoped.user_count(),
                            "facts": sum(self.user_scoped.facts_count(u)
                                         for u in self.user_scoped
                                         ._by_user)},
        }
