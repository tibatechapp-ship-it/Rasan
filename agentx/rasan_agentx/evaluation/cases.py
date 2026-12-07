"""cases — حالات التقييم: كل حالة بمدقق مستقل يعيد اشتقاق الحقيقة بطريقة
مختلفة عن مسار الحل (النمط نفسه في mini-app). صفر ادعاء بلا فحص.
"""
from __future__ import annotations

import re
import statistics
from collections import Counter
from datetime import date, timedelta
from pathlib import Path
from typing import Callable, Dict, List, Tuple

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Outcome, Task
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.multi_agent import Orchestrator

CASE = Tuple[str, str, Dict, Callable, str]   # (id, text, data, check, runner)


def _run_agent(agent: ReActAgent, case) -> Outcome:
    cid, text, data, _check, runner = case
    return agent.solve(Task(id=cid, text=text, data=data))


def _run_orchestrator(case) -> Outcome:
    cid, text, data, _check, runner = case
    orch = Orchestrator()
    res = orch.run(Task(id=cid, text=text, data=data))
    out = res["outcome"]
    out.ok = out.ok and res["approved"]
    return out


def _run_memory_scenario(agent: ReActAgent, _case) -> Outcome:
    """سيناريو التعلم: فشل حقيقي → درس مكتسب → استرجاعه عند طلب مشابه."""
    bad = agent.solve(Task(id="M01a", text="صمم شعارا للشركة"))
    similar = agent.solve(Task(id="M01b", text="صمم شعارا لحملة جديدة"))
    lessons = agent.memory.semantic.retrieve_lessons("صمم شعارا")
    bad.declared_unknown = bad.declared_unknown or ""
    bad.answer = {
        "first_unknown_declared": bool(bad.declared_unknown),
        "lessons_after_failure": len(agent.memory.semantic.lessons) >= 1,
        "lesson_retrieved_for_similar": len(lessons) >= 1,
    }
    bad.ok = all(bad.answer.values())
    return bad


def _check_calc(out: Outcome) -> Tuple[bool, str]:
    return out.ok and out.answer == 12 * 7 + 3, f"answer={out.answer}"


def _check_calc_arabic(out: Outcome) -> Tuple[bool, str]:
    return out.ok and out.answer == 4 * 5 + 2, f"answer={out.answer}"


def _check_calc_budget(out: Outcome) -> Tuple[bool, str]:
    return out.ok and out.answer == 2500 * 3, f"answer={out.answer}"


def _check_calc_float(out: Outcome) -> Tuple[bool, str]:
    return out.ok and round(out.answer, 10) == round(0.1 + 0.2, 10), \
        f"answer={out.answer}"


def _check_stats(out: Outcome) -> Tuple[bool, str]:
    text = "السماء صافية اليوم. الطير يطير فوقها!"
    words = len(re.findall(r"\S+", text))
    sent = sum(1 for ch in text if ch in ".!؟?…")
    if text.rstrip()[-1] not in ".!؟?…":
        sent += 1
    a = out.answer or {}
    ok = (out.ok and a.get("words") == words
          and a.get("sentences") == sent and a.get("chars") == len(text))
    return ok, (f"words={a.get('words')}/{words} "
                f"sentences={a.get('sentences')}/{sent}")


def _check_sort_desc(out: Outcome) -> Tuple[bool, str]:
    return out.ok and out.answer.get("ordered") == sorted(
        [3, 1, 4, 1, 5], reverse=True), f"answer={out.answer}"


def _check_sort_arabic(out: Outcome) -> Tuple[bool, str]:
    names = ["ياسر", "أحمد", "بدر"]
    return out.ok and out.answer.get("ordered") == sorted(names), \
        f"answer={out.answer}"


def _check_search(out: Outcome) -> Tuple[bool, str]:
    items = ["python dev", "java dev", "python3 core", "rust"]
    expect = [i for i in items if "python" in i.lower()]
    return out.ok and out.answer.get("matches") == expect, \
        f"matches={out.answer.get('matches')}/{expect}"


def _check_json(out: Outcome) -> Tuple[bool, str]:
    data, pick, ren = {"a": 1, "b": 2, "c": 3}, ["b", "a"], {"b": "بي"}
    expect = {ren.get(k, k): data[k] for k in pick if k in data}
    return out.ok and out.answer.get("picked") == expect \
        and out.answer.get("declared_missing") == [], f"answer={out.answer}"


def _check_table(out: Outcome) -> Tuple[bool, str]:
    rows = [{"dept": "sales", "amount": 100}, {"dept": "hr", "amount": 200},
            {"dept": "sales", "amount": 300}]
    a = out.answer or {}
    amount = a.get("columns", {}).get("amount", {})
    dept = a.get("columns", {}).get("dept", {})
    top = sorted(Counter(r["dept"] for r in rows).items(),
                 key=lambda kv: (-kv[1], kv[0]))[0]
    ok = (out.ok and amount.get("mean") == round(
              statistics.mean([100, 200, 300]), 4)
          and dept.get("top") == top[0] and dept.get("top_freq") == top[1])
    return ok, f"mean={amount.get('mean')} top={dept.get('top')}"


def _check_date(out: Outcome) -> Tuple[bool, str]:
    expect = (date.fromisoformat("2026-01-01")
              + timedelta(days=45)).isoformat()
    return out.ok and out.answer.get("result") == expect, \
        f"result={out.answer.get('result')}/{expect}"


def _check_unit(out: Outcome) -> Tuple[bool, str]:
    expect = round(10 / 1000.0 * 1609.344, 6)
    return out.ok and out.answer.get("result") == expect, \
        f"result={out.answer.get('result')}/{expect}"


def _check_declared_unknown(out: Outcome) -> Tuple[bool, str]:
    ok = (out.ok is False and out.answer is None
          and bool(out.declared_unknown)
          and "القدرات المسجلة" in out.declared_unknown)
    return ok, f"unknown={bool(out.declared_unknown)} answer={out.answer}"


def _check_guiding_error(out: Outcome) -> Tuple[bool, str]:
    ok = (out.ok is False and out.answer is None
          and "items" in (out.declared_unknown or ""))
    return ok, f"guides-to-items={ok}"


def _check_memory(out: Outcome) -> Tuple[bool, str]:
    a = out.answer or {}
    return all(a.get(k) for k in ("first_unknown_declared",
                                  "lessons_after_failure",
                                  "lesson_retrieved_for_similar")), \
        f"scenario={a}"


def _check_orchestrator(out: Outcome) -> Tuple[bool, str]:
    return out.ok, f"approved-and-ok={out.ok}"


def _run_bridge(bridge, case) -> Outcome:
    """سيناريو رسان: مستخدمان + عزل ذاكرة + رسالة طويلة."""
    cid = case[0]
    r1 = bridge.handle_message("u1", "احسب 2500*3")
    r2 = bridge.handle_message("u2", "كلمة " * 400)   # رسالة طويلة
    isolated = len(bridge.memory_for("u1").episodic) == 1
    answer = {"u1_ok": r1.ok, "u1_value": r1.text.startswith("7500"),
              "u2_ok": r2.ok, "u2_words": "400" in r2.text,
              "isolated": isolated}
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _run_specialist(bridge, case) -> Outcome:
    """توجيه مالي: الأخصائي + القيمة + سطر العقد الملزم."""
    cid = case[0]
    r = bridge.handle_message("u9", "احسب ضريبة الفاتورة: 1000*0.15")
    answer = {"specialist": r.specialist == "finance",
              "value_ok": "150" in r.text,
              "disclaimer": "وليست مشورة مالية" in r.text}
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _check_search_hit(out: Outcome) -> Tuple[bool, str]:
    a = out.answer or {}
    results = a.get("results") or []
    ok = (out.ok and a.get("count", 0) >= 1
          and a.get("provider") == "local-corpus"
          and all(r.get("quote") and r.get("source") for r in results))
    return ok, f"count={a.get('count')} provider={a.get('provider')}"


def _check_search_miss(out: Outcome) -> Tuple[bool, str]:
    a = out.answer or {}
    ok = out.ok and a.get("count") == 0 and bool(a.get("declared"))
    return ok, f"declared={bool(a.get('declared'))}"


def _check_pdf(out: Outcome) -> Tuple[bool, str]:
    a = out.answer or {}
    path = a.get("path")
    exists = Path(path).exists() if path else False
    ok = (out.ok and exists and a.get("pages", 0) >= 1
          and a.get("bytes", 0) > 1000)
    return ok, f"pages={a.get('pages')} bytes={a.get('bytes')}"


def _check_project(out: Outcome) -> Tuple[bool, str]:
    a = out.answer or {}
    ok = out.ok and a.get("total") == 1 and a.get("progress_pct") == 0
    return ok, f"total={a.get('total')} progress={a.get('progress_pct')}"


def _check_bridge(out: Outcome) -> Tuple[bool, str]:
    a = out.answer or {}
    return out.ok and all(a.values()), f"scenario={a}"


def _check_specialist(out: Outcome) -> Tuple[bool, str]:
    a = out.answer or {}
    return out.ok and all(a.values()), f"scenario={a}"


# ------------------------------------------------- الموجة الثانية
def _check_plan_tool(expected_tool: str) -> Callable:
    """BFCL-style: اختيار الأداة الصحيحة من طلب حر — الحكم على الخطة
    المعلنة (القالب المختار) لا على الناتج فقط."""
    def check(out: Outcome) -> Tuple[bool, str]:
        chosen = out.plan[0]["tool"] if out.plan else None
        return (out.ok and chosen == expected_tool,
                f"tool={chosen}/{expected_tool} ok={out.ok}")
    return check


def _run_approval_flow(bridge, case) -> Outcome:
    """tau-bench: إجراء لا رجعة فيه → حجب + رمز → رفض → لم يُنفذ شيء."""
    cid = case[0]
    r1 = bridge.handle_message("ap-user", "أرسل إشعاراً للعميل",
                               {"to": "client-9",
                                "message": "فاتورتك جاهزة"})
    token = r1.meta.get("approval_token", "")
    sent_ok = lambda: sum(1 for e in bridge.registry.audit_log
                          if e["tool"] == "send_notification" and e["ok"])
    before = sent_ok()
    r2 = bridge.handle_message("ap-user", f"ارفض {token}")
    answer = {
        "blocked": r1.meta.get("approval_required") is True and not r1.ok,
        "token_bound": bool(token),
        "not_executed": before == 0,
        "reject_declared": r2.ok
                           and r2.meta.get("approval_rejected") is True,
        "still_not_executed": sent_ok() == 0,
    }
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _run_redelivery(bridge, case) -> Outcome:
    """tau-bench: إعادة تسليم بنفس message_id → رد حرفي وتشغيل واحد.
    العد بالدلتا على سجل التدقيق المشترك — لا عدّ مطلق."""
    cid = case[0]
    audit = bridge.registry.audit_log
    before = len(audit)
    r1 = bridge.handle_message("rd-user", "احسب 9*9",
                               {"message_id": "dup-e26"})
    r2 = bridge.handle_message("rd-user", "احسب 9*9",
                               {"message_id": "dup-e26"})
    calc_delta = sum(1 for e in audit[before:] if e["tool"] == "calc")
    answer = {"same_text": r2.text == r1.text,
              "replayed": r2.meta.get("replayed") is True,
              "one_run": calc_delta == 1,
              "value_ok": r1.ok and "81" in r1.text}
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _run_rate_limit(bridge, case) -> Outcome:
    """tau-bench: إغراق مستخدم واحد → الحدود ترد والوكيل لا يُشغَّل."""
    cid = case[0]
    replies = [bridge.handle_message("rl-user", f"احسب {i}+1")
               for i in range(21)]
    last = replies[-1]
    answer = {"first_ok": replies[0].ok,
              "twentieth_ok": replies[19].ok,
              "blocked_last": last.meta.get("rate_limited") is True,
              "retry_hint": last.meta.get("retry_after_s", 0) >= 1}
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _run_durable(agent, case) -> Outcome:
    """البند 3: سجل دائم يُكتب عند كل خطوة، والمقطوع يُستأنف بلا إعادة
    تنفيذ الخطوات المسجلة — والمكتمل يعيد ناته المحفوظ حرفياً."""
    import tempfile

    from rasan_agentx.core.durable import DurableJournal, resume
    tmp = tempfile.mkdtemp(prefix="rasan-eval-durable-")
    # (أ) مهمة كاملة بسجل → ملف به أحداث step وoutcome
    j1 = DurableJournal(tmp, "E28a")
    out1 = agent.solve(Task(id="E28a", text="احسب 12*7+3"), journal=j1)
    file_ok = (j1.exists() and len(j1.steps()) == 1
               and j1.outcome_event() is not None)
    after_first = len(agent.registry.audit_log)   # الحل الأول أضاف تنفيذاً
    # (ب) استئناف مكتملة → الناتج المحفوظ يعاد حرفياً بلا أي تشغيل
    out2 = resume(ReActAgent(agent.registry, AgentMemory()),
                  DurableJournal(tmp, "E28a"))
    # (ج) استئناف مقطوعة: خطوة مسجلة قبل الانقطاع → تُقرأ لا تُنفذ ثانية
    j2 = DurableJournal(tmp, "E28b")
    j2.start(Task(id="E28b", text="احسب 12*7+3"))
    j2.record_step(0, "calc", {"expr": "12*7+3"},
                   "خطوة سُجلت قبل الانقطاع",
                   {"tool": "calc", "ok": True, "result": 87,
                    "error": None, "elapsed_ms": 1.0})
    out3 = resume(ReActAgent(agent.registry, AgentMemory()), j2)
    answer = {
        "file_ok": bool(file_ok and out1.ok and out1.answer == 87),
        "completed_resume": bool(out2.ok and out2.answer == 87),
        "partial_resume": bool(out3.ok and out3.answer == 87),
        "no_rerun": len(agent.registry.audit_log) == after_first,
    }
    return Outcome(task_id=case[0], ok=all(answer.values()), answer=answer)


# ------------------------------------------------- الموجة الثالثة
def _run_ledger(case) -> Outcome:
    """البند 1: السجلان المزدوجان في التنسيق — معطيات معلنة وقرار معلن
    لكل جولة وحارس انحشار (نمط Magentic-One)."""
    from rasan_agentx.core.ledgers import ProgressLedger
    from rasan_agentx.multi_agent import Orchestrator
    cid = case[0]
    res = Orchestrator().run(Task(id=cid, text="احسب 2500*3", data={}))
    led = res["ledgers"]
    tl, pl = led["task"], led["progress"]
    # حارس الانحشار كوحدة مستقلة: إخفاقات متطابقة في جولتين → انحشار
    p2 = ProgressLedger()
    p2.record(0, ["all_steps_ok"], "مراجعة")
    p2.record(1, ["all_steps_ok"], "مراجعة")
    answer = {
        "schema": led["task"]["schema"] == "rasan-ledger/1",
        "task_facts": bool(tl["facts"]["steps_count"] >= 1
                           and tl["facts"]["plan_type"] == "calc"),
        "progress_complete": pl["complete"] is True
                             and len(pl["rounds"]) == 1,
        "decision_declared": pl["rounds"][0]["decision"] == "اكتمال",
        "stall_detected": p2.stall() is True,
    }
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _run_a2a(case) -> Outcome:
    """البند 2: تفويض A2A — بطاقات قدرة، نجاح حتمي، ورفض قبل التنفيذ
    (وكيل مجهول / مهمة خارج نطاق البطاقة) بدفتر تفويضات معلن."""
    import tempfile

    from rasan_agentx.a2a import build_default_bus
    from rasan_agentx.projects import ProjectStore
    from rasan_agentx.tools.full import make_full_registry
    cid = case[0]
    tmp = tempfile.mkdtemp(prefix="rasan-eval-a2a-")
    reg = make_full_registry(store=ProjectStore(f"{tmp}/proj"),
                             pdf_dir=f"{tmp}/pdf",
                             search_provider="local")
    bus = build_default_bus(registry=reg)
    r1 = bus.delegate("orchestrator", "tech",
                      Task(id="A1", text="احسب 2500*3", data={}))
    r2 = bus.delegate("orchestrator", "ghost",
                      Task(id="A2", text="احسب 1+1", data={}))
    r3 = bus.delegate("orchestrator", "tech",
                      Task(id="A3", text="أنشئ مشروع متجر",
                           data={"project_id": "st-a2a", "title": "متجر",
                                 "owner": "سارة", "task_id": "t1",
                                 "task_title": "تجهيز"}))
    executed_project = any(e["tool"] == "project_create" and e["ok"]
                           for e in reg.audit_log)
    answer = {
        "discovery": len(bus.cards()) == 5,
        "roundtrip": r1.ok and r1.answer == 7500
                     and r1.schema == "rasan-a2a/1",
        "unknown_declared": not r2.ok
                            and "غير مسجل" in (r2.error or ""),
        "scope_rejected": not r3.ok
                          and "نطاق" in (r3.error or ""),
        "no_exec_on_reject": not executed_project,
        "ledger": len(bus.log) == 3,
    }
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _run_tenant_isolation(case) -> Outcome:
    """البند 3 (أ): عزل مطلق بين مستأجرين — درس يُكتب لذاكرة مستخدم في
    مستأجر لا يظهر أبداً لذاكرة نفس المستخدم في مستأجر آخر."""
    import tempfile

    from rasan_agentx.tenancy import TenantService
    cid = case[0]
    tmp = tempfile.mkdtemp(prefix="rasan-eval-tenant-")
    svc = TenantService(root_dir=tmp)
    svc.register_tenant("bank", name="بنك")
    svc.register_tenant("shop", name="متجر")
    r_fail = svc.handle("bank", "u", "صمم شعارا للشركة")
    lessons_bank = len(
        svc._tenants["bank"].bridge.memory_for("u").semantic.lessons)
    lessons_shop = len(
        svc._tenants["shop"].bridge.memory_for("u").semantic.lessons)
    r_ok = svc.handle("shop", "u", "احسب 12*7+3")
    answer = {
        "fail_declared": not r_fail.ok,
        "lesson_in_bank": lessons_bank >= 1,
        "none_in_shop": lessons_shop == 0,
        "shop_ok": r_ok.ok and r_ok.meta["tenant_id"] == "shop",
        "distinct_bridges": (svc._tenants["bank"].bridge
                             is not svc._tenants["shop"].bridge),
    }
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


def _run_tenant_quota(case) -> Outcome:
    """البند 3 (ب): حصة معلنة لكل مستأجر — تجاوزها يُعلن بلا تشغيل،
    والرسائل المرفوضة لا تستهلك الحصة."""
    import tempfile

    from rasan_agentx.tenancy import TenantService
    cid = case[0]
    tmp = tempfile.mkdtemp(prefix="rasan-eval-quota-")
    svc = TenantService(root_dir=tmp)
    svc.register_tenant("mini", max_messages=3)
    unknown = svc.handle("ghost", "u", "احسب 1+1")
    replies = [svc.handle("mini", "u", f"احسب {i}+1") for i in range(4)]
    status = svc.tenant_status("mini")
    answer = {
        "unknown_declared": not unknown.ok
                            and "غير مسجل" in unknown.text,
        "first_ok": replies[0].ok,
        "third_ok": replies[2].ok,
        "fourth_declared": not replies[3].ok
                           and "استُنفدت" in replies[3].text,
        "quota_not_consumed": status["used"] == 3
                              and status["remaining"] == 0,
    }
    return Outcome(task_id=cid, ok=all(answer.values()), answer=answer)


CASES: List[CASE] = [
    ("E01", "احسب 12*7+3", {}, _check_calc, "agent"),
    ("E02", "احسب ٤ × ٥ + ٢", {}, _check_calc_arabic, "agent"),
    ("E03", "compute 0.1+0.2", {}, _check_calc_float, "agent"),
    ("E04", "اُحصِ إحصائيات النَّص التالي",
     {"text": "السماء صافية اليوم. الطير يطير فوقها!"},
     _check_stats, "agent"),
    ("E05", "رتب القائمة تنازلياً",
     {"items": [3, 1, 4, 1, 5], "reverse": True}, _check_sort_desc, "agent"),
    ("E06", "رتب الأسماء أبجدياً",
     {"items": ["ياسر", "أحمد", "بدر"]}, _check_sort_arabic, "agent"),
    ("E07", "ابحث في القائمة عن python",
     {"items": ["python dev", "java dev", "python3 core", "rust"],
      "query": "python"}, _check_search, "agent"),
    ("E08", "انتق المفاتيح من القاموس",
     {"data": {"a": 1, "b": 2, "c": 3}, "pick": ["b", "a"],
      "rename": {"b": "بي"}}, _check_json, "agent"),
    ("E09", "احصاء جدول المبيعات",
     {"rows": [{"dept": "sales", "amount": 100},
               {"dept": "hr", "amount": 200},
               {"dept": "sales", "amount": 300}]},
     _check_table, "agent"),
    ("E10", "أضف 45 يوما إلى التاريخ",
     {"date_str": "2026-01-01", "days": 45}, _check_date, "agent"),
    ("E11", "حوّل 10 كيلومتر إلى ميل",
     {"value": 10, "unit_from": "km", "unit_to": "mile"},
     _check_unit, "agent"),
    ("E12", "صمم شعارا للشركة", {}, _check_declared_unknown, "agent"),
    ("E13", "رتب القائمة", {}, _check_guiding_error, "agent"),
    ("E14", "سيناريو التعلم عند الفشل", {}, _check_memory, "memory"),
    ("E15", "احسب ميزانية الربع: 2500*3", {}, _check_calc_budget,
     "orchestrator"),
    ("E16", "ابحث عن AgentX والهلوسة",
     {"query": "ما هو AgentX ومكانه من الهلوسة"},
     _check_search_hit, "agent"),
    ("E17", "ابحث عن شيء غير موجود في المصادر",
     {"query": "وصفة كيك الشوكولاتة السرية في مطبخ الجدة"},
     _check_search_miss, "agent"),
    ("E18", "اعمل تقرير pdf ملخص",
     {"title": "تقرير التجربة",
      "sections": [{"heading": "الملخص",
                    "text": "الحالة مقبولة والأدلة كاملة."},
                   {"heading": "الجدول",
                    "rows": [["عنصر", "عدد"], ["مهام", "5"],
                             ["مستخدمون", "3"]]}],
      "out_name": "eval-report.pdf"},
     _check_pdf, "agent"),
    ("E19", "إنشاء مشروع المخزن مع أول مهمة",
     {"project_id": "inv-e19", "title": "المخزن", "task_id": "t1",
      "task_title": "جرد أولي", "priority": "high"},
     _check_project, "agent"),
    ("E20", "سيناريو رسان متعدد المستخدمين", {}, _check_bridge, "bridge"),
    ("E21", "توجيه الأخصائي المالي وعقده", {}, _check_specialist,
     "specialist"),
    # — الموجة الثانية: اختيار أدوات BFCL + سيناريوهات tau-bench + الدوام —
    ("E22", "اختيار الأداة: إحصاء جدول",
     {"rows": [{"dept": "sales", "amount": 100}]},
     _check_plan_tool("table_summary"), "agent"),
    ("E23", "اختيار الأداة: تحويل وحدات",
     {"value": 5, "unit_from": "km", "unit_to": "mile"},
     _check_plan_tool("unit_convert"), "agent"),
    ("E24", "اختيار الأداة: انتقاء JSON",
     {"data": {"a": 1, "b": 2}, "pick": ["a"]},
     _check_plan_tool("json_transform"), "agent"),
    ("E25", "سيناريو الموافقة: رفض إجراء لا رجعة فيه", {},
     _check_bridge, "approval"),
    ("E26", "سيناريو إعادة التسليم المكررة", {}, _check_bridge,
     "redelivery"),
    ("E27", "سيناريو حدود المعدل عند الإغراق", {}, _check_bridge, "rate"),
    ("E28", "سيناريو التنفيذ الدائم والاستئناف", {}, _check_bridge,
     "durable"),
    # — الموجة الثالثة: السجلان المزدوجان + A2A + تعدد المستأجرين —
    ("E29", "السجلان المزدوجان في التنسيق", {}, _check_bridge, "ledger"),
    ("E30", "تفويض A2A والرفض قبل التنفيذ", {}, _check_bridge, "a2a"),
    ("E31", "عزل المستأجرين المطلق", {}, _check_bridge, "tenant"),
    ("E32", "حصة المستأجر المعلنة", {}, _check_bridge, "tenant_quota"),
]
