import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.core.contracts import Task
from rasan_agentx.core.planning import make_plan, validate_plan
from rasan_agentx.tools.builtin import make_registry


class TestMakePlan(unittest.TestCase):
    def setUp(self):
        self.reg = make_registry()

    def test_calc_from_text(self):
        plan, ptype, reason = make_plan(
            Task("t", "احسب 12*7+3", {}), self.reg)
        self.assertEqual(ptype, "calc")
        self.assertEqual(plan[0][0], "calc")
        self.assertEqual(plan[0][1]["expr"], "12*7+3")

    def test_data_keys_win_over_keywords(self):
        plan, ptype, _ = make_plan(
            Task("t", "احسب جدول شيء", {"rows": [{"a": 1}]}), self.reg)
        self.assertEqual(ptype, "table")

    def test_missing_param_declared_not_invented(self):
        plan, ptype, reason = make_plan(Task("t", "رتب القائمة", {}),
                                        self.reg)
        self.assertIsNone(plan)
        self.assertIn("items", reason)

    def test_unknown_task_declared_with_capabilities(self):
        plan, _, reason = make_plan(Task("t", "صمم شعارا للشركة", {}),
                                    self.reg)
        self.assertIsNone(plan)
        self.assertIn("القدرات المسجلة", reason)

    def test_validate_plan_passes_and_fails(self):
        plan, _, _ = make_plan(Task("t", "احسب 1+1", {}), self.reg)
        self.assertEqual(validate_plan(plan, self.reg), [])
        errors = validate_plan([("calc", {}, "bad")], self.reg)
        self.assertTrue(errors)


if __name__ == "__main__":
    unittest.main(verbosity=2)
