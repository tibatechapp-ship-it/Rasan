// Rasan F2 — Double Ratchet (T3: forward secrecy) فوق P-256 + HKDF + AES-GCM.
//
// الفكرة باختصار: بعد اتفاق X3DH الأولي (web/crypto.js) يبدأ الطرفان سلسلة
// مفاتيح متبدّلة: كل رسالة تستهلك مفتاحاً وتتلفه (forward secrecy)، وكل جولة
// ذهاب/إياب تدوّر زوج DH جديداً (post-compromise recovery). مفتاح الرسالة لا
// يُشتق من مفتاح الهوية الثابت، بل من السلسلة الحالية فقط.
//
// الوحدة نقية قدر الإمكان: لا تعرف IndexedDB ولا الشاشة. التخزين يُحقن عبر
// RasanRatchet.attach({ get, put, del }) — في التطبيق IndexedDB، وفي الاختبارات
// خريطة في الذاكرة.
window.RasanRatchet = (() => {
  // السقف المعلن في المواصفة: لا نخزّن أكثر من 1000 مفتاح رسالة مؤجل
  // (رسائل خارج الترتيب) — تجاوزه يعني هجوماً أو اضطراباً شديداً فنتوقف.
  const MAX_SKIP = 1000;

  const b64 = (s) => s;
  const nowMs = () => Date.now();

  // ===== KDFs =====
  // KDF_RK(rk, dh) → (rk', ck): تدوير جذر مع كل خطوة DH.
  async function kdfRoot(rk, dhOut) {
    const [nrk, ck] = await RasanCrypto.hkdfParts(dhOut, rk, "rasan-ratchet-rk-v1", [32, 32]);
    return { rk: nrk, ck };
  }
  // KDF_CK(ck) → (mk, ck'): تقدّم سلسلة التماثل خطوة.
  async function kdfChain(ck) {
    const [mk, nck] = await RasanCrypto.hkdfParts(ck, RasanCrypto.zero32(), "rasan-ratchet-msg-v1", [32, 32]);
    return { mk, ck: nck };
  }

  // ===== الإنشاء =====
  // المبادر (من يملك بندل الطرف الآخر): بعد X3DH نضبط جذراً ونستنتج سلسلة
  // إرسال فورية عبر DH مع SPK الطرف الآخر (أول خطوة ratchet).
  async function initInitiator({ sk, peerSpkPub, convId, peerDevice }) {
    const dhs = await RasanCrypto.genKeypair();
    const dh = await RasanCrypto.deriveBits(dhs.privateKey, peerSpkPub);
    const { rk, ck } = await kdfRoot(sk, dh);
    return {
      v: 1, convId: String(convId), peerDevice: peerDevice || null, role: "initiator",
      rk, dhsPub: dhs.publicKey, dhsPriv: dhs.privateKey, dhr: peerSpkPub,
      cks: ck, ckr: null, ns: 0, nr: 0, pn: 0, skipped: {}, createdAt: nowMs(),
    };
  }
  // المستجيب: مفتاح الـratchet الأولي = SPK الخاص به (يبقى حياً للخطوة الأولى).
  function initResponder({ sk, spk, convId, peerDevice }) {
    return {
      v: 1, convId: String(convId), peerDevice: peerDevice || null, role: "responder",
      rk: sk, dhsPub: spk.publicKey, dhsPriv: spk.privateKey, dhr: null,
      cks: null, ckr: null, ns: 0, nr: 0, pn: 0, skipped: {}, createdAt: nowMs(),
    };
  }

  // ===== التشفير =====
  async function encrypt(state, plaintext, meta) {
    if (!state) throw new Error("ratchet: no session");
    if (!state.cks) {
      // المستجيب يرسل لأول مرة: يبتكر زوج DH جديداً ويدوّر الجذر مقابل مفتاح
      // الطرف الآخر الأخير — هذه هي «الخطوة» التي تمنح ما بعد الاختراق أملاً.
      if (!state.dhr) throw new Error("ratchet: cannot send before first receive");
      const dhs = await RasanCrypto.genKeypair();
      const dh = await RasanCrypto.deriveBits(dhs.privateKey, state.dhr);
      const { rk, ck } = await kdfRoot(state.rk, dh);
      state.rk = rk; state.cks = ck;
      state.dhsPub = dhs.publicKey; state.dhsPriv = dhs.privateKey;
      state.pn = state.ns; state.ns = 0;
    }
    const { mk, ck } = await kdfChain(state.cks);
    state.cks = ck;
    const n = state.ns;
    state.ns += 1;
    // F4: الرسائل الجديدة تستخدم AAD v4 (نوع محايد مُخفى + pn). رسالة v3 قديمة
    // تُعاد تشفيرها بأمر صريح فقط (meta.aadVersion === 3).
    const aad = meta.aadVersion === 3
      ? RasanCrypto.messageAadV3({
        conversationId: meta.conversationId, senderId: meta.senderId, senderDevice: meta.senderDevice,
        type: meta.type, nonce: meta.nonce, counter: meta.counter,
        ratchetPub: state.dhsPub, msgNum: n,
      })
      : RasanCrypto.messageAadV4({
        conversationId: meta.conversationId, senderId: meta.senderId, senderDevice: meta.senderDevice,
        nonce: meta.nonce, counter: meta.counter,
        ratchetPub: state.dhsPub, msgNum: n,
      });
    const sealed = await RasanCrypto.encrypt(await RasanCrypto.aesFromBytes(mk), plaintext, aad);
    // المفتاح لا يُعاد: mk دخل التشفير ثم يُنسى (forward secrecy على الجهاز).
    return { ciphertext: sealed.ciphertext, iv: sealed.iv, ratchetPub: state.dhsPub, msgNum: n, pn: state.pn };
  }

  // مفاتيح مؤجلة للرسائل التي تصل خارج الترتيب (سقف صارم + حذف الأقدم).
  async function skipMessageKeys(state, until) {
    if (state.nr + MAX_SKIP < until) throw new Error("ratchet: too many skipped messages");
    if (!state.ckr) return;
    while (state.nr < until) {
      const { mk, ck } = await kdfChain(state.ckr);
      state.ckr = ck;
      state.skipped[`${state.dhr}|${state.nr}`] = { mk, at: nowMs() };
      state.nr += 1;
      trimSkipped(state);
    }
  }
  function trimSkipped(state) {
    const keys = Object.keys(state.skipped);
    if (keys.length <= MAX_SKIP) return;
    keys.sort((a, b) => state.skipped[a].at - state.skipped[b].at);
    for (const k of keys.slice(0, keys.length - MAX_SKIP)) delete state.skipped[k];
  }

  async function decrypt(state, msg, meta) {
    if (!state) throw new Error("ratchet: no session");
    const pub = msg.ratchetPub;
    const n = Number(msg.msgNum);
    if (!pub || !Number.isInteger(n) || n < 0) throw new Error("ratchet: bad header");

    // خطوة DH كاملة (DHRatchet): التأجيل حتى pn، ثم سلسلة استقبال، ثم زوج
    // إرسال جديد وسلسلة إرسال. بلا النصف الثاني يعيد المرسل استعمال سلسلته
    // القديمة — فيفشل كل رد لاحق بـ«المفتاح مستهلك».
    if (pub !== state.dhr) {
      if (state.dhr) await skipMessageKeys(state, Number(msg.pn) || 0);
      state.pn = state.ns; state.ns = 0; state.nr = 0;
      const dhRecv = await RasanCrypto.deriveBits(state.dhsPriv, pub);
      const recv = await kdfRoot(state.rk, dhRecv);
      state.rk = recv.rk; state.ckr = recv.ck;
      const dhs = await RasanCrypto.genKeypair();
      const dhSend = await RasanCrypto.deriveBits(dhs.privateKey, pub);
      const send = await kdfRoot(state.rk, dhSend);
      state.rk = send.rk; state.cks = send.ck;
      state.dhsPub = dhs.publicKey; state.dhsPriv = dhs.privateKey;
      state.dhr = pub;
    }
    // replay: رقم استُهلك ولا مفتاح مؤجل له ⇒ مرفوض (لا نعيد فك رسالة قديمة).
    let mk;
    const skipKey = `${pub}|${n}`;
    if (n < state.nr) {
      const saved = state.skipped[skipKey];
      if (!saved) throw new Error("ratchet: message key already used");
      mk = saved.mk;
      delete state.skipped[skipKey];
    } else {
      await skipMessageKeys(state, n);
      const r = await kdfChain(state.ckr);
      mk = r.mk; state.ckr = r.ck; state.nr = n + 1;
    }
    const aad = Number(meta.aadVersion) === 3
      ? RasanCrypto.messageAadV3({
        conversationId: meta.conversationId, senderId: meta.senderId, senderDevice: meta.senderDevice,
        type: meta.type, nonce: meta.nonce, counter: meta.counter, ratchetPub: pub, msgNum: n,
      })
      : RasanCrypto.messageAadV4({
        conversationId: meta.conversationId, senderId: meta.senderId, senderDevice: meta.senderDevice,
        nonce: meta.nonce, counter: meta.counter, ratchetPub: pub, msgNum: n,
      });
    return RasanCrypto.decrypt(await RasanCrypto.aesFromBytes(mk), msg.ciphertext, msg.iv, aad);
  }

  // ===== التخزين (محقون) =====
  let store = null;
  const mem = new Map();
  const memoryStore = {
    get: async (k) => (mem.has(k) ? mem.get(k) : null),
    put: async (k, v) => { mem.set(k, v); },
    del: async (k) => { mem.delete(k); },
  };
  function attach(s) { store = s; }
  const storeRef = () => store || memoryStore;

  const sessionKey = (convId, device) => `ratchet:s:${convId}:${device}`;
  const metaKey = (convId) => `ratchet:meta:${convId}`;

  async function load(convId, peerDevice) {
    if (!peerDevice) return null;
    const raw = await storeRef().get(sessionKey(convId, peerDevice));
    if (!raw) return null;
    try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  }
  async function save(state) {
    if (!state?.peerDevice) throw new Error("ratchet: session has no peerDevice");
    await storeRef().put(sessionKey(state.convId, state.peerDevice), JSON.stringify(state));
    return state;
  }
  async function loadMeta(convId) {
    const raw = await storeRef().get(metaKey(convId));
    if (!raw) return { devices: [], primary: null };
    try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return { devices: [], primary: null }; }
  }
  async function saveMeta(convId, meta) {
    await storeRef().put(metaKey(convId), JSON.stringify(meta));
    return meta;
  }
  async function registerDevice(convId, device, { primary = false } = {}) {
    const meta = await loadMeta(convId);
    if (!meta.devices.includes(device)) meta.devices.push(device);
    if (primary || !meta.primary) meta.primary = device;
    return saveMeta(convId, meta);
  }
  async function drop(convId, device) {
    await storeRef().del(sessionKey(convId, device));
    const meta = await loadMeta(convId);
    meta.devices = meta.devices.filter((d) => d !== device);
    if (meta.primary === device) meta.primary = meta.devices[0] || null;
    await saveMeta(convId, meta);
  }
  // ⚠️ محو صريح لكل مفاتيح المحادثة (زر «امسح الجلسة» / مستخدم غيّر جهازه).
  async function dropConversation(convId) {
    const meta = await loadMeta(convId);
    for (const d of meta.devices) await storeRef().del(sessionKey(convId, d));
    await storeRef().del(metaKey(convId));
  }

  return {
    MAX_SKIP,
    initInitiator, initResponder, encrypt, decrypt,
    attach, load, save, loadMeta, saveMeta, registerDevice, drop, dropConversation,
    _sessionKey: sessionKey, _metaKey: metaKey,
  };
})();
