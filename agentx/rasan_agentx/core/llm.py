"""llm — طبقة مزود اللغة: واجهة واحدة، مزود حتمي افتراضياً.

مبدأ الخطة: المزود يقترح ولا يقرر، وما بلا مزود لغوي يعمل حتمياً.
- DeterministicProvider: تبريرات قالبية رباعية اللغة — صفر اختراع، صفر
  شبكة، نتائج قابلة لإعادة الإنتاج (وهو المزود في كل الاختبارات والقياس).
- ZaiCliProvider: جسر اختياري لأداة z-ai السطرية عند توفرها — يفشل
  بنظافة ويُسقط للمزود الحتمي إذا لم تتوفر البيئة.
- ArabicCloudProvider (v0.3.0 — البند 8 من خريطة الإثراء): مزودات عربية
  سحابية اختيارية (ALLaM وJais 2 وFanar) ببوابة إذن مزدوجة: لا استدعاء
  إلا بعد المزج بين (1) إذن صريح RASAN_ALLOW_CLOUD=1 و(2) نقطة نهاية
  مقروءة من البيئة — لا نهايات مخترعة، والفشل يعود للقالب الحتمي، فالافتراضي
  يبقى بلا شبكة دائماً.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional

from rasan_agentx.arabic import detect_language

_THOUGHT_TEMPLATES = {
    "ar": "الفكرة: {goal} — أستخدم الأداة '{tool}' لأنها الأداة المسجلة "
          "المخصصة لهذا الهدف، ومدخلاتها قادمة من بيانات المهمة بعد "
          "التحقق من مخططها.",
    "en": "Thought: {goal} — I will use the '{tool}' tool, the registered "
          "tool for this goal, with inputs taken from the task data "
          "after schema validation.",
    "fr": "Pensée : {goal} — j'utilise l'outil '{tool}', l'outil enregistré "
          "pour cet objectif, avec des entrées validées par le schéma.",
    "es": "Pensamiento: {goal} — uso la herramienta '{tool}', la "
          "herramienta registrada para este objetivo, con entradas "
          "validadas por el esquema.",
}


class DeterministicProvider:
    """مزود حتمي: فكرة قالبية بلا شبكة — المرجع في القياس والاختبار."""

    name = "deterministic"

    def think(self, text: str, tool: str, goal: str = "تنفيذ الخطوة") -> str:
        lang = detect_language(text)
        return _THOUGHT_TEMPLATES[lang].format(goal=goal, tool=tool)


class ZaiCliProvider(DeterministicProvider):
    """جسر اختياري: z-ai على السطر — عند غيابه يعود للقالب الحتمي."""

    name = "zai-cli"

    def __init__(self, binary: str = "z-ai") -> None:
        self._binary = binary
        self.available = shutil.which(binary) is not None

    def think(self, text: str, tool: str, goal: str = "تنفيذ الخطوة") -> str:
        if not self.available:
            return super().think(text, tool, goal)
        try:
            prompt = (f"في سطر واحد: لماذا الأداة {tool} مناسبة لهذا الطلب؟ "
                      f"الطلب: {text[:300]}")
            p = subprocess.run([self._binary, "chat", "-p", prompt],
                               capture_output=True, text=True, timeout=20,
                               check=False)
            out = (p.stdout or "")[:100_000]   # سقف حجم القراءة المعلن
            if p.returncode == 0 and out.strip():
                return out.strip().splitlines()[0][:200]
        except Exception:  # noqa: BLE001 — الجسر اختياري ولا يهدم المسار
            pass
        return super().think(text, tool, goal)


_CONSENT_ENV = "RASAN_ALLOW_CLOUD"

# سقف حجم استجابة السحابة المعلن (بايت) — الفائض يُرفض ويُعلن ويُسقط
# للمزود الحتمي، فلا استجابة شاذة تبتلع الذاكرة
_MAX_CLOUD_RESPONSE = 1_000_000

# البند 8 — سجل النماذج العربية المعلن: الأولوية بحكم سيادة البيانات،
# ونقاط النهاية تُقرأ من البيئة ولا تُخترع أبداً.
ARABIC_MODELS: Dict[str, Dict[str, Any]] = {
    "allam": {
        "label": "ALLaM", "org": "سدايا (SDAIA)", "country": "السعودية",
        "priority": 1,
        "note": "النموذج الوطني السعودي — الأولوية الأولى بحكم سيادة "
                "البيانات داخل المملكة",
    },
    "jais2": {
        "label": "Jais 2", "org": "MBZUAI / Inception",
        "country": "الإمارات", "priority": 2,
        "note": "عائلة مفتوحة الأوزان (arXiv:2608.13580) — قابلة "
                "للاستضافة الذاتية على خوادم رسان",
    },
    "fanar": {
        "label": "Fanar", "org": "QCRI", "country": "قطر", "priority": 3,
        "note": "خيار بحثي إقليمي — مرجع ثالث في سجل المزودات",
    },
}


class ArabicCloudProvider(DeterministicProvider):
    """مزود عربي سحابي اختياري: إذن مزدوج قبل أي استدعاء شبكة.

    العقد المقفل:
    - بلا إذن RASAN_ALLOW_CLOUD=1 → لا شبكة إطلاقاً، وstatus يعلن السبب.
    - بلا نقطة نهاية RASAN_<KEY>_ENDPOINT → لا شبكة، والسبب يعلن.
    - بالإذن والنهاية معاً: استدعاء JSON مرن بأمهات قصيرة، وأي فشل
      (رفض/مهلة/صيغة) يعود للقالب الحتمي معلناً — لا اختراع ولا هدم مسار.
    """

    def __init__(self, key: str, timeout_s: int = 15) -> None:
        if key not in ARABIC_MODELS:
            raise ValueError(
                f"مزود عربي غير معروف: '{key}' — المتاح: "
                f"{sorted(ARABIC_MODELS)}")
        self.key = key
        self.meta = ARABIC_MODELS[key]
        self.name = f"arabic:{key}"
        self.timeout_s = timeout_s

    def endpoint(self) -> str:
        return os.environ.get(f"RASAN_{self.key.upper()}_ENDPOINT", "")

    def consented(self) -> bool:
        return os.environ.get(_CONSENT_ENV) == "1"

    def available(self) -> bool:
        return self.consented() and bool(self.endpoint())

    def unavailable_reason(self) -> str:
        if not self.consented():
            return (f"السحابة غير مصرح بها — السماح الصريح يتطلب "
                    f"{_CONSENT_ENV}=1 (الافتراضي بلا شبكة محفوظ)")
        if not self.endpoint():
            return (f"نقطة نهاية {self.meta['label']} غير مضبوطة — "
                    f"اضبط RASAN_{self.key.upper()}_ENDPOINT (لا نهايات "
                    f"مخترعة)")
        return ""

    def chat(self, text: str, max_chars: int = 600) -> Dict[str, Any]:
        """محادثة عبر المزود العربي — أو عودة حتمية معلنة عند أي عائق."""
        if not self.available():
            return {"ok": False, "provider": self.name,
                    "reason": self.unavailable_reason(), "fallback": True,
                    "text": super().think(text, "بدون أداة")}
        try:
            body = json.dumps({
                "model": os.environ.get(
                    f"RASAN_{self.key.upper()}_MODEL", self.meta["label"]),
                "messages": [{"role": "user",
                              "content": text[:2000]}],
            }).encode("utf-8")
            req = urllib.request.Request(
                self.endpoint(), data=body,
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                raw = resp.read(_MAX_CLOUD_RESPONSE + 1)
            if len(raw) > _MAX_CLOUD_RESPONSE:
                raise ValueError(
                    f"حجم الاستجابة يتجاوز السقف المعلن "
                    f"({_MAX_CLOUD_RESPONSE} بايت) — مرفوض لا يُبتلع "
                    f"بالذاكرة")
            data = json.loads(raw.decode("utf-8", "replace"))
            content = self._extract_content(data)
            if content:
                return {"ok": True, "provider": self.name,
                        "text": content[:max_chars], "fallback": False,
                        "reason": None}
            raise ValueError("بنية الاستجابة غير مفهومة: لا حقل محتوى "
                             "معروف فيها")
        except Exception as exc:  # noqa: BLE001 — الفشل يعود للحتمي معلناً
            return {"ok": False, "provider": self.name,
                    "reason": f"فشل استدعاء {self.meta['label']}: "
                              f"{type(exc).__name__}: {exc}",
                    "fallback": True,
                    "text": super().think(text, "بدون أداة")}

    @staticmethod
    def _extract_content(data: Any) -> str:
        """استخراج مرن: يفهم البنية الشائعة (choices[0].message.content)
        أو نصاً مجرداً — وما لا يفهمه يرفضه ولا يخترع."""
        if isinstance(data, str):
            return data.strip()
        if isinstance(data, dict):
            choices = data.get("choices")
            if isinstance(choices, list) and choices:
                msg = choices[0].get("message") if isinstance(
                    choices[0], dict) else None
                if isinstance(msg, dict) and isinstance(
                        msg.get("content"), str):
                    return msg["content"].strip()
                if isinstance(choices[0], dict) and isinstance(
                        choices[0].get("text"), str):
                    return choices[0]["text"].strip()
            if isinstance(data.get("content"), str):
                return data["content"].strip()
        return ""


def provider_status() -> List[Dict[str, Any]]:
    """حالة كل المزودات معلنة — لوحة فحص لرسان وللاختبارات."""
    rows = [{"name": "deterministic", "kind": "حتمي",
             "available": True, "reason": "",
             "note": "الافتراضي الدائم — بلا شبكة وبلا مفاتيح"}]
    zai = ZaiCliProvider()
    rows.append({"name": zai.name, "kind": "جسر سطري",
                 "available": bool(zai.available),
                 "reason": "" if zai.available else "أداة z-ai غير مثبتة",
                 "note": "اختياري — يسقط للقالب الحتمي عند الغياب"})
    for key, meta in sorted(ARABIC_MODELS.items(),
                            key=lambda kv: kv[1]["priority"]):
        prov = ArabicCloudProvider(key)
        rows.append({"name": prov.name, "kind": "عربي سحابي اختياري",
                     "available": prov.available(),
                     "reason": prov.unavailable_reason(),
                     "note": f"{meta['org']} ({meta['country']}) — "
                             f"{meta['note']}"})
    return rows


def get_provider(name: Optional[str] = None):
    """مصنع المزود الوحيد — الافتراضي حتمي دائماً."""
    if name == "zai-cli":
        return ZaiCliProvider()
    if name in ARABIC_MODELS:
        return ArabicCloudProvider(name)
    return DeterministicProvider()
