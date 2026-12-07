"""rasan_bridge — جسر رسان: من رسالة مستخدم إلى رد محادثة بأدلة.

راسان تطبيق تواصل (نمط سجنال/واتساب)؛ هذا الجسر هو قدرته الذكية.
الطبقات الأساسية (v0.2.0) + طبقات المتانة (v0.3.0 — البند 12 من خريطة
الإثراء، بأنماط بوتات المراسلة الناضجة):
- **خريطة جلسات**: كل مستخدم له جلسة مستقرة بمعرف وعدّاد رسائل وآخر
  ظهور — الجلسة تُعلن في meta لا تُخمن.
- **حدود معدل**: نافذة منزلقة لكل مستخدم (افتراضي 20 رسالة/60 ثانية) —
  ما تجاوزها يُرد برسالة مهذبة تحمل زمن إعادة المحاولة، ولا يُشغَّل
  الوكيل أصلاً.
- **إعادة تسليم آمنة**: message_id مكرر يعيد الرد المخزن حرفياً مع
  وسم replayed — المنصة تعيد الإرسال والمستخدم لا يرى جوابين مختلفين
  ولا يُشغَّل الوكيل مرتين.
- **إعلان الوسائط**: المرفقات الوسائطية تُسجل وتُعلن في الرد — استخراج
  محتواها غير متاح بعد ويُعلن عند طلبه ولا يُخترع.
- **تصدير/استعادة حالة**: seq والجلسات قابلة للتصدير والاستعادة —
  خطوة أولى نحو التنفيذ الدائم (الموجة 2) بلا حالة سحرية.
- ذاكرة لكل مستخدم بعزل كامل + تذكّر واسترجاع مقيّس بالمستخدم.

طبقات الموجة الثانية (v0.4.0):
- **بوابة الموافقة البشرية** (البند 2): الأدوات التي لا رجعة فيها
  (إرسال/حذف/دفع) تُحجب قبل التنفيذ، ويولد رمز طلب مرتبط بالمستخدم —
  القبول يعيد حل المهمة بإذن مرة واحدة، والرفض معلن ولم يُنفذ شيء.
- **التنفيذ الدائم** (البند 3): journals_dir اختياري يجعل كل مهمة
  تكتب خطواتها فوراً في سجل JSONL قابل للاستئناف بعد الانقطاع.
"""
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field, replace
from typing import Any, Dict, List, Optional, Tuple

from rasan_agentx.core.agent import ReActAgent
from rasan_agentx.core.approval import ApprovalGate
from rasan_agentx.core.contracts import Outcome, Task
from rasan_agentx.core.memory import AgentMemory
from rasan_agentx.specialists import SPECIALISTS, SpecialistAgent, \
    detect_specialist
from rasan_agentx.tools.full import make_full_registry

_LONG_MESSAGE = 800          # عتبة الرسالة الطويلة (أحرف)
_MAX_DELIVERED = 500         # سقف ذاكرة إعادة التسليم — الأقدم يُسقط معلناً
_STATE_SCHEMA = "rasan-bridge-state/1"


@dataclass
class Reply:
    """رد دردشة واحد: نص + مرفق اختياري + أثر التخصص والأدلة."""
    text: str
    ok: bool
    specialist: str
    evidence_count: int
    declared_unknown: Optional[str] = None
    attachment: Optional[str] = None
    meta: Dict[str, Any] = field(default_factory=dict)


class RasanBridge:
    """بوابة رسان: رسالة → وكيل بأدوات كاملة → رد قابل للعرض."""

    def __init__(self, projects_dir: Optional[str] = None,
                 pdf_dir: Optional[str] = None,
                 search_provider: str = "auto",
                 rate_limit: int = 20,
                 rate_window_s: float = 60.0,
                 journals_dir: Optional[str] = None,
                 pdf_roots: Optional[List[str]] = None,
                 audit_dir: Optional[str] = None) -> None:
        from rasan_agentx.projects import ProjectStore
        self.registry = make_full_registry(
            store=ProjectStore(projects_dir), pdf_dir=pdf_dir,
            search_provider=search_provider, pdf_roots=pdf_roots)
        self._memories: Dict[str, AgentMemory] = {}
        self._sessions: Dict[str, Dict[str, Any]] = {}
        self._hits: Dict[str, List[float]] = {}
        self._delivered: Dict[str, Reply] = {}
        self._seq = 0
        self.rate_limit = max(1, int(rate_limit))
        self.rate_window_s = max(1.0, float(rate_window_s))
        # بوابة الموافقة البشرية: مسلحة دائماً على سجل هذا الجسر —
        # الأدوات destructive تُحجب حتى إذن صريح مرتبط بالمستخدم
        self._gate = ApprovalGate()
        self.registry.set_approval_gate(self._gate)
        # التنفيذ الدائم: مجلد سجلات اختياري — كل مهمة تكتب خطواتها
        self._journals_dir = journals_dir
        # عقود طبقة النشر (الموجة السادسة): أرشفة التدقيق خارج العملية —
        # كل مدخل يُلحق بملف JSONL فوراً ويبقى عبر إعادة التشغيل
        if audit_dir:
            from pathlib import Path as _Path
            _Path(audit_dir).mkdir(parents=True, exist_ok=True)
            self.registry.set_audit_sink(
                str(_Path(audit_dir) / "audit.jsonl"))

    # ------------------------------------------------------- المستخدمون
    def memory_for(self, user_id: str) -> AgentMemory:
        if user_id not in self._memories:
            self._memories[user_id] = AgentMemory()
        return self._memories[user_id]

    def session_for(self, user_id: str) -> Dict[str, Any]:
        """جلسة المستخدم المستقرة: معرف ثابت وعدّاد رسائل وآخر ظهور."""
        if user_id not in self._sessions:
            self._sessions[user_id] = {
                "session_id": f"sess-{user_id}",
                "created_ts": time.time(),
                "messages": 0,
                "last_seen_ts": 0.0,
            }
        return self._sessions[user_id]

    # ------------------------------------- التذكّر المقيّس بالمستخدم
    def remember(self, user_id: str, key: str, value: Any,
                 source: str = "user") -> Dict[str, Any]:
        """تخزين حقيقة في نطاق مستخدم — عبر الذاكرة المقيّسة."""
        return self.memory_for(user_id).user_scoped.remember(
            user_id, key, value, source)

    def recall(self, user_id: str, query: str, k: int = 3) -> List[Dict]:
        """استرجاع حقائق مستخدم بالتقاطع المعجمي — داخل نطاقه حصراً."""
        return self.memory_for(user_id).user_scoped.recall(
            user_id, query, k)

    # ------------------------------------------------- إعادة التسليم
    def _replay(self, mid: str) -> Optional[Reply]:
        cached = self._delivered.get(mid)
        if cached is None:
            return None
        return replace(cached, meta={**cached.meta, "replayed": True})

    def _cache_reply(self, mid: str, reply: Reply) -> None:
        if not mid:
            return
        self._delivered[mid] = reply
        while len(self._delivered) > _MAX_DELIVERED:
            oldest = next(iter(self._delivered))
            self._delivered.pop(oldest)

    # ----------------------------------------------------- حدود المعدل
    def _rate_blocked(self, user_id: str) -> Optional[Reply]:
        now = time.time()
        window = [t for t in self._hits.get(user_id, [])
                  if now - t < self.rate_window_s]
        self._hits[user_id] = window
        if len(window) >= self.rate_limit:
            oldest = min(window) if window else now
            retry = max(1, int(self.rate_window_s - (now - oldest)))
            return Reply(
                text=(f"تجاوزت حدود المعدل ({self.rate_limit} رسالة كل "
                      f"{int(self.rate_window_s)} ثانية) — أعد المحاولة "
                      f"بعد {retry} ثانية تقريباً."),
                ok=False, specialist="bridge", evidence_count=0,
                meta={"rate_limited": True, "retry_after_s": retry,
                      "limit": self.rate_limit,
                      "window_s": self.rate_window_s})
        return None

    # ---------------------------------------------------------- الرسائل
    def handle_message(self, user_id: str, text: str,
                       data: Optional[Dict[str, Any]] = None) -> Reply:
        text = (text or "").strip()
        # مسار الموافقة اللغوي: «موافق ap-…» / «ارفض ap-…» — قبل كل شيء،
        # فقرار الموافقة ليس رسالة مهام ولا يدخل حدود المعدل
        m = re.match(r"^(موافق|أوافق|أرفض|ارفض)\s+(ap-[0-9a-f]{4,16})$",
                     text)
        if m:
            # الرمز المجهول/الغريب/المنقضي: رفض معلن يصلح المسار — لا
            # استثناء يهدم مسار الرسائل
            try:
                return self.handle_approval(
                    user_id, m.group(2), m.group(1) in ("موافق", "أوافق"))
            except ValueError as exc:
                return Reply(
                    text=str(exc), ok=False, specialist="bridge",
                    evidence_count=0,
                    meta={"approval_error": True,
                          "approval_token": m.group(2)})
        data = dict(data or {})
        mid = str(data.get("message_id") or "").strip()
        # إعادة تسليم مكررة → الرد المخزن حرفياً بلا تشغيل جديد
        replay = self._replay(mid) if mid else None
        if replay is not None:
            return replay
        blocked = self._rate_blocked(user_id)
        if blocked is not None:
            return blocked
        self._hits.setdefault(user_id, []).append(time.time())
        self._seq += 1
        task_id = f"{user_id}#{self._seq}"
        session = self.session_for(user_id)
        session["messages"] += 1
        session["last_seen_ts"] = time.time()
        meta: Dict[str, Any] = {
            "session_id": session["session_id"],
            "session_messages": session["messages"],
            "task_id": task_id,
        }
        if mid:
            meta["message_id"] = mid
        # الوسائط تُعلن ولا تُخترع: الاستخراج غير متاح بعد ويُعلن
        media = data.get("media")
        media_note = ""
        if isinstance(media, list) and media:
            kinds = sorted({str(m.get("kind", "غير معلن"))
                            for m in media if isinstance(m, dict)})
            meta["media_count"] = len(media)
            meta["media_kinds"] = kinds
            media_note = (f"📎 وسائط مسجلة: {len(media)} "
                          f"({'/'.join(kinds)}) — استخراج محتواها غير "
                          f"متاح بعد ويُعلن عند طلبه.")
        # رسالة طويلة بلا بيانات → إحصاء نص (لا تجاهل ولا اختراع)
        if len(text) > _LONG_MESSAGE and not data:
            data = {"text": text}
            text = "اُحصِ إحصائيات النَّص التالي"
        outcome, domain, contract = self._execute_task(
            task_id, user_id, text, data)
        attachment = None
        if outcome.ok and outcome.evidence \
                and outcome.evidence[-1].get("tool") == "pdf_report":
            attachment = outcome.evidence[-1]["result"].get("path")
        reply_text = self._format(outcome, domain, contract)
        # بوابة الموافقة: خطوة محجوبة برمز السبب المهيكل (destructive_
        # blocked) من السجل — لا مطابقة نصية على رسالة بشرية — ورمز
        # طلب مرتبط بالمستخدم، ولم يُنفذ شيء بعد
        if not outcome.ok and outcome.evidence:
            last = outcome.evidence[-1]
            if last.get("reason_code") == "destructive_blocked" \
                    and last.get("tool"):
                token = self._gate.request(user_id, last["tool"],
                                           task_id, text, data)
                meta["approval_required"] = True
                meta["approval_token"] = token
                meta["blocked_tool"] = last["tool"]
                reply_text = "\n".join([
                    reply_text,
                    f"هذا الإجراء ({last['tool']}) لا رجعة فيه — لم "
                    f"يُنفذ شيء بعد. أقر بإرسال «موافق {token}» أو "
                    f"ارفض بـ«ارفض {token}»."])
        if media_note:
            reply_text = "\n".join([reply_text, media_note])
        reply = Reply(text=reply_text, ok=outcome.ok, specialist=domain,
                      evidence_count=len(outcome.evidence),
                      declared_unknown=outcome.declared_unknown,
                      attachment=attachment, meta=meta)
        self._cache_reply(mid, reply)
        return reply

    # ------------------------------------- التنفيذ + بوابة الموافقة
    def _execute_task(self, task_id: str, user_id: str, text: str,
                      data: Dict[str, Any]) -> Tuple[Outcome, str, list]:
        """حل مهمة واحدة عبر الأخصائي — مع سجل دائم إن ضُبط مجلد السجلات."""
        domain = detect_specialist(text)
        agent = ReActAgent(self.registry, self.memory_for(user_id))
        sagent = SpecialistAgent(agent, domain)
        journal = None
        if self._journals_dir:
            from rasan_agentx.core.durable import DurableJournal
            journal = DurableJournal(self._journals_dir, task_id)
        outcome, contract = sagent.solve(
            Task(id=task_id, text=text, data=data), journal=journal)
        return outcome, domain, contract

    def handle_approval(self, user_id: str, token: str,
                        approve: bool) -> Reply:
        """قرار الموافقة: قبول → تنفيذ مرة واحدة بإذن مستهلك، رفض →
        قرار مسجل ولم يُنفذ شيء."""
        if approve:
            rec = self._gate.approve(user_id, token)
            self.registry.arm_bypass(rec["tool"])
            outcome, domain, contract = self._execute_task(
                rec["task_id"], user_id, rec["text"], rec["data"])
            reply_text = self._format(outcome, domain, contract)
            return Reply(text=reply_text, ok=outcome.ok,
                         specialist=domain,
                         evidence_count=len(outcome.evidence),
                         declared_unknown=outcome.declared_unknown,
                         meta={"session_id":
                               self.session_for(user_id)["session_id"],
                               "approved": True,
                               "approval_token": token,
                               "approved_tool": rec["tool"]})
        rec = self._gate.reject(user_id, token)
        return Reply(
            text=(f"تم رفض الإجراء ({rec['tool']}) — لم يُنفذ شيء "
                  f"ولا أثر جانبي، والقرار مسجل."),
            ok=True, specialist="bridge", evidence_count=0,
            meta={"approval_rejected": True, "approval_token": token,
                  "rejected_tool": rec["tool"]})

    # ------------------------------------------- تصدير واستعادة الحالة
    def export_state(self) -> Dict[str, Any]:
        """حالة الجسر قابلة للفحص: seq + الجلسات + الموافقات المعلقة +
        ردود إعادة التسليم — بلا حالة سحرية."""
        from dataclasses import asdict
        return {
            "schema": _STATE_SCHEMA,
            "seq": self._seq,
            "sessions": {u: dict(s) for u, s in self._sessions.items()},
            "delivered_cached": len(self._delivered),
            "pending_approvals": self._gate.export_state(),
            "delivered": {mid: asdict(r)
                          for mid, r in list(self._delivered.items())
                          [-_MAX_DELIVERED:]},
        }

    def restore_state(self, state: Dict[str, Any]) -> None:
        """استعادة seq والجلسات والموافقات وردود إعادة التسليم بعد إعادة
        تشغيل العملية — المخطط يُفحص."""
        if not isinstance(state, dict) \
                or state.get("schema") != _STATE_SCHEMA:
            raise ValueError(
                f"حالة الجسر بمخطط غير معروف — المطلوب: "
                f"'{_STATE_SCHEMA}' مع seq وجلسات")
        self._seq = int(state.get("seq", 0))
        sessions = state.get("sessions", {})
        self._sessions = {str(u): dict(s) for u, s in sessions.items()}
        # الموافقات المعلقة: مفتاح إضافي اختياري — غيابه يعني بلا معلقات
        if state.get("pending_approvals"):
            self._gate.restore_state(state["pending_approvals"])
        delivered = state.get("delivered") or {}
        restored: Dict[str, Reply] = {}
        for mid, rec in list(delivered.items())[-_MAX_DELIVERED:]:
            if not isinstance(rec, dict) or not isinstance(rec.get("text"),
                                                           str):
                raise ValueError(
                    f"رد إعادة تسليم مشوه في الحالة للمفتاح '{mid}' — "
                    f"المطلوب: كائن Reply متسلسل بحقل نصي")
            restored[str(mid)] = Reply(
                text=rec["text"], ok=bool(rec.get("ok")),
                specialist=str(rec.get("specialist") or "bridge"),
                evidence_count=int(rec.get("evidence_count") or 0),
                declared_unknown=rec.get("declared_unknown"),
                attachment=rec.get("attachment"),
                meta=dict(rec.get("meta") or {}))
        self._delivered = restored

    # -------------------------------------------------------- التنسيق
    def _format(self, outcome, domain: str, contract) -> str:
        name_ar = SPECIALISTS[domain]["name_ar"]
        lines = []
        if outcome.ok:
            lines.append(self._render_answer(outcome.answer))
        else:
            lines.append("لا أستطيع الجواب بدقة.")
            if outcome.declared_unknown:
                lines.append(outcome.declared_unknown)
        lines.extend(contract)
        lines.append(f"— {name_ar} | الأدلة: "
                     f"{len(outcome.evidence)} خطوة")
        return "\n".join(lines)

    @staticmethod
    def _render_answer(answer: Any) -> str:
        if isinstance(answer, str):
            return answer[:400]
        if isinstance(answer, (int, float)) and not isinstance(answer, bool):
            return str(answer)
        if isinstance(answer, dict):
            if "results" in answer:   # بحث: اقتباس + مصدر لكل نتيجة
                out = []
                for r in answer["results"][:5]:
                    out.append(f"• {r.get('title', '')[:70]} — "
                               f"{r.get('quote', '')[:120]} "
                               f"({r.get('source', '')})")
                if answer.get("declared"):
                    out.append(answer["declared"])
                if answer.get("note"):
                    out.append(f"ملاحظة: {answer['note']}")
                out.append(f"المزود: {answer.get('provider', '')}")
                return "\n".join(out) or "لا نتائج"
            if "progress_pct" in answer:   # حالة مشروع
                return (f"التقدم: {answer['progress_pct']}% "
                        f"({answer['done']}/{answer['total']}) — "
                        f"فائت: {answer['overdue']}")
            if "pages" in answer and "sha256_8" in answer:   # تقرير PDF
                return (f"تم إنشاء التقرير: {answer['pages']} صفحة، "
                        f"{answer['bytes']} بايت، هاش {answer['sha256_8']}\n"
                        f"المسار: {answer['path']}")
            return json.dumps(answer, ensure_ascii=False)[:600]
        return json.dumps(answer, ensure_ascii=False)[:600]
