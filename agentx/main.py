"""rasan-agentx — واجهة السطر: demo|ask|tools|selftest|eval.

كل وضع يعمل بلا شبكة وبلا مفاتيح — المزود الحتمي هو الافتراضي دائماً،
فالنتائج قابلة لإعادة الإنتاج على جهاز رسان كما هي هنا.
"""
from __future__ import annotations

import json
import sys
import unittest

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Task
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.tools.builtin import make_registry


def _agent() -> ReActAgent:
    return ReActAgent(make_registry(), AgentMemory())


def mode_demo() -> int:
    """عرض حي: أربع مهام — نجاح بالحساب، إحصاء جدول، تحويل وحدات، مجهول."""
    agent = _agent()
    demos = [
        Task("D01", "احسب إجمالي الفاتورة: 1250*3+150", {}),
        Task("D02", "احصاء جدول الطلبات", {"rows": [
            {"item": "دفتر", "qty": 10, "price": 3},
            {"item": "قلم", "qty": 50, "price": 1},
            {"item": "مسطرة", "qty": 5, "price": 2}]}),
        Task("D03", "حوّل 72 فهرنهايت إلى مئوية",
             {"value": 72, "unit_from": "f", "unit_to": "c"}),
        Task("D04", "صمم شعارا للشركة", {}),
    ]
    for t in demos:
        out = agent.solve(t)
        print(f"\n== {t.id}: {t.text}")
        if out.ok:
            print(f"   الجواب: {json.dumps(out.answer, ensure_ascii=False)}")
        else:
            print(f"   إعلان مجهول: {out.declared_unknown}")
        print(f"   الأدلة: {len(out.evidence)} خطوة | الدروس المكتسبة: "
              f"{len(out.lessons)}")
    print("\nذاكرة الوكيل:", json.dumps(agent.memory.snapshot(),
                                        ensure_ascii=False))
    return 0


def mode_ask(argv) -> int:
    """مهمة واحدة من سطر الأوامر: python3 main.py ask \"احسب 2+2\"."""
    if not argv:
        print("الاستخدام: python3 main.py ask \"<نص المهمة>\"")
        return 1
    agent = _agent()
    out = agent.solve(Task(id="CLI", text=" ".join(argv), data={}))
    print(json.dumps(out.as_dict(), ensure_ascii=False, indent=1))
    return 0 if out.ok else 1


def mode_tools() -> int:
    """ما تراه رسان: مخططات الأدوات الثماني كاملة — بلا تجربة عمياء."""
    print(json.dumps(make_registry().describe_all(), ensure_ascii=False,
                     indent=1))
    return 0


def mode_selftest() -> int:
    suite = unittest.defaultTestLoader.discover(
        "tests", pattern="test_*.py", top_level_dir=".")
    runner = unittest.TextTestRunner(verbosity=2)
    result = runner.run(suite)
    return 0 if result.wasSuccessful() else 1


def mode_eval() -> int:
    from rasan_agentx.evaluation.harness import run_evaluation
    return 0 if run_evaluation()["accepted"] else 1


def mode_app() -> int:
    """تطبيق رسان الفعلي: إقلاع معلن من مظروف الحالة ثم وحدة تفاعلية
    (أوامر /مساعدة /مستخدم /حالة /معلقة /مقاطعة /استئناف /حفظ /خروج)."""
    from rasan_agentx.app import run_app_mode
    return run_app_mode()


def mode_chat() -> int:
    """محاكاة رسان: ثلاثة مستخدمين يسألون — بحث، تقرير PDF، مشروع، وحساب."""
    import tempfile
    import textwrap

    from rasan_agentx.rasan_bridge import RasanBridge

    tmp = tempfile.mkdtemp(prefix="rasan-chat-")
    bridge = RasanBridge(projects_dir=f"{tmp}/proj",
                         pdf_dir=f"{tmp}/pdf",
                         search_provider="auto")
    messages = [
        ("سارة", "احسب إجمالي الفاتورة: 1250*3+150", None),
        ("سارة", "ابحث عن آخر أخبار الذكاء الاصطناعي", None),
        ("خالد", "اعمل تقرير pdf عن جدول المبيعات", {
            "title": "تقرير مبيعات الربع",
            "sections": [
                {"heading": "الملخص", "text": "المبيعات مرتفعة في الربع الأخير والأدلة مسندة."},
                {"heading": "التفصيل", "rows": [
                    ["القسم", "المبلغ"], ["الشمال", "1250"], ["الجنوب", "980"]]},
            ],
            "out_name": "sales-report.pdf"}),
        ("خالد", "أنشئ مشروع متجر مع مهمة تجهيز المخزون", {
            "project_id": "store", "title": "مشروع المتجر",
            "owner": "خالد", "task_id": "t1",
            "task_title": "تجهيز المخزون", "priority": "high"}),
        ("ريم", "ط" * 900, None),
    ]
    for user, text, data in messages:
        reply = bridge.handle_message(user, text, data)
        print(f"\n{'=' * 60}\n[{user}] {text[:60]}"
              f"{'…' if len(text) > 60 else ''}")
        print(textwrap.indent(reply.text, "  "))
        if reply.attachment:
            print(f"  📎 مرفق: {reply.attachment}")
    return 0


MODES = {"demo": mode_demo, "ask": mode_ask, "tools": mode_tools,
         "selftest": mode_selftest, "eval": mode_eval, "chat": mode_chat,
         "app": mode_app}


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    mode = argv[0] if argv else "demo"
    if mode in ("-h", "--help", "help"):
        print("rasan-agentx — إطار الوكيل لرسان (v0.8.0)")
        print("الاستخدام: python3 main.py "
              "[demo|ask <نص>|chat|app|tools|selftest|eval]")
        return 0
    fn = MODES.get(mode)
    if fn is None:
        print(f"وضع غير معروف: {mode} — الأوضاع: {sorted(MODES)}")
        return 1
    return fn(argv[1:]) if mode == "ask" else fn()


if __name__ == "__main__":
    raise SystemExit(main())
