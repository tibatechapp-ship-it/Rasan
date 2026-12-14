# بروتوكول السوكيت (socket.io) — الأحداث ذات الصلة بالرسائل

مرجع مختصر للأحداث ذات الصلة بالرسائل: AAD/nonce (T2)، رقم التسلسل لكل جهاز (T11)،
F2 forward secrecy (X3DH + Double Ratchet, T3)، وF4 إخفاء التوقيت/الحجم (T12).
المصدر التنفيذي: `server/server.js` و`web/app.js`/`web/crypto.js`/`web/ratchet.js`/`web/prekeys.js`،
والاختبارات `tests/message-aad.test.js`, `tests/message-seq.test.js`, `tests/ratchet-x3dh.test.js`,
`tests/x3dh.test.js`, `tests/prekeys.test.js`, `tests/message-aad-v3.test.js`.

## `message` (خادم → غرفة المحادثة)

```json
{
  "id": 123, "conversationId": "c1", "senderId": "u1", "senderName": "…",
  "type": "text",
  "ciphertext": "…", "iv": "…", "nonce": "32 hex chars أو null",
  "time": 1700000000000, "attachmentId": null, "replyTo": null,
  "senderDevice": "d<32 hex> أو null", "counter": 7, "aadVersion": 3,
  "ratchetPub": "base64 DH pub أو null", "msgNum": 0, "pn": 0,
  "x3dhHdr": "{v,device,ik,ek,spkId,opk} JSON أو null",
  "clientId": "معرّف العميل (اختياري، ≤64)"
}
```

- **إخفاء النوع (F4):** الخادم يخزّن ويبثّ `type: "text"` دائماً؛ النوع الحقيقي (`file`/`poll`/`location`) داخل المظروف `r4:` (حقل `ty`) ويُستعاد على العميل بعد الفك. التوجيه والإشعارات لا تعتمد على النوع.
- `nonce` جزء من AAD. **AAD v4 (F4، يحل مكان v3 حيث `aadVersion=4`):**
  `rasan-v4|conv:<id>|from:<uid>|device:<dev>|type:sealed|nonce:<n>|counter:<c>` ثم `|ratchet:<ratchetPub>|n:<msgNum>` حين يوجد ratchet.
  الوسم ثابت `type:sealed` (= مضمون الاخفاء) و`pn` **غير** مربوط (يُرسل في الرأس فقط).
  **AAD v3 (F2 ratchet، كل رسالة ratchet جديدة):**
  `rasan-v3|conv:<id>|from:<uid>|device:<dev>|type:<t>|nonce:<n>|counter:<c>|ratchet:<ratchetPub>|n:<msgNum>`
  (ترميز الحقل في التطبيق: `counter` و`msgNum`/`pn` مربوطة بمادة ratchet؛ السطر أعلاه يطابق `web/crypto.js::messageAadV3`).
  **AAD v2 (F1):** `rasan-v2|conv:<id>|from:<sender>|device:<dev>|type:<t>|nonce:<n>|counter:<c>`
  **AAD v1 (قديم):** `rasan-v1|conv:<id>|from:<sender>|type:<t>|nonce:<n>`.
  fallback: v4 عند `aadVersion==4 && senderDevice && counter` (وإن وُجد ratchetPub+msgNum يُربطان)؛ ثم v3 عند `aadVersion==3 && ratchetPub && msgNum`؛ ثم v2 عند `aadVersion==2 && senderDevice && counter`؛ وإلا v1/legacy. الخادم يقبل `aadVersion=4` فقط مع seq كامل (`hasSeq`).
- `senderDevice` + `counter`: رقم تسلسل لكل (محادثة، مرسل، جهاز) يبدأ من 1 (T11).
- حقول ratchet: `ratchetPub` = مفتاح DH العلني الحالي للمرسل، `msgNum` = رقم الرسالة داخل السلسلة، `pn` = طول السلسلة السابقة، `x3dhHdr` = رأس X3DH لأول رسائل الاتصال (يحمل `ik/ek/spkId/opk/device`) ويستمر حتى يثبت الاستلام.
- الخادم يخزن/يعيد هذه الحقول كما هي ولا يراها كنص واضح؛ لا يملك مفاتيح خاصة.
- **`time` ليس الوقت الحقيقي (F4/T12):** الخادم يزيحه عشوائياً ±5 أيام
  (`shiftOuterTime`). الوقت الحقيقي يُرسَل **داخل** `ciphertext` كمظروف
  `r4:{"v":1,"t":<ms>,"b":"<b64>","p":"<pad>"}` ويفكّه العميل فقط؛ لا حقول `realTime`
  في أي حدث سوكيت ولا في أي استجابة REST. الحمولة محشوّة إلى 512/1024/4096/16384 بايت
  قبل التشفير (فئة حجم خشنة بدل الطول الفعلي).
- **الترتيب المعروض** يقوم على الوقت الحقيقي بعد الفك: `web/seq.js::displayTime` /
  `sortForDisplay` (realTime → counter → msgNum → id). لا تعتمد على `time` الوارد.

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
  T3 في `docs/security/threat-model-rasan.md` هو **forward secrecy**، وقد صار
  MITIGATED في F2 — انظر قسم T3 هناك).
  الكشف يبدأ بعد تثبيت أساس الجهاز: أول رسالة من جهاز جديد تُعدّ أساساً مع إعلان
  عدد المفقود بلا إنذار — لا تمييز ممكن بين تاريخ مبتور ورسائل سابقة الحجب.
- **Forward secrecy = F2 (X3DH + Double Ratchet، AAD v3)**؛ `server/group_keys.js`
  بنية *مستوحاة من* RFC 9420 لا تنفيذاً متوافقاً.
- **إشارات المكالمات مظروفة (F6)** — انظر قسم `call:*` أدناه؛ الوسائط نفسها
  DTLS-SRTP طرف-لطرف وتبقى مكشوفة IP للطرف الذي تتصل به (طبيعة WebRTC).

## `call:*` (إشارات مكالمات صوت/فيديو — مظروفة F6)

كل إشارة تُرسل مظروفة `c1:<iv>.<ct>` (AES-GCM-256) بمفتاح مشتق من هويتي
الطرفين + salt عشوائي للمكالمة؛ الخادم يمرّرها كما هي ولا يرى `sdp` ولا
مرشحات ICE ولا بصمة DTLS.

**العميل → الخادم**

```json
{ "conversationId": 12, "toUserId": 7, "sealed": "c1:iv.ct", "salt": "b64-16b", "video": false }
```

- `call:offer` — يتطلب `sealed` + `salt` (16 بايت base64) + عضوية الطرفين.
- `call:answer` — `{ "toUserId": 7, "sealed": "c1:iv.ct" }` (بعد اقتران قائم).
- `call:ice` — `{ "toUserId": 7, "sealed": "c1:iv.ct" }` (مظروف مرشح ICE).
- `call:end` / `call:reject` — ينهيان الاقتران؛ `call:end` يقبل حمولة
  اختيارية `{ reason: "answered_elsewhere" }` (F7).

**الخادم → المستقبل**: نفس المظروف + `from` وأحياناً `fromName`/`fromPub`
(مفتاح الهوية العام للطرف المتصل، لاشتقاق مفتاح المكالمة وفحص TOFU) +
`call:busy` / `call:unavailable` / `call:error {reason:"forbidden"}`.

**F7 — متانة الاقتران (لا تغيير في المظروف):**

- **TTL للاقتران:** خريطة الانشغال تُدار بـ`server/callpairs.js`
  (`CALL_PAIR_TTL_MS = 120s`) مع كنس كل 30 ثانية (`unref`). عرض رنّ 45ث
  ينتهي تلقائياً → لا انشغال دائم بعد تعليق جهاز. كل `answer`/`ice` يجدّد
  الطابع الزمني. **الاقتران المؤكَّد** (وصل `call:answer` فعلاً) مُعفى من
  الكنس إطلاقاً — مكالمة حيّة تبقى مشغولة حتى end/reject/disconnect ولو
  طالت ساعة بلا إشارات (بعد نهاية trickle ICE لا إشارات للتحلية).
  إدخالات مكالمة المجموعة `{peer:null}` محصّنة كذلك.
- **انشغال المتصل:** offer من مستخدم مشغول → `call:busy {self:true}` له هو
  بدل الإسقاط الصامت.
- **إجابة مزدوجة (تعدد أجهزة):** أول `call:answer` يفوز؛ بقية أجهزة
  المستجيب نفسه تستقبل `call:end {reason:"answered_elsewhere"}` ويعرض
  العميل رسالة مخصصة (لا "انتهت المكالمة").
- **تثبيت بصمة DTLS:** العميل يقارن بصمة `a=fingerprint` في SDP المطبَّق
  مع البصمة التي وصلت **داخل** المظروف (`fingerprintMatches`)، ويرفض أي
  اختلاف قبل `setRemoteDescription`. هذا قفل اتساق على ما وقّعه الطرف
  الآخر؛ الثقة تبقى في المظروف نفسه (TOFU على `fromPub`).

**حدود**: SDP مظروف ≤ 32KB، ICE مظروف ≤ 4KB، محدد معدل 120 إشارة/10ث
لكل اتصال. لا تخزين ولا صفوف DB. على `.onion` تُمنع المكالمات في العميل
(WebRTC يكشف IP).
