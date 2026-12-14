// اختبارات F5 — UnifiedPush: اشتراك بلا Google، والخادم ناقل أعمى.
// يغطي: التحقق المحلي (endpoint/keys)، subscriptionToKeys، تسجيل/إلغاء عبر HTTP،
// نقل ملكية endpoint، و/push/test مع مرسل وهمي، وعقد المصدر (لا مفاتيح خاصة للخادم).
import { Buffer } from 'node:buffer';
import { readSrc, seedUser, bootF5 } from './f5-helpers';

const B64_65 = Buffer.alloc(65, 4).toString('base64');
const B64_16 = Buffer.alloc(16, 9).toString('base64');
const ENDPOINT = 'https://ntfy.sh/up/ep-rasan-abc123';

async function loadPush() {
  // eslint-disable-next-line no-new-func
  new Function(readSrc('web/unifiedpush.js'))();
  return globalThis.RasanUnifiedPush;
}

describe('UnifiedPush web module', () => {
  it('validates endpoint and key material', async () => {
    const P = await loadPush();
    expect(P.validate({ endpoint: ENDPOINT, p256dh: B64_65, auth: B64_16 }))
      .toEqual({ endpoint: ENDPOINT, p256dh: B64_65, auth: B64_16 });
    expect(() => P.validate({ endpoint: 'ftp://x', p256dh: B64_65, auth: B64_16 }))
      .toThrow(/bad endpoint/);
    expect(() => P.validate({ endpoint: ENDPOINT, p256dh: 5, auth: B64_16 }))
      .toThrow(/bad keys/);
  });

  it('maps a PushSubscription JSON to the three stored fields', async () => {
    const P = await loadPush();
    const sub = { toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: B64_65, auth: B64_16 } }) };
    expect(P.subscriptionToKeys(sub)).toEqual({ endpoint: ENDPOINT, p256dh: B64_65, auth: B64_16 });
    expect(() => P.subscriptionToKeys({ endpoint: ENDPOINT, keys: { p256dh: B64_65 } }))
      .toThrow(/missing keys/);
  });

  it('reports availability from the environment', async () => {
    const P = await loadPush();
    // jsdom بلا PushManager افتراضياً؛ مجرد كونه boolean يعني أن الفحص لا يرمي.
    expect(typeof P.available()).toBe('boolean');
  });
});

describe('UnifiedPush server routes', () => {
  let server; let pushCalls;

  beforeAll(async () => {
    pushCalls = [];
    const sendPush = async (userId, payload, opts) => {
      pushCalls.push({ userId, payload, opts });
      return { sent: 1 };
    };
    server = await bootF5({ sendPush });
    seedUser(server.db, 1, 'push_user');
    seedUser(server.db, 2, 'push_other');
  });

  afterAll(() => server.close());

  it('subscribes, then rejects malformed key material', async () => {
    const api = server.apiFor(1);
    await expect(api('/push/subscribe', {
      method: 'POST', body: JSON.stringify({ endpoint: ENDPOINT, p256dh: B64_65, auth: B64_16 }),
    })).resolves.toMatchObject({ ok: true });

    const row = server.db.prepare('SELECT user_id, p256dh, auth FROM unified_push WHERE endpoint = ?').get(ENDPOINT);
    expect(Number(row.user_id)).toBe(1);
    expect(row.p256dh).toBe(B64_65);

    const bad = async (body) => {
      const r = await server.call('/push/subscribe', { method: 'POST', token: 1, body });
      return r.status;
    };
    expect(await bad({ endpoint: 'nope', p256dh: B64_65, auth: B64_16 })).toBe(400);
    expect(await bad({ endpoint: ENDPOINT, p256dh: Buffer.alloc(64, 1).toString('base64'), auth: B64_16 })).toBe(400);
    expect(await bad({ endpoint: ENDPOINT, p256dh: B64_65, auth: Buffer.alloc(8, 1).toString('base64') })).toBe(400);
    expect(await bad({ endpoint: `https://x/${'a'.repeat(4100)}`, p256dh: B64_65, auth: B64_16 })).toBe(400);
  });

  it('moves ownership when the same endpoint re-subscribes from another account', async () => {
    await server.apiFor(2)('/push/subscribe', {
      method: 'POST', body: JSON.stringify({ endpoint: ENDPOINT, p256dh: B64_65, auth: B64_16 }),
    });
    const row = server.db.prepare('SELECT user_id FROM unified_push WHERE endpoint = ?').get(ENDPOINT);
    expect(Number(row.user_id)).toBe(2);
    const count = server.db.prepare('SELECT COUNT(*) AS c FROM unified_push WHERE endpoint = ?').get(ENDPOINT);
    expect(Number(count.c)).toBe(1);
  });

  it('only deletes its own subscription', async () => {
    // المستخدم 1 لم يعد مالكاً → الحذف لا يحذف صف المستخدم 2.
    const r1 = await server.call('/push/subscribe', { method: 'DELETE', token: 1, body: { endpoint: ENDPOINT } });
    expect(r1.status).toBe(200);
    expect(Number(r1.data.deleted)).toBe(0);
    expect(server.db.prepare('SELECT COUNT(*) AS c FROM unified_push WHERE endpoint = ?').get(ENDPOINT).c).toBe(1);

    const r2 = await server.call('/push/subscribe', { method: 'DELETE', token: 2, body: { endpoint: ENDPOINT } });
    expect(Number(r2.data.deleted)).toBe(1);
    expect(server.db.prepare('SELECT COUNT(*) AS c FROM unified_push WHERE endpoint = ?').get(ENDPOINT).c).toBe(0);
  });

  it('/push/test relays through the injected sender with a short ttl', async () => {
    pushCalls.length = 0;
    const out = await server.apiFor(1)('/push/test', { method: 'POST', body: '{}' });
    expect(out).toMatchObject({ ok: true, results: { sent: 1 } });
    expect(pushCalls.length).toBe(1);
    expect(pushCalls[0]).toMatchObject({ userId: 1, opts: { ttl: 60 } });
    expect(pushCalls[0].payload.type).toBe('f5_test');
    expect(typeof pushCalls[0].payload.ts).toBe('number');
  });

  it('a failing sender becomes a clean 500', async () => {
    const broken = await bootF5({ sendPush: async () => { throw new Error('distributor down'); } });
    try {
      seedUser(broken.db, 5, 'broken_user');
      const r = await broken.call('/push/test', { method: 'POST', token: 5, body: {} });
      expect(r.status).toBe(500);
      expect(r.data).toMatchObject({ error: 'push_failed' });
    } finally {
      broken.close();
    }
  });
});

describe('UnifiedPush source contract', () => {
  it('client keeps private keys; server stores no secret beyond the two public halves', () => {
    const web = readSrc('web/unifiedpush.js');
    expect(web).toContain('aes128gcm');
    expect(web).not.toMatch(/privateKey|getKey\(/);

    const srv = readSrc('server/f5.js');
    const start = srv.indexOf('router.post("/push/subscribe"');
    const fn = srv.slice(start, srv.indexOf('router.delete("/push/subscribe"'));
    // الخادم يخزّن p256dh/auth فقط — لا حقل مفتاح خاص، ولا اشتقاق على الخادم.
    expect(fn).not.toMatch(/private|derive|scrypt/i);
    expect(readSrc('server/f5.js')).toMatch(/aes128gcm/);
  });
});
