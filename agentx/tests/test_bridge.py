import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.rasan_bridge import RasanBridge


def _bridge(tmp=None):
    tmp = tmp or tempfile.mkdtemp(prefix="rasan-bridge-")
    return RasanBridge(projects_dir=f"{tmp}/p", pdf_dir=f"{tmp}/pdf",
                       search_provider="local")


class TestRasanBridge(unittest.TestCase):
    def test_calculate_reply_is_chat_ready(self):
        bridge = _bridge()
        reply = bridge.handle_message("u1", "احسب 12*7+3")
        self.assertTrue(reply.ok)
        self.assertIn("87", reply.text)
        self.assertIn("الأدلة: 1", reply.text)

    def test_memory_isolated_per_user(self):
        bridge = _bridge()
        bridge.handle_message("a", "احسب 1+1")
        bridge.handle_message("b", "احصاء جدول",
                              {"rows": [{"n": 1}, {"n": 2}]})
        self.assertEqual(len(bridge.memory_for("a").episodic), 1)
        self.assertEqual(len(bridge.memory_for("b").episodic), 1)

    def test_long_message_becomes_text_stats(self):
        bridge = _bridge()
        reply = bridge.handle_message("u2", "كلمة " * 400)
        self.assertTrue(reply.ok)
        self.assertIn("400", reply.text)   # عدد الكلمات محسوب لا مبتلع

    def test_project_flow_via_message_data(self):
        bridge = _bridge()
        reply = bridge.handle_message(
            "u3", "أنشئ مشروع المخزن مع مهمة",
            {"project_id": "br1", "title": "المخزن", "task_id": "t1",
             "task_title": "جرد"})
        self.assertTrue(reply.ok)
        self.assertIn("0.0%", reply.text)
        self.assertEqual(reply.specialist, "projects")

    def test_pdf_flow_returns_attachment(self):
        bridge = _bridge()
        reply = bridge.handle_message(
            "u4", "اعمل تقرير pdf للملخص",
            {"title": "ملخص سارة", "out_name": "sara.pdf",
             "sections": [{"heading": "خلاصة", "text": "كل الأدلة مسندة."}]})
        self.assertTrue(reply.ok)
        self.assertTrue(reply.attachment and reply.attachment.endswith(
            "sara.pdf"))
        self.assertIn("تم إنشاء التقرير", reply.text)

    def test_unknown_declared_not_invented(self):
        bridge = _bridge()
        reply = bridge.handle_message("u5", "صمم شعارا للشركة")
        self.assertFalse(reply.ok)
        self.assertIn("لا أستطيع الجواب بدقة", reply.text)
        self.assertIn("القدرات المسجلة", reply.declared_unknown)

    def test_specialist_contract_appended(self):
        bridge = _bridge()
        reply = bridge.handle_message("u6", "احسب ضريبة: 500*0.15")
        self.assertEqual(reply.specialist, "finance")
        self.assertIn("وليست مشورة مالية", reply.text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
