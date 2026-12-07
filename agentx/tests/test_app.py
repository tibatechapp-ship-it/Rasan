import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import io
import json
import tempfile
import unittest

from rasan_agentx.app import RasanApp


def _app(root=None):
    return RasanApp(data_dir=root or tempfile.mkdtemp(prefix="rasan-app-"))


class TestBoot(unittest.TestCase):
    def test_fresh_boot_declared(self):
        app = _app()
        s = app.boot()
        self.assertFalse(s["restored_from_state"])
        self.assertEqual(s["sessions"], 0)
        self.assertEqual(s["interrupted_tasks"], [])

    def test_bad_state_file_rejected_with_path(self):
        app = _app()
        app.root.mkdir(parents=True, exist_ok=True)
        app.state_path.write_text("{not json", encoding="utf-8")
        with self.assertRaises(ValueError) as ctx:
            app.boot()
        self.assertIn("ليس JSON سليماً", str(ctx.exception))

    def test_bad_schema_state_rejected(self):
        app = _app()
        app.root.mkdir(parents=True, exist_ok=True)
        app.state_path.write_text(json.dumps({"schema": "other/9"}),
                                  encoding="utf-8")
        with self.assertRaises(ValueError) as ctx:
            app.boot()
        self.assertIn("rasan-app-state/1", str(ctx.exception))


class TestRestartSurvival(unittest.TestCase):
    def test_sessions_seq_and_delivered_survive(self):
        root = tempfile.mkdtemp(prefix="rasan-app2-")
        app = _app(root)
        app.boot()
        app.handle("سارة", "احسب 12*7+3")
        app.handle("سارة", "احسب 2+2", {"message_id": "m-1"})
        app.save()
        # إعادة تشغيل باردة: تطبيق جديد على نفس مجلد البيانات
        app2 = RasanApp(data_dir=root)
        s = app2.boot()
        self.assertTrue(s["restored_from_state"])
        self.assertEqual(s["seq"], 2)
        self.assertEqual(s["sessions"], 1)
        self.assertEqual(s["delivered_cached"], 1)   # الأولى بلا معرف
        # إعادة التسليم عبر إعادة التشغيل تعيد الرد المخزن حرفياً
        r = app2.handle("سارة", "احسب 2+2", {"message_id": "m-1"})
        self.assertTrue(r.meta.get("replayed"))
        # الترقيم واصل: المهمة القادمة هي u#3
        r2 = app2.handle("سارة", "احسب 1+1")
        self.assertEqual(r2.meta.get("task_id"), "سارة#3")

    def test_pending_approval_survives_and_executes(self):
        root = tempfile.mkdtemp(prefix="rasan-app3-")
        app = _app(root)
        app.boot()
        r = app.handle("سارة", "أرسل إشعارا لعميل",
                       {"to": "client-9", "message": "طلبك شُحن"})
        self.assertTrue(r.meta.get("approval_required"))
        token = r.meta["approval_token"]
        app.save()
        # إعادة تشغيل باردة — الطلب المعلق يجب أن ينجو
        app2 = RasanApp(data_dir=root)
        s = app2.boot()
        self.assertEqual(s["pending_approvals"], 1)
        self.assertEqual([p["token"] for p
                          in app2.pending_approvals("سارة")], [token])
        r2 = app2.handle("سارة", f"موافق {token}")
        self.assertTrue(r2.ok)
        self.assertFalse(r2.meta.get("approval_rejected"))
        # الإذن مُستهلك: إعادة الإجراء تعود للحجب برمز جديد
        r3 = app2.handle("سارة", "أرسل إشعارا لعميل",
                         {"to": "client-9", "message": "ثانية"})
        self.assertTrue(r3.meta.get("approval_required"))
        self.assertNotEqual(r3.meta["approval_token"], token)

    def test_save_is_atomic_no_tmp_leftover(self):
        app = _app()
        app.boot()
        app.handle("سارة", "احسب 1+1")
        app.save()
        self.assertTrue(app.state_path.exists())
        self.assertFalse((app.root / "state.json.tmp").exists())


class TestJournalResume(unittest.TestCase):
    def test_interrupted_declared_then_resumed(self):
        root = tempfile.mkdtemp(prefix="rasan-app4-")
        app = _app(root)
        app.boot()
        # سجل مقطوع: خطوة مسجلة قبل انقطاع العملية
        from rasan_agentx.core.contracts import Task
        from rasan_agentx.core.durable import DurableJournal
        j = DurableJournal(str(app.root / "journals"), "X-1")
        j.start(Task(id="X-1", text="احسب 12*7+3", data={}))
        j.record_step(0, "calc", {"expr": "12*7+3"},
                      "خطوة قبل الانقطاع",
                      {"tool": "calc", "ok": True, "result": 87,
                       "error": None, "elapsed_ms": 1.0})
        s = _app(root).boot()
        self.assertEqual(s["interrupted_tasks"], ["X-1"])
        app2 = RasanApp(data_dir=root)
        app2.boot()
        out = app2.resume_task("X-1")
        self.assertTrue(out.ok)
        self.assertEqual(out.answer, 87)

    def test_resume_unknown_task_declared(self):
        app = _app()
        app.boot()
        with self.assertRaises(ValueError) as ctx:
            app.resume_task("ghost")
        self.assertIn("لا سجل دوام", str(ctx.exception))


class TestRepl(unittest.TestCase):
    def test_repl_scripted_full_loop(self):
        root = tempfile.mkdtemp(prefix="rasan-app5-")
        app = _app(root)
        app.boot()
        out = io.StringIO()
        code = app.run_repl(
            stdin=io.StringIO("احسب 2500*3\n/مساعدة\n/حالة\n/حفظ\n/خروج\n"),
            stdout=out, default_user="سارة")
        self.assertEqual(code, 0)
        text = out.getvalue()
        self.assertIn("7500", text)
        self.assertIn("/مستخدم", text)          # قائمة المساعدة
        self.assertIn("restored_from_state", text)
        self.assertIn("حُفظت الحالة", text)

    def test_repl_unknown_command_declared(self):
        app = _app()
        app.boot()
        out = io.StringIO()
        app.run_repl(stdin=io.StringIO("/ليلة\n/خروج\n"), stdout=out)
        self.assertIn("أمر غير معروف: /ليلة", out.getvalue())

    def test_repl_eof_saves_and_exits(self):
        root = tempfile.mkdtemp(prefix="rasan-app6-")
        app = _app(root)
        app.boot()
        code = app.run_repl(stdin=io.StringIO("احسب 1+1\n"),
                            stdout=io.StringIO())
        self.assertEqual(code, 0)
        self.assertTrue((app.root / "state.json").exists())

    def test_repl_structured_send(self):
        root = tempfile.mkdtemp(prefix="rasan-app8-")
        app = _app(root)
        app.boot()
        out = io.StringIO()
        app.run_repl(
            stdin=io.StringIO(
                "/أرسل سارة أرسل إشعارا لعميل | "
                "{\"to\": \"client-9\", \"message\": \"طلبك شُحن\"}\n"
                "/معلقة\n/خروج\n"),
            stdout=out)
        text = out.getvalue()
        self.assertIn("محجوب ببوابة الموافقة", text)
        self.assertIn("ap-", text)      # طلب الموافقة ظهر
        # خطأ الصياغة يصلح المسار
        out2 = io.StringIO()
        app.run_repl(stdin=io.StringIO("/أرسل\n/خروج\n"), stdout=out2)
        self.assertIn("الاستخدام", out2.getvalue())

    def test_repl_user_switch_and_pending(self):
        root = tempfile.mkdtemp(prefix="rasan-app7-")
        app = _app(root)
        app.boot()
        r = app.handle("سارة", "أرسل إشعارا لعميل",
                       {"to": "c-1", "message": "مرحبا"})
        token = r.meta["approval_token"]
        out = io.StringIO()
        app.run_repl(
            stdin=io.StringIO(f"/مستخدم سارة\n/معلقة\n/مستخدم خالد\n"
                              f"/معلقة\n/خروج\n"),
            stdout=out)
        text = out.getvalue()
        self.assertIn(token, text)     # معلقات سارة ظهرت
        self.assertIn("المستخدم الحالي: خالد", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
