"""app — تطبيق رسان الفعلي فوق الجسر (البند 1 من الموجة الرابعة).

العقد المقفل:
- **إقلاع معلن**: كل بداية تشغيل تعلن ما استُعيد من مظروف الحالة
  (الجلسات والترقيم والموافقات المعلقة وردود إعادة التسليم) وما وُجد
  في سجلات الدوام (مقاطعة/مكتملة) — لا إقلاع صامت ولا افتراض.
- **الحفظ الذري**: مظروف الحالة يُكتب بملف مؤقت ثم استبدال — لا حالة
  نصف مكتوبة.
- **كل شيء عبر الجسر**: الرسائل والموافقات اللغوية («موافق ap-…») و
  حدود المعدل وإعادة التسليم كلها سلوك الجسر نفسه — التطبيق قشرة
  لا طبقة منطق موازية.
- **الاستئناف في التطبيق**: المهام المقاطعة في سجلات الدوام تُعلن
  عند الإقلاع وتُستأنف بوكيل جديد بلا إعادة تنفيذ الخطوات المسجلة.
- **أوامر REPL معلنة**: كل أمر يبدأ بـ«/»، وكل ما عدا ذلك رسالة
  مستخدم — وأوامر مجهولة تُعلن بالقائمة.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, TextIO

from rasan_agentx.core.contracts import Outcome
from rasan_agentx.core.durable import DurableJournal, resume
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.rasan_bridge import RasanBridge, Reply

APP_STATE_SCHEMA = "rasan-app-state/1"
DEFAULT_USER = "console"


class RasanApp:
    """تطبيق رسان: جسر واحد + مجلد بيانات + إقلاع/حفظ + وحدة تفاعلية."""

    def __init__(self, data_dir: str = "rasan_app_data",
                 search_provider: str = "local",
                 rate_limit: int = 20) -> None:
        self.root = Path(data_dir)
        self.bridge = RasanBridge(
            projects_dir=str(self.root / "projects"),
            pdf_dir=str(self.root / "pdf"),
            search_provider=search_provider,
            journals_dir=str(self.root / "journals"),
            rate_limit=rate_limit)
        self.state_path = self.root / "state.json"
        self.boot_summary: Dict[str, Any] = {}

    # ------------------------------------------------------- الإقلاع
    def boot(self) -> Dict[str, Any]:
        """إقلاع معلن: ما استُعيد من الحالة + فحص سجلات الدوام."""
        restored = False
        sessions = 0
        seq = 0
        pending = 0
        delivered = 0
        if self.state_path.exists():
            try:
                state = json.loads(self.state_path.read_text(
                    encoding="utf-8"))
            except json.JSONDecodeError as exc:
                raise ValueError(
                    f"ملف حالة التطبيق ليس JSON سليماً "
                    f"({self.state_path}): {exc}")
            if not isinstance(state, dict) \
                    or state.get("schema") != APP_STATE_SCHEMA:
                raise ValueError(
                    f"حالة التطبيق بمخطط غير معروف — المطلوب: "
                    f"'{APP_STATE_SCHEMA}'؛ احذف الملف للإقلاع النظيف "
                    f"أو مرر مظروف جسر سليم")
            self.bridge.restore_state(state.get("bridge") or {})
            restored = True
            seq = int((state.get("bridge") or {}).get("seq") or 0)
            sessions = len((state.get("bridge") or {})
                           .get("sessions") or {})
            delivered = int((state.get("bridge") or {})
                            .get("delivered_cached") or 0)
            gate = (state.get("bridge") or {}).get("pending_approvals") or {}
            pending = len(gate.get("pending") or {})
        interrupted, completed = self._scan_journals()
        self.boot_summary = {
            "restored_from_state": restored,
            "sessions": sessions,
            "seq": seq,
            "pending_approvals": pending,
            "delivered_cached": delivered,
            "interrupted_tasks": interrupted,
            "completed_journals": completed,
        }
        return self.boot_summary

    def _scan_journals(self) -> (List[str], int):
        """فحص سجلات الدوام: مقاطعة (بلا outcome) ومكتملة — معلنة."""
        journals = self.root / "journals"
        interrupted: List[str] = []
        completed = 0
        if not journals.exists():
            return interrupted, completed
        for path in sorted(journals.glob("*.jsonl")):
            # معرف المهمة الحقيقي من حدث task داخل السجل — لا من اسم
            # الملف (الاسم المأمون يحمل بصمة تجزئة لا يُستأنف بها)
            try:
                events = [json.loads(line)
                          for line in path.read_text(encoding="utf-8")
                          .splitlines() if line.strip()]
            except (json.JSONDecodeError, OSError):
                interrupted.append(path.stem)   # سجل نصف مكتوب — مقاطع
                continue
            task_ev = next((e for e in events if e.get("kind") == "task"),
                           None)
            task_id = (task_ev or {}).get("task_id") or path.stem
            if any(e.get("kind") == "outcome" for e in events):
                completed += 1
            else:
                interrupted.append(task_id)
        return interrupted, completed

    # --------------------------------------------------- دورة الحياة
    def handle(self, user_id: str, text: str,
               data: Optional[Dict] = None) -> Reply:
        """رسالة مستخدم عبر الجسر — بلا منطق موازٍ في التطبيق."""
        return self.bridge.handle_message(user_id, text, data)

    def pending_approvals(self, user_id: str) -> List[Dict[str, Any]]:
        return self.bridge._gate.pending_for(user_id)

    def interrupted_tasks(self) -> List[str]:
        return self.boot_summary.get("interrupted_tasks") or []

    def resume_task(self, task_id: str) -> Outcome:
        """استئناف مهمة مقاطعة بوكيل جديد — الخطوات المسجلة تُقرأ لا
        تُنفذ ثانية (عقد التنفيذ الدائم)."""
        journals = str(self.root / "journals")
        j = DurableJournal(journals, task_id)
        if not j.exists():
            raise ValueError(
                f"لا سجل دوام للمهمة '{task_id}' تحت {journals} — "
                f"المقاطعة الحالية: {self.interrupted_tasks() or 'لا شيء'}")
        return resume(RasanApp._fresh_agent(self.bridge), j)

    @staticmethod
    def _fresh_agent(bridge: RasanBridge):
        from rasan_agentx.core.agent import ReActAgent
        return ReActAgent(bridge.registry, AgentMemory())

    def save(self) -> str:
        """حفظ ذري لمظروف الحالة — يُستعاد عند الإقلاع القادم."""
        import os
        self.root.mkdir(parents=True, exist_ok=True)
        envelope = {"schema": APP_STATE_SCHEMA,
                    "bridge": self.bridge.export_state()}
        tmp = self.state_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(envelope, ensure_ascii=False, indent=1),
                       encoding="utf-8")
        os.replace(tmp, self.state_path)
        return str(self.state_path)

    # ---------------------------------------------------------- REPL
    HELP = [
        "/مساعدة — عرض الأوامر",
        "/مستخدم <معرف> — تبديل المستخدم الحالي",
        "/أرسل <مستخدم> <نص> | <JSON اختياري> — رسالة مهيكلة ببيانات مهمة",
        "/حالة — ملخص الإقلاع والحالة",
        "/معلقة — طلبات الموافقة المعلقة للمستخدم",
        "/مقاطعة — المهام المقاطعة في سجلات الدوام",
        "/استئناف <task_id> — استئناف مهمة مقاطعة",
        "/حفظ — حفظ الحالة فوراً",
        "/خروج — حفظ ثم إغلاق",
        "أي نص آخر = رسالة لمحرك رسان عبر الجسر (وموافقات «موافق ap-…» تعمل لغوياً)",
    ]

    def run_repl(self, stdin: Optional[TextIO] = None,
                 stdout: Optional[TextIO] = None,
                 default_user: str = DEFAULT_USER) -> int:
        """وحدة تفاعلية: أوامر بـ«/» وكل ما عداها رسالة عبر الجسر."""
        stdin = stdin or sys.stdin
        stdout = stdout or sys.stdout
        user = default_user
        print(f"رسان — تطبيق الوكيل (data: {self.root})", file=stdout)
        print(f"المستخدم الحالي: {user} — /مساعدة للأوامر", file=stdout)
        while True:
            try:
                line = stdin.readline()
            except Exception:
                break
            if not line:
                # EOF — إغلاق بنفس عقد /خروج: حفظ ذري ثم إنهاء معلن
                print(f"حُفظت الحالة في: {self.save()}", file=stdout)
                print("إلى اللقاء.", file=stdout)
                return 0
            text = line.strip()
            if not text:
                continue
            if text.startswith("/"):
                parts = text.split(maxsplit=1)
                cmd = parts[0]
                arg = parts[1].strip() if len(parts) > 1 else ""
                if cmd in ("/خروج", "/exit", "/quit"):
                    print(f"حُفظت الحالة في: {self.save()}", file=stdout)
                    print("إلى اللقاء.", file=stdout)
                    return 0
                elif cmd == "/مساعدة" or cmd == "/help":
                    for h in self.HELP:
                        print(f"  {h}", file=stdout)
                elif cmd == "/مستخدم":
                    if arg:
                        user = arg
                        print(f"المستخدم الحالي: {user}", file=stdout)
                    else:
                        print("الاستخدام: /مستخدم <معرف>", file=stdout)
                elif cmd == "/أرسل":
                    # /أرسل <user> <نص> | <json اختياري> — رسالة مهيكلة
                    who, _, rest = arg.partition(" ")
                    rest = rest.strip()
                    if not who or not rest:
                        print("الاستخدام: /أرسل <مستخدم> <نص> | "
                              "<JSON اختياري>", file=stdout)
                        continue
                    try:
                        data = None
                        if "|" in rest:
                            rest, _, js = rest.partition("|")
                            js = js.strip()
                            data = json.loads(js) if js else None
                        reply = self.handle(who.strip(), rest.strip(), data)
                        print(reply.text, file=stdout)
                        if reply.attachment:
                            print(f"📎 مرفق: {reply.attachment}",
                                  file=stdout)
                    except (ValueError, json.JSONDecodeError) as exc:
                        print(f"خطأ في /أرسل: {exc} — الاستخدام: "
                              f"/أرسل <مستخدم> <نص> | <JSON اختياري>",
                              file=stdout)
                elif cmd == "/حالة":
                    print(json.dumps(self.boot_summary, ensure_ascii=False),
                          file=stdout)
                elif cmd == "/معلقة":
                    pend = self.pending_approvals(user)
                    print(json.dumps(pend, ensure_ascii=False)
                          or "لا طلبات معلقة", file=stdout)
                elif cmd == "/مقاطعة":
                    print(json.dumps(self.interrupted_tasks(),
                                     ensure_ascii=False) or "لا مقاطعة",
                          file=stdout)
                elif cmd == "/استئناف":
                    if not arg:
                        print("الاستخدام: /استئناف <task_id>", file=stdout)
                        continue
                    try:
                        out = self.resume_task(arg)
                        print(json.dumps(out.as_dict(), ensure_ascii=False),
                              file=stdout)
                    except ValueError as exc:
                        print(f"خطأ: {exc}", file=stdout)
                elif cmd == "/حفظ":
                    print(f"حُفظت الحالة في: {self.save()}", file=stdout)
                else:
                    print(f"أمر غير معروف: {cmd} — الأوامر عبر /مساعدة",
                          file=stdout)
                continue
            try:
                reply = self.handle(user, text)
            except ValueError as exc:
                # رفض معلن من الجسر (رمز لا يخص المستخدم مثلاً) — يُعرض
                # ويكمل الوحدة ولا ينهر العملية
                print(f"مرفوض: {exc}", file=stdout)
                continue
            print(reply.text, file=stdout)
            if reply.attachment:
                print(f"📎 مرفق: {reply.attachment}", file=stdout)


def run_app_mode(data_dir: str = "rasan_app_data") -> int:
    """وضع app من سطر الأوامر: إقلاع معلن ثم وحدة تفاعلية."""
    app = RasanApp(data_dir=data_dir)
    summary = app.boot()
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    return app.run_repl()
