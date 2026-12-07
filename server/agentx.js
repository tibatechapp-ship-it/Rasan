const express = require("express");
const { randomUUID } = require("node:crypto");

const MAX_TEXT_CHARS = 8000;
const SERVICE_TIMEOUT_MS = 15000;

function configuredServiceUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    const privateHttpHost = url.hostname === "localhost"
      || url.hostname === "127.0.0.1"
      || url.hostname === "::1"
      || url.hostname.endsWith(".internal");
    if (url.protocol === "http:" && !privateHttpHost) return null;
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

/**
 * RASAN -> AgentX handoff.
 *
 * Important privacy boundary:
 * - This route never reads messages.ciphertext or attempts server-side decryption.
 * - The caller must send plaintext only after the client has decrypted it and
 *   the user has explicitly opted in for this individual handoff.
 * - The route does not persist the prompt or response in RASAN's message DB.
 */
function createAgentXRouter({
  authRequired,
  db,
  enabled = process.env.RASAN_AGENTX_ENABLED === "true",
  serviceUrl = process.env.AGENTX_SERVICE_URL,
  serviceToken = process.env.AGENTX_SERVICE_TOKEN,
  fetchImpl = globalThis.fetch,
  timeoutMs = SERVICE_TIMEOUT_MS,
  resolveAssistantScope = null,
} = {}) {
  if (typeof authRequired !== "function") throw new TypeError("authRequired is required");
  if (!db || typeof db.prepare !== "function") throw new TypeError("db is required");

  const router = express.Router();

  router.post("/assistant/respond", authRequired, async (req, res) => {
    res.set("Cache-Control", "no-store");

    if (!enabled) return res.status(503).json({ error: "assistant_disabled" });

    const endpoint = configuredServiceUrl(serviceUrl);
    if (!endpoint || typeof serviceToken !== "string" || serviceToken.length < 32) {
      return res.status(503).json({ error: "assistant_unavailable" });
    }
    if (typeof fetchImpl !== "function") {
      return res.status(503).json({ error: "assistant_unavailable" });
    }

    const body = req.body || {};
    const conversationId = Number(body.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      return res.status(400).json({ error: "invalid_conversation" });
    }
    if (body.consent !== true) {
      return res.status(400).json({ error: "explicit_consent_required" });
    }
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_TEXT_CHARS) {
      return res.status(400).json({ error: "invalid_text" });
    }

    // Authorize membership only. Never load message rows or ciphertext here.
    let membership;
    try {
      membership = db.prepare(
        "SELECT c.id, c.type FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id WHERE c.id = ? AND m.user_id = ?"
      ).get(conversationId, req.user.id);
    } catch {
      return res.status(503).json({ error: "assistant_scope_unavailable" });
    }
    if (!membership) return res.status(404).json({ error: "conversation_not_found" });

    // Fail closed until RASAN has a server-side business/assistant profile resolver.
    // A client-supplied tenant or business ID is never accepted as authority.
    if (typeof resolveAssistantScope !== "function") {
      return res.status(503).json({ error: "assistant_scope_unconfigured" });
    }
    let scope;
    try {
      scope = await resolveAssistantScope({ db, user: req.user, conversation: membership });
    } catch {
      return res.status(503).json({ error: "assistant_scope_unavailable" });
    }
    if (!scope || typeof scope.tenantId !== "string" || !scope.tenantId
      || typeof scope.businessId !== "string" || !scope.businessId
      || typeof scope.assistantId !== "string" || !scope.assistantId) {
      return res.status(403).json({ error: "assistant_not_enabled_for_business" });
    }

    const requestId = randomUUID();
    const payload = {
      request_id: requestId,
      tenant_id: scope.tenantId,
      business_id: scope.businessId,
      assistant_id: scope.assistantId,
      actor_id: String(req.user.id),
      conversation_ref: String(conversationId),
      conversation_type: membership.type,
      locale: typeof req.user.locale === "string" ? req.user.locale : "ar",
      text: body.text.trim(),
      consent: true,
    };

    try {
      const response = await fetchImpl(endpoint + "/v1/assistant/respond", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "authorization": "Bearer " + serviceToken,
          "x-request-id": requestId,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
        redirect: "error",
      });

      if (!response || !response.ok) {
        return res.status(502).json({ error: "assistant_upstream_error", requestId });
      }
      const raw = await response.text();
      if (typeof raw !== "string" || raw.length > 32768) {
        return res.status(502).json({ error: "assistant_invalid_response", requestId });
      }
      let result;
      try { result = JSON.parse(raw); } catch {
        return res.status(502).json({ error: "assistant_invalid_response", requestId });
      }
      if (!result || typeof result.reply !== "string" || !result.reply.trim() || result.reply.length > MAX_TEXT_CHARS) {
        return res.status(502).json({ error: "assistant_invalid_response", requestId });
      }
      return res.json({ requestId, reply: result.reply });
    } catch (error) {
      const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
      return res.status(timedOut ? 504 : 502).json({
        error: timedOut ? "assistant_timeout" : "assistant_upstream_error",
        requestId,
      });
    }
  });

  return router;
}

module.exports = { createAgentXRouter, MAX_TEXT_CHARS };
