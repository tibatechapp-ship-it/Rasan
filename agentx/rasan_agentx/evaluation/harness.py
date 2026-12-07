"""harness — منظومة التقييم: تشغيل كل حالة بمدققها المستقل + تقرير واحد.

المخرج: reports/eval_report.json بمخطط rasan-eval/1 — زمن التوليد في
الغلاف فقط، والحمولة صفوف قابلة للمقارنة الحتمية. معيار القبول: 100% —
أي حالة تفشل تُسقط القبول.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.contracts import Task
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.evaluation.cases import (CASES, _run_a2a,
                                           _run_approval_flow, _run_bridge,
                                           _run_durable, _run_ledger,
                                           _run_memory_scenario,
                                           _run_rate_limit,
                                           _run_redelivery,
                                           _run_specialist,
                                           _run_tenant_isolation,
                                           _run_tenant_quota)
from rasan_agentx.multi_agent import Orchestrator
from rasan_agentx.tools.builtin import make_registry

REPORT_DIR = Path(__file__).resolve().parents[2] / "reports"
THRESHOLD = 100.0


def run_evaluation(verbose: bool = True) -> Dict:
    """تشغيل الحالات كلها → صفوف بنتيجة كل مدقق مستقل → تقرير مقبول/مرفوض."""
    import tempfile

    from rasan_agentx.projects import ProjectStore
    from rasan_agentx.tools.full import make_full_registry

    agent: ReActAgent = None
    bridge = None
    tmp = tempfile.mkdtemp(prefix="rasan-eval-")
    rows: List[Dict] = []
    for cid, text, data, check, runner in CASES:
        task = Task(id=cid, text=text, data=data)
        if runner in ("agent", "memory", "durable"):
            if agent is None:
                registry = make_full_registry(
                    store=ProjectStore(f"{tmp}/proj"),
                    pdf_dir=f"{tmp}/pdf", search_provider="local")
                agent = ReActAgent(registry, AgentMemory())
        if runner == "agent":
            out = agent.solve(task)
        elif runner == "orchestrator":
            res = Orchestrator().run(task)
            out = res["outcome"]
            out.ok = out.ok and res["approved"]
        elif runner == "memory":
            out = _run_memory_scenario(agent, (cid, text, data, None, runner))
        elif runner in ("bridge", "specialist", "approval", "redelivery",
                        "rate"):
            if bridge is None:
                from rasan_agentx.rasan_bridge import RasanBridge
                bridge = RasanBridge(projects_dir=f"{tmp}/bproj",
                                     pdf_dir=f"{tmp}/bpdf",
                                     search_provider="local")
            fn = {"bridge": _run_bridge, "specialist": _run_specialist,
                  "approval": _run_approval_flow,
                  "redelivery": _run_redelivery,
                  "rate": _run_rate_limit}[runner]
            out = fn(bridge, (cid, text, data, None, runner))
        elif runner == "durable":
            out = _run_durable(agent, (cid, text, data, None, runner))
        elif runner in ("ledger", "a2a", "tenant", "tenant_quota"):
            fn = {"ledger": _run_ledger, "a2a": _run_a2a,
                  "tenant": _run_tenant_isolation,
                  "tenant_quota": _run_tenant_quota}[runner]
            out = fn((cid, text, data, None, runner))
        else:
            raise ValueError(f"runner غير معروف: {runner}")
        ok, note = check(out)
        rows.append({"id": cid, "runner": runner, "pass": bool(ok),
                     "note": note, "ok": out.ok,
                     "declared_unknown": out.declared_unknown})
    passed = sum(1 for r in rows if r["pass"])
    pass_rate = round(100 * passed / len(rows), 1)
    report = {
        "schema": "rasan-eval/1",
        "suite": "rasan_agentx_eval",
        "threshold": THRESHOLD,
        "accepted": pass_rate >= THRESHOLD,
        "pass_rate": pass_rate,
        "pass": passed,
        "total": len(rows),
        "rows": rows,
    }
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    envelope = {
        "schema": "rasan-report/1", "kind": "eval",
        "generated_utc": datetime.now(timezone.utc).isoformat(),
        "payload": report,
    }
    path = REPORT_DIR / "eval_report.json"
    path.write_text(json.dumps(envelope, ensure_ascii=False, indent=1),
                    encoding="utf-8")
    if verbose:
        for r in rows:
            mark = "PASS" if r["pass"] else "FAIL"
            print(f"[{mark}] {r['id']} ({r['runner']}): {r['note']}")
        print(f"\nالإجمالي: {passed}/{len(rows)} ({pass_rate}%) — "
              f"{'مقبول' if report['accepted'] else 'مرفوض'}")
        print(f"report -> {path}")
    return report


def main() -> int:
    return 0 if run_evaluation()["accepted"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
