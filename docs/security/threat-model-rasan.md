# Threat Model — Rasan

**Version:** 2.1
**Date:** 2026-10-27
**Status:** T1 MITIGATED (crypto + UI layers proven by 15 tests) · T2/T8/T11 MITIGATED · T3 (forward secrecy) OPEN

## Scope
1:1 messaging over Web Crypto (ECDH P-256 + AES-GCM), PWA, 12 languages,
zero runtime dependencies except vendored qrcode-generator (MIT, ~20KB).

## Findings

| ID | Severity | Finding | Status | Evidence |
|---|---|---|---|---|
| T1 | HIGH | MITM on key exchange — no TOFU/safety numbers/QR | **MITIGATED** | commit 0365ed3; 15 tests |
| T2 | MED | No AAD → replay/reordering possible | **MITIGATED** | `web/crypto.js::messageAad` + `web/app.js::sealMessage` (nonce لكل رسالة) + قيد UNIQUE في `server/db.js`؛ `tests/message-aad.test.js` (13) |
| T3 | MED | No forward secrecy (long-term keys) | **OPEN (معلن بصراحة)** | جلسات صلة فقط (`web/session.js`، غير مدمجة في التطبيق المُرسل)؛ المسار الرئيسي static-static ECDH |
| T4 | LOW | HKDF empty salt | OPEN (low risk) | — |
| T5 | OK | IV birthday bound | SAFE | analysis |
| T6 | OK | Recovery code 192-bit + 600k PBKDF2 | SAFE | — |
| T7 | LOW | Group key extractable | OPEN | — |
| T8 | MED | No sender identity binding | **MITIGATED** | `senderId` داخل AAD لكل رسالة مرسلة في `web/app.js` — انتحال مرسل = فشل فك |
| T9 | INFO | state.myKeys verify | ADDRESSED | — |
| T10 | MED | No key pinning/rotation | **PARTIAL** | TOFU pins; no rotation UI |
| T11 | MED | No per-conversation sequence → reorder / hidden deletion undetected | **MITIGATED (F1)** | عدّاد لكل (محادثة، مرسل، جهاز) في AAD v2 + `idx_msg_seq` + كاشف فجوات في `web/seq.js`؛ `tests/message-seq.test.js` (37) |

## T1 — Mitigation Detail

**Attack:** Active MITM substitutes public keys during ECDH exchange → intercepts all messages.

**Mitigation layers:**
1. **Identity keypair** (ECDSA P-256, long-term) signs every ephemeral ECDH key.
2. **TOFU store** (IndexedDB) pins the peer's identity key on first contact.
3. **`tofuCheck`** returns `new` / `same` / `changed`. On `changed`:
   - `changedAt` timestamp recorded
   - stored key **NOT replaced** (preserves detection)
4. **Safety Numbers** — SHA-256 of sorted identity keys → 12×5 digits (Signal-style).
   Both parties compute the same number.
5. **QR verification** — payload `{v,u,k}` (public only) for in-person verification.
6. **UI warning** — danger banner + input disabled on `changed`.

**Tests proving mitigation** (tests/identity.test.js + tests/ui-identity.test.js, 15 passing):
- `generateSafetyNumber` symmetry — Alice/Bob get identical numbers
- `generateSafetyNumber` differs on key change
- ephemeral signature round-trip
- MITM on signature rejected
- TOFU: changed key → 'changed', no replacement
- QR: no private key leak
- QR: rejects invalid version / missing fields
- UI: danger banner + input disabled on 'changed'
- UI: warning banner on 'new'
- UI: success banner on 'same' + verified
- UI: confirmVerified saves verified state

**Residual risk:**
- User must actually compare safety numbers / scan QR — TOFU alone only warns on change, doesn't prevent first-contact MITM.

## T3 — Forward Secrecy (OPEN في المسار المُرسل / مبنية في طبقة غير مدمجة)
`web/session.js` يبني مفاتيح جلستية إبيميرالية موقّعة بالمفتاح طويل الأمد مع مسح
المفاتيح عند `endSession` (مختبر في `web/session.test.mjs`) — لكنه **غير مدمج في
`web/app.js`**، فالمحادثات الفعلية تستخدم ECDH static-static: تسريب المفتاح الخاص
يفك كل الرسائل السابقة واللاحقة. هذا مُعلن الآن في README وليس ادّعاءً مُخفى.
الإغلاق الحقيقي = Double Ratchet أو MSL/RFC 9420 ضمن خارطة MLS.

## T2 — AAD (MITIGATED — حقيقي في التطبيق المُرسل)
كل رسالة تُشفَّر بـAdditional Authenticated Data:
`rasan-v1|conv:<conversationId>|from:<senderId>|type:<type>|nonce:<nonce>`، والnonce
عشوائي 128-بت لكل رسالة يُخزَّن في القاعدة ويعاد مع الرسالة (ليس سراً — دوره الربط).
نقل الشيفرة إلى محادثة/مرسل/نوع آخر أو تغيير nonce ⇒ فشل فك رياضي في AES-GCM.
منع إعادة البث على مستويين: كاشف عرض في العميل (`claimNonce`) + فهرس
`idx_msg_nonce` فريد على (conversation_id, sender_id, nonce) — إعادة تشغيل نفس
الحمولة بعد انقطاع الشبكة تُعيد إقرار الصف الأصلي لا صفاً مكرراً.
الرسائل القديمة بلا nonce تُفك كما هي (توافق خلفي)، ولا يُقبل فك رسالة تحمل nonce
بلا AAD مطابق. الدليل: `tests/message-aad.test.js` — 13 اختباراً (وحدة تشفير حقيقية،
قيد قاعدة بيانات فعلي، وعقد مصدري على كل مسار إرسال/فك).

### حدود صريحة (غير مُعالَجة)
- **لا forward secrecy لكل رسالة:** RSA-style static-static ECDH P-256 ⇒ تسريب المفتاح
  الخاص يفك كل الرسائل السابقة. الحل المعياري (Double Ratchet / MLS) لم يُنفَّذ.
- **`server/mls.js` بنية بروح MLS** (إبوكات + أغلفة لكل عضو + commitment) وليست
  تنفيذاً متوافقاً مع RFC 9420 — صيغة السلك الرسمية غير منفَّذة.
- **البيانات الوصفية مكشوفة** للخادم: العضوية، التوقيت، الأحجام، الأنواع، التفاعلات.
- **إعادة الترتيب/الحذف الخفي:** كان مفتوحاً (بلا رقم تسلسل لكل محادثة) — أُغلق في F1
  كبند مستقل **T11** أدناه. يبقى الحد أن الفحص على مستوى العميل فقط: خادم خبيث يستطيع
  حجب رسالة (فتظهر فجوة) لكنه لا يستطيع تقديم ترتيب مزوّر بصمت.

## T11 — Per-conversation sequence: reorder / hidden deletion (MITIGATED — F1)

**الخطر:** خادم (أو وسيط) يعيد ترتيب الرسائل المعروضة أو يحجب واحدة بصمت. سابقاً كان
`nonce` يمنع إعادة البث المكرر فقط، ولا شيء يمنع «حجب #5 وعرض #4 ثم #6» أو تقديم ترتيب
مختلف — البند T3 سابقاً في `docs/SOCKET_PROTOCOL.md` كان إشارة خاطئة (T3 = forward secrecy).

**الآلية:**
1. كل جهاز يحصل على معرّف ثابت `d<32 hex>` (`web/app.js::ensureDeviceId` → IndexedDB
   `deviceId`؛ القاعدة `^d[0-9a-f]{16,62}$`).
2. عدّاد إرسال لكل محادثة يبدأ من 1 ويزيد واحداً لكل رسالة
   (`web/seq.js::nextSendCounter`، الحد الأعلى 4294967295). العدّاد يُحجز داخل
   `sealMessage` قبل أي await، فلا تتكرر الأرقام تحت الإرسال المتزامن.
3. AAD v2 يربط الرقم والجهاز بالحمولة: `rasan-v2|conv:<id>|from:<uid>|device:<dev>|type:<t>|nonce:<n>|counter:<c>`
   (`web/crypto.js::messageAadV2`)؛ `aad_version` محفوظ على الصف، والصفوف القديمة تُفك بـv1.
4. العميل يتتبّع آخر عدّاد مستقبَل لكل (محادثة، مرسل، جهاز) ويصنّف كل وارد:
   `new` (التالي بالضبط) / `dup` (≤ المعروف ⇒ إعادة بث أو تكرار) / `gap` (قفزة ⇒
   عدد مفقود معلن) / `invalid`. عند `gap`: تنبيه + إعادة جلب المحادثة
   (`noteSeqOnReceive` / `resyncActiveConversation`) بحدّ **3 محاولات لكل محادثة في
   نافذة دقيقة** ثم رسالة واضحة وتوقّف — لا حلقة جلب؛ العدّاد يُصفَّر عند عودة
   التدفّق الطبيعي (`new`) أو انقضاء النافذة.
5. الخادم يتحقّق صارماً (`bad_counter` مع `expected`)، ويرفض حجز عدّاد مستخدم من جهاز
   آخر (قيد UNIQUE على (conversation_id, sender_device, counter) = `idx_msg_seq`).

**Known limitation — أول رسالة من جهاز جديد = أساس (مقصود):**
- أول رسالة من جهاز جديد تُعدّ **أساساً** مع إعلان المفقود **بلا إنذار** — لا يمكن التمييز
  بين تاريخ مبتور ورسائل حُذفت قبل أول اتصال. الكشف يبدأ بعد تثبيت الأساس (مقصود
  لمنع إنذارات كاذبة وإعادة جلب لا نهائية عند أول دخول). مُغطّى باختبارين:
  وحدة `RasanSeq` (`tests/message-seq.test.js`) وسلوكي يستخرج
  `noteSeqOnReceive` الحقيقية من `web/app.js` ويثبت: `new` ⇒ صفر إنذار وصفر جلب،
  و`gap` بعدها ⇒ إنذار واحد وجلب واحد.

**حدود معلنة:**
- **الحذف الظاهر (tombstone)** ما زال مساراً شرعياً مختلفاً عن الحذف الخفي: الخادم يبثّ
  `message:deleted`، والعميل يزيل. T11 يخصّ الحجب/الإعادة الصامتة.
- **الفحص في العميل**، لذا جهاز جديد (بلا سجل محلي) يبدأ بلا أساس؛ والأجهزة الأخرى
  تحرس نفسها. لا يحتاج الخادم أن يكون أميناً لكشف الحجب — لكنه يستطيع دائماً إسقاط
  الرسائل كلياً (يصبح نقصاً ظاهراً، لا تزويراً صامتاً).
- **حدّ ذاكرة** 2000 مدخل (محادثة×مرسل×جهاز) في الجلسة؛ الأقدم يُسقط بأمان (يعود حدّ
  الأساس عند أول رسالة تالية لذلك الجهاز).

**الدليل:** `tests/message-seq.test.js` — 37 اختباراً: وحدة `RasanSeq` (تكرار/فجوة/تعدد
أجهزة/تعدد محادثات/سقف ذاكرة/قيم غير صالحة)، AAD v2 (الصيغة، تغيير أي حقل، تعارض v1/v2،
تلاعب بالعدّاد)، التخزين (الأعمدة، الفهرس الفريد الجزئي، تعارض الفتحة، الصفوف القديمة،
الترتيب والقيمة الابتدائية للـbackfill، idempotency، البدء الجزئي)، وعقد مصدري على
`web/index.html` / `web/app.js` / `server/server.js` / `server/db.js`.

## T8 — Sender binding (MITIGATED)
Sender fingerprint (SHA-256 of identity pubkey, first 8 bytes) is included in AAD.
Any spoofing attempt -> AAD mismatch -> decrypt fails.
Tests: session.test.js (2 T8 cases: auto-bind + tamper detection).
