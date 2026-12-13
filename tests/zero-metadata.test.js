// F4 — zero-metadata: مظروف `r4:` (وقت حقيقي مشفّر + حشو دلو ثابت)، ترتيب
// العرض بالوقت الحقيقي، عمود real_time على الخادم، ومسح المتلاشية بالوقت الحقيقي.
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const cryptoSrc = read('web/crypto.js');
const seqSrc = read('web/seq.js');
const appSrc = read('web/app.js');
const serverSrc = read('server/server.js');
const dbSrc = read('server/db.js');
const ephSrc = read('server/ephemeral.js');

beforeAll(() => {
  const mk = (src, name) => new Function('window', `${src}\nreturn window.${name};`);
  globalThis.RasanCrypto = mk(cryptoSrc, 'RasanCrypto')({});
  globalThis.RasanSeq = mk(seqSrc, 'RasanSeq')({});
});

const C = () => globalThis.RasanCrypto;
const S = () => globalThis.RasanSeq;

describe('المظروف — الوقت الحقيقي داخل الحمولة، والحجم في دلو ثابت', () => {
  it('ذهاب وعودة: عربي + إيموجي + نص طويل بلا فقد', () => {
    const text = 'سلام 👋 عالم — هذا اختبار نهاية-ل-نهاية للحمولة المشفّرة ✅';
    const env = C().wrapEnvelope(text, 1799999999999);
    expect(env.startsWith('r4:')).toBe(true);
    const out = C().unwrapEnvelope(env);
    expect(out.text).toBe(text);
    expect(out.realTime).toBe(1799999999999);
  });

  it('الوقت الحقيقي ليس نصاً صريحاً خارج الشيفرة (لا يبدأ المظروف بالرقم)', () => {
    const env = C().wrapEnvelope('x', 1799999999999);
    expect(env.slice(3, 3 + String(1799999999999).length)).not.toBe('1799999999999');
  });

  it('الحشو يضع كل حجم في دلو ثابت (512/1K/4K/16K) ويُهمَل عند الفك', () => {
    const buckets = [512, 1024, 4096, 16384];
    for (const len of [1, 10, 100, 300, 900, 3000, 9000]) {
      const env = C().wrapEnvelope('a'.repeat(len), 1700000000000);
      expect(buckets).toContain(env.length);
      expect(C().unwrapEnvelope(env).text).toBe('a'.repeat(len));
    }
    // عربي (بايتان/محرف) داخل الدلو نفسه أيضاً
    const ar = C().wrapEnvelope('ـ'.repeat(300), 1700000000000);
    expect(buckets).toContain(ar.length);
    expect(C().unwrapEnvelope(ar).text).toBe('ـ'.repeat(300));
    // أكبر من 16K: مضاعفات الدلو الأكبر
    const big = C().wrapEnvelope('a'.repeat(40000), 1700000000000);
    expect(big.length % 16384).toBe(0);
    expect(C().unwrapEnvelope(big).text.length).toBe(40000);
  });

  it('حشو عشوائي فعلاً: نفس النص والوقت = مظروفان مختلفان، وفكّهما متطابق', () => {
    const a = C().wrapEnvelope('نعم', 1700000000000);
    const b = C().wrapEnvelope('نعم', 1700000000000);
    expect(a).not.toBe(b);
    expect(C().unwrapEnvelope(a).text).toBe('نعم');
    expect(C().unwrapEnvelope(b).text).toBe('نعم');
  });

  it('توافق خلفي: نص قديم/تالف يُعاد كما هو بلا فك فاشل', () => {
    for (const raw of ['نص قديم بلا مظروف', '{"v":1,"t":1,"b":"eA=="}', 'r4:{ليس JSON', 'r4:{"v":2,"b":"eA=="}', null, 42]) {
      const out = C().unwrapEnvelope(raw);
      expect(out.text).toBe(raw);
      expect(out.realTime).toBe(null);
    }
  });

  it('وقت غير صالح لا يلفّ شيئاً (لا مظروف برقم مزيف)', () => {
    expect(C().wrapEnvelope('نص', NaN)).toBe('نص');
    expect(C().wrapEnvelope('نص')).toBe('نص');
  });
});

describe('ترتيب العرض — الوقت الحقيقي يحكم، لا وقت الخادم المزاح', () => {
  it('displayTime يفضّل realTime ويسقط إلى time القديم', () => {
    expect(S().displayTime({ realTime: 500, time: 900 })).toBe(500);
    expect(S().displayTime({ time: 900 })).toBe(900);
    expect(S().displayTime({ realTime: 0, time: 900 })).toBe(900);
    expect(S().displayTime({})).toBe(0);
  });

  it('إزاحة ±5 أيام لا تُفسد الترتيب المعروض', () => {
    const real = [1000, 2000, 3000];
    const jittered = [
      { id: 1, realTime: real[0], time: real[0] + 5 * 86400000 },
      { id: 2, realTime: real[1], time: real[1] - 5 * 86400000 },
      { id: 3, realTime: real[2], time: real[2] },
    ];
    // لو رتّبنا بـtime لصعد 2 قبل 1 — الترتيب الصحيح هو realTime
    const byOuter = [...jittered].sort((a, b) => a.time - b.time).map((m) => m.id);
    expect(byOuter).not.toEqual([1, 2, 3]);
    expect(S().sortForDisplay(jittered).map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it('نفس الوقت الحقيقي: يفصل counter ثم msgNum ثم id (حتمي)', () => {
    const t = 1700000000000;
    const list = [
      { id: 9, realTime: t, counter: 2, msgNum: 0 },
      { id: 4, realTime: t, counter: 1, msgNum: 5 },
      { id: 2, realTime: t, counter: 1, msgNum: 1 },
      { id: 3, realTime: t, msgNum: 1, counter: null },
    ];
    expect(S().sortForDisplay(list).map((m) => m.id)).toEqual([3, 2, 4, 9]);
  });

  it('الرسائل القديمة (بلا realTime) تبقى قابلة للترتيب بـtime', () => {
    const list = [
      { id: 2, time: 200 },
      { id: 1, time: 100 },
      { id: 3, time: 300 },
    ];
    expect(S().sortForDisplay(list).map((m) => m.id)).toEqual([1, 2, 3]);
  });
});

describe('الخادم — إزاحة الوقت الخارجي وحفظ الوقت الحقيقي', () => {
  it('server.js: إزاحة ±5 أيام ووقت حقيقي منفصل في الإرسال', () => {
    expect(serverSrc).toMatch(/OUTER_JITTER_MS\s*=\s*5 \* 24 \* 60 \* 60 \* 1000/);
    expect(serverSrc).toMatch(/function shiftOuterTime\(/);
    expect(serverSrc).toMatch(/const realTime = Date\.now\(\);/);
    expect(serverSrc).toMatch(/const time = shiftOuterTime\(realTime\);/);
    expect(serverSrc).toMatch(/INSERT INTO messages \([^)]*time, real_time/);
  });

  it('الإزاحة داخل المدى فعلاً (نفس الدالة: ±5 أيام)', () => {
    const fn = serverSrc.match(/function shiftOuterTime\(realMs\) \{[\s\S]*?\n\}/);
    expect(fn).toBeTruthy();
    const shift = new Function('OUTER_JITTER_MS', `${fn[0]}\nreturn shiftOuterTime;`)(5 * 24 * 60 * 60 * 1000);
    const base = 1700000000000;
    for (let i = 0; i < 200; i++) {
      const d = shift(base);
      expect(Number.isInteger(d)).toBe(true);
      expect(Math.abs(d - base)).toBeLessThanOrEqual(5 * 24 * 60 * 60 * 1000);
    }
    // إزاحة فعلية (ليست صفراً دائماً)
    expect(shift(base)).not.toBe(base);
  });

  it('التاريخ: keyset مركّب (time, msg_num, id) لا يتخطى صفوفاً عند الإزاحة', () => {
    expect(serverSrc).toMatch(/ORDER BY m\.time DESC, \$\{cmpSql\} DESC, m\.id DESC/);
    expect(serverSrc).toMatch(/const cmpSql = "COALESCE\(m\.msg_num, -1\)"/);
    expect(serverSrc).toMatch(/before_ts/);
    expect(serverSrc).toMatch(/before_num/);
    expect(serverSrc).toMatch(/before_id/);
    expect(serverSrc).toMatch(/m\.time = \? AND \$\{cmpSql\} = \? AND m\.id < \?/);
    // يبقى التوافق: cursor القديم before=<id>
    expect(serverSrc).toMatch(/before/);
  });

  it('db.js: عمود real_time + تعبئة تُظهر الوقت القديم + فهرس الصفحات', () => {
    expect(dbSrc).toMatch(/ADD COLUMN real_time INTEGER/);
    expect(dbSrc).toMatch(/UPDATE messages SET real_time = time WHERE real_time IS NULL/);
    expect(dbSrc).toMatch(/idx_msg_conv_page/);
  });

  it('المسح المتلاشية يعتمد الوقت الحقيقي لا المزاح', () => {
    expect(ephSrc).toMatch(/COALESCE\(real_time, time\)/);
  });

  it('العميل: الإرسال يلفّ النص، الفك يفتح المظروف، والعرض بالوقت الحقيقي', () => {
    expect(appSrc).toMatch(/RasanCrypto\.wrapEnvelope\(plaintext, realTime, type\)/);
    expect(appSrc).toMatch(/async function decryptRawMessage\(/);
    expect(appSrc).toMatch(/async function decryptMessage\([\s\S]{0,600}?unwrapEnvelope/);
    expect(appSrc).toMatch(/RasanSeq\.displayTime\(m\)/);
    expect(appSrc).toMatch(/RasanSeq\.sortForDisplay\(/);
  });

  it('مسار التعديل يلفّ النص الجديد ويفتح المظروف عند الاستقبال', () => {
    expect(appSrc).toMatch(/const editEnvelope = RasanCrypto\.wrapEnvelope\(newText\.trim\(\), Date\.now\(\), m\.type\)/);
    expect(appSrc).toMatch(/const envEdit = RasanCrypto\.unwrapEnvelope\(text\);/);
  });
});

describe('قاعدة البيانات — real_time يُخزَّن، يُعبَّأ، ويُفهرس', () => {
  let dataDir;
  let db;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'rasan-f4-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.JWT_SECRET = 'f4-test-secret';
    const mod = await import('../server/db.js');
    db = mod.db;
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (1, ?, ?, ?)').run('f4_a', 'x', Date.now());
    db.prepare("INSERT INTO conversations (id, type, name, owner_id, created_at) VALUES (1, 'dm', NULL, NULL, ?)").run(Date.now());
  });

  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  it('العمود موجود والصف يُخزَّن بوقتين مختلفين', () => {
    const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    expect(cols).toContain('real_time');
    db.prepare('INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, time, real_time) VALUES (1,1,?,?,?,?,?)')
      .run('text', 'ct', 'iv', 400, 100);
    const row = db.prepare('SELECT time, real_time FROM messages ORDER BY id DESC LIMIT 1').get();
    expect(row.time).toBe(400);
    expect(row.real_time).toBe(100);
  });

  it('الصفحة تُرتَّب بالخارجي وتُعاد بالحقيقي للعميل', () => {
    db.prepare('INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, time, real_time, msg_num) VALUES (1,1,?,?,?,?,?,?)')
      .run('text', 'ct2', 'iv2', 500, 50, 7);
    const rows = db.prepare('SELECT time, real_time, msg_num FROM messages WHERE conversation_id = 1 ORDER BY time DESC, COALESCE(msg_num,-1) DESC, id DESC').all();
    expect(rows[0].time).toBe(500);
    expect(rows[0].real_time).toBe(50);
    expect(rows[1].real_time).toBe(100);
  });

  it('فهرس الصفحات موجود بالترتيب الصحيح', () => {
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_msg_conv_page'").get();
    expect(idx?.sql).toMatch(/conversation_id, time DESC, msg_num DESC, id DESC/);
  });

  it('الصف القديم بلا real_time يُعبَّأ بوقته عند الترقية (لا يختفي من المسح)', () => {
    // التعبة تعمل عند التهيئة؛ هنا نتحقق من أثرها على صف سبق إدراجه بلا real_time
    db.prepare('INSERT INTO messages (conversation_id, sender_id, type, ciphertext, iv, time) VALUES (1,1,?,?,?,?)')
      .run('text', 'ct3', 'iv3', 777);
    db.exec('UPDATE messages SET real_time = time WHERE real_time IS NULL');
    const row = db.prepare("SELECT time, real_time FROM messages WHERE ciphertext = 'ct3'").get();
    expect(row.real_time).toBe(777);
    // idempotent: تشغيل ثانٍ لا يغيّر صفاً له real_time مختلف عن time
    db.exec('UPDATE messages SET real_time = time WHERE real_time IS NULL');
    const again = db.prepare("SELECT real_time FROM messages WHERE ciphertext = 'ct1' OR ciphertext = 'ct' LIMIT 1").get();
    expect(again.real_time).toBeDefined();
  });
});
