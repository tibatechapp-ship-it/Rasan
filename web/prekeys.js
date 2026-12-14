// Rasan F2 — إدارة مفاتيح X3DH على الجهاز (ما قبل الـratchet).
//
// هذا الملف يجيب على سؤال واحد: كيف يحصل الطرفان على «مفتاح جلسة» أول مرة
// دون أن يرى الخادم أي سرّ؟ الجواب X3DH:
//   • كل جهاز ينشر بندلاً عاماً (هوية + SPK موقّع + مفاتيح لمرة واحدة).
//   • المبادر يسحب البندل، يتحقق من توقيع SPK، ويشتق السر بنفسه.
//   • المستجيب يشتق نفس السر من رأسه (x3dhHdr المرافق لأول رسالة).
// الخادم يرى مفاتيح عامة فقط، ولا يستطيع اشتقاق شيء — وحتى استبدال SPK
// يفضحه فشل التوقيع. المفاتيح الخاصة لا تغادر IndexedDB أبداً.
//
// مثل RasanRatchet: الوحدة لا تعرف IndexedDB — التخزين والنداء الشبكي محقونان.
window.RasanPrekeys = (() => {
  const SIGN_KEY = "x3dhSign";      // مفتاح توقيع ECDSA (يوقّع SPK)
  const SPK_KEY = "x3dhSpk";        // SPK الحالي
  const SPK_ARCH = "x3dhSpkArchive";// SPK القديم (يبقى للرسائل المتأخرة)
  const OPK_KEY = "x3dhOpk";        // مفاتيح لمرة واحدة: id → زوج
  const META_KEY = "x3dhMeta";      // آخر نشر + عدد المفاتيح المحلية

  const SPK_ROTATE_MS = 30 * 24 * 60 * 60 * 1000; // تدوير شهري (كما في Signal)
  const OPK_TARGET = 100;                          // نحتفظ بهذا العدد محلياً
  const OPK_REPLENISH_BELOW = 20;                  // تحت هذا نولّد دفعة جديدة
  const MAX_LOCAL_OPK = 400;                       // سقف الخادم نفسه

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

  // معرّف مفتاح لمرة واحدة: محارف [a-z0-9] فقط — مطابق لتحقق الخادم
  // ([A-Za-z0-9_-]{1,64}) وبلا أي احتكاك مع الترميز.
  function opkId() {
    const bytes = crypto.getRandomValues(new Uint8Array(9));
    return [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 16);
  }
  function newId(prefix) { return `${prefix}${Date.now().toString(36)}${opkId().slice(0, 6)}`; }

  // ===== المادة المحلية =====
  async function ensureSigning() {
    let key = await loadJson(SIGN_KEY, null);
    if (key?.publicKey && key?.privateKey) return key;
    key = await RasanCrypto.genSigningKeypair();
    await saveJson(SIGN_KEY, key);
    return key;
  }

  async function archiveSpk(old) {
    const arch = await loadJson(SPK_ARCH, []);
    if (!old?.id) return;
    const next = [{ id: old.id, publicKey: old.publicKey, privateKey: old.privateKey, createdAt: old.createdAt }, ...arch.filter((x) => x.id !== old.id)].slice(0, 8);
    await saveJson(SPK_ARCH, next);
  }

  async function ensureSpk() {
    const cur = await loadJson(SPK_KEY, null);
    const fresh = cur?.id && cur?.publicKey && cur?.privateKey && (Date.now() - (cur.createdAt || 0) < SPK_ROTATE_MS);
    if (fresh) return cur;
    if (cur) await archiveSpk(cur);
    const kp = await RasanCrypto.genKeypair();
    const spk = { id: newId("s"), publicKey: kp.publicKey, privateKey: kp.privateKey, createdAt: Date.now() };
    await saveJson(SPK_KEY, spk);
    return spk;
  }

  async function findSpk(id) {
    const cur = await loadJson(SPK_KEY, null);
    if (cur?.id === id) return cur;
    const arch = await loadJson(SPK_ARCH, []);
    return arch.find((x) => x.id === id) || null;
  }

  async function ensureOpks() {
    const map = await loadJson(OPK_KEY, {});
    const ids = Object.keys(map).sort((a, b) => (map[a].createdAt || 0) - (map[b].createdAt || 0));
    let changed = false;
    let n = ids.length;
    while (n < OPK_REPLENISH_BELOW) {
      const kp = await RasanCrypto.genKeypair();
      map[opkId()] = { publicKey: kp.publicKey, privateKey: kp.privateKey, createdAt: Date.now() };
      n += 1;
      changed = true;
    }
    // سقف محلي: نحذف الأقدم (الخادم يحذفه أيضاً عند 400) — لا تضخّم بلا نهاية.
    const all = Object.keys(map).sort((a, b) => (map[a].createdAt || 0) - (map[b].createdAt || 0));
    for (const id of all.slice(0, Math.max(0, all.length - MAX_LOCAL_OPK))) { delete map[id]; changed = true; }
    if (changed) await saveJson(OPK_KEY, map);
    return map;
  }

  // ===== النشر =====
  // يبني البندل العام ويوقّع SPK مربوطاً بالجهاز (منع نقل البندل لجهاز آخر).
  async function buildBundle({ myKeys, deviceId }) {
    if (!myKeys?.publicKey || !myKeys?.privateKey) throw new Error("prekeys: identity missing");
    const sign = await ensureSigning();
    const spk = await ensureSpk();
    const opks = await ensureOpks();
    const spkSig = await RasanCrypto.signBytes(sign.privateKey, RasanCrypto.spkSigInput(deviceId, spk.id, spk.publicKey));
    // F5 / PQXDH: مفتاح ML-KEM عام (اختياري — غياب الوحدة يعني عميلاً قديماً).
    let pqPub = null;
    try { if (typeof RasanPQ !== "undefined") pqPub = await RasanPQ.publicKey(); } catch {}
    return {
      device: deviceId,
      ikDh: myKeys.publicKey,
      ikSign: sign.publicKey,
      spkId: spk.id,
      spkPub: spk.publicKey,
      spkSig,
      pqPub,
      oneTime: Object.entries(opks).map(([id, v]) => ({ id, publicKey: v.publicKey })),
    };
  }

  async function publish({ myKeys, deviceId, api, force = false }) {
    const meta = await loadJson(META_KEY, {});
    const spk = await ensureSpk();
    const opks = await ensureOpks();
    const localCount = Object.keys(opks).length;
    // نشر زائد = طلبات لا داعي لها. ننشر عند: أول مرة، تدوير SPK، أو نفاد المفاتيح.
    const need = force || meta.spkId !== spk.id || meta.device !== deviceId || localCount < OPK_REPLENISH_BELOW || !meta.publishedAt;
    if (!need) return { ok: true, skipped: true };
    const bundle = await buildBundle({ myKeys, deviceId });
    const res = await api("/api/prekeys", { method: "POST", body: JSON.stringify(bundle) });
    await saveJson(META_KEY, { publishedAt: Date.now(), spkId: spk.id, device: deviceId, oneTimeKeys: res?.oneTimeKeys ?? null });
    return res;
  }

  // ===== جلسات الـratchet =====
  // المبادر: جلسة موجودة تُعاد كما هي (لا نبدأ X3DH جديداً كل مرة نفتح الدردشة!)
  async function initiatorSession({ convId, peerUsername, myKeys, deviceId, api }) {
    const meta = await RasanRatchet.loadMeta(convId);
    if (meta.primary) {
      const existing = await RasanRatchet.load(convId, meta.primary);
      if (existing) return { session: existing, peerDevice: meta.primary, header: meta.pendingHdr || null, reused: true };
    }
    if (!api) throw new Error("prekeys: api missing");
    const bundle = await api(`/api/prekeys/${encodeURIComponent(peerUsername)}`);
    if (!bundle?.spkPub) throw new Error("prekeys: no bundle");
    const peer = {
      device: bundle.device, ikDh: bundle.ikDh, ikSign: bundle.ikSign,
      spkId: bundle.spkId, spkPub: bundle.spkPub, spkSig: bundle.spkSig,
      pqPub: bundle.pqPub || null,
      opkPub: bundle.oneTime?.publicKey || null,
    };
    const x = await RasanCrypto.x3dhInitiator({ myIdentityPriv: myKeys.privateKey, peer });
    // F5 / PQXDH: طبقة هجينة فوق X3DH — تعمل فقط إن نشر الطرف الآخر مفتاح PQ.
    let sk = x.sk;
    let pqCt = null;
    if (peer.pqPub && typeof RasanPQ !== "undefined") {
      const hy = await RasanPQ.initiator({ skB64: x.sk, peerPqPub: peer.pqPub, convId });
      sk = hy.sk; pqCt = hy.pqCt;
    }
    const session = await RasanRatchet.initInitiator({ sk, peerSpkPub: peer.spkPub, convId, peerDevice: peer.device });
    await RasanRatchet.save(session);
    await RasanRatchet.registerDevice(convId, peer.device, { primary: true });
    // الرأس يواصل السفر مع كل رسالة حتى نستقبل رداً — لو ضاعت الأولى لا نعلق.
    const header = JSON.stringify({
      v: 1, device: deviceId, ik: myKeys.publicKey, ek: x.ephemeralPub,
      spkId: peer.spkId, opk: bundle.oneTime?.id || null,
      pq: pqCt,
    });
    const meta2 = await RasanRatchet.loadMeta(convId);
    meta2.pendingHdr = header;
    await RasanRatchet.saveMeta(convId, meta2);
    return { session, peerDevice: peer.device, header, reused: false };
  }

  // المستجيب: أول رسالة تحمل رأس X3DH → اشتقاق السر من مفاتيحنا الخاصة.
  async function acceptHeader({ convId, header, myKeys, expectedIk }) {
    const h = typeof header === "string" ? JSON.parse(header) : header;
    if (!h?.ik || !h?.ek) throw new Error("prekeys: bad x3dh header");
    // هوية المرسل يجب أن تطابق ما نعرفه عنه (TOFU) — لا نقبل هوية جديدة بصمت.
    if (expectedIk && h.ik !== expectedIk) throw new Error("prekeys: identity mismatch");
    const spk = await findSpk(h.spkId);
    if (!spk) throw new Error("prekeys: unknown spk (rotation?)");
    const opks = await loadJson(OPK_KEY, {});
    const opkPriv = h.opk && opks[h.opk] ? opks[h.opk].privateKey : null;
    const { sk: baseSk } = await RasanCrypto.x3dhResponder({
      myIdentityPriv: myKeys.privateKey, mySpkPriv: spk.privateKey, myOpkPriv: opkPriv,
      header: { ik: h.ik, ek: h.ek, opk: h.opk },
    });
    // F5 / PQXDH: إن حمل الرأس نص ML-KEM، نكمل السرّ الهجين بنفس الترتيب.
    let sk = baseSk;
    if (h.pq) {
      if (typeof RasanPQ === "undefined") throw new Error("prekeys: pq header but no pq module");
      sk = (await RasanPQ.responder({ skB64: baseSk, pqCt: h.pq, convId })).sk;
    }
    const session = RasanRatchet.initResponder({
      sk, spk: { publicKey: spk.publicKey, privateKey: spk.privateKey }, convId, peerDevice: h.device,
    });
    await RasanRatchet.save(session);
    await RasanRatchet.registerDevice(convId, h.device, { primary: true });
    const meta = await RasanRatchet.loadMeta(convId);
    delete meta.pendingHdr;
    await RasanRatchet.saveMeta(convId, meta);
    return session;
  }

  // بعد استقبال أول رسالة ratchet من الطرف الآخر، رأس X3DH لم يعد لازماً.
  async function clearPendingHeader(convId) {
    const meta = await RasanRatchet.loadMeta(convId);
    if (!meta.pendingHdr) return;
    delete meta.pendingHdr;
    await RasanRatchet.saveMeta(convId, meta);
  }

  async function clear(convId, device) {
    if (device) await RasanRatchet.drop(convId, device);
    else await RasanRatchet.dropConversation(convId);
    await storeRef().del(META_KEY);
  }

  return {
    attach, publish, buildBundle, ensureSigning, ensureSpk, ensureOpks,
    initiatorSession, acceptHeader, clearPendingHeader, clear,
    SPK_ROTATE_MS, OPK_TARGET, OPK_REPLENISH_BELOW, MAX_LOCAL_OPK,
  };
})();
