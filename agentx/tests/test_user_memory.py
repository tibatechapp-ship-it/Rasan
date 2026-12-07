import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.core.memory import AgentMemory, UserScopedMemory
from rasan_agentx.rasan_bridge import RasanBridge


class TestUserScoping(unittest.TestCase):
    def test_remember_and_recall_by_keyword(self):
        mem = UserScopedMemory()
        mem.remember("u1", "المدينة", "الرياض", source="user")
        hits = mem.recall("u1", "ما هي المدينة؟")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["key"], "المدينة")
        self.assertEqual(hits[0]["value"], "الرياض")

    def test_isolation_between_users(self):
        mem = UserScopedMemory()
        mem.remember("a", "المدينة", "الرياض")
        self.assertEqual(mem.recall("b", "المدينة"), [])
        self.assertEqual(mem.facts_count("b"), 0)
        self.assertEqual(mem.facts_count("a"), 1)

    def test_update_marks_superseded_latest_wins(self):
        mem = UserScopedMemory()
        first = mem.remember("u", "المدينة", "جدة")
        self.assertEqual(first["superseded"], 0)
        second = mem.remember("u", "المدينة", "الرياض")
        self.assertEqual(second["superseded"], 1)
        hits = mem.recall("u", "المدينة")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["value"], "الرياض")

    def test_forget_is_declared(self):
        mem = UserScopedMemory()
        mem.remember("u", "المدينة", "الرياض")
        self.assertTrue(mem.forget("u", "المدينة"))
        self.assertEqual(mem.recall("u", "المدينة"), [])
        self.assertFalse(mem.forget("u", "المدينة"))   # لا نسيان صامت

    def test_preferences_round_trip(self):
        mem = UserScopedMemory()
        mem.set_preference("u", "currency", "SAR")
        self.assertEqual(mem.get_preference("u", "currency"), "SAR")
        self.assertIsNone(mem.get_preference("u", "missing"))
        self.assertEqual(mem.get_preference("u", "missing", "X"), "X")

    def test_cap_drops_oldest_declared(self):
        mem = UserScopedMemory(max_per_user=3)
        for i in range(4):
            mem.remember("u", f"مفتاح{i}", i)
        self.assertEqual(mem.facts_count("u"), 3)
        # الأقدم (مفتاح0) سُقط معلناً — والبقية مسترجعة
        keys = [h["key"] for h in mem.recall("u", "مفتاح")]
        self.assertNotIn("مفتاح0", keys)
        self.assertIn("مفتاح3", keys)


class TestAgentMemoryIntegration(unittest.TestCase):
    def test_snapshot_includes_user_layer(self):
        mem = AgentMemory()
        mem.user_scoped.remember("sara", "المدينة", "الرياض")
        mem.user_scoped.remember("khaled", "العملة", "ريال")
        snap = mem.snapshot()
        self.assertEqual(snap["user_scoped"]["users"], 2)
        self.assertEqual(snap["user_scoped"]["facts"], 2)


class TestBridgeRememberRecall(unittest.TestCase):
    def _bridge(self):
        tmp = tempfile.mkdtemp(prefix="rasan-mem-")
        return RasanBridge(projects_dir=f"{tmp}/p", pdf_dir=f"{tmp}/pdf",
                           search_provider="local")

    def test_bridge_scoped_remember_recall(self):
        bridge = self._bridge()
        bridge.remember("sara", "المدينة", "الرياض")
        bridge.remember("khaled", "المدينة", "جدة")
        hits_sara = bridge.recall("sara", "ما هي المدينة؟")
        self.assertEqual(hits_sara[0]["value"], "الرياض")
        self.assertEqual(bridge.recall("khaled", "ما هي المدينة؟")[0]
                         ["value"], "جدة")
        self.assertEqual(bridge.recall("unknown", "المدينة"), [])

    def test_snapshot_through_bridge_memory(self):
        bridge = self._bridge()
        bridge.remember("sara", "العملة", "ريال")
        snap = bridge.memory_for("sara").snapshot()
        self.assertEqual(snap["user_scoped"]["facts"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
