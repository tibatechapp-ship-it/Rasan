import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import json
import os
import unittest
from unittest import mock

from rasan_agentx.core.llm import (ARABIC_MODELS, ArabicCloudProvider,
                                   DeterministicProvider, get_provider,
                                   provider_status)


class TestArabicRegistry(unittest.TestCase):
    def test_three_providers_declared(self):
        self.assertEqual(set(ARABIC_MODELS), {"allam", "jais2", "fanar"})

    def test_allam_is_national_first_priority(self):
        meta = ARABIC_MODELS["allam"]
        self.assertEqual(meta["country"], "السعودية")
        self.assertEqual(meta["priority"], 1)
        self.assertIn("سدايا", meta["org"])

    def test_jais2_open_weights_declared(self):
        meta = ARABIC_MODELS["jais2"]
        self.assertIn("arXiv", meta["note"])
        self.assertEqual(meta["country"], "الإمارات")

    def test_unknown_provider_guides_with_list(self):
        with self.assertRaises(ValueError) as ctx:
            ArabicCloudProvider("gpt")
        self.assertIn("allam", str(ctx.exception))

    def test_get_provider_dispatch(self):
        self.assertIsInstance(get_provider(), DeterministicProvider)
        self.assertIsInstance(get_provider("allam"), ArabicCloudProvider)


class TestConsentGate(unittest.TestCase):
    """بوابة الإذن المزدوجة: بلا إذن ونقطة نهاية → لا شبكة إطلاقاً."""

    def setUp(self):
        self.prov = ArabicCloudProvider("allam", timeout_s=3)

    def test_default_is_offline(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("RASAN_ALLOW_CLOUD", None)
            os.environ.pop("RASAN_ALLAM_ENDPOINT", None)
            self.assertFalse(self.prov.available())
            self.assertEqual(self.prov.endpoint(), "")   # لا نهايات مخترعة
            self.assertIn("غير مصرح", self.prov.unavailable_reason())

    def test_consent_without_endpoint_still_offline(self):
        with mock.patch.dict(os.environ,
                             {"RASAN_ALLOW_CLOUD": "1"}, clear=False):
            os.environ.pop("RASAN_ALLAM_ENDPOINT", None)
            self.assertFalse(self.prov.available())
            self.assertIn("RASAN_ALLAM_ENDPOINT",
                          self.prov.unavailable_reason())

    def test_available_with_consent_and_endpoint(self):
        env = {"RASAN_ALLOW_CLOUD": "1",
               "RASAN_ALLAM_ENDPOINT": "http://127.0.0.1:9/v1/chat"}
        with mock.patch.dict(os.environ, env, clear=False):
            self.assertTrue(self.prov.available())

    def test_chat_refuses_without_consent(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("RASAN_ALLOW_CLOUD", None)
            result = self.prov.chat("ما الأخبار؟")
        self.assertFalse(result["ok"])
        self.assertTrue(result["fallback"])
        self.assertIn("غير مصرح", result["reason"])

    def test_chat_falls_back_to_deterministic_on_dead_endpoint(self):
        env = {"RASAN_ALLOW_CLOUD": "1",
               "RASAN_ALLAM_ENDPOINT": "http://127.0.0.1:9/v1/chat"}
        with mock.patch.dict(os.environ, env, clear=False):
            result = self.prov.chat("ما الأخبار؟")
        self.assertFalse(result["ok"])
        self.assertTrue(result["fallback"])
        self.assertIn("فشل استدعاء", result["reason"])
        # النص الاحتياطي قالب حتمي — لا اختراع
        self.assertIn("الفكرة", result["text"])


class TestProviderStatus(unittest.TestCase):
    def test_status_lists_everything(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("RASAN_ALLOW_CLOUD", None)
            rows = provider_status()
        names = [r["name"] for r in rows]
        self.assertIn("deterministic", names)
        for key in ARABIC_MODELS:
            self.assertIn(f"arabic:{key}", names)
        arabic_rows = [r for r in rows if r["name"].startswith("arabic:")]
        self.assertTrue(all(not r["available"] for r in arabic_rows))
        self.assertTrue(all(r["reason"] for r in arabic_rows))

    def test_deterministic_always_available(self):
        rows = provider_status()
        det = [r for r in rows if r["name"] == "deterministic"][0]
        self.assertTrue(det["available"])


class TestCloudResponseCap(unittest.TestCase):
    """الموجة الخامسة — توصية 5: استجابة السحابة فوق السقف المعلن
    تُرفض وتُعلن وتسقط للحتمي — لا ابتلاع ذاكرة."""

    def _chat_with(self, payload):
        env = {"RASAN_ALLOW_CLOUD": "1",
               "RASAN_ALLAM_ENDPOINT": "http://allam.example/chat"}
        resp = mock.MagicMock()
        resp.read.return_value = payload
        ctx = mock.MagicMock()
        ctx.__enter__.return_value = resp
        with mock.patch.dict(os.environ, env, clear=False):
            with mock.patch("urllib.request.urlopen", return_value=ctx):
                return ArabicCloudProvider("allam").chat("مرحبا")

    def test_oversized_response_rejected_declared(self):
        res = self._chat_with(b"x" * (1_000_001))
        self.assertFalse(res["ok"])
        self.assertTrue(res["fallback"])
        self.assertIn("يتجاوز السقف", res["reason"])

    def test_within_cap_response_parses_normally(self):
        payload = json.dumps(
            {"choices": [{"message": {"content": "جواب محدد"}}]}
        ).encode("utf-8")
        res = self._chat_with(payload)
        self.assertTrue(res["ok"])
        self.assertEqual(res["text"], "جواب محدد")


if __name__ == "__main__":
    unittest.main(verbosity=2)
