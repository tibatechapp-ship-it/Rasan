import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.pdf_report import _tool_pdf_read, _tool_pdf_report
from rasan_agentx.projects import ProjectStore
from rasan_agentx.tools.full import make_full_registry

_TMP = tempfile.mkdtemp(prefix="rasan-pdf-")
_PDF_DIR = f"{_TMP}/pdf"


class TestPdfReport(unittest.TestCase):
    def test_generates_multi_section_pdf(self):
        out = _tool_pdf_report(
            "تقرير تجريبي للأدلة",
            [{"heading": "الملخص", "text": "الحالة مقبولة والأدلة كاملة."},
             {"heading": "نقاط", "bullets": ["الأول مسند", "الثاني محسوب"]},
             {"heading": "جدول", "rows": [["عنصر", "عدد"], ["مهام", "5"]]}],
            out_name="unit-test.pdf", pdf_dir=_PDF_DIR)
        self.assertGreaterEqual(out["pages"], 1)
        self.assertGreater(out["bytes"], 1000)
        self.assertTrue(out["path"].endswith("unit-test.pdf"))

    def test_read_returns_pages_and_lines(self):
        gen = _tool_pdf_report("قراءة", [{"heading": "سطر", "text": "نص عربي مسند."}],
                               out_name="read-test.pdf", pdf_dir=_PDF_DIR)
        out = _tool_pdf_read(gen["path"])
        self.assertEqual(out["pages"], gen["pages"])
        self.assertTrue(out["chars_total"] > 0)

    def test_bad_extension_guides(self):
        with self.assertRaises(ValueError) as ctx:
            _tool_pdf_report("عنوان", [{"heading": "ه", "text": "ن"}],
                             out_name="not-pdf.txt", pdf_dir=_PDF_DIR)
        self.assertIn(".pdf", str(ctx.exception))

    def test_empty_title_guides(self):
        with self.assertRaises(ValueError) as ctx:
            _tool_pdf_report("  ", [{"heading": "ه", "text": "ن"}],
                             pdf_dir=_PDF_DIR)
        self.assertIn("عنوان", str(ctx.exception))

    def test_section_schema_enforced(self):
        with self.assertRaises(ValueError) as ctx:
            _tool_pdf_report("عنوان", ["قسم بلا قاموس"], pdf_dir=_PDF_DIR)
        self.assertIn("heading", str(ctx.exception))

    def test_registry_pdf_tool_end_to_end(self):
        tmp = tempfile.mkdtemp(prefix="rasan-t-")
        reg = make_full_registry(store=ProjectStore(f"{tmp}/p"),
                                 pdf_dir=_PDF_DIR, search_provider="local")
        obs = reg.run("pdf_report",
                      {"title": "عبر السجل",
                       "sections": [{"heading": "ه", "text": "نص مسند"}]})
        self.assertTrue(obs.ok)
        self.assertGreaterEqual(obs.result["pages"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
