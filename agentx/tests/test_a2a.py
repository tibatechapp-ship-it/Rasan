import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.a2a import AgentCard, A2AResult, build_default_bus
from rasan_agentx.core.contracts import Task
from rasan_agentx.projects import ProjectStore
from rasan_agentx.tools.full import make_full_registry


def _bus():
    tmp = tempfile.mkdtemp(prefix="rasan-a2a-")
    reg = make_full_registry(store=ProjectStore(f"{tmp}/proj"),
                             pdf_dir=f"{tmp}/pdf",
                             search_provider="local")
    return build_default_bus(registry=reg)


class TestCards(unittest.TestCase):
    def test_default_bus_discovers_five_specialists(self):
        cards = _bus().cards()
        self.assertEqual(len(cards), 5)
        ids = {c["agent_id"] for c in cards}
        self.assertEqual(ids, {"finance", "tech", "projects",
                               "knowledge", "general"})

    def test_general_card_has_wildcard_scope(self):
        bus = _bus()
        general = next(c for c in bus.cards()
                       if c["agent_id"] == "general")
        self.assertEqual(general["skills"], ["*"])

    def test_specialist_scope_is_declared(self):
        bus = _bus()
        tech = next(c for c in bus.cards() if c["agent_id"] == "tech")
        self.assertIn("calc", tech["skills"])
        self.assertNotIn("project_create", tech["skills"])

    def test_duplicate_card_rejected(self):
        bus = _bus()
        with self.assertRaises(ValueError) as ctx:
            bus.register_card(AgentCard(agent_id="tech",
                                        name_ar="مكرر", role="x"))
        self.assertIn("مسجلة مسبقاً", str(ctx.exception))


class TestDelegation(unittest.TestCase):
    def test_roundtrip_ok_with_evidence(self):
        bus = _bus()
        res = bus.delegate("orchestrator", "tech",
                           Task("A1", "احسب 2500*3", {}))
        self.assertTrue(res.ok)
        self.assertEqual(res.answer, 7500)
        self.assertGreaterEqual(res.evidence_count, 1)
        self.assertEqual(res.schema, "rasan-a2a/1")
        self.assertEqual(res.agent_id, "tech")

    def test_unknown_agent_declared(self):
        bus = _bus()
        res = bus.delegate("orchestrator", "ghost",
                           Task("A2", "احسب 1+1", {}))
        self.assertFalse(res.ok)
        self.assertIn("غير مسجل", res.error)
        self.assertIn("cards()", res.error)   # كيف تكتشف القدرات

    def test_out_of_scope_rejected_before_execution(self):
        bus = _bus()
        res = bus.delegate("orchestrator", "tech",
                           Task("A3", "أنشئ مشروع متجر",
                                {"project_id": "st-x", "title": "متجر",
                                 "owner": "س", "task_id": "t1",
                                 "task_title": "تجهيز"}))
        self.assertFalse(res.ok)
        self.assertIn("نطاق", res.error)
        executed = any(e["tool"] == "project_create" and e["ok"]
                       for e in bus.registry.audit_log)
        self.assertFalse(executed)   # لا أثر جانبي إطلاقاً

    def test_empty_text_rejected(self):
        bus = _bus()
        res = bus.delegate("orchestrator", "tech", Task("A4", "  ", {}))
        self.assertFalse(res.ok)
        self.assertIn("بلا نص", res.error)

    def test_no_plan_declared(self):
        bus = _bus()
        res = bus.delegate("orchestrator", "general",
                           Task("A5", "صمم شعارا للشركة", {}))
        self.assertFalse(res.ok)
        self.assertIn("لا خطة", res.error)

    def test_delegation_ledger_records_all(self):
        bus = _bus()
        bus.delegate("o1", "tech", Task("A6", "احسب 1+1", {}))
        bus.delegate("o1", "ghost", Task("A7", "احسب 1+1", {}))
        self.assertEqual(len(bus.log), 2)
        self.assertTrue(bus.log[0]["executed"])
        self.assertFalse(bus.log[1]["executed"])

    def test_result_envelope_shape(self):
        res = A2AResult(requester="o", agent_id="tech", task_id="T",
                        ok=True, answer=1)
        d = res.as_dict()
        self.assertEqual(d["schema"], "rasan-a2a/1")
        for key in ("requester", "agent_id", "task_id", "ok", "answer",
                    "evidence_count"):
            self.assertIn(key, d)


if __name__ == "__main__":
    unittest.main(verbosity=2)
