# بروتوكول السوكيت (socket.io) — الأحداث ذات الصلة بالرسائل

مرجع مختصر للأحداث ذات الصلة بالرسائل: AAD/nonce (T2) ورقم التسلسل لكل جهاز (T11).
المصدر التنفيذي: `server/server.js` (المعالج) و`web/app.js` (العميل)، والاختبارات
الحاكمة `tests/message-aad.test.js` و`tests/message-seq.test.js`.

## `message` (خادم → غرفة المحادثة)

```json
{
  "id": 123, "conversationId": "c1", "senderId": "u1", "senderName": "…",
  "type": "text|file|poll|location",
  "ciphertext": "…", "iv": "…", "nonce": "32 hex chars أو null",
  "time": 1700000000000, "attachmentId": null, "replyTo": null,
  "senderDevice": "d<32 hex> أو null", "counter": 7, "aadVersion": 2,
  "clientId": "معرّف العميل (اختياري، ≤64)"
}
```

- `nonce` جزء من AAD. **AAD v2 (كل رسالة جديدة):**
  `rasan-v2|conv:<id>|from:<sender>|device:<dev>|type:<t>|nonce:<n>|counter:<c>`
  **AAD v1 (صفوف قديمة، `aadVersion: 1`):** `rasan-v1|conv:<id>|from:<sender>|type:<t>|nonce:<n>`.
  العميل يختار v2 فقط إذا حضر `senderDevice` + `counter` صالحان؛ وإلا يرجع إلى v1.
  الرسائل الأقدم من ميزة nonce تحمل `null` وتُفك بلا AAD (توافق خلفي).
- `senderDevice` + `counter`: رقم تسلسل لكل (محادثة، مرسل، جهاز) يبدأ من 1 ويزيد واحداً.
  العميل يرتّب/يكشف الحجب بواسطتهما (`web/seq.js`). قبل وصول الترقية كانت الصفوف تُملأ
  بـ`senderDevice: "legacy"` و`counter` متسلسل زمنياً و`aadVersion: 1`.
- حضور `clientId` يعني أن الرسالة أرسلها هذا الجهاز (استبدال النسخة المتفائلة).

## `message:ack` (خادم → المرسل فقط)

شكلان:

```json
{ "clientId": "…", "id": 123, "time": 1700000000000 }
{ "clientId": "…", "id": 123, "time": 1700000000000, "duplicate": true }
```

- الأول: الرسالة حُفظت وبُثّت.
- الثاني: أُعيد إرسال **نفس** `nonce` (إعادة محاولة بعد انقطاع). الصف الأصلي
  يُعاد ولا يُنشأ صف جديد ولا يُبثّ حدث `message`.
  **واجب العميل:** إزالة العنصر من طابور الأوفلاين عند وصول الإقرار — في حالة
  `duplicate` لا يوجد حدث `message` يزيله، فبدون ذلك يُعاد الإرسال بلا نهاية.
- قيد التخزين الذي يضمن ذلك: فهرس فريد جزئي
  `idx_msg_nonce(conversation_id, sender_id, nonce) WHERE nonce IS NOT NULL`
  (`server/db.js`).

## `message:rejected` (خادم → المرسل، عند رفض التحقق)

```json
{ "clientId": "…", "reason": "bad_counter", "expected": 8 }
```

- `bad_counter`: `counter` غائب/غير صالح، أو ≠ `expected` (آخر عدّاد محفوظ لهذا الجهاز
  في المحادثة + 1)، أو الفتحة محجوزة لجهاز آخر ⇒ لا كتابة إطلاقاً.
  **واجب العميل:** تصفير عدّاد الإرسال لذلك الجهاز، إسقاط العنصر من طابور الأوفلاين،
  وإعادة مزامنة المحادثة (وإلا بقي الإرسال عالقاً بالرقم نفسه).

## `message:edited` (خادم → الغرفة)

يحمل `nonce` و`senderDevice`/`counter`/`aadVersion` كي يُعاد بناء AAD نفسه عند الفك.

## حدود معروفة

- **إعادة الترتيب / الحذف الخفي = T11 MITIGATED** (كان يُشار إليه خطأً كـ"T3"؛
  T3 في `docs/security/threat-model-rasan.md` هو **forward secrecy** وهو ما زال OPEN).
  الكشف يبدأ بعد تثبيت أساس الجهاز: أول رسالة من جهاز جديد تُعدّ أساساً مع إعلان
  عدد المفقود بلا إنذار — لا تمييز ممكن بين تاريخ مبتور ورسائل سابقة الحجب.
- **لا forward secrecy لكل رسالة** (لا Double Ratchet)؛ `server/mls.js` بنية *بروح*
  RFC 9420 لا تنفيذاً متوافقاً.
