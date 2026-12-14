// F1 / T11 — أرقام التسلسل (seq numbers) وإغلاق «إعادة الترتيب والحذف الخفي».
// أربع طبقات، كل واحدة تُثبت شيئاً مختلفاً:
//  1) وحدة seq.js: تصنيف الوارد (new/dup/gap) — قلب كشف الحذف الخفي والإعادة
//  2) AAD v2: الجهاز + العدّاد داخل الوسم التشفيري — تعديلهما يفشل رياضياً
//  3) التخزين: أعمدة sender_device/counter/aad_version + قيد الفتحة الفريد
//     + ترقية آمنة (backfill) لا تمسّ الرسائل القديمة (aad_version = 1)
//  4) العقد المصدري: كل مسار (إرسال/استقبال/تعديل/تاريخ/بث) يمرّر الرقم
// الطبقة 4 حرس انحدار: site جديد بلا seq يعيد الفجوة الأصلية بصمت.
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const appSrc = read('web/app.js');
const cryptoPageSrc = read('web/crypto.js');
const seqSrc = read('web/seq.js');
const serverSrc = read('server/server.js');
const dbSrc = read('server/db.js');
const indexSrc = read('web/index.html');
const i18nSrc = read('web/i18n.js');

beforeAll(() => {
  const mk = (src, name) => new Function('window', `${src}\nreturn window.${name};`);
  globalThis.RasanCrypto = mk(cryptoPageSrc, 'RasanCrypto')({});
  globalThis.RasanSeq = mk(seqSrc, 'RasanSeq')({});
});

const C = () => globalThis.RasanCrypto;
const S = () => globalThis.RasanSeq;

const DEV_A = 'd' + 'a'.repeat(32);
const DEV_B = 'd' + 'b'.repeat(32);

describe('RasanSeq — تصنيف الوارد (كشف الحذف الخفي والإعادة)', () => {
  it('newDeviceId: شكل يفرضه الخادم + عشوائي فعلاً', () => {
    const a = S().newDeviceId();
    const b = S().newDeviceId();
    expect(a).toMatch(/^d[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(S().isValidDeviceId(a)).toBe(true);
    expect(new Set(Array.from({ length: 200 }, () => S().newDeviceId())).size).toBe(200);
  });

  it('يرفض أجهزة/عدادات مشوّهة (الخادم يرفضها بـbad_counter أيضاً)', () => {
    for (const bad of [null, undefined, '', 'legacy', 'D' + 'a'.repeat(32), 'd' + 'a'.repeat(15), 'dzz', 12345]) {
      expect(S().isValidDeviceId(bad)).toBe(false);
    }
    for (const bad of [0, -1, 1.5, '3', null, undefined, NaN, 4294967296]) {
      expect(S().isValidCounter(bad)).toBe(false);
    }
    expect(S().isValidCounter(1)).toBe(true);
    expect(S().isValidCounter(4294967295)).toBe(true);
  });

  it('تسلسل سليم 1,2,3 → new بلا فجوات', () => {
    const st = S().createState();
    const msg = (counter) => ({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter });
    expect(S().noteReceived(st, msg(1))).toEqual({ status: 'new', missing: 0 });
    expect(S().noteReceived(st, msg(2))).toEqual({ status: 'new', missing: 0 });
    expect(S().noteReceived(st, msg(3))).toEqual({ status: 'new', missing: 0 });
  });

  it('إعادة بث نفس الرسالة (replay) → dup ولا يُعرض مرتين', () => {
    const st = S().createState();
    const msg = (counter) => ({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter });
    expect(S().noteReceived(st, msg(1)).status).toBe('new');
    expect(S().noteReceived(st, msg(1))).toEqual({ status: 'dup', missing: 0 });
    expect(S().noteReceived(st, msg(2)).status).toBe('new');
    expect(S().noteReceived(st, msg(2)).status).toBe('dup');
    expect(st.recv.get(S().recvKey(1, 9, DEV_A))).toBe(2); // المكرر لم يقدّم شيئاً
  });

  it('حذف خفي (1 ثم 3) → gap بعدد المفقود، ولا عودة للترتيب الخلفي', () => {
    const st = S().createState();
    const msg = (counter) => ({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter });
    expect(S().noteReceived(st, msg(1)).status).toBe('new');
    expect(S().noteReceived(st, msg(3))).toEqual({ status: 'gap', missing: 1 });
    // 2 وصلت متأخرة بعد اعتماد الموضع 3 → dup: لا تُعاد في مكانها (لذا resync)
    expect(S().noteReceived(st, msg(2))).toEqual({ status: 'dup', missing: 0 });
    expect(st.recv.get(S().recvKey(1, 9, DEV_A))).toBe(3);
  });

  it('أول رسالة من جهاز جديد (counter=7) تعدّ الأساس وتُعلن المفقود بلا إنذار', () => {
    const st = S().createState();
    // لا أساس سابق لهذا الجهاز: لا يمكن التمييز بين «تاريخ مبتور» و«رسائل
    // حُذفت» — لذا تُعدّ أساساً (new) مع إعلان missing، بلا إنذار كاذب.
    expect(S().noteReceived(st, { conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 7 }))
      .toEqual({ status: 'new', missing: 6 });
    // بعد تثبيت الأساس، أي قفزة لاحقة تُكشف فعلاً
    expect(S().noteReceived(st, { conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 9 }))
      .toEqual({ status: 'gap', missing: 1 });
  });

  it('أجهزة متعددة لنفس المرسل: تسلسل مستقل تماماً', () => {
    const st = S().createState();
    const a = (counter) => ({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter });
    const b = (counter) => ({ conversationId: 1, senderId: 9, senderDevice: DEV_B, counter });
    expect(S().noteReceived(st, a(1)).status).toBe('new');
    expect(S().noteReceived(st, a(2)).status).toBe('new');
    // الجهاز الثاني يبدأ من 1 — ليس فجوة ولا تكراراً
    expect(S().noteReceived(st, b(1))).toEqual({ status: 'new', missing: 0 });
    expect(S().noteReceived(st, a(3))).toEqual({ status: 'new', missing: 0 });
    expect(S().noteReceived(st, b(2))).toEqual({ status: 'new', missing: 0 });
  });

  it('محادثتان منفصلتان: عدّاد مستقل لكل محادثة', () => {
    const st = S().createState();
    // محادثة 1: أول رسالة من الجهاز = أساس (new، missing معلن)
    expect(S().noteReceived(st, { conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 5 }).status).toBe('new');
    // محادثة 2 تبدأ من الصفر — لا تتأثر بأساس محادثة 1
    expect(S().noteReceived(st, { conversationId: 2, senderId: 9, senderDevice: DEV_A, counter: 1 }).status).toBe('new');
    // وفجوة محادثة 1 تُكشف بعد الأساس
    expect(S().noteReceived(st, { conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 7 }).status).toBe('gap');
  });

  it('عداد إرسال: يبدأ من 1، يُحجز، ولا يتراجع', () => {
    const st = S().createState();
    expect(S().nextSendCounter(st, 1, DEV_A)).toBe(1);
    S().setSendCounter(st, 1, DEV_A, 1);
    expect(S().nextSendCounter(st, 1, DEV_A)).toBe(2);
    S().setSendCounter(st, 1, DEV_A, 7); // بذر من التاريخ بعد إعادة تحميل
    expect(S().nextSendCounter(st, 1, DEV_A)).toBe(8);
    S().setSendCounter(st, 1, DEV_A, 3); // قيمة أدنى لا تُنزل العدّاد (تمنع إعادة استخدام فتحة)
    expect(S().nextSendCounter(st, 1, DEV_A)).toBe(8);
    S().setSendCounter(st, 1, DEV_A, 0); // غير صالح = تجاهل
    expect(S().nextSendCounter(st, 1, DEV_A)).toBe(8);
  });

  it('seedReceived يبذر من التاريخ بلا إبلاغ فجوات ماضية', () => {
    const st = S().createState();
    S().seedReceived(st, { conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 12 });
    expect(S().noteReceived(st, { conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 13 })).toEqual({ status: 'new', missing: 0 });
    expect(S().noteReceived(st, { conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 12 }).status).toBe('dup');
  });

  it('جهاز غائب لا يُسجَّل (legacy) — لا يستهلك ذاكرة ولا يولّد فجوات', () => {
    const st = S().createState();
    expect(S().noteReceived(st, { conversationId: 1, senderId: 9, senderDevice: null, counter: 4 }).status).toBe('invalid');
    expect(st.recv.size).toBe(0);
  });

  it('حد الذاكرة: لا ينمو بلا سقف (تسريب ذاكرة في جلسة طويلة)', () => {
    const st = S().createState();
    for (let i = 0; i < 2100; i++) {
      S().seedReceived(st, { conversationId: 1, senderId: i, senderDevice: DEV_A, counter: 1 });
    }
    expect(st.recv.size).toBeLessThanOrEqual(2000);
  });
});

describe('AAD v2 — الجهاز والعدّاد داخل الوسم التشفيري', () => {
  const base = { conversationId: 7, senderId: 3, senderDevice: DEV_A, type: 'text', nonce: 'a'.repeat(32), counter: 5 };

  it('بصمة ثابتة تحمل المحادثة والمرسل والجهاز والنوع والnonce والعدّاد', () => {
    expect(C().messageAadV2(base)).toBe(
      `rasan-v2|conv:7|from:3|device:${DEV_A}|type:text|nonce:${'a'.repeat(32)}|counter:5`,
    );
    expect(C().messageAadV2({ ...base, type: undefined })).toBe(C().messageAadV2(base));
  });

  it('أي تغيير في أي حقل يغيّر الوسم', () => {
    const ref = C().messageAadV2(base);
    const variants = [
      { ...base, conversationId: 8 },
      { ...base, senderId: 4 },
      { ...base, senderDevice: DEV_B },
      { ...base, type: 'file' },
      { ...base, nonce: 'b'.repeat(32) },
      { ...base, counter: 6 },
    ];
    for (const v of variants) expect(C().messageAadV2(v)).not.toBe(ref);
  });

  it('v1 وv2 لا يتبادلان: نفس المفاتيح بصيغة أخرى = فشل فك', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const aadV2 = C().messageAadV2(base);
    const sealed = await C().encrypt(key, 'رسالة مؤمّنة v2', aadV2);
    expect(await C().decrypt(key, sealed.ciphertext, sealed.iv, aadV2)).toBe('رسالة مؤمّنة v2');

    for (const bad of [
      C().messageAadV2({ ...base, counter: 6 }),      // نقل الرسالة إلى موضع آخر
      C().messageAadV2({ ...base, senderDevice: DEV_B }), // انتحال جهاز
      C().messageAad(base),                            // تراجع للصيغة القديمة
      undefined,                                       // بلا AAD
    ]) {
      await expect(C().decrypt(key, sealed.ciphertext, sealed.iv, bad)).rejects.toThrow();
    }
  });

  it('إعادة الترتيب/الحذف الخفي لا يمكن تزويرها: شيفرة الموضع 2 لا تصلح للموضع 3', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const mk = (counter) => C().messageAadV2({ ...base, counter });
    const at2 = await C().encrypt(key, 'الرسالة الثانية', mk(2));
    // الخادم/المهاجم يعيد تسميتها إلى الموضع 3 → الوسم لا يطابق
    await expect(C().decrypt(key, at2.ciphertext, at2.iv, mk(3))).rejects.toThrow();
    expect(await C().decrypt(key, at2.ciphertext, at2.iv, mk(2))).toBe('الرسالة الثانية');
  });
});

describe('التخزين — أعمدة التسلسل، قيد الفتحة، والترقية الآمنة', () => {
  let dataDir;
  let db;
  let backfill;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'rasan-seq-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.JWT_SECRET = 'seq-test-secret';
    const mod = await import('../server/db.js');
    db = mod.db;
    backfill = mod.backfillMessageSequences;
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (1, ?, ?, ?)').run('seq_a', 'x', Date.now());
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (2, ?, ?, ?)').run('seq_b', 'x', Date.now());
    const now = Date.now();
    db.prepare("INSERT INTO conversations (id, type, name, owner_id, created_at) VALUES (1, 'dm', NULL, NULL, ?)").run(now);
    db.prepare("INSERT INTO conversations (id, type, name, owner_id, created_at) VALUES (2, 'dm', NULL, NULL, ?)").run(now);
    db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (1,1,'member',?),(1,2,'member',?),(2,1,'member',?),(2,2,'member',?)").run(now, now, now, now);
  });

  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  const insert = (opts = {}) => {
    const { conv = 1, sender = 1, device = DEV_A, counter = null, aadVersion = 2, nonce = C().newNonce(), time = Date.now() } = opts;
    return db
      .prepare('INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, time, nonce, sender_device, counter, aad_version) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(conv, sender, 'text', 'ct', 'iv', time, nonce, device, counter, aadVersion);
  };

  it('الأعمدة الثلاثة موجودة فعلاً في الجدول', () => {
    const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    expect(cols).toContain('sender_device');
    expect(cols).toContain('counter');
    expect(cols).toContain('aad_version');
  });

  it('قيد الفتحة (محادثة، جهاز، عدّاد) جزئي وفريد', () => {
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_msg_seq'").get();
    expect(idx?.sql).toMatch(/UNIQUE INDEX/);
    expect(idx?.sql).toMatch(/conversation_id, sender_device, counter/);
    expect(idx?.sql).toMatch(/WHERE sender_device IS NOT NULL AND counter IS NOT NULL/);
  });

  it('فتحة مشغولة = رفض INSERT (لا إزاحة صامتة لرسالة أخرى)', () => {
    insert({ conv: 1, device: DEV_A, counter: 1 });
    expect(() => insert({ conv: 1, device: DEV_A, counter: 1 })).toThrow(/UNIQUE constraint failed/);
    // نفس الرقم من جهاز آخر أو محادثة أخرى مسموح — النطاق صحيح
    insert({ conv: 1, device: DEV_B, counter: 1 });
    insert({ conv: 2, device: DEV_A, counter: 1 });
    expect(db.prepare('SELECT COUNT(*) c FROM messages WHERE counter = 1').get().c).toBe(3);
  });

  it('صفوف قديمة (بلا seq) تبقى مقبولة ومتعددة', () => {
    insert({ conv: 2, device: null, counter: null, aadVersion: 1 });
    insert({ conv: 2, device: null, counter: null, aadVersion: 1 });
    expect(db.prepare('SELECT COUNT(*) c FROM messages WHERE counter IS NULL').get().c).toBe(2);
  });

  it('backfill: يرقّم القديم بترتيب (time,id) لكل محادثة ويتركه على aad_version=1', () => {
    const conv = 9;
    const now = Date.now();
    db.prepare("INSERT INTO conversations (id, type, name, owner_id, created_at) VALUES (9, 'group', 'g', 1, ?)").run(now);
    // ثلاث رسائل قديمة، تواريخ مختلطة مع الإدراج (الترتيب الزمني هو الحكم)
    const legacy = (time) => db.prepare("INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, time, nonce) VALUES (9,1,'text','ct','iv',?,?)").run(time, C().newNonce()).lastInsertRowid;
    const late = legacy(now + 2000);
    const early = legacy(now + 1000);
    const mid = legacy(now + 1500);

    const done = backfill();
    expect(done).toBeGreaterThanOrEqual(3);

    const rows = db.prepare('SELECT id, counter, sender_device, aad_version FROM messages WHERE conversation_id = 9 ORDER BY counter').all();
    expect(rows.map((r) => r.id)).toEqual([early, mid, late]);
    expect(rows.map((r) => r.counter)).toEqual([1, 2, 3]);
    for (const r of rows) {
      expect(r.sender_device).toBe('legacy');
      // الرسائل القديمة شُفّرت بـAAD v1 — تغيير الوسم هنا يجعل فكها مستحيلاً
      expect(r.aad_version).toBe(1);
    }
  });

  it('backfill idempotent: تشغيل ثانٍ لا يغيّر شيئاً ولا يصطدم بالفهرس', () => {
    const before = db.prepare('SELECT id, counter FROM messages ORDER BY id').all();
    expect(backfill()).toBe(0);
    expect(db.prepare('SELECT id, counter FROM messages ORDER BY id').all()).toEqual(before);
  });

  it('backfill يبدأ بعد أعلى رقم موجود (ترقية جزئية لا تتصادم)', () => {
    const now = Date.now();
    db.prepare("INSERT INTO conversations (id, type, name, owner_id, created_at) VALUES (10, 'group', 'g2', 1, ?)").run(now);
    db.prepare("INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, time, nonce) VALUES (10,1,'text','ct','iv',?,?)").run(now, C().newNonce());
    insert({ conv: 10, device: DEV_A, counter: 4 });
    // لم يبقَ صف بلا counter في محادثة 10 سوى القديم → يجب أن يأخذ 5 لا 1
    backfill();
    const legacyRow = db.prepare('SELECT counter FROM messages WHERE conversation_id = 10 AND sender_device = ?').get('legacy');
    expect(legacyRow.counter).toBe(5);
  });
});

describe('عقد مصدري — الرقم في كل مسار', () => {
  it('الصفحة تحمّل seq.js قبل app.js (وإلا RasanSeq غير معرّف)', () => {
    const seqAt = indexSrc.indexOf('/seq.js');
    const appAt = indexSrc.indexOf('/app.js');
    expect(seqAt).toBeGreaterThan(-1);
    expect(appAt).toBeGreaterThan(-1);
    expect(seqAt).toBeLessThan(appAt);
  });

  it('العميل: هوية جهاز ثابتة في IndexedDB + حالة تسلسل واحدة', () => {
    expect(appSrc).toMatch(/async function ensureDeviceId\(\)/);
    expect(appSrc).toMatch(/await idbGet\("deviceId"\)/);
    expect(appSrc).toMatch(/await idbPut\("deviceId", id\)/);
    expect(appSrc).toMatch(/RasanSeq\.isValidDeviceId\(id\)/);
    expect(appSrc).toMatch(/RasanSeq\.newDeviceId\(\)/);
    expect(appSrc).toMatch(/function seqState\(\)/);
    expect(appSrc).toMatch(/state\._seq = RasanSeq\.createState\(\)/);
  });

  it('العميل: الإرسال يحجز العدّاد ويُشفّر AAD v2', () => {
    expect(appSrc).toMatch(/const senderDevice = await ensureDeviceId\(\);/);
    expect(appSrc).toMatch(/RasanSeq\.nextSendCounter\(seqState\(\), conversationId, senderDevice\)/);
    expect(appSrc).toMatch(/RasanCrypto\.messageAadV4\(\{ conversationId, senderId: state\.user\.id, senderDevice, nonce, counter \}\)/);
    expect(appSrc).toMatch(/RasanSeq\.setSendCounter\(seqState\(\), conversationId, senderDevice, counter\);/);
    // الحمولة تحمل الجهاز والعدّاد كي يبثّهما الخادم ويعيدها للفك
    expect(appSrc).toMatch(/return \{ \.\.\.sealed, nonce, senderDevice, counter, aadVersion: 4, realTime \};/);
  });

  it('العميل: كل مسار إرسال يمرّ عبر sealMessage (لا site يبني AAD بنفسه)', () => {
    const calls = [...appSrc.matchAll(/await sealMessage\(state\.activeKey, [\s\S]{0,120}?\}\)/g)];
    expect(calls.length).toBeGreaterThanOrEqual(4); // text / location / poll / file
    for (const type of ['text', 'location', 'poll', 'file']) {
      expect(appSrc).toContain(`type: "${type}"`);
    }
    // لا تشفير مباشر للرسائل خارج sealMessage (عدا التعديل الذي يعيد AAD الصف)
    const direct = [...appSrc.matchAll(/RasanCrypto\.encrypt\(/g)];
    // sealMessage + مسار التعديل + ستوري ذاتي (مفتاح محلي بلا AAD، ليس رسالة)
    expect(direct.length).toBe(3);
  });

  it('العميل: الفك يختار v2 للصفوف المرقّمة وv1 للقديمة', () => {
    expect(appSrc).toMatch(/\(m\.aadVersion === 2 \|\| m\.aad_version === 2\) && m\.senderDevice && RasanSeq\.isValidCounter\(m\.counter\)/);
    expect(appSrc).toMatch(/return RasanCrypto\.messageAad\(\{ conversationId, senderId: m\.senderId, type: m\.type, nonce: m\.nonce \}\);/);
    // مسارا الفك (شاشة + تعديل) يستخدمان messageAadFor لا بناءً محلياً
    const uses = [...appSrc.matchAll(/const aad = messageAadFor\(m\);/g)];
    expect(uses.length).toBeGreaterThanOrEqual(2);
  });

  it('العميل: التعديل يبني AAD v2 من صف الرسالة نفسه', () => {
    expect(appSrc).toMatch(/\(aadVersion === 2 \|\| aadVersion === 4\) && senderDevice && RasanSeq\.isValidCounter\(counter\)/);
    expect(appSrc).toMatch(/RasanCrypto\.messageAadV2\(\{ conversationId: conversationId_, senderId, senderDevice, type, nonce, counter \}\)/);
    // F4: التعديل يلفّ النص الجديد في مظروف قبل التشفير (الوقت يبقى مشفّراً)
    expect(appSrc).toMatch(/RasanCrypto\.encrypt\(state\.activeKey, editEnvelope, aad\)/);
  });

  it('العميل: المستقبل يصنّف كل وارد ويتجاهل المكرر ويطلب مزامنة عند الفجوة', () => {
    expect(appSrc).toMatch(/function noteSeqOnReceive\(msg\)/);
    expect(appSrc).toMatch(/if \(noteSeqOnReceive\(msg\) === "dup"\) return;/);
    expect(appSrc).toMatch(/res\.status === "gap"[\s\S]{0,400}?resyncActiveConversation\(msg\.conversationId\)/);
    expect(appSrc).toMatch(/showToast\(`\$\{t\("seqGapToast"\)\} \(\$\{res\.missing\}\)`, "error"\)/);
    expect(appSrc).toMatch(/function resyncActiveConversation\(conversationId, opts = \{\}\)/);
    expect(appSrc).toMatch(/< 5000\) return false;/); // خنق زمني ضد تكرار الجلب
    expect(appSrc).toMatch(/rec\.n >= MAX_SEQ_RESYNC_ATTEMPTS/); // + سقف 3 محاولات
  });

  it('العميل: التاريخ يبذر العدّادات (استئناف آمن بعد إعادة تحميل)', () => {
    expect(appSrc).toMatch(/function seedSeqFromHistory\(messages\)/);
    expect(appSrc).toMatch(/RasanSeq\.seedReceived\(st, \{ conversationId: m\.conversationId, senderId: m\.senderId, senderDevice: m\.senderDevice, counter: m\.counter \}\)/);
    expect(appSrc).toMatch(/if \(m\.senderId === state\.user\?\.id && m\.senderDevice === state\.deviceId\)/);
    // يُنادى عند فتح محادثة وعند تحميل الأقدم
    const calls = [...appSrc.matchAll(/seedSeqFromHistory\(/g)];
    expect(calls.length).toBeGreaterThanOrEqual(3); // تعريف + نداءان
    expect(appSrc).toMatch(/await ensureDeviceId\(\);\s*\n\s*seedSeqFromHistory\(msgsResp\.messages\);/);
  });

  it('العميل: رفض bad_counter يصفّر الطابور ويعيد المزامنة (لا إعادة إرسال عمياء)', () => {
    expect(appSrc).toMatch(/reason === "bad_counter"/);
    expect(appSrc).toMatch(/state\._seq = RasanSeq\.createState\(\);/);
    expect(appSrc).toMatch(/box\.splice\(idx, 1\); saveOutbox\(\)/);
    expect(i18nSrc).toMatch(/seqGapToast:/);
    expect(i18nSrc).toMatch(/seqResyncToast:/);
    // الترجمة موجودة بالعربية والإنجليزية (لا مفتاح ناقص)
    expect(i18nSrc.match(/seqGapToast:/g).length).toBe(2);
    expect(i18nSrc.match(/seqResyncToast:/g).length).toBe(2);
  });

  it('الخادم: تحقق صارم من الجهاز والعدّاد قبل أي كتابة', () => {
    expect(serverSrc).toMatch(/const seqDevice = payload\.senderDevice;/);
    expect(serverSrc).toMatch(/const hasSeq = seqDevice != null \|\| seqCounter != null;/);
    expect(serverSrc).toMatch(/\/\^d\[0-9a-f\]\{16,62\}\$\//);
    expect(serverSrc).toMatch(/reason: "bad_counter", expected: null, got:/);
    expect(serverSrc).toMatch(/seqCounter < 1 \|\| seqCounter > 4294967295/);
  });

  it('الخادم: الفتحة المشغولة = إقرار duplicate أو رفض صريح بالرقم المتوقع', () => {
    expect(serverSrc).toMatch(/SELECT id, time, sender_id, nonce FROM messages WHERE conversation_id = \? AND sender_device = \? AND counter = \?/);
    expect(serverSrc).toMatch(/slot\.sender_id === uid && nonce && slot\.nonce === nonce[\s\S]{0,200}?duplicate: true/);
    expect(serverSrc).toMatch(/reason: "bad_counter", expected: \(max\?\.mx \|\| 0\) \+ 1, got: seqCounter/);
  });

  it('الخادم: الإدراج والبث والحذف/التعديل والتاريخ كلها تحمل التسلسل', () => {
    expect(serverSrc).toMatch(/INSERT INTO messages \([^)]*sender_device, counter, aad_version/);
    expect(serverSrc).toMatch(/senderDevice: hasSeq \? seqDevice : null, counter: hasSeq \? seqCounter : null, aadVersion/);
    // البث يحمل الرقم → المستقبل يصنّف قبل العرض
    expect(serverSrc).toMatch(/io\.to\("conv:" \+ conversationId\)\.emit\("message", msg\)/);
    // تعديل: يعيد الجهاز والعدّاد كي يبني المستقبل نفس AAD v2
    expect(serverSrc).toMatch(/emit\("message:edited", \{[^}]*senderDevice: row\.sender_device \|\| null, counter: row\.counter \?\? null, aadVersion: row\.aad_version \|\| 1/);
    // التاريخ: الحقول مطلوبة للبذر بعد إعادة التحميل
    expect(serverSrc).toMatch(/m\.sender_device AS senderDevice, m\.counter, COALESCE\(m\.aad_version, 1\) AS aadVersion/);
  });

  it('الخادم: الرسائل القديمة (بلا seq) تبقى تُقبل بـaad_version = 1', () => {
    expect(serverSrc).toMatch(/const aadVersion = hasSeq\s*\? \(declaredAad === 4 \? 4 : hasRatchet \? 3 : 2\)\s*: 1;/);
    expect(dbSrc).toMatch(/ADD COLUMN aad_version INTEGER DEFAULT 1/);
  });

  it('db.js: backfill مُصدَّر ومُنادى عند التهيئة، والفهرس يُنشأ بعد الترقية', () => {
    expect(dbSrc).toMatch(/function backfillMessageSequences\(\)/);
    expect(dbSrc).toMatch(/^backfillMessageSequences\(\);/m);
    expect(dbSrc).toMatch(/module\.exports = \{[^}]*backfillMessageSequences/);
    const backfillAt = dbSrc.indexOf('backfillMessageSequences();');
    const idxAt = dbSrc.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_seq');
    expect(backfillAt).toBeGreaterThan(-1);
    expect(idxAt).toBeGreaterThan(backfillAt); // الترقية قبل فرض القيد
  });
});

// ===== الطبقة 5: تحقق تشغيلي (لا عقد مصدري فقط) =====
// نستخرج الدالتين الحقيقيتين من web/app.js ونشغّلهما ببيئة وهمية، فنثبت
// سلوك المستخدم الفعلي: الأساس الصامت، فك الرسالة القديمة، وحرس الـ3 محاولات.
const extractFn = (name) => {
  const m = appSrc.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  if (!m) throw new Error(`function ${name} not found in web/app.js`);
  return m[0];
};

const noteHarness = () => {
  const state = { convs: [{ id: 1 }], activeConv: null, _lastSeqResync: {}, _seqResync: {} };
  const toasts = [];
  const resyncs = [];
  const fn = new Function(
    'state', 'RasanSeq', 'seqState', 'showToast', 't', 'resyncActiveConversation',
    `${extractFn('noteSeqOnReceive')}\nreturn noteSeqOnReceive;`,
  )(
    state, S(), () => (state._seq = state._seq || S().createState()),
    (m) => toasts.push(m), (k) => k, (cid) => resyncs.push(cid),
  );
  return { state, toasts, resyncs, fn };
};

const resyncHarness = (dest) => {
  const calls = [];
  const toasts = [];
  const dialogs = [];
  const state = { activeConv: { id: dest }, _lastSeqResync: {}, _seqResync: {} };
  const fn = new Function(
    'state', 'showToast', 't', 'openConversation',
    `const MAX_SEQ_RESYNC_ATTEMPTS = 3;\nconst SEQ_RESYNC_WINDOW_MS = 60 * 1000;\n` +
    `${extractFn('resyncActiveConversation')}\nreturn resyncActiveConversation;`,
  )(
    state,
    (m) => toasts.push(m),
    (k) => k,
    (c) => { dialogs.push(c); return Promise.resolve(); },
  );
  return { state, calls, toasts, dialogs, fn };
};

describe('F1 تشغيلي — أساس صامت، فك قديم، وحرس المزامنة', () => {
  it('أول رسالة من جهاز جديد = أساس: بلا إنذار وبلا إعادة مزامنة', () => {
    const h = noteHarness();
    expect(h.fn({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 7 })).toBe('new');
    expect(h.toasts).toEqual([]);        // لا إنذار للمستخدم
    expect(h.resyncs).toEqual([]);       // لا جلب
    // ثم فجوة حقيقية بعد الأساس → إنذار + مزامنة واحدة
    expect(h.fn({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 9 })).toBe('gap');
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).toMatch(/seqGapToast/);
    expect(h.resyncs).toEqual([1]);
    // إعادة بث نفس الرسالة = dup، بلا إنذار إضافي
    expect(h.fn({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 9 })).toBe('dup');
    expect(h.toasts).toHaveLength(1);
  });

  it('رسالة قديمة (بلا جهاز/عدّاد) تُصنَّف legacy بلا إنذار', () => {
    const h = noteHarness();
    expect(h.fn({ conversationId: 1, senderId: 9 })).toBe('legacy');
    expect(h.fn({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 0 })).toBe('legacy');
    expect(h.toasts).toEqual([]);
    expect(h.resyncs).toEqual([]);
  });

  it('رسالة قديمة فعلية تُفكّ: AAD v1 (بلا جهاز/عدّاد) تعمل و v2 ترفض الوسم القديم', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const legacyAad = C().messageAad({ conversationId: 1, senderId: 9, type: 'text', nonce: 'ab'.repeat(16) });
    const aadV2 = C().messageAadV2({ conversationId: 1, senderId: 9, type: 'text', nonce: 'ab'.repeat(16), senderDevice: DEV_A, counter: 5 });
    const sealedLegacy = await C().encrypt(key, 'رسالة قديمة', legacyAad);
    // الصف القديم Partial: aad_version = 1 → يفك بالوسم v1 كما هو
    await expect(C().decrypt(key, sealedLegacy.ciphertext, sealedLegacy.iv, legacyAad)).resolves.toBe('رسالة قديمة');
    // لو بُني له وسم v2 خطأً يفشل الفك (لا خلط صامت بين الإصدارين)
    await expect(C().decrypt(key, sealedLegacy.ciphertext, sealedLegacy.iv, aadV2)).rejects.toThrow();
    // والفرع في app.js يختار v1 حين يغيب الجهاز/العدّاد
    // v2 فقط عند aadVersion=2 + جهاز/عدّاد صالحين؛ غير ذلك يسقط إلى وسم v1
    expect(appSrc).toMatch(/\(m\.aadVersion === 2 \|\| m\.aad_version === 2\) && m\.senderDevice && RasanSeq\.isValidCounter\(m\.counter\)[\s\S]{0,400}?return RasanCrypto\.messageAad\(/);
  });

  it('حرس الحلقة: 3 محاولات كحد أقصى ثم رسالة واضحة وتوقّف فعلي', () => {
    const h = resyncHarness(1);
    expect(h.fn(1)).toBe(true);
    expect(h.fn(1)).toBe(false);        // الخنق الزمني (5ث) يمنع التكرار الفوري
    expect(h.dialogs).toHaveLength(1);
    expect(h.fn(1, { force: true })).toBe(true);
    expect(h.fn(1, { force: true })).toBe(true);
    expect(h.dialogs).toHaveLength(3);  // السقف = 3 جلب كحد أقصى
    for (let i = 0; i < 5; i += 1) h.fn(1, { force: true });
    expect(h.dialogs).toHaveLength(3);  // لا رابع — الحلقة مكسورة رياضياً
    expect(h.toasts.at(-1)).toBe('seqResyncFailedToast'); // ورسالة مفهومة
    expect(appSrc).toMatch(/const MAX_SEQ_RESYNC_ATTEMPTS = 3;/);
    expect(i18nSrc.match(/seqResyncFailedToast/g)).toHaveLength(2); // ar + en
  });

  it('تصفير العدّاد: تدفّق طبيعي جديد يعيد الأهلية، وانقضاء النافذة كذلك', () => {
    const h = resyncHarness(1);
    h.fn(1); h.fn(1, { force: true }); h.fn(1, { force: true });
    expect(h.fn(1, { force: true })).toBe(false);
    // نافذة منتهية → عدّاد جديد
    h.state._seqResync[1].since -= 61 * 1000;
    expect(h.fn(1, { force: true })).toBe(true);
    // رسالة بترقيم متصل تمسح السجل
    const n = noteHarness();
    n.state._seqResync[1] = { n: 3, since: Date.now() };
    n.fn({ conversationId: 1, senderId: 9, senderDevice: DEV_A, counter: 1 });
    expect(n.state._seqResync[1]).toBeUndefined();
  });

  it('عقد مصدري: bad_counter يمرّ عبر الحرس (force) ولا يستدعي openConversation مباشرة', () => {
    const rejBlock = appSrc.slice(appSrc.indexOf('"message:rejected"'), appSrc.indexOf('"member:role"'));
    expect(rejBlock).toMatch(/resyncActiveConversation\(rejConvId, \{ force: true \}\)/);
    expect(rejBlock).not.toMatch(/openConversation\(state\.activeConv\)/);
    expect(rejBlock).not.toMatch(/_lastSeqResync\[rejConvId\] = 0/);
  });
});
