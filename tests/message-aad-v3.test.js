// F2 / AAD v3 — format, tamper, v1/v2/v3 fallback, aadVersion selection.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const cryptoSrc = read('web/crypto.js');
const appSrc = read('web/app.js');

beforeAll(() => {
  const mk = (src, name) => new Function('window', `${src}\nreturn window.${name};`);
  globalThis.RasanCrypto = mk(cryptoSrc, 'RasanCrypto')({});
});

const C = () => globalThis.RasanCrypto;

describe('messageAadV3 format', () => {
  it('binds conversation/sender/device/type/nonce/counter/ratchetPub/msgNum', () => {
    const aad = C().messageAadV3({ conversationId: 7, senderId: 42, senderDevice: 'dabc1234', type: 'text', nonce: '00112233445566778899aabbccddeeff', counter: 3, ratchetPub: 'RKBASE64==', msgNum: 5 });
    expect(aad).toBe('rasan-v3|conv:7|from:42|device:dabc1234|type:text|nonce:00112233445566778899aabbccddeeff|counter:3|ratchet:RKBASE64==|n:5');
  });

  it('missing fields produce a distinct AAD (cannot match real binding)', () => {
    const good = C().messageAadV3({ conversationId: 1, senderId: 2, senderDevice: 'd1', type: 'text', nonce: 'n', counter: 1, ratchetPub: 'rk', msgNum: 0 });
    const missingRk = C().messageAadV3({ conversationId: 1, senderId: 2, senderDevice: 'd1', type: 'text', nonce: 'n', counter: 1, ratchetPub: '', msgNum: 0 });
    const missingDev = C().messageAadV3({ conversationId: 1, senderId: 2, senderDevice: '', type: 'text', nonce: 'n', counter: 1, ratchetPub: 'rk', msgNum: 0 });
    expect(missingRk).not.toBe(good);
    expect(missingDev).not.toBe(good);
  });
});

describe('AAD v3 tamper + fallback', () => {
  it('encrypt/decrypt roundtrip with v3 aad', async () => {
    const key = await C().generateGroupKey();
    const aad = C().messageAadV3({ conversationId: 10, senderId: 3, senderDevice: 'ddev1', type: 'text', nonce: '00112233445566778899aabbccddeeff', counter: 2, ratchetPub: 'rk-abc', msgNum: 1 });
    const sealed = await C().encrypt(key, 'hello', aad);
    await expect(C().decrypt(key, sealed.ciphertext, sealed.iv, aad)).resolves.toBe('hello');
  });

  it('tamper on ratchetPub/msgNum/counter fails decrypt', async () => {
    const key = await C().generateGroupKey();
    const nonce = '00112233445566778899aabbccddeeff';
    const base = { conversationId: 10, senderId: 3, senderDevice: 'ddev1', type: 'text', nonce, counter: 2, ratchetPub: 'rk-abc', msgNum: 1 };
    const aad = C().messageAadV3(base);
    const sealed = await C().encrypt(key, 'hello', aad);
    await expect(C().decrypt(key, sealed.ciphertext, sealed.iv, C().messageAadV3({ ...base, ratchetPub: 'rk-OTHER' }))).rejects.toThrow();
    await expect(C().decrypt(key, sealed.ciphertext, sealed.iv, C().messageAadV3({ ...base, msgNum: 2 }))).rejects.toThrow();
    await expect(C().decrypt(key, sealed.ciphertext, sealed.iv, C().messageAadV3({ ...base, counter: 9 }))).rejects.toThrow();
  });

  it('v1/v2/v3 fallback selection matches message metadata', () => {
    const hasSeq = (m) => (m.aadVersion === 2 || m.aad_version === 2) && m.senderDevice && Number.isInteger(m.counter);
    const hasRatchet = (m) => (m.aadVersion === 3 || m.aad_version === 3) && m.ratchetPub && Number.isInteger(m.msgNum);
    const pick = (m) => hasRatchet(m) ? 3 : hasSeq(m) ? 2 : 1;
    expect(pick({ aadVersion: 3, ratchetPub: 'rk', msgNum: 0, senderDevice: 'd1', counter: 1 })).toBe(3);
    expect(pick({ aadVersion: 2, senderDevice: 'd1', counter: 1 })).toBe(2);
    expect(pick({ nonce: 'n' })).toBe(1);
  });

  it('source keeps v3 fallback and defaults ratchet messages to v4', () => {
    // v3 يبقى للصفوف القديمة (fallback)؛ الرسائل الجديدة v4 (نوع مخفي)
    expect(appSrc).toContain("messageAadV3");
    expect(appSrc).toContain("messageAadV4");
    expect(appSrc).toMatch(/aadVersion: 4/);
    expect(appSrc).toContain("isRatchetMessage");
  });
});
