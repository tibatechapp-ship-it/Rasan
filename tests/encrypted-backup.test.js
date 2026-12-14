// F5 — النسخة الاحتياطية المشفّرة: استعادة الحساب على جهاز جديد.
// يغطي: collect (تخطّي ratchet:meta:_device + سقف MAX_KEYS)، create/restore
// (جهاز جديد يحتفظ بمعرّفه)، upload payload (بلا عبارة مرور أبداً)، ومسارات
// الخادم PUT/GET/DELETE /backup مع تحقق scrypt/pbkdf2 على bootF5.
import {
  readSrc, loadGlobal, memStore, seedUser, bootF5,
} from './f5-helpers';

const PW = 'correct horse battery staple';
const DEV_OLD = 'd' + '1'.repeat(32);
const DEV_NEW = 'd' + '2'.repeat(32);

let server;
let userId;

beforeAll(async () => {
  loadGlobal('web/crypto.js');
  loadGlobal('web/scrypt.js');
  loadGlobal('web/vault.js');
  loadGlobal('web/encrypted-backup.js');
  server = await bootF5();
  seedUser(server.db, 1, 'backup_user');
  userId = 1;
});

afterAll(async () => { if (server) await server.close(); });

const B = () => globalThis.RasanBackup;

// متجر جهاز قديم: مفاتيح هوية + جلسة ratchet + سر at-rest محلي.
function oldDeviceStore() {
  return memStore({
    deviceId: DEV_OLD,
    myKeypair: { publicKey: 'ik-pub', privateKey: 'ik-priv' },
    'signingKey': { publicKey: 'sg-pub', privateKey: 'sg-priv' },
    ['ratchet:s:c1:' + DEV_OLD]: { dhsPub: 'p', dhsPriv: 's', rk: 'rk1' },
    'ratchet:meta:_device': { atrest: 'device-bound-secret' },
    'ratchet:meta:c1': { primary: DEV_OLD },
  });
}
const listOf = (store) => async () => [...store._map.keys()];
const getOf = (store) => async (k) => store.get(k);

describe('collect', () => {
  it('copies logical state but skips the device-bound at-rest secret', async () => {
    const s = oldDeviceStore();
    const state = await B().collect({ list: listOf(s), get: getOf(s) });
    expect(Object.keys(state).sort()).toEqual([
      'deviceId', 'myKeypair', 'ratchet:meta:c1', 'ratchet:s:c1:' + DEV_OLD, 'signingKey',
    ]);
    expect(state).not.toHaveProperty('ratchet:meta:_device');
  });

  it('refuses more than MAX_KEYS entries', async () => {
    const keys = Array.from({ length: B().MAX_KEYS + 1 }, (_, i) => 'k' + i);
    await expect(B().collect({ list: async () => keys, get: async () => 1 }))
      .rejects.toThrow(/too many keys/);
  });
});

describe('create -> upload -> restore round-trip', () => {
  it('restores the same state on a new device under its own deviceId', async () => {
    const s = oldDeviceStore();
    const backup = await B().create({
      passphrase: PW, list: listOf(s), get: getOf(s), deviceId: DEV_OLD,
    });
    expect(backup).toMatchObject({ kdf: 'scrypt', payloadVersion: 1 });

    // upload maps to the server's v2 shape — the passphrase is NOT in it.
    let sentPath = null; let sentBody = null;
    const api = async (path, opts) => {
      sentPath = path; sentBody = JSON.parse(opts.body); return { ok: true };
    };
    await B().upload({ backup, api });
    expect(sentPath).toBe('/api/backup');
    expect(sentBody).toMatchObject({ version: 2, kdf: 'scrypt', iterations: backup.N });
    expect(JSON.stringify(sentBody)).not.toContain(PW);
    expect(Object.keys(sentBody).sort()).toEqual(
      ['ciphertext', 'iterations', 'iv', 'kdf', 'salt', 'version'],
    );

    // restore into a fresh device that already has its OWN deviceId.
    const fresh = memStore({ deviceId: DEV_NEW });
    const res = await B().restore({
      remote: { ...sentBody },
      passphrase: PW,
      put: async (k, v) => { await fresh.put(k, v); },
      deviceId: DEV_NEW,
    });
    expect(res.ok).toBe(true);
    expect(res.fromDevice).toBe(DEV_OLD);
    expect(await fresh.get('deviceId')).toBe(DEV_NEW); // معرّف الجهاز الجديد لا يُستبدل
    expect(await fresh.get('myKeypair')).toMatchObject({ privateKey: 'ik-priv' });
    expect(await fresh.get('ratchet:s:c1:' + DEV_OLD)).toBeTruthy();
    expect(res.written).toBe(4);
  });

  it('refuses a wrong passphrase and a non-backup payload', async () => {
    const s = oldDeviceStore();
    const backup = await B().create({ passphrase: PW, list: listOf(s), get: getOf(s) });
    const remote = {
      kdf: 'scrypt', iterations: backup.N, salt: backup.salt, iv: backup.iv, ciphertext: backup.ct,
    };
    await expect(B().restore({ remote, passphrase: 'nope nope nope', put: async () => {} }))
      .rejects.toThrow();
    await expect(B().upload({ backup: { kdf: 'pbkdf2' }, api: async () => ({}) }))
      .rejects.toThrow(/bad envelope/);
    await expect(B().restore({ remote: { kdf: 'pbkdf2' }, passphrase: PW, put: async () => {} }))
      .rejects.toThrow(/no scrypt backup/);
  });
});

describe('server /backup routes', () => {
  it('stores and returns the opaque blob, then deletes it', async () => {
    const api = server.apiFor(userId);
    const blob = {
      version: 2, kdf: 'scrypt', iterations: 1024,
      salt: Buffer.alloc(16, 1).toString('base64'),
      iv: Buffer.alloc(12, 2).toString('base64'),
      ciphertext: Buffer.from('opaque-bytes').toString('base64'),
    };
    expect((await api('/backup', { method: 'PUT', body: JSON.stringify(blob) })).ok).toBe(true);

    const got = await api('/backup');
    expect(got).toMatchObject({ version: 2, kdf: 'scrypt', iterations: 1024, ciphertext: blob.ciphertext });
    expect(got).toHaveProperty('createdAt');

    expect((await api('/backup', { method: 'DELETE' })).ok).toBe(true);
    await expect(api('/backup')).rejects.toThrow('not_found');
  });

  it('validates version, kdf and cost before writing', async () => {
    const api = server.apiFor(userId);
    const base = {
      version: 2, kdf: 'scrypt', iterations: 1024,
      salt: Buffer.alloc(16, 1).toString('base64'),
      iv: Buffer.alloc(12, 2).toString('base64'),
      ciphertext: 'AAEC',
    };
    await expect(api('/backup', { method: 'PUT', body: JSON.stringify({ ...base, version: 0 }) }))
      .rejects.toThrow('bad version');
    await expect(api('/backup', { method: 'PUT', body: JSON.stringify({ ...base, kdf: 'argon2' }) }))
      .rejects.toThrow('bad kdf');
    await expect(api('/backup', { method: 'PUT', body: JSON.stringify({ ...base, iterations: 1000 }) }))
      .rejects.toThrow('bad scrypt cost'); // ليست قوة 2
    await expect(api('/backup', { method: 'PUT', body: JSON.stringify({ ...base, iterations: 500000 }) }))
      .rejects.toThrow('bad scrypt cost'); // ليس قوة 2
    await expect(api('/backup', { method: 'PUT', body: JSON.stringify({ ...base, iv: Buffer.alloc(8).toString('base64') }) }))
      .rejects.toThrow('bad iv');
    await expect(api('/backup', { method: 'PUT', body: JSON.stringify({ ...base, salt: Buffer.alloc(8).toString('base64') }) }))
      .rejects.toThrow('bad salt');
    // pbkdf2 يبقى مدعوماً للمفاتيح القديمة بحدوده الخاصة.
    await expect(api('/backup', {
      method: 'PUT', body: JSON.stringify({ ...base, kdf: 'pbkdf2', iterations: 600000 }),
    })).resolves.toMatchObject({ ok: true });
  });

  it('scopes the backup to its owner', async () => {
    seedUser(server.db, 2, 'other_user');
    seedUser(server.db, 3, 'third_user'); // مالك بلا نسخة بعد (بقية الاختبارات تكتب لمستخدم 1)
    const mine = server.apiFor(3);
    const theirs = server.apiFor(2);
    await theirs('/backup', {
      method: 'PUT',
      body: JSON.stringify({
        version: 2, kdf: 'scrypt', iterations: 1024,
        salt: Buffer.alloc(16, 3).toString('base64'),
        iv: Buffer.alloc(12, 4).toString('base64'),
        ciphertext: 'AAAA',
      }),
    });
    await expect(mine('/backup')).rejects.toThrow('not_found');
    expect(await theirs('/backup')).toMatchObject({ version: 2, kdf: 'scrypt', iterations: 1024 });
  });
});

describe('source contract — the server never sees the passphrase', () => {
  it('web module seals locally and server route has no kdf derivation', () => {
    expect(readSrc('web/encrypted-backup.js')).toContain('RasanVault.sealText');
    const srv = readSrc('server/f5.js');
    const start = srv.indexOf('router.put("/backup"');
    const fn = srv.slice(start, srv.indexOf('router.delete("/backup"'));
    expect(fn).not.toMatch(/scrypt\(|passphrase|deriveKey/i);
  });
});
