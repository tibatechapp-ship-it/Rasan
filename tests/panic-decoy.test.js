// panic-decoy.test.js — F4: رمز التمويه (الوضع الثالث: unlock / decoy / wipe).
//
// العقد: قرار الإدخال له أولوية ثابتة — رمز الإضطرار (مسح) يتقدّم على رمز
// التمويه، والتمويه يتقدّم على القفل. رمز التمويه لا يمسح شيئاً ولا يمنح
// وصولاً: التطبيق يفتح واجهة فارغة، وأي إعادة تحميل تعيد شاشة القفل.

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// بيئة المتصفح المصغّرة التي يحتاجها web/panic.js (btoa/localStorage/...)
beforeAll(() => {
  if (typeof globalThis.localStorage === 'undefined') {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
      key: (i) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    };
  }
  if (typeof globalThis.sessionStorage === 'undefined') {
    const store = new Map();
    globalThis.sessionStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    };
  }
  if (typeof globalThis.btoa === 'undefined') {
    globalThis.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
    globalThis.atob = (s) => Buffer.from(s, 'base64').toString('binary');
  }
});

let panic;
beforeAll(async () => {
  panic = await import('../web/panic.js');
});

describe('web/panic.js — رمز التمويه', () => {
  it('evaluateEntry يميّز الأوضاع الثلاثة بلا تداخل', async () => {
    const lock = await panic.makePinRecord('1111');
    const duress = await panic.makePinRecord('2222');
    const decoy = await panic.makePinRecord('3333');
    expect(await panic.evaluateEntry('3333', lock, duress, decoy)).toBe('decoy');
    expect(await panic.evaluateEntry('1111', lock, duress, decoy)).toBe('unlock');
    expect(await panic.evaluateEntry('2222', lock, duress, decoy)).toBe('wipe');
    expect(await panic.evaluateEntry('9999', lock, duress, decoy)).toBe('deny');
  });

  it('التمويه يفوز على القفل عند تشابه السجلات القديمة', async () => {
    const record = await panic.makePinRecord('4444');
    expect(await panic.evaluateEntry('4444', record, null, record)).toBe('decoy');
  });

  it('غياب رمز التمويه يحافظ على السلوك القديم', async () => {
    const lock = await panic.makePinRecord('1111');
    expect(await panic.evaluateEntry('1111', lock, null, null)).toBe('unlock');
  });

  it('رمز التمويه لا يُشتق إلى نصه الأصلي في التخزين', async () => {
    const rec = await panic.makePinRecord('5555');
    expect(JSON.stringify(rec)).not.toContain('5555');
    expect(await panic.verifyPin('5555', rec)).toBe(true);
    expect(await panic.verifyPin('6666', rec)).toBe(false);
  });
});

describe('واجهة التمويه — عقد المصدر', () => {
  let indexPath;
  let appSrc;
  beforeAll(async () => {
    const root = join(import.meta.dirname, '..');
    indexPath = readFileSync(join(root, 'web/index.html'), 'utf8');
    appSrc = readFileSync(join(root, 'web/app.js'), 'utf8');
  });

  it('نافذة الخصوصية فيها حقل رمز التمويه وحالته', () => {
    expect(indexPath).toContain('id="decoy-new"');
    expect(indexPath).toContain('id="decoy-set"');
    expect(indexPath).toContain('id="panic-decoy-state"');
  });

  it('الدخول بوضع التمويه يفتح واجهة فارغة بلا طلبات ولا قاعدة اتصال', () => {
    expect(appSrc).toMatch(/function enterDecoyMode\(\)/);
    expect(appSrc).toMatch(/state\.convs = \[\];/);
    expect(appSrc).toMatch(/if \(isDecoyMode\(\)\) \{ enterDecoyMode\(\); return; \}/);
  });

  it('التمويه لا يستدعي أي مسح محلي', () => {
    const start = appSrc.indexOf('function enterDecoyMode()');
    const end = appSrc.indexOf('document.addEventListener("rasan:decoy"');
    const body = appSrc.slice(start, end);
    expect(body).not.toMatch(/wipe|clearRecord|removeItem\(/);
  });

  it('panic.js يرفع علم التمويه للجلسة فقط ويستمع لحدث الواجهة', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'web/panic.js'), 'utf8');
    expect(src).toContain('sessionStorage.setItem(DECOY_SESSION_FLAG, "1")');
    expect(src).toContain('dispatchEvent(new CustomEvent("rasan:decoy"))');
    expect(src).toContain('beforeunload');
  });
});
