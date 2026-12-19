# Threat Model — Rasan

**Version:** 2.4
**Date:** 2026-12-14
**Status:** T1 MITIGATED · T2/T8/T11/T12/T12b/T13/T14 MITIGATED · T3 MITIGATED (F2 X3DH + Double Ratchet, tests green) · T12 = بيانات وصفية للتوقيت/الحجم (F4)

## Scope
1:1 messaging over Web Crypto (ECDH P-256 + AES-GCM), PWA, 12 languages,
zero runtime dependencies except vendored qrcode-generator (MIT, ~20KB).

## Findings

| ID | Severity | Finding | Status | Evidence |
|---|---|---|---|---|
| T1 | HIGH | MITM on key exchange — no TOFU/safety numbers/QR | **MITIGATED** | commit 0365ed3; 15 tests |
| T2 | MED | No AAD → replay/reordering possible | **MITIGATED** | `web/crypto.js::messageAad` + `web/app.js::sealMessage` (nonce لكل رسالة) + قيد UNIQUE في `server/db.js`؛ `tests/message-aad.test.js` (13) |
| T3 | MED | No forward secrecy (long-term keys) | **MITIGATED (F2)** | X3DH + Double Ratchet (`web/crypto.js`, `web/ratchet.js`, `web/prekeys.js`)؛ أدلة FS/post-compromise في `tests/ratchet-x3dh.test.js`, `tests/x3dh.test.js`, `tests/message-aad-v3.test.js` |
| T4 | LOW | HKDF empty salt | OPEN (low risk) | — |
| T5 | OK | IV birthday bound | SAFE | analysis |
| T6 | OK | Recovery code 192-bit + 600k PBKDF2 | SAFE | — |
| T7 | LOW | Group key extractable (at-rest localStorage) | **MITIGATED (F8, local at-rest)** — أسرار إبوك المجموعة `rasan_mls_*` (الحالي + `history` حتى 32) تُشفَّر عبر RasanAtRest (PBKDF2-SHA256 600k + AES-GCM-256) بدل plaintext؛ migration تلقائية عند أول قراءة (idempotent)؛ فشل الفك fail-closed (throw، بلا fallback). **حدود:** يحمي تفريغ/نسخ localStorage فقط؛ لا يحمي من XSS داخل الأصل ولا جهاز مخترق بالكامل (سر الجهاز في localStorage). لا يعالج سرقة مفتاح هوية بعيداً ولا KCI؛ T10 (rotation/UI إبطال) يبقى PARTIAL. |
| T8 | MED | No sender identity binding | **MITIGATED** | `senderId` داخل AAD لكل رسالة مرسلة في `web/app.js` — انتحال مرسل = فشل فك |
| T9 | INFO | state.myKeys verify | ADDRESSED | — |
| T10 | MED | No key pinning/rotation | **PARTIAL** | TOFU pins; no rotation UI |
| T11 | MED | No per-conversation sequence → reorder / hidden deletion undetected | **MITIGATED (F1)** | عدّاد لكل (محادثة، مرسل، جهاز) في AAD v2 + `idx_msg_seq` + كاشف فجوات في `web/seq.js`؛ `tests/message-seq.test.js` (37) |
| T12 | MED | Lease of message timestamps & ciphertext sizes to the server (ordering, "who messaged when", short-message guessing) | **MITIGATED (F4)** | `time` العمود العام مُزاح عشوائياً ±5 أيام، الوقت الحقيقي والنوع الحقيقي داخل المظروف المشفّر `r4:` + حشو دلو (512/1024/4096/16384)، ترتيب العرض بالوقت الحقيقي، ومسح المتلاشية بـ`real_time`؛ `tests/zero-metadata.test.js` (21) |
| T12b | MED | Message type leak (poll/location/file visible to server) | **MITIGATED (F4)** | الخادم يخزّن/يبثّ `type:"text"` دائماً؛ النوع الحقيقي في `r4:` حقل `ty`؛ AAD v4 يربط الوسم الثابت `type:sealed`؛ `tests/type-hiding.test.js` (9) |
| T13 | MED | Private identity/story keys stored plaintext in IndexedDB (backup, forensic dump, or copied profile exposes them) | **MITIGATED (F4, field-level)** | `web/atrest.js` يشفّر `myKeypair`/`myKeypair_prev`/`selfStoryKey` بـPBKDF2-SHA256 600k → AES-GCM-256 قبل الكتابة ويفكّها بعد القراءة (`web/app.js::idbPut/idbGet`)؛ `tests/db-encryption.test.js` (5). **حدود:** سر الجهاز في `localStorage`، فسكربت داخل النطاق أو نسخ كامل للجهاز يمكنه الاشتقاق؛ غير المشفّر: `deviceId` ومعرّفات المحادثات/الرسائل في الذاكرة أثناء التشغيل |
| T14 | HIGH | Call signaling (SDP + ICE candidates) relayed in plaintext — server learns both peer IPs from ICE, and a malicious server can swap the DTLS fingerprint to MITM audio/video | **MITIGATED (F6)** | مظروف `c1:iv.ct` لكل إشارة (offer/answer/ice): مفتاح AES-GCM-256 مشتق من ECDH هويتي الطرفين + salt عشوائي للمكالمة (HKDF info `rasan-call-v1|conv:<id>`)، AAD يربط المحادثة/المرسل/المستقبل/نوع الإشارة، وبصمة DTLS تسافر داخل المظروف فلا يستبدلها الخادم. الخادم يمرّر `sealed`/`salt`/`fromPub` فقط ويحتسب السقوف على المظروف. TOFU على `fromPub` يرفض تغيّر مفتاح الهوية، والمكالمات ممنوعة على `.onion`. البث المباشر يبقى DTLS-SRTP بلا تخزين. `tests/calls-e2ee.test.js` (9) + `tests/calls.test.js` (10) |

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

## T3 — Forward Secrecy (MITIGATED — F2 X3DH + Double Ratchet)

**الحالة:** CLOSED (F2). المسار الفعلي للرسائل الخاصة يستخدم X3DH + Double Ratchet
عند توفر جلسة ratchet (`web/ratchet.js`, `web/prekeys.js`, `web/crypto.js`, `web/app.js`).
الدليل: `tests/ratchet-x3dh.test.js` (24)، `tests/x3dh.test.js` (7)، `tests/prekeys.test.js` (6)،
`tests/message-aad-v3.test.js` (6) + العقود المحدثة في `tests/message-*.test.js`.

### Double Ratchet / X3DH (ما نُفّذ)
- **X3DH:** مفاتيح هوية IK (ECDH) + مفتاح توقيع (ECDSA P-256) + SPK موقّع + OPK أحادي الاستخدام.
  المبادر يبني SK من DH1..DH4 (مع OPK إن وجد)؛ المستجيب يعيد البناء بنفس المدخلات.
  توقيع SPK يُتحقق منه (`x3dh: spk signature invalid`) — رفض استبدال SPK (anti-MITM).
- **DH ratchet:** كل رد يولّد زوج DH جديد (`ratchetStep`) ويشتق root/chain جديدين.
- **Symmetric ratchet:** `kdfCk` يشتق `mk` لكل رسالة داخل السلسلة (`send`/`receive`).
- **Forward secrecy:** مفاتيح الرسائل القديمة تُحذف بعد الاستخدام (`mk` لا يُخزن بعد فك/تشفير ناجح)،
  فالتسريب لاحقاً لا يفتح الرسائل السابقة. (الدليل: اختبارات FS في `ratchet-x3dh.test.js`).
- **Post-compromise security:** خطوة DH جديدة بعد تسريب حالة تعيد سرية الرسائل الجديدة
  (الدليل: اختبار post-compromise في `ratchet-x3dh.test.js`).

### AAD v3 (ربط ratchet)
`rasan-v3|conv:<id>|from:<uid>|device:<dev>|type:<t>|nonce:<n>|counter:<c>|ratchet:<ratchetPub>|n:<msgNum>`
— نقل الرسالة لسلسلة/موضع آخر أو تغيير `ratchetPub/msgNum/counter` يفشل فك AES-GCM.

### حدود معلنة
- **MAX_SKIP=1000:** مفاتيح خارج الترتيب تُخزن مؤقتاً ضمن حد أقصى؛ تجاوزه يُرفض (`ratchet: too many skipped`).
- **OPK exhaustion:** إذا لم يتوفر OPK يُستخدم SPK فقط (`usedOpk=false`) — الاتصال لا ينكسر.
- **Multi-device:** حالة ratchet لكل (محادثة، جهاز) (`convRatchet:<conv>:<device>`)، والمفتاح الأساسي يُسجّل في meta.
- **TOFU IK mismatch:** رأس X3DH بهوية مختلفة عن الهوية المتوقعة يُرفض (`prekeys: identity mismatch`).
- **Offline fallback:** عند عدم توفر جلسة ratchet، يبقى مسار التشفير القديم متاحاً (لا كسر توافق).

### ملاحظة تشغيلية
الخادم يخزن/ينقل حقول ratchet/prekey العامة فقط؛ لا يرى مفاتيح ratchet الخاصة ولا النص.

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
- **`server/group_keys.js` بنية مفاتيح مجموعة مستوحاة من MLS (MLS-inspired)** (إبوكات + أغلفة لكل عضو + commitment) وليست
  تنفيذاً متوافقاً مع RFC 9420 — صيغة السلك الرسمية غير منفَّذة. **Not RFC 9420 wire-compatible. Not interoperable with Element/Matrix MLS.**
- **البيانات الوصفية مكشوفة جزئياً** للخادم: العضوية، الأنواع، التفاعلات، وتوقيت **مُزاح**. بعد F4 (T12): التوقيت المخزَّن/المبثوث ليس الحقيقي (±5 أيام عشوائية)، الوقت الحقيقي لا يخرج إلا داخل الحمولة المشفّرة، وحجم الحمولة يقع في أربعة دلاء ثابتة (512/1024/4096/16384) بدل الطول الفعلي. يبقى مكشوفاً: العضوية، نوع الرسالة (كما هو حتى يُنفَّذ إخفاء النوع)، التفاعلات، عدد الرسائل، وعدد البايتات الخشن عبر الدلو.
- **الترتيب/الحجب (T11):** MITIGATED على مستوى العميل — خادم خبيث يستطيع حجب رسالة (فتظهر فجوة) لكنه لا يستطيع تقديم ترتيب مزوّر بصمت. أول رسالة من جهاز جديد تُعد أساساً (محدود ومُعلن).
- **Forward secrecy (T3):** CLOSED لـF2 ratchet path (اختبارات FS/post-compromise)؛ الرسائل legacy (v1/v2 بدون ratchet) تبقى على الخصائص القديمة ولا تُعاد كتابتها تلقائياً.
  **EOL:** يمكن رفض v1/v2 عبر `MIN_AAD_VERSION=3` (راجع `docs/MIGRATION.md`). الافتراضي 1 (بلا تغيير).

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

## T14 — Call signaling metadata & DTLS MITM (MITIGATED — F6)

**Attack 1:** the server relays plaintext SDP/ICE; ICE candidates carry host
addresses → server (or a passive observer) learns both peers' IPs, and every
call becomes a metadata event with peer pairing.

**Attack 2:** a malicious/compromised server rewrites `a=fingerprint` inside the
SDP before relaying → it terminates DTLS on both sides and MITMs audio/video.

**Mitigation (what shipped):**
1. `web/calls.js` derives a per-call AES-GCM-256 key from
   `HKDF-SHA256(ECDH(myIdentityPriv, peerIdentityPub), salt, info
   "rasan-call-v1|conv:<id>")` — the identity keys that messages already use,
   so no new long-term secret is introduced.
2. Every signal (`offer` / `answer` / `ice`) is sealed into `c1:<iv>.<ct>` with
   AAD binding `conv|from|to|kind` — a replayed or re-routed envelope fails to
   open, and an `offer` cannot be re-labelled as an `answer`.
3. The DTLS fingerprint is extracted from the SDP and travels **inside** the
   sealed envelope; the server never sees `sdp`/`candidate` at all.
4. Server changes: `call:offer|answer|ice` accept only `sealed` (regex+size
   caps), `offer` additionally requires a `salt`; the relay adds `fromPub`
   (public identity key) so the callee can derive the key.
5. Client changes: callee runs `RasanIdentity.tofuCheck(from, fromPub)` and
   rejects on `changed` (MITM warning), plus `RasanCalls.callsAllowed`
   blocks calls on `.onion` (WebRTC leaks IP even with TURN).

**Tests:** `tests/calls-e2ee.test.js` — real WebCrypto round-trip, AAD matrix
(conv/from/kind), tamper + wrong-salt + malformed envelope rejections, bad-input
refusals, fingerprint extraction, onion block, and source contracts proving the
server relays no plaintext `sdp`/`candidate` and that `app.js` emits only
`sealed`. `tests/calls.test.js` updated to the sealed contract (busy/rate/
membership/disconnect guarantees unchanged).

**Declared limits:** media path unchanged (DTLS-SRTP, still leaks IPs to the
peer you call — inherent to WebRTC); signaling sizes capped, not padded, so the
server can still see roughly how large an SDP is; key derivation uses the long-
term identity keys (no per-call forward secrecy against a later identity-key
compromise); group calls (`gcall:*`) are out of F6 scope.

## T12 — Timestamp & size metadata (MITIGATED — F4)

**الخطر:** حتى مع تشفير المحتوى، خادم (أو من يراقب قاعدته) يرى `time` لكل رسالة وحجم
الحمولة — فيستنتج *متى* تحدث الناس، ويرتّبهم، ويخمّن «نعم/لا» من رسالة قصيرة.

**الآلية:**
1. **إزاحة الوقت الخارجي:** كل رسالة تُحفظ/تُبثّ بـ`time = realTime ± 5 أيام` عشوائياً
   (`server/server.js::shiftOuterTime`, `OUTER_JITTER_MS`). الترتيب بين الأجهزة لا يعتمد
   عليه: العميل يعيد الترتيب بالوقت الحقيقي (`web/seq.js::sortForDisplay`).
2. **الوقت الحقيقي داخل الحمولة:** `web/crypto.js::wrapEnvelope` يبني
   `r4:{"v":1,"t":<real ms>,"b":"<base64 UTF-8>","p":"<random padding>"}` قبل التشفير،
   و`unwrapEnvelope` يفتحه بعد الفك. الخادم لا يرى `t` أبداً (لا عمود، لا حدث سوكيت).
   أي نص لا يطابق المظروف يُعاد كما هو — توافق كامل مع الرسائل القديمة.
3. **حشو الدلو:** المظروف يُملأ عشوائياً إلى 512/1024/4096/16384 بايت (ثم مضاعفات
   16K) قبل التشفير، فلا يكشف الطول الفعلي إلا فئة خشنة.
4. **`real_time` على الخادم:** عمود منفصل يُكتب عند الإرسال ويُستخدم **فقط** لمسح
   الرسائل المتلاشية (`server/ephemeral.js` → `COALESCE(real_time, time)`)، لأنه لو
   استُخدم `time` المُزاح لماتت الرسائل مبكراً أو متأخراً حتى 5 أيام. الصفوف القديمة
   تُعبَّأ بمرة واحدة (`real_time = time`) عند الترقية.
5. **ترقيم الصفحات:** keyset مركّب `(time DESC, COALESCE(msg_num,-1) DESC, id DESC)`
   ومؤشر `?before_ts=&before_num=&before_id=` (`idx_msg_conv_page`)، فالإزاحة لا
   تُسقط صفوفاً ولا تكرّرها؛ `?before=<id>` القديم يبقى مدعوماً. العميل يرتّب المعروض
   بالوقت الحقيقي.

**حدود معلنة (مقصودة):**
- **Izاحة عشوائية لكل رسالة** (لا إزاحة ثابتة لكل محادثة): الإزاحة الثابتة كانت
  ستُبقي ترتيب الخادم دقيقاً، لكنها تنكشف بإحصاء فروق التوقيت بين جهازين؛ العشوائية
  تُفقد الترتيب الخارجي وتُرجع القدرة على الترتيب للعميل فقط.
- **الترتيب عبر الصفحات:** بما أن الخادم يرتّب بالإزاحة، ترتيب صفحة واحدة مضمون
  بالوقت الحقيقي، لكن حدود الصفحات قد لا تطابق الترتيب الحقيقي تماماً — يُعاد الترتيب
  محلياً بعد كل تحميل، والحدود تُصحَّح بالـcursor المركّب.
- **النوع ما زال مكشوفاً** (text/file/poll/location): أي خادم يعرف نوع الرسالة ونصّها
  المشفّر. إخفاء النوع + AAD v4 طبقة تالية غير منفَّذة في هذه الشريحة.
- **تشفير قاعدة البيانات على الجهاز** غير منفَّذ بعد (اختيار WebCrypto field-level
  مقابل SQLCipher ما زال مفتوحاً) — البيانات المفكوكة في IndexedDB تبقى نصاً واضحاً
  على الجهاز نفسه.

**الدليل:** `tests/zero-metadata.test.js` — 21 اختباراً: المظروف (ذهاب/عودة عربي
وإيموجي، دلو ثابت لكل حجم، حشو عشوائي فعلي، توافق خلفي مع نص قديم/تالف، وقت غير
صالح)، ترتيب العرض بالوقت الحقيقي رغم إزاحة ±5 أيام، فصل التعادل بالعدّاد، إزاحة
الخادم داخل المدى، keyset مركّب لا يفقد صفوفاً، وعقد مصدري على `server/*` + `web/*`.

## T8 — Sender binding (MITIGATED)
Sender fingerprint (SHA-256 of identity pubkey, first 8 bytes) is included in AAD.
Any spoofing attempt -> AAD mismatch -> decrypt fails.
Tests: session.test.js (2 T8 cases: auto-bind + tamper detection).
