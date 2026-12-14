// F5 — PQXDH: ML-KEM-768 طبقة هجينة فوق X3DH.
// يغطي: وحدة ML-KEM المباعة (أحجام FIPS 203)، RasanPQ (ثبات المفاتيح/البصمة)،
// تقارب initiator/responder، ربط السرّ بـconvId، بندل prekeys يحمل pqPub،
// ومصافحة كاملة هجينة بين طرفين ثم ratchet يعمل في الاتجاهين — مع اختبار سلبي
// يثبت أن الرأس بلا pq لا يفتح نفس الجلسة.
import { readSrc, loadGlobal, memStore } from './f5-helpers';

const DEV_A = 'd' + 'a'.repeat(32);
const DEV_B = 'd' + 'b'.repeat(32);
const CONV = 'conv-pq-1';
const CONV2 = 'conv-pq-2';

beforeAll(() => {
  loadGlobal('web/crypto.js');
  loadGlobal('web/mlkem.js');
  loadGlobal('web/ratchet.js');
  loadGlobal('web/postquantum.js');
  loadGlobal('web/prekeys.js');
});

const C = () => globalThis.RasanCrypto;
const KEM = () => globalThis.RasanMlKem;
const PQ = () => globalThis.RasanPQ;
const PK = () => globalThis.RasanPrekeys;
const R = () => globalThis.RasanRatchet;

const attachAll = (store) => {
  PQ().attach(store);
  PK().attach(store);
  R().attach(store);
};
const meta = (conv, dev, id) => ({ conversationId: conv, senderId: id, senderDevice: dev });

describe('ML-KEM-768 (FIPS 203) vendored module', () => {
  it('exposes ML-KEM-768 with FIPS 203 sizes', () => {
    expect(KEM().ALG).toBe('ML-KEM-768');
    const { publicKey, secretKey } = KEM().keygen();
    expect(publicKey.length).toBe(1184);
    expect(secretKey.length).toBe(2400);
    const { cipherText, sharedSecret } = KEM().encapsulate(publicKey);
    expect(cipherText.length).toBe(1088);
    expect(sharedSecret.length).toBe(32);
    const ss2 = KEM().decapsulate(cipherText, secretKey);
    expect(Buffer.from(ss2).toString('hex')).toBe(Buffer.from(sharedSecret).toString('hex'));
  });
});

describe('RasanPQ local material', () => {
  it('ensureKeys persists under pqKeys and stays stable', async () => {
    const s = memStore();
    attachAll(s);
    const a = await PQ().ensureKeys();
    const b = await PQ().ensureKeys();
    expect(s._map.has(PQ()._keysKey)).toBe(true);
    expect(a.publicKey).toBe(b.publicKey);
    expect(a.alg).toBe('ML-KEM-768');
    expect(Buffer.from(a.publicKey, 'base64').length).toBe(1184);
  });

  it('fingerprint is a stable 16-char digest of the public key', async () => {
    const s = memStore();
    attachAll(s);
    const f1 = await PQ().fingerprint();
    const f2 = await PQ().fingerprint();
    expect(f1).toMatch(/^[A-Za-z0-9+/]{16}$/);
    expect(f2).toBe(f1);
  });
});

describe('PQXDH hybrid secret', () => {
  it('initiator and responder converge on the same key', async () => {
    const alice = memStore(); const bob = memStore();
    PQ().attach(alice); const alicePub = await PQ().publicKey();
    PQ().attach(bob); await PQ().ensureKeys();

    const skB64 = C().b64(crypto.getRandomValues(new Uint8Array(32)));
    PQ().attach(bob);
    const hy = await PQ().initiator({ skB64, peerPqPub: alicePub, convId: CONV });

    PQ().attach(alice);
    const back = await PQ().responder({ skB64, pqCt: hy.pqCt, convId: CONV });
    expect(back.sk).toBe(hy.sk);
  });

  it('binds the derived key to the conversation id', async () => {
    const alice = memStore(); const bob = memStore();
    PQ().attach(alice); const alicePub = await PQ().publicKey();
    PQ().attach(bob); await PQ().ensureKeys();
    const skB64 = C().b64(crypto.getRandomValues(new Uint8Array(32)));
    const one = await PQ().initiator({ skB64, peerPqPub: alicePub, convId: CONV });
    const two = await PQ().initiator({ skB64, peerPqPub: alicePub, convId: CONV2 });
    expect(one.sk).not.toBe(two.sk);
  });

  it('rejects a missing peer key or missing ciphertext', async () => {
    const s = memStore(); attachAll(s); await PQ().ensureKeys();
    await expect(PQ().initiator({ skB64: 'AAAA', peerPqPub: null, convId: CONV }))
      .rejects.toThrow(/no pq key/);
    await expect(PQ().responder({ skB64: 'AAAA', pqCt: null, convId: CONV }))
      .rejects.toThrow(/missing pq ciphertext/);
  });
});

describe('prekeys bundle carries pqPub', () => {
  it('buildBundle includes a 1184-byte pqPub when the module is present', async () => {
    const s = memStore(); attachAll(s);
    const keys = await C().genKeypair();
    const bundle = await PK().buildBundle({ myKeys: keys, deviceId: DEV_A });
    expect(typeof bundle.pqPub).toBe('string');
    expect(Buffer.from(bundle.pqPub, 'base64').length).toBe(1184);
  });

  it('legacy client without the PQ module publishes pqPub = null', async () => {
    const s = memStore(); attachAll(s);
    const keys = await C().genKeypair();
    const saved = globalThis.RasanPQ;
    delete globalThis.RasanPQ;
    try {
      const bundle = await PK().buildBundle({ myKeys: keys, deviceId: DEV_A });
      expect(bundle.pqPub).toBeNull();
    } finally {
      globalThis.RasanPQ = saved;
    }
  });
});

describe('full hybrid handshake between two devices', () => {
  it('initiator header carries pq and both ratchets talk', async () => {
    const sA = memStore(); const sB = memStore();

    // أليس: تحضير البندل المنشور.
    attachAll(sA);
    const aliceKeys = await C().genKeypair();
    const aliceBundle = await PK().buildBundle({ myKeys: aliceKeys, deviceId: DEV_A });

    // بوب: يبادر بجلسة X3DH+P Q ضد بندل أليس.
    attachAll(sB);
    const bobKeys = await C().genKeypair();
    const bob = await PK().initiatorSession({
      convId: CONV, peerUsername: 'alice', myKeys: bobKeys, deviceId: DEV_B,
      api: async () => aliceBundle,
    });
    const hdr = JSON.parse(bob.header);
    expect(hdr.pq).toBeTruthy();
    expect(Buffer.from(hdr.pq, 'base64').length).toBe(1088);
    expect(bob.reused).toBe(false);

    // أليس: تستقبل الرأس وتشتق نفس السرّ.
    attachAll(sA);
    const alice = await PK().acceptHeader({
      convId: CONV, header: bob.header, myKeys: aliceKeys, expectedIk: bobKeys.publicKey,
    });

    // ratchet يعمل في الاتجاهين.
    const sealed = await R().encrypt(bob.session, 'مرحبا PQ', meta(CONV, DEV_B, 2));
    expect(await R().decrypt(alice, sealed, meta(CONV, DEV_B, 2))).toBe('مرحبا PQ');
    const reply = await R().encrypt(alice, 'هجين يعمل', meta(CONV, DEV_A, 1));
    expect(await R().decrypt(bob.session, reply, meta(CONV, DEV_A, 1))).toBe('هجين يعمل');
  });

  it('a header stripped of pq derives a different key and cannot decrypt', async () => {
    const sA = memStore(); const sB = memStore();

    attachAll(sA);
    const aliceKeys = await C().genKeypair();
    const aliceBundle = await PK().buildBundle({ myKeys: aliceKeys, deviceId: DEV_A });
    attachAll(sA);

    attachAll(sB);
    const bobKeys = await C().genKeypair();
    const bob = await PK().initiatorSession({
      convId: CONV2, peerUsername: 'alice', myKeys: bobKeys, deviceId: DEV_B,
      api: async () => aliceBundle,
    });
    const stripped = { ...JSON.parse(bob.header), pq: null };

    attachAll(sA);
    const aliceWrong = await PK().acceptHeader({
      convId: CONV2, header: stripped, myKeys: aliceKeys, expectedIk: bobKeys.publicKey,
    });
    const sealed = await R().encrypt(bob.session, 'سر', meta(CONV2, DEV_B, 2));
    await expect(R().decrypt(aliceWrong, sealed, meta(CONV2, DEV_B, 2)))
      .rejects.toThrow();
  });
});

describe('source contract', () => {
  it('hybrid layer activates only when the peer published a pq key', () => {
    const src = readSrc('web/prekeys.js');
    expect(src).toContain('if (peer.pqPub && typeof RasanPQ !== "undefined")');
    expect(src).toContain('if (h.pq)');
  });

  it('derivation is domain-separated by the protocol info string', () => {
    expect(readSrc('web/postquantum.js')).toContain('rasan-pqxdh-v1');
  });

  it('the PQ private key never ships to the server', () => {
    const bundleSrc = readSrc('web/prekeys.js');
    // buildBundle يعيد publicKey فقط — لا secretKey في أي حقل مرسل.
    const start = bundleSrc.indexOf('async function buildBundle');
    const end = bundleSrc.indexOf('async function publish');
    const fn = bundleSrc.slice(start, end);
    expect(fn).not.toMatch(/secretKey/);
  });
});
