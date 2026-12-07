import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.core.contracts import Lesson, Outcome, Task
from rasan_agentx.core.memory import AgentMemory


def _outcome(ok=True, answer=None):
    return Outcome(task_id="T", ok=ok, answer=answer)


class TestEpisodic(unittest.TestCase):
    def test_record_and_keyword_retrieval(self):
        mem = AgentMemory()
        mem.episodic.record("t1", "احسب فاتورة المبيعات", _outcome(True, 87))
        mem.episodic.record("t2", "رتب قائمة الأسماء", _outcome(True, []))
        hits = mem.episodic.retrieve("احسب فاتورة جديدة", k=3)
        self.assertTrue(hits)
        self.assertEqual(hits[0]["task_id"], "t1")

    def test_recency_tiebreak_deterministic(self):
        mem = AgentMemory()
        mem.episodic.record("a", "مهمة عامة", _outcome(True))
        mem.episodic.record("b", "مهمة عامة", _outcome(True))
        hits = mem.episodic.retrieve("مهمة عامة", k=3)
        self.assertEqual(hits[0]["task_id"], "b")  # الأحدث أولاً

    def test_zero_overlap_never_returned(self):
        """إصلاح المراجعة: الحلقة `or score == 0.0` كانت تعيد مقطعاً
        بلا أي تقاطع إذا كان أول عنصر — القاعدة الآن واحدة: بلا
        تقاطع لا استرجاع."""
        mem = AgentMemory()
        mem.episodic.record("solo", "مهمة عامة", _outcome(True))
        self.assertEqual(mem.episodic.retrieve("شيء آخر تماما", k=3), [])


class TestSemantic(unittest.TestCase):
    def test_lessons_retrieved_by_keyword_overlap(self):
        mem = AgentMemory()
        mem.semantic.add_lesson(Lesson(
            condition="عند طلب ترتيب قائمة",
            action="أرسل items في البيانات", source_task="x"))
        hits = mem.semantic.retrieve_lessons("رتب القائمة")
        self.assertEqual(len(hits), 1)
        self.assertIn("items", hits[0].action)

    def test_unrelated_query_returns_nothing(self):
        mem = AgentMemory()
        mem.semantic.add_lesson(Lesson("ترتيب", "أرسل items", "x"))
        self.assertEqual(mem.semantic.retrieve_lessons("شعار الشركة"), [])


class TestWorkingAndSnapshot(unittest.TestCase):
    def test_working_clear_and_snapshot(self):
        mem = AgentMemory()
        mem.working.set("task_id", "t9")
        self.assertEqual(mem.working.get("task_id"), "t9")
        mem.working.clear()
        self.assertIsNone(mem.working.get("task_id"))
        snap = mem.snapshot()
        self.assertEqual(snap["working_keys"], [])
        self.assertEqual(snap["episodes"], 0)


class TestLessonsCap(unittest.TestCase):
    """الموجة الخامسة — توصية 9: الدروس المكتسبة بسقف معلن — الأقدم
    يُسقط والخدمة طويلة العمر لا تتضخم."""

    def test_lessons_capped_oldest_dropped(self):
        mem = AgentMemory()
        for i in range(502):
            mem.semantic.add_lesson(Lesson(f"شرط {i}", "فعل", f"t{i}"))
        self.assertEqual(len(mem.semantic.lessons), 500)
        self.assertEqual(mem.semantic.lessons[0].source_task, "t2")
        self.assertEqual(mem.semantic.lessons[-1].source_task, "t501")


if __name__ == "__main__":
    unittest.main(verbosity=2)
