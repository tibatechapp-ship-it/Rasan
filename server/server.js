const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const { Server } = require("socket.io");
const { db, DATA_DIR, UPLOAD_DIR } = require("./db");
const { router: authRouter, verifyToken, authRequired, signToken, JWT_SECRET } = require("./auth");
const security = require("./security");
const push = require("./push");
const notifications = require("./notifications");
// مسح الذعر + وضع الإضطرار (P2 #11 — نمط Briar): حذف الحساب وكل أثره عن بُعد
const panic = require("./panic");
// أدوات الإشراف (درس FireChat في بحث الميزات §6): حظر/ترقية/تثبيت/حذف رسائل
const moderation = require("./moderation");
// المكالمات الجماعية (WebRTC mesh — يكمل P1: مكالمات المجموعات متعددة الأطراف)
const groupcalls = require("./groupcalls");
const { createCallPairs } = require("./callpairs");
// بوابة LoRa الاختيارية (P2 #10 — نمط Meshtastic): معطلة بلا LORA_MQTT_URL
const loraGateway = require("./lora-gateway");
// صلة (sila) — مساحة الـ Mesh المحلية المنفصلة (بلا DB ولا مصادقة؛ راجع server/sila-mesh.js)
const silaMesh = require("./sila-mesh");
// التفاعلات والحظر والردود (P4 — بحث الميزات): إيموجي/حظر/ردود
const interactions = require("./interactions");
// خصوصية المحادثة (P6 — مراجعة المنافسين): مؤقت متلاشية للمحادثة + طلبات الرسائل
const privacy = require("./privacy");
// المسح الدوري للرسائل المتلاشية (P6 — إصلاح: المؤقتات تموت بإعادة التشغيل)
const ephemeral = require("./ephemeral");
// صفحة التجربة العامة (P7 — أسبوع 2 من خارطة المنتَجة): حسابات زوار + مسح دوري
const demo = require("./demo");
// بنية MLS (أسبوع 3 من خارطة المنتَجة — روح RFC 9420): إبوكات + أغلفة إفيمرالية
const groupKeys = require("./group_keys");
const f5 = require("./f5");
const { createAgentXRouter } = require("./agentx");

const app = express();
const server = http.createServer(app);
// ORIGIN (مراجعة المنافسين §6): تقييد مصدر مقابس Socket.IO عند الحاجة بدل "*" —
// الخدمة المخدمة من نفس الأصل لا تحتاج شيئاً؛ القيمة الافتراضية كما كانت بلا كسر
const IO_ORIGIN = process.env.ORIGIN || "*";
const io = new Server(server, { cors: { origin: IO_ORIGIN }, maxHttpBufferSize: 1e6, pingTimeout: 30000 });

// F4 (zero-metadata): إزاحة زمنية عشوائية ±5 أيام. العمود `time` (وما يُبثّ منه)
// وقت «خارجي» مُزاح كي لا تكشف قاعدة البيانات — أو نسخة مسروقة منها — توقيت
// الإرسال الفعلي. الوقت الحقيقي يُرسل مشفّراً داخل الحمولة (envelope) ويُحفظ في
// `messages.real_time` لمسح رسائل المتلاشية وحدها. الترتيب بين الأجهزة يعيده
// العميل بـreal_ts، والترقيم يعتمد (time, msg_num, id) بلا مسح كامل.
const OUTER_JITTER_MS = 5 * 24 * 60 * 60 * 1000;
function shiftOuterTime(realMs) {
  const shifted = Math.round(realMs + (Math.random() * 2 - 1) * OUTER_JITTER_MS);
  return shifted > 0 ? shifted : 1;
}

/* PATCH:item1-trust-proxy */
// trust proxy: عدد الوثوقيّات (hops) قبل التطبيق — لا true. القيمة true تعني
// ثقة بكل X-Forwarded-For بما فيها ما يرسله العميل، فيختار المهاجم req.ip
// وبالتالي يتجاوز rateLimit()/loginLocked(). الرقم الصريح يعتمد فقط آخر N
// عناوين من اليمين (وكلها من وكلائنا). Render = 1، CDN+LB = 2.
const TRUST_PROXY_HOPS = (() => {
  const raw = process.env.TRUST_PROXY_HOPS;
  if (raw === undefined || raw === "") return 1;
  if (!/^[0-9]+$/.test(String(raw).trim())) throw new Error("TRUST_PROXY_HOPS must be a non-negative integer");
  return Number(String(raw).trim());
})();
app.set("trust proxy", TRUST_PROXY_HOPS);
app.use(security.securityHeaders);
/* PATCH:itemD2-https-mount */
app.use(security.requireHttps);
app.use(security.requireJson);
// F5: مظاريف device_sync (حتى 70KB) ونسخ device_backups (حتى 1.4MB) تتجاوز
// حد 64kb العام. نرفع الحد لهذين المسارين فقط قبل المحلّل العام — express
// يتخطّى الجسم المُحلَّل مسبقاً (req._body) فلا يُعاد تحليله ولا يتضاعف الحد.
app.use(["/api/devices", "/api/backup"], express.json({ limit: "2mb" }));
app.use(express.json({ limit: "64kb" }));
app.use(express.static(path.join(__dirname, "..", "web"), { maxAge: "1h" }));
// عميل صلة الثابت على /sila — نموذج أولي مستقل بلا بناء (Vite غير مطلوب هنا)
app.use("/sila", express.static(path.join(__dirname, "..", "sila"), { maxAge: "1h", dotfiles: "ignore" }));

app.use("/api/auth/login", security.authLimiter);
app.use("/api/auth/register", security.authLimiter);
app.use("/api/", security.apiLimiter);
app.use("/api/attachments", security.uploadLimiter);
app.use("/api/auth", authRouter);
app.use("/api", notifications.createRouter({ authRequired }));
app.use("/api", panic.createRouter({ authRequired, io }));
app.use("/api", moderation.createRouter({ authRequired, io }));
app.use("/api", interactions.createRouter({ authRequired, io }));
app.use("/api", privacy.createRouter({ authRequired, io })); // P6: ttl + accept/decline
app.use("/api", demo.createRouter({ signToken, io })); // P7: جلسة الزائر + حالة الصفحة
app.use("/api", f5.createRouter({ authRequired })); // F5: أجهزة متعددة + UnifiedPush + نسخة مشفّرة
app.use("/api", groupKeys.createRouter({ authRequired, io })); // أسبوع 3: إبوكات مفاتيح المجموعة المستوحاة من MLS (ليست RFC 9420) + الأغلفة الإفيمرالية
// AgentX: consent-gated handoff. Disabled unless RASAN_AGENTX_ENABLED=true.
// Stage B: per-message consent token (minted by /api/assistant/consent, consumed
// by /api/assistant/respond). Scope is server-owned: read from conversation_ai
// only — a client-supplied tenant/business is never accepted as authority.
// No row / enabled!=1 ⇒ resolveAssistantScope returns null ⇒ 403 (fail-closed).
function resolveAssistantScope({ db, conversation }) {
  const row = db.prepare(
    "SELECT tenant_id, business_id, assistant_id, enabled FROM conversation_ai WHERE conversation_id = ?"
  ).get(conversation.id);
  if (!row || Number(row.enabled) !== 1) return null;
  return { tenantId: row.tenant_id, businessId: row.business_id, assistantId: row.assistant_id };
}
app.use("/api", createAgentXRouter({ authRequired, db, jwtSecret: JWT_SECRET, resolveAssistantScope }));

const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 30 * 1024 * 1024 } });

push.init();
silaMesh.init(io); // مساحة /sila على Socket.IO — نقل حقيقي بين الأجهزة لصلة
// بوابة LoRa (Meshtastic MQTT) — معطلة ما لم تُضبط LORA_MQTT_URL؛ انقطاعها
// لا يؤثر إطلاقاً على صلة أو رسن (فشل هادئ بطبيعته).
loraGateway.init(io, silaMesh);

// P6 — مسح المتلاشية عند الإقلاع: أي رسالة تجاوزت مؤقتها أثناء التوقف تُمحى
// فوراً قبل استقبال أي اتصال (الوعد يعود ساريًا حتى بعد انقطاع طويل).
ephemeral.sweepEphemeral({ io });
// P7 — التجربة العامة عند الإقلاع: زرع حسابات الزوار + مسح قسري (بيانات
// الزوار لا تعبر حداً لإقلاع الخادم — «امسح» وعد بلا استثناء، والسحابة
// المؤقتة على Render تعيد التشغيل كثيراً فتخرج نظيفة دائماً).
if (demo.demoEnabled()) {
  demo.ensureDemoAccounts();
  demo.sweepDemo({ io, force: true });
}

// Deployment identity. Render exports the commit it is serving, so a post-deploy
// check can prove that the LIVE process runs the code which just landed — a 200
// from a stale container proves nothing about the deploy.
const COMMIT = (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || "").slice(0, 7);
const VERSION = require("./package.json").version;

app.get("/health", (_q, res) =>
  res.json({ ok: true, uptime: process.uptime(), version: VERSION, commit: COMMIT })
);
// صفحة التجربة العامة (P7 — أسبوع 2): /demo صريح لأن express.static لا يقدّم
// demo.html للـURL بلا امتداد — والرابط القصير جزء من الوعد («افتح» بنقرة).
app.get("/demo", (_req, res) =>
  res.sendFile(path.join(__dirname, "..", "web", "demo.html"))
);
app.get("/api/stats", (req, res) => {
  const key = req.query.key;
  if (key !== process.env.STATS_KEY) return res.status(403).json({ error: "forbidden" });
  const users = db.prepare("SELECT COUNT(*) c FROM users").get().c;
  const convs = db.prepare("SELECT COUNT(*) c FROM conversations").get().c;
  const msgs = db.prepare("SELECT COUNT(*) c FROM messages").get().c;
  const last24h = db.prepare("SELECT COUNT(*) c FROM messages WHERE time > ?").get(Date.now() - 86400000).c;
  res.json({ users, convs, msgs, last24h });
});

// ===== Socket.IO auth =====
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error("unauthorized"));
  const p = verifyToken(token);
  if (!p) return next(new Error("unauthorized"));
  const user = db.prepare("SELECT id, username, public_key FROM users WHERE id = ?").get(p.sub);
  if (!user) return next(new Error("unauthorized"));
  socket.user = user;
  socket._msgCount = 0;
  socket._msgWindow = Date.now();
  next();
});

const presence = new Map();
function broadcastPresence(userId, online) {
  const convs = db.prepare("SELECT conversation_id FROM conversation_members WHERE user_id = ?").all(userId);
  for (const c of convs) io.to("conv:" + c.conversation_id).emit("presence", { userId, online });
}

function checkSocketRate(socket) {
  const now = Date.now();
  if (now - socket._msgWindow > 10000) { socket._msgWindow = now; socket._msgCount = 0; }
  socket._msgCount++;
  if (socket._msgCount > 20) { socket.emit("message:rejected", { reason: "rate_limit" }); return false; }
  return true;
}

io.on("connection", (socket) => {
  const uid = socket.user.id;
  if (!presence.has(uid)) presence.set(uid, new Set());
  presence.get(uid).add(socket.id);
  broadcastPresence(uid, true);

  const convs = db.prepare("SELECT conversation_id FROM conversation_members WHERE user_id = ?").all(uid);
  for (const c of convs) socket.join("conv:" + c.conversation_id);

  socket.on("join", ({ conversationId }) => {
    const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(conversationId, uid);
    if (m) socket.join("conv:" + conversationId);
  });

  socket.on("message", (payload) => {
    if (!checkSocketRate(socket)) return;
    const { conversationId, ciphertext, iv, nonce, type, ephemeral_ttl, key_version, attachmentId, clientId, ratchetPub, msgNum, pn, x3dhHdr } = payload || {};
    if (!conversationId || !ciphertext || !iv) return;
    // F4 (reconnect hardening): كل رفض يحمل clientId حين يرسله العميل، فيزيل
    // العميل العنصر الفاشل من طابوره بدقة بدل إعادة إرساله عند كل اتصال أو
    // إسقاط رسائل محادثة كاملة لا علاقة لها بالرفض. clientId نصّ قصير فقط.
    const rejCid = typeof clientId === "string" && clientId.length <= 64 ? clientId : undefined;
    // الصيغة `reject({ reason: ... })` تُبقي الرسالة قابلة للتدقيق النصي في
    // الاختبارات، وتضيف clientId تلقائياً لكل رفض.
    const reject = (extra) => socket.emit("message:rejected", { conversationId, ...(rejCid ? { clientId: rejCid } : {}), ...extra });
    // nonce (إصلاح مراجعة E2EE): 32 حرفاً hex يربطه العميل كـAAD. إن أُرسل
    // فيجب أن يكون سليماً — قيمة مشوّهة تعني عميلاً معطوباً لا رسالة تُقبل.
    // غيابه مسموح (عملاء أقدم) لكن الرسائل الجديدة من الويب تحمله دائماً.
    if (nonce != null && !/^[0-9a-f]{32}$/.test(String(nonce))) {
      reject({ reason: "bad_nonce" });
      return;
    }
    // F1 (T11): الجهاز + العدّاد. senderDevice معرّف يولّده العميل مرة واحدة
    // ويحفظه محلياً (d + 32 حرفاً hex)، والعدّاد يبدأ من 1 ويتزايد 1 لكل رسالة
    // من ذلك الجهاز في تلك المحادثة. غيابهما مسموح (عملاء أقدم) لكن العميل
    // الحديث يرسلهما دائماً، وكل ما يُرسل منهما يُتحقق منه صراحةً.
    const seqDevice = payload.senderDevice;
    const seqCounter = payload.counter;
    const hasSeq = seqDevice != null || seqCounter != null;
    if (hasSeq && (typeof seqDevice !== "string" || !/^d[0-9a-f]{16,62}$/.test(seqDevice) || !Number.isInteger(seqCounter) || seqCounter < 1 || seqCounter > 4294967295)) {
      reject({ reason: "bad_counter", expected: null, got: Number.isInteger(seqCounter) ? seqCounter : null });
      return;
    }
    // F2 (T3: forward secrecy): رأس الـratchet. ratchetPub = مفتاح ECDH علني
    // (raw P-256 = 44 حرف base64) لسلسلة المرسل، msgNum = رقم الرسالة داخل
    // السلسلة. إعادة استخدام msgNum تعني إعادة استخدام مفتاح رسالة (كسر FS
    // ونفس المفتاح لرسالتين) — لذلك يُرفض صراحةً ولا يُقبل إلا مع seq كامل
    // (الجهاز هو حدّ السلسلة). pn = طول السلسلة السابقة، x3dhHdr = رأس
    // المصافحة (مفاتيح علنية فقط) يُبثّ حتى يبني الطرف الآخر نفس الجلسة.
    const hasRatchet = ratchetPub != null || msgNum != null || pn != null || x3dhHdr != null;
    if (hasRatchet) {
      if (!hasSeq) {
        reject({ reason: "ratchet_requires_device" });
        return;
      }
      if (typeof ratchetPub !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(ratchetPub) || !Number.isInteger(msgNum) || msgNum < 0 || msgNum > 4294967295) {
        reject({ reason: "bad_ratchet", expected: null, got: Number.isInteger(msgNum) ? msgNum : null });
        return;
      }
      if (pn != null && (!Number.isInteger(pn) || pn < 0 || pn > 4294967295)) {
        reject({ reason: "bad_ratchet_pn" });
        return;
      }
      if (x3dhHdr != null && (typeof x3dhHdr !== "string" || x3dhHdr.length > 4096)) {
        reject({ reason: "bad_x3dh_hdr" });
        return;
      }
    }

    const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(conversationId, uid);
    if (!m) return;

    const conv = db.prepare("SELECT type, current_key_version, ttl_seconds, dm_accepted, owner_id FROM conversations WHERE id = ?").get(conversationId);
    if (!conv) return;

    // طلبات الرسائل (P6 — نمط WhatsApp): الردّ على طلبٍ يقبله تلقائياً — صاحب
    // الطلب (المدعو) يرسل فيصير البدء مقبولاً ويُبث conv:accepted للغرفة.
    // قيمة wasPending تُسجل قبل التحديث لقمع الدفع لاحقاً (بلا إشعارات مزعجة
    // في الطلبات غير المقبولة — عقد الأمان الأساسي لهذه الميزة).
    const wasPending = conv.type === "dm" && !conv.dm_accepted;
    if (wasPending) {
      db.prepare("UPDATE conversations SET dm_accepted = 1 WHERE id = ?").run(conversationId);
      io.to("conv:" + conversationId).emit("conv:accepted", { conversationId, by: uid });
    }

    // بوابة الحظر في رسائل DM القائمة (P4): حجب ثنائي الاتجاه يصمت المحادثة
    // القائمة كذلك — الرفض بعقد صريح يعرضه العميل (نمط WhatsApp/Telegram).
    if (conv.type === "dm") {
      const other = db.prepare("SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?").get(conversationId, uid);
      if (other && interactions.isBlockedBetween(uid, other.user_id)) {
        reject({ reason: "blocked" });
        return;
      }
    }

    // الردود (P4): مرجع معرّف فقط — النص المقتبس داخل ciphertext العميل (E2EE).
    // التحقق: الهدف موجود في نفس المحادثة وغير محذوف — وإلا رفض صريح.
    let replyTo = null;
    if (payload && payload.replyTo != null) {
      replyTo = Number(payload.replyTo);
      if (!Number.isInteger(replyTo)) return;
      const target = db.prepare("SELECT id, conversation_id, deleted FROM messages WHERE id = ?").get(replyTo);
      if (!target || target.conversation_id !== conversationId || target.deleted) {
        reject({ reason: "reply_invalid" });
        return;
      }
    }

    // القنوات للقراءة فقط (أدوات الإشراف — درس FireChat): النشر للمشرفين
    // والمالك حصرًا؛ الأعضاء يستقبلون ويقرأون. الرفض بعقد صريح يعرفه العميل.
    if (conv.type === "channel") {
      const role = db.prepare("SELECT role FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(conversationId, uid)?.role;
      if (!role || !["owner", "admin"].includes(role)) {
        reject({ reason: "channel_readonly" });
        return;
      }
    }

    if (conv.type !== "dm") {
      const kv = Number.isInteger(key_version) ? key_version : 1;
      if (kv !== conv.current_key_version) {
        reject({ reason: "key_version_mismatch", expected: conv.current_key_version, got: kv });
        return;
      }
    }

    if (attachmentId) {
      const att = db.prepare("SELECT conversation_id, uploader_id FROM attachments WHERE id = ?").get(attachmentId);
      if (!att || att.conversation_id !== conversationId || att.uploader_id !== uid) {
        reject({ reason: "bad_attachment" });
        return;
      }
    }

    const realTime = Date.now();
    // F4: ما يُخزَّن/يُبثّ في `time` هو الوقت الخارجي المُزاح، لا الفعلي.
    const time = shiftOuterTime(realTime);
    // F1: فتحة تسلسل مشغولة = إما إعادة محاولة لنفس الرسالة (نفس nonce) فتُقرّ
    // بالصف الأصلي، أو تصادم حقيقي (عميل أُعيد ضبطه / رسالة أُعيد ترتيبها) —
    // يُرفض صراحةً مع الرقم المتوقع كي يعيد العميل المزامنة بدل الكتابة العمياء.
    if (hasSeq) {
      const slot = db.prepare("SELECT id, time, sender_id, nonce FROM messages WHERE conversation_id = ? AND sender_device = ? AND counter = ?").get(conversationId, seqDevice, seqCounter);
      if (slot) {
        if (slot.sender_id === uid && nonce && slot.nonce === nonce && typeof clientId === "string" && clientId.length > 0 && clientId.length <= 64) {
          socket.emit("message:ack", { clientId, id: slot.id, time: slot.time, duplicate: true });
        } else {
          const max = db.prepare("SELECT MAX(counter) AS mx FROM messages WHERE conversation_id = ? AND sender_device = ?").get(conversationId, seqDevice);
          reject({ reason: "bad_counter", expected: (max?.mx || 0) + 1, got: seqCounter });
        }
        return;
      }
    }
    // F2: فتحة msgNum مشغولة — نفس الرسالة (نفس nonce) تُقرّ بالصف الأصلي،
    // وأي إعادة استخدام أخرى لرقم رسالة تُرفض: لا يُسمح بسلسلتين متشعبتين
    // من نفس الجهاز (يكسر ترتيب/سرية المفاتيح).
    if (hasRatchet) {
      const rslot = db.prepare("SELECT id, time, sender_id, nonce FROM messages WHERE conversation_id = ? AND sender_device = ? AND msg_num = ?").get(conversationId, seqDevice, msgNum);
      if (rslot) {
        if (rslot.sender_id === uid && nonce && rslot.nonce === nonce && typeof clientId === "string" && clientId.length > 0 && clientId.length <= 64) {
          socket.emit("message:ack", { clientId, id: rslot.id, time: rslot.time, duplicate: true });
        } else {
          const mx = db.prepare("SELECT MAX(msg_num) AS mx FROM messages WHERE conversation_id = ? AND sender_device = ?").get(conversationId, seqDevice);
          reject({ reason: "bad_msg_num", expected: (mx?.mx ?? -1) + 1, got: msgNum });
        }
        return;
      }
    }
    // المؤقت الفعّال (P6 — نمط Signal): مدة المرسل الصريحة (>0) تتفوق، وإلا
    // ترث الرسالة مؤقت المحادثة الافتراضي (conv.ttl_seconds) — فمثلاً محادثة
    // ضبطت على «يوم» تجعل كل رسالة جديدة تختفي بعد يوم دون فعل من المرسل.
    const senderTtl = Number.isInteger(ephemeral_ttl) && ephemeral_ttl > 0 ? ephemeral_ttl : 0;
    const effTtl = senderTtl || (Number.isInteger(conv.ttl_seconds) && conv.ttl_seconds > 0 ? conv.ttl_seconds : 0);
    // F4 (إخفاء النوع): الخادم يخزّن/يبثّ "text" دائماً — النوع الحقيقي مشفّر
    // داخل المظروف ويُبنى منه AAD v4. اعتماد عميل يعلن v4 لا يوسّع سطح الثقة:
    // v4 لا يُقبل إلا مع ratchet + seq كاملين (وإلا يبقى v3/v2).
    const declaredAad = Number(payload?.aadVersion);
    // F4: v4 = نفس ربط v2/v3 لكن بنوع مخفي (type:sealed). الخادم يقبله فقط
    // حين يكتمل ربط الهوية (جهاز + عدّاد) — لا يوسّع سطح الثقة.
    const aadVersion = hasSeq
/* PATCH:v1v2-deprecation-gate */
    // سياسة إهلاك v1/v2: افتراضياً 1 (لا تغيير). المشغّل يرفع MIN_AAD_VERSION=3
    // بعد نافذة ترحيل لرفض الرسائل القديمة بلا forward secrecy.
    const MIN_AAD_VERSION = Number(process.env.MIN_AAD_VERSION) || 1;
    if (aadVersion < MIN_AAD_VERSION) {
      return reject({ reason: "aad_version_deprecated", aadVersion, min: MIN_AAD_VERSION });
    }
      ? (declaredAad === 4 ? 4 : hasRatchet ? 3 : 2)
      : 1;
    const storedType = "text";
    let info;
    try {
      info = db.prepare("INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, ephemeral_ttl, time, real_time, key_version, attachment_id, reply_to_id, nonce, sender_device, counter, aad_version, ratchet_pub, msg_num, pn, x3dh_hdr) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(conversationId, uid, storedType, ciphertext, iv, effTtl, time, realTime, key_version || 1, attachmentId || null, replyTo, nonce || null, hasSeq ? seqDevice : null, hasSeq ? seqCounter : null, aadVersion, hasRatchet ? ratchetPub : null, hasRatchet ? msgNum : null, hasRatchet && pn != null ? pn : null, hasRatchet && x3dhHdr != null ? x3dhHdr : null);
    } catch (e) {
      // إعادة إرسال نفس nonce (إعادة محاولة بعد انقطاع): الصف موجود — أرسل
      // إقراراً بالصف الأصلي بدل رسالة مكررة. أي خطأ آخر يُرفع كما هو.
      if (!String(e.message).includes("UNIQUE constraint failed")) throw e;
      const dup = db.prepare("SELECT id, time FROM messages WHERE conversation_id = ? AND sender_id = ? AND nonce = ?").get(conversationId, uid, nonce);
      if (dup && typeof clientId === "string" && clientId.length > 0 && clientId.length <= 64) {
        socket.emit("message:ack", { clientId, id: dup.id, time: dup.time, duplicate: true });
      }
      return;
    }
    const msg = { id: info.lastInsertRowid, conversationId, senderId: uid, senderName: socket.user.username, type: storedType, ciphertext, iv, nonce: nonce || null, time, ephemeral_ttl: effTtl, key_version: key_version || 1, attachmentId: attachmentId || null, replyTo, senderDevice: hasSeq ? seqDevice : null, counter: hasSeq ? seqCounter : null, aadVersion, ratchetPub: hasRatchet ? ratchetPub : null, msgNum: hasRatchet ? msgNum : null, pn: hasRatchet && pn != null ? pn : null, x3dhHdr: hasRatchet && x3dhHdr != null ? x3dhHdr : null };
    // clientId: معرّف يوضعه العميل لرسائل طابور الأوفلاين (≤ 64 حرفاً) — يمرّ
    // مع البث كي يستبدل العميل نسخته المتفائلة بالنسخة الرسمية دون تكرار.
    if (typeof clientId === "string" && clientId.length > 0 && clientId.length <= 64) {
      msg.clientId = clientId;
    }
    io.to("conv:" + conversationId).emit("message", msg);
    // إقرار للمرسل: الرسالة حُفظت على الخادم وأُرسلت للغرفة (مؤشر ✓ في الواجهة).
    if (msg.clientId) socket.emit("message:ack", { clientId: msg.clientId, id: msg.id, time });

    // Push for offline members
    const members = db.prepare("SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?").all(conversationId, uid);
    const onlineIds = new Set();
    for (const [sid, sock] of io.sockets.sockets) {
      if (sock.user && members.some((m) => m.user_id === sock.user.id)) onlineIds.add(sock.user.id);
    }
    for (const mm of members) {
      if (onlineIds.has(mm.user_id)) continue;
      // طلبات الرسائل (P6): بلا إشعارات دفع للطلب غير المقبول — يصله لما
      // يفتح التطبيق ويجده في قسم الطلبات (نفس عقد WhatsApp/Signal: طلبات
      // لا إشعارات، لئلا يصير بدء محادثات من غرباء قناة إزعاج).
      if (wasPending) continue;
      if (!notifications.canPush(mm.user_id, "new_message")) continue; // تفضيلات المستخدم (تشغيل/إيقاف)
      push.sendToUser(mm.user_id, notifications.buildNotificationPayload("new_message", { conversationId, messageId: msg.id }));
    }

    if (effTtl > 0) {
      setTimeout(() => {
        db.prepare("DELETE FROM messages WHERE id = ?").run(msg.id);
        io.to("conv:" + conversationId).emit("message:deleted", { id: msg.id });
        if (msg.attachmentId) {
          const p = path.join(UPLOAD_DIR, msg.attachmentId + ".bin");
          if (fs.existsSync(p)) fs.unlinkSync(p);
          db.prepare("DELETE FROM attachments WHERE id = ?").run(msg.attachmentId);
        }
      }, effTtl * 1000);
    }
  });

  socket.on("typing", ({ conversationId, isTyping }) => {
    socket.to("conv:" + conversationId).emit("typing", { conversationId, userId: uid, name: socket.user.username, isTyping: !!isTyping });
  });

  socket.on("read", ({ conversationId, messageId }) => {
    db.prepare("UPDATE conversation_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ?").run(messageId, conversationId, uid);
    socket.to("conv:" + conversationId).emit("read", { conversationId, userId: uid, messageId });
  });

  socket.on("message:delete", ({ messageId }) => {
    if (!Number.isInteger(messageId)) return;
    const row = db.prepare("SELECT conversation_id, sender_id FROM messages WHERE id = ?").get(messageId);
    if (!row || row.sender_id !== uid) { socket.emit("message:rejected", { reason: "not_owner" }); return; }
    const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(row.conversation_id, uid);
    if (!m) return;
    db.prepare("DELETE FROM messages WHERE id = ?").run(messageId);
    io.to("conv:" + row.conversation_id).emit("message:deleted", { id: messageId });
  });

  socket.on("message:edit", ({ messageId, ciphertext, iv, nonce, ratchetPub, msgNum, pn }) => {
    if (!Number.isInteger(messageId) || !ciphertext || !iv) return;
    const row = db.prepare("SELECT conversation_id, sender_id, type, nonce, sender_device, counter, aad_version, ratchet_pub, msg_num, pn FROM messages WHERE id = ?").get(messageId);
    if (!row || row.sender_id !== uid) { socket.emit("message:rejected", { reason: "not_owner" }); return; }
    if (row.type === "file") { socket.emit("message:rejected", { reason: "cannot_edit_file" }); return; }
    const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(row.conversation_id, uid);
    if (!m) return;
    const now = Date.now();
    // F2: رسالة ratchet لا يمكن إعادة تشفيرها بمفتاحها القديم (مفتاح الرسالة
    // حُذف بعد أول فك/تشفير — هذا هو معنى forward secrecy). لذلك التعديل على
    // رسالة aad_version=3 يجب أن يحمل رأس ratchet جديداً (مفتاح رسالة جديد
    // ضمن نفس السلسلة) وإلا يُرفض صراحةً — لا نُعيد استخدام مفتاح مستهلك.
    if ((row.aad_version || 1) >= 3) {
      if (typeof ratchetPub !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(ratchetPub) || !Number.isInteger(msgNum) || msgNum < 0 || msgNum > 4294967295 || typeof nonce !== "string" || !/^[0-9a-f]{32}$/.test(nonce)) {
        socket.emit("message:rejected", { conversationId: row.conversation_id, reason: "edit_requires_ratchet_headers" });
        return;
      }
      const clash = db.prepare("SELECT 1 FROM messages WHERE conversation_id = ? AND sender_device = ? AND msg_num = ? AND id != ?").get(row.conversation_id, row.sender_device, msgNum, messageId);
      if (clash) {
        socket.emit("message:rejected", { conversationId: row.conversation_id, reason: "bad_msg_num", expected: null, got: msgNum });
        return;
      }
      const clashNonce = db.prepare("SELECT 1 FROM messages WHERE conversation_id = ? AND sender_id = ? AND nonce = ? AND id != ?").get(row.conversation_id, uid, nonce, messageId);
      if (clashNonce) {
        socket.emit("message:rejected", { conversationId: row.conversation_id, reason: "bad_nonce" });
        return;
      }
      db.prepare("UPDATE messages SET ciphertext = ?, iv = ?, edited_at = ?, nonce = ?, ratchet_pub = ?, msg_num = ?, pn = ? WHERE id = ?").run(ciphertext, iv, now, nonce, ratchetPub, msgNum, Number.isInteger(pn) && pn >= 0 ? pn : row.pn, messageId);
      io.to("conv:" + row.conversation_id).emit("message:edited", { id: messageId, ciphertext, iv, edited_at: now, nonce, senderId: row.sender_id, conversationId: row.conversation_id, type: row.type, senderDevice: row.sender_device || null, counter: row.counter ?? null, aadVersion: row.aad_version || 3, ratchetPub, msgNum, pn: Number.isInteger(pn) && pn >= 0 ? pn : row.pn });
      return;
    }
    db.prepare("UPDATE messages SET ciphertext = ?, iv = ?, edited_at = ? WHERE id = ?").run(ciphertext, iv, now, messageId);
    // nonce/senderId/type/conversationId تُرسل مع التعديل كي يبني المستقبل نفس AAD
    // F1: senderDevice/counter/aadVersion أيضاً — بدونهما يفشل فك AAD v2 بعد التعديل
    io.to("conv:" + row.conversation_id).emit("message:edited", { id: messageId, ciphertext, iv, edited_at: now, nonce: row.nonce || null, senderId: row.sender_id, conversationId: row.conversation_id, type: row.type, senderDevice: row.sender_device || null, counter: row.counter ?? null, aadVersion: row.aad_version || 1 });
  });

  // --- Call signaling (relays only — validation + busy tracking, no storage) ---
  socket._callWindow = Date.now();
  socket._callCount = 0;
  const checkCallRate = () => {
    const now = Date.now();
    if (now - socket._callWindow > CALL_RATE_WINDOW_MS) { socket._callWindow = now; socket._callCount = 0; }
    socket._callCount++;
    return socket._callCount <= CALL_RATE_MAX;
  };

  // عرض مكالمة: كلا الطرفين عضوان في نفس المحادثة، ولا أحد منهما في مكالمة
  socket.on("call:offer", ({ conversationId, toUserId, sealed, salt, video } = {}) => {
    if (!checkCallRate()) return;
    const convId = Number(conversationId);
    if (!Number.isInteger(convId) || !Number.isInteger(toUserId)) return;
    // F6: العرض مظروف مشفّر (c1:iv.ct) — الخادم لا يرى SDP ولا بصمة DTLS
    if (typeof sealed !== "string" || !SEALED_RE.test(sealed) || Buffer.byteLength(sealed, "utf8") > MAX_SIGNAL_BYTES) return;
    if (typeof salt !== "string" || !CALL_SALT_RE.test(salt)) return;
    if (!isMemberOf(convId, uid) || !isMemberOf(convId, toUserId)) {
      socket.emit("call:error", { reason: "forbidden" });
      return;
    }
    if (callBusy.has(uid)) { socket.emit("call:busy", { self: true }); return; } // المتصل نفسه مشغول
    if (callBusy.has(toUserId)) { socket.emit("call:busy", {}); return; }
    const targets = userSockets(toUserId);
    if (!targets.length) { socket.emit("call:unavailable", {}); return; }
    callPairs.set(uid, toUserId, convId);
    for (const target of targets) {
      // fromPub = مفتاح هوية المتصل (عام) كي يشتق المستقبل مفتاح المكالمة؛
      // TOFU عند العميل يكشف أي استبدال من خادم خبيث.
      target.emit("call:offer", { from: uid, fromName: socket.user.username, fromPub: socket.user.public_key || null, conversationId: convId, sealed, salt, video: !!video });
    }
  });

  // قبول: مسموح فقط لمن لديه اقتران مكالمة فعلي مع الطرف
  socket.on("call:answer", ({ toUserId, sealed } = {}) => {
    if (!checkCallRate()) return;
    if (typeof sealed !== "string" || !SEALED_RE.test(sealed) || Buffer.byteLength(sealed, "utf8") > MAX_SIGNAL_BYTES) return;
    const busy = callBusy.get(uid);
    if (!busy || busy.peer !== toUserId) return;
    callPairs.touch(uid, toUserId);
    // F7.1: الإجابة تثبّت الاقتران — مكالمة حيّة لا تنتهي صلاحيتها بمرور TTL
    callPairs.confirm(uid, toUserId);
    for (const target of userSockets(toUserId)) target.emit("call:answer", { from: uid, sealed });
    // F7: أجهزة المستجيب الأخرى تتوقف — وإلا ظلّت ترنّ وتكسر المكالمة بقبول ثانٍ
    for (const target of userSockets(uid)) {
      if (target.id !== socket.id) target.emit("call:end", { from: toUserId, reason: "answered_elsewhere" });
    }
  });

  // مرشحات ICE — صغيرة ومتدفقة؛ تتطلب اقتراناً قائماً كذلك
  socket.on("call:ice", ({ toUserId, sealed } = {}) => {
    if (!checkCallRate()) return;
    if (typeof sealed !== "string" || !SEALED_RE.test(sealed) || Buffer.byteLength(sealed, "utf8") > MAX_SEALED_ICE_BYTES) return;
    const busy = callBusy.get(uid);
    if (!busy || busy.peer !== toUserId) return;
    callPairs.touch(uid, toUserId);
    for (const target of userSockets(toUserId)) target.emit("call:ice", { from: uid, sealed });
  });

  // إنهاء/رفض — يزيل اقتران الطرفين دائماً (لا حالة يتيمة)
  socket.on("call:end", ({ toUserId } = {}) => {
    const busy = callBusy.get(uid);
    if (!busy || busy.peer !== toUserId) return;
    clearCallPair(uid, toUserId);
    for (const target of userSockets(toUserId)) target.emit("call:end", { from: uid, reason: "hangup" });
  });

  socket.on("call:reject", ({ toUserId } = {}) => {
    const busy = callBusy.get(uid);
    if (!busy || busy.peer !== toUserId) return;
    clearCallPair(uid, toUserId);
    for (const target of userSockets(toUserId)) target.emit("call:reject", { from: uid });
  });

  socket.on("disconnect", () => {
    // إن كان المستخدم في مكالمة ولم يبق له أجهزة متصلة — أبلغ الطرف الآخر
    const busy = callBusy.get(uid);
    if (busy && userSockets(uid).length === 0) {
      clearCallPair(uid, busy.peer);
      for (const target of userSockets(busy.peer)) target.emit("call:end", { from: uid, reason: "disconnect" });
    }
    presence.get(uid)?.delete(socket.id);
    if (presence.get(uid)?.size === 0) { presence.delete(uid); broadcastPresence(uid, false); }
  });
});

// ===== REST: conversations =====
app.get("/api/conversations", authRequired, (req, res) => {
  // pinned_message_id مرفق للأدوات الإشرافية — اللاصقة تعرضها فور فتح المحادثة
  // ttl_seconds وdm_accepted (P6): مؤقت المتلاشية + طلبات الرسائل — يعرف
  // العميل منهما ما يحتاج دون نداء إضافي.
  // mls_enabled (أسبوع 3): يعرف العميل من القائمة نفسها هل المحادثة على سلسلة MLS
  const rows = db.prepare(`SELECT c.id, c.type, c.name, c.description, c.owner_id, c.created_at, c.current_key_version, c.pinned_message_id, c.ttl_seconds, c.dm_accepted, c.mls_enabled,
    (SELECT COUNT(*) FROM conversation_members WHERE conversation_id = c.id) AS members
    FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id
    WHERE m.user_id = ? ORDER BY c.created_at DESC`).all(req.user.id);
  res.json({ conversations: rows });
});

app.post("/api/conversations", authRequired, (req, res) => {
  const { type, name, description, members } = req.body || {};
  if (!["dm", "group", "channel"].includes(type)) return res.status(400).json({ error: "bad type" });
  // بوابة الحظر (P4): DM جديدة بين طرفين بينهما حجب بأي اتجاه تُرفض 403
  if (type === "dm") {
    for (const uname of (members || [])) {
      const u = db.prepare("SELECT id FROM users WHERE username = ?").get(uname);
      if (u && interactions.isBlockedBetween(req.user.id, u.id)) return res.status(403).json({ error: "blocked" });
    }
  }
  const info = db.prepare("INSERT INTO conversations (type, name, description, owner_id, created_at, dm_accepted) VALUES (?, ?, ?, ?, ?, ?)").run(
    type, name || null, description || null, req.user.id, Date.now(),
    // طلبات الرسائل (P6 — نمط WhatsApp/Signal): DM يبدؤها شخص لشخص آخر تصل
    // صاحبها الثانية «طلبًا» غير مقبول (dm_accepted=0) يقبله صراحة أو يرد
    // فيُقبل تلقائياً؛ المجموعات والقنوات تبقى مقبولة دائماً (1).
    type === "dm" && (members || []).length > 0 ? 0 : 1
  );
  const cid = info.lastInsertRowid;
  const addMember = db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)");
  addMember.run(cid, req.user.id, "owner", Date.now());
  for (const uname of (members || [])) {
    const u = db.prepare("SELECT id FROM users WHERE username = ?").get(uname);
    if (u) addMember.run(cid, u.id, "member", Date.now());
  }
  io.to("conv:" + cid).emit("conversation:created", { id: cid });
  res.json({ id: cid });
});

// رسائل محفوظة (نمط Telegram «Saved Messages» — P5): مساحة شخصية لنفسي —
// DM بعضو واحد (أنا) اسمها «رسائل محفوظة». مُكرِرة (idempotent): الاستدعاء
// المتكرر يعيد نفس المحادثة. كل شيء آخر يعمل تلقائياً: التشفير، التعديل،
// المتلاشية، المرفقات — والحظر/الدفع غير مفعّلين بلا طرف ثانٍ.
app.post("/api/conversations/self", authRequired, (req, res) => {
  const existing = db
    .prepare(`SELECT c.id FROM conversations c
      WHERE c.type = 'dm' AND c.owner_id = ?
        AND (SELECT COUNT(*) FROM conversation_members WHERE conversation_id = c.id) = 1
        AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = c.id AND user_id = ?)`)
    .get(req.user.id, req.user.id);
  if (existing) return res.json({ id: existing.id, created: false });
  const info = db.prepare("INSERT INTO conversations (type, name, description, owner_id, created_at) VALUES ('dm', 'رسائل محفوظة', ?, ?, ?)")
    .run("مساحة شخصية — مرئية لك وحدها", req.user.id, Date.now());
  const cid = info.lastInsertRowid;
  db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)").run(cid, req.user.id, Date.now());
  io.to("conv:" + cid).emit("conversation:created", { id: cid });
  res.json({ id: cid, created: true });
});

app.get("/api/conversations/:id", authRequired, (req, res) => {
  const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!m) return res.status(403).json({ error: "forbidden" });
  const c = db.prepare("SELECT * FROM conversations WHERE id = ?").get(req.params.id);
  res.json({ conversation: c });
});

app.get("/api/conversations/:id/members", authRequired, (req, res) => {
  const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!m) return res.status(403).json({ error: "forbidden" });
  const rows = db.prepare("SELECT u.id, u.username, u.public_key, cm.role, cm.joined_at FROM conversation_members cm JOIN users u ON u.id = cm.user_id WHERE cm.conversation_id = ? ORDER BY cm.joined_at ASC").all(req.params.id);
  res.json({ members: rows });
});

app.post("/api/conversations/:id/members", authRequired, (req, res) => {
  const { username } = req.body || {};
  if (!username) return res.status(400).json({ error: "username required" });
  const owner = db.prepare("SELECT role FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!owner || !["owner", "admin"].includes(owner.role)) return res.status(403).json({ error: "not allowed" });
  const target = db.prepare("SELECT id, username, public_key FROM users WHERE username = ?").get(username);
  if (!target) return res.status(404).json({ error: "user not found" });
  if (!target.public_key) return res.status(400).json({ error: "target has no public key" });
  // أدوات الإشراف: المحظور لا يُعاد إضافته — 403 صريح يعرضه العميل كحظر
  if (moderation.isBanned(Number(req.params.id), target.id)) return res.status(403).json({ error: "banned" });
  // بوابة الحظر الشخصي (P4 — نمط Telegram): من حظرني لا أضيفه للمجموعات،
  // ومن حظرته أنا لا يُضاف من حسابي — رسالتان منفصلتان لأداء واضح.
  if (interactions.hasBlocked(target.id, req.user.id)) return res.status(403).json({ error: "blocked_by_user" });
  if (interactions.hasBlocked(req.user.id, target.id)) return res.status(403).json({ error: "you_blocked_user" });
  const exists = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, target.id);
  if (exists) return res.status(409).json({ error: "already a member" });
  db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(req.params.id, target.id, Date.now());
  io.to("conv:" + req.params.id).emit("member:added", { userId: target.id, username: target.username });
  // إشعار الدعوة للمجموعة — قالب ثابت بلا أي محتوى (E2EE)
  notifications.notifyUser(target.id, "group_invite", { conversationId: Number(req.params.id) });
  res.json({ ok: true, member: { id: target.id, username: target.username, public_key: target.public_key } });
});

app.delete("/api/conversations/:id/members/:userId", authRequired, (req, res) => {
  const owner = db.prepare("SELECT role FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!owner || !["owner", "admin"].includes(owner.role)) return res.status(403).json({ error: "not allowed" });
  if (Number(req.params.userId) === req.user.id) return res.status(400).json({ error: "cannot remove self" });
  db.prepare("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?").run(req.params.id, req.params.userId);
  db.prepare("DELETE FROM group_keys WHERE conversation_id = ? AND user_id = ?").run(req.params.id, req.params.userId);
  io.to("conv:" + req.params.id).emit("member:removed", { userId: Number(req.params.userId) });
  res.json({ ok: true });
});

app.get("/api/conversations/:id/messages", authRequired, (req, res) => {
  const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!m) return res.status(403).json({ error: "forbidden" });
  // ترقيم صفحات التاريخ (P6 — نمط Telegram/WhatsApp «تحميل الأقدم»):
  // افتراضياً آخر 100 رسالة صاعدة؛ ?limit يسقف حتى 100 (خارج النطاق = افتراضي).
  //
  // F4 (zero-metadata): `time` صار مُزاحاً ±5 أيام، فالترتيب عليه وحده ينكسر بين
  // الأجهزة — لذلك الترتيب (time DESC, msg_num DESC, id DESC) والترقيم بمؤشر
  // مركّب (keyset) على نفس الثلاثية، وهو بالضبط تعريف ترتيب الخادم فلا صفوف
  // تُفلت ولا تتكرر. cursor الجديد: ?before_ts=<time>&before_num=<msgNum>&before_id=<id>
  // (يُعاد للعميل في كل استجابة). ?before=<id> القديم يبقى مدعوماً للعملاء
  // الأقدم فقط، ويرجع ترتيباً إجمالياً صحيحاً لكنه لا يعوّض الإزاحة بين الأجهزة.
  let limit = Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1) limit = 100;
  if (limit > 100) limit = 100;
  const beforeTs = Number(req.query.before_ts);
  const beforeNum = Number(req.query.before_num);
  const beforeId = Number(req.query.before_id);
  const hasKeyset = Number.isInteger(beforeTs) && beforeTs > 0 && Number.isInteger(beforeId) && beforeId > 0;
  const legacyBefore = Number(req.query.before);
  const hasLegacy = !hasKeyset && Number.isInteger(legacyBefore) && legacyBefore > 0;
  // المفتاح المُطبَّع للعدّاد: msg_num غائب في رسائل v1/v2 (legacy) ⇒ -1 كي تبقى
  // المقارنة كلية ومرتبة (كل صف له موضع واحد لا يتغير).
  const numOf = Number.isInteger(beforeNum) ? beforeNum : -1;
  const cmpSql = "COALESCE(m.msg_num, -1)";
  const keysetSql = `(m.time < ? OR (m.time = ? AND ${cmpSql} < ?) OR (m.time = ? AND ${cmpSql} = ? AND m.id < ?))`;
  let whereSql = "";
  let params = [req.params.id];
  if (hasKeyset) {
    whereSql = "AND " + keysetSql;
    params = [req.params.id, beforeTs, beforeTs, numOf, beforeTs, numOf, beforeId];
  } else if (hasLegacy) {
    whereSql = "AND m.id < ?";
    params = [req.params.id, legacyBefore];
  }
  const rows = db.prepare(`SELECT m.id, m.conversation_id AS conversationId, m.sender_id AS senderId, u.username AS senderName, m.type, m.ciphertext, m.iv, m.nonce, m.ephemeral_ttl, m.time, m.key_version, m.attachment_id AS attachmentId, m.deleted, m.edited_at, m.reply_to_id AS replyTo, m.sender_device AS senderDevice, m.counter, COALESCE(m.aad_version, 1) AS aadVersion, m.ratchet_pub AS ratchetPub, m.msg_num AS msgNum, m.pn, m.x3dh_hdr AS x3dhHdr FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.conversation_id = ? AND m.deleted = 0 ${whereSql} ORDER BY m.time DESC, ${cmpSql} DESC, m.id DESC LIMIT ?`).all(...params, limit).reverse();
  // hasMore = يوجد صف أقدم من رأس الصفحة بنفس تعريف الترتيب (استعلام واحد رخيص
  // يستخدم idx_msg_conv_page) — لا عدّ كامل ولا تقريب.
  let hasMore = false;
  if (rows.length) {
    const oldest = rows[0];
    const oldestNum = Number.isInteger(oldest.msgNum) ? oldest.msgNum : -1;
    hasMore = !!db.prepare(`SELECT 1 FROM messages m WHERE m.conversation_id = ? AND m.deleted = 0 AND ${keysetSql} LIMIT 1`).get(req.params.id, oldest.time, oldest.time, oldestNum, oldest.time, oldestNum, oldest.id);
  }
  // cursor للنداء التالي = رأس الصفحة الحالية (أقدم صف وصل للعميل).
  const oldestRow = rows.length ? rows[0] : null;
  // تفاعلات الرسائل (P4) وأصوات الاستطلاعات (P5) مجمّعة لصفحة الرسائل الحالية —
  // ميتاداتا فقط بلا محتوى
  res.json({
    messages: interactions.attachPollVotes(interactions.attachReactions(rows)),
    hasMore,
    oldestId: oldestRow ? oldestRow.id : null,
    oldestTime: oldestRow ? oldestRow.time : null,
    oldestNum: oldestRow ? (Number.isInteger(oldestRow.msgNum) ? oldestRow.msgNum : -1) : null,
  });
});

// ===== F2: بندلات مفاتيح X3DH =====
// الخادم يوزّع مفاتيح علنية فقط (نمط Signal): لا يرى أي مفتاح خاص ولا أي نص.
// البندل لكل (مستخدم، جهاز): IK_dh + IK_sign + SPK موقّع. مفاتيح OPK تُسلَّم
// مرة واحدة ثم تُحذف ذرياً داخل معاملة (إعادة استخدامها يُضعف X3DH).
const DEVICE_RE = /^d[0-9a-f]{16,62}$/;
const B64_32_RE = /^[A-Za-z0-9+/]{43}=$/; // raw P-256 public key = 32 bytes
const B64_SIG_RE = /^[A-Za-z0-9+/]{86}==$/; // raw ECDSA P-256 r||s = 64 bytes
// مفتاح توقيع عام بصيغة raw: P-256 غير مضغوط = 65 بايت (88 محرفاً + ==)،
// ومضغوط = 33 بايت (44 محرفاً + =) — نقبل الشكلين حتى لا نكسر عملاء مختلفين.
const B64_PUB_RE = /^[A-Za-z0-9+/]{86}==$|^[A-Za-z0-9+/]{43}=$/;
const OPK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

app.post("/api/prekeys", authRequired, (req, res) => {
  const { device, ikDh, ikSign, spkId, spkPub, spkSig, oneTime, pqPub } = req.body || {};
  if (typeof device !== "string" || !DEVICE_RE.test(device)) return res.status(400).json({ error: "bad device" });
  if (typeof ikDh !== "string" || !B64_32_RE.test(ikDh)) return res.status(400).json({ error: "bad ikDh" });
  if (typeof spkPub !== "string" || !B64_32_RE.test(spkPub)) return res.status(400).json({ error: "bad spkPub" });
  if (typeof spkId !== "string" || !OPK_ID_RE.test(spkId)) return res.status(400).json({ error: "bad spkId" });
  // ikSign/spkSig اختياريان للتوافق، لكن أي قيمة تُرسل تُتحقق صراحةً.
  if (ikSign != null && (typeof ikSign !== "string" || !B64_PUB_RE.test(ikSign))) return res.status(400).json({ error: "bad ikSign" });
  if (spkSig != null && (typeof spkSig !== "string" || !B64_SIG_RE.test(spkSig))) return res.status(400).json({ error: "bad spkSig" });
  // F5: مفتاح ML-KEM-768 عام (1184 بايت) — اختياري للتوافق؛ إن أُرسل يُتحقق طوله.
  if (pqPub != null) {
    if (typeof pqPub !== "string") return res.status(400).json({ error: "bad pqPub" });
    let pqLen = -1;
    try { pqLen = Buffer.from(pqPub, "base64").length; } catch { pqLen = -1; }
    if (pqLen !== 1184) return res.status(400).json({ error: "bad pqPub" });
  }
  const otks = Array.isArray(oneTime) ? oneTime : [];
  if (otks.length > 200) return res.status(400).json({ error: "too many one-time keys" });
  for (const o of otks) {
    if (!o || typeof o.id !== "string" || !OPK_ID_RE.test(o.id) || typeof o.publicKey !== "string" || !B64_32_RE.test(o.publicKey)) {
      return res.status(400).json({ error: "bad one-time key" });
    }
  }
  const now = Date.now();
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare(`INSERT INTO prekey_bundles (user_id, device, ik_dh, ik_sign, spk_id, spk_pub, spk_sig, pq_pub, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, device) DO UPDATE SET ik_dh=excluded.ik_dh, ik_sign=excluded.ik_sign, spk_id=excluded.spk_id, spk_pub=excluded.spk_pub, spk_sig=excluded.spk_sig, pq_pub=COALESCE(excluded.pq_pub, prekey_bundles.pq_pub), updated_at=excluded.updated_at`).run(req.user.id, device, ikDh, ikSign || null, spkId, spkPub, spkSig || null, pqPub || null, now);
    const ins = db.prepare("INSERT OR IGNORE INTO prekey_one_time (user_id, id, public_key, created_at) VALUES (?, ?, ?, ?)");
    for (const o of otks) ins.run(req.user.id, o.id, o.publicKey, now);
    // سقف تخزين: 400 مفتاح لكل مستخدم — الأقدم يُحذف (العميل يعيد التعبئة).
    db.prepare("DELETE FROM prekey_one_time WHERE user_id = ? AND id IN (SELECT id FROM prekey_one_time WHERE user_id = ? ORDER BY created_at ASC LIMIT MAX(0, (SELECT COUNT(*) FROM prekey_one_time WHERE user_id = ?) - 400))").run(req.user.id, req.user.id, req.user.id);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  const count = db.prepare("SELECT COUNT(*) AS n FROM prekey_one_time WHERE user_id = ?").get(req.user.id).n;
  res.json({ ok: true, oneTimeKeys: count });
});

// حالة بندلي (قبل :username كي لا يلتقطه الموجّه العام).
app.get("/api/prekeys/me", authRequired, (req, res) => {
  const n = db.prepare("SELECT COUNT(*) AS n FROM prekey_one_time WHERE user_id = ?").get(req.user.id).n;
  const bundles = db.prepare("SELECT device, spk_id, updated_at FROM prekey_bundles WHERE user_id = ?").all(req.user.id);
  res.json({ oneTimeKeys: n, bundles });
});

// لقطة عن بندل مستخدم: هل الجهاز منشور وكم مفتاح لمرة واحدة بقي؟
app.get("/api/prekeys/:username", authRequired, (req, res) => {
  const u = db.prepare("SELECT id, username FROM users WHERE username = ?").get(req.params.username);
  if (!u) return res.status(404).json({ error: "user not found" });
  const bundles = db.prepare("SELECT device, ik_dh, ik_sign, spk_id, spk_pub, spk_sig, pq_pub, updated_at FROM prekey_bundles WHERE user_id = ? ORDER BY updated_at DESC").all(u.id);
  if (!bundles.length) return res.status(404).json({ error: "no_prekey_bundle" });
  // استهلاك OPK ذرياً: نختار الأقدم ونحذفه في نفس المعاملة قبل إرجاعه، فلا
  // يمكن لطالبين الحصول على نفس المفتاح أبداً. لا مفاتيح متاحة = SPK فقط.
  let opk = null;
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT id, public_key FROM prekey_one_time WHERE user_id = ? ORDER BY created_at ASC LIMIT 1").get(u.id);
    if (row) {
      db.prepare("DELETE FROM prekey_one_time WHERE user_id = ? AND id = ?").run(u.id, row.id);
      opk = { id: row.id, publicKey: row.public_key };
    }
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  const b = bundles[0];
  res.json({
    username: u.username,
    device: b.device,
    ikDh: b.ik_dh,
    ikSign: b.ik_sign,
    spkId: b.spk_id,
    spkPub: b.spk_pub,
    spkSig: b.spk_sig,
    pqPub: b.pq_pub || null,
    oneTime: opk,
    devices: bundles.map((x) => x.device),
  });
});

// ===== Group key =====
app.post("/api/conversations/:id/group-key/bulk", authRequired, (req, res) => {
  const { entries, key_version } = req.body || {};
  if (!Array.isArray(entries) || !entries.length) return res.status(400).json({ error: "entries required" });
  const version = Number.isInteger(key_version) && key_version > 0 ? key_version : 1;
  const owner = db.prepare("SELECT role FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!owner || !["owner", "admin"].includes(owner.role)) return res.status(403).json({ error: "not allowed" });
  const conv = db.prepare("SELECT current_key_version FROM conversations WHERE id = ?").get(req.params.id);
  if (!conv) return res.status(404).json({ error: "conversation not found" });
  if (version <= conv.current_key_version) return res.status(409).json({ error: "key_version too old", current: conv.current_key_version });

  const members = new Set(db.prepare("SELECT user_id FROM conversation_members WHERE conversation_id = ?").all(req.params.id).map((r) => r.user_id));
  const upsert = db.prepare(`INSERT INTO group_keys (conversation_id, user_id, wrapped_by, wrapped_key, iv, key_version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(conversation_id, user_id) DO UPDATE SET wrapped_by=excluded.wrapped_by, wrapped_key=excluded.wrapped_key, iv=excluded.iv, key_version=excluded.key_version, updated_at=excluded.updated_at`);
  const now = Date.now();
  try {
    db.exec("BEGIN");
    for (const e of entries) {
      if (!members.has(e.userId)) continue;
      if (typeof e.wrapped_key !== "string" || typeof e.iv !== "string") continue;
      upsert.run(req.params.id, e.userId, req.user.id, e.wrapped_key, e.iv, version, now);
    }
    db.prepare("UPDATE conversations SET current_key_version = ? WHERE id = ?").run(version, req.params.id);
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
  io.to("conv:" + req.params.id).emit("group-key:updated", { by: req.user.id, key_version: version });
  res.json({ ok: true, updated: entries.length, key_version: version });
});

app.get("/api/conversations/:id/group-key", authRequired, (req, res) => {
  const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!m) return res.status(403).json({ error: "forbidden" });
  const row = db.prepare(`SELECT gk.wrapped_key, gk.iv, gk.wrapped_by, gk.key_version, u.public_key AS owner_public_key FROM group_keys gk JOIN users u ON u.id = gk.wrapped_by WHERE gk.conversation_id = ? AND gk.user_id = ?`).get(req.params.id, req.user.id);
  const conv = db.prepare("SELECT current_key_version FROM conversations WHERE id = ?").get(req.params.id);
  res.json({ ...(row || { wrapped_key: null }), current_key_version: conv?.current_key_version || 1 });
});

app.get("/api/conversations/:id/key-state", authRequired, (req, res) => {
  const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  if (!m) return res.status(403).json({ error: "forbidden" });
  const conv = db.prepare("SELECT current_key_version FROM conversations WHERE id = ?").get(req.params.id);
  const mine = db.prepare("SELECT key_version FROM group_keys WHERE conversation_id = ? AND user_id = ?").get(req.params.id, req.user.id);
  res.json({ current: conv?.current_key_version || 1, mine: mine?.key_version || 0, up_to_date: (mine?.key_version || 0) === (conv?.current_key_version || 1) });
});

// ===== Emergency alert (إنذار الطوارئ) =====
// زر بث جماعي على غرار Zello: عضو يطلق إنذاراً في محادثة → حدث Socket فوري
// لكل من في الغرفة + إشعار FCM بالقالب الثابت لكل عضو غير متصل.
// الإساءة مقهومة: إنذار واحد لكل مستخدم لكل محادثة كل 60 ثانية.
// نص الإشعار من القالب فقط (notifications.TEMPLATES.emergency) — بلا أي محتوى.
const EMERGENCY_COOLDOWN_MS = 60 * 1000;
const lastEmergency = new Map(); // key: `${userId}:${conversationId}` -> timestamp

function emergencyKey(userId, conversationId) { return `${userId}:${conversationId}`; }

app.post("/api/conversations/:id/emergency", authRequired, (req, res) => {
  const convId = Number(req.params.id);
  if (!Number.isInteger(convId)) return res.status(400).json({ error: "bad conversation id" });
  const m = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(convId, req.user.id);
  if (!m) return res.status(403).json({ error: "not a member" });
  const conv = db.prepare("SELECT id, type FROM conversations WHERE id = ?").get(convId);
  if (!conv) return res.status(404).json({ error: "conversation not found" });

  const key = emergencyKey(req.user.id, convId);
  const now = Date.now();
  const last = lastEmergency.get(key) || 0;
  if (now - last < EMERGENCY_COOLDOWN_MS) {
    return res.status(429).json({ error: "cooldown", retry_after_ms: EMERGENCY_COOLDOWN_MS - (now - last) });
  }
  lastEmergency.set(key, now);

  const at = now;
  io.to("conv:" + convId).emit("emergency", { conversationId: convId, by: req.user.id, byName: req.user.username, at });

  // إشعار FCM لكل عضو غير متصل — يحترم تفضيلات الطوارئ لكل مستخدم
  const members = db.prepare("SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?").all(convId, req.user.id);
  const onlineIds = new Set();
  for (const [sid, sock] of io.sockets.sockets) {
    if (sock.user && members.some((mm) => mm.user_id === sock.user.id)) onlineIds.add(sock.user.id);
  }
  let notified = 0;
  for (const mm of members) {
    if (onlineIds.has(mm.user_id)) continue; // المتصلون بالغرفة استلموا حدث Socket
    if (!notifications.canPush(mm.user_id, "emergency")) continue;
    notifications.notifyUser(mm.user_id, "emergency", { conversationId: convId });
    notified++;
  }
  res.json({ ok: true, at, notified });
});

// ===== Calls — مكالمات صوت/مرئي (WebRTC — من بحث الميزات P1: نمط Meshenger/Zello) =====
// F6: الإشارة تمر مظروفة E2EE (AES-GCM بمفتاح ECDH الهويتين) — الخادم يرى
// فقط c1:iv.ct ولا يرى SDP ولا مرشحات ICE ولا بصمة DTLS (لا IP من جهته).
// الوسائط نفسها DTLS-SRTP طرف-لطرف. بلا تخزين ولا DB:
// كل حالة اتصال في الذاكرة وتموت بانتهائها.
// الخطابة بالـ userId (لا socket id) لتدعم تعدد الأجهزة: العرض يصل كل أجهزة
// الطرف الآخر وأول "قبول" يفوز. الإساءة مقهومة بمحدّد معدل مستقل.
const MAX_SIGNAL_BYTES = 32768; // مظروف SDP مشفّر (c1:iv.ct — base64 أوسع من النص الصريح)
const MAX_SEALED_ICE_BYTES = 4096; // مظروف مرشح ICE مشفّر
const CALL_SALT_RE = /^[A-Za-z0-9+/]{20,24}={0,2}$/; // 16 بايت base64
const SEALED_RE = /^c1:[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/;
const CALL_RATE_WINDOW_MS = 10000;
const CALL_RATE_MAX = 120;
// F7: TTL للاقتران الثنائي. بلا TTL، متصل يتخلّى عن الرنين دون إبلاغ الخادم
// يترك الطرفين "مشغولين" للأبد وتُسقط كل العروض التالية بصمت. كل حدث مكالمة
// (answer/ice) يجدّد البصمة الزمنية؛ فقط إدخالات الاقتران الثنائي تُكنس
// (إدخالات المكالمات الجماعية { peer: null, group: true } لا تُلمس هنا).
// حذف placeholder: callBusy يُنشأ أدناه من callPairs.map

function isMemberOf(conversationId, userId) {
  return !!db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(conversationId, userId);
}

function userSockets(userId) {
  const out = [];
  for (const sock of io.sockets.sockets.values()) {
    if (sock.user && sock.user.id === userId) out.push(sock);
  }
  return out;
}

// F7: الاقتران الثنائي في وحدة نقية قابلة للاختبار (TTL + كنس) — الخريطة نفسها
// تُشارك مع المكالمات الجماعية عبر callBusy، لكن إدخالاتها { peer: null } محصّنة.
const callPairs = createCallPairs();
const callBusy = callPairs.map; // userId -> { peer, conversationId, at } — خريطة مشتركة مع groupcalls
const callSweepTimer = setInterval(() => callPairs.sweep(), 30000);
if (typeof callSweepTimer.unref === "function") callSweepTimer.unref();

function clearCallPair(aId, bId) { callPairs.clear(aId, bId); }

// المكالمات الجماعية (WebRTC mesh حتى 8 مشاركين — وسائط P2P مشفّرة
// DTLS-SRTP كالبنائية؛ الخادم موجّه إشارات فقط). callBusy يُمرَّر بالمرجع
// ليصبح المستخدم مشغولاً أمام المكالمات الثنائية أثناء الجماعية بلا تعديل
// في فحوصها القائمة (راجع server/groupcalls.js).
groupcalls.init(io, { callBusy });

// ===== Stories =====
app.post("/api/stories", authRequired, (req, res) => {
  const { ciphertext, iv, type } = req.body || {};
  if (!ciphertext || !iv) return res.status(400).json({ error: "missing" });
  const now = Date.now();
  const info = db.prepare("INSERT INTO stories (user_id, ciphertext, iv, type, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(req.user.id, ciphertext, iv, type || "text", now, now + 24 * 3600 * 1000);
  res.json({ id: info.lastInsertRowid });
});

app.get("/api/stories", authRequired, (req, res) => {
  const rows = db.prepare(`SELECT s.id, s.user_id AS userId, u.username AS username, s.ciphertext, s.iv, s.type, s.created_at AS createdAt, s.expires_at AS expiresAt FROM stories s JOIN users u ON u.id = s.user_id WHERE s.expires_at > ? ORDER BY s.created_at DESC`).all(Date.now());
  res.json({ stories: rows });
});

app.post("/api/stories/:id/view", authRequired, (req, res) => {
  try { db.prepare("INSERT INTO story_views (story_id, viewer_id, viewed_at) VALUES (?, ?, ?)").run(req.params.id, req.user.id, Date.now()); } catch {}
  res.json({ ok: true });
});

// ===== Media upload =====
// Raw octet-stream upload (preferred for E2EE)
app.post("/api/attachments", authRequired, express.raw({ type: "application/octet-stream", limit: 30 * 1024 * 1024 }), (req, res) => {
  const convId = Number(req.query.conversationId);
  if (!Number.isInteger(convId)) return res.status(400).json({ error: "bad convId" });
  const member = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(convId, req.user.id);
  if (!member) return res.status(403).json({ error: "forbidden" });
  if (!req.body || !Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: "empty body" });

  const crypto = require("crypto");
  const id = crypto.randomBytes(16).toString("hex");
  const filePath = path.join(UPLOAD_DIR, id + ".bin");
  fs.writeFileSync(filePath, req.body);
  db.prepare("INSERT INTO attachments (id, conversation_id, uploader_id, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)").run(id, convId, req.user.id, req.body.length, Date.now());
  res.json({ id, size: req.body.length });
});

app.get("/api/attachments/:id", authRequired, (req, res) => {
  const row = db.prepare("SELECT conversation_id, size_bytes FROM attachments WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  const member = db.prepare("SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?").get(row.conversation_id, req.user.id);
  if (!member) return res.status(403).json({ error: "forbidden" });
  const filePath = path.join(UPLOAD_DIR, req.params.id + ".bin");
  if (!fs.existsSync(filePath)) return res.status(410).json({ error: "gone" });
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Length", row.size_bytes);
  res.setHeader("Cache-Control", "private, max-age=86400");
  fs.createReadStream(filePath).pipe(res);
});

// ===== Push tokens =====
app.post("/api/push/register", authRequired, (req, res) => {
  const { token, platform } = req.body || {};
  if (typeof token !== "string" || token.length < 20) return res.status(400).json({ error: "invalid token" });
  if (!["android", "ios", "web"].includes(platform)) return res.status(400).json({ error: "invalid platform" });
  push.registerToken(req.user.id, token, platform);
  res.json({ ok: true });
});

app.post("/api/push/unregister", authRequired, (req, res) => {
  const { token } = req.body || {};
  if (typeof token === "string") push.unregisterToken(token);
  res.json({ ok: true });
});

// ===== Cleanup =====
setInterval(() => {
  db.prepare("DELETE FROM stories WHERE expires_at < ?").run(Date.now());
  // P6 — مسح المتلاشية كل 60 ثانية: يلتقط كل ما تجاوز مؤقته حتى لو سقط
  // setTimeout الخاص به بإعادة تشغيل — الوعد بلا استثناء لا بمؤقتات هشة.
  ephemeral.sweepEphemeral({ io });
  // P7 — مسح بيانات الزوار التجريبية (بوابة زمنية داخلية 6 ساعات افتراضياً)
  demo.sweepDemo({ io });
}, 60 * 1000);

app.use(security.errorHandler);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Rasan on http://localhost:${PORT}`));
