// AAD فعلي لكل رسالة (إصلاح مراجعة E2EE) — يثبت ثلاث طبقات:
//  1) وحدة التشفير: نص مربوط بـnonce لا يُفك خارج سياقه (WebCrypto حقيقي)
//  2) التخزين: قيد UNIQUE على (محادثة، مرسل، nonce) يمنع إعادة بث الرسالة
//  3) العقد المصدري: كل مسار إرسال/فك في web/app.js وserver/server.js يمرّر nonce
// الطبقة 3 ليست بديلاً عن اختبار سلوكي — هي حرس انحدار يمنع «نسيان» site جديد
// عند إضافة نوع رسالة آخر (كان هذا بالضبط سبب الفجوة الأصلية).
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// vitest يستبدل import.meta.url بمسار بلا scheme — نقرأ من جذر المشروع
const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const appSrc = read('web/app.js');
const cryptoPageSrc = read('web/crypto.js');
const serverSrc = read('server/server.js');
const dbSrc = read('server/db.js');

beforeAll(async () => {
  // صفحة crypto.js تكتب على window — نحاكيها في jsdom
  const factory = new Function('window', `${cryptoPageSrc}\nreturn window.RasanCrypto;`);
  globalThis.RasanCrypto = factory({});
});

const C = () => globalThis.RasanCrypto;

describe('RasanCrypto — AAD حقيقي (nonce لكل رسالة)', () => {
  let key;
  beforeAll(async () => {
    key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  });

  it('newNonce: 32 حرفاً hex وعشوائي فعلاً', () => {
    const a = C().newNonce();
    const b = C().newNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    const set = new Set(Array.from({ length: 200 }, () => C().newNonce()));
    expect(set.size).toBe(200);
  });

  it('messageAad: بصمة ثابتة تعكس المحادثة والمرسل والنوع والnonce', () => {
    const base = { conversationId: 7, senderId: 3, type: 'text', nonce: 'a'.repeat(32) };
    expect(C().messageAad(base)).toBe('rasan-v1|conv:7|from:3|type:text|nonce:' + 'a'.repeat(32));
    expect(C().messageAad({ ...base, nonce: 'b'.repeat(32) })).not.toBe(C().messageAad(base));
    expect(C().messageAad({ ...base, conversationId: 8 })).not.toBe(C().messageAad(base));
    expect(C().messageAad({ ...base, senderId: 4 })).not.toBe(C().messageAad(base));
    expect(C().messageAad({ ...base, type: 'file' })).not.toBe(C().messageAad(base));
    // نوع غائب = text (يطابق مسار العميل للرسائل النصية)
    expect(C().messageAad({ ...base, type: undefined })).toBe(C().messageAad(base));
  });

  it('يفك بنفس AAD، ويرفض أي AAD مختلف (نقل السياق = فشل رياضي)', async () => {
    const nonce = C().newNonce();
    const aad = C().messageAad({ conversationId: 1, senderId: 2, type: 'text', nonce });
    const sealed = await C().encrypt(key, 'سرّ المحادثة', aad);
    expect(await C().decrypt(key, sealed.ciphertext, sealed.iv, aad)).toBe('سرّ المحادثة');

    const variants = [
      C().messageAad({ conversationId: 2, senderId: 2, type: 'text', nonce }), // محادثة أخرى
      C().messageAad({ conversationId: 1, senderId: 3, type: 'text', nonce }), // مرسل آخر
      C().messageAad({ conversationId: 1, senderId: 2, type: 'file', nonce }), // نوع آخر
      C().messageAad({ conversationId: 1, senderId: 2, type: 'text', nonce: C().newNonce() }), // nonce آخر
    ];
    for (const bad of variants) {
      await expect(C().decrypt(key, sealed.ciphertext, sealed.iv, bad)).rejects.toThrow();
    }
    // بلا AAD أيضاً فشل (الوسم محسوب على AAD)
    await expect(C().decrypt(key, sealed.ciphertext, sealed.iv)).rejects.toThrow();
  });

  it('نفس النص مرتين → شيفرة مختلفة (nonce/IV لكل رسالة)', async () => {
    const nonce1 = C().newNonce();
    const nonce2 = C().newNonce();
    const a = await C().encrypt(key, 'نص واحد', C().messageAad({ conversationId: 1, senderId: 1, type: 'text', nonce: nonce1 }));
    const b = await C().encrypt(key, 'نص واحد', C().messageAad({ conversationId: 1, senderId: 1, type: 'text', nonce: nonce2 }));
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(b.iv).not.toBe(a.iv);
  });
});

describe('التخزين — قيد UNIQUE يمنع إعادة بث نفس الرسالة', () => {
  let dataDir;
  let db;
  const nonce = 'c'.repeat(32);

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'rasan-aad-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.JWT_SECRET = 'aad-test-secret';
    db = (await import('../server/db.js')).db;
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (1, ?, ?, ?)').run('aad_sender', 'x', Date.now());
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (2, ?, ?, ?)').run('aad_peer', 'x', Date.now());
    db.prepare("INSERT INTO conversations (id, type, name, owner_id, created_at) VALUES (1, 'dm', NULL, NULL, ?)").run(Date.now());
    db.prepare("INSERT INTO conversations (id, type, name, owner_id, created_at) VALUES (2, 'dm', NULL, NULL, ?)").run(Date.now());
    const now = Date.now();
    db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (1, 1, 'member', ?), (1, 2, 'member', ?), (2, 1, 'member', ?), (2, 2, 'member', ?)").run(now, now, now, now);
  });

  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  const insert = (conv, sender, n) =>
    db.prepare('INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, time, nonce) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(conv, sender, 'text', 'ct', 'iv', Date.now(), n);

  it('العمود والقيد الجزئي موجودان فعلاً في القاعدة', () => {
    const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    expect(cols).toContain('nonce');
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_msg_nonce'").get();
    expect(idx?.sql).toMatch(/UNIQUE INDEX/);
    expect(idx?.sql).toMatch(/WHERE nonce IS NOT NULL/);
  });

  it('نفس (محادثة، مرسل، nonce) لا يُدرج مرتين', () => {
    insert(1, 1, nonce);
    expect(() => insert(1, 1, nonce)).toThrow(/UNIQUE constraint failed/);
    // نفس nonce من مرسل آخر أو في محادثة أخرى مسموح (نطاق القيد صحيح)
    insert(1, 2, nonce);
    insert(2, 1, nonce);
    expect(db.prepare('SELECT COUNT(*) c FROM messages WHERE nonce = ?').get(nonce).c).toBe(3);
  });

  it('الصفوف القديمة بلا nonce تبقى مقبولة (متعددة NULL)', () => {
    insert(2, 2, null);
    insert(2, 2, null);
    expect(db.prepare('SELECT COUNT(*) c FROM messages WHERE nonce IS NULL').get().c).toBe(2);
  });
});

describe('عقد مصدري — nonce في كل مسار إرسال/فك', () => {
  it('sealMessage موجود ويستخدم AAD', () => {
    expect(appSrc).toMatch(/async function sealMessage\(/);
    // F1: الرسائل الجديدة تُشفّر بـAAD v2 (جهاز + عدّاد) — انظر tests/message-seq.test.js
    // لمسار v1 القديم (aad_version = 1) الذي يبقى للصفوف السابقة.
    expect(appSrc).toMatch(/RasanCrypto\.messageAadV4\(\{ conversationId, senderId: state\.user\.id, senderDevice, nonce, counter \}\)/);
    // F4: النص الحقيقي يُلفّ في مظروف (وقت حقيقي مشفّر) ثم يُشفّر — الخادم لا يرى التوقيت.
    expect(appSrc).toMatch(/const envelope = RasanCrypto\.wrapEnvelope\(plaintext, realTime, type\)/);
    expect(appSrc).toMatch(/RasanCrypto\.encrypt\(key, envelope, aad\)/);
  });

  it('كل مسار إرسال يُمرّر nonce في الحمولة', () => {
    // text / location / poll / file = sealMessage مع type الخاص به
    for (const type of ['text', 'location', 'poll', 'file']) {
      expect(appSrc).toContain(`type: "${type}"`);
    }
    const sealCalls = appSrc.match(/sealMessage\(/g) || [];
    expect(sealCalls.length).toBeGreaterThanOrEqual(5); // تعريف + 4 نداءات
    // كل sendOrQueue بعد تشفير يبسط الحمولة المشفّرة (وفيها nonce/جهاز/عدّاد/
    // إصدار AAD) — لا site يبني الحقول يدوياً فينسى nonce
    const payloads = [...appSrc.matchAll(/sendOrQueue\(\{[\s\S]{0,400}?\}\)/g)].map((m) => m[0]);
    expect(payloads.length).toBeGreaterThanOrEqual(4);
    for (const p of payloads) expect(p).toMatch(/\.\.\.sealed/);
    // والمصدر الوحيد للحقول هو sealMessage نفسه
    expect(appSrc).toMatch(/return \{ \.\.\.sealed, nonce, senderDevice, counter, aadVersion: 4, realTime \};/);
  });

  it('التعديل يبني AAD من هوية الرسالة نفسها', () => {
    // F4: نص التعديل مظروف أيضاً — AAD يبقى هوية الصف، والمظروف يحمل وقت التعديل.
    expect(appSrc).toMatch(/const editEnvelope = RasanCrypto\.wrapEnvelope\(newText\.trim\(\), Date\.now\(\), m\.type\)/);
    expect(appSrc).toMatch(/const aad = messageAadFor\(m\);\s*\n\s*const \{ ciphertext, iv \} = await RasanCrypto\.encrypt\(state\.activeKey, editEnvelope, aad\);/);
  });

  it('الفك يمرّر aad ولا يوجد decrypt للرسائل بلا AAD', () => {
    expect(appSrc).toMatch(/RasanCrypto\.decrypt\(state\.activeKey, m\.ciphertext, m\.iv, aad\)/);
    // مسار MLS الأرشيفي أيضاً
    expect(appSrc).toMatch(/RasanCrypto\.decrypt\(k, m\.ciphertext, m\.iv, aad\)/);
    // لا يبقى استدعاء فك رئيسي بلا aad
    expect(appSrc).not.toMatch(/decrypt\(state\.activeKey, m\.ciphertext, m\.iv\)/);
  });

  it('كاشف التكرار مربوط بمستقبل السوكيت', () => {
    expect(appSrc).toMatch(/if \(!claimNonce\(msg\)\) return;/);
    expect(appSrc).toMatch(/state\._seenNonces\.add\(k\)/);
  });

  it('الخادم: تحقق صيغة، إدراج، بث، تاريخ، وتعديل — كلها تحمل nonce', () => {
    expect(serverSrc).toMatch(/\/\^\[0-9a-f\]\{32\}\$\//);
    expect(serverSrc).toContain('reason: "bad_nonce"');
    expect(serverSrc).toMatch(/INSERT INTO messages \([^)]*nonce, sender_device, counter, aad_version/);
    expect(serverSrc).toMatch(/m\.nonce/);
    expect(serverSrc).toMatch(/emit\("message:edited", \{[^}]*nonce:/);
    // إعادة المحاولة بعد انقطاع: نفس nonce = إقرار بالصف الأصلي لا صف جديد
    expect(serverSrc).toMatch(/duplicate: true/);
    expect(dbSrc).toMatch(/ADD COLUMN nonce TEXT/);
    expect(dbSrc).toContain('idx_msg_nonce');
  });

  it('العميل: إقرار message:ack يزيل عنصر الطابور (منع حلقة إرسال duplicate)', () => {
    // duplicate لا يبثّ `message` — بدون تنظيف هنا يعود العنصر لكل flush
    expect(appSrc).toMatch(/state\.socket\.on\("message:ack", \(\{ clientId, duplicate \}\)/);
    expect(appSrc).toMatch(/message:ack[\s\S]{0,600}box\.splice\(idx, 1\); saveOutbox\(\)/);
    expect(appSrc).toMatch(/if \(duplicate\) \{/);
  });
});
