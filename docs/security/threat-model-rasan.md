# Threat Model — Rasan

**Version:** 2.0
**Date:** 2026-10-27
**Status:** T1 MITIGATED (crypto + UI layers proven by 15 tests)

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
- **AAD لا يعالج إعادة الترتيب في العرض:** الرسالة القديمة المعاد إرسالها بعد حذفها من
  كاشف العميل (سقف 5000) تسقط عند كاشف التخزين إن أعيد بثها بنفس nonce، لكن لا يوجد
  رقم تسلسل لكل محادثة يمنع عرضها بترتيب مختلف.

## T8 — Sender binding (MITIGATED)
Sender fingerprint (SHA-256 of identity pubkey, first 8 bytes) is included in AAD.
Any spoofing attempt -> AAD mismatch -> decrypt fails.
Tests: session.test.js (2 T8 cases: auto-bind + tamper detection).
