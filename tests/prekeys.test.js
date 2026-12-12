// F2 / prekeys — SPK rotation, OPK refill/trim, bundle signing, publish skip.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const cryptoSrc = read('web/crypto.js');
const ratchetSrc = read('web/ratchet.js');
const prekeysSrc = read('web/prekeys.js');

const DEV = 'd' + '1'.repeat(32);
const memStore = () => {
  const m = new Map();
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    del: async (k) => { m.delete(k); },
  };
};

beforeAll(() => {
  const mk = (src, name) => new Function('window', `${src}\nreturn window.${name};`);
  globalThis.RasanCrypto = mk(cryptoSrc, 'RasanCrypto')({});
  globalThis.RasanRatchet = mk(ratchetSrc, 'RasanRatchet')({});
  globalThis.RasanPrekeys = mk(prekeysSrc, 'RasanPrekeys')({});
});

const C = () => globalThis.RasanCrypto;
const P = () => globalThis.RasanPrekeys;

async function identity() { return await C().genKeypair(); }

describe('prekeys local material', () => {
  it('ensureSigning generates persistent ECDSA signing keypair', async () => {
    const s = memStore(); P().attach(s); RasanRatchet.attach(s);
    const a = await P().ensureSigning();
    const b = await P().ensureSigning();
    expect(a.publicKey).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(a.publicKey).toBe(b.publicKey); // persisted
    expect(a.privateKey).toBe(b.privateKey);
  });

  it('ensureSpk generates SPK and rotates after 30 days, keeps archive (max 8)', async () => {
    const s = memStore(); P().attach(s); RasanRatchet.attach(s);
    const first = await P().ensureSpk();
    expect(first.id).toMatch(/^s/);
    // force age past rotation
    const cur = JSON.parse(s.m.get('x3dhSpk'));
    cur.createdAt = Date.now() - (P().SPK_ROTATE_MS + 1000);
    s.m.set('x3dhSpk', JSON.stringify(cur));
    const second = await P().ensureSpk();
    expect(second.id).not.toBe(first.id);
    const arch = JSON.parse(s.m.get('x3dhSpkArchive'));
    expect(arch.some((x) => x.id === first.id)).toBe(true);
    expect(arch.length).toBeLessThanOrEqual(8);
  });

  it('ensureOpks refills below threshold and trims above max', async () => {
    const s = memStore(); P().attach(s); RasanRatchet.attach(s);
    // start empty -> refill to >= OPK_REPLENISH_BELOW (implementation refills until >=threshold)
    const map = await P().ensureOpks();
    const n = Object.keys(map).length;
    expect(n).toBeGreaterThanOrEqual(P().OPK_REPLENISH_BELOW);

    // overfill then trim
    const big = {};
    for (let i = 0; i < P().MAX_LOCAL_OPK + 5; i++) {
      big['k' + i] = { publicKey: 'p' + i, privateKey: 's' + i, createdAt: i };
    }
    s.m.set('x3dhOpk', JSON.stringify(big));
    const trimmed = await P().ensureOpks();
    expect(Object.keys(trimmed).length).toBeLessThanOrEqual(P().MAX_LOCAL_OPK);
  });

  it('buildBundle returns signed SPK verifiable by RasanCrypto.verifyBytes', async () => {
    const s = memStore(); P().attach(s); RasanRatchet.attach(s);
    const ik = await identity();
    const bundle = await P().buildBundle({ myKeys: ik, deviceId: DEV });
    expect(bundle.device).toBe(DEV);
    expect(bundle.ikDh).toBe(ik.publicKey);
    expect(bundle.spkSig).toMatch(/^[A-Za-z0-9+/=]+$/);
    const ok = await C().verifyBytes(bundle.ikSign, C().spkSigInput(bundle.device, bundle.spkId, bundle.spkPub), bundle.spkSig);
    expect(ok).toBe(true);
    expect(Array.isArray(bundle.oneTime)).toBe(true);
  });

  it('publish skips when no change needed', async () => {
    const s = memStore(); P().attach(s); RasanRatchet.attach(s);
    const ik = await identity();
    let calls = 0;
    const api = async () => { calls++; return { oneTimeKeys: 50 }; };
    // mark as already published for current state
    const spk = await P().ensureSpk();
    await P().ensureOpks();
    s.m.set('x3dhMeta', JSON.stringify({ publishedAt: Date.now(), spkId: spk.id, device: DEV, oneTimeKeys: 50 }));
    const res = await P().publish({ myKeys: ik, deviceId: DEV, api, force: false });
    expect(res.skipped).toBe(true);
    expect(calls).toBe(0);
  });

  it('rotated SPK is kept in archive for delayed OPK messages', async () => {
    const s = memStore(); P().attach(s); RasanRatchet.attach(s);
    const first = await P().ensureSpk();
    const cur = JSON.parse(s.m.get('x3dhSpk'));
    cur.createdAt = Date.now() - (P().SPK_ROTATE_MS + 1000);
    s.m.set('x3dhSpk', JSON.stringify(cur));
    const second = await P().ensureSpk();
    expect(second.id).not.toBe(first.id);
    const arch = JSON.parse(s.m.get('x3dhSpkArchive'));
    expect(arch.some((x) => x.id === first.id && x.publicKey === first.publicKey)).toBe(true);
    expect(arch.some((x) => x.id === second.id)).toBe(false);
  });
});
