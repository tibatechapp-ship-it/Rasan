import { describe, it, expect } from 'vitest';
import express from 'express';
import agentx from '../server/agentx.js';

const { createAgentXRouter, mintConsentToken, CONSENT_TTL_MS } = agentx;

const SECRET = 'unit-test-consent-secret-value';

function makeApp({
  fetchImpl,
  membership = { id: 7, type: 'dm' },
  membershipError = false,
  enabled = true,
  serviceUrl = 'http://agentx.internal:8000',
  resolveAssistantScope = async () => ({ tenantId: 'tenant-1', businessId: 'business-1', assistantId: 'assistant-1' }),
  jwtSecret = SECRET,
} = {}) {
  const calls = [];
  const audits = [];
  const db = {
    prepare(sql) {
      if (/INSERT INTO ai_audit/.test(sql)) {
        return { run: (...args) => { audits.push(args); return { changes: 1 }; } };
      }
      expect(sql).toMatch(/conversation_members/);
      expect(sql).not.toMatch(/messages|ciphertext/i);
      return { get: (...args) => {
        calls.push({ sql, args });
        if (membershipError) throw new Error('database unavailable');
        return membership;
      } };
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createAgentXRouter({
    authRequired: (req, _res, next) => {
      req.user = { id: 42, locale: 'ar' };
      next();
    },
    db,
    enabled,
    serviceUrl,
    resolveAssistantScope,
    serviceToken: 'x'.repeat(40),
    jwtSecret,
    fetchImpl: fetchImpl || (async () => ({ ok: true, text: async () => JSON.stringify({ reply: 'أهلاً' }) })),
  }));
  return { app, calls, audits };
}

async function postTo(app, path, body) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json(),
      headers: Object.fromEntries(response.headers.entries()),
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (app, body) => postTo(app, '/assistant/respond', body);

// الحصول على رمز موافقة حقيقي عبر بوّابة consent (وليس تزويراً) للمسارات الإيجابية.
async function consentFor(app, conversationId = 7) {
  const result = await postTo(app, '/assistant/consent', { conversationId });
  expect(result.status).toBe(200);
  return result.body.consentToken;
}

describe('RASAN AgentX privacy handoff', () => {
  it('requires per-request consent (no token) before calling AgentX', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: 'hello' });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_consent_missing');
    expect(called).toBe(false);
  });

  it('ignores a legacy boolean consent flag without a token', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_consent_missing');
    expect(called).toBe(false);
  });

  it('rejects conversations the authenticated user does not belong to', async () => {
    let called = false;
    const { app } = makeApp({ membership: null, fetchImpl: async () => { called = true; } });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(404);
    expect(called).toBe(false);
  });

  it('forwards only explicitly supplied plaintext and tenant-scoped identity', async () => {
    let request;
    const { app } = makeApp({
      fetchImpl: async (url, options) => {
        request = { url, options, payload: JSON.parse(options.body) };
        return { ok: true, text: async () => JSON.stringify({ reply: 'تم' }) };
      },
    });
    const token = await consentFor(app);
    const result = await post(app, { conversationId: 7, text: 'نص وافق المستخدم على إرساله', consentToken: token, tenant_id: 'attacker', userId: 999 });
    expect(result.status).toBe(200);
    expect(result.body.reply).toBe('تم');
    expect(request.url).toBe('http://agentx.internal:8000/v1/assistant/respond');
    expect(request.options.headers.authorization).toMatch(/^Bearer /);
    expect(request.payload.tenant_id).toBe('tenant-1');
    expect(request.payload.tenant_id).not.toBe('attacker');
    expect(request.payload.business_id).toBe('business-1');
    expect(request.payload.assistant_id).toBe('assistant-1');
    expect(request.payload.actor_id).toBe('42');
    expect(request.payload.conversation_ref).toBe('7');
    expect(request.payload.consent).toBe(true);
    expect(request.payload.text).toBe('نص وافق المستخدم على إرساله');
    expect(request.payload).not.toHaveProperty('ciphertext');
    expect(request.payload).not.toHaveProperty('messages');
  });

  it('does not expose upstream error bodies to the client', async () => {
    const { app } = makeApp({ fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'secret' }) });
    const token = await consentFor(app);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(502);
    expect(result.body.error).toBe('assistant_upstream_error');
    expect(result.body).not.toHaveProperty('secret');
  });

  it('fails closed when the conversation membership lookup fails', async () => {
    let called = false;
    const { app } = makeApp({
      membershipError: true,
      fetchImpl: async () => { called = true; },
    });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('assistant_scope_unavailable');
    expect(called).toBe(false);
  });

  it('fails closed when no server-side business assistant profile is configured', async () => {
    let called = false;
    const { app } = makeApp({
      resolveAssistantScope: null,
      fetchImpl: async () => { called = true; },
    });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('assistant_scope_unconfigured');
    expect(called).toBe(false);
  });

  it('rejects a cleartext public upstream URL before sending the service token', async () => {
    let called = false;
    const { app } = makeApp({
      serviceUrl: 'http://public.example.com',
      fetchImpl: async () => { called = true; },
    });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('assistant_unavailable');
    expect(called).toBe(false);
  });

  it('keeps the feature disabled unless explicitly enabled', async () => {
    let called = false;
    const { app } = makeApp({ enabled: false, fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: 'hello' });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('assistant_disabled');
    expect(called).toBe(false);
  });
});

describe('RASAN AgentX consent token', () => {
  it('mints a token for a member and rejects the mint for a non-member', async () => {
    const ok = makeApp();
    const minted = await postTo(ok.app, '/assistant/consent', { conversationId: 7 });
    expect(minted.status).toBe(200);
    expect(typeof minted.body.consentToken).toBe('string');
    expect(minted.body.expiresInMs).toBe(CONSENT_TTL_MS);
    expect(minted.body.expiresInMs).toBe(300000);
    expect(minted.headers['cache-control']).toMatch(/no-store/);

    // الصلاحية الفعلية داخل التوكن = 5 دقائق، ومربوط بالمستخدم والمحادثة.
    const [, payload] = minted.body.consentToken.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    expect(claims.exp - claims.iat).toBe(300);
    expect(String(claims.sub)).toBe('42');
    expect(String(claims.cid)).toBe('7');
    expect(claims.scope).toBe('assistant:respond');
    expect(claims.typ).toBe('consent');

    const outsider = makeApp({ membership: null });
    const denied = await postTo(outsider.app, '/assistant/consent', { conversationId: 7 });
    expect(denied.status).toBe(404);
  });

  it('rejects an expired consent token', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const expired = mintConsentToken(SECRET, 42, 7, -1000);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: expired });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_consent_expired');
    expect(called).toBe(false);
  });

  it('rejects a token minted for a different conversation', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const token = mintConsentToken(SECRET, 42, 8);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_consent_mismatch');
    expect(called).toBe(false);
  });

  it('rejects a token minted for a different user', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const token = mintConsentToken(SECRET, 999, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_consent_mismatch');
    expect(called).toBe(false);
  });

  it('rejects a token signed with the wrong secret', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const forged = mintConsentToken('some-other-secret-value-here', 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: forged });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_consent_invalid');
    expect(called).toBe(false);
  });

  it('does not mint when consent signing is disabled by a default secret', async () => {
    const { app } = makeApp({ jwtSecret: 'dev-only-change-me' });
    const result = await postTo(app, '/assistant/consent', { conversationId: 7 });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('assistant_unavailable');
  });

  it('writes a content-free audit trail without the prompt or reply', async () => {
    const { app, audits } = makeApp();
    const token = await consentFor(app);
    const secretText = 'سري جداً لا يجب أن يُخزَّن';
    const result = await post(app, { conversationId: 7, text: secretText, consentToken: token });
    expect(result.status).toBe(200);
    const events = audits.map((a) => a[4]);
    expect(events).toContain('consent_granted');
    expect(events).toContain('request_sent');
    expect(events).toContain('response_received');
    // لا نص ولا رد في أي صف تدقيق — فقط معرّفات وحالة.
    const flat = JSON.stringify(audits);
    expect(flat).not.toContain(secretText);
    expect(flat).not.toContain('أهلاً');
    for (const row of audits) {
      expect(row).toHaveLength(7);
      expect(row[5]).toMatch(/^(ok|assistant_consent_[a-z]+|upstream_error|timeout|invalid_response)$/);
    }
  });

  it('audits a rejected consent attempt', async () => {
    const { app, audits } = makeApp();
    await post(app, { conversationId: 7, text: 'hello' });
    expect(audits.some((a) => a[4] === 'consent_rejected' && a[5] === 'assistant_consent_missing')).toBe(true);
  });
});

describe('RASAN AgentX handoff limits', () => {
  it('rejects text longer than the handoff limit before any network call', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'ا'.repeat(8001), consentToken: token });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_text');
    expect(called).toBe(false);
  });

  it('returns 504 when the AgentX service exceeds the timeout budget', async () => {
    const { app } = makeApp({
      fetchImpl: async () => {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        throw error;
      },
    });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(504);
    expect(result.body.error).toBe('assistant_timeout');
    expect(result.body).not.toHaveProperty('secret');
  });

  it('rejects an oversized upstream body instead of relaying it', async () => {
    const { app } = makeApp({
      fetchImpl: async () => ({ ok: true, text: async () => 'x'.repeat(32769) }),
    });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(502);
    expect(result.body.error).toBe('assistant_invalid_response');
  });

  it('returns the reply with no-store headers on a successful handoff', async () => {
    let request;
    const { app } = makeApp({
      fetchImpl: async (url, options) => {
        request = { url, options };
        return { ok: true, text: async () => JSON.stringify({ reply: '  ردّ المخدوم  ' }) };
      },
    });
    const token = await consentFor(app);
    const result = await post(app, { conversationId: 7, text: '  نص المستخدم  ', consentToken: token });
    expect(result.status).toBe(200);
    expect(result.body.reply).toBe('  ردّ المخدوم  ');
    expect(result.headers['cache-control']).toMatch(/no-store/);
    expect(request.options.headers['x-request-id']).toBe(result.body.requestId);
    expect(JSON.parse(request.options.body).text).toBe('نص المستخدم');
  });

  it('rejects a business that resolved to no assistant profile', async () => {
    let called = false;
    const { app } = makeApp({
      resolveAssistantScope: async () => ({}),
      fetchImpl: async () => { called = true; },
    });
    const token = mintConsentToken(SECRET, 42, 7);
    const result = await post(app, { conversationId: 7, text: 'hello', consentToken: token });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_not_enabled_for_business');
    expect(called).toBe(false);
  });
});
