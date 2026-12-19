import { describe, it, expect } from 'vitest';
import aadGate from '../server/aad-gate.js';
const { enforceMinAadVersion } = aadGate;

function run(aadVersion, env) {
  const events = [];
  const ok = enforceMinAadVersion(aadVersion, (e) => events.push(e), env);
  return { ok, events };
}

describe('AAD deprecation gate (integration)', () => {
  it('default (unset) accepts v1–v4', () => {
    for (const v of [1, 2, 3, 4]) {
      const { ok, events } = run(v, {});
      expect(ok).toBe(true);
      expect(events).toEqual([]);
    }
  });
  it('MIN_AAD_VERSION=1 accepts v1–v4', () => {
    for (const v of [1, 2, 3, 4]) {
      expect(run(v, { MIN_AAD_VERSION: '1' }).ok).toBe(true);
    }
  });
  it('MIN_AAD_VERSION=3 rejects v1/v2, accepts v3/v4', () => {
    const env = { MIN_AAD_VERSION: '3' };
    for (const v of [1, 2]) {
      const { ok, events } = run(v, env);
      expect(ok).toBe(false);
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ reason: 'aad_version_deprecated', aadVersion: v, min: 3 });
    }
    for (const v of [3, 4]) expect(run(v, env).ok).toBe(true);
  });
  it('MIN_AAD_VERSION=999 rejects everything', () => {
    for (const v of [1, 2, 3, 4]) {
      expect(run(v, { MIN_AAD_VERSION: '999' }).ok).toBe(false);
    }
  });
  it('invalid env value falls back to default 1', () => {
    expect(run(1, { MIN_AAD_VERSION: 'abc' }).ok).toBe(true);
    expect(run(2, { MIN_AAD_VERSION: '' }).ok).toBe(true);
  });
});
