// Rasan E2EE — ECDH P-256 + HKDF + AES-GCM (Web Crypto only)
window.RasanCrypto = (() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  // === Identity keypair (long-term) ===
  async function genKeypair() {
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey", "deriveBits"]);
    const pub = await crypto.subtle.exportKey("raw", kp.publicKey);
    const priv = await crypto.subtle.exportKey("pkcs8", kp.privateKey);
    return { publicKey: b64(pub), privateKey: b64(priv) };
  }

  const importPriv = (k) => crypto.subtle.importKey("pkcs8", unb64(k), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveKey", "deriveBits"]);
  const importPub = (k) => crypto.subtle.importKey("raw", unb64(k), { name: "ECDH", namedCurve: "P-256" }, false, []);

  // ECDH -> HKDF -> AES-GCM key (symmetric: A.derive(B) === B.derive(A))
  async function deriveShared(myPrivB64, theirPubB64) {
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: await importPub(theirPubB64) }, await importPriv(myPrivB64), 256);
    const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode("rasan-v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }

  // Text encrypt/decrypt
  async function encrypt(key, plaintext, aad) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const params = { name: "AES-GCM", iv };
    if (aad) params.additionalData = (typeof aad === "string") ? enc.encode(aad) : aad;
    const ct = await crypto.subtle.encrypt(params, key, enc.encode(plaintext));
    return { ciphertext: b64(ct), iv: b64(iv) };
  }
  async function decrypt(key, ctB64, ivB64, aad) {
    const params = { name: "AES-GCM", iv: unb64(ivB64) };
    if (aad) params.additionalData = (typeof aad === "string") ? enc.encode(aad) : aad;
    const pt = await crypto.subtle.decrypt(params, key, unb64(ctB64));
    return dec.decode(pt);
  }

  // === ربط الشيفرة بهوية الرسالة (AAD فعلي — إصلاح مراجعة E2EE) ===
  // nonce عشوائي 16 بايت (hex) يضعه المرسل مرة واحدة لكل رسالة، يخزّنه الخادم
  // ويعيده للمستقبلين. ليس سراً — وظيفته جعل كل شيفرة فريدة الحدود.
  function newNonce() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  // AAD = بيانات التعريف الثابتة التي يعرفها الطرفان: المحادثة + المرسل + النوع
  // + nonce. إعادة استخدام نفس الشيفرة في محادثة/مرسل/رسالة أخرى تفشل في
  // AES-GCM رياضياً، لأن الوسم يُحسب على AAD ولا يمكن إعادة إنتاجه.
  function messageAad({ conversationId, senderId, type, nonce }) {
    return `rasan-v1|conv:${conversationId}|from:${senderId}|type:${type || "text"}|nonce:${nonce}`;
  }
  // AAD v2 (F1 — T11): يضيف الجهاز + العدّاد إلى الربط. مقارنة بـv1، أي محاولة
  // لنقل الرسالة إلى موضع آخر (عدّاد مختلف) أو انتحال جهاز آخر تُفشل وسم
  // AES-GCM — أي أن إعادة الترتيب/الحذف الخفي تصبح خطأً تشفيرياً لا مجرد شك.
  // v1 يبقى مدعوماً للصفوف القديمة (aad_version = 1) بلا أي تغيير.
  function messageAadV2({ conversationId, senderId, senderDevice, type, nonce, counter }) {
    return `rasan-v2|conv:${conversationId}|from:${senderId}|device:${senderDevice}|type:${type || "text"}|nonce:${nonce}|counter:${counter}`;
  }

  // AAD v3 (F2 — T3): يربط الرسالة بسلسلة الـratchet نفسها: مفتاح الـratchet
  // العلني للمرسل + رقم الرسالة داخل السلسلة. نقل الرسالة إلى سلسلة/موضع آخر
  // أو إعادة تشغيلها بعد تقدّم السلسلة يُفشل الوسم التشفيري.
  function messageAadV3({ conversationId, senderId, senderDevice, type, nonce, counter, ratchetPub, msgNum }) {
    return `rasan-v3|conv:${conversationId}|from:${senderId}|device:${senderDevice}|type:${type || "text"}|nonce:${nonce}|counter:${counter}|ratchet:${ratchetPub}|n:${msgNum}`;
  }

  // AAD v4 (F4 — إخفاء النوع): الخادم يرى "text" دائماً، والنوع الحقيقي لا يظهر
  // في أي وسم يقرأه الخادم. لذلك نستخدم ثابتاً محايداً (`type:sealed`) في AAD،
  // والنوع الحقيقي يُنقل داخل المظروف المشفّر (wrapEnvelope/unwrapEnvelope).
  // مع الجلسة ratchet نربط الرأس أيضاً (pn = عدد رسائل السلسلة السابقة).
  // AAD v4 (F4 — إخفاء النوع): النوع الحقيقي لا يدخل الوسم إطلاقاً؛ يُستبدل
  // بوسم ثابت "sealed" فيبقى الوسم محايداً. المعرّفات (محادثة/مرسل/جهاز) +
  // nonce + counter + رأس الـratchet (مفتاح/رقم الرسالة) = كل ما يربط الرسالة
  // بهويتها. pn لا يُربط (يُرسَل مع الرأس ولا يضيف مقاومة تزوير هنا).
  function messageAadV4({ conversationId, senderId, senderDevice, nonce, counter, ratchetPub, msgNum }) {
    const base = `rasan-v4|conv:${conversationId}|from:${senderId}|device:${senderDevice}|type:sealed|nonce:${nonce}|counter:${counter}`;
    if (!ratchetPub) return base;
    return `${base}|ratchet:${ratchetPub}|n:${msgNum}`;
  }

  // === F2 primitives: raw DH bytes + HKDF parts (Double Ratchet / X3DH) ===
  function concatBytes(parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }
  // DH خام (32 بايت base64) — بلا تحويل إلى مفتاح AES: سلسلة الـratchet تحتاج
  // الأسرار نفسها كمدخل KDF لا مفتاح تشفير جاهز.
  async function deriveBits(myPrivB64, theirPubB64) {
    const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: await importPub(theirPubB64) }, await importPriv(myPrivB64), 256);
    return b64(bits);
  }
  const zero32 = () => b64(new Uint8Array(32));
  function randomBytes(n) { return b64(crypto.getRandomValues(new Uint8Array(n))); }
  // HKDF مُقسَّم إلى أجزاء بالبايت — لا تقطيع نصوص base64 (خطأ شائع).
  async function hkdfParts(ikmB64, saltB64, info, lengths) {
    const total = lengths.reduce((a, b) => a + b, 0);
    const key = await crypto.subtle.importKey("raw", unb64(ikmB64), "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: saltB64 ? unb64(saltB64) : new Uint8Array(32), info: enc.encode(info) },
      key, total * 8);
    const bytes = new Uint8Array(bits);
    const out = [];
    let off = 0;
    for (const len of lengths) { out.push(b64(bytes.slice(off, off + len))); off += len; }
    return out;
  }
  async function aesFromBytes(bytesB64) {
    return crypto.subtle.importKey("raw", unb64(bytesB64), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }

  // === F2 identity signing key (ECDSA P-256) ===
  // مفتاح الهوية الحالي ECDH (للتشفير) لا يستطيع التوقيع — لذلك مفتاح توقيع
  // منفصل يوقّع المفتاح المُوقَّت مسبقاً (SPK)، فيمنع الخادم من استبداله.
  async function genSigningKeypair() {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    return { publicKey: b64(await crypto.subtle.exportKey("raw", kp.publicKey)), privateKey: b64(await crypto.subtle.exportKey("pkcs8", kp.privateKey)) };
  }
  async function signBytes(privB64, text) {
    const key = await crypto.subtle.importKey("pkcs8", unb64(privB64), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(text)));
  }
  async function verifyBytes(pubB64, text, sigB64) {
    try {
      const key = await crypto.subtle.importKey("raw", unb64(pubB64), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, unb64(sigB64), enc.encode(text));
    } catch { return false; }
  }
  // ما يوقّعه صاحب البندل: SPK مربوط بالجهاز (منع إعادة استخدامه في جهاز آخر)
  function spkSigInput(deviceId, spkId, spkPub) { return `rasan-spk-v1|device:${deviceId}|id:${spkId}|pub:${spkPub}`; }

  // === X3DH (F2): اتفاق مفتاح أولي بمصادقة هوية، يعطي بذرة الـratchet ===
  // KDF = HKDF-SHA256(ikm = F || DH1 || DH2 || DH3 || DH4, salt = 32×0, info)
  // F = 32 بايت 0xFF (حشو فصل المجال كما في Signal).
  const X3DH_F = () => new Uint8Array(32).fill(0xff);
  async function x3dhKey(parts) {
    const ikm = b64(concatBytes([X3DH_F(), ...parts.map((p) => unb64(p))]));
    const [sk] = await hkdfParts(ikm, null, "rasan-x3dh-v1", [32]);
    return sk;
  }
  // المبادر: DH1=IK_A×SPK_B، DH2=EK_A×IK_B، DH3=EK_A×SPK_B، DH4=EK_A×OPK_B
  // إن كان البندل موقّعاً (ikSign + spkSig) فالتوقيع شرط إلزامي: بدونه يستطيع
  // الخادم استبدال SPK بمفتاحه وقراءة كل المحادثة (MITM). فشل التحقق = رفض.
  async function x3dhInitiator({ myIdentityPriv, peer }) {
    if (!peer?.ikDh || !peer?.spkPub) throw new Error("x3dh: bundle incomplete");
    if (peer.spkSig) {
      if (!peer.ikSign) throw new Error("x3dh: signed spk without ikSign");
      const ok = await verifyBytes(peer.ikSign, spkSigInput(peer.device, peer.spkId, peer.spkPub), peer.spkSig);
      if (!ok) throw new Error("x3dh: spk signature invalid");
    }
    const ek = await genKeypair();
    const parts = [
      await deriveBits(myIdentityPriv, peer.spkPub),
      await deriveBits(ek.privateKey, peer.ikDh),
      await deriveBits(ek.privateKey, peer.spkPub),
    ];
    if (peer.opkPub) parts.push(await deriveBits(ek.privateKey, peer.opkPub));
    return { sk: await x3dhKey(parts), ephemeralPub: ek.publicKey, ephemeralPriv: ek.privateKey, usedOpk: !!peer.opkPub };
  }
  // المستجيب: يعكس الأطراف بمفاتيحه الخاصة (SPK/OPK الخاصة بالمعرّفات الواردة)
  async function x3dhResponder({ myIdentityPriv, mySpkPriv, myOpkPriv, header }) {
    if (!header?.ik || !header?.ek) throw new Error("x3dh: header incomplete");
    const parts = [
      await deriveBits(mySpkPriv, header.ik),
      await deriveBits(myIdentityPriv, header.ek),
      await deriveBits(mySpkPriv, header.ek),
    ];
    if (myOpkPriv) parts.push(await deriveBits(myOpkPriv, header.ek));
    else if (header.opk) throw new Error("x3dh: opk referenced but missing locally");
    return { sk: await x3dhKey(parts) };
  }

  // Random AES-256 key for groups
  async function generateGroupKey() {
    return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  }
  async function exportAesKey(key) { return b64(await crypto.subtle.exportKey("raw", key)); }
  async function importAesKey(rawB64) {
    return crypto.subtle.importKey("raw", unb64(rawB64), { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
  }

  // Wrap group key for a member (owner's priv + member's pub)
  async function wrapGroupKeyForMember(groupAesKey, ownerPrivB64, memberPubB64) {
    const shared = await deriveShared(ownerPrivB64, memberPubB64);
    const raw = await crypto.subtle.exportKey("raw", groupAesKey);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, shared, raw);
    return { wrapped_key: b64(ct), iv: b64(iv) };
  }

  async function unwrapGroupKey(payload, memberPrivB64, ownerPubB64) {
    const shared = await deriveShared(memberPrivB64, ownerPubB64);
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(payload.iv) }, shared, unb64(payload.wrapped_key));
    return importAesKey(b64(raw));
  }

  // File encrypt/decrypt
  async function encryptFile(key, arrayBuffer) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, arrayBuffer);
    return { ciphertext: ct, iv: b64(iv) };
  }
  async function decryptFile(key, ciphertextBuffer, ivB64) {
    return crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(ivB64) }, key, ciphertextBuffer);
  }

  // Key backup (PBKDF2 + AES-GCM)
  async function deriveBackupKey(recoveryCode, saltB64, iterations) {
    const base = await crypto.subtle.importKey("raw", enc.encode(recoveryCode), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", salt: unb64(saltB64), iterations, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  function generateRecoveryCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
    return hex.match(/.{8}/g).join("-");
  }
  async function createKeyBackup(recoveryCode) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const saltB64 = b64(salt);
    const iterations = 600000;
    const backupKey = await deriveBackupKey(recoveryCode, saltB64, iterations);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = JSON.stringify(state.myKeys);
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, backupKey, enc.encode(payload));
    return { ciphertext: b64(ct), iv: b64(iv), salt: saltB64, iterations };
  }
  async function restoreFromBackup(recoveryCode, payload) {
    const backupKey = await deriveBackupKey(recoveryCode, payload.salt, payload.iterations);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(payload.iv) }, backupKey, unb64(payload.ciphertext));
    return dec.decode(pt);
  }

  // F4 (zero-metadata envelope): كل نص يُشفَّر داخل مظروف JSON صغير
  // `r4:{"v":1,"t":<real ms>,"b":"<base64 UTF-8 text>"}` BEFORE encryption.
  // السبب: عمود time على الخادم صار مُزاحاً ±5 أيام، فالتوقيت الحقيقي يجب أن
  // يعيش داخل الحمولة المشفّرة كي يستعيده المستقبل ويعرضه ويرتّب به — بلا أن
  // يراه الخادم. البادئة الصريحة `r4:` ضرورية: النصوص القديمة قد تكون نصاً حراً
  // يشبه JSON، وأي شيء لا يطابق المظروف يُعاد كما هو (توافق خلفي كامل مع
  // الرسائل المسجّلة قبل F4 — لا فك يفشل ولا رسالة تختفي).
  const ENVELOPE_PREFIX = "r4:";
  // F4: حجم الحمولة نفسها يسرّب معلومات (رسالة قصيرة = "نعم"، رسالة طويلة =
  // رابط/ملف). لذلك نملأ المظروف إلى أقرب دلو ثابت (512/1K/4K/16K بايت) بحشو
  // عشوائي يُهمَل عند الفك. الدلو يحوّل الطول إلى فئة خشنة فقط، بلا حشو ثابت
  // قابل للتمييز (كل بايت حشو عشوائي فعلياً).
  const ENVELOPE_BUCKETS = [512, 1024, 4096, 16384];
  function randomPadChars(n) {
    if (n <= 0) return "";
    const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil((n * 3) / 4)));
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).slice(0, n);
  }
  function envelopeTarget(size) {
    for (const b of ENVELOPE_BUCKETS) if (size <= b) return b;
    return Math.ceil(size / ENVELOPE_BUCKETS[ENVELOPE_BUCKETS.length - 1]) * ENVELOPE_BUCKETS[ENVELOPE_BUCKETS.length - 1];
  }
  // TYPES المسموحة داخل المظروف — أي قيمة خارجها تُقصّ إلى "text" (يمنع
  // تهريب سلسلة عشوائية إلى العرض أو إلى منطق الواجهة).
  const SEALED_TYPES = ["text", "file", "poll", "location"];
  const sealedType = (t) => (SEALED_TYPES.includes(t) ? t : "text");
  function wrapEnvelope(text, realTime, type) {
    const t = Number(realTime);
    const ty = sealedType(type);
    if (!Number.isFinite(t)) return text;
    try {
      const bytes = new TextEncoder().encode(String(text));
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      // btoa على latin1 آمن لأن كل بايت أُخذ كوحدة مستقلة.
      const base = JSON.stringify({ v: 1, t: Math.round(t), b: btoa(bin), ty });
      // طول المظروف النهائي = البادئة + base + `,"p":"…"` (+7 للإطار).
      const target = envelopeTarget(ENVELOPE_PREFIX.length + base.length + 7);
      const padLen = Math.max(0, target - ENVELOPE_PREFIX.length - base.length - 7);
      const pad = randomPadChars(padLen);
      return ENVELOPE_PREFIX + JSON.stringify({ v: 1, t: Math.round(t), b: btoa(bin), ty, p: pad });
    } catch {
      return text;
    }
  }
  function unwrapEnvelope(raw) {
    if (typeof raw !== "string" || !raw.startsWith(ENVELOPE_PREFIX)) return { text: raw, realTime: null, type: null };
    try {
      const o = JSON.parse(raw.slice(ENVELOPE_PREFIX.length));
      if (!o || o.v !== 1 || typeof o.b !== "string") return { text: raw, realTime: null, type: null };
      const bin = atob(o.b);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { text: new TextDecoder().decode(bytes), realTime: Number.isFinite(o.t) ? o.t : null, type: sealedType(o.ty) };
    } catch {
      return { text: raw, realTime: null, type: null };
    }
  }

  return {
    genKeypair, deriveShared, encrypt, decrypt, newNonce, messageAad, messageAadV2, messageAadV3, messageAadV4,
    wrapEnvelope, unwrapEnvelope,
    generateGroupKey, exportAesKey, importAesKey,
    wrapGroupKeyForMember, unwrapGroupKey,
    encryptFile, decryptFile,
    deriveBackupKey, generateRecoveryCode, createKeyBackup, restoreFromBackup,
    // F2: X3DH + primitives for the Double Ratchet
    deriveBits, hkdfParts, aesFromBytes, zero32, randomBytes, concatBytes,
    genSigningKeypair, signBytes, verifyBytes, spkSigInput,
    x3dhInitiator, x3dhResponder,
    b64, unb64,
  };
})();
