import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.core.contracts import Outcome, Task
from rasan_agentx.multi_agent import Orchestrator


class TestOrchestrator(unittest.TestCase):
    def test_approved_on_clean_success(self):
        orch = Orchestrator()
        res = orch.run(Task("O1", "احسب 2500*3", {}))
        self.assertTrue(res["approved"])
        self.assertEqual(res["revisions"], 0)
        self.assertEqual(res["outcome"].answer, 7500)
        self.assertEqual(res["critic"]["failed_checks"], [])

    def test_rejected_when_no_plan(self):
        orch = Orchestrator()
        res = orch.run(Task("O2", "صمم شعارا للشركة", {}))
        self.assertFalse(res["approved"])
        self.assertIn("no_plan", res["critic"]["failed_checks"])
        self.assertIsNone(res["outcome"].answer)

    def test_critic_rejects_tampered_outcome(self):
        """فحوصات الناقد تعاد حسابها من الناتج وحده — لا ثقة بالتسمية."""
        orch = Orchestrator()
        broken = Outcome(task_id="X", ok=True, answer=42)
        broken.plan = [{"index": 0, "tool": "calc", "params": {}}]
        broken.evidence = []            # الأدلة حُذفت — الناتج يتظاهر
        verdict = orch._critique(broken)
        self.assertFalse(verdict["approved"])
        self.assertIn("evidence_complete", verdict["failed_checks"])

    def test_critic_rejects_unregistered_tool(self):
        orch = Orchestrator()
        out = Outcome(task_id="Y", ok=True, answer=1)
        out.plan = [{"index": 0, "tool": "ghost_tool", "params": {}}]
        out.evidence = [{"step": 0, "ok": True, "tool": "ghost_tool"}]
        verdict = orch._critique(out)
        self.assertFalse(verdict["approved"])
        self.assertIn("tools_registered", verdict["failed_checks"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
