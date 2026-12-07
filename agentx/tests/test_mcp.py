import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.tools.full import make_full_registry
from rasan_agentx.tools.mcp_bridge import McpBridge

_SAMPLE = (Path(__file__).resolve().parents[1]
           / "examples" / "mcp_manifest.sample.json")


def _reg():
    return make_full_registry(search_provider="local")


class TestImport(unittest.TestCase):
    def test_sample_manifest_imports_two_tools(self):
        reg = _reg()
        bridge = McpBridge(reg, server="office-tools")
        imported = bridge.load_manifest_file(str(_SAMPLE))
        self.assertEqual(imported,
                         ["mcp_get_weather", "mcp_currency_convert"])
        self.assertIn("mcp_get_weather", reg.names())

    def test_schema_translation_is_declared(self):
        reg = _reg()
        McpBridge(reg).load_manifest_file(str(_SAMPLE))
        spec = reg.get("mcp_get_weather")
        city = next(p for p in spec.params if p.name == "city")
        days = next(p for p in spec.params if p.name == "days")
        self.assertEqual((city.type, city.required, city.max_len),
                         ("str", True, 60))
        self.assertEqual((days.type, days.required,
                          days.min_value, days.max_value),
                         ("int", False, 1, 7))
        self.assertTrue(spec.description.startswith("[MCP:office-tools]"))


class TestInheritedGating(unittest.TestCase):
    """الفكرة كلها هنا: الأداة الخارجية ترث عقودنا المقيدة."""

    def setUp(self):
        self.reg = _reg()
        McpBridge(self.reg).load_manifest_file(str(_SAMPLE))

    def test_missing_required_guides_with_example(self):
        obs = self.reg.run("mcp_get_weather", {})
        self.assertFalse(obs.ok)
        self.assertIn("معامل مطلوب مفقود", obs.error)
        self.assertIn("مثال", obs.error)

    def test_extra_params_rejected(self):
        obs = self.reg.run("mcp_get_weather",
                           {"city": "الرياض", "hack": 1})
        self.assertFalse(obs.ok)
        self.assertIn("غير معلنة", obs.error)

    def test_bounds_translated(self):
        obs = self.reg.run("mcp_get_weather",
                           {"city": "الرياض", "days": 99})
        self.assertFalse(obs.ok)
        self.assertIn("أكبر من المسموح", obs.error)

    def test_valid_call_with_adapter(self):
        reg = _reg()
        McpBridge(reg, adapter=lambda **kw: {"echo": kw}) \
            .load_manifest_file(str(_SAMPLE))
        obs = reg.run("mcp_get_weather", {"city": "الرياض", "days": 2})
        self.assertTrue(obs.ok)
        self.assertEqual(obs.result["server"], "office-tools")
        self.assertEqual(obs.result["tool"], "get_weather")
        self.assertEqual(obs.result["result"]["echo"],
                         {"city": "الرياض", "days": 2})

    def test_unconnected_declares_not_invents(self):
        obs = self.reg.run("mcp_get_weather", {"city": "الرياض"})
        self.assertFalse(obs.ok)
        self.assertIn("غير متصلة", obs.error)
        self.assertIn("adapter", obs.error)


class TestManifestValidation(unittest.TestCase):
    def test_wrong_schema_guides(self):
        with self.assertRaises(ValueError) as ctx:
            McpBridge(_reg()).load_manifest({"schema": "mcp/9",
                                             "tools": []})
        self.assertIn("rasan-mcp-manifest/1", str(ctx.exception))

    def test_empty_tools_rejected(self):
        manifest = {"schema": "rasan-mcp-manifest/1",
                    "server": "s", "tools": []}
        with self.assertRaises(ValueError) as ctx:
            McpBridge(_reg()).load_manifest(manifest)
        self.assertIn("فارغة", str(ctx.exception))

    def test_invalid_name_rejected(self):
        manifest = {"schema": "rasan-mcp-manifest/1", "server": "s",
                    "tools": [{"name": "9bad", "description": "",
                               "inputSchema": {"type": "object"}}]}
        with self.assertRaises(ValueError) as ctx:
            McpBridge(_reg()).load_manifest(manifest)
        self.assertIn("الاسم", str(ctx.exception))

    def test_unsupported_type_rejected_with_list(self):
        manifest = {"schema": "rasan-mcp-manifest/1", "server": "s",
                    "tools": [{"name": "t1", "description": "",
                               "inputSchema": {"type": "object",
                                               "properties": {
                                                   "x": {"type":
                                                         "widget"}}}}]}
        with self.assertRaises(ValueError) as ctx:
            McpBridge(_reg()).load_manifest(manifest)
        self.assertIn("غير مدعوم", str(ctx.exception))

    def test_non_object_input_schema_rejected(self):
        manifest = {"schema": "rasan-mcp-manifest/1", "server": "s",
                    "tools": [{"name": "t1", "description": "",
                               "inputSchema": {"type": "string"}}]}
        with self.assertRaises(ValueError) as ctx:
            McpBridge(_reg()).load_manifest(manifest)
        self.assertIn("object", str(ctx.exception))

    def test_duplicate_rejected_prefix_resolves(self):
        reg = _reg()
        McpBridge(reg).load_manifest_file(str(_SAMPLE))
        with self.assertRaises(ValueError) as ctx:
            McpBridge(reg).load_manifest_file(str(_SAMPLE))
        self.assertIn("مسجلة مسبقاً", str(ctx.exception))
        imported = McpBridge(reg, prefix="x_") \
            .load_manifest_file(str(_SAMPLE))
        self.assertEqual(imported[0], "x_get_weather")


if __name__ == "__main__":
    unittest.main(verbosity=2)
