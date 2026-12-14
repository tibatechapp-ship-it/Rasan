// F5 — PQXDH: طبقة ML-KEM-768 فوق X3DH القائم (hybrid post-quantum handshake).
//
// لماذا hybrid وليس ML-KEM وحده؟ لأن X3DH الحالي مُختبَر ومُدمَج، وML-KEM جديد:
// نجمع السرّين (sk من X3DH || ss من ML-KEM) في HKDF واحد، فيبقى الأمان قائماً
// إذا انكسر أحدهما مستقبلاً — هذا هو نمط Signal PQXDH نفسه.
//
// ما يراه الخادم: مفتاح ML-KEM عام (1184 بايت) + نص مشفّر (1088 بايت) فقط،
// لا سرّ ولا هوية. المفتاح الخاص يبقى في IndexedDB ولا يغادر الجهاز.
//
// التوافق الخلفي: الرسائل والجلسات القديمة تعمل كما هي (بلا PQ). الطبقة
// الاختيارية تُفعّل فقط عندما يحمل بندل الطرف الآخر `pqPub` — غيابه لا يكسر شيئاً.
window.RasanPQ = (() => {
  const PQ_KEY = "pqKeys";        // {publicKey, secretKey} base64
  const INFO = "rasan-pqxdh-v1";  // ربط الاشتقاق بالبروتوكول

  let store = null;
  const mem = new Map();
  const memoryStore = {
    get: async (k) => (mem.has(k) ? mem.get(k) : null),
    put: async (k, v) => { mem.set(k, v); },
    del: async (k) => { mem.delete(k); },
  };
  function attach(s) { store = s; }
  const storeRef = () => store || memoryStore;

  const b64 = (bytes) => RasanCrypto.b64(bytes);
  const unb64 = (s) => RasanCrypto.unb64(s);

  function kem() {
    const k = globalThis.RasanMlKem;
    if (!k) throw new Error("postquantum: ML-KEM module missing (load mlkem.js first)");
    return k;
  }

  // ===== المادة المحلية =====
  async function ensureKeys() {
    const raw = await storeRef().get(PQ_KEY);
    let cur = null;
    if (raw != null) {
      try { cur = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { cur = null; }
    }
    if (cur?.publicKey && cur?.secretKey) return cur;
    const { publicKey, secretKey } = kem().keygen();
    const keys = { publicKey: b64(publicKey), secretKey: b64(secretKey), createdAt: Date.now(), alg: kem().ALG };
    await storeRef().put(PQ_KEY, JSON.stringify(keys));
    return keys;
  }

  async function publicKey() { return (await ensureKeys()).publicKey; }

  // بصمة المفتاح العام: تُنشر مع البندل وتُستخدم في AAD/التدقيق (ليست سرّاً).
  async function fingerprint() {
    const pub = unb64(await publicKey());
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", pub));
    return b64(digest).slice(0, 16);
  }

  // ===== الاشتقاق المشترك =====
  // يربط النص المشفّر بالسياق (convId) وبصمته، فلا يمكن نقل ct بين محادثات.
  async function combine({ skB64, sharedSecret, pqCt, convId }) {
    const ctHash = new Uint8Array(await crypto.subtle.digest("SHA-256", pqCt));
    const ikm = RasanCrypto.concatBytes([unb64(skB64), sharedSecret]);
    const [out] = await RasanCrypto.hkdfParts(
      b64(ikm), RasanCrypto.zero32(), `${INFO}|conv:${convId}|ct:${b64(ctHash)}`, [32]);
    return out;
  }

  // المبادر: يغلّف لجهاز الطرف المقابل بمفتاحه العام (حتى لو كان الخادم خبيثاً
  // واستبدل المفتاح، التوقيع على البندل يكشف ذلك في X3DH قبل الوصول هنا).
  async function initiator({ skB64, peerPqPub, convId }) {
    if (!peerPqPub) throw new Error("postquantum: peer has no pq key");
    const { cipherText, sharedSecret } = kem().encapsulate(unb64(peerPqPub));
    const sk = await combine({ skB64, sharedSecret, pqCt: cipherText, convId });
    return { sk, pqCt: b64(cipherText) };
  }

  // المستجيب: يعيد بناء نفس السر من ct + مفتاحه الخاص.
  async function responder({ skB64, pqCt, convId }) {
    if (!pqCt) throw new Error("postquantum: missing pq ciphertext");
    const ct = unb64(pqCt);
    const keys = await ensureKeys();
    const ss = kem().decapsulate(ct, unb64(keys.secretKey));
    const sk = await combine({ skB64, sharedSecret: ss, pqCt: ct, convId });
    return { sk };
  }

  return {
    attach, ensureKeys, publicKey, fingerprint,
    initiator, responder,
    _keysKey: PQ_KEY,
  };
})();
