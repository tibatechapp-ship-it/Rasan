"""reflection — التأمل بعد كل مهمة: تقييم الناتج واستخلاص درس مسند.

الدرس لا يُكتب إلا من فشل حقيقي بسببه الحقيقي (رسالة الخطأ نفسها)،
فلا تعميمات فارغة ولا دروس من نجاح مفترض. كل تأمل يُسجل في سجل التأمل
ولم يتم إخفاؤه.
"""
from __future__ import annotations

from rasan_agentx.arabic import keywords
from rasan_agentx.core.contracts import Lesson, Outcome, Task


def review(agent, task: Task, outcome: Outcome) -> None:
    """يقيّم الناتج، يكتب الدرس عند الفشل، يسجل العرضية — بلا استثناءات."""
    if outcome.ok:
        agent.memory.log_reflection(
            task.id,
            f"نجاح: {len(outcome.evidence)} خطوة بأدلة كاملة",
            accepted=True)
    else:
        cause = outcome.declared_unknown or "خطأ غير مصنف"
        lesson = Lesson(
            condition="عند طلب مشابه لـ: " + " ".join(keywords(task.text)),
            action=f"تحقق أولاً من: {cause[:140]} — واقرأ مخطط الأداة "
                   f"قبل إرسال المدخلات",
            source_task=task.id)
        agent.memory.semantic.add_lesson(lesson)
        outcome.lessons.append(lesson)
        agent.memory.log_reflection(
            task.id, f"فشل مصنَّف: {cause[:140]} → درس مكتسب", accepted=False)
    agent.memory.episodic.record(task.id, task.text, outcome)
