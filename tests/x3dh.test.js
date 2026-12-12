// F2 / X3DH — handshake, anti-MITM, OPK exhaustion, TOFU, bundle validation.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const cryptoSrc = read('web/crypto.js');
const ratchetSrc = read('web/ratchet.js');
const prekeysSrc = read('web/prekeys.js');

const DEV_A = 'd' + 'a'.repeat(32);
const DEV_B = 'd' + 'b'.repeat(32);

const memStore = () => {
  const m = new Map();
  return { get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, del: async (k) => { m.delete(k); } };
};

beforeAll(() => {
  const mk = (src, name) => new Function('window', `${src}\nreturn window.${name};`);
  globalThis.RasanCrypto = mk(cryptoSrc, 'RasanCrypto')({});
  globalThis.RasanRatchet = mk(ratchetSrc, 'RasanRatchet')({});
  globalThis.RasanPrekeys = mk(prekeysSrc, 'RasanPrekeys')({});
  RasanRatchet.attach(memStore());
  RasanPrekeys.attach(memStore());
});

const C = () => globalThis.RasanCrypto;
const P = () => globalThis.RasanPrekeys;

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

describe('X3DH handshake', () => {
  it('initiator and responder derive identical shared secret (with OPK)', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1');
    const init = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer });
    const resp = await C().x3dhResponder({
      myIdentityPriv: b.ik.privateKey, mySpkPriv: b.spk.privateKey, myOpkPriv: b.opk.privateKey,
      header: { ik: a.ik.publicKey, ek: init.ephemeralPub, opk: 'k1' },
    });
    expect(init.sk).toBe(resp.sk);
    expect(init.usedOpk).toBe(true);
    expect(init.sk).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('E2E: publish-like bundle -> handshake -> same secret', async () => {
    const a = await party(); const b = await party();
    // simulate server bundle shape
    const bundle = await bundleOf(b, DEV_B, 'spk-1', true);
    const init = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: bundle });
    const resp = await C().x3dhResponder({
      myIdentityPriv: b.ik.privateKey, mySpkPriv: b.spk.privateKey, myOpkPriv: b.opk.privateKey,
      header: { ik: a.ik.publicKey, ek: init.ephemeralPub, opk: bundle.opkId },
    });
    expect(init.sk).toBe(resp.sk);
  });
});

describe('SPK signature verification (anti-MITM)', () => {
  it('forged SPK signature -> rejected', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1');
    const forged = { ...peer, spkPub: (await C().genKeypair()).publicKey };
    await expect(C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: forged }))
      .rejects.toThrow(/spk signature invalid/);
  });

  it('missing ikSign with signed SPK -> rejected (no silent downgrade)', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1');
    const { ikSign, ...noSign } = peer;
    await expect(C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: noSign }))
      .rejects.toThrow(/signed spk without ikSign/);
  });
});

describe('TOFU / identity mismatch', () => {
  it('acceptHeader rejects when header IK differs from expected TOFU identity', async () => {
    // build a valid session material for B so acceptHeader can run
    const a = await party(); const b = await party();
    const bStore = memStore();
    // give B a known SPK in store
    const sign = await C().genSigningKeypair();
    const spk = await C().genKeypair();
    await bStore.put('x3dhSpk', JSON.stringify({ id: 's1', publicKey: spk.publicKey, privateKey: spk.privateKey, createdAt: Date.now() }));
    await bStore.put('x3dhOpk', JSON.stringify({}));
    P().attach(bStore);
    const init = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: { device: DEV_B, ikDh: b.ik.publicKey, ikSign: sign.publicKey, spkId: 's1', spkPub: spk.publicKey, spkSig: await C().signBytes(sign.privateKey, C().spkSigInput(DEV_B, 's1', spk.publicKey)), opkPub: null } });
    const header = { v: 1, device: DEV_A, ik: a.ik.publicKey, ek: init.ephemeralPub, spkId: 's1', opk: null };
    const wrongIk = (await C().genKeypair()).publicKey;
    await expect(P().acceptHeader({ convId: '9', header, myKeys: b.ik, expectedIk: wrongIk }))
      .rejects.toThrow(/identity mismatch/);
  });
});

describe('OPK exhaustion', () => {
  it('handshake succeeds without OPK (SPK-only)', async () => {
    const a = await party(); const b = await party();
    const peer = await bundleOf(b, DEV_B, 's1', false);
    const init = await C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer });
    const resp = await C().x3dhResponder({
      myIdentityPriv: b.ik.privateKey, mySpkPriv: b.spk.privateKey, myOpkPriv: null,
      header: { ik: a.ik.publicKey, ek: init.ephemeralPub, opk: null },
    });
    expect(init.usedOpk).toBe(false);
    expect(init.sk).toBe(resp.sk);
  });
});

describe('prekey bundle validation', () => {
  it('incomplete bundle -> clear error', async () => {
    const a = await party();
    await expect(C().x3dhInitiator({ myIdentityPriv: a.ik.privateKey, peer: { ikDh: 'x' } }))
      .rejects.toThrow(/bundle incomplete/);
  });
});
