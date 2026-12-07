# agentx — vendored copy of rasan-agentx

نسخة **مُضمَّنة (vendored)** من حزمة بايثون `rasan-agentx`، تعيش داخل هذا
المستودع بدلاً من git submodule.

| البند | القيمة |
|---|---|
| المصدر | https://github.com/tibatechapp-ship-it/rasan-agentx |
| الـ commit | `51b2021` (v0.8.0) — انظر `VENDORED_SHA.txt` |
| الرخصة | MIT (`LICENSE`) — التفاصيل في `NOTICE` |
| توثيق المصدر الأصلي | `README.upstream.md` |

## لماذا vendored وليس submodule

1. مستودع Rasan **عام**، و`rasan-agentx` **خاص**: أي `git clone --recurse-submodules`
   من الخارج كان يفشل عند إشارة الـ submodule.
2. `actions/checkout` الافتراضي لا يجلب submodules، فتظل الشيفرة غير متحقَّق منها في CI.

## كيف يُحدَّث

```bash
./scripts/sync-agentx.sh <commit-or-tag>
```

السكربت يجلب المصدر إلى مجلد مؤقت، يستبدل محتوى `agentx/` مع الحفاظ على
`VENDORED_SHA.txt` و`NOTICE` و`LICENSE` و`README.md`، ثم يطبع تذكيراً بمراجعة
الفرق قبل commit. راجع الفرق دائماً: `git diff --stat agentx/`.

## الحالة التشغيلية — مهم

هذا المجلد **مكتبة بايثون + REPL**، وليس خدمة HTTP. الجسر في
`server/agentx.js` يتصل بخدمة HTTP منفصلة على المسار
`POST /v1/assistant/respond`، وهذا المسار **غير منفَّذ** في v0.8.0.
لذلك يبقى التكامل *seam* موثّقاً وغير مفعّل: `RASAN_AGENTX_ENABLED` يجب أن
يبقى غير مضبوط (الافتراضي: معطّل).

## الاختبارات

حزمة بايثون: `python3 -m pytest agentx/tests` (ستحتاج `requirements.txt`؛ بعض
اختبارات PDF تتطلب `reportlab`/`pypdf`).

جسر Node: `npm test` على مستوى الجذر — يشمل `tests/agentx.test.js`.
