import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import json
import tempfile
import unittest

from rasan_agentx.core.approval import ApprovalGate
from rasan_agentx.tenancy import TenantService


def _svc(root=None):
    return TenantService(root_dir=root
                         or tempfile.mkdtemp(prefix="rasan-cold-"))


class TestEnvelopeAdditions(unittest.TestCase):
    def test_export_includes_usage_and_config(self):
        svc = _svc()
        svc.register_tenant("bank", name="بنك", max_messages=10)
        svc.handle("bank", "u", "احسب 1+1")
        state = svc.export_state()
        self.assertEqual(state["usage"]["bank"]["used"], 1)
        self.assertEqual(state["config"]["bank"]["max_messages"], 10)
        self.assertEqual(state["config"]["bank"]["name"], "بنك")
        self.assertIn("schema", state["tenants"]["bank"])

    def test_restore_usage_without_key_is_safe(self):
        """مظروف قديم بلا usage/config — يعمل كما في v0.5.0."""
        svc = _svc()
        svc.register_tenant("bank")
        old = {"schema": "rasan-tenant-state/1",
               "tenants": {"bank": {"schema": "rasan-bridge-state/1",
                                    "seq": 2, "sessions": {}}}}
        svc.restore_state(old)
        self.assertEqual(svc.tenant_status("bank")["used"], 0)


class TestColdRestart(unittest.TestCase):
    def test_full_cold_restart_continues_everything(self):
        root = tempfile.mkdtemp(prefix="rasan-cold2-")
        svc = _svc(root)
        svc.register_tenant("bank", name="بنك", max_messages=3)
        svc.register_tenant("shop", name="متجر", max_messages=50)
        svc.handle("bank", "u", "احسب 1+1")
        svc.handle("bank", "u", "احسب 2+2")
        svc.handle("shop", "u", "احسب 3+3")
        path = svc.persist_state(str(Path(root) / "snap" / "state.json"))
        self.assertTrue(Path(path).exists())
        # إعادة تشغيل باردة: خدمة جديدة صفرية الاستعداد على نفس القرص
        svc2 = TenantService(root_dir=str(Path(root) / "vol2"))
        restored = svc2.cold_restore(
            json.loads(Path(path).read_text(encoding="utf-8")))
        self.assertEqual(restored, ["bank", "shop"])
        # الإعدادات والعدادات: حصة bank وما استُهلك منها عادا كما كانا
        st = svc2.tenant_status("bank")
        self.assertEqual((st["quota"], st["used"], st["name"]),
                         (3, 2, "بنك"))
        # الترقيم واصل داخل كل مستأجر
        r = svc2.handle("bank", "u", "احسب 4+4")
        self.assertEqual(r.meta["task_id"], "u#3")
        # حصة 3: الثالثة نفذت → الرابعة تُرفض والعدادات واصلة
        st2 = svc2.tenant_status("bank")
        self.assertEqual(st2["used"], 3)
        r2 = svc2.handle("bank", "u", "احسب 5+5")
        self.assertFalse(r2.ok)
        self.assertTrue(r2.meta["tenant_quota_exceeded"])
        self.assertEqual(svc2.tenant_status("bank")["quota_rejected"], 1)

    def test_cold_restore_bad_schema_rejected(self):
        svc = _svc()
        with self.assertRaises(ValueError) as ctx:
            svc.cold_restore({"schema": "other/9"})
        self.assertIn("rasan-tenant-state/1", str(ctx.exception))

    def test_cold_restore_config_missing_quota_declared(self):
        svc = _svc()
        state = {"schema": "rasan-tenant-state/1",
                 "tenants": {"bank": {}},
                 "config": {"bank": {"name": "بنك"}}}
        with self.assertRaises(ValueError) as ctx:
            svc.cold_restore(state)
        self.assertIn("max_messages", str(ctx.exception))

    def test_cold_restore_does_not_touch_existing_registration(self):
        root = tempfile.mkdtemp(prefix="rasan-cold3-")
        svc = _svc(root)
        svc.register_tenant("bank", max_messages=10)
        state = {"schema": "rasan-tenant-state/1",
                 "tenants": {"bank": {"schema": "rasan-bridge-state/1",
                                      "seq": 1, "sessions": {}}},
                 "config": {"bank": {"name": "بنك", "max_messages": 3}}}
        svc.cold_restore(state)
        # المستأجر المسجل مسبقاً أبقى بحصته 10 — التسجيل لا يُستبدل
        self.assertEqual(svc.tenant_status("bank")["quota"], 10)
        self.assertEqual(svc.tenants(), ["bank"])


class TestApprovalPersistence(unittest.TestCase):
    def test_gate_roundtrip_and_bindings(self):
        g1 = ApprovalGate()
        t = g1.request("سارة", "send_notification", "u#4",
                       text="أرسل إشعارا", data={"to": "c-9"})
        state = g1.export_state()
        g2 = ApprovalGate()
        g2.restore_state(state)
        self.assertEqual(g2.pending_for("سارة")[0]["token"], t)
        rec = g2.approve("سارة", t)
        self.assertEqual(rec["data"], {"to": "c-9"})

    def test_gate_restore_rejects_corrupt_entry(self):
        g = ApprovalGate()
        with self.assertRaises(ValueError) as ctx:
            g.restore_state({"schema": "rasan-approval/1",
                             "pending": {"bad": {"user_id": "سارة"}},
                             "rejected": []})
        self.assertIn("مشوه", str(ctx.exception))

    def test_gate_restore_rejects_unknown_schema(self):
        with self.assertRaises(ValueError):
            ApprovalGate().restore_state({"schema": "x/2"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
