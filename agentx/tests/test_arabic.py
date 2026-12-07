import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.arabic import (detect_language, extract_math_expr,
                                 keywords, normalize)


class TestNormalize(unittest.TestCase):
    def test_strips_diacritics_and_tatweel(self):
        # ئ→ي توحيد مقصود لمطابقة المتغيرات الإملائية
        self.assertEqual(normalize("اُحصِ إحصائيات النَّص التـالي"),
                         "احص احصاييات النص التالي")

    def test_unifies_alef_and_letters(self):
        self.assertEqual(normalize("أحمد إبراهيم آصف ى"),
                         "احمد ابراهيم اصف ي")

    def test_arabic_digits_to_latin(self):
        self.assertEqual(normalize("السعر ١٢٥ ريالاً"), "السعر 125 ريالا")

    def test_non_string_rejected(self):
        with self.assertRaises(TypeError):
            normalize(123)  # type: ignore[arg-type]


class TestDetectLanguage(unittest.TestCase):
    def test_four_languages(self):
        self.assertEqual(detect_language("احسب مجموع الجدول في الملف"), "ar")
        self.assertEqual(detect_language("calculate the sum of the table"),
                         "en")
        self.assertEqual(detect_language("le total de la table est"), "fr")
        self.assertEqual(detect_language("el total de la tabla y es"), "es")

    def test_arabic_script_fallback(self):
        self.assertEqual(detect_language("شعار الشركة"), "ar")


class TestKeywords(unittest.TestCase):
    def test_stopwords_and_order(self):
        kws = keywords("احسب مجموع الفاتورة في الملف ثم احسب الضريبة")
        self.assertNotIn("في", kws)
        self.assertNotIn("ثم", kws)
        self.assertEqual(kws[0], "احسب")

    def test_math_extraction(self):
        self.assertEqual(extract_math_expr("احسب 12*7+3 الآن"), "12*7+3")
        self.assertEqual(extract_math_expr("احسب ٤ × ٥ + ٢"), "4*5+2")
        self.assertEqual(extract_math_expr("حوّل 10 km"), "10")
        self.assertEqual(extract_math_expr("لا أرقام هنا"), "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
