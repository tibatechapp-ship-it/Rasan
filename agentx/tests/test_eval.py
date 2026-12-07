import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.evaluation.cases import CASES
from rasan_agentx.evaluation.harness import REPORT_DIR, run_evaluation


class TestEvaluationHarness(unittest.TestCase):
    def test_all_cases_pass_independent_checkers(self):
        report = run_evaluation(verbose=False)
        self.assertTrue(report["accepted"], report["rows"])
        self.assertEqual(report["pass"], report["total"])
        self.assertEqual(report["pass_rate"], 100.0)

    def test_case_inventory(self):
        ids = [c[0] for c in CASES]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertGreaterEqual(len(CASES), 21)
        runners = {c[4] for c in CASES}
        # الموجة الثانية أضافت: approval/redelivery/rate/durable؛
        # الموجة الثالثة أضافت: ledger/a2a/tenant/tenant_quota
        self.assertEqual(runners, {"agent", "orchestrator", "memory",
                                   "bridge", "specialist", "approval",
                                   "redelivery", "rate", "durable",
                                   "ledger", "a2a", "tenant",
                                   "tenant_quota"})

    def test_report_file_written(self):
        run_evaluation(verbose=False)
        self.assertTrue((REPORT_DIR / "eval_report.json").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
