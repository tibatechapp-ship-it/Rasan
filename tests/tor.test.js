// اختبارات F5 — Tor/Onion: نفس التطبيق عبر .onion بلا تسريب أصل خارجي.
// يغطي: كشف العنوان، السياسة، حراسة fetch، روابط نفس-الأصل، ومسار /api/onion.
import { readSrc, bootF5 } from './f5-helpers';

const ONION = 'a'.repeat(56) + '.onion';

async function loadTor() {
  // eslint-disable-next-line no-new-func
  new Function(readSrc('web/tor.js'))();
  return globalThis.RasanTor;
}

describe('RasanTor web module', () => {
  it('detects v3 onion hosts only', async () => {
    const T = await loadTor();
    expect(T.isOnion(ONION)).toBe(true);
    expect(T.isOnion(ONION.toUpperCase())).toBe(true);
    expect(T.isOnion('example.com')).toBe(false);
    expect(T.isOnion('short.onion')).toBe(false); // v2/ناقص = ليس عنوان v3
    expect(T.isOnion('')).toBe(false);
  });

  it('tightens policy on onion and relaxes on clearnet', async () => {
    const T = await loadTor();
    expect(T.policy(ONION)).toEqual({ onion: true, push: false, external: false, webrtc: false });
    expect(T.policy('chat.example.org')).toEqual({ onion: false, push: true, external: true, webrtc: true });
  });

  it('derives api/ws from the current origin instead of a hardcoded host', async () => {
    const T = await loadTor();
    const links = T.serviceLinks({ protocol: 'https:', host: ONION });
    expect(links).toEqual({ api: '/api', ws: `wss://${ONION}` });
    const http = T.serviceLinks({ protocol: 'http:', host: '127.0.0.1:8080' });
    expect(http.ws).toBe('ws://127.0.0.1:8080');
  });

  it('keeps relative urls and blocks cross-origin ones in onion mode', async () => {
    const T = await loadTor();
    expect(T.guardUrl('/api/messages', { host: ONION })).toBe('/api/messages');
    expect(T.guardUrl(`https://${ONION}/api/x`, { host: ONION })).toBe('/api/x');
    expect(() => T.guardUrl('https://cdn.example.com/app.js', { host: ONION }))
      .toThrow(/cross-origin blocked/);
    // خارج onion الوضع نفسه لا يقيّد شيئاً.
    expect(T.guardUrl('https://cdn.example.com/app.js', { host: 'rasan.example' }))
      .toBe('https://cdn.example.com/app.js');
  });

  it('wraps fetch so nothing leaves the onion origin', async () => {
    const T = await loadTor();
    const seen = [];
    const fake = async (url) => { seen.push(url); return { ok: true }; };
    const safe = T.guardFetch(fake, ONION);
    await safe(`https://${ONION}/api/devices`);
    await safe('/api/backup');
    expect(() => safe('https://push.example.com/sub')).toThrow(/cross-origin blocked/);
    expect(seen).toEqual(['/api/devices', '/api/backup']);
  });

  it('describes onion mode for the UI without leaking details', async () => {
    const T = await loadTor();
    expect(T.describe(ONION)).toMatchObject({ label: 'Tor' });
    expect(T.describe(ONION).hint).toContain('Tor');
    expect(T.describe('rasan.example')).toEqual({ label: '', hint: '' });
  });
});

describe('server /onion advertisement', () => {
  let server;
  beforeAll(async () => { server = await bootF5(); });
  afterAll(() => { delete process.env.ONION_HOST; server.close(); });

  it('reports no mirror when ONION_HOST is unset or invalid', async () => {
    delete process.env.ONION_HOST;
    expect(await server.apiFor(1)('/onion')).toEqual({ host: null, push: true, external: true, webrtc: true });
    process.env.ONION_HOST = 'not-an-onion.example.com';
    expect((await server.call('/onion')).data.host).toBe(null);
  });

  it('advertises a valid v3 host and disables leaking channels', async () => {
    process.env.ONION_HOST = `  ${ONION.toUpperCase()}  `;
    const out = await server.apiFor(1)('/onion');
    expect(out).toEqual({ host: ONION, push: false, external: false, webrtc: false });
  });

  it('is readable without authentication (public mirror hint)', async () => {
    const r = await server.call('/onion');
    expect(r.status).toBe(200);
  });
});

describe('Tor source contract', () => {
  it('has no hardcoded external origins and is not wired to any clearnet CDN', () => {
    const src = readSrc('web/tor.js');
    expect(src).not.toMatch(/https?:\/\/(?!\$\{)/); // لا عنوان مطلق مكتوب حرفياً
    expect(src).toContain('same-origin');
    expect(readSrc('server/f5.js')).toMatch(/\[a-z2-7\]\{56\}/);
  });
});
