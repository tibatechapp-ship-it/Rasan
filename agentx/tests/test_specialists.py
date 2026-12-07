import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.tools.full import make_full_registry
from rasan_agentx.specialists import (SPECIALISTS, SpecialistAgent,
                                      detect_specialist)
from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Task
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.tools.builtin import make_registry


class TestDetection(unittest.TestCase):
    def test_four_domains_bilingual(self):
        self.assertEqual(detect_specialist("احسب ضريبة الفاتورة"), "finance")
        self.assertEqual(detect_specialist("يوجد خطأ في الكود"), "tech")
        self.assertEqual(detect_specialist("أنشئ مشروع جديد ومهامه"),
                         "projects")
        self.assertEqual(detect_specialist("ابحث عن أخبار اليوم"), "knowledge")
        self.assertEqual(detect_specialist("مرحبا بك"), "general")
        self.assertEqual(detect_specialist("calculate the invoice tax"),
                         "finance")

    def test_signs_are_normalized(self):
        # كل بصمة مطبَّعة: لا تاء مربوطة ولا همزات مفككة
        for profile in SPECIALISTS.values():
            for s in profile["keywords"]:
                self.assertNotIn("ة", s)
                self.assertNotIn("أ", s)


class TestScopeEnforcement(unittest.TestCase):
    def test_out_of_scope_tool_rejected_before_execution(self):
        # السجل الكامل: لو نُفذت الأداة لخلّف ملف مشروع — البوابة تمنع قبله
        import tempfile

        from rasan_agentx.projects import ProjectStore
        from rasan_agentx.tools.full import make_full_registry
        tmp = tempfile.mkdtemp(prefix="rasan-scope-")
        store = ProjectStore(f"{tmp}/proj")
        agent = ReActAgent(make_full_registry(store=store,
                                              search_provider="local"),
                           AgentMemory())
        sagent = SpecialistAgent(agent, "finance")
        # بيانات مشروع → أدوات المشروع خارج نطاق المالي
        outcome, contract = sagent.solve(Task(
            "S1", "مشروع مالي للفاتورة",
            {"project_id": "s1p", "title": "غير مسموح"}))
        self.assertFalse(outcome.ok)
        self.assertIsNone(outcome.answer)
        self.assertIn("خارج نطاق", outcome.declared_unknown)
        self.assertIn("قبل التنفيذ", outcome.declared_unknown)
        # الاسم الفاصل: لا أثر جانبي — المجلد فارغ
        self.assertEqual(store.list_ids(), [])

    def test_in_scope_tool_passes_with_contract(self):
        agent = ReActAgent(make_registry(), AgentMemory())
        sagent = SpecialistAgent(agent, "finance")
        outcome, contract = sagent.solve(Task("S2", "احسب الضريبة: 100*0.15",
                                              {}))
        self.assertTrue(outcome.ok)
        self.assertEqual(outcome.answer, 15)
        self.assertTrue(contract)
        self.assertIn("وليست مشورة مالية", contract[0])


class TestNonMutatingScope(unittest.TestCase):
    """الموجة الخامسة — توصية 3: نطاق التخصص على وكيل مخصص يشارك
    السجل والذاكرة — لا عدوان على الوكيل الممرر ويبقى بكامل نطاقه."""

    def test_specialist_does_not_mutate_shared_agent(self):
        agent = ReActAgent(make_full_registry(search_provider="local"))
        s = SpecialistAgent(agent, "finance")
        self.assertIsNot(s.agent, agent)
        self.assertIsNone(agent.allowed_tools)   # لم يُلمس أصلاً
        self.assertEqual(s.agent.allowed_tools,
                         set(SPECIALISTS["finance"]["allowed"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
