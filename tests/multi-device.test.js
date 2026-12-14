// F5 — الأجهزة المتعددة: سجل الأجهزة (توقيع ECDSA) + مزامنة جلسات ratchet
// بين أجهزة نفس الحساب عبر مظاريف معتمة لا يفكّها الخادم.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootF5, loadGlobal, memStore, readSrc, seedUser } from './f5-helpers.js';

const DA = `d${'a'.repeat(16)}`; // جهاز أول
const DB_ = `d${'b'.repeat(16)}`; // جهاز ثانٍ
const DC = `d${'c'.repeat(16)}`; // جهاز ثالث (للإلغاء)
const PEER = `d${'e'.repeat(16)}`; // جهاز الطرف المقابل (ليس ملكاً لنا)
const DE = `d${'f'.repeat(16)}`; // جهاز ثانٍ للمستخدم 2 (اختبار المظروف التالف)

let ctx;
let db;
let RC;

const unb64len = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).length;

beforeAll(async () => {
  ctx = await bootF5();
  db = ctx.db;
  seedUser(db, 1, 'alice');
  seedUser(db, 2, 'bob');
  loadGlobal('web/crypto.js');
  loadGlobal('web/devices.js');
  RC = globalThis.RasanCrypto;
});
afterAll(() => ctx.close());

describe('RasanDevices — مفتاح التغليف + التسجيل', () => {
  it('ensureWrap يولّد زوج P-256 ويحفظه (ثابت عبر النداءات)', async () => {
    const store = memStore();
    globalThis.RasanDevices.attach(store);
    const a = await globalThis.RasanDevices.ensureWrap();
    const b = await globalThis.RasanDevices.ensureWrap();
    expect(unb64len(a.publicKey)).toBe(65);
    expect(a.publicKey).toBe(b.publicKey);
    expect(a.privateKey).toBe(b.privateKey);
    expect(JSON.parse(store._map.get('syncWrap')).publicKey).toBe(a.publicKey);
    expect(await globalThis.RasanDevices.wrapPub()).toBe(a.publicKey);
  });

  it('تسجيل بلا بندل منشور → verified=false (لا انتحال ممكن)', async () => {
    globalThis.RasanDevices.attach(memStore());
    delete globalThis.RasanPrekeys;
    const r = await globalThis.RasanDevices.register({ deviceId: DA, userId: 1, name: 'هاتف', api: ctx.apiFor(1) });
    expect(r).toEqual({ ok: true, verified: false });
    const row = db.prepare('SELECT * FROM devices WHERE user_id = 1 AND device = ?').get(DA);
    expect(row.verified).toBe(0);
    expect(row.revoked_at).toBeNull();
    expect(row.name).toBe('هاتف');
  });

  it('توقيع صحيح ضد ik_sign المنشور → verified=true', async () => {
    const store = memStore();
    globalThis.RasanDevices.attach(store);
    const sign = await RC.genSigningKeypair();
    globalThis.RasanPrekeys = { ensureSigning: async () => sign };
    db.prepare('INSERT INTO prekey_bundles (user_id, device, ik_dh, ik_sign, spk_id, spk_pub, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(1, DA, RC.randomBytes(65), sign.publicKey, 'spk1', RC.randomBytes(65), Date.now());
    const r = await globalThis.RasanDevices.register({ deviceId: DA, userId: 1, api: ctx.apiFor(1) });
    expect(r).toEqual({ ok: true, verified: true });
    expect(db.prepare('SELECT verified FROM devices WHERE user_id = 1 AND device = ?').get(DA).verified).toBe(1);
    // إعادة تسجيل بلا توقيع لا تُسقط التحقق (MAX).
    const again = await ctx.call('/devices', { method: 'POST', token: 1, body: { device: DA, wrapPub: (await globalThis.RasanDevices.wrapPub()) } });
    expect(again.status).toBe(200);
    expect(again.data.verified).toBe(false);
    expect(db.prepare('SELECT verified FROM devices WHERE user_id = 1 AND device = ?').get(DA).verified).toBe(1);
  });

  it('توقيع مُنتحَل (نص مستخدم آخر) → 403، وتوقيع بلا بندل → 400 no_signing_key', async () => {
    const store = memStore();
    globalThis.RasanDevices.attach(store);
    const sign = await RC.genSigningKeypair();
    const pub = await globalThis.RasanDevices.wrapPub();
    // بندل DB_ منشور بهذا المفتاح، لكن النص موقّع باسم مستخدم آخر → فشل تحقق
    db.prepare('INSERT OR REPLACE INTO prekey_bundles (user_id, device, ik_dh, ik_sign, spk_id, spk_pub, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(1, DB_, RC.randomBytes(65), sign.publicKey, 'spk2', RC.randomBytes(65), Date.now());
    const forged = await RC.signBytes(sign.privateKey, globalThis.RasanDevices._deviceSigText(2, DB_, pub));
    const r = await ctx.call('/devices', { method: 'POST', token: 1, body: { device: DB_, wrapPub: pub, sig: forged } });
    expect(r.status).toBe(403);
    expect(r.data.error).toBe('bad device signature');

    const sign2 = await RC.genSigningKeypair();
    globalThis.RasanPrekeys = { ensureSigning: async () => sign2 };
    const sig2 = await RC.signBytes(sign2.privateKey, globalThis.RasanDevices._deviceSigText(1, DC, pub));
    // DC بلا بندل → الخادم يرفض التوقيع لا يقبله بلا تحقق
    const r2 = await ctx.call('/devices', { method: 'POST', token: 1, body: { device: DC, wrapPub: pub, sig: sig2 } });
    expect(r2.status).toBe(400);
    expect(r2.data.error).toBe('no_signing_key');
    // والعميل يتراجع تلقائياً إلى تسجيل غير موثّق
    const r3 = await globalThis.RasanDevices.register({ deviceId: DC, userId: 1, api: ctx.apiFor(1) });
    expect(r3.verified).toBe(false);
    expect(db.prepare('SELECT verified FROM devices WHERE user_id = 1 AND device = ?').get(DC).verified).toBe(0);
  });

  it('يقطع التحقق: wrapPub خطأ (43 بايت) أو اسم طويل يُرفضان', async () => {
    const pub = await RC.genKeypair();
    const short = await ctx.call('/devices', { method: 'POST', token: 1, body: { device: DB_, wrapPub: pub.publicKey.slice(0, 44) } });
    expect(short.status).toBe(400);
    const longName = await ctx.call('/devices', { method: 'POST', token: 1, body: { device: DB_, wrapPub: pub.publicKey, name: 'x'.repeat(65) } });
    expect(longName.status).toBe(400);
    const badId = await ctx.call('/devices', { method: 'POST', token: 1, body: { device: 'abc', wrapPub: pub.publicKey } });
    expect(badId.status).toBe(400);
  });
});

describe('RasanDevices — تغليف/فك مظروف بين جهازين', () => {
  it('يدور ذهاباً وإياباً بنفس المحادثة، ويفشل عند تغيير المحادثة (ربط سياقي)', async () => {
    const storeA = memStore();
    globalThis.RasanDevices.attach(storeA);
    const pubA = await globalThis.RasanDevices.wrapPub();
    const storeB = memStore();
    globalThis.RasanDevices.attach(storeB);
    const pubB = await globalThis.RasanDevices.wrapPub();

    globalThis.RasanDevices.attach(storeA);
    const env = await globalThis.RasanDevices.wrapPayload({
      payload: { kind: 'ratchet', session: { convId: 7, peerDevice: PB => PB } },
      targetWrapPub: pubB, from: DA, to: DB_, convId: 7,
    });
    expect(typeof env.ciphertext).toBe('string');
    expect(env.ciphertext).not.toContain('ratchet');

    globalThis.RasanDevices.attach(storeB);
    const got = await globalThis.RasanDevices.unwrapPayload({
      ciphertext: env.ciphertext, iv: env.iv, fromWrapPub: pubA, from: DA, to: DB_, convId: 7,
    });
    expect(got.kind).toBe('ratchet');
    expect(got.session.convId).toBe(7);

    await expect(globalThis.RasanDevices.unwrapPayload({
      ciphertext: env.ciphertext, iv: env.iv, fromWrapPub: pubA, from: DA, to: DB_, convId: 8,
    })).rejects.toBeTruthy();
  });
});

describe('RasanDevices — نشر جلسة وسحبها (تكامل مع f5)', () => {
  it('publishSession يرسل للجهاز الآخر فقط، وpull يتبنّى ويؤكّد', async () => {
    // جهازان مسجّلان فقط: نزيل DC المؤقتة حتى لا تُعدّ هدفاً للنشر
    delete globalThis.RasanPrekeys;
    db.prepare('DELETE FROM devices WHERE user_id = 1 AND device = ?').run(DC);
    const storeA = memStore();
    globalThis.RasanDevices.attach(storeA);
    await globalThis.RasanDevices.register({ deviceId: DA, userId: 1, api: ctx.apiFor(1) });
    const storeB = memStore();
    globalThis.RasanDevices.attach(storeB);
    await globalThis.RasanDevices.register({ deviceId: DB_, userId: 1, api: ctx.apiFor(1) });

    const saved = [];
    const registered = [];
    globalThis.RasanRatchet = {
      save: async (s) => { saved.push(s); },
      registerDevice: async (conv, peer) => { registered.push([conv, peer]); },
    };

    globalThis.RasanDevices.attach(storeA);
    const pub = await globalThis.RasanDevices.publishSession({
      convId: 7, deviceId: DA, api: ctx.apiFor(1),
      session: { convId: 7, peerDevice: PEER, state: { n: 1 } },
    });
    expect(pub.sent).toBe(1);

    const row = db.prepare('SELECT * FROM device_sync WHERE user_id = 1').get();
    expect(row.from_device).toBe(DA);
    expect(row.to_device).toBe(DB_);
    expect(row.kind).toBe('ratchet');
    expect(row.used_at).toBeNull();
    // الخادم لا يرى المحتوى
    expect(String(row.ciphertext)).not.toContain('peerDevice');

    globalThis.RasanDevices.attach(storeB);
    const first = await globalThis.RasanDevices.pull({ deviceId: DB_, api: ctx.apiFor(1) });
    expect(first.applied).toEqual([{ convId: 7, peerDevice: PEER }]);
    expect(first.acked).toBe(1);
    expect(saved[0]).toMatchObject({ convId: 7, peerDevice: PEER });
    expect(registered[0]).toEqual([7, PEER]);
    expect(db.prepare('SELECT used_at FROM device_sync WHERE user_id = 1').get().used_at).not.toBeNull();

    const second = await globalThis.RasanDevices.pull({ deviceId: DB_, api: ctx.apiFor(1) });
    expect(second.applied).toEqual([]);
    expect(second.acked).toBe(0);
  });

  it('مظروف تالف لا يعلق للأبد: يُؤكَّد ويُترك مع خطأ في السجل', async () => {
    delete globalThis.RasanPrekeys;
    globalThis.RasanDevices.attach(memStore());
    await globalThis.RasanDevices.register({ deviceId: DE, userId: 2, api: ctx.apiFor(2) });
    db.prepare(`INSERT INTO device_sync (user_id, from_device, to_device, kind, conv_id, ciphertext, iv, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(2, DA, DE, 'ratchet', 5, 'AAAA', 'AAAA', Date.now());
    globalThis.RasanDevices.attach(memStore());
    const r = await globalThis.RasanDevices.pull({ deviceId: DE, api: ctx.apiFor(2) });
    expect(r.applied).toEqual([]);
    // لا يعلق: يُؤكَّد رغم فشل فكّه
    expect(r.acked).toBe(1);
    expect(db.prepare('SELECT used_at FROM device_sync WHERE user_id = 2').get().used_at).not.toBeNull();
  });

  it('الخادم يرفض: نفس الجهاز، جهاز غير مملوك، ملغى، نوع/حجم/معرّف خاطئ', async () => {
    const good = { fromDevice: DA, toDevice: DB_, kind: 'ratchet', convId: 7, ciphertext: 'QUJD', iv: 'QUJD' };
    const same = await ctx.call('/devices/sync', { method: 'POST', token: 1, body: { ...good, toDevice: DA } });
    expect(same.status).toBe(400);
    expect(same.data.error).toBe('same_device');

    const foreign = await ctx.call('/devices/sync', { method: 'POST', token: 1, body: { ...good, toDevice: PEER } });
    expect(foreign.status).toBe(403);
    expect(foreign.data.error).toBe('device_not_owned');

    const badKind = await ctx.call('/devices/sync', { method: 'POST', token: 1, body: { ...good, kind: 'x' } });
    expect(badKind.status).toBe(400);
    const badConv = await ctx.call('/devices/sync', { method: 'POST', token: 1, body: { ...good, convId: 1.5 } });
    expect(badConv.status).toBe(400);
    const bigCt = await ctx.call('/devices/sync', { method: 'POST', token: 1, body: { ...good, ciphertext: 'A'.repeat(70001) } });
    expect(bigCt.status).toBe(400);
    const bigIv = await ctx.call('/devices/sync', { method: 'POST', token: 1, body: { ...good, iv: 'A'.repeat(65) } });
    expect(bigIv.status).toBe(400);

    // إلغاء DC ثم الإرسال إليه → 409
    globalThis.RasanDevices.attach(memStore());
    await globalThis.RasanDevices.register({ deviceId: DC, userId: 1, api: ctx.apiFor(1) });
    const rev = await globalThis.RasanDevices.revoke({ deviceId: DC, api: ctx.apiFor(1) });
    expect(rev).toEqual({ ok: true });
    const toRevoked = await ctx.call('/devices/sync', { method: 'POST', token: 1, body: { ...good, toDevice: DC } });
    expect(toRevoked.status).toBe(409);
    expect(toRevoked.data.error).toBe('device_revoked');
    // لا جهاز بدون إلغاء يعيد 404
    const notFound = await ctx.call(`/devices/${DC}`, { method: 'DELETE', token: 2 });
    expect(notFound.status).toBe(404);
  });
});

describe('RasanDevices — القائمة والسحب/التأكيد', () => {
  it('list يعيد أجهزة المستخدم فقط، ويحمل verified/revokedAt', async () => {
    const list = await globalThis.RasanDevices.list({ api: ctx.apiFor(1) });
    expect(list.has(DA)).toBe(true);
    expect(list.has(DB_)).toBe(true);
    expect(list.get(DA).verified).toBe(true);
    expect(list.get(DC).revokedAt).not.toBeNull();
    expect(list.has(PEER)).toBe(false);
    const bob = await ctx.call('/devices', { token: 2 });
    expect(bob.status).toBe(200);
    // عزل المستخدمين: أجهزة المستخدم 1 لا تظهر للمستخدم 2
    const bobDevices = (bob.data.devices || []).map((d) => d.device);
    expect(bobDevices).not.toContain(DA);
    expect(bobDevices).not.toContain(DB_);
    expect(bobDevices).not.toContain(DC);
  });

  it('GET /devices/sync يرفض معرّفاً خاطئاً أو جهازاً غير مملوك', async () => {
    const bad = await ctx.call('/devices/sync?device=zzz', { token: 1 });
    expect(bad.status).toBe(400);
    const foreign = await ctx.call(`/devices/sync?device=${PEER}`, { token: 1 });
    expect(foreign.status).toBe(403);
  });

  it('ack يتحقق من الشكل ولا يؤكّد صفوف مستخدم آخر', async () => {
    const bad = await ctx.call('/devices/sync/ack', { method: 'POST', token: 1, body: { device: DA, ids: [0] } });
    expect(bad.status).toBe(400);
    const badShape = await ctx.call('/devices/sync/ack', { method: 'POST', token: 1, body: { device: DA, ids: 'x' } });
    expect(badShape.status).toBe(400);
    const info = db.prepare(`INSERT INTO device_sync (user_id, from_device, to_device, kind, conv_id, ciphertext, iv, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(2, DA, DB_, 'ratchet', 7, 'QUJD', 'QUJD', Date.now());
    const cross = await ctx.call('/devices/sync/ack', { method: 'POST', token: 1, body: { device: DA, ids: [Number(info.lastInsertRowid)] } });
    expect(cross.status).toBe(200);
    expect(cross.data.acked).toBe(0);
    expect(db.prepare('SELECT used_at FROM device_sync WHERE id = ?').get(Number(info.lastInsertRowid)).used_at).toBeNull();
  });
});

describe('عقد المصدر — الربط بين العميل والخادم', () => {
  it('نص التوقيع متطابق حرفياً في الطرفين', () => {
    const client = readSrc('web/devices.js');
    const server = readSrc('server/f5.js');
    expect(client).toContain('rasan-device-v1|user:');
    expect(client).toContain('/no_signing_key/');
    expect(server).toContain('rasan-device-v1|user:${req.user.id}|device:${device}|wrap:${wrapPub}');
    expect(client).not.toContain('MAX(');
    expect(server).toContain('MAX(devices.verified, excluded.verified)');
  });
});
