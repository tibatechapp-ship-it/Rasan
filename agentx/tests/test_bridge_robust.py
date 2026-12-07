import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.rasan_bridge import RasanBridge


def _bridge(**kw):
    tmp = tempfile.mkdtemp(prefix="rasan-robust-")
    return RasanBridge(projects_dir=f"{tmp}/p", pdf_dir=f"{tmp}/pdf",
                       search_provider="local", **kw)


class TestRateLimit(unittest.TestCase):
    def test_third_message_is_blocked_with_retry_hint(self):
        bridge = _bridge(rate_limit=2, rate_window_s=60)
        self.assertTrue(bridge.handle_message("u", "احسب 1+1").ok)
        self.assertTrue(bridge.handle_message("u", "احسب 2+2").ok)
        blocked = bridge.handle_message("u", "احسب 3+3")
        self.assertFalse(blocked.ok)
        self.assertIn("حدود المعدل", blocked.text)
        self.assertIn("أعد المحاولة", blocked.text)
        self.assertTrue(blocked.meta["rate_limited"])
        self.assertGreaterEqual(blocked.meta["retry_after_s"], 1)

    def test_blocked_messages_do_not_extend_window(self):
        bridge = _bridge(rate_limit=1, rate_window_s=60)
        self.assertTrue(bridge.handle_message("u", "احسب 1+1").ok)
        self.assertFalse(bridge.handle_message("u", "احسب 2+2").ok)
        self.assertFalse(bridge.handle_message("u", "احسب 3+3").ok)
        retry = bridge.handle_message(
            "u", "احسب 4+4").meta["retry_after_s"]
        self.assertGreaterEqual(retry, 1)

    def test_users_are_isolated_in_rate_window(self):
        bridge = _bridge(rate_limit=1, rate_window_s=60)
        self.assertTrue(bridge.handle_message("a", "احسب 1+1").ok)
        self.assertTrue(bridge.handle_message("b", "احسب 1+1").ok)


class TestRedelivery(unittest.TestCase):
    def test_duplicate_message_id_replays_cached_reply(self):
        bridge = _bridge()
        first = bridge.handle_message("u", "احسب 12*7+3",
                                      {"message_id": "m1"})
        second = bridge.handle_message("u", "احسب 12*7+3",
                                       {"message_id": "m1"})
        self.assertEqual(second.text, first.text)
        self.assertTrue(second.meta["replayed"])

    def test_agent_runs_once_for_duplicate_delivery(self):
        bridge = _bridge()
        bridge.handle_message("u", "احسب 12*7+3", {"message_id": "m1"})
        bridge.handle_message("u", "احسب 12*7+3", {"message_id": "m1"})
        calc_runs = [e for e in bridge.registry.audit_log
                     if e["tool"] == "calc"]
        self.assertEqual(len(calc_runs), 1)

    def test_distinct_ids_run_normally(self):
        bridge = _bridge()
        a = bridge.handle_message("u", "احسب 1+1", {"message_id": "a"})
        b = bridge.handle_message("u", "احسب 2+2", {"message_id": "b"})
        self.assertNotEqual(a.text, b.text)
        self.assertNotIn("replayed", b.meta)


class TestSessionsAndMedia(unittest.TestCase):
    def test_session_is_stable_and_counts(self):
        bridge = _bridge()
        r1 = bridge.handle_message("u", "احسب 1+1")
        r2 = bridge.handle_message("u", "احسب 2+2")
        self.assertEqual(r1.meta["session_id"], "sess-u")
        self.assertEqual(r2.meta["session_id"], "sess-u")
        self.assertEqual(r2.meta["session_messages"], 2)
        session = bridge.session_for("u")
        self.assertEqual(session["messages"], 2)
        self.assertGreater(session["last_seen_ts"], 0)

    def test_media_declared_not_invented(self):
        bridge = _bridge()
        reply = bridge.handle_message("u", "ما هذا؟", {
            "media": [{"kind": "image", "name": "a.png"}]})
        self.assertEqual(reply.meta["media_count"], 1)
        self.assertEqual(reply.meta["media_kinds"], ["image"])
        self.assertIn("وسائط", reply.text)
        self.assertIn("غير متاح بعد", reply.text)


class TestStateExportRestore(unittest.TestCase):
    def test_seq_and_sessions_survive_restart(self):
        tmp = tempfile.mkdtemp(prefix="rasan-state-")
        kwargs = dict(projects_dir=f"{tmp}/p", pdf_dir=f"{tmp}/pdf",
                      search_provider="local")
        bridge = RasanBridge(**kwargs)
        bridge.handle_message("u", "احسب 1+1")
        bridge.handle_message("u", "احسب 2+2")
        state = bridge.export_state()
        self.assertEqual(state["schema"], "rasan-bridge-state/1")
        self.assertEqual(state["seq"], 2)

        restarted = RasanBridge(**kwargs)
        restarted.restore_state(state)
        reply = restarted.handle_message("u", "احسب 3+3")
        self.assertEqual(reply.meta["task_id"], "u#3")

    def test_restore_rejects_unknown_schema(self):
        bridge = _bridge()
        with self.assertRaises(ValueError) as ctx:
            bridge.restore_state({"schema": "unknown/9", "seq": 5})
        self.assertIn("rasan-bridge-state/1", str(ctx.exception))

    def test_export_is_inspectable(self):
        bridge = _bridge()
        bridge.handle_message("u", "احسب 1+1")
        state = bridge.export_state()
        self.assertEqual(state["sessions"]["u"]["session_id"], "sess-u")
        self.assertEqual(state["delivered_cached"], 0)  # بلا message_id


class TestApprovalDecisionDeclared(unittest.TestCase):
    """الموجة الخامسة — توصيتا 7/8: قرارات الموافقة على رموز مجهولة
    تعود رفضاً معلناً عبر handle_message — لا استثناء يهدم مسار الرسائل
    — والحجب يُقرأ برمز السبب المهيكل لا بمطابقة نصية."""

    def test_unknown_token_declared_not_raised(self):
        bridge = _bridge()
        r = bridge.handle_message("u", "موافق ap-deadbeef")
        self.assertFalse(r.ok)
        self.assertTrue(r.meta.get("approval_error"))
        self.assertIn("غير موجود", r.text)

    def test_blocked_tool_flagged_via_reason_code(self):
        bridge = _bridge()
        r = bridge.handle_message(
            "u", "أرسل إشعاراً للعميل",
            data={"to": "عميل", "message": "الاجتماع ع الساعة ثلاثة"})
        self.assertTrue(r.meta.get("approval_required"))
        self.assertTrue(r.meta.get("approval_token", "").startswith("ap-"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
