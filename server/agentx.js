const express = require("express");
const { randomUUID } = require("node:crypto");
const jwt = require("jsonwebtoken");

const MAX_TEXT_CHARS = 8000;
const SERVICE_TIMEOUT_MS = 15000;
// Stage B: انتهاء صلاحية موافقة الرسالة الواحدة — دقيقتان؟ لا: خمس دقائق كافية
// لتأكيد المستخدم ثم إرسال الرسالة، وقصيرة كفايةً كي لا تُعاد الموافقة.
const CONSENT_TTL_MS = 5 * 60 * 1000;
const CONSENT_SCOPE = "assistant:respond";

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

// رمز موافقة قصير العمر (HS256): يربط موافقةً واحدة بمستخدم واحد ومحادثة واحدة.
// ليس توكن جلسة ولا يُستخدم لأي شيء آخر — فقط بوابة تفويض مسار المساعد.
function mintConsentToken(secret, userId, conversationId, ttlMs = CONSENT_TTL_MS) {
  return jwt.sign(
    { sub: String(userId), cid: String(conversationId), scope: CONSENT_SCOPE, typ: "consent" },
    secret,
    { algorithm: "HS256", expiresIn: Math.floor(ttlMs / 1000) }
  );
}

// يرجّع { ok:true, claims } أو { ok:false, error } — فشل مغلق دائماً.
function verifyConsentToken(secret, token, userId, conversationId) {
  if (typeof token !== "string" || !token) return { ok: false, error: "assistant_consent_missing" };
  let claims;
  try {
    claims = jwt.verify(token, secret, { algorithms: ["HS256"] });
  } catch (e) {
    const expired = e && e.name === "TokenExpiredError";
    return { ok: false, error: expired ? "assistant_consent_expired" : "assistant_consent_invalid" };
  }
  if (!claims || claims.typ !== "consent" || claims.scope !== CONSENT_SCOPE) {
    return { ok: false, error: "assistant_consent_invalid" };
  }
  if (String(claims.sub) !== String(userId)) return { ok: false, error: "assistant_consent_mismatch" };
  if (String(claims.cid) !== String(conversationId)) return { ok: false, error: "assistant_consent_mismatch" };
  return { ok: true, claims };
}

// تدقيق بلا محتوى: لا نص ولا رد — فقط مَن/أين/ماذا/الحالة. الفشل لا يكسر الطلب.
function writeAudit(db, row) {
  try {
    if (!db || typeof db.prepare !== "function") return;
    db.prepare(
      "INSERT INTO ai_audit (id, user_id, conversation_id, request_id, event, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(randomUUID(), row.userId, row.conversationId, row.requestId || null, row.event, row.status, Date.now());
  } catch {
    /* التدقيق لا يجب أن يُسقِط مسار الطلب */
  }
}

/**
 * RASAN -> AgentX handoff.
 *
 * Important privacy boundary:
 * - This route never reads messages.ciphertext or attempts server-side decryption.
 * - The caller must send plaintext only after the client has decrypted it and
 *   the user has explicitly consented for this individual handoff (Stage B:
 *   a short-lived per-message consent token, never a permanent opt-in).
 * - The route does not persist the prompt or response; only a content-free
 *   audit row (who/where/event/status) is written to ai_audit.
 */
function createAgentXRouter({
  authRequired,
  db,
  enabled = process.env.RASAN_AGENTX_ENABLED === "true",
  serviceUrl = process.env.AGENTX_SERVICE_URL,
  serviceToken = process.env.AGENTX_SERVICE_TOKEN,
  jwtSecret = process.env.JWT_SECRET,
  fetchImpl = globalThis.fetch,
  timeoutMs = SERVICE_TIMEOUT_MS,
  consentTtlMs = CONSENT_TTL_MS,
  resolveAssistantScope = null,
} = {}) {
  if (typeof authRequired !== "function") throw new TypeError("authRequired is required");
  if (!db || typeof db.prepare !== "function") throw new TypeError("db is required");

  const router = express.Router();
  const consentSecret = typeof jwtSecret === "string" && jwtSecret.length ? jwtSecret : null;
  const signSecretValid = consentSecret && consentSecret !== "dev-only-change-me";

  // الموافقة لكل رسالة: بعد تأكيد المستخدم في الواجهة يُصدر الخادم رمزاً
  // مرتبطاً بهذه المحادثة وحدها لمدة قصيرة — ثم يستهلكه مسار respond.
  router.post("/assistant/consent", authRequired, async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!enabled) return res.status(503).json({ error: "assistant_disabled" });
    if (!signSecretValid) return res.status(503).json({ error: "assistant_unavailable" });

    const body = req.body || {};
    const conversationId = Number(body.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      return res.status(400).json({ error: "invalid_conversation" });
    }

    let membership;
    try {
      membership = db.prepare(
        "SELECT c.id, c.type FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id WHERE c.id = ? AND m.user_id = ?"
      ).get(conversationId, req.user.id);
    } catch {
      return res.status(503).json({ error: "assistant_scope_unavailable" });
    }
    if (!membership) return res.status(404).json({ error: "conversation_not_found" });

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
      return res.status(403).json({ error: "assistant_not_enabled" });
    }

    let consentToken;
    try {
      consentToken = mintConsentToken(consentSecret, req.user.id, conversationId, consentTtlMs);
    } catch {
      return res.status(503).json({ error: "assistant_unavailable" });
    }
    writeAudit(db, { userId: req.user.id, conversationId, event: "consent_granted", status: "ok" });
    return res.json({ consentToken, expiresInMs: consentTtlMs });
  });

  router.post("/assistant/respond", authRequired, async (req, res) => {
    res.set("Cache-Control", "no-store");

    if (!enabled) return res.status(503).json({ error: "assistant_disabled" });

    const endpoint = configuredServiceUrl(serviceUrl);
    if (!endpoint || typeof serviceToken !== "string" || serviceToken.length < 32) {
      return res.status(503).json({ error: "assistant_unavailable" });
    }
    if (typeof fetchImpl !== "function" || !signSecretValid) {
      return res.status(503).json({ error: "assistant_unavailable" });
    }

    const body = req.body || {};
    const conversationId = Number(body.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      return res.status(400).json({ error: "invalid_conversation" });
    }

    // بوّابة الموافقة: رمز قصير العمر مرتبط بهذا المستخدم وهذه المحادثة فقط.
    const consent = verifyConsentToken(consentSecret, body.consentToken, req.user.id, conversationId);
    if (!consent.ok) {
      writeAudit(db, { userId: req.user.id, conversationId, event: "consent_rejected", status: consent.error });
      return res.status(403).json({ error: consent.error });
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
    writeAudit(db, { userId: req.user.id, conversationId, requestId, event: "request_sent", status: "ok" });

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
        writeAudit(db, { userId: req.user.id, conversationId, requestId, event: "error", status: "upstream_error" });
        return res.status(502).json({ error: "assistant_upstream_error", requestId });
      }
      const raw = await response.text();
      if (typeof raw !== "string" || raw.length > 32768) {
        writeAudit(db, { userId: req.user.id, conversationId, requestId, event: "error", status: "invalid_response" });
        return res.status(502).json({ error: "assistant_invalid_response", requestId });
      }
      let result;
      try { result = JSON.parse(raw); } catch {
        writeAudit(db, { userId: req.user.id, conversationId, requestId, event: "error", status: "invalid_response" });
        return res.status(502).json({ error: "assistant_invalid_response", requestId });
      }
      if (!result || typeof result.reply !== "string" || !result.reply.trim() || result.reply.length > MAX_TEXT_CHARS) {
        writeAudit(db, { userId: req.user.id, conversationId, requestId, event: "error", status: "invalid_response" });
        return res.status(502).json({ error: "assistant_invalid_response", requestId });
      }
      writeAudit(db, { userId: req.user.id, conversationId, requestId, event: "response_received", status: "ok" });
      return res.json({ requestId, reply: result.reply });
    } catch (error) {
      const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
      writeAudit(db, { userId: req.user.id, conversationId, requestId, event: "error", status: timedOut ? "timeout" : "upstream_error" });
      return res.status(timedOut ? 504 : 502).json({
        error: timedOut ? "assistant_timeout" : "assistant_upstream_error",
        requestId,
      });
    }
  });

  return router;
}

module.exports = { createAgentXRouter, MAX_TEXT_CHARS, CONSENT_TTL_MS, mintConsentToken, verifyConsentToken };
