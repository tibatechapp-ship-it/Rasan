import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Task
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.tools.builtin import make_registry


class TestAgentEndToEnd(unittest.TestCase):
    def setUp(self):
        self.agent = ReActAgent(make_registry(), AgentMemory())

    def test_calc_task_full_evidence(self):
        out = self.agent.solve(Task("A1", "احسب 12*7+3", {}))
        self.assertTrue(out.ok)
        self.assertEqual(out.answer, 87)
        self.assertEqual(len(out.evidence), len(out.plan))
        self.assertTrue(out.evidence[0]["thought"])   # فكرة معلنة قبل الفعل
        self.assertIsNone(out.declared_unknown)

    def test_unknown_task_declared_not_invented(self):
        out = self.agent.solve(Task("A2", "صمم شعارا للشركة", {}))
        self.assertFalse(out.ok)
        self.assertIsNone(out.answer)
        self.assertIn("القدرات المسجلة", out.declared_unknown)

    def test_guiding_error_kept_in_evidence(self):
        out = self.agent.solve(Task("A3", "رتب القائمة", {}))
        self.assertFalse(out.ok)
        self.assertIn("items", out.declared_unknown)
        self.assertFalse(out.evidence[-1]["ok"])

    def test_failure_writes_lesson(self):
        before = len(self.agent.memory.semantic.lessons)
        self.agent.solve(Task("A4", "رتب القائمة", {}))
        self.assertEqual(len(self.agent.memory.semantic.lessons), before + 1)

    def test_table_task_routes_by_data(self):
        out = self.agent.solve(Task("A5", "احصاء جدول الطلبات", {
            "rows": [{"c": "x", "n": 1}, {"c": "y", "n": 3}]}))
        self.assertTrue(out.ok)
        self.assertEqual(out.answer["rows_count"], 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
