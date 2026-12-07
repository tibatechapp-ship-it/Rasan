# بروتوكول السوكيت (socket.io) — الأحداث ذات الصلة بالرسائل

مرجع مختصر للأحداث التي تغيّرت مع إصلاح AAD (nonce لكل رسالة). المصدر التنفيذي:
`server/server.js` (المعالج) و`web/app.js` (العميل)، والاختبار الحاكم
`tests/message-aad.test.js`.

## `message` (خادم → غرفة المحادثة)

```json
{
  "id": 123, "conversationId": "c1", "senderId": "u1", "senderName": "…",
  "type": "text|file|poll|location",
  "ciphertext": "…", "iv": "…", "nonce": "32 hex chars أو null",
  "time": 1700000000000, "attachmentId": null, "replyTo": null,
  "clientId": "معرّف العميل (اختياري، ≤64)"
}
```

- `nonce` جزء من AAD: `rasan-v1|conv:<id>|from:<sender>|type:<t>|nonce:<n>`.
  الرسائل القديمة قد تحمل `null` وتُفك بلا AAD (توافق خلفي).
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

## `message:edited` (خادم → الغرفة)

يحمل `nonce` أيضاً كي يُعاد بناء AAD نفسه عند الفك.

## حدود معروفة

لا يوجد رقم تسلسل لكل محادثة، لذا إعادة الترتيب/الحذف الخفي ليس مكتشفاً —
مسجّل كـ **T3 OPEN** في `docs/security/threat-model-rasan.md`. لا forward
secrecy لكل رسالة (لا Double Ratchet)؛ `server/mls.js` بنية *بروح* RFC 9420
لا تنفيذاً متوافقاً.
