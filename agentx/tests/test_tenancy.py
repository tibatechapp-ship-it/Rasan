import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.tenancy import TenantService


def _svc(**kw):
    tmp = tempfile.mkdtemp(prefix="rasan-tenant-")
    return TenantService(root_dir=tmp, **kw)


class TestRegistration(unittest.TestCase):
    def test_unknown_tenant_declared_with_registered_list(self):
        svc = _svc()
        reply = svc.handle("ghost", "u", "احسب 1+1")
        self.assertFalse(reply.ok)
        self.assertIn("غير مسجل", reply.text)
        self.assertTrue(reply.meta["tenant_rejected"])

    def test_duplicate_registration_rejected(self):
        svc = _svc()
        svc.register_tenant("bank")
        with self.assertRaises(ValueError) as ctx:
            svc.register_tenant("bank")
        self.assertIn("مسجل مسبقاً", str(ctx.exception))

    def test_tenants_listing_sorted(self):
        svc = _svc()
        svc.register_tenant("shop")
        svc.register_tenant("bank")
        self.assertEqual(svc.tenants(), ["bank", "shop"])

    def test_status_unknown_guides(self):
        svc = _svc()
        with self.assertRaises(ValueError):
            svc.tenant_status("ghost")


class TestIsolation(unittest.TestCase):
    def test_lesson_scoped_to_tenant_memory(self):
        svc = _svc()
        svc.register_tenant("bank")
        svc.register_tenant("shop")
        svc.handle("bank", "u", "صمم شعارا للشركة")   # فشل → درس
        bank = svc._tenants["bank"].bridge.memory_for("u")
        shop = svc._tenants["shop"].bridge.memory_for("u")
        self.assertGreaterEqual(len(bank.semantic.lessons), 1)
        self.assertEqual(len(shop.semantic.lessons), 0)   # العزل مطلق

    def test_same_user_id_distinct_memories_across_tenants(self):
        svc = _svc()
        svc.register_tenant("bank")
        svc.register_tenant("shop")
        self.assertIsNot(svc._tenants["bank"].bridge.memory_for("u"),
                         svc._tenants["shop"].bridge.memory_for("u"))

    def test_reply_stamps_tenant_id(self):
        svc = _svc()
        svc.register_tenant("bank")
        reply = svc.handle("bank", "u", "احسب 12*7+3")
        self.assertEqual(reply.meta["tenant_id"], "bank")

    def test_per_tenant_dirs_created(self):
        svc = _svc()
        svc.register_tenant("bank")
        base = svc.root / "bank"
        self.assertTrue((base / "journals").exists())


class TestQuota(unittest.TestCase):
    def test_quota_exceeded_declared_without_running(self):
        svc = _svc()
        svc.register_tenant("mini", max_messages=2)
        r1 = svc.handle("mini", "u", "احسب 1+1")
        r2 = svc.handle("mini", "u", "احسب 2+2")
        r3 = svc.handle("mini", "u", "احسب 3+3")
        self.assertTrue(r1.ok and r2.ok)
        self.assertFalse(r3.ok)
        self.assertTrue(r3.meta["tenant_quota_exceeded"])
        self.assertIn("استُنفدت", r3.text)

    def test_quota_not_consumed_by_rejected(self):
        svc = _svc()
        svc.register_tenant("mini", max_messages=3)
        svc.handle("mini", "u", "احسب 1+1")
        svc.handle("ghost", "u", "احسب 1+1")   # مستأجر آخر — لا أثر
        svc.handle("mini", "u", "احسب 2+2")
        svc.handle("mini", "u", "احسب 3+3")
        r4 = svc.handle("mini", "u", "احسب 4+4")
        self.assertFalse(r4.ok)
        status = svc.tenant_status("mini")
        self.assertEqual(status["used"], 3)   # المرفوضة لا تستهلك

    def test_status_counts_declared(self):
        svc = _svc()
        svc.register_tenant("mini", max_messages=5)
        svc.handle("mini", "u", "احسب 1+1")
        status = svc.tenant_status("mini")
        self.assertEqual((status["used"], status["quota"],
                          status["remaining"]), (1, 5, 4))


class TestState(unittest.TestCase):
    def test_export_restore_roundtrip(self):
        svc = _svc()
        svc.register_tenant("bank")
        svc.handle("bank", "u", "احسب 1+1")
        svc.handle("bank", "u", "احسب 2+2")
        state = svc.export_state()
        self.assertEqual(state["schema"], "rasan-tenant-state/1")
        svc2 = _svc()
        svc2.register_tenant("bank")
        svc2.restore_state(state)
        reply = svc2.handle("bank", "u", "احسب 3+3")
        self.assertEqual(reply.meta["task_id"], "u#3")   # الترقيم واصل

    def test_restore_bad_schema_rejected(self):
        svc = _svc()
        svc.register_tenant("bank")
        with self.assertRaises(ValueError) as ctx:
            svc.restore_state({"schema": "other/9"})
        self.assertIn("rasan-tenant-state/1", str(ctx.exception))


class TestServiceStats(unittest.TestCase):
    """الموجة الخامسة — توصية 2: عداد رفض غير المسجلين موظف لا ميتاً —
    يظهر في إحصاء الخدمة وحالتها ويُستعاد معها."""

    def test_unknown_rejections_counted_exported_restored(self):
        svc = _svc()
        svc.handle("ghost", "u", "احسب 1+1")
        stats = svc.service_stats()
        self.assertEqual(stats["unknown_tenant_rejected"], 1)
        self.assertEqual(stats["tenants"], 0)
        st = svc.export_state()
        self.assertEqual(st["service"]["unknown_tenant_rejected"], 1)
        svc2 = _svc()
        svc2.restore_state(st)
        self.assertEqual(
            svc2.service_stats()["unknown_tenant_rejected"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
