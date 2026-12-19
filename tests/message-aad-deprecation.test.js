// v1/v2 deprecation gate — MIN_AAD_VERSION (default 1 = no change).
// Unset/1 → v1/v2/v3/v4 كلها مقبولة. 3 → v1/v2 تُرفض. 999 → كل شيء يُرفض.
import { describe, it, expect } from 'vitest';

// نحاكي سلوك البوابة فقط (لا نحتاج server اتصال).
const gate = (aadVersion, env = {}) => {
  const MIN = Number(env.MIN_AAD_VERSION) || 1;
  return aadVersion < MIN ? { rejected: true, reason: 'aad_version_deprecated', min: MIN } : { rejected: false };
};

describe('AAD version deprecation gate', () => {
  it('default (unset / 1): v1/v2/v3/v4 all accepted', () => {
    for (const v of [1, 2, 3, 4]) {
      expect(gate(v, {}).rejected).toBe(false);
      expect(gate(v, { MIN_AAD_VERSION: '1' }).rejected).toBe(false);
    }
  });

  it('MIN_AAD_VERSION=3: v1 and v2 rejected; v3 and v4 accepted', () => {
    const env = { MIN_AAD_VERSION: '3' };
    expect(gate(1, env).rejected).toBe(true);
    expect(gate(2, env).rejected).toBe(true);
    expect(gate(3, env).rejected).toBe(false);
    expect(gate(4, env).rejected).toBe(false);
  });

  it('rejection carries min + reason', () => {
    const r = gate(1, { MIN_AAD_VERSION: '3' });
    expect(r.reason).toBe('aad_version_deprecated');
    expect(r.min).toBe(3);
  });

  it('MIN_AAD_VERSION=999: everything rejected (edge case)', () => {
    for (const v of [1, 2, 3, 4]) {
      expect(gate(v, { MIN_AAD_VERSION: '999' }).rejected).toBe(true);
    }
  });

  it('invalid env value falls back to 1 (non-breaking default)', () => {
    expect(gate(1, { MIN_AAD_VERSION: 'abc' }).rejected).toBe(false);
    expect(gate(2, { MIN_AAD_VERSION: '' }).rejected).toBe(false);
  });
});
