import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Outcome, Task
from rasan_agentx.core.durable import DurableJournal, resume
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.rasan_bridge import RasanBridge
from rasan_agentx.tools.full import make_full_registry


def _agent():
    return ReActAgent(make_full_registry(search_provider="local"),
                      AgentMemory())


class TestJournal(unittest.TestCase):
    def test_journal_written_at_every_step(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "D1")
        out = _agent().solve(Task(id="D1", text="احسب 12*7+3"), journal=j)
        self.assertTrue(out.ok)
        self.assertTrue(j.exists())
        kinds = [ev["kind"] for ev in j.load()]
        self.assertEqual(kinds, ["task", "step", "outcome"])
        step = j.steps()[0]
        self.assertEqual(step["tool"], "calc")
        self.assertTrue(step["observation"]["ok"])
        self.assertEqual(j.outcome_event()["outcome"]["answer"], 87)

    def test_start_does_not_duplicate_task_event(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "D1b")
        task = Task(id="D1b", text="احسب 12*7+3")
        j.start(task)
        j.start(task)   # استئناف لا يكرر حدث البداية
        self.assertEqual(
            sum(1 for ev in j.load() if ev["kind"] == "task"), 1)

    def test_completed_resume_replays_stored_outcome_without_rerun(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        reg = make_full_registry(search_provider="local")
        agent = ReActAgent(reg, AgentMemory())
        j = DurableJournal(tmp, "D2")
        agent.solve(Task(id="D2", text="احسب 12*7+3"), journal=j)
        before = len(reg.audit_log)
        out2 = resume(ReActAgent(reg, AgentMemory()),
                      DurableJournal(tmp, "D2"))
        self.assertTrue(out2.ok)
        self.assertEqual(out2.answer, 87)
        self.assertEqual(len(reg.audit_log), before)   # صفر إعادة تنفيذ

    def test_interrupted_resume_reuses_recorded_step(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        reg = make_full_registry(search_provider="local")
        j = DurableJournal(tmp, "D3")
        j.start(Task(id="D3", text="احسب 12*7+3"))
        j.record_step(0, "calc", {"expr": "12*7+3"},
                      "خطوة سُجلت قبل الانقطاع",
                      {"tool": "calc", "ok": True, "result": 87,
                       "error": None, "elapsed_ms": 1.0})
        before = len(reg.audit_log)
        out = resume(ReActAgent(reg, AgentMemory()), j)
        self.assertTrue(out.ok)
        self.assertEqual(out.answer, 87)
        self.assertEqual(len(reg.audit_log), before)   # الخطوة المسجلة
        # لم تُنفذ ثانية — قُرأت من السجل

    def test_journal_plan_mismatch_rejected(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "D4")
        j.start(Task(id="D4", text="احسب 12*7+3"))
        j.record_step(0, "text_stats", {"text": "x"},
                      "خطة قديمة", {"tool": "text_stats", "ok": True,
                                    "result": {}, "error": None,
                                    "elapsed_ms": 1.0})
        with self.assertRaises(ValueError) as ctx:
            resume(_agent(), j)
        self.assertIn("غير متطابق", str(ctx.exception))

    def test_corrupt_line_guides_path(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "D5")
        j.start(Task(id="D5", text="احسب 1+1"))
        with open(j.path, "a", encoding="utf-8") as fh:
            fh.write("هذا ليس JSON\n")
        with self.assertRaises(ValueError) as ctx:
            j.load()
        self.assertIn("تالف", str(ctx.exception))

    def test_task_event_schema_checked(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "D6")
        j.append("task", {"schema": "other/9", "task_id": "D6"})
        with self.assertRaises(ValueError) as ctx:
            j.task_event()
        self.assertIn("rasan-journal/1", str(ctx.exception))

    def test_filename_safe_for_arabic_ids(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "سارة#12")
        self.assertNotIn("سارة", j.path.name)
        self.assertIn("12", j.path.name)

    def test_arabic_ids_never_collide(self):
        """إصلاح المراجعة: سارة#1 و خالد#1 و منى#1 كانت كلها '_1' —
        تصادم سجلات بين مستخدمين؛ البصمة الثابتة تفرد كل معرف."""
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        paths = {tid: DurableJournal(tmp, tid).path
                 for tid in ("سارة#1", "خالد#1", "منى#1", "u#1")}
        self.assertEqual(len(set(paths.values())), 4)
        # نفس المعرف → نفس الملف دائماً (الاستئناف يجد سجله)
        self.assertEqual(DurableJournal(tmp, "سارة#1").path,
                         paths["سارة#1"])

    def test_resume_without_task_event_guides(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "D7")
        with self.assertRaises(ValueError) as ctx:
            resume(_agent(), j)
        self.assertIn("بلا حدث", str(ctx.exception))


class TestBridgeDurable(unittest.TestCase):
    def test_bridge_writes_journal_per_message(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-br-")
        bridge = RasanBridge(pdf_dir=f"{tmp}/pdf",
                             search_provider="local",
                             journals_dir=f"{tmp}/j")
        reply = bridge.handle_message("u", "احسب 12*7+3")
        j = DurableJournal(f"{tmp}/j", reply.meta["task_id"])
        self.assertTrue(j.exists())
        self.assertEqual(j.outcome_event()["outcome"]["answer"], 87)
        self.assertEqual(len(j.steps()), 1)


class TestOutcomeReplaceOnce(unittest.TestCase):
    """الموجة الخامسة — توصية 6: الناتج المسجل يُستبدل لا يُكرر —
    استئناف مكتمل متكرر يبقي حدث outcome واحداً وحجم السجل ثابتاً."""

    def test_repeated_outcome_recorded_once(self):
        tmp = tempfile.mkdtemp(prefix="rasan-dur-")
        j = DurableJournal(tmp, "D9")
        j.start(Task(id="D9", text="احسب 2*2", data={}))
        j.record_outcome(Outcome(task_id="D9", ok=True, answer=4))
        j.record_outcome(Outcome(task_id="D9", ok=True, answer=5))
        outs = [ev for ev in j.load() if ev.get("kind") == "outcome"]
        self.assertEqual(len(outs), 1)
        self.assertEqual(outs[0]["outcome"]["answer"], 5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
