"""اختبارات الموجة السادسة — عقود طبقة النشر الثلاثة:

1. قيد جذور pdf_read: resolve + رفض قبل أي قراءة، والافتراضي بلا جذور معلن.
2. أرشفة التدقيق خارج العملية: ملف JSONL يُلحق بكل مدخل، والسقف لا يفقد الأرشيف.
3. ملف تعريف adversary للحصن: حدود أشد + بيئة فارغة + إعلان حالة العزل.
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from rasan_agentx.pdf_report import (_pdf_roots_violation,
                                     _tool_pdf_read, _tool_pdf_report)
from rasan_agentx.rasan_bridge import RasanBridge
from rasan_agentx.tenancy import TenantService
from rasan_agentx.tools.full import make_full_registry


def _tmp(prefix):
    return tempfile.mkdtemp(prefix=prefix)


def _gen_pdf(pdf_dir):
    """توليد PDF حقيقي داخل مجلد — لناتج قراءة قابل للتحقق."""
    return _tool_pdf_report("تقرير فحص", [
        {"heading": "مقدمة", "text": "نص فحص للقراءة المقيّدة"}],
        pdf_dir=pdf_dir)


class TestPdfRoots(unittest.TestCase):
    """توصية نشر 1: قائمة جذور قابلة للضبط تُفحص قبل الفتح."""

    def test_inside_root_allowed(self):
        tmp = _tmp("w6-root-")
        gen = _gen_pdf(f"{tmp}/pdf")
        reg = make_full_registry(pdf_roots=[f"{tmp}/pdf"])
        obs = reg.run("pdf_read", {"path": gen["path"]})
        self.assertTrue(obs.ok, obs.error)
        self.assertEqual(obs.result["pages"], gen["pages"])

    def test_outside_root_refused_before_read(self):
        tmp = _tmp("w6-root-")
        gen = _gen_pdf(f"{tmp}/out")
        reg = make_full_registry(pdf_roots=[f"{tmp}/pdf"])
        obs = reg.run("pdf_read", {"path": gen["path"]})
        self.assertFalse(obs.ok)
        self.assertIn("خارج الجذور المسموحة", obs.error)

    def test_traversal_refused(self):
        tmp = _tmp("w6-root-")
        gen = _gen_pdf(f"{tmp}/out")
        trick = f"{tmp}/pdf/../out/{Path(gen['path']).name}"
        reg = make_full_registry(pdf_roots=[f"{tmp}/pdf"])
        obs = reg.run("pdf_read", {"path": trick})
        self.assertFalse(obs.ok)
        self.assertIn("خارج الجذور المسموحة", obs.error)

    def test_no_roots_declares_no_restriction(self):
        tmp = _tmp("w6-root-")
        gen = _gen_pdf(f"{tmp}/out")
        reg = make_full_registry()   # بلا ضبط — السلوك الافتراضي معلن
        obs = reg.run("pdf_read", {"path": gen["path"]})
        self.assertTrue(obs.ok, obs.error)

    def test_violation_helper_resolves_symlink_path(self):
        tmp = _tmp("w6-root-")
        gen = _gen_pdf(f"{tmp}/out")
        link = Path(f"{tmp}/pdf")
        link.mkdir(parents=True)
        (link / "alias.pdf").symlink_to(gen["path"])
        self.assertIsNotNone(
            _pdf_roots_violation(str(link / "alias.pdf"), [f"{tmp}/pdf"]))


class TestAuditSink(unittest.TestCase):
    """توصية نشر 2: الأرشفة خارج العملية — الأرشيف باقية والسقف لا يفقدها."""

    def _reg(self):
        return make_full_registry(search_provider="local")

    def test_sink_receives_every_entry(self):
        tmp = _tmp("w6-audit-")
        sink = f"{tmp}/audit.jsonl"
        reg = self._reg()
        reg.set_audit_sink(sink)
        for _ in range(5):
            reg.run("أداة_غير_موجودة")
        lines = Path(sink).read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 5)
        rec = json.loads(lines[0])
        self.assertEqual(rec["actor"], "agent")
        self.assertIn("tool", rec)

    def test_memory_cap_does_not_lose_archive(self):
        tmp = _tmp("w6-audit-")
        sink = f"{tmp}/audit.jsonl"
        reg = self._reg()
        reg.set_audit_sink(sink)
        for _ in range(2010):
            reg.run("nope")
        self.assertEqual(len(reg.audit_log), 2000)   # السقف المعلن
        self.assertEqual(
            len(Path(sink).read_text(encoding="utf-8").splitlines()), 2010)
        self.assertEqual(reg.audit_status()["sink_write_errors"], 0)

    def test_bridge_wires_audit_dir(self):
        tmp = _tmp("w6-audit-")
        bridge = RasanBridge(projects_dir=f"{tmp}/p", pdf_dir=f"{tmp}/pdf",
                             search_provider="local", audit_dir=f"{tmp}/ad")
        bridge.handle_message("u", "احسب 2+2")
        sink = Path(f"{tmp}/ad/audit.jsonl")
        self.assertTrue(sink.exists())
        rec = json.loads(sink.read_text(encoding="utf-8").splitlines()[0])
        self.assertIn("tool", rec)

    def test_sink_write_failure_declared_not_fatal(self):
        tmp = _tmp("w6-audit-")
        sink_dir = Path(tmp) / "sink_dir"
        sink_dir.mkdir()
        reg = self._reg()
        reg.set_audit_sink(str(sink_dir))   # مسار مجلد: الكتابة تفشل
        obs = reg.run("nope")
        self.assertIsNotNone(obs)   # التنفيذ لم يهدم
        st = reg.audit_status()
        self.assertEqual(st["sink_write_errors"], 1)
        self.assertEqual(st["sink"], str(sink_dir))


class TestAdversaryProfile(unittest.TestCase):
    """توصية نشر 3: ملف تعريف adversary — حدود أشد وإعلان حالة العزل."""

    def test_adversary_runs_with_declared_hardening(self):
        reg = make_full_registry(search_provider="local")
        obs = reg.run("code_run", {"code": "print(6*7)",
                                   "profile": "adversary"})
        self.assertTrue(obs.ok, obs.error)
        self.assertEqual(obs.result["stdout"].strip(), "42")
        box = obs.result["sandbox"]
        self.assertEqual(box["profile"], "adversary")
        self.assertEqual(box["memory_mb"], 64)
        self.assertEqual(box["open_files_limit"], 32)
        self.assertIn("العزل", box["isolation"])

    def test_standard_profile_unchanged(self):
        reg = make_full_registry(search_provider="local")
        obs = reg.run("code_run", {"code": "print(1+1)"})
        self.assertTrue(obs.ok, obs.error)
        box = obs.result["sandbox"]
        self.assertEqual(box["profile"], "standard")
        self.assertEqual(box["memory_mb"], 256)

    def test_unknown_profile_refused_at_both_gates(self):
        # الخط الأول: مخطط السجل يرفض قبل التنفيذ
        reg = make_full_registry(search_provider="local")
        obs = reg.run("code_run", {"code": "print(1)", "profile": "yolo"})
        self.assertFalse(obs.ok)
        self.assertIn("خارج المقبول", obs.error)
        # الخط الثاني: حاجب الحصن نفسه يرفض ما تسلل إليه مباشرة
        with self.assertRaises(ValueError) as ctx:
            from rasan_agentx.tools.sandbox import _code_run
            _code_run("print(1)", profile="yolo")
        self.assertIn("ملف تعريف الحصن غير معروف", str(ctx.exception))


class TestTenancyDeploymentWiring(unittest.TestCase):
    """المستأجرون = طبقة النشر: جذور PDF لكل مستأجر + أرشيف تدقيق خاص."""

    def test_tenant_cannot_read_other_tenant_pdf(self):
        svc = TenantService(root_dir=_tmp("w6-tenant-"))
        svc.register_tenant("t1")
        svc.register_tenant("t2")
        gen = _gen_pdf(str(Path(svc.root) / "t2" / "pdf"))
        obs2 = svc._tenants["t2"].bridge.registry.run(
            "pdf_read", {"path": gen["path"]})
        self.assertTrue(obs2.ok, obs2.error)   # صاحب الملف يقرأه
        obs1 = svc._tenants["t1"].bridge.registry.run(
            "pdf_read", {"path": gen["path"]})
        self.assertFalse(obs1.ok)   # المستأجر الآخر مرفوض قبل القراءة
        self.assertIn("خارج الجذور المسموحة", obs1.error)

    def test_tenant_audit_file_receives_entries(self):
        svc = TenantService(root_dir=_tmp("w6-tenant-"))
        svc.register_tenant("t1", max_messages=5)
        svc.handle("t1", "u", "احسب 1+1")
        sink = Path(svc.root) / "t1" / "audit" / "audit.jsonl"
        self.assertTrue(sink.exists())
        rec = json.loads(sink.read_text(encoding="utf-8").splitlines()[0])
        self.assertIn("tool", rec)


if __name__ == "__main__":
    unittest.main(verbosity=2)
