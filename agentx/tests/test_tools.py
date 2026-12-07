import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.tools.builtin import make_registry
from rasan_agentx.tools.registry import Observation, ParamSpec, ToolRegistry, ToolSpec


class TestCalc(unittest.TestCase):
    def setUp(self):
        self.reg = make_registry()

    def _calc(self, expr):
        return self.reg.run("calc", {"expr": expr})

    def test_correct_arithmetic(self):
        self.assertTrue(self._calc("12*7+3").ok)
        self.assertEqual(self._calc("12*7+3").result, 87)

    def test_float_rounding(self):
        obs = self._calc("0.1+0.2")
        self.assertTrue(obs.ok)
        self.assertEqual(obs.result, 0.3)

    def test_division_by_zero_guiding(self):
        obs = self._calc("5/0")
        self.assertFalse(obs.ok)
        self.assertIn("مقاما غير صفري", obs.error)

    def test_forbidden_node_rejected(self):
        obs = self._calc("__import__('os')")
        self.assertFalse(obs.ok)
        self.assertIn("غير مسموح", obs.error)

    def test_unknown_tool_suggests_closest(self):
        obs = self.reg.run("cal", {"expr": "1+1"})
        self.assertFalse(obs.ok)
        self.assertIn("الأقرب", obs.error)
        self.assertIn("calc", obs.error)

    def test_missing_required_guides_with_example(self):
        obs = self.reg.run("calc", {})
        self.assertFalse(obs.ok)
        self.assertIn("معامل مطلوب مفقود", obs.error)
        self.assertIn("مثال", obs.error)

    def test_extra_params_rejected(self):
        obs = self.reg.run("calc", {"expr": "1+1", "hack": True})
        self.assertFalse(obs.ok)
        self.assertIn("غير معلنة", obs.error)

    def test_bool_is_not_int(self):
        obs = self.reg.run("date_shift", {"date_str": "2026-01-01",
                                          "days": True})
        self.assertFalse(obs.ok)
        self.assertIn("bool", obs.error)


class TestBuiltinTools(unittest.TestCase):
    def setUp(self):
        self.reg = make_registry()

    def test_unit_incompatible_guides_with_category(self):
        obs = self.reg.run("unit_convert", {"value": 10, "unit_from": "km",
                                            "unit_to": "kg"})
        self.assertFalse(obs.ok)
        self.assertIn("طول", obs.error)

    def test_date_invalid_guides_format(self):
        obs = self.reg.run("date_shift", {"date_str": "2026-13-40",
                                          "days": 1})
        self.assertFalse(obs.ok)
        self.assertIn("YYYY-MM-DD", obs.error)

    def test_sort_mixed_rejected(self):
        obs = self.reg.run("sort_items", {"items": [1, "نص"]})
        self.assertFalse(obs.ok)
        self.assertIn("مختلطة", obs.error)

    def test_json_missing_declared(self):
        obs = self.reg.run("json_transform",
                           {"data": {"a": 1}, "pick": ["a", "z"]})
        self.assertTrue(obs.ok)
        self.assertEqual(obs.result["declared_missing"], ["z"])

    def test_audit_log_records_everything(self):
        self.reg.run("calc", {"expr": "1+1"})
        self.reg.run("nope", {})
        self.assertEqual(len(self.reg.audit_log), 2)
        self.assertTrue(self.reg.audit_log[0]["ok"])
        self.assertFalse(self.reg.audit_log[1]["ok"])


class TestOptionalNoneCleanup(unittest.TestCase):
    """الموجة الخامسة — توصية 4: المعامل الاختياري الصريح بـNone يُعامل
    كغائب في التنفيذ كما في التحقق — عقد واحد لا تفسيران."""

    def test_explicit_none_optional_never_reaches_fn(self):
        reg = ToolRegistry()
        seen = {}

        def fn(a, b="الافتراضي"):
            seen["b"] = b
            return a

        reg.register(ToolSpec("probe", "أداة فحص", [
            ParamSpec("a", "int"),
            ParamSpec("b", "str", required=False)], fn))
        obs = reg.run("probe", {"a": 1, "b": None})
        self.assertTrue(obs.ok)
        self.assertEqual(seen["b"], "الافتراضي")


if __name__ == "__main__":
    unittest.main(verbosity=2)


class TestAuditCap(unittest.TestCase):
    """إصلاح المراجعة: سجل التدقيق كان بلا سقف — خدمة طويلة العمر
    تتضخم بلا حد؛ السقف المعلن يسقط الأقدم (عقد _MAX_DELIVERED نفسه)."""

    def test_audit_log_capped_and_drops_oldest(self):
        reg = ToolRegistry()
        for _ in range(2010):
            reg.run("ghost", {})
        self.assertEqual(len(reg.audit_log), 2000)
        self.assertEqual(reg.audit_log[0]["tool"], "ghost")
