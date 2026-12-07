"""specialists — طبقة التخصص: أخصائيون بمجالات وعقود إجابة ملزمة.

كل أخصائي: بصمة كلمات ثنائية اللغة + أدوات مسموحة + أسطر عقد تُلحق
بالجواب (مثلاً: الأرقام المالية ليست مشورة). التوجيه حتمي بالكلمات،
والأداة خارج نطاق التخصص تُرفض قبل التنفيذ — لا أثر جانبي ولا إجابة
خارج الاختصاص بثقة مزيفة.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from rasan_agentx.arabic import keywords, normalize
from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Outcome, Task
from rasan_agentx.core.memory import AgentMemory


SPECIALISTS: Dict[str, Dict[str, Any]] = {
    "finance": {
        "name_ar": "الأخصائي المالي",
        "keywords": ["مالية", "ميزانية", "فاتورة", "ضريبة", "ربح", "خسارة",
                     "سعر", "تكلفة", "finance", "budget", "invoice", "tax"],
        "allowed": ["calc", "table_summary", "json_transform",
                    "project_status", "text_stats"],
        "contract": ["تنبيه: الحسابات هنا حسابية حتمية وليست مشورة مالية."],
    },
    "tech": {
        "name_ar": "الأخصائي التقني",
        "keywords": ["كود", "برمجة", "خطأ", "خادم", "واجهة", "اختبار",
                     "code", "bug", "server", "api", "python"],
        "allowed": ["calc", "text_stats", "web_search", "pdf_read",
                    "search_list"],
        "contract": ["النطاق: تحليل وتحقق حتمي — لا تنفيذ لكود غير موثوق."],
    },
    "projects": {
        "name_ar": "أخصائي المشاريع",
        "keywords": ["مشروع", "مهام", "مهمة", "خطة عمل", "جدولة", "deadline",
                     "project", "task"],
        "allowed": ["project_create", "project_add_task", "project_complete",
                    "project_status", "project_list", "calc",
                    "table_summary"],
        "contract": ["كل تغيير على المشروع يُكتب في ملفه ويعاد حساب تقدمه."],
    },
    "knowledge": {
        "name_ar": "أخصائي المعرفة والبحث",
        "keywords": ["ابحث", "بحث", "معلومة", "مصدر", "من هو", "ما هي",
                     "search", "news", "اخبار", "أخبار"],
        "allowed": ["web_search", "search_list", "pdf_read", "text_stats"],
        "contract": ["كل نتيجة تحمل مصدرها واقتباسها الحرفي؛ الغائب يعلن."],
    },
    "general": {
        "name_ar": "الوكيل العام",
        "keywords": [],
        "allowed": [],   # الكل مسموح في العام
        "contract": [],
    },
}

_ORDER = ["finance", "tech", "projects", "knowledge"]

# تطبيع البصمات مرة واحدة عند التحميل: ة→ه وألفيات موحدة — وإلا فبصمة
# مكتوبة بالتاء المربوطة لن تطابق توكناً مطبَّعاً أبداً.
for _profile in SPECIALISTS.values():
    _profile["keywords"] = sorted({normalize(s)
                                   for s in _profile["keywords"]})
    _profile["sign_set"] = set(_profile["keywords"])


def detect_specialist(text: str) -> str:
    """توجيه حتمي: أول مجال تصطدم به كلمات الطلب — وإلا العام."""
    kws = set(keywords(text))
    for name in _ORDER:
        signs = SPECIALISTS[name]["sign_set"]
        for t in kws:
            if t in signs:
                return name
    # بصمات كلمات إنجليزية/فرنسية/إسبانية غير المجذرة (search/find وغيرها)
    joined = " ".join(keywords(text))
    for name in _ORDER:
        if any(s in joined for s in SPECIALISTS[name]["sign_set"]
               if s.isascii() and " " not in s):
            return name
    return "general"


class SpecialistAgent:
    """وكيل مقيَّد بنطاق أخصائي: أدوات مسموحة + عقد إجابة ملزم.

    القيد يُفرض قبل التنفيذ (بوابة allowed_tools داخل الوكيل) — الأداة
    خارج الاختصاص تُرفض بلا تنفيذ ولا أثر جانبي، لا رفض شكلي بعد وقوعه.
    """

    def __init__(self, agent: ReActAgent, domain: str) -> None:
        self.domain = domain
        self.profile = SPECIALISTS.get(domain, SPECIALISTS["general"])
        # نطاق التخصص على وكيل مخصص يشارك السجل والذاكرة والمزود —
        # لا عدوان على الوكيل الممرر: الوكيل الأصلي يبقى بكامل نطاقه
        # بعد حل المهمة، ويمكن مشاركة وكيل بين أخصائيين بلا تلويث
        # متبادل (كان التعديل يبقى عالقاً على الوكيل المشترك)
        self.agent = ReActAgent(
            agent.registry, agent.memory, provider=agent.provider,
            role=agent.role,
            allowed_tools=(set(self.profile["allowed"])
                           if self.profile["allowed"] else None))

    def solve(self, task: Task, journal=None) -> Tuple[Outcome, List[str]]:
        outcome = self.agent.solve(task, journal=journal)  # الرفض قبل التنفيذ
        return outcome, list(self.profile["contract"])
