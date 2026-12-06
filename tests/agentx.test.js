const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createAgentXRouter } = require("../server/agentx");

function makeApp({ fetchImpl, membership = { id: 7, type: "dm" }, enabled = true } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
      assert.match(sql, /conversation_members/);
      assert.doesNotMatch(sql, /messages|ciphertext/i);
      return { get: (...args) => {
        calls.push({ sql, args });
        return membership;
      } };
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createAgentXRouter({
    authRequired: (req, _res, next) => {
      req.user = { id: 42, locale: "ar" };
      next();
    },
    db,
    enabled,
    serviceUrl: "http://agentx.internal:8000",
    serviceToken: "x".repeat(40),
    fetchImpl: fetchImpl || (async () => ({ ok: true, json: async () => ({ reply: "أهلاً" }) })),
  }));
  return { app, calls };
}

async function post(app, body) {
  const server = app.listen(0, "127.0.0.1");
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/assistant/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("RASAN AgentX privacy handoff", () => {
  it("requires per-request explicit consent before calling AgentX", async () => {
    let called = false;
    const { app } = makeApp({ fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: "hello" });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, "explicit_consent_required");
    assert.equal(called, false);
  });

  it("rejects conversations the authenticated user does not belong to", async () => {
    let called = false;
    const { app } = makeApp({ membership: null, fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: "hello", consent: true });
    assert.equal(result.status, 404);
    assert.equal(called, false);
  });

  it("forwards only the explicitly supplied plaintext and tenant-scoped identity", async () => {
    let request;
    const { app } = makeApp({
      fetchImpl: async (url, options) => {
        request = { url, options, payload: JSON.parse(options.body) };
        return { ok: true, json: async () => ({ reply: "تم" }) };
      },
    });
    const result = await post(app, { conversationId: 7, text: "نص وافق المستخدم على إرساله", consent: true });
    assert.equal(result.status, 200);
    assert.equal(result.body.reply, "تم");
    assert.equal(request.url, "http://agentx.internal:8000/v1/assistant/respond");
    assert.match(request.options.headers.authorization, /^Bearer /);
    assert.equal(request.payload.tenant_id, "42");
    assert.equal(request.payload.actor_id, "42");
    assert.equal(request.payload.conversation_ref, "7");
    assert.equal(request.payload.consent, true);
    assert.equal(request.payload.text, "نص وافق المستخدم على إرساله");
    assert.equal("ciphertext" in request.payload, false);
    assert.equal("messages" in request.payload, false);
  });

  it("does not expose upstream error bodies to the client", async () => {
    const { app } = makeApp({ fetchImpl: async () => ({ ok: false, status: 500, text: async () => "secret" }) });
    const result = await post(app, { conversationId: 7, text: "hello", consent: true });
    assert.equal(result.status, 502);
    assert.equal(result.body.error, "assistant_upstream_error");
    assert.equal("secret" in result.body, false);
  });

  it("keeps the feature disabled unless explicitly enabled", async () => {
    let called = false;
    const { app } = makeApp({ enabled: false, fetchImpl: async () => { called = true; } });
    const result = await post(app, { conversationId: 7, text: "hello", consent: true });
    assert.equal(result.status, 503);
    assert.equal(result.body.error, "assistant_disabled");
    assert.equal(called, false);
  });
});
