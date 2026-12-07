"""full — تركيب السجل الكامل: الأدوات المدمجة + مفسّر الكود المحصّن +
بحث + PDF + مشاريع.

نقطة التركيب الوحيدة لرسان: سجل واحد بكل القدرات، بمزود بحث قابل
للحقن (حتمي في الاختبارات، z-ai حقيقي في العرض) ومجلدات قابلة للحقن.
"""
from __future__ import annotations

from typing import List, Optional

from rasan_agentx.projects import ProjectStore
from rasan_agentx.search import LocalCorpusProvider, SearchService
from rasan_agentx.tools.builtin import make_registry
from rasan_agentx.tools.registry import ParamSpec, ToolRegistry, ToolSpec
from rasan_agentx.tools.sandbox import _code_run


def make_full_registry(store: Optional[ProjectStore] = None,
                       search: Optional[SearchService] = None,
                       pdf_dir: Optional[str] = None,
                       search_provider: str = "auto",
                       pdf_roots: Optional[List[str]] = None) -> ToolRegistry:
    """السجل الكامل: 18 أداة. search_provider="local" يفرض المزود المحلي
    (الاختبارات والتقييم)، "auto" يستخدم z-ai عند توفره. pdf_roots يقيد
    قراءة PDF بمسارات محصورة (resolve + رفض قبل الفتح) — بلا ضبط فالقيد
    بلا جذور، معلن."""
    registry = make_registry()
    store = store or ProjectStore()
    if search is None:
        if search_provider == "local":
            search = SearchService(primary=LocalCorpusProvider(),
                                   fallback=LocalCorpusProvider())
        else:
            search = SearchService()

    def _web_search(query: str, k: int = 3) -> dict:
        from rasan_agentx.search import _tool_web_search
        return _tool_web_search(query, k, service=search)

    def _pdf_report(title: str, sections: list, out_name: str = "") -> dict:
        from rasan_agentx.pdf_report import _tool_pdf_report
        return _tool_pdf_report(title, sections, out_name,
                                pdf_dir=pdf_dir)

    def _pdf_read(path: str) -> dict:
        from rasan_agentx.pdf_report import _tool_pdf_read
        return _tool_pdf_read(path, roots=pdf_roots)

    registry.register(ToolSpec(
        "web_search", "بحث ويب بمصادر واقتباسات حرفية (z-ai حقيقي أو "
                      "نصوص محلية مسندة حسب البيئة)",
        [ParamSpec("query", "str", max_len=300,
                   description="عبارة البحث"),
         ParamSpec("k", "int", required=False, min_value=1, max_value=10,
                   description="عدد النتائج المطلوبة")],
        _web_search))
    registry.register(ToolSpec(
        "pdf_report", "توليد تقرير PDF عربي مشكَّل: عنوان + أقسام "
                      "(نص/نقاط/جدول) ويعيد المسار والصفحات والهاش",
        [ParamSpec("title", "str", max_len=120,
                   description="عنوان التقرير"),
         ParamSpec("sections", "list", max_len=30,
                   description="قائمة أقسام: {heading, text|bullets|rows}"),
         ParamSpec("out_name", "str", required=False, max_len=60,
                   description="اسم الملف (اختياري)")],
        _pdf_report))
    registry.register(ToolSpec(
        "pdf_read", "قراءة PDF: عدد الصفحات واستخراج أول أسطر النص",
        [ParamSpec("path", "str", max_len=500,
                   description="مسار ملف .pdf موجود")],
        _pdf_read))
    registry.register(ToolSpec(
        "project_create", "إنشاء مشروع (ملف JSON ذري)",
        [ParamSpec("project_id", "str", max_len=64,
                   description="معرف فريد بلا مسافات"),
         ParamSpec("title", "str", max_len=120,
                   description="اسم المشروع"),
         ParamSpec("owner", "str", required=False, max_len=64,
                   description="اسم المالك")],
        store.create))
    registry.register(ToolSpec(
        "project_add_task", "إضافة مهمة لمشروع موجود",
        [ParamSpec("project_id", "str", max_len=64,
                   description="معرف المشروع"),
         ParamSpec("task_id", "str", max_len=64,
                   description="معرف المهمة"),
         ParamSpec("title", "str", max_len=200,
                   description="عنوان المهمة"),
         ParamSpec("priority", "str", required=False,
                   choices=["low", "med", "high"],
                   description="الأولوية"),
         ParamSpec("due_days", "int", required=False, min_value=0,
                   max_value=3650, description="بعد كم يوم؟")],
        store.add_task))
    registry.register(ToolSpec(
        "project_complete", "إكمال مهمة وإعادة حساب التقدم",
        [ParamSpec("project_id", "str", max_len=64),
         ParamSpec("task_id", "str", max_len=64)],
        store.complete_task))
    registry.register(ToolSpec(
        "project_status", "حالة المشروع: تقدم ومهام وفائت محسوب",
        [ParamSpec("project_id", "str", max_len=64)],
        store.status))
    registry.register(ToolSpec(
        "project_list", "قائمة المشاريع مع نسب التقدم", [],
        lambda: store.list_projects()))
    registry.register(ToolSpec(
        "code_run", "تنفيذ كود Python داخل حصن معزول: عملية فرعية بلا "
                    "شبكة ولا كتابة ملفات، بحدود وقت وذاكرة معلنة وقائمة "
                    "وحدات بيضاء — الناتج عبر print(). الملف القياسي "
                    "standard، وadversary للخصم المتعمد: ذاكرة 64MB "
                    "وبيئة فارغة وعزل حاوية عند توفر bubblewrap",
        [ParamSpec("code", "str", max_len=5000,
                   description="كود Python — اطبع النتائج بـ print()"),
         ParamSpec("timeout_s", "int", required=False, min_value=1,
                   max_value=10,
                   description="سقف الثواني (افتراضي 5، أقصى 10)"),
         ParamSpec("profile", "str", required=False,
                   choices=["standard", "adversary"],
                   description="standard (افتراضي) أو adversary للخصم "
                               "المتعمد")],
        _code_run))

    def _send_notification(to: str, message: str) -> dict:
        return {"sent_to": to, "message": message[:200],
                "declared": "الإرسال الفعلي يحدث في تطبيق رسان — هنا "
                            "يُعلن تنفيذ الإجراء بعد موافقة بشرية "
                            "مسجلة في سجل التدقيق"}

    registry.register(ToolSpec(
        "send_notification", "إرسال إشعار خارجي لمستخدم — خطوة لا رجعة "
                             "فيها تُحجب ببوابة الموافقة البشرية حتى "
                             "الإذن الصريح",
        [ParamSpec("to", "str", max_len=64,
                   description="معرف المستلم"),
         ParamSpec("message", "str", max_len=300,
                   description="نص الإشعار")],
        _send_notification, destructive=True))
    return registry
