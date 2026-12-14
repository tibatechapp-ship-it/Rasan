// f5.js — طبقة F5: الأجهزة المتعددة + هجين PQ (تخزين البندل يبقى في prekeys) +
// UnifiedPush (WebPush/aes128gcm بلا Google) + نسخة احتياطية مشفّرة.
//
// مبدأ الثقة: الخادم ناقل أعمى. كل ما يخزّنه هنا مشفّر على الجهاز:
// - device_sync: مظروف مُشفَّر لمفتاح جهاز الهدف (wrap_pub خاص به).
// - device_backups: blob مشفّر بمفتاح مشتق من عبارة استرداد لا يعرفها الخادم.
// - unified_push: مفتاحا تشفير العميل (p256dh/auth) لتوصيل إشعارات مشفّرة.
//
// التحقق من توقيع تسجيل الجهاز يستخدم ik_sign المنشور في البندل (ECDSA P-256)،
// فلا يستطيع طرف آخر انتحال جهازك حتى لو سرق جلسة أخرى من نفس الحساب.

const express = require("express");
const crypto = require("node:crypto");
const { db } = require("./db");

const DEVICE_RE = /^d[0-9a-f]{16,62}$/;
const KIND_OK = new Set(["ratchet", "messages"]);
const MAX_CT = 70000;     // حرف base64 (~52KB ثنائي) لمظروف مزامنة واحد
const MAX_IV = 64;
const MAX_BACKUP = 1400000; // ~1MB ثنائي
const MAX_PUSH_FIELD = 4096;

const b64ToBuf = (s) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error("bad base64");
  if (s.length % 4 !== 0) throw new Error("bad base64");
  return Buffer.from(s, "base64");
};
const bufToB64 = (b) => Buffer.from(b).toString("base64");

// SPKI لعام P-256 غير مضغوط (65 بايت) — الصيغة القياسية للتحقق في Node.
const SPKI_P256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
function p256Public(pubRaw) {
  const raw = Buffer.from(pubRaw);
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error("bad p256 public key");
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_P256, raw]), format: "der", type: "spki" });
}
function verifyEcdsa(pubRawB64, text, sigB64) {
  try {
    const sig = b64ToBuf(sigB64);
    if (sig.length !== 64) return false;
    return crypto.verify("sha256", Buffer.from(text, "utf8"),
      { key: p256Public(b64ToBuf(pubRawB64)), dsaEncoding: "ieee-p1363" }, sig);
  } catch { return false; }
}

// ===== WebPush (RFC 8291) — تشفير aes128gcm على الخادم لصالح جهاز العميل =====
function encryptWebPush(payload, p256dhB64, authB64) {
  const clientPub = b64ToBuf(p256dhB64);
  const authSecret = b64ToBuf(authB64);
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const serverPub = ecdh.getPublicKey(); // 65 بايت غير مضغوط
  const ecdhSecret = ecdh.computeSecret(clientPub);
  const ikm = crypto.hkdfSync("sha256", ecdhSecret, authSecret,
    Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), clientPub, serverPub]), 32);
  const salt = crypto.randomBytes(16);
  const cek = crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16);
  const nonce = crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", Buffer.from(cek), Buffer.from(nonce));
  const plain = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0x02])]);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1 + 65);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(65, 20);
  serverPub.copy(header, 21);
  return Buffer.concat([header, body]);
}

const pushRows = () => db.prepare("SELECT id, user_id, endpoint, p256dh, auth FROM unified_push WHERE user_id = ?");

async function sendUnifiedPush(userId, payloadObj, { ttl = 600 } = {}) {
  const rows = pushRows().all(userId);
  const results = [];
  const payload = typeof payloadObj === "string" ? payloadObj : JSON.stringify(payloadObj);
  for (const row of rows) {
    try {
      const body = encryptWebPush(payload, row.p256dh, row.auth);
      const res = await fetch(row.endpoint, {
        method: "POST",
        headers: {
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: String(ttl),
          Urgency: "normal",
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
      results.push({ id: row.id, status: res.status });
      if (res.status === 404 || res.status === 410) {
        db.prepare("DELETE FROM unified_push WHERE id = ?").run(row.id); // عنوان ميت
      }
    } catch (e) {
      results.push({ id: row.id, error: e.name || "push_failed" });
    }
  }
  return results;
}

function createRouter({ authRequired, sendPush = sendUnifiedPush }) {
  const router = express.Router();
  const ownDevice = (uid, device) =>
    db.prepare("SELECT * FROM devices WHERE user_id = ? AND device = ?").get(uid, device);

  // ===== سجل الأجهزة =====
  router.get("/devices", authRequired, (req, res) => {
    const rows = db.prepare("SELECT device, wrap_pub, name, created_at, updated_at, revoked_at, verified FROM devices WHERE user_id = ? ORDER BY created_at ASC").all(req.user.id);
    res.json({
      devices: rows.map((r) => ({
        device: r.device, wrapPub: r.wrap_pub, name: r.name,
        createdAt: r.created_at, updatedAt: r.updated_at,
        revokedAt: r.revoked_at, verified: !!r.verified,
      })),
    });
  });

  router.post("/devices", authRequired, (req, res) => {
    const { device, wrapPub, name, sig } = req.body || {};
    if (typeof device !== "string" || !DEVICE_RE.test(device)) return res.status(400).json({ error: "bad device" });
    let wrap;
    try { wrap = b64ToBuf(wrapPub); } catch { return res.status(400).json({ error: "bad wrapPub" }); }
    if (wrap.length !== 65 || wrap[0] !== 0x04) return res.status(400).json({ error: "bad wrapPub" });
    if (name != null && (typeof name !== "string" || name.length > 64)) return res.status(400).json({ error: "bad name" });

    // إن أرسل العميل توقيعاً نتحقق منه ضد ik_sign المنشور لهذا الجهاز تحديداً.
    // التوقيع المُرسل من جهاز لم ينشر بندله بعد = 400 (لا مفتاح تحقق).
    let verified = 0;
    if (sig != null) {
      const bundle = db.prepare("SELECT ik_sign FROM prekey_bundles WHERE user_id = ? AND device = ?").get(req.user.id, device);
      if (!bundle?.ik_sign) return res.status(400).json({ error: "no_signing_key" });
      const text = `rasan-device-v1|user:${req.user.id}|device:${device}|wrap:${wrapPub}`;
      if (!verifyEcdsa(bundle.ik_sign, text, sig)) return res.status(403).json({ error: "bad device signature" });
      verified = 1;
    }

    const now = Date.now();
    db.prepare(`INSERT INTO devices (user_id, device, wrap_pub, name, created_at, updated_at, revoked_at, verified)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(user_id, device) DO UPDATE SET wrap_pub=excluded.wrap_pub, name=COALESCE(excluded.name, devices.name), updated_at=excluded.updated_at, revoked_at=NULL, verified=MAX(devices.verified, excluded.verified)`)
      .run(req.user.id, device, wrapPub, name || null, now, now, verified);
    res.json({ ok: true, verified: !!verified });
  });

  router.delete("/devices/:device", authRequired, (req, res) => {
    const { device } = req.params;
    if (!DEVICE_RE.test(device)) return res.status(400).json({ error: "bad device" });
    const row = ownDevice(req.user.id, device);
    if (!row) return res.status(404).json({ error: "not_found" });
    db.prepare("UPDATE devices SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND device = ?")
      .run(Date.now(), Date.now(), req.user.id, device);
    // إلغاء جهاز = حذف مظاريفه المعلّقة حتى لا تتراكم.
    db.prepare("DELETE FROM device_sync WHERE user_id = ? AND (from_device = ? OR to_device = ?)")
      .run(req.user.id, device, device);
    res.json({ ok: true });
  });

  // ===== مزامنة الأجهزة (مظاريف معتمة) =====
  router.post("/devices/sync", authRequired, (req, res) => {
    const { fromDevice, toDevice, kind, convId, ciphertext, iv } = req.body || {};
    if (!DEVICE_RE.test(fromDevice || "") || !DEVICE_RE.test(toDevice || "")) return res.status(400).json({ error: "bad device" });
    if (fromDevice === toDevice) return res.status(400).json({ error: "same_device" });
    if (!KIND_OK.has(kind)) return res.status(400).json({ error: "bad kind" });
    if (convId != null && !Number.isInteger(convId)) return res.status(400).json({ error: "bad conv" });
    if (typeof ciphertext !== "string" || ciphertext.length === 0 || ciphertext.length > MAX_CT) return res.status(400).json({ error: "bad ciphertext" });
    if (typeof iv !== "string" || iv.length === 0 || iv.length > MAX_IV) return res.status(400).json({ error: "bad iv" });
    const from = ownDevice(req.user.id, fromDevice);
    const to = ownDevice(req.user.id, toDevice);
    if (!from || !to) return res.status(403).json({ error: "device_not_owned" });
    if (from.revoked_at || to.revoked_at) return res.status(409).json({ error: "device_revoked" });
    const info = db.prepare(`INSERT INTO device_sync (user_id, from_device, to_device, kind, conv_id, ciphertext, iv, created_at, used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(req.user.id, fromDevice, toDevice, kind, convId ?? null, ciphertext, iv, Date.now());
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  });

  router.get("/devices/sync", authRequired, (req, res) => {
    const device = req.query.device;
    if (typeof device !== "string" || !DEVICE_RE.test(device)) return res.status(400).json({ error: "bad device" });
    if (!ownDevice(req.user.id, device)) return res.status(403).json({ error: "device_not_owned" });
    const rows = db.prepare(`SELECT id, from_device, kind, conv_id, ciphertext, iv, created_at FROM device_sync
      WHERE user_id = ? AND to_device = ? AND used_at IS NULL ORDER BY id ASC LIMIT 100`).all(req.user.id, device);
    res.json({
      items: rows.map((r) => ({
        id: r.id, fromDevice: r.from_device, kind: r.kind,
        convId: r.conv_id, ciphertext: r.ciphertext, iv: r.iv, createdAt: r.created_at,
      })),
    });
  });

  router.post("/devices/sync/ack", authRequired, (req, res) => {
    const { device, ids } = req.body || {};
    if (typeof device !== "string" || !DEVICE_RE.test(device)) return res.status(400).json({ error: "bad device" });
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200) return res.status(400).json({ error: "bad ids" });
    if (!ids.every((n) => Number.isInteger(n) && n > 0)) return res.status(400).json({ error: "bad ids" });
    if (!ownDevice(req.user.id, device)) return res.status(403).json({ error: "device_not_owned" });
    const stmt = db.prepare("UPDATE device_sync SET used_at = ? WHERE id = ? AND user_id = ? AND to_device = ? AND used_at IS NULL");
    let acked = 0;
    for (const id of ids) acked += Number(stmt.run(Date.now(), id, req.user.id, device).changes || 0);
    res.json({ ok: true, acked });
  });

  // ===== UnifiedPush (بديل FCM بلا Google) =====
  router.post("/push/subscribe", authRequired, (req, res) => {
    const { endpoint, p256dh, auth } = req.body || {};
    if (typeof endpoint !== "string" || !/^https?:\/\/[^\s]+$/.test(endpoint) || endpoint.length > MAX_PUSH_FIELD)
      return res.status(400).json({ error: "bad endpoint" });
    try {
      if (b64ToBuf(p256dh).length !== 65) return res.status(400).json({ error: "bad p256dh" });
      if (b64ToBuf(auth).length !== 16) return res.status(400).json({ error: "bad auth" });
    } catch { return res.status(400).json({ error: "bad keys" }); }
    const now = Date.now();
    // العنوان فريد عالمياً؛ إعادة تسجيله لحساب آخر تنقل الملكية (جهاز بدّل حسابه).
    db.prepare(`INSERT INTO unified_push (user_id, endpoint, p256dh, auth, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth, updated_at=excluded.updated_at`)
      .run(req.user.id, endpoint, p256dh, auth, now, now);
    res.json({ ok: true });
  });

  router.delete("/push/subscribe", authRequired, (req, res) => {
    const { endpoint } = req.body || {};
    if (typeof endpoint !== "string") return res.status(400).json({ error: "bad endpoint" });
    const info = db.prepare("DELETE FROM unified_push WHERE endpoint = ? AND user_id = ?").run(endpoint, req.user.id);
    res.json({ ok: true, deleted: Number(info.changes || 0) });
  });

  router.post("/push/test", authRequired, async (req, res) => {
    try {
      const results = await sendPush(req.user.id, { type: "f5_test", ts: Date.now() }, { ttl: 60 });
      res.json({ ok: true, results });
    } catch { res.status(500).json({ error: "push_failed" }); }
  });

  // ===== Tor / Onion =====
  // عام بلا توثيق: العميل يسأل "هل لهذا الخادم مرآة onion، وأي سياسة تُطبّق عليها؟"
  // لا يكشف إلا اسم مضيف onion صالحاً (v3 = 56 محرفاً base32) ومجموعة أعلام ثابتة.
  router.get("/onion", (req, res) => {
    const raw = String(process.env.ONION_HOST || "").trim().toLowerCase();
    const host = /^[a-z2-7]{56}\.onion$/.test(raw) ? raw : null;
    res.json({
      host,
      push: host ? false : true,
      external: host ? false : true,
      webrtc: host ? false : true,
    });
  });

  // ===== نسخة احتياطية مشفّرة (صندوق أسود) =====
  router.get("/backup", authRequired, (req, res) => {
    const row = db.prepare("SELECT version, kdf, iterations, salt, iv, ciphertext, created_at, updated_at FROM device_backups WHERE user_id = ?").get(req.user.id);
    if (!row) return res.status(404).json({ error: "not_found" });
    res.json({
      version: row.version, kdf: row.kdf, iterations: row.iterations, salt: row.salt,
      iv: row.iv, ciphertext: row.ciphertext, createdAt: row.created_at, updatedAt: row.updated_at,
    });
  });

  router.put("/backup", authRequired, (req, res) => {
    const { version, kdf = "pbkdf2", iterations, salt, iv, ciphertext } = req.body || {};
    if (!Number.isInteger(version) || version < 1 || version > 1000) return res.status(400).json({ error: "bad version" });
    // pbkdf2: عدد التكرارات (600k افتراضياً). scrypt: معامل N (قوة 2) — 2^15
    // افتراضياً (32MB). المعاملان مختلفان في المعنى فلا نقارنهما بنفس الحدود.
    if (kdf === "pbkdf2") {
      if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 5000000) return res.status(400).json({ error: "bad iterations" });
    } else if (kdf === "scrypt") {
      if (!Number.isInteger(iterations) || iterations < 1024 || iterations > 1048576 || (iterations & (iterations - 1)) !== 0)
        return res.status(400).json({ error: "bad scrypt cost" });
    } else {
      return res.status(400).json({ error: "bad kdf" });
    }
    try {
      if (b64ToBuf(salt).length < 16 || b64ToBuf(salt).length > 64) return res.status(400).json({ error: "bad salt" });
      if (b64ToBuf(iv).length !== 12) return res.status(400).json({ error: "bad iv" });
      if (b64ToBuf(ciphertext).length === 0) return res.status(400).json({ error: "bad ciphertext" });
    } catch { return res.status(400).json({ error: "bad backup" }); }
    if (ciphertext.length > MAX_BACKUP) return res.status(413).json({ error: "too_large" });
    const now = Date.now();
    db.prepare(`INSERT INTO device_backups (user_id, version, kdf, iterations, salt, iv, ciphertext, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET version=excluded.version, kdf=excluded.kdf, iterations=excluded.iterations, salt=excluded.salt, iv=excluded.iv, ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`)
      .run(req.user.id, version, kdf, iterations, salt, iv, ciphertext, now, now);
    res.json({ ok: true });
  });

  router.delete("/backup", authRequired, (req, res) => {
    db.prepare("DELETE FROM device_backups WHERE user_id = ?").run(req.user.id);
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createRouter, sendUnifiedPush, encryptWebPush, verifyEcdsa, p256Public };
