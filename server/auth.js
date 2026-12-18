const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { randomBytes } = require("node:crypto");
const { db } = require("./db");

const router = express.Router();

// ===== الجلسات المرئية (أسبوع 4 — نمط Signal/WhatsApp «الأجهزة المرتبطة»)
// كل دخول ينشئ صفاً في sessions، والتوكن يحمل sid يطابقه. authRequired يرفض
// جلسة سُحبت حتى لو توقيعها سليم، وقائمة الأجهزة تُدار من العميل (طرد جهاز
// واحد بدل خروج شامل). التوكنات القديمة بلا sid تكمل عاملًا (توافق رجعي:
// لا إجبار مستخدم قديم على إعادة الدخول عند الترقية).
const SESSIONS_CAP = 30; // سقف الجلسات لكل مستخدم — الأقدم يُمسح عند الدخول
const LAST_SEEN_MASK_MS = 60 * 1000; // قناع تحديث آخر ظهور — كتابة/دقيقة كحد أقصى

function generateSid() { return randomBytes(24).toString("hex"); }

// تصنيف خشن لا يحفظ بصمة UA كاملة (الخصوصية: صنف الجهاز لا سلسلته)
function coarseDevice(ua) {
  const s = String(ua || "");
  if (/Android/i.test(s)) return "Android";
  if (/iPhone|iPad|iPod/i.test(s)) return "iOS";
  if (/Windows/i.test(s)) return "Windows";
  if (/Mac OS X|Macintosh/i.test(s)) return "macOS";
  if (/Linux/i.test(s)) return "Linux";
  return "Web";
}

function validateDevice(d) {
  return typeof d === "string" && (d = d.trim()).length >= 1 && d.length <= 64 ? d : null;
}

function createSession(userId, device) {
  const sid = generateSid();
  const now = Date.now();
  db.prepare("INSERT INTO sessions (id, user_id, device, created_at, last_seen) VALUES (?, ?, ?, ?, ?)").run(sid, userId, device, now, now);
  // سقف الجلسات: أبقِ الأحدث 30 فقط (ترتيب بآخر ظهور) — بلا نمو غير محدود
  db.prepare(`DELETE FROM sessions WHERE user_id = ? AND id NOT IN
    (SELECT id FROM sessions WHERE user_id = ? ORDER BY last_seen DESC, created_at DESC LIMIT ${SESSIONS_CAP})`).run(userId, userId);
  return sid;
}

function revokeAllSessions(userId) {
  db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at = 0").run(Date.now(), userId);
}
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
if (process.env.NODE_ENV === "production" && process.env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be at least 32 chars');
const JWT_SECRET = process.env.JWT_SECRET || "dev-only-change-me";
const JWT_EXPIRES = "30d";

const RATE = new Map();
// السقف قابل للضبط بيئياً (نفس عقد LOGIN_LOCKOUT_MS): الشبكات المشتركة خلف
// NAT (مكتب/مخيم) تصطدم بسقف IP واحد صارم — المشغّل يرفعه دون تعديل كود
const RATE_MAX = Number(process.env.RATE_MAX) > 0 ? Number(process.env.RATE_MAX) : 20;
function rateLimit(ip) {
  const now = Date.now();
  const r = RATE.get(ip) || { c: 0, reset: now + 15 * 60 * 1000 };
  if (now > r.reset) { r.c = 0; r.reset = now + 15 * 60 * 1000; }
  r.c++; RATE.set(ip, r); if (RATE.size > AUTH_MAP_CAP) capMap(RATE);
  return r.c <= RATE_MAX;
}

// قفل الحساب ضد التخمين (P6 — صلب أمان إضافي فوق حدّ الـ IP):
// 5 محاولات فاشلة متتالية على نفس اسم المستخدم تقفله 15 دقيقة حتى لو صحّت
// كلمة المرور — يحمي من هجوم موزّع عديد المصادر على حساب واحد (محدّد الـ IP
// وحده لا يمنع بوتات متعددة). القفل في الذاكرة ويموت بإعادة التشغيل — بلا
// تخزين دائم، والنافذة قابلة للضبط للبيئات الاختبارية عبر LOGIN_LOCKOUT_MS.
const LOGIN_MAX_FAILS = 5;
const LOGIN_MAX_GLOBAL = Number(process.env.LOGIN_MAX_GLOBAL) > 0 ? Number(process.env.LOGIN_MAX_GLOBAL) : 50;
const LOGIN_LOCKOUT_MS = Number(process.env.LOGIN_LOCKOUT_MS) > 0 ? Number(process.env.LOGIN_LOCKOUT_MS) : 15 * 60 * 1000;
const LOGIN_GLOBAL_LOCKOUT_MS = Number(process.env.LOGIN_GLOBAL_LOCKOUT_MS) > 0 ? Number(process.env.LOGIN_GLOBAL_LOCKOUT_MS) : 60 * 60 * 1000;
const LOGIN_LOCKS = new Map();  // username(lower)|ip -> { fails, lockedUntil }
const LOGIN_GLOBAL = new Map(); // username(lower)    -> { fails, lockedUntil }
/* PATCH:item6-maps-cap */

const AUTH_MAP_CAP = Number(process.env.AUTH_MAP_CAP) > 0 ? Number(process.env.AUTH_MAP_CAP) : 10000;
const AUTH_SWEEP_MS = 60 * 1000;

/* PATCH:item6b-capmap-locked */
// لا نطرد قفلاً نشطاً: نحذف الأقدم غير المقفول أولاً، ثم المقفول فقط عند الضرورة.
function capMap(map, cap = AUTH_MAP_CAP) {
  if (map.size <= cap) return;
  const now = Date.now();
  let need = map.size - cap;
  for (const [k, v] of map) {
    if (need <= 0) break;
    if (!(v && typeof v === "object" && v.lockedUntil > now)) { map.delete(k); need--; }
  }
  if (need <= 0) return;
  for (const k of map.keys()) {
    if (need <= 0) break;
    map.delete(k); need--;
  }
}

const _authSweeper = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of RATE) { if (v && now > v.reset) RATE.delete(k); }
  for (const [k, v] of LOGIN_LOCKS) {
    if (v && v.lockedUntil > 0 && now > v.lockedUntil) LOGIN_LOCKS.delete(k);
    else if (v && v.lockedUntil === 0 && v.fails === 0) LOGIN_LOCKS.delete(k);
  }
  for (const [k, v] of LOGIN_GLOBAL) {
    if (v && v.lockedUntil > 0 && now > v.lockedUntil) LOGIN_GLOBAL.delete(k);
    else if (v && v.lockedUntil === 0 && v.fails === 0) LOGIN_GLOBAL.delete(k);
  }
  capMap(RATE); capMap(LOGIN_LOCKS); capMap(LOGIN_GLOBAL);
}, AUTH_SWEEP_MS);
if (typeof _authSweeper.unref === "function") _authSweeper.unref();


function loginLocked(username, ip) {
  const uk = String(username || "").toLowerCase();
  const now = Date.now();
  const grec = LOGIN_GLOBAL.get(uk);
  if (grec && grec.lockedUntil > now) return { locked: true, retry_after_ms: grec.lockedUntil - now };
  const k = uk + "|" + (ip || "unknown");
  const rec = LOGIN_LOCKS.get(k);
  if (!rec) return { locked: false, retry_after_ms: 0 };
  if (rec.lockedUntil > now) return { locked: true, retry_after_ms: rec.lockedUntil - now };
  if (rec.lockedUntil > 0) LOGIN_LOCKS.delete(k);
  return { locked: false, retry_after_ms: 0 };
}

function recordLoginFail(username, ip) {
  const uk = String(username || "").toLowerCase();
  const now = Date.now();
  const k = uk + "|" + (ip || "unknown");
  const rec = LOGIN_LOCKS.get(k) || { fails: 0, lockedUntil: 0 };
  rec.fails++;
  if (rec.fails >= LOGIN_MAX_FAILS) { rec.lockedUntil = now + LOGIN_LOCKOUT_MS; rec.fails = 0; }
  LOGIN_LOCKS.set(k, rec);
  const grec = LOGIN_GLOBAL.get(uk) || { fails: 0, lockedUntil: 0 };
  grec.fails++;
  if (grec.fails >= LOGIN_MAX_GLOBAL) { grec.lockedUntil = now + LOGIN_GLOBAL_LOCKOUT_MS; grec.fails = 0; }
  LOGIN_GLOBAL.set(uk, grec);
  if (LOGIN_LOCKS.size > AUTH_MAP_CAP) capMap(LOGIN_LOCKS);
  if (LOGIN_GLOBAL.size > AUTH_MAP_CAP) capMap(LOGIN_GLOBAL);
}

function recordLoginSuccess(username, ip) {
  const uk = String(username || "").toLowerCase();
  LOGIN_LOCKS.delete(uk + "|" + (ip || "unknown"));
  LOGIN_GLOBAL.delete(uk);
}

function validateUsername(u) {
  return typeof u === "string" && /^[a-zA-Z0-9_]{3,24}$/.test(u.trim());
}
// أسماء محجوزة (P7 — أسبوع 2): حسابات الزوار التجريبية تُدار خادمياً فقط —
// لا يجوز لأحد تسجيلها يدوياً فيتظلل مسار التناوب والمسح (الرد 409 نفسه
// كـ«username taken» بلا كشف سبب خاص).
const RESERVED_USERNAMES = new Set(["demo", "demo1", "demo2", "demo3"]);
function validatePassword(p) {
  return typeof p === "string" && p.length >= 6 && p.length <= 72;
}
const { validateP256PublicKey } = require("./keys");
const validatePublicKey = validateP256PublicKey;

function signToken(user, sid) {
  // ver = token_version: يُرفع عند تغيير كلمة المرور أو «خروج من كل الأجهزة»
  // فيموت كل توكن صدر قبل ذلك (authRequired يرفض أي ver قديم) — إبطال جلسات
  // فوري بلا قائمة revocation (نمط إدارة الجلسات في Signal/WhatsApp، P6).
  // sid (أسبوع 4): معرّف الجلسة — طرد جهاز واحد دون قتل البقية.
  const ver = user.token_version ?? 0;
  const claims = { sub: user.id, username: user.username, ver };
  if (sid) claims.sid = sid;
  return jwt.sign(claims, JWT_SECRET, { expiresIn: JWT_EXPIRES, algorithm: "HS256" });
}
function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] }); } catch { return null; }
}
function authRequired(req, res, next) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error: "unauthorized" });
  const p = verifyToken(t);
  if (!p) return res.status(401).json({ error: "unauthorized" });
  const user = db.prepare("SELECT id, username, email, locale, public_key, created_at, token_version, is_demo FROM users WHERE id = ?").get(p.sub);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  // توكن صادر قبل رفع token_version (تغيير مرور/خروج شامل) = ميت — حتى لو
  // توقيعه صحيح، ليعمل تغيير كلمة المرور كإبطال فوري لكل الجلسات الأخرى.
  if ((p.ver ?? 0) !== (user.token_version ?? 0)) return res.status(401).json({ error: "unauthorized" });
  // الجلسات المرئية (أسبوع 4): توكن بـ sid يُرفض إذا سُحبت جلسته — طرد جهاز
  // يعمل فوراً بلا انتظار انتهاء صلاحية التوكن. بلا sid (توكنات ما قبل
  // الأسبوع 4) لا فحص جلسة — توافق رجعي بلا إجبار إعادة دخول.
  if (p.sid) {
    const s = db.prepare("SELECT user_id, revoked_at, last_seen FROM sessions WHERE id = ?").get(String(p.sid));
    if (!s || s.user_id !== user.id || s.revoked_at > 0) return res.status(401).json({ error: "unauthorized" });
    if (s.last_seen < Date.now() - LAST_SEEN_MASK_MS) {
      db.prepare("UPDATE sessions SET last_seen = ? WHERE id = ?").run(Date.now(), String(p.sid));
    }
  }
  req.user = user;
  // /* PATCH:item3-req-auth-claims */ — الادّعاءات المُتحقَّق منها فقط. لا jwt.decode في أي معالج:
  // decode لا يتحقّق من التوقيع، وأي اختلاف بينه وبين authRequired مستقبلاً
  // (cookie/query token) يكشف sid لمستخدم آخر في القائمة.
  req.auth = { sub: p.sub, sid: p.sid || null, ver: p.ver ?? 0 };
  next();
}

router.post("/register", async (req, res) => {
  if (!rateLimit(req.ip)) return res.status(429).json({ error: "too many attempts" });
  const { username, password, publicKey, locale } = req.body || {};
  if (!validateUsername(username)) return res.status(400).json({ error: "bad username" });
  if (!validatePassword(password)) return res.status(400).json({ error: "bad password" });
  if (!validatePublicKey(publicKey)) return res.status(400).json({ error: "public key required" });
  const u = username.trim();
  const exists = db.prepare("SELECT id FROM users WHERE username = ?").get(u);
  if (exists || RESERVED_USERNAMES.has(u.toLowerCase())) return res.status(409).json({ error: "username taken" });
  const hash = await bcrypt.hash(password, 10);
  const info = db.prepare("INSERT INTO users (username, password_hash, public_key, locale, created_at) VALUES (?, ?, ?, ?, ?)").run(u, hash, publicKey, locale || "ar", Date.now());
  const user = db.prepare("SELECT id, username, locale, public_key, created_at, token_version FROM users WHERE id = ?").get(info.lastInsertRowid);
  const device = validateDevice(req.body?.device) || coarseDevice(req.headers["user-agent"]);
  res.json({ token: signToken(user, createSession(user.id, device)), user });
});

router.post("/login", async (req, res) => {
  if (!rateLimit(req.ip)) return res.status(429).json({ error: "too many attempts" });
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "invalid payload" });
  // قفل الحساب (P6): يُفحص قبل أي استعلام — والمؤقت يُعاد للـ 429 حتى لا يساعد
  // المهاجم على تقدير متى ينتهي القفل بدقة.
  const lock = loginLocked(username, req.ip);
  if (lock.locked) return res.status(429).json({ error: "account locked", retry_after_ms: lock.retry_after_ms });
  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username.trim());
  if (!row) return res.status(401).json({ error: "wrong credentials" });
  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) { recordLoginFail(username, req.ip); return res.status(401).json({ error: "wrong credentials" }); }
  recordLoginSuccess(username, req.ip);
  const user = { id: row.id, username: row.username, locale: row.locale, public_key: row.public_key, created_at: row.created_at, token_version: row.token_version ?? 0, is_demo: !!row.is_demo };
  const device = validateDevice(req.body?.device) || coarseDevice(req.headers["user-agent"]);
  res.json({ token: signToken(user, createSession(user.id, device)), user });
});

// قائمة الأجهزة/الجلسات الحية (أسبوع 4 — نمط Signal «Linked devices»):
// الجلسة الحالية بعلامة current (مقارنة sid التوكن بعد التحقق في authRequired)
router.get("/sessions", authRequired, (req, res) => {
  const curSid = (req.auth && req.auth.sid) || null; // /* PATCH:item3-req-auth-claims */
  const rows = db.prepare("SELECT id, device, created_at, last_seen FROM sessions WHERE user_id = ? AND revoked_at = 0 ORDER BY last_seen DESC").all(req.user.id);
  res.json({ sessions: rows.map(s => ({ id: s.id, device: s.device, created_at: s.created_at, last_seen: s.last_seen, current: s.id === curSid })) });
});

// طرد جهاز واحد (نمط Signal «Sign out from this device»): سحب sid واحد —
// توكنه يموت فوراً في authRequired والبقية تكمل. طرد الجلسة الحالية = خروج.
router.delete("/sessions/:sid", authRequired, (req, res) => {
  const sid = String(req.params.sid || "");
  if (!/^[a-f0-9]{48}$/.test(sid)) return res.status(400).json({ error: "bad session id" });
  const row = db.prepare("SELECT id, user_id, revoked_at FROM sessions WHERE id = ?").get(sid);
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: "not found" });
  if (row.revoked_at > 0) return res.status(404).json({ error: "not found" });
  db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), sid);
  res.json({ ok: true, revoked: sid, current: sid === ((req.auth && req.auth.sid) || null) });
});

// خروج من كل الأجهزة (P6 — نمط Signal/WhatsApp): رفع token_version يموت به
// كل توكن قائم فوراً؛ الجلسة الحالية تحتاج توكناً جديداً بعد النداء فتعيد
// الدخول. عمداً بلا حذف أجهزة/بيانات — إبطال توكنات فقط.
router.post("/logout-all", authRequired, (req, res) => {
  db.prepare("UPDATE users SET token_version = token_version + 1 WHERE id = ?").run(req.user.id);
  revokeAllSessions(req.user.id); // القائمة المرئية تُفرغ أيضاً (أسبوع 4)
  res.json({ ok: true });
});

router.get("/me", authRequired, (req, res) => res.json({ user: req.user }));

router.get("/users/:username", authRequired, (req, res) => {
  const u = db.prepare("SELECT id, username, public_key FROM users WHERE username = ?").get(req.params.username);
  if (!u) return res.status(404).json({ error: "not found" });
  res.json({ user: u });
});

router.post("/update-public-key", authRequired, (req, res) => {
  const { publicKey } = req.body || {};
  if (!validatePublicKey(publicKey)) return res.status(400).json({ error: "invalid public key" });
  db.prepare("UPDATE users SET public_key = ? WHERE id = ?").run(publicKey, req.user.id);
  res.json({ ok: true });
});

router.post("/change-password", authRequired, async (req, res) => {
  // حسابات الزوار التجريبية (P7) بلا كلمات مرور يملكها أحد — كلمتها العشوائية
  // خادمية فقط، وتغييرها يكسر تجديد المسبح — فالحرس قبل أي تحقق آخر.
  if (req.user.is_demo) return res.status(403).json({ error: "demo account" });
  const { oldPassword, newPassword } = req.body || {};
  if (typeof oldPassword !== "string" || typeof newPassword !== "string") return res.status(400).json({ error: "invalid payload" });
  if (newPassword.length < 6 || newPassword.length > 72) return res.status(400).json({ error: "password must be 6-72 chars" });
  const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id);
  const ok = await bcrypt.compare(oldPassword, row.password_hash);
  if (!ok) return res.status(401).json({ error: "wrong password" });
  const hash = await bcrypt.hash(newPassword, 10);
  // تغيير كلمة المرور = إبطال فوري لكل الجلسات الأخرى (P6): رفع token_version
  // يجعل كل توكن سابق ميتاً — إن غيّر المستخدم مروره بعد اختراق مشتبه فلا
  // تبقى جلسة المهاجم حية. الجلسة الحالية تعمل حتى نهاية هذا الطلب فقط؛
  // العميل يعيد الدخول بالكلمة الجديدة.
  db.prepare("UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?").run(hash, req.user.id);
  revokeAllSessions(req.user.id); // القائمة المرئية تُفرغ أيضاً (أسبوع 4)
  res.json({ ok: true });
});

// Key Backup
router.post("/key-backup", authRequired, (req, res) => {
  const { ciphertext, iv, salt, iterations } = req.body || {};
  if (typeof ciphertext !== "string" || typeof iv !== "string" || typeof salt !== "string") return res.status(400).json({ error: "invalid payload" });
  if (!Number.isInteger(iterations) || iterations < 100000) return res.status(400).json({ error: "iterations too low" });
  db.prepare(`INSERT INTO key_backups (user_id, ciphertext, iv, salt, iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET ciphertext=excluded.ciphertext, iv=excluded.iv, salt=excluded.salt, iterations=excluded.iterations, created_at=excluded.created_at`)
    .run(req.user.id, ciphertext, iv, salt, iterations, Date.now());
  res.json({ ok: true });
});

router.get("/key-backup", authRequired, (req, res) => {
  const row = db.prepare("SELECT ciphertext, iv, salt, iterations, created_at FROM key_backups WHERE user_id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "no backup" });
  res.json(row);
});

router.delete("/key-backup", authRequired, (req, res) => {
  db.prepare("DELETE FROM key_backups WHERE user_id = ?").run(req.user.id);
  res.json({ ok: true });
});

module.exports = { router, verifyToken, JWT_SECRET, authRequired, loginLocked, recordLoginFail, recordLoginSuccess, LOGIN_LOCKOUT_MS, LOGIN_MAX_FAILS, signToken, RESERVED_USERNAMES, createSession, revokeAllSessions, generateSid, coarseDevice, validateDevice, SESSIONS_CAP, LAST_SEEN_MASK_MS, RATE_MAX, AUTH_MAP_CAP, RATE, LOGIN_LOCKS, LOGIN_GLOBAL, capMap };
