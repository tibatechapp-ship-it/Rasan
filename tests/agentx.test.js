import { describe, it, expect } from 'vitest';
import express from 'express';
import agentx from '../server/agentx.js';

const { createAgentXRouter } = agentx;

function makeApp({ fetchImpl, membership = { id: 7, type: 'dm' }, membershipError = false, enabled = true, serviceUrl = 'http://agentx.internal:8000', resolveAssistantScope = async () => ({ tenantId: 'tenant-1', businessId: 'business-1', assistantId: 'assistant-1' }) } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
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
    fetchImpl: fetchImpl || (async () => ({ ok: true, json: async () => ({ reply: 'أهلاً' }) })),
  }));
  return { app, calls };
}

async function post(app, body) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/assistant/respond`, {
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

describe('RASAN AgentX privacy handoff', () => {
  it('requires per-request explicit consent before calling AgentX', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: 'hello' });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('explicit_consent_required');
    expect(called).toBe(false);
  });

  it('rejects conversations the authenticated user does not belong to', async () => {
    let called = false;
    const { app } = makeApp({ membership: null, fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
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
    const result = await post(app, { conversationId: 7, text: 'نص وافق المستخدم على إرساله', consent: true, tenant_id: 'attacker', userId: 999 });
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
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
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
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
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
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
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
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('assistant_unavailable');
    expect(called).toBe(false);
  });

  it('keeps the feature disabled unless explicitly enabled', async () => {
    let called = false;
    const { app } = makeApp({ enabled: false, fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('assistant_disabled');
    expect(called).toBe(false);
  });
});

describe('RASAN AgentX handoff limits', () => {
  it('rejects text longer than the handoff limit before any network call', async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: 'ا'.repeat(8001), consent: true });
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
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
    expect(result.status).toBe(504);
    expect(result.body.error).toBe('assistant_timeout');
    expect(result.body).not.toHaveProperty('secret');
  });

  it('rejects an oversized upstream body instead of relaying it', async () => {
    const { app } = makeApp({
      fetchImpl: async () => ({ ok: true, text: async () => 'x'.repeat(32769) }),
    });
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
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
    const result = await post(app, { conversationId: 7, text: '  نص المستخدم  ', consent: true });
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
    const result = await post(app, { conversationId: 7, text: 'hello', consent: true });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe('assistant_not_enabled_for_business');
    expect(called).toBe(false);
  });
});
