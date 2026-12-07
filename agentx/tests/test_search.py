import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.projects import ProjectStore
from rasan_agentx.search import (LocalCorpusProvider, SearchService,
                                 ZaiSearchProvider)
from rasan_agentx.tools.full import make_full_registry


class TestLocalCorpus(unittest.TestCase):
    def test_hit_with_literal_quote_and_source(self):
        results = LocalCorpusProvider().search("ما هو AgentX والهلوسة", k=3)
        self.assertTrue(results)
        top = results[0]
        self.assertTrue(top["quote"])            # اقتباس حرفي من المتن
        self.assertTrue(top["source"].startswith("local://"))
        self.assertIn("AgentX", top["title"])

    def test_quote_is_literal_from_document_body(self):
        results = LocalCorpusProvider().search("تشكيل pdf عربي", k=2)
        self.assertTrue(results)
        self.assertIn("تشكيل", results[0]["quote"])

    def test_miss_declared_empty(self):
        results = LocalCorpusProvider().search("وصفة كيك الجدة السرية", k=3)
        self.assertEqual(results, [])


class TestZaiProviderFailClean(unittest.TestCase):
    def test_missing_binary_raises_not_fabricates(self):
        provider = ZaiSearchProvider(binary="definitely-not-here-xyz")
        self.assertFalse(provider.available)
        with self.assertRaises(RuntimeError):
            provider.search("أي شيء", k=2)

    def test_service_falls_back_with_note(self):
        svc = SearchService(primary=ZaiSearchProvider(
            binary="definitely-not-here-xyz"))
        out = svc.search("AgentX", k=2)
        self.assertIn("فشل", out["note"])
        self.assertEqual(out["provider"], "local-corpus")


class TestSearchTool(unittest.TestCase):
    def test_registry_has_search_with_local_forced(self):
        tmp = tempfile.mkdtemp(prefix="rasan-t-")
        reg = make_full_registry(store=ProjectStore(f"{tmp}/p"),
                                 search_provider="local")
        obs = reg.run("web_search", {"query": "ذاكرة CoALA الطبقات"})
        self.assertTrue(obs.ok)
        self.assertEqual(obs.result["provider"], "local-corpus")
        self.assertTrue(obs.result["results"])

    def test_k_param_bounded(self):
        tmp = tempfile.mkdtemp(prefix="rasan-t-")
        reg = make_full_registry(store=ProjectStore(f"{tmp}/p"),
                                 search_provider="local")
        obs = reg.run("web_search", {"query": "راسان", "k": 99})
        self.assertFalse(obs.ok)
        self.assertIn("المسموح", obs.error)


if __name__ == "__main__":
    unittest.main(verbosity=2)
