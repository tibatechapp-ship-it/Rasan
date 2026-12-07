"""builtin — الأدوات الحتمية المدمجة: ثماني أدوات بمدقق قابل لإعادة الحساب.

كل أداة: مدخلات معلنة بالمخطط، حساب نظيف بلا تأثيرات جانبية، وفشل يعلن
سببه. لا اختراع: ما لا يُحسب يُعلن.
"""
from __future__ import annotations

import ast
import operator
from collections import Counter
from datetime import date, timedelta
from typing import Any, Dict, List

from rasan_agentx.tools.registry import ParamSpec, ToolRegistry, ToolSpec

_MAX_EXPR = 200
_MAX_RESULT = 10 ** 15

_BIN_OPS = {ast.Add: operator.add, ast.Sub: operator.sub,
            ast.Mult: operator.mul, ast.Div: operator.truediv,
            ast.Mod: operator.mod, ast.Pow: operator.pow,
            ast.FloorDiv: operator.floordiv}


def _calc(expr: str) -> Any:
    """تقييم تعبير حسابي عبر شجرة AST بقائمة عمليات بيضاء — لا eval."""
    if not expr or not expr.strip():
        raise ValueError("التعبير فارغ — أرسل تعبيراً حسابياً مثل '12*7+3'")
    if len(expr) > _MAX_EXPR:
        raise ValueError(f"طول التعبير {len(expr)} يتجاوز الحد {_MAX_EXPR}")

    def ev(node: ast.AST) -> Any:
        if isinstance(node, ast.Expression):
            return ev(node.body)
        if isinstance(node, ast.Constant):
            if isinstance(node.value, (int, float)) \
                    and not isinstance(node.value, bool):
                return node.value
            raise ValueError(f"ثابت غير رقمي داخل التعبير: {node.value!r}")
        if isinstance(node, ast.BinOp) and type(node.op) in _BIN_OPS:
            left, right = ev(node.left), ev(node.right)
            if isinstance(node.op, ast.Pow) and (
                    abs(right) > 200 or abs(left) > 10 ** 6):
                # حارس قبل الحساب: 9**9**9 يلتهم دقائق وذاكرة إن حُسب أولاً
                raise ValueError(
                    "القوة خارج الحد الآمن — المسموح: قاعدة ≤ 10^6 وأس "
                    f"≤ 200 (وصل: {left}**{right})")
            result = _BIN_OPS[type(node.op)](left, right)
            if isinstance(result, int) and abs(result) > _MAX_RESULT:
                raise ValueError(f"ناتج وسيط يتجاوز الحد {_MAX_RESULT} — "
                                 f"قلّل القوى أو قسّم التعبير")
            return result
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd,
                                                                 ast.USub)):
            v = ev(node.operand)
            return v if isinstance(node.op, ast.UAdd) else -v
        raise ValueError(f"عنصر غير مسموح في التعبير: "
                         f"{type(node).__name__} — العمليات المسموحة: "
                         f"+ - * / % ** والأقواس")

    try:
        result = ev(ast.parse(expr, mode="eval"))
    except ZeroDivisionError:
        raise ValueError("القسمة على صفر غير معرفة — أرسل مقاما غير صفري")
    if abs(result) > _MAX_RESULT:
        raise ValueError(f"الناتج يتجاوز الحد {_MAX_RESULT}")
    if isinstance(result, float):
        result = round(result, 10)
        if result == int(result):
            result = int(result)
    return result


def _text_stats(text: str) -> Dict[str, Any]:
    words = [w for w in text.split() if w]
    terminators = ".!؟?…"
    sentences = sum(1 for ch in text if ch in terminators)
    if words and text.rstrip()[-1] not in terminators:
        sentences += 1
    chars = len(text)
    chars_ns = len("".join(words))
    avg = round(sum(len(w) for w in words) / len(words), 2) if words else 0.0
    return {"words": len(words), "sentences": sentences, "chars": chars,
            "chars_no_spaces": chars_ns, "avg_word_len": avg,
            "definition": "الكلمات بالفصل عن الفراغات؛ الجمل بعلامات .!؟?…"}


def _sort_items(items: List[Any], reverse: bool = False) -> Dict[str, Any]:
    if not items:
        raise ValueError("القائمة فارغة — لا يوجد ما يُرتب")
    if all(isinstance(x, (int, float)) and not isinstance(x, bool)
           for x in items):
        ordered = sorted(items, reverse=reverse)
        kind = "أرقام"
    elif all(isinstance(x, str) for x in items):
        ordered = sorted(items, reverse=reverse)
        kind = "نصوص (ترتيب نقاط يونيكود)"
    else:
        raise ValueError("القائمة يجب أن تكون أرقاماً كلها أو نصوصاً كلها "
                         "— الأنواع المختلطة ترفض ولا تُرتب بصمت")
    return {"ordered": ordered, "kind": kind}


def _search_list(items: List[str], query: str) -> Dict[str, Any]:
    matches = [it for it in items if str(query).lower() in str(it).lower()]
    return {"matches": matches, "count": len(matches),
            "note": "بحث حرفي (substring) — لا اقتراح ولا تخمين"}


def _json_transform(data: Dict[str, Any], pick: List[str],
                    rename: Dict[str, str] = None) -> Dict[str, Any]:
    rename = rename or {}
    missing = [k for k in pick if k not in data]
    out: Dict[str, Any] = {}
    for k in pick:
        if k in data:
            out[rename.get(k, k)] = data[k]
    return {"picked": out, "declared_missing": missing,
            "note": "المفتاح المفقود يُعلن ولا يُخترع"}


def _table_summary(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    if not rows:
        raise ValueError("لا صفوف في الجدول — أرسل rows كقائمة قواميس")
    cols: List[str] = []
    for r in rows:
        for k in r:
            if k not in cols:
                cols.append(k)
    summary: Dict[str, Any] = {}
    for c in cols:
        vals = [r.get(c) for r in rows if r.get(c) is not None]
        if vals and all(isinstance(v, (int, float)) and not isinstance(v, bool)
                        for v in vals):
            summary[c] = {"kind": "رقمي", "count": len(vals),
                          "mean": round(sum(vals) / len(vals), 4),
                          "min": min(vals), "max": max(vals)}
        else:
            cnt = Counter(str(v) for v in vals)
            top = sorted(cnt.items(), key=lambda kv: (-kv[1], kv[0]))[0]
            summary[c] = {"kind": "فئوي", "count": len(vals),
                          "unique": len(cnt), "top": top[0],
                          "top_freq": top[1]}
    return {"columns": summary, "rows_count": len(rows)}


def _date_shift(date_str: str, days: int) -> Dict[str, Any]:
    try:
        d = date.fromisoformat(date_str)
    except ValueError as exc:
        raise ValueError(f"التاريخ '{date_str}' غير صالح — الصيغة المطلوبة "
                         f"YYYY-MM-DD ({exc})")
    shifted = d + timedelta(days=days)
    return {"from": date_str, "days": days, "result": shifted.isoformat()}


_UNIT_CATEGORIES: Dict[str, Dict[str, float]] = {
    "طول": {"km": 1000.0, "m": 1.0, "mile": 1609.344, "ft": 0.3048},
    "كتلة": {"kg": 1.0, "lb": 0.45359237},
    "حرارة": {"c": 1.0, "f": 1.0, "k": 1.0},
}


def _unit_convert(value: float, unit_from: str, unit_to: str) -> Dict[str, Any]:
    cat = next((c for c, u in _UNIT_CATEGORIES.items()
                if unit_from in u and unit_to in u), None)
    if cat is None:
        where_from = next((c for c, u in _UNIT_CATEGORIES.items()
                           if unit_from in u), None)
        hint = (f"وحدات '{unit_from}' موجودة في فئة '{where_from}'"
                if where_from else f"'{unit_from}' غير معروفة")
        raise ValueError(f"الوحدتان '{unit_from}' و '{unit_to}' غير قابلتين "
                         f"للتحويل بينهما — {hint}. الفئات المتاحة: "
                         f"{list(_UNIT_CATEGORIES)}")
    if cat == "حرارة":
        c = {"c": value, "f": (value - 32) * 5 / 9,
             "k": value - 273.15}[unit_from]
        res = {"c": c, "f": c * 9 / 5 + 32, "k": c + 273.15}[unit_to]
    else:
        res = value / _UNIT_CATEGORIES[cat][unit_from] \
            * _UNIT_CATEGORIES[cat][unit_to]
    return {"value": value, "from": unit_from, "to": unit_to,
            "result": round(res, 6), "category": cat}


def make_registry() -> ToolRegistry:
    """مصنع السجل الافتراضي: الأدوات الثماني المدمجة مسجلة وجاهزة."""
    reg = ToolRegistry()
    install_builtin_tools(reg)
    return reg


def install_builtin_tools(registry: ToolRegistry) -> None:
    """تسجيل الأدوات الثماني — نقطة التركيب الوحيدة."""
    registry.register(ToolSpec(
        "calc", "تقييم تعبير حسابي آمن (شجرة AST بقائمة عمليات بيضاء)",
        [ParamSpec("expr", "str", max_len=_MAX_EXPR,
                   description="التعبير مثل 12*7+3")],
        _calc))
    registry.register(ToolSpec(
        "text_stats", "إحصاء نص: كلمات وجمل وأحرف بمتوسط الطول",
        [ParamSpec("text", "str", max_len=100_000,
                   description="النص المطلوب إحصاؤه")],
        _text_stats))
    registry.register(ToolSpec(
        "sort_items", "ترتيب قائمة (أرقام أو نصوص — لا خلط)",
        [ParamSpec("items", "list", max_len=10_000,
                   description="القائمة المطلوب ترتيبها"),
         ParamSpec("reverse", "bool", required=False,
                   description="ترتيب تنازلي؟")],
        _sort_items))
    registry.register(ToolSpec(
        "search_list", "بحث حرفي داخل قائمة نصوص",
        [ParamSpec("items", "list", max_len=10_000,
                   description="قائمة النصوص"),
         ParamSpec("query", "str", max_len=500,
                   description="المقطع المبحوث عنه حرفياً")],
        _search_list))
    registry.register(ToolSpec(
        "json_transform", "انتقاء مفاتيح وإعادة تسمية من قاموس",
        [ParamSpec("data", "dict", description="القاموس المصدر"),
         ParamSpec("pick", "list", max_len=100,
                   description="المفاتيح المطلوبة بالترتيب"),
         ParamSpec("rename", "dict", required=False,
                   description="خريطة إعادة التسمية")],
        _json_transform))
    registry.register(ToolSpec(
        "table_summary", "إحصاء جدول: أعمدة رقمية وفئوية بمصادر معلنة",
        [ParamSpec("rows", "list", max_len=50_000,
                   description="صفوف الجدول كقائمة قواميس")],
        _table_summary))
    registry.register(ToolSpec(
        "date_shift", "إزاحة تاريخ ISO بعدد أيام",
        [ParamSpec("date_str", "str",
                   description="التاريخ بصيغة YYYY-MM-DD"),
         ParamSpec("days", "int", min_value=-100_000, max_value=100_000,
                   description="عدد الأيام (سالب للماضي)")],
        _date_shift))
    registry.register(ToolSpec(
        "unit_convert", "تحويل وحدات (طول/كتلة/حرارة)",
        [ParamSpec("value", "float",
                   description="القيمة المطلوب تحويلها"),
         ParamSpec("unit_from", "str",
                   choices=sorted(u for cat in _UNIT_CATEGORIES.values()
                                  for u in cat),
                   description="وحدة المصدر"),
         ParamSpec("unit_to", "str",
                   choices=sorted(u for cat in _UNIT_CATEGORIES.values()
                                  for u in cat),
                   description="وحدة الهدف")],
        _unit_convert))
