const path = require("path");
const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "rasan.db"));
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  email TEXT UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  public_key TEXT,
  locale TEXT DEFAULT 'ar',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('dm','group','channel')),
  name TEXT,
  description TEXT,
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  current_key_version INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT DEFAULT 'member',
  joined_at INTEGER NOT NULL,
  last_read_id INTEGER DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE SET NULL,
  type TEXT DEFAULT 'text',
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  ephemeral_ttl INTEGER DEFAULT 0,
  time INTEGER NOT NULL,
  key_version INTEGER DEFAULT 1,
  attachment_id TEXT,
  deleted INTEGER DEFAULT 0,
  edited_at INTEGER,
  edit_ciphertext TEXT,
  edit_iv TEXT
);
CREATE INDEX IF NOT EXISTS idx_msg_conv_time ON messages(conversation_id, time DESC);
CREATE TABLE IF NOT EXISTS group_keys (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wrapped_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_version INTEGER DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE TABLE IF NOT EXISTS stories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  type TEXT DEFAULT 'text',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS story_views (
  story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  viewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at INTEGER NOT NULL,
  PRIMARY KEY (story_id, viewer_id)
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  uploader_id INTEGER NOT NULL REFERENCES users(id) ON DELETE SET NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_conv ON attachments(conversation_id);
CREATE TABLE IF NOT EXISTS key_backups (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  salt TEXT NOT NULL,
  iterations INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_user ON device_tokens(user_id);
-- الجلسات المرئية (أسبوع 4 — نمط Signal/WhatsApp «الأجهزة»): صف لكل دخول،
-- الـ JWT يحمل sid يطابق الصف — authRequired يرفض أي جلسة سحبت (revoked_at>0)
-- حتى لو توقيعها سليم، وآخر ظهور يُحدَّث بقناع 60 ثانية (كتابة واحدة/دقيقة/جلسة
-- لا كتابة في كل طلب). التوكنات القديمة بلا sid تكمل عاملًا (توافق رجعي).
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  revoked_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked_at);
CREATE TABLE IF NOT EXISTS conversation_bans (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  banned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_reactions_msg ON message_reactions(message_id);
CREATE TABLE IF NOT EXISTS blocked_users (
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_blocked_target ON blocked_users(blocked_id);
CREATE TABLE IF NOT EXISTS poll_votes (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option_index INTEGER NOT NULL CHECK(option_index >= 0 AND option_index <= 9),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_poll_votes_msg ON poll_votes(message_id);
CREATE TABLE IF NOT EXISTS mls_epochs (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  commitment TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, epoch)
);
CREATE TABLE IF NOT EXISTS mls_wraps (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  for_user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  eph_pub TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  PRIMARY KEY (conversation_id, epoch, for_user)
);
CREATE INDEX IF NOT EXISTS idx_mls_wraps_user ON mls_wraps(for_user);
-- Stage B: تحكّم تفعيل المساعد الآلي لكل محادثة (يقرأه resolveAssistantScope).
-- لا صف = غير مفعّل (fail-closed). الحقول تجاريّة فقط، لا نص ولا شيفرة.
CREATE TABLE IF NOT EXISTS conversation_ai (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
-- Stage B: سجل تدقيق بلا محتوى — مَن طلب، أي محادثة، أي طلب، الحدث، الحالة.
-- لا يُخزَّن النص المُرسل ولا الرد إطلاقاً (الخصوصية أولاً).
CREATE TABLE IF NOT EXISTS ai_audit (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  conversation_id INTEGER NOT NULL,
  request_id TEXT,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_audit_user ON ai_audit(user_id, created_at);
-- ==== F2: مفاتيح ما قبل الجلسة (X3DH) ====
-- بندل قصير العمر لكل (مستخدم، جهاز): مفتاح هوية DH + مفتاح توقيع + مفتاح
-- مُوقَّت موقّع (SPK). كل المواد علنية بطبيعتها (كخادم Signal) — الخادم يوزّع
-- فقط، ولا يرى أي مفتاح خاص ولا أي نص.
CREATE TABLE IF NOT EXISTS prekey_bundles (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device TEXT NOT NULL,
  ik_dh TEXT NOT NULL,
  ik_sign TEXT,
  spk_id TEXT NOT NULL,
  spk_pub TEXT NOT NULL,
  spk_sig TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device)
);
-- مفاتيح لمرة واحدة (OPK): تُسلَّم مرة واحدة ثم تُحذف ذرياً — إعادة استخدامها
-- تُضعف X3DH، لذا الحذف جزء من العقد لا تنظيف لاحق.
CREATE TABLE IF NOT EXISTS prekey_one_time (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
-- تعطيل/تفعيل الـratchet لكل محادثة (المجموعات تبقى على مفتاحها الجماعي/MLS).
CREATE TABLE IF NOT EXISTS conversation_ratchet (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1,
  since INTEGER
);
`);

// تنظيف تلقائي لتفاعلات الرسائل وأصوات الاستطلاعات عند حذفها — يعمل على كل
// مسارات الحذف القائمة (الرسائل المتلاشية، حذف المرسل عبر socket، الحذف
// الإشرافي الناعم deleted=1) بلا تعديل أي سطر منها: الزناد يلتقط DELETE
// الصريح وUPDATE الحذف الناعم معاً. (P5: أُضيف مسح poll_votes إلى الزنادين
// عبر إعادة إنشائهما — القاعدة القائمة ترث التنظيف بلا تغيير في المسارات.)
db.exec(`
DROP TRIGGER IF EXISTS trg_msg_reactions_on_delete;
DROP TRIGGER IF EXISTS trg_msg_reactions_on_softdelete;
CREATE TRIGGER trg_msg_reactions_on_delete
AFTER DELETE ON messages
BEGIN
  DELETE FROM message_reactions WHERE message_id = OLD.id;
  DELETE FROM poll_votes WHERE message_id = OLD.id;
END;
CREATE TRIGGER trg_msg_reactions_on_softdelete
AFTER UPDATE OF deleted ON messages
WHEN NEW.deleted = 1
BEGIN
  DELETE FROM message_reactions WHERE message_id = NEW.id;
  DELETE FROM poll_votes WHERE message_id = NEW.id;
END;
`);

// ترحيلات تدريجية — ALTER TABLE يفشل إن وُجد العمود فعلًا (قاعدة قائمة) فنهمشه.
// pinned_message_id: رسالة واحدة مثبّتة لكل محادثة (أدوات الإشراف — درس FireChat
// في docs/FEATURE_RESEARCH.md §6: قنوات بلا إشراف لا تدوم).
try {
  db.exec("ALTER TABLE conversations ADD COLUMN pinned_message_id INTEGER");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// reply_to_id: الردود — مرجع معرّف الرسالة الأصل فقط (E2EE: النص المقتبس
// يبقى داخل ciphertext العميل ولا يراه الخادم إطلاقاً).
try {
  db.exec("ALTER TABLE messages ADD COLUMN reply_to_id INTEGER");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// nonce (إصلاح مراجعة E2EE — AAD فعلي): معرّف عشوائي 128-bit (hex) لكل رسالة
// يضعه العميل، يُربط كـAAD في AES-GCM فيمنع إعادة استخدام الشيفرة في سياق
// آخر. الخادم يخزّنه ويعيده فقط — ليس سراً ولا يُستخدم في أي اشتقاق مفاتيح.
try {
  db.exec("ALTER TABLE messages ADD COLUMN nonce TEXT");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// تفرد الـnonce لكل (محادثة، مرسل): إعادة إرسال نفس nonce لنفس المرسل لا
// تُنشئ صفاً ثانياً — يمنع إعادة بث الرسالة نفسها (replay) على مستوى التخزين.
// جزئي (WHERE nonce IS NOT NULL) كي تبقى صفوف ما قبل الترحيل مقبولة.
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_nonce ON messages(conversation_id, sender_id, nonce) WHERE nonce IS NOT NULL");
} catch (e) {
  console.error("nonce index:", e.message);
}
// ==== F1: أرقام تسلسل لكل جهاز (seq numbers) ====
// المشكلة (T11): بلا رقم تسلسل داخل المحادثة يستطيع من يتحكم بالخادم حذف
// رسالة أو إعادة ترتيبها بصمت، والعميل لا يملك أي مرجع يكشف الفجوة — AAD v1
// كان يربط (محادثة/مرسل/نوع/nonce) لكنه لا يربط الموضع، فإعادة عرض رسالة
// صحيحة في موضع آخر تبقى صالحة. الحل: عدّاد يبدأ من 1 لكل (محادثة، جهاز
// مرسل)، يُربط داخل AAD v2 ويُفرض تفرده على مستوى التخزين — إعادة الترتيب
// أو الحذف الخفي تُحدث فجوة/تكراراً يكتشفه العميل، وأي تعديل على الجهاز أو
// العدّاد يُفشل فك التشفير رياضياً.
try {
  db.exec("ALTER TABLE messages ADD COLUMN sender_device TEXT");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
try {
  db.exec("ALTER TABLE messages ADD COLUMN counter INTEGER");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// aad_version: 1 = صيغة ما قبل F1 (بلا جهاز/عدّاد)، 2 = AAD v2. العمود لازم
// كي يفك المستقبل القديم والجديد بنفس الصيغة التي شُفّرت بها الرسالة.
try {
  db.exec("ALTER TABLE messages ADD COLUMN aad_version INTEGER DEFAULT 1");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
/**
 * Backfill F1 — يرقّم الرسائل الموجودة مسبقاً بترتيب (time, id) لكل محادثة
 * ويسمّي جهازها 'legacy' (جهاز غير معروف؛ رسائل ما قبل الترقيم). aad_version
 * يبقى 1 لأنها شُفّرت بـAAD v1 فعلاً — تغييره يجعل فكها مستحيلاً.
 * idempotent: يتخطى أي صف يملك counter، ويبدأ من أعلى رقم موجود في المحادثة
 * كي لا يصطدم بالفهرس الفريد لو نُفّذت الترقية مرتين أو جزئياً.
 */
function backfillMessageSequences() {
  const pending = db.prepare("SELECT id, conversation_id FROM messages WHERE counter IS NULL ORDER BY conversation_id, time, id").all();
  if (!pending.length) return 0;
  const seeded = db.prepare("SELECT conversation_id, MAX(counter) AS mx FROM messages WHERE counter IS NOT NULL GROUP BY conversation_id").all();
  const perConv = new Map(seeded.map((r) => [r.conversation_id, r.mx || 0]));
  const upd = db.prepare("UPDATE messages SET sender_device = COALESCE(sender_device, 'legacy'), counter = ?, aad_version = COALESCE(aad_version, 1) WHERE id = ?");
  let done = 0;
  db.exec("BEGIN");
  try {
    for (const row of pending) {
      const next = (perConv.get(row.conversation_id) || 0) + 1;
      perConv.set(row.conversation_id, next);
      upd.run(next, row.id);
      done++;
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return done;
}
backfillMessageSequences();
// تفرد الفتحة (محادثة، جهاز، عدّاد): لا يمكن لرسالتين أن تشغلا الموضع نفسه —
// حتى لو كتب الخادم بنفسه، يفشل INSERT بدل أن يزيح رسالة أخرى بصمت.
// جزئي كي تبقى الصفوف غير المرقّمة (إن وُجدت) قابلة للقراءة.
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_seq ON messages(conversation_id, sender_device, counter) WHERE sender_device IS NOT NULL AND counter IS NOT NULL");
} catch (e) {
  console.error("seq index:", e.message);
}
// ttl_seconds (P6 — نمط Signal «Disappearing Messages» الافتراضي): مؤقت متلاشية
// على مستوى المحادثة كله — الرسائل الجديدة ترثه إن لم تحدد المرسل مدة أطول.
// 0 = معطّل (الافتراضي؛ المحادثات القائمة تبقى كما هي بلا سلوك مفاجئ).
try {
  db.exec("ALTER TABLE conversations ADD COLUMN ttl_seconds INTEGER DEFAULT 0");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// dm_accepted (P6 — نمط WhatsApp/Signal «Message Requests»): طلبات الرسائل.
// DM يبدؤها شخص غريب تصل صاحبها الثانية كـ«طلب» يقبله صراحةً (أو يرد فتُقبل
// تلقائياً). القيمة 1 للقديمة وللمجموعات وللقنوات — صفر فقط لDM جديدة بضيف.
try {
  db.exec("ALTER TABLE conversations ADD COLUMN dm_accepted INTEGER DEFAULT 1");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// token_version (P6 — نمط إدارة الجلسات في Signal/WhatsApp): يُرفع عند تغيير
// كلمة المرور أو «خروج من كل الأجهزة» فتموت كل توكنات JWT الصادرة قبل ذلك —
// بلا قائمة revocation خادمية (تصميم بلا حالة يحافظ على بساطة النشر).
try {
  db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// is_demo + demo_last_used (P7 — أسبوع 2 من خارطة المنتَجة): حسابات الزوار
// التجريبية لصفحة /demo («افتح، جرّب، امسح»). is_demo يميّز الحساب (لا يمكنه
// تغيير كلمة المرور؛ بياناته تُمسح دورياً)، وdemo_last_used يدير التناوب
// بين حسابات المسبح (الأقدم استخداماً يُمنح للزائر التالي) — العمودان
// على users نفسه بلا جدول جديد ليبقى التصميم بسيطاً.
try {
  db.exec("ALTER TABLE users ADD COLUMN is_demo INTEGER DEFAULT 0");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
try {
  db.exec("ALTER TABLE users ADD COLUMN demo_last_used INTEGER DEFAULT 0");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
// mls_enabled (أسبوع 3 — بنية MLS روح RFC 9420): مبدّل اختياري لكل محادثة
// مجموعة/قناة. 0 (الافتراضي) = توزيع المفاتيح القديم كما هو بلا أي تغيير سلوك —
// التفعيل يبدأ سلسلة إبوكات (mls_epochs/mls_wraps) بأغلفة إفيمرالية لكل عضو.
try {
  db.exec("ALTER TABLE conversations ADD COLUMN mls_enabled INTEGER DEFAULT 0");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}

// ==== F2: أعمدة الـratchet (T3: forward secrecy) ====
// ratchet_pub: مفتاح ratchet العلني للمرسل في هذه الرسالة (يربط AAD v3 بالسلسلة).
// msg_num: رقم الرسالة داخل سلسلة الـratchet — إعادة استخدامه = إعادة استخدام
// مفتاح رسالة، لذا يُفرض تفرده في التخزين لا في التطبيق فقط.
// pn: عدد رسائل السلسلة السابقة (لفك الرسائل المتأخرة عبر الحدود).
// x3dh_hdr: رأس X3DH (مفاتيح علنية فقط) يُرسَل حتى يثبت الطرف الآخر الجلسة.
for (const [col, decl] of [
  ["ratchet_pub", "TEXT"],
  ["msg_num", "INTEGER"],
  ["pn", "INTEGER"],
  ["x3dh_hdr", "TEXT"],
]) {
  try {
    db.exec(`ALTER TABLE messages ADD COLUMN ${col} ${decl}`);
  } catch (e) {
    if (!String(e.message).includes("duplicate column name")) throw e;
  }
}
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_ratchet ON messages(conversation_id, sender_device, msg_num) WHERE msg_num IS NOT NULL");
} catch (e) {
  console.error("ratchet index:", e.message);
}
// real_time (F4 — zero-metadata): الخادم يخزّن في `time` وقتاً **مُزاحاً** عشوائياً
// (±5 أيام) حتى لا تكشف قاعدة البيانات (أو نسخة مسروقة منها) توقيت الإرسال
// الحقيقي، ويحفظ الوقت الفعلي في `real_time` لمسح المتلاشية وحده. الفصل ضروري:
// لو حُسب TTL على الوقت المُزاح لعاشت رسالة «ساعة» خمسة أيام أو اختفت فوراً.
// الصفوف القديمة تُرحّل مرة واحدة (real_time = time) — idempotent.
try {
  db.exec("ALTER TABLE messages ADD COLUMN real_time INTEGER");
} catch (e) {
  if (!String(e.message).includes("duplicate column name")) throw e;
}
try {
  // تعبئة مرة واحدة فقط: WHERE real_time IS NULL يجعل التحديث بلا أثر عند التكرار.
  db.exec("UPDATE messages SET real_time = time WHERE real_time IS NULL");
} catch (e) {
  console.error("real_time backfill:", e.message);
}
// فهرس الصفحات (F4): ترتيب الخادم صار (time DESC, msg_num DESC, id DESC) —
// فهرس مطابق يبقي الترقيم بمؤشر (keyset) بلا مسح كامل للجدول.
try {
  db.exec("CREATE INDEX IF NOT EXISTS idx_msg_conv_page ON messages(conversation_id, time DESC, msg_num DESC, id DESC)");
} catch (e) {
  console.error("page index:", e.message);
}
// ترقية صريحة: كل المحادثات القائمة (بما فيها DM قديمة) تصبح ratchet-capable
// افتراضياً. العميل يقرأ 0 فقط كتعطيل صريح؛ غياب صف = مفعّل.
try {
  db.exec("INSERT OR IGNORE INTO conversation_ratchet (conversation_id, enabled, since) SELECT id, 1, created_at FROM conversations");
} catch (e) {
  console.error("ratchet backfill:", e.message);
}

// ==== F5: الأجهزة المتعددة + PQ + UnifiedPush + النسخ الاحتياطي ====
// devices: سجل أجهزة المستخدم. wrap_pub = مفتاح ECDH P-256 عام لتغليف أسرار
// الـratchet لجهاز محدد (الخادم يرى الغلاف فقط ولا يفكّه). التوقيع على
// (user|device|wrap) بمفتاح الهوية ikSign يمنع تسجيل جهاز باسم مستخدم آخر.
db.exec(`CREATE TABLE IF NOT EXISTS devices (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device TEXT NOT NULL,
  wrap_pub TEXT NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  verified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, device)
);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);`);

// device_sync: مظروف مُشفَّر (لمفتاح جهاز الهدف) ينقل حالة ratchet أو رسائل
// فائتة بين أجهزة المستخدم نفسه. الخادم لا يقرأ ciphertext/iv ولا يعرف نوع
// المحتوى؛ `kind` مجرد تصنيف تشغيلي (ratchet|messages) بلا أي نص.
db.exec(`CREATE TABLE IF NOT EXISTS device_sync (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_device TEXT NOT NULL,
  to_device TEXT NOT NULL,
  kind TEXT NOT NULL,
  conv_id INTEGER,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_sync_target ON device_sync(user_id, to_device, used_at);`);

// unified_push: عناوين UnifiedPush (WebPush) لكل مستخدم — بديل FCM بلا Google.
// endpoint هو عنوان الموزّع؛ p256dh/auth مفتاحا تشفير العميل (RFC 8291).
db.exec(`CREATE TABLE IF NOT EXISTS unified_push (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_up_user ON unified_push(user_id);`);

// device_backups: نسخة احتياطية مشفّرة على الخادم (صندوق أسود). المفتاح مشتق
// على الجهاز من عبارة استرداد؛ الخادم يخزّن blob/iv/salt/iterations فقط.
db.exec(`CREATE TABLE IF NOT EXISTS device_backups (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  kdf TEXT NOT NULL DEFAULT 'pbkdf2',
  iterations INTEGER NOT NULL,
  salt TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`);

// العمود pq_pub على بندل المفاتيح: مفتاح ML-KEM-768 عام (1184 بايت base64).
for (const [col, decl] of [["pq_pub", "TEXT"]]) {
  try {
    db.exec(`ALTER TABLE prekey_bundles ADD COLUMN ${col} ${decl}`);
  } catch (e) {
    if (!String(e.message).includes("duplicate column name")) throw e;
  }
}

// ترحيل الأعمدة على قواعد موجودة (الإنشاء أعلاه يغطي القواعد الجديدة).
// `kdf` موجود في CREATE TABLE device_backups (جدول جديد في F5) فلا يحتاج ترحيلاً.
for (const [col, decl] of [["verified", "INTEGER NOT NULL DEFAULT 0"]]) {
  try {
    db.exec(`ALTER TABLE devices ADD COLUMN ${col} ${decl}`);
  } catch (e) {
    if (!String(e.message).includes("duplicate column name")) throw e;
  }
}

module.exports = { db, DATA_DIR, UPLOAD_DIR, backfillMessageSequences };
