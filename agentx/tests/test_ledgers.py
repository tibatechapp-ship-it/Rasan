import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.core.contracts import Task
from rasan_agentx.core.ledgers import ProgressLedger, TaskLedger
from rasan_agentx.multi_agent import Orchestrator


class TestTaskLedger(unittest.TestCase):
    def test_facts_derived_once_and_declared(self):
        tl = TaskLedger(Task("L1", "احسب 2500*3", {"x": 1}), "calc", 1)
        self.assertEqual(tl.facts["plan_type"], "calc")
        self.assertEqual(tl.facts["steps_count"], 1)
        self.assertTrue(tl.facts["has_structured_data"])
        self.assertEqual(tl.facts["data_keys"], ["x"])
        d = tl.as_dict()
        self.assertEqual(d["schema"], "rasan-ledger/1")
        self.assertEqual(d["kind"], "task")

    def test_no_data_declared_honestly(self):
        tl = TaskLedger(Task("L2", "صمم شعارا", {}), None, 0)
        self.assertFalse(tl.facts["has_structured_data"])
        self.assertIsNone(tl.facts["plan_type"])


class TestProgressLedger(unittest.TestCase):
    def test_decisions_are_closed_set(self):
        pl = ProgressLedger()
        with self.assertRaises(ValueError):
            pl.record(0, ["x"], "قرار مخترع")

    def test_complete_on_approval(self):
        pl = ProgressLedger()
        pl.record(0, [], "اكتمال")
        self.assertTrue(pl.complete)
        self.assertFalse(pl.stall())

    def test_stall_needs_two_identical_failed_rounds(self):
        pl = ProgressLedger()
        pl.record(0, ["all_steps_ok"], "مراجعة")
        self.assertFalse(pl.stall())   # جولة واحدة
        pl.record(1, ["all_steps_ok"], "مراجعة")
        self.assertTrue(pl.stall())    # نفس الإخفاقات مرتين

    def test_different_failures_are_not_stall(self):
        pl = ProgressLedger()
        pl.record(0, ["all_steps_ok"], "مراجعة")
        pl.record(1, ["answer_present"], "مراجعة")
        self.assertFalse(pl.stall())

    def test_success_round_breaks_stall(self):
        pl = ProgressLedger()
        pl.record(0, ["answer_present"], "مراجعة")
        pl.record(1, [], "اكتمال")
        self.assertFalse(pl.stall())

    def test_serializable_shape(self):
        pl = ProgressLedger()
        pl.record(0, ["evidence_complete"], "مراجعة")
        d = pl.as_dict()
        self.assertEqual(d["schema"], "rasan-ledger/1")
        self.assertEqual(d["kind"], "progress")
        self.assertEqual(d["rounds"][0]["decision"], "مراجعة")


class TestOrchestratorLedgers(unittest.TestCase):
    def test_clean_run_publishes_both_ledgers(self):
        orch = Orchestrator()
        res = orch.run(Task("L10", "احسب 2500*3", {}))
        self.assertTrue(res["approved"])
        led = res["ledgers"]
        self.assertEqual(led["task"]["facts"]["plan_type"], "calc")
        self.assertTrue(led["progress"]["complete"])
        self.assertEqual(led["progress"]["rounds"][0]["decision"],
                         "اكتمال")

    def test_no_plan_stops_declared(self):
        orch = Orchestrator()
        res = orch.run(Task("L11", "صمم شعارا للشركة", {}))
        self.assertFalse(res["approved"])
        led = res["ledgers"]
        self.assertFalse(led["progress"]["complete"])
        self.assertEqual(led["progress"]["rounds"][0]["decision"],
                         "توقف مع إعلان")

    def test_legacy_contract_preserved(self):
        """العقد القديم صامد: المفاتيح الخمسة الأصلية موجودة."""
        orch = Orchestrator()
        res = orch.run(Task("L12", "احسب 4*5+2", {}))
        for key in ("approved", "plan_type", "outcome", "critic",
                    "revisions"):
            self.assertIn(key, res)


if __name__ == "__main__":
    unittest.main(verbosity=2)
