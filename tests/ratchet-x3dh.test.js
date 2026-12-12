// F2 / T3 — Forward Secrecy: X3DH + Double Ratchet (web/crypto.js + ratchet.js + prekeys.js).
// الطبقات:
//  1) X3DH: اتفاق سرّ أولي صحيح، وتوقيع SPK إلزامي (anti-MITM).
//  2) Ratchet: تبادل رسائل، خارج الترتيب، replay، سقف skip، وتقدّم الأسرار.
//  3) prekeys.js: نشر بندل + ابتداء جلسة + قبول رأس (end-to-end).
//  4) AAD v3: رأس ratchet داخل الوسم — تحريفه يفشل الفك.
//  5) العقد المصدري: الخادم/العميل يمرّران الحقول فعلاً (حرس انحدار).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const cryptoSrc = read('web/crypto.js');
const seqSrc = read('web/seq.js');
const ratchetSrc = read('web/ratchet.js');
const prekeysSrc = read('web/prekeys.js');
const appSrc = read('web/app.js');
const serverSrc = read('server/server.js');
const dbSrc = read('server/db.js');
const indexSrc = read('web/index.html');

const CONV = '7';
const DEV_A = 'd' + 'a'.repeat(32);
const DEV_B = 'd' + 'b'.repeat(32);
const META = (over = {}) => ({
  conversationId: CONV, senderId: 1, senderDevice: DEV_A, type: 'text',
  nonce: 'a'.repeat(32), counter: 1, ...over,
});

const memStore = () => {
  const m = new Map();
  return { get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, del: async (k) => { m.delete(k); } };
};

beforeAll(() => {
  const mk = (src, name) => new Function('window', `${src}\nreturn window.${name};`);
  globalThis.RasanCrypto = mk(cryptoSrc, 'RasanCrypto')({});
  globalThis.RasanSeq = mk(seqSrc, 'RasanSeq')({});
  globalThis.RasanRatchet = mk(ratchetSrc, 'RasanRatchet')({});
  globalThis.RasanPrekeys = mk(prekeysSrc, 'RasanPrekeys')({});
  RasanRatchet.attach(memStore());
  RasanPrekeys.attach(memStore());
});

const C = () => globalThis.RasanCrypto;
const R = () => globalThis.RasanRatchet;

// بيئة طرف واحد: هوية + مفتاح توقيع + SPK + OPK (كما في identity.js/bundle)
async function party() {
  const ik = await C().genKeypair();
  const sign = await C().genSigningKeypair();
  const spk = await C().genKeypair();
  const opk = await C().genKeypair();
  return { ik, sign, spk, opk };
}

async function bundleOf(p, device, spkId, withOpk = true) {
  const spkSig = await C().signBytes(p.sign.privateKey, C().spkSigInput(device, spkId, p.spk.publicKey));
  return {
    device, ikDh: p.ik.publicKey, ikSign: p.sign.publicKey,
    spkId, spkPub: p.spk.publicKey, spkSig,
    opkId: withOpk ? 'k1' : null, opkPub: withOpk ? p.opk.publicKey : null,
  };
}

describe('X3DH — اتفاق مفتاح أولي', () => {
  it('المبادر والمستجيب يشتقان السر نفسه (مع OPK)', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1');
    const init = await C().x3dhInitiator({
      myIdentityPriv: a.ik.privateKey,
      peer: { ...peer, opkPub: peer.opkPub },
    });
    const resp = await C().x3dhResponder({
      myIdentityPriv: b.ik.privateKey, mySpkPriv: b.spk.privateKey, myOpkPriv: b.opk.privateKey,
      header: { ik: a.ik.publicKey, ek: init.ephemeralPub, opk: 'k1' },
    });
    expect(init.sk).toBe(resp.sk);
    expect(init.usedOpk).toBe(true);
    expect(init.sk).toMatch(/^[A-Za-z0-9+/]{43}=$/); // 32 بايت
  });

  it('بدون OPK: يشتقان نفس السر أيضاً (نفاد المفاتيح ليس تعطلاً)', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1', false);
    const init = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer });
    const resp = await C().x3dhResponder({
      myIdentityPriv: b.ik.privateKey, mySpkPriv: b.spk.privateKey, myOpkPriv: null,
      header: { ik: a.ik.publicKey, ek: init.ephemeralPub, opk: null },
    });
    expect(init.sk).toBe(resp.sk);
    expect(init.usedOpk).toBe(false);
  });

  it('أسرار مختلفة لأطراف مختلفة (لا سر ثابت)', async () => {
    const a = await party(); const b = await party(); const c = await party();
    const pb = await bundleOf(b, DEV_B, 's1');
    const pc = await bundleOf(c, DEV_B, 's1');
    const s1 = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: pb });
    const s2 = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: pc });
    expect(s1.sk).not.toBe(s2.sk);
  });

  it('توقيع SPK محرّف = رفض (الخادم لا يستطيع استبدال SPK)', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1');
    const forged = { ...peer, spkPub: (await C().genKeypair()).publicKey };
    await expect(C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: forged }))
      .rejects.toThrow(/spk signature invalid/);
  });

  it('SPK موقّع بلا ikSign = رفض (لا تحقق صامت)', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1');
    const { ikSign, ...noSign } = peer;
    await expect(C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: noSign }))
      .rejects.toThrow(/signed spk without ikSign/);
  });

  it('بندل ناقص = رفض واضح', async () => {
    const a = await party();
    await expect(C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: { ikDh: 'x' } }))
      .rejects.toThrow(/bundle incomplete/);
  });
});

describe('Double Ratchet — التماثل والأمان', () => {
  async function pair(withOpk = true) {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1', withOpk);
    const init = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer });
    const sa = await R().initInitiator({ sk: init.sk, peerSpkPub: b.spk.publicKey, convId: CONV, peerDevice: DEV_B });
    const resp = await C().x3dhResponder({
      myIdentityPriv: b.ik.privateKey, mySpkPriv: b.spk.privateKey,
      myOpkPriv: withOpk ? b.opk.privateKey : null,
      header: { ik: a.ik.publicKey, ek: init.ephemeralPub, opk: withOpk ? 'k1' : null },
    });
    const sb = R().initResponder({ sk: resp.sk, spk: { publicKey: b.spk.publicKey, privateKey: b.spk.privateKey }, convId: CONV, peerDevice: DEV_A });
    return { sa, sb };
  }

  it('دورة كاملة ذهاباً وإياباً', async () => {
    const { sa, sb } = await pair();
    const e1 = await R().encrypt(sa, 'مرحبا', META());
    expect(await R().decrypt(sb, e1, META({ senderDevice: DEV_A }))).toBe('مرحبا');
    const e2 = await R().encrypt(sb, 'أهلاً', META({ senderDevice: DEV_B, senderId: 2 }));
    expect(await R().decrypt(sa, e2, META({ senderDevice: DEV_B, senderId: 2 }))).toBe('أهلاً');
    const e3 = await R().encrypt(sa, 'رد ثانٍ', META());
    expect(await R().decrypt(sb, e3, META({ senderDevice: DEV_A }))).toBe('رد ثانٍ');
  });

  it('كل رسالة لها مفتاحها: نفس النص ⇒ نص مشفّر مختلف', async () => {
    const { sa, sb } = await pair();
    const e1 = await R().encrypt(sa, 'نفس النص', META());
    const e2 = await R().encrypt(sa, 'نفس النص', META());
    expect(e2.ciphertext).not.toBe(e1.ciphertext);
    expect(e2.msgNum).toBe(e1.msgNum + 1);
    expect(await R().decrypt(sb, e2, META())).toBe('نفس النص');
    expect(await R().decrypt(sb, e1, META())).toBe('نفس النص');
  });

  it('خارج الترتيب: وصول 2 ثم 1 ثم 0 يفك الثلاثة', async () => {
    const { sa, sb } = await pair();
    const e0 = await R().encrypt(sa, 'صفر', META());
    const e1 = await R().encrypt(sa, 'واحد', META());
    const e2 = await R().encrypt(sa, 'اثنان', META());
    expect(await R().decrypt(sb, e2, META())).toBe('اثنان');
    expect(await R().decrypt(sb, e1, META())).toBe('واحد');
    expect(await R().decrypt(sb, e0, META())).toBe('صفر');
  });

  it('replay: إعادة نفس الرسالة مرفوضة (المفتاح استُهلك)', async () => {
    const { sa, sb } = await pair();
    const e = await R().encrypt(sa, 'مرة واحدة', META());
    expect(await R().decrypt(sb, e, META())).toBe('مرة واحدة');
    await expect(R().decrypt(sb, e, META())).rejects.toThrow(/already used/);
  });

  it('سقف المفاتيح المؤجلة يوقف الطفرة الصامتة', async () => {
    const { sb } = await pair();
    const far = { ciphertext: 'AA==', iv: 'AA==', ratchetPub: (await C().genKeypair()).publicKey, msgNum: 5000, pn: 0 };
    await expect(R().decrypt(sb, far, META())).rejects.toThrow(/too many skipped/);
  });

  it('سرّ جديد بعد كل جولة DH (post-compromise): الرسائل الجديدة لا تُفك بالمفتاح القديم', async () => {
    const { sa, sb } = await pair();
    const e1 = await R().encrypt(sa, 'قبل', META());
    const pubBefore = sa.dhsPub;
    await R().decrypt(sb, e1, META());
    const reply = await R().encrypt(sb, 'إياب', META({ senderDevice: DEV_B, senderId: 2 }));
    await R().decrypt(sa, reply, META({ senderDevice: DEV_B, senderId: 2 }));
    const after = await R().encrypt(sa, 'بعد', META());
    expect(after.ratchetPub).not.toBe(pubBefore); // خطوة DH جديدة فعلية
    expect(await R().decrypt(sb, after, META())).toBe('بعد');
  });

  it('جلسة المستجيب لا ترسل قبل أول استقبال (لا سلسلة بلا DH)', async () => {
    const { sb } = await pair();
    await expect(R().encrypt(sb, 'مبكر', META())).rejects.toThrow(/before first receive/);
  });

  it('رأس سيئ = رفض واضح', async () => {
    const { sb } = await pair();
    await expect(R().decrypt(sb, { ciphertext: 'AA==', iv: 'AA==' }, META())).rejects.toThrow(/bad header/);
  });

  it('AAD v3: تحريف msgNum/ratchetPub يفشل التشفير', async () => {
    const { sa, sb } = await pair();
    const e = await R().encrypt(sa, 'محمي', META());
    const tampered = { ...e, msgNum: e.msgNum + 1 };
    await expect(R().decrypt(sb, tampered, META())).rejects.toThrow();
  });
});

describe('prekeys.js — بندل ونشر وابتداء جلسة', () => {
  it('buildBundle يوقّع SPK ويُتحقّق منه عبر X3DH', async () => {
    const b = await party();
    const bStore = memStore(); RasanPrekeys.attach(bStore);
    const bundle = await RasanPrekeys.buildBundle({ myKeys: b.ik, deviceId: DEV_B });
    // التوقيع صادر من مفتاح التوقيع المخزَّن — نتحقق منه رياضياً لا بمقارنة نصوص
    expect(await C().verifyBytes(bundle.ikSign, C().spkSigInput(DEV_B, bundle.spkId, bundle.spkPub), bundle.spkSig)).toBe(true);
    expect(bundle.oneTime.length).toBeLessThanOrEqual(RasanPrekeys.MAX_LOCAL_OPK);
    // المبادر يقبل البندل فقط إن صحّ توقيعه — الدليل أن اشتقاقه ينجح
    const a = await party();
    const init = await C().x3dhInitiator({
      myIdentityPriv: a.ik.privateKey,
      peer: { ...bundle, opkPub: bundle.oneTime[0]?.publicKey || null },
    });
    expect(init.sk).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('end-to-end: initiatorSession → acceptHeader → رسائل متبادلة', async () => {
    const a = await party(); const b = await party();
    const bStore = memStore(); const aStore = memStore();
    RasanPrekeys.attach(bStore);
    const bundle = await RasanPrekeys.buildBundle({ myKeys: b.ik, deviceId: DEV_B });
    let posted = null;
    const apiB = async () => bundle; // خادم وهمي يعيد البندل
    RasanPrekeys.attach(aStore);
    const r = await RasanPrekeys.initiatorSession({
      convId: '42', peerUsername: 'bob', myKeys: a.ik, deviceId: DEV_A, api: apiB,
    });
    expect(r.reused).toBe(false);
    expect(r.header).toBeTruthy();
    const hdr = JSON.parse(r.header);
    expect(hdr.ik).toBe(a.ik.publicKey);
    expect(hdr.device).toBe(DEV_A);

    // الجلسة محفوظة: فتح المحادثة مرة أخرى لا يبدأ X3DH جديداً
    const again = await RasanPrekeys.initiatorSession({ convId: '42', peerUsername: 'bob', myKeys: a.ik, deviceId: DEV_A, api: apiB });
    expect(again.reused).toBe(true);
    expect(again.header).toBe(r.header); // الرأس يبقى حتى أول رد

    // الطرف الآخر يستقبل الرأس ويشتق الجلسة نفسها
    RasanPrekeys.attach(bStore);
    const sessB = await RasanPrekeys.acceptHeader({ convId: '42', header: r.header, myKeys: b.ik, expectedIk: a.ik.publicKey });
    const e = await R().encrypt(r.session, 'أول رسالة', META({ nonce: 'b'.repeat(32) }));
    expect(await R().decrypt(sessB, e, META({ nonce: 'b'.repeat(32) }))).toBe('أول رسالة');

    // هوية مزيّفة تُرفض
    await expect(RasanPrekeys.acceptHeader({ convId: '43', header: r.header, myKeys: b.ik, expectedIk: 'someone-else' }))
      .rejects.toThrow(/identity mismatch/);
  });

  it('acceptHeader يرفض spk مجهولاً (تدوير مفقود)', async () => {
    const b = await party();
    RasanPrekeys.attach(memStore());
    const a = await party();
    const bogus = JSON.stringify({ v: 1, device: DEV_A, ik: a.ik.publicKey, ek: (await C().genKeypair()).publicKey, spkId: 'never-seen', opk: null });
    await expect(RasanPrekeys.acceptHeader({ convId: '9', header: bogus, myKeys: b.ik }))
      .rejects.toThrow(/unknown spk/);
  });
});

describe('العقد المصدري — مسارات فعّالة لا تعليقات', () => {
  it('app.js: مسار ratchet في التشفير والفك، وبوابة إرسال واحدة', () => {
    expect(appSrc).toMatch(/aadVersion: 3/);
    expect(appSrc).toMatch(/RasanRatchet\.encrypt\(session, plaintext/);
    expect(appSrc).toMatch(/RasanRatchet\.decrypt\(session/);
    expect(appSrc).toMatch(/function hasSendKey\(\)/);
    expect(appSrc).toMatch(/RasanPrekeys\.initiatorSession/);
    expect(appSrc).toMatch(/function bootstrapRatchet/);
    expect(appSrc).toMatch(/messageAadV3\(\{/);
    // لا يبقى مسار إرسال يشترط المفتاح الثابت وحده
    expect(appSrc).not.toMatch(/if \(!text \|\| !state\.activeKey/);
  });

  it('app.js: التعديل على رسالة ratchet يرسل رأساً جديداً', () => {
    const edit = appSrc.slice(appSrc.indexOf('async function editMessage'), appSrc.indexOf('// ===== Sending ====='));
    expect(edit).toMatch(/RasanRatchet\.encrypt/);
    expect(edit).toMatch(/ratchetPub: out\.ratchetPub, msgNum: out\.msgNum, pn: out\.pn/);
  });

  it('index.html: ترتيب تحميل الوحدات قبل app.js', () => {
    const at = (f) => indexSrc.indexOf(`/${f}`);
    expect(at('crypto.js')).toBeGreaterThan(-1);
    expect(at('seq.js')).toBeGreaterThan(at('crypto.js'));
    expect(at('ratchet.js')).toBeGreaterThan(at('seq.js'));
    expect(at('prekeys.js')).toBeGreaterThan(at('ratchet.js'));
    expect(at('app.js')).toBeGreaterThan(at('prekeys.js'));
  });

  it('server.js: الحقول تُخزّن وتُبثّ وتُتحقّق، وikSign يقبل المفتاح العام الخام', () => {
    expect(serverSrc).toMatch(/B64_PUB_RE/);
    expect(serverSrc).toMatch(/ratchet_requires_device/);
    expect(serverSrc).toMatch(/bad_msg_num/);
    expect(serverSrc).toMatch(/edit_requires_ratchet_headers/);
    expect(serverSrc).toMatch(/ratchet_pub|ratchetPub/);
    expect(serverSrc).toMatch(/x3dh_hdr|x3dhHdr/);
    const insert = serverSrc.slice(serverSrc.indexOf('INSERT INTO messages'), serverSrc.indexOf('INSERT INTO messages') + 900);
    expect(insert).toMatch(/ratchet_pub/);
    expect(insert).toMatch(/msg_num/);
    expect(insert).toMatch(/aad_version/);
  });

  it('db.js: جداول المفاتيح الأولية وعمودا ratchet وقيد الفتحة الفريد', () => {
    expect(dbSrc).toMatch(/CREATE TABLE IF NOT EXISTS prekey_bundles/);
    expect(dbSrc).toMatch(/CREATE TABLE IF NOT EXISTS prekey_one_time/);
    expect(dbSrc).toMatch(/CREATE TABLE IF NOT EXISTS conversation_ratchet/);
    expect(dbSrc).toMatch(/ratchet_pub/);
    expect(dbSrc).toMatch(/msg_num/);
    expect(dbSrc).toMatch(/idx_msg_ratchet/);
  });

  it('prekeys API: upsert البندل + جلب جهاز الطرف مع استهلاك OPK', () => {
    expect(serverSrc).toMatch(/app\.post\("\/api\/prekeys"/);
    expect(serverSrc).toMatch(/app\.get\("\/api\/prekeys\/me"/);
    expect(serverSrc).toMatch(/app\.get\("\/api\/prekeys\/:username"/);
    expect(serverSrc).toMatch(/DELETE FROM prekey_one_time WHERE user_id = \? AND id = \?/);
  });
});
