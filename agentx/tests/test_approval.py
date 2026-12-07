import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.core.approval import ApprovalGate
from rasan_agentx.rasan_bridge import RasanBridge
from rasan_agentx.tools.full import make_full_registry
from rasan_agentx.tools.registry import Observation


def _bridge(**kw):
    tmp = tempfile.mkdtemp(prefix="rasan-appr-")
    return RasanBridge(pdf_dir=f"{tmp}/pdf", search_provider="local", **kw)


class TestGate(unittest.TestCase):
    def test_request_approve_binding(self):
        gate = ApprovalGate()
        token = gate.request("u1", "send_notification", "T1")
        rec = gate.approve("u1", token)
        self.assertEqual(rec["tool"], "send_notification")
        self.assertEqual(len(gate), 0)

    def test_token_bound_to_requesting_user(self):
        gate = ApprovalGate()
        token = gate.request("u1", "send_notification", "T1")
        with self.assertRaises(ValueError) as ctx:
            gate.approve("u2", token)
        self.assertIn("لا يخص", str(ctx.exception))
        self.assertEqual(len(gate), 1)   # الطلب باق لصاحبه

    def test_unknown_token_guides(self):
        gate = ApprovalGate()
        with self.assertRaises(ValueError) as ctx:
            gate.approve("u1", "ap-deadbeef")
        self.assertIn("غير موجود", str(ctx.exception))

    def test_reject_is_recorded(self):
        gate = ApprovalGate()
        token = gate.request("u1", "send_notification", "T1")
        gate.reject("u1", token)
        self.assertEqual(gate.rejected_count(), 1)
        self.assertEqual(len(gate), 0)

    def test_pending_listing_scoped_to_user(self):
        gate = ApprovalGate()
        gate.request("u1", "send_notification", "T1")
        gate.request("u2", "send_notification", "T2")
        mine = gate.pending_for("u1")
        self.assertEqual(len(mine), 1)
        self.assertEqual(mine[0]["tool"], "send_notification")

    def test_pending_cap_declared(self):
        gate = ApprovalGate(max_pending=2)
        gate.request("u1", "send_notification", "T1")
        gate.request("u1", "send_notification", "T2")
        with self.assertRaises(ValueError) as ctx:
            gate.request("u1", "send_notification", "T3")
        self.assertIn("الحد", str(ctx.exception))


class TestRegistryGate(unittest.TestCase):
    def setUp(self):
        self.reg = make_full_registry(search_provider="local")

    def _send(self):
        return self.reg.run("send_notification",
                            {"to": "client-9", "message": "مرحبا"})

    def test_destructive_blocked_while_gate_armed(self):
        self.reg.set_approval_gate(ApprovalGate())
        obs = self._send()
        self.assertFalse(obs.ok)
        self.assertIn("لا رجعة فيها", obs.error)
        entry = self.reg.audit_log[-1]
        self.assertFalse(entry["ok"])

    def test_bypass_executes_once_then_relocks(self):
        self.reg.set_approval_gate(ApprovalGate())
        self.assertFalse(self._send().ok)
        self.reg.arm_bypass("send_notification")
        self.assertTrue(self._send().ok)
        self.assertFalse(self._send().ok)   # الإذن مرة واحدة

    def test_without_gate_executes_normally(self):
        obs = Observation(tool="x", ok=True)  # حارس: لا بوابة لا حجب
        self.assertTrue(obs.ok)
        self.assertTrue(self._send().ok)   # بلا بوابة → تنفيذ عادي

    def test_send_notification_tool_declared_destructive(self):
        self.assertTrue(self.reg.get("send_notification").destructive)
        self.assertFalse(self.reg.get("calc").destructive)


class TestBridgeApprovalFlow(unittest.TestCase):
    def test_risky_request_blocked_with_token(self):
        bridge = _bridge()
        reply = bridge.handle_message("u", "أرسل إشعاراً للعميل",
                                      {"to": "client-9",
                                       "message": "فاتورتك جاهزة"})
        self.assertFalse(reply.ok)
        self.assertTrue(reply.meta["approval_required"])
        self.assertTrue(reply.meta["approval_token"])
        self.assertEqual(reply.meta["blocked_tool"], "send_notification")
        self.assertIn("موافق", reply.text)
        sent_ok = [e for e in bridge.registry.audit_log
                   if e["tool"] == "send_notification" and e["ok"]]
        self.assertEqual(sent_ok, [])   # لم يُنفذ شيء بعد

    def test_linguistic_approve_executes_once(self):
        bridge = _bridge()
        r1 = bridge.handle_message("u", "أرسل إشعاراً للعميل",
                                   {"to": "client-9", "message": "سلام"})
        token = r1.meta["approval_token"]
        r2 = bridge.handle_message("u", f"موافق {token}")
        self.assertTrue(r2.ok)
        self.assertTrue(r2.meta["approved"])
        sent_ok = [e for e in bridge.registry.audit_log
                   if e["tool"] == "send_notification" and e["ok"]]
        self.assertEqual(len(sent_ok), 1)
        self.assertIn("client-9", r2.text)

    def test_explicit_reject_declares_no_execution(self):
        bridge = _bridge()
        r1 = bridge.handle_message("u", "أرسل إشعاراً للعميل",
                                   {"to": "client-9", "message": "سلام"})
        token = r1.meta["approval_token"]
        r2 = bridge.handle_approval("u", token, False)
        self.assertTrue(r2.ok)
        self.assertTrue(r2.meta["approval_rejected"])
        self.assertIn("لم يُنفذ شيء", r2.text)
        sent_ok = [e for e in bridge.registry.audit_log
                   if e["tool"] == "send_notification" and e["ok"]]
        self.assertEqual(sent_ok, [])

    def test_linguistic_reject(self):
        bridge = _bridge()
        r1 = bridge.handle_message("u", "أرسل إشعاراً للعميل",
                                   {"to": "client-9", "message": "سلام"})
        token = r1.meta["approval_token"]
        r2 = bridge.handle_message("u", f"ارفض {token}")
        self.assertTrue(r2.meta["approval_rejected"])

    def test_wrong_user_cannot_approve(self):
        bridge = _bridge()
        r1 = bridge.handle_message("u", "أرسل إشعاراً للعميل",
                                   {"to": "client-9", "message": "سلام"})
        token = r1.meta["approval_token"]
        with self.assertRaises(ValueError):
            bridge.handle_approval("mallory", token, True)

    def test_missing_params_declared_not_approval(self):
        bridge = _bridge()
        reply = bridge.handle_message("u", "أرسل إشعاراً للعميل")
        self.assertFalse(reply.ok)
        self.assertNotIn("approval_required", reply.meta)
        self.assertIn("to", reply.declared_unknown or "")


class TestApprovalTTL(unittest.TestCase):
    """الموجة الخامسة — توصية 8: الرمز قصير العمر بمهلة معلنة —
    المنقضي يُرفض برسالة تصلح المسار ويُسقط من المعلقات."""

    def test_expired_token_rejected_with_guidance(self):
        g = ApprovalGate(ttl_s=600)
        tok = g.request("u", "notify_send", "t1")
        g._pending[tok]["ts"] -= 601   # تقديم الزمن: الطلب صار منقضياً
        with self.assertRaises(ValueError) as ctx:
            g.approve("u", tok)
        self.assertIn("انتهت صلاحية", str(ctx.exception))
        self.assertNotIn(tok, g._pending)

    def test_pending_for_hides_and_prunes_expired(self):
        g = ApprovalGate(ttl_s=600)
        tok = g.request("u", "notify_send", "t1")
        g._pending[tok]["ts"] -= 601
        self.assertEqual(g.pending_for("u"), [])
        self.assertEqual(len(g), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
