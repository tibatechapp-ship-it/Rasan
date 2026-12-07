"""arabic — طبقة العربية: تطبيع، كشف لغة، استخراج كلمات مفتاحية.

الحتمية هنا أساس اتساق الوكيل رباعي اللغة: نفس النص بأي شكل (تشكيل،
تطويل، أرقام هندية، همزات مختلفة) يعطي نفس المفتاح — فلا يتغير مسار
الحل بتغير الكتابة.
"""
from __future__ import annotations

import re
from typing import Dict, List

# تشكيل + تطويل + علامات قرآنية
_AR_DIACRITICS = re.compile(r"[\u064B-\u0652\u0670\u0640\u06D6-\u06ED]")

_LETTER_MAP = str.maketrans({
    "أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا",   # توحيد الهمزات
    "ى": "ي",                                   # ألف مقصورة
    "ة": "ه",                                   # التاء المربوطة (للمطابقة فقط)
    "ؤ": "و", "ئ": "ي",
})

_DIGITS = str.maketrans({
    "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4",
    "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9",
    "۰": "0", "۱": "1", "۲": "2", "۳": "3", "۴": "4",
    "۵": "5", "۶": "6", "۷": "7", "۸": "8", "۹": "9",
})

_STOPWORDS = {
    "في", "من", "على", "الى", "عن", "هذا", "هذه", "ذلك", "التي", "الذي",
    "ما", "لا", "هو", "هي", "كان", "يكون", "مع", "ثم", "او", "أو", "كل",
    "the", "is", "are", "of", "and", "to", "in", "on", "for", "with",
    "this", "that", "it", "as", "at", "by", "be", "was", "a", "an",
    "le", "la", "les", "de", "des", "et", "est", "un", "une", "du",
    "el", "los", "las", "y", "es", "por", "para", "con", "una", "uno",
}

# بصمات الكلمات الوظيفية لكشف اللغة (الأغلبية تفوز، التعادل → عربي بحرف عربي
# موجود وإلا إنجليزي)
_LANG_FINGERPRINTS: Dict[str, set] = {
    "ar": {"في", "من", "على", "الى", "عن", "هذا", "هذه", "الذي", "التي", "ما"},
    "en": {"the", "is", "of", "and", "to", "in", "that", "with", "for"},
    "fr": {"le", "la", "les", "de", "et", "est", "des", "une", "du", "pour"},
    "es": {"el", "los", "las", "y", "es", "de", "por", "para", "con", "una"},
}


def normalize(text: str) -> str:
    """تطبيع كامل: بلا تشكيل ولا تطويل، همزات موحدة، أرقام لاتينية."""
    if not isinstance(text, str):
        raise TypeError(f"normalize يتوقع نصاً، وصل {type(text).__name__}")
    out = text.translate(_LETTER_MAP).translate(_DIGITS)
    out = _AR_DIACRITICS.sub("", out)
    return re.sub(r"\s+", " ", out).strip()


def detect_language(text: str) -> str:
    """كشف اللغة بالكلمات الوظيفية — حتمي وقابل للشرح."""
    tokens = normalize(text).lower().split()
    if any("\u0600" <= ch <= "\u06FF" for ch in text) and not tokens:
        return "ar"
    scores = {lang: sum(1 for t in tokens if t in fp)
              for lang, fp in _LANG_FINGERPRINTS.items()}
    best = max(scores, key=lambda l: (scores[l], l == "ar"))
    if scores[best] == 0:
        return "ar" if any("\u0600" <= c <= "\u06FF" for c in text) else "en"
    return best


def _stem(word: str) -> str:
    """فك أداة التعريف «ال» — توحيد للمطابقة والاسترجاع (حتمي)."""
    if word.startswith("ال") and len(word) >= 5:
        return word[2:]
    return word


def keywords(text: str, k: int = 8) -> List[str]:
    """أهم الكلمات: بلا توقف ولا قصيرة — بالترتيب الحتمي للظهور، ومجذرة."""
    toks = normalize(text).lower().split()
    seen: List[str] = []
    for t in toks:
        t = _stem(t.strip(".,!؟?;:\"'()«»:،؛…"))
        if len(t) >= 3 and t not in _STOPWORDS and t not in seen:
            seen.append(t)
        if len(seen) >= k:
            break
    return seen


def extract_math_expr(text: str) -> str:
    """استخراج أطول تعبير حسابي من النص (بعد التطبيع) — أو سلسلة فارغة.

    يقبل الأرقام والعمليات والأقواس؛ يحول × ÷ ^ إلى صيغ بايثون.
    """
    t = normalize(text).replace("×", "*").replace("÷", "/").replace("^", "**")
    matches = re.findall(r"[\d\.\s\+\-\*/\(\)%]+", t)
    if not matches:
        return ""
    expr = max(matches, key=lambda m: len(re.findall(r"\d", m)))
    expr = re.sub(r"\*{3,}", "**", expr)          # لا قوى مركبة غريبة
    return re.sub(r"\s+", "", expr)
