// F4 — تشفير البيانات الحساسة في IndexedDB على الجهاز (PBKDF2-SHA256 600k).
// القيم الحساسة (myKeypair/myKeypair_prev/selfStoryKey) تُخزَّن مشفّرة؛ غيرها نص.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const atrestSrc = read('web/atrest.js');
const appSrc = read('web/app.js');
const htmlSrc = read('web/index.html');

beforeAll(() => {
  const mk = new Function('window', 'localStorage', 'crypto', 'btoa', 'atob', `${atrestSrc}\nreturn window.RasanAtRest;`);
  globalThis.RasanAtRest = mk({}, globalThis.localStorage, globalThis.crypto, globalThis.btoa, globalThis.atob);
});

describe('تشفير الحقول الحساسة على الجهاز', () => {
  it('seal/open يعيدان نفس JSON ولا يظهر المفتاح الخاص كنص في المخزون', async () => {
    const kp = { pub: 'PUBKEY', priv: 'SUPER-SECRET-PRIV', created: 123 };
    const sealed = await globalThis.RasanAtRest.sealJson('myKeypair', kp);
    expect(sealed.startsWith('r1:')).toBe(true);
    expect(sealed).not.toContain('SUPER-SECRET-PRIV');
    expect(sealed).not.toContain('PUBKEY');
    expect(await globalThis.RasanAtRest.openJson('myKeypair', sealed)).toEqual(kp);
  });

  it('قيمة قديمة غير مشفّرة تُقرأ كما هي، والقيمة التالفة تعيد null بلا رمي', async () => {
    const legacy = { priv: 'old-plain' };
    expect(await globalThis.RasanAtRest.openJson('myKeypair', legacy)).toEqual(legacy);
    expect(await globalThis.RasanAtRest.open('r1:not-json')).toBe(null);
    const sealed = await globalThis.RasanAtRest.sealJson('myKeypair', { a: 1 });
    const tampered = sealed.slice(0, -4) + 'AAAA';
    expect(await globalThis.RasanAtRest.openJson('myKeypair', tampered)).toBe(null);
  });

  it('PBKDF2-SHA256 بدورات 600000 وملح عشوائي مختلف لكل عملية', async () => {
    expect(atrestSrc).toMatch(/ITERATIONS = 600000/);
    expect(atrestSrc).toMatch(/name: "PBKDF2", salt: unb64\(saltB64\), iterations: ITERATIONS, hash: "SHA-256"/);
    const a = await globalThis.RasanAtRest.seal('x');
    const b = await globalThis.RasanAtRest.seal('x');
    expect(a).not.toBe(b); // ملح/IV عشوائيان — لا نص مشفّر متطابق
    expect(await globalThis.RasanAtRest.open(a)).toBe('x');
  });

  it('قائمة الحساسة محددة، وغير الحساس (deviceId) يبقى نصاً واضحاً', () => {
    expect(globalThis.RasanAtRest.SENSITIVE).toEqual(['myKeypair', 'myKeypair_prev', 'selfStoryKey']);
    expect(globalThis.RasanAtRest.isSensitive('deviceId')).toBe(false);
    expect(globalThis.RasanAtRest.isSensitive('selfStoryKey')).toBe(true);
  });

  it('idbPut/idbGet يشفّران الحساس فقط ويحافظان على التوافق', () => {
    expect(appSrc).toMatch(/async function idbPut\(key, val\) \{\s*\n  if \(_atRest\(key\)\)/);
    expect(appSrc).toMatch(/val = await RasanAtRest\.sealJson\(key, val\)/);
    expect(appSrc).toMatch(/v = await RasanAtRest\.openJson\(key, v\)/);
    expect(appSrc).toMatch(/const _atRest = \(k\) => typeof RasanAtRest !== "undefined" && RasanAtRest\.isSensitive\(k\)/);
    // تحميل الوحدة قبل app.js
    expect(htmlSrc).toMatch(/<script src="\/atrest\.js"><\/script>[\s\S]{0,2500}<script src="\/app\.js"><\/script>/);
  });
});
