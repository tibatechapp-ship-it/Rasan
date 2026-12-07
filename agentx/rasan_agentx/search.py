"""search — البحث بمزودين: z-ai حقيقي (شبكة) + نصوص محلية مسندة (حتمي).

العقد المقفل: كل نتيجة تحمل المصدر والاقتباس الحرفي والرابط؛ ما لم يوجد
يُعلن غائباً بلا نتائج مخترعة. الاختبارات والقياس على المزود المحلي
(حتمي 100%)، والبحث الحقيقي عبر z-ai اختياري يفشل بنظافة.
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
from typing import Any, Dict, List, Optional

from rasan_agentx.arabic import keywords, normalize

# سقف حجم مخرجات أداة z-ai المعلن (حرف) — الفائض مقطوع قبل التحليل
_MAX_ZAI_OUT = 200_000

# نصوص محلية مسندة — الغرض: اختبار حتمي + عمل بلا شبكة
_LOCAL_DOCS: List[Dict[str, str]] = [
    {"id": "agentx-1", "title": "AgentX محرك قواعدي ضد الهلوسة",
     "text": "AgentX محرك قواعدي بأربع لغات بشرية وثمان لغات برمجة، "
             "كل جواب يخرج ببوابة أدلة، والمجهول يعلن صراحة. التقييم "
             "الخصمي 40 من 40 بمدقق مستقل.",
     "source": "local://agentx/overview"},
    {"id": "rasan-1", "title": "راسان تطبيق تواصل",
     "text": "راسان تطبيق تواصل فوري يشبه سجنال وواتساب، والوكيل إضافة "
             "لقدراته يجيب على مستخدميه صغيراً وكبيراً: بحث، تخصص، تقارير "
             "بي دي اف، وإدارة مشاريع.",
     "source": "local://rasan/overview"},
    {"id": "aci-1", "title": "واجهة الوكيل-الحاسوب ACI",
     "text": "واجهة الوكيل الحاسوبية ACI تصمم الأدوات للوكيل: مدخلات "
             "مقيدة بالمخطط، رسائل خطأ تصلح المسار، ومخرج قابل للتحقق "
             "بسجل تدقيق كامل.",
     "source": "local://aci/design"},
    {"id": "react-1", "title": "حلقة ReAct",
     "text": "حلقة ReAct تنظم عمل الوكيل: فكرة ثم فعل ثم ملاحظة، مع "
             "فشل سريع بلا تكرار أعمى، وسلسلة أدلة قابلة لإعادة البناء.",
     "source": "local://react/loop"},
    {"id": "acoala-1", "title": "ذاكرة CoALA",
     "text": "ذاكرة CoALA ثلاثية الطبقات: عامل للمهمة الجارية، عرضية "
             "للنواتج السابقة، وتصريحية للحقائق والدروس المكتسبة.",
     "source": "local://coala/memory"},
    {"id": "pdf-1", "title": "توليد تقارير PDF عربية",
     "text": "توليد PDF عربي يتطلب تشكيل الحروف عبر arabic_reshaper وترتيب "
             "الاتجاه عبر bidi، ثم خط يدعم الأشكال العربية مثل DejaVuSans.",
     "source": "local://pdf/arabic"},
]


class SearchResult(dict):
    """نتيجة واحدة: مصدر + عنوان + اقتباس حرفي + رابط."""


class SearchProvider:
    name = "base"

    def search(self, query: str, k: int = 3) -> List[SearchResult]:
        raise NotImplementedError


class LocalCorpusProvider(SearchProvider):
    """بحث حتمي في النصوص المحلية: تقاطع كلمات + اقتباس حرفي من المستند."""

    name = "local-corpus"

    def search(self, query: str, k: int = 3) -> List[SearchResult]:
        qk = [t for t in keywords(query) if len(t) >= 3]
        scored = []
        for doc in _LOCAL_DOCS:
            hay = normalize(doc["title"] + " " + doc["text"]).lower()
            score = sum(1 for t in qk if t in hay)
            if score:
                quote = self._best_sentence(doc["text"], qk)
                scored.append((score, doc["id"],
                               SearchResult(source=doc["source"],
                                            title=doc["title"],
                                            quote=quote, url=doc["source"],
                                            provider=self.name)))
        scored.sort(key=lambda t: (-t[0], t[1]))
        return [r for _, _, r in scored[:k]]

    @staticmethod
    def _best_sentence(text: str, qk: List[str]) -> str:
        sentences = re.split(r"(?<=[.!؟?])\s+", text)
        best, best_score = "", -1
        for s in sentences:
            hay = normalize(s).lower()
            score = sum(1 for t in qk if t in hay)
            if score > best_score:
                best, best_score = s.strip(), score
        return best


class ZaiSearchProvider(SearchProvider):
    """بحث ويب حقيقي عبر أداة z-ai السطرية — يفشل بنظافة عند الغياب."""

    name = "zai-web"

    def __init__(self, binary: str = "z-ai", timeout: int = 30) -> None:
        self._binary = binary
        self._timeout = timeout
        self.available = shutil.which(binary) is not None

    def search(self, query: str, k: int = 3) -> List[SearchResult]:
        if not self.available:
            raise RuntimeError(
                "أداة z-ai غير متوفرة على هذا الجهاز — استخدم المزود "
                "المحلي أو ثبّت الأداة")
        args = json.dumps({"query": query, "num": k}, ensure_ascii=False)
        proc = subprocess.run(
            [self._binary, "function", "-n", "web_search", "-a", args],
            capture_output=True, text=True, timeout=self._timeout,
            check=False)
        if proc.returncode != 0:
            raise RuntimeError(f"فشل البحث عبر z-ai: "
                               f"{proc.stderr.strip()[:150]}")
        raw_out = proc.stdout[:_MAX_ZAI_OUT]   # سقف حجم القراءة المعلن
        start = raw_out.find("[")
        if start < 0:
            raise RuntimeError("استجابة البحث بلا بيانات JSON")
        # raw_decode: يتجاهل ما بعد المصفوفة (شعارات SDK في النهاية)
        raw, _ = json.JSONDecoder().raw_decode(raw_out[start:])
        results = []
        for item in raw[:k]:
            results.append(SearchResult(
                source=item.get("host_name", "web"),
                title=item.get("name", ""),
                quote=(item.get("snippet") or "")[:300],
                url=item.get("url", ""),
                provider=self.name))
        return results


class SearchService:
    """خدمة البحث: مزود أساسي + احتياطي محلي — والنتيجة تحمل مزودها."""

    def __init__(self, primary: Optional[SearchProvider] = None,
                 fallback: Optional[SearchProvider] = None) -> None:
        self.primary = primary or ZaiSearchProvider()
        self.fallback = fallback or LocalCorpusProvider()

    def search(self, query: str, k: int = 3) -> Dict[str, Any]:
        provider = self.primary.name
        try:
            results = self.primary.search(query, k)
        except Exception as exc:  # noqa: BLE001 — الفشل بنظافة يعلن سببه
            provider = self.fallback.name
            results = self.fallback.search(query, k)
            note = f"المزود الأساسي فشل ({str(exc)[:120]}) — الحدث للمحلي"
        else:
            note = ""
        return {"query": query, "provider": provider, "results": results,
                "count": len(results),
                "declared": ("لا نتائج — الغائب يعلن ولا يُخترع"
                             if not results else ""),
                "note": note}


def _tool_web_search(query: str, k: int = 3,
                     service: Optional[SearchService] = None) -> Dict:
    return (service or SearchService()).search(query, k)
