"""planning — المخطِّط الحتمي: من طلب حر إلى خطة مقفلة بخطوات أدوات.

القاعدة: لا خطة بلا سند — كل خطوة تُبنى من بيانات المهمة أو من تعبير
مستخرج حرفياً من النص، ويُرفض بناء معامل مفقود بدل اختراعه. ما لا ينطبق
على أي قالب يُعلن مجهولاً مع أقرب القدرات المسجلة.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

from rasan_agentx.arabic import extract_math_expr, keywords, normalize
from rasan_agentx.tools.builtin import make_registry
from rasan_agentx.tools.registry import ToolRegistry

StepSpec = Tuple[str, Dict[str, Any], str]   # (tool, params, goal)


def _require(data: Dict[str, Any], key: str) -> Any:
    if key not in data or data[key] is None:
        raise KeyError(key)
    return data[key]


def _builder_calc(task, data) -> List[StepSpec]:
    expr = data.get("expr") or extract_math_expr(task.text)
    if not expr:
        raise KeyError("expr")
    return [("calc", {"expr": expr}, f"حساب التعبير {expr}")]


def _builder_sort(task, data) -> List[StepSpec]:
    items = _require(data, "items")
    params: Dict[str, Any] = {"items": items}
    if "reverse" in data:
        params["reverse"] = data["reverse"]
    return [("sort_items", params, "ترتيب القائمة")]


def _builder_search(task, data) -> List[StepSpec]:
    return [("search_list",
             {"items": _require(data, "items"),
              "query": _require(data, "query")},
             "بحث حرفي في القائمة")]


def _builder_stats(task, data) -> List[StepSpec]:
    text = data.get("text", task.text)
    return [("text_stats", {"text": text}, "إحصاء النص")]


def _builder_table(task, data) -> List[StepSpec]:
    return [("table_summary", {"rows": _require(data, "rows")},
             "إحصاء جدول البيانات")]


def _builder_json(task, data) -> List[StepSpec]:
    params = {"data": _require(data, "data"), "pick": _require(data, "pick")}
    if "rename" in data:
        params["rename"] = data["rename"]
    return [("json_transform", params, "انتقاء وإعادة تسمية")]


def _builder_date(task, data) -> List[StepSpec]:
    return [("date_shift",
             {"date_str": _require(data, "date_str"),
              "days": _require(data, "days")},
             "إزاحة التاريخ بعدد أيام")]


def _builder_unit(task, data) -> List[StepSpec]:
    return [("unit_convert",
             {"value": _require(data, "value"),
              "unit_from": _require(data, "unit_from"),
              "unit_to": _require(data, "unit_to")},
             "تحويل الوحدات")]


def _builder_websearch(task, data) -> List[StepSpec]:
    q = data.get("query")
    if not q:
        t = normalize(task.text)
        m = re.search(r"(?:ابحث عن|بحث عن|ابحث|بحث|search for|search)\s+(.+)",
                      t)
        q = re.sub(r"^(في |على |عن )+", "", m.group(1).strip()) if m else ""
    if not q:
        raise KeyError("query")
    return [("web_search", {"query": q[:300]}, "بحث بمصادر واقتباسات")]


def _builder_pdf(task, data) -> List[StepSpec]:
    params: Dict[str, Any] = {"title": data.get("title") or task.text[:60],
                              "sections": _require(data, "sections")}
    if data.get("out_name"):
        params["out_name"] = data["out_name"]
    return [("pdf_report", params, "توليد تقرير PDF عربي")]


def _builder_project(task, data) -> List[StepSpec]:
    pid = _require(data, "project_id")
    steps: List[StepSpec] = []
    if data.get("create", True):
        params = {"project_id": pid, "title": _require(data, "title")}
        if data.get("owner"):
            params["owner"] = data["owner"]
        steps.append(("project_create", params, "إنشاء المشروع"))
    if "task_id" in data:
        params = {"project_id": pid, "task_id": data["task_id"],
                  "title": _require(data, "task_title")}
        if data.get("priority"):
            params["priority"] = data["priority"]
        if data.get("due_days"):
            params["due_days"] = data["due_days"]
        steps.append(("project_add_task", params, "إضافة مهمة"))
    if data.get("complete"):
        steps.append(("project_complete",
                      {"project_id": pid, "task_id": data["complete"]},
                      "إكمال مهمة"))
    steps.append(("project_status", {"project_id": pid},
                  "حالة المشروع والتقدم"))
    return steps


def _builder_notify(task, data) -> List[StepSpec]:
    """قالب الإشعار الخارجي: أداة لا رجعة فيها — البوابة تحجبها حتى
    الموافقة، والمخطط يبنيها من بيانات المهمة بلا تخمين."""
    return [("send_notification",
             {"to": _require(data, "to"),
              "message": _require(data, "message")},
             "إرسال إشعار خارجي — عبر بوابة الموافقة البشرية")]


# أولوية الفحص: بيانات مهيكلة صريحة أولاً، ثم بصمات الكلمات ثنائية اللغة
# (لا بصمات متعددة الكلمات — توكن واحد يطابق توكناً واحداً فقط)
_DETECTORS: List[Tuple[str, List[str], Any]] = [
    ("sort", ["رتب", "ترتيب", "sort"], _builder_sort),
    ("search_list", [], _builder_search),
    ("websearch", ["ابحث", "بحث", "خبر", "اخبار", "أخبار", "معلومة",
                   "search", "news", "who"], _builder_websearch),
    ("unit", ["حول", "تحويل", "convert"], _builder_unit),
    ("date", ["تاريخ", "ايام", "أيام", "date"], _builder_date),
    ("pdf", ["تقرير", "pdf", "ملف", "report"], _builder_pdf),
    ("project", ["مشروع", "مهام", "مهمة", "project", "task"],
     _builder_project),
    ("notify", ["ارسل", "أرسل", "اشعار", "إشعار", "رساله", "رسالة",
                "notify", "send"], _builder_notify),
    ("stats", ["احص", "إحصاء", "احصاء", "احصائيات", "كلمات", "جمل",
               "stats", "words"], _builder_stats),
    ("table", ["جدول", "جداول", "table", "rows"], _builder_table),
    ("json", ["انتق", "مفاتيح", "pick", "rename"], _builder_json),
    ("calc", ["احسب", "حساب", "calculate", "compute", "كم يساوي"],
     _builder_calc),
]

# تطبيع البصمات مرة واحدة عند التحميل (ة→ه وإلف الأداة) — وإلا فبصمة
# مكتوبة بالتاء المربوطة لن تطابق توكناً مطبَّعاً أبداً.
for _tname, _signs, _builder in _DETECTORS:
    if _signs:
        _signs[:] = [normalize(s) for s in _signs]

_LIST_SIGNS = {normalize("قائمة"), "list"}

# مفاتيح البيانات المهيكلة — إشارة أقوى من أي كلمة
_DATA_KEYS = {"sections": ["pdf"], "project_id": ["project"],
              "rows": ["table"], "items": ["search_list", "sort"],
              "query": ["websearch"], "pick": ["json"],
              "date_str": ["date"], "unit_from": ["unit"],
              "expr": ["calc"], "to": ["notify"]}


def _keyword_hit(kws: set, signs: List[str]) -> bool:
    """مطابقة بصمة الكلمات مع فك الأداة «ال» — حتمية ومشرحة."""
    for t in kws:
        stem = t[2:] if t.startswith("ال") and len(t) > 4 else t
        if stem in signs:
            return True
    return False


def _pick_builder(task, data) -> Optional[str]:
    """اختيار القالب: إشارة البيانات المهيكلة أولاً، ثم بصمة الكلمات."""
    for key, types in _DATA_KEYS.items():
        if key in data:
            if key == "items":
                # items+query = بحث محلي، items وحدها = ترتيب
                return "search_list" if "query" in data else "sort"
            if key == "query" and "items" not in data:
                return "websearch"
            return types[0]
    kws = set(keywords(task.text))
    # «ابحث في القائمة» → أداة القائمة، لا الويب
    if kws & {"ابحث", "بحث", "search", "find"} and kws & _LIST_SIGNS:
        return "search_list"
    for tname, signs, _builder in _DETECTORS:
        if signs and _keyword_hit(kws, signs):
            return tname
    return None


def _builder_for(tname: str):
    for name, _, builder in _DETECTORS:
        if name == tname:
            return builder
    return None


def make_plan(task, registry: ToolRegistry
              ) -> Tuple[Optional[List[StepSpec]], Optional[str], str]:
    """بناء الخطة: (خطوات، نوع القالب، سبب الفشل إن وجد).

    إشارة البيانات المهيكلة تختار القالب؛ وفيها المعاملات المطلوبة —
    فالمعامل المفقود يعلن نفسه بالاسم (يصلح المسار لا يخترع قيمة).
    """
    tname = _pick_builder(task, task.data)
    if tname is None:
        return None, None, (
            "الطلب خارج النطاق: لا يوجد قالب خطة مطابق. "
            f"القدرات المسجلة: {registry.names()}")
    builder = _builder_for(tname)
    try:
        steps = builder(task, task.data)
    except KeyError as exc:
        return None, tname, (
            f"الخطة مرفوضة قبل التنفيذ: معامل مطلوب مفقود '{exc.args[0]}' "
            f"لقالب '{tname}' — أرسله في بيانات المهمة بدل تخمينه")
    return steps, tname, ""


def validate_plan(steps: List[StepSpec],
                  registry: ToolRegistry) -> List[str]:
    """فحص جاف للخطة: كل أداة موجودة وكل مدخلات ضمن المخطط."""
    errors: List[str] = []
    for tool, params, _ in steps:
        errors.extend(registry.validate(tool, params))
    return errors
