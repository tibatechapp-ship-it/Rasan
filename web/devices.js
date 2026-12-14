// F5 — الأجهزة المتعددة: سجل أجهزة + مزامنة جلسات ratchet بين أجهزة نفس الحساب.
//
// المشكلة: جلسة Double Ratchet تُبنى بين جهازين. إن كتبت من الهاتف ثم أمسكت
// الحاسوب، جلسة الحاسوب مختلفة؛ الرسائل تصل لكن لا تُفكّ. الحل هنا: كل جهاز
// ينشر مفتاح تغليف عاماً (wrap_pub). الجهاز الذي يبدأ جلسةً يغلّف نسخةً من
// الجلسة لكل جهاز آخر *بمفتاحه العام* ويرسلها عبر الخادم — الخادم يرى Base64
// عشوائياً فقط، لا يملك أي مفتاح لفكّه. الجهاز الآخر يفكّ ويتبنّى الجلسة.
//
// الوحدة نقية: التخزين والدوال المحقونة (store / api / myKeys) تأتي من app.js
// وفي الاختبارات من خريطة في الذاكرة. لا تعرف الشاشة ولا IndexedDB.
window.RasanDevices = (() => {
  const WRAP_KEY = "syncWrap";       // زوج ECDH P-256 لتغليف المزامنة
  const INFO = "rasan-device-sync-v1";
  const DEVICE_RE = /^d[0-9a-f]{16,62}$/;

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

  async function loadJson(key, fallback) {
    const raw = await storeRef().get(key);
    if (raw == null) return fallback;
    if (typeof raw !== "string") return raw;
    try { return JSON.parse(raw); } catch { return fallback; }
  }
  const saveJson = (key, val) => storeRef().put(key, JSON.stringify(val));

  // ===== مفتاح التغليف =====
  async function ensureWrap() {
    const cur = await loadJson(WRAP_KEY, null);
    if (cur?.publicKey && cur?.privateKey) return cur;
    const kp = await RasanCrypto.genKeypair();
    await saveJson(WRAP_KEY, kp);
    return kp;
  }
  async function wrapPub() { return (await ensureWrap()).publicKey; }

  // ===== سجل الأجهزة على الخادم =====
  // التوقيع ECDSA بمفتاح توقيع X3DH (نفس مفتاح SPK) — الخادم يتحقق ضد ik_sign
  // المنشور لهذا الجهاز تحديداً، فلا يمكن انتحال جهاز آخر في الحساب.
  function deviceSigText(userId, device, pub) {
    return `rasan-device-v1|user:${userId}|device:${device}|wrap:${pub}`;
  }

  async function register({ deviceId, userId, name, api }) {
    if (!DEVICE_RE.test(String(deviceId || ""))) throw new Error("devices: bad device id");
    const pub = await wrapPub();
    let sig = null;
    try {
      const sign = await RasanPrekeys.ensureSigning();
      sig = await RasanCrypto.signBytes(sign.privateKey, deviceSigText(userId, deviceId, pub));
    } catch { /* قد لا يكون البندل منشوراً بعد — نسجّل بلا تحقق */ }
    const body = { device: deviceId, wrapPub: pub, name: name || null };
    if (sig) body.sig = sig;
    try {
      return await api("/api/devices", { method: "POST", body: JSON.stringify(body) });
    } catch (e) {
      // البندل قد لا يكون منشوراً بعد (تسجيل أول مرة): الخادم يرفض توقيعاً
      // بلا مفتاح تحقق. نسجّل بلا توقيع (verified=false) ثم يعاد التسجيل
      // بتوقيع بعد نشر البندل — الترقية تجري في مكان آخر (MAX على verified).
      if (sig && /no_signing_key/.test(String(e?.message || e))) {
        delete body.sig;
        return api("/api/devices", { method: "POST", body: JSON.stringify(body) });
      }
      throw e;
    }
  }

  async function list({ api }) {
    const r = await api("/api/devices");
    const map = new Map();
    for (const d of r.devices || []) map.set(d.device, d);
    return map;
  }

  async function revoke({ deviceId, api }) {
    return api(`/api/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
  }

  // ===== تغليف/فك مظروف لجهاز هدف =====
  // info يربط المظروف بالمرسل والمستقبل والمحادثة — مظروف منقول لمحادثة أخرى
  // أو لجهاز آخر يفشل فكّه بدل أن يُقبل خطأً.
  function syncInfo({ from, to, convId }) {
    return `${INFO}|from:${from}|to:${to}|conv:${convId == null ? "none" : convId}`;
  }

  async function wrapPayload({ payload, targetWrapPub, from, to, convId }) {
    const me = await ensureWrap();
    if (!targetWrapPub) throw new Error("devices: target has no wrap key");
    const dh = await RasanCrypto.deriveBits(me.privateKey, targetWrapPub);
    const [keyBytes] = await RasanCrypto.hkdfParts(dh, RasanCrypto.zero32(), syncInfo({ from, to, convId }), [32]);
    // hkdfParts يعيد Base64؛ AES-GCM يحتاج CryptoKey مُستورداً — لا تمرّر النص.
    const key = await RasanCrypto.aesFromBytes(keyBytes);
    return RasanCrypto.encrypt(key, JSON.stringify(payload));
  }

  async function unwrapPayload({ ciphertext, iv, fromWrapPub, from, to, convId }) {
    const me = await ensureWrap();
    const dh = await RasanCrypto.deriveBits(me.privateKey, fromWrapPub);
    const [keyBytes] = await RasanCrypto.hkdfParts(dh, RasanCrypto.zero32(), syncInfo({ from, to, convId }), [32]);
    const key = await RasanCrypto.aesFromBytes(keyBytes);
    const text = await RasanCrypto.decrypt(key, ciphertext, iv);
    return JSON.parse(text);
  }

  // ===== نشر جلسة ratchet لكل الأجهزة الأخرى =====
  // يستدعى بعد initInitiator/initResponder وبعد bootstrap أول رسالة.
  async function publishSession({ convId, session, deviceId, api }) {
    if (!session) return { ok: true, sent: 0 };
    const devices = await list({ api });
    let sent = 0;
    for (const [dev, info] of devices) {
      if (dev === deviceId || info.revokedAt || !info.wrapPub) continue;
      try {
        const { ciphertext, iv } = await wrapPayload({
          payload: { kind: "ratchet", session }, targetWrapPub: info.wrapPub,
          from: deviceId, to: dev, convId,
        });
        await api("/api/devices/sync", {
          method: "POST",
          body: JSON.stringify({ fromDevice: deviceId, toDevice: dev, kind: "ratchet", convId, ciphertext, iv }),
        });
        sent += 1;
      } catch (e) { console.error("devices: sync publish failed for", dev, e.message); }
    }
    return { ok: true, sent };
  }

  // ===== سحب المظاريف وتبنّيها =====
  async function pull({ deviceId, api }) {
    const devices = await list({ api });
    const r = await api(`/api/devices/sync?device=${encodeURIComponent(deviceId)}`);
    const applied = [];
    const ids = [];
    for (const item of r.items || []) {
      try {
        const fromInfo = devices.get(item.fromDevice);
        if (!fromInfo?.wrapPub) throw new Error("unknown source device");
        if (item.kind === "ratchet") {
          const env = await unwrapPayload({
            ciphertext: item.ciphertext, iv: item.iv, fromWrapPub: fromInfo.wrapPub,
            from: item.fromDevice, to: deviceId, convId: item.convId,
          });
          const s = env?.session;
          if (s?.peerDevice && s?.convId != null) {
            await RasanRatchet.save(s);
            await RasanRatchet.registerDevice(s.convId, s.peerDevice, { primary: true });
            applied.push({ convId: s.convId, peerDevice: s.peerDevice });
          }
        }
        ids.push(item.id);
      } catch (e) {
        // مظروف تالف/جهاز ملغى: نؤكّده أيضاً حتى لا يعلق للأبد.
        console.error("devices: sync apply failed", item.id, e.message);
        ids.push(item.id);
      }
    }
    if (ids.length) {
      try { await api("/api/devices/sync/ack", { method: "POST", body: JSON.stringify({ device: deviceId, ids }) }); }
      catch (e) { console.error("devices: sync ack failed:", e.message); }
    }
    return { ok: true, applied, acked: ids.length };
  }

  return {
    attach, ensureWrap, wrapPub,
    register, list, revoke,
    wrapPayload, unwrapPayload,
    publishSession, pull,
    _deviceSigText: deviceSigText, _syncInfo: syncInfo,
  };
})();
