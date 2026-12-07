import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.tools.full import make_full_registry
from rasan_agentx.tools.sandbox import allowed_modules


def _reg():
    return make_full_registry(search_provider="local")


def _run(reg, code, **extra):
    params = {"code": code}
    params.update(extra)
    return reg.run("code_run", params)


class TestSandboxCompute(unittest.TestCase):
    """الحساب السليم داخل الحصن: الناتج عبر print فقط."""

    def setUp(self):
        self.reg = _reg()

    def test_print_result(self):
        obs = _run(self.reg, "total = sum(range(1, 11))\nprint(total)")
        self.assertTrue(obs.ok)
        self.assertEqual(obs.result["stdout"].strip(), "55")

    def test_whitelisted_modules_work(self):
        code = ("import math, statistics\n"
                "print(math.sqrt(144), statistics.mean([2, 4, 6]))")
        obs = _run(self.reg, code)
        self.assertTrue(obs.ok)
        self.assertEqual(obs.result["stdout"].split(), ["12.0", "4"])

    def test_arabic_output_round_trip(self):
        obs = _run(self.reg, "print('مرحبا يا رسان')")
        self.assertTrue(obs.ok)
        self.assertIn("مرحبا يا رسان", obs.result["stdout"])

    def test_sandbox_declaration_in_result(self):
        obs = _run(self.reg, "print(1)")
        self.assertTrue(obs.ok)
        box = obs.result["sandbox"]
        self.assertTrue(box["isolated_process"])
        self.assertEqual(box["memory_mb"], 256)
        self.assertIn("math", box["allowed_modules"])

    def test_deterministic_repeat(self):
        code = "print(sorted([3, 1, 2]))"
        first = _run(self.reg, code).result["stdout"]
        second = _run(self.reg, code).result["stdout"]
        self.assertEqual(first, second)

    def test_no_output_declared_not_invented(self):
        obs = _run(self.reg, "x = 5")
        self.assertTrue(obs.ok)
        self.assertIn("لا مخرجات", obs.result["note"])

    def test_allowed_modules_list_is_declared(self):
        mods = allowed_modules()
        self.assertIn("math", mods)
        self.assertIn("statistics", mods)
        self.assertNotIn("socket", mods)
        self.assertNotIn("random", mods)   # الحتمية: لا عشوائية


class TestSandboxGuard(unittest.TestCase):
    """الحاجب الثابت: ما خارج العقد يُرفض قبل التنفيذ برسالة تصلح المسار."""

    def setUp(self):
        self.reg = _reg()

    def test_socket_import_rejected(self):
        obs = _run(self.reg, "import socket")
        self.assertFalse(obs.ok)
        self.assertIn("القائمة البيضاء", obs.error)

    def test_urllib_from_import_rejected(self):
        obs = _run(self.reg, "from urllib.request import urlopen")
        self.assertFalse(obs.ok)
        self.assertIn("القائمة البيضاء", obs.error)

    def test_random_rejected_determinism(self):
        obs = _run(self.reg, "import random")
        self.assertFalse(obs.ok)
        self.assertIn("القائمة البيضاء", obs.error)

    def test_open_call_rejected(self):
        obs = _run(self.reg, "open('/etc/passwd')")
        self.assertFalse(obs.ok)
        self.assertIn("open", obs.error)

    def test_dunder_attribute_rejected(self):
        obs = _run(self.reg, "x = ().__class__")
        self.assertFalse(obs.ok)
        self.assertIn("__", obs.error)

    def test_exec_call_rejected(self):
        obs = _run(self.reg, "exec('print(1)')")
        self.assertFalse(obs.ok)
        self.assertIn("exec", obs.error)

    def test_getattr_rejected(self):
        obs = _run(self.reg, "getattr({}, 'x')")
        self.assertFalse(obs.ok)
        self.assertIn("getattr", obs.error)

    def test_syntax_error_guides_line(self):
        obs = _run(self.reg, "def broken(:\n    pass")
        self.assertFalse(obs.ok)
        self.assertIn("صياغة", obs.error)

    def test_empty_code_guides_example(self):
        obs = _run(self.reg, "")
        self.assertFalse(obs.ok)
        self.assertIn("فارغ", obs.error)
        self.assertIn("print", obs.error)

    def test_long_code_rejected_with_limit(self):
        obs = _run(self.reg, "x = 1\n" * 1200)
        self.assertFalse(obs.ok)
        self.assertIn("الحد", obs.error)

    def test_timeout_above_cap_rejected_by_schema(self):
        obs = _run(self.reg, "print(1)", timeout_s=99)
        self.assertFalse(obs.ok)
        self.assertIn("أكبر من المسموح", obs.error)

    def test_missing_code_guides_with_example(self):
        obs = self.reg.run("code_run", {})
        self.assertFalse(obs.ok)
        self.assertIn("معامل مطلوب مفقود", obs.error)
        self.assertIn("مثال", obs.error)


class TestSandboxLimits(unittest.TestCase):
    """حدود الموارد معلنة وقابلة للإثبات: وقت وذاكرة."""

    def setUp(self):
        self.reg = _reg()

    def test_infinite_loop_hits_time_guard(self):
        obs = _run(self.reg, "while True:\n    pass", timeout_s=1)
        self.assertFalse(obs.ok)
        self.assertIn("انتهى الوقت", obs.error)

    def test_memory_blowout_contained(self):
        obs = _run(self.reg, "x = [0] * (10 ** 9)")
        self.assertFalse(obs.ok)
        self.assertIn("MemoryError", obs.error)


if __name__ == "__main__":
    unittest.main(verbosity=2)
