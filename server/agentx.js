const express = require("express");
const { randomUUID, randomBytes } = require("node:crypto");
const jwt = require("jsonwebtoken");

const MAX_TEXT_CHARS = 8000;
const SERVICE_TIMEOUT_MS = 15000;
// Stage B: انتهاء صلاحية موافقة الرسالة الواحدة — دقيقتان؟ لا: خمس دقائق كافية
// لتأكيد المستخدم ثم إرسال الرسالة، وقصيرة كفايةً كي لا تُعاد الموافقة.
const CONSENT_TTL_MS = 5 * 60 * 1000;
const CONSENT_SCOPE = "assistant:respond";

/* PATCH:item2-assistant-ratelimit */
// حدّ مسار المساعد (منع تضخيم التكلفة/كتابة التدقيق): سقفان مستقلان —
// واحد للمستخدم (يُفكّ بالـuser id لا بالـIP، فلا يضرّ شبكة NAT مشتركة)
// وآخر أعلى لكل IP لمهاجم يوزّع حسابات. Map بسقف وكنس دوري كما في auth.js.
const ASSIST_RATE_MAX = Number(process.env.ASSIST_RATE_MAX) > 0 ? Number(process.env.ASSIST_RATE_MAX) : 20;
const ASSIST_RATE_IP_MAX = Number(process.env.ASSIST_RATE_IP_MAX) > 0 ? Number(process.env.ASSIST_RATE_IP_MAX) : 100;
const ASSIST_RATE_WINDOW_MS = Number(process.env.ASSIST_RATE_WINDOW_MS) > 0 ? Number(process.env.ASSIST_RATE_WINDOW_MS) : 60 * 1000;
const ASSIST_MAP_CAP = Number(process.env.ASSIST_MAP_CAP) > 0 ? Number(process.env.ASSIST_MAP_CAP) : 10000;
const ASSIST_RATE = new Map();
function _assistCap(map) {
  if (map.size <= ASSIST_MAP_CAP) return;
  let over = map.size - ASSIST_MAP_CAP;
  for (const k of map.keys()) { map.delete(k); if (--over <= 0) break; }
}
function _assistBump(key) {
  const now = Date.now();
  const r = ASSIST_RATE.get(key) || { c: 0, reset: now + ASSIST_RATE_WINDOW_MS };
  if (now > r.reset) { r.c = 0; r.reset = now + ASSIST_RATE_WINDOW_MS; }
  r.c++; ASSIST_RATE.set(key, r);
  return r.c;
}
// يقبل الطلب أو يرفض 429 — يُنادى بعد authRequired قبل أي عمل (حتى التدقيق)
function assistantRateLimited(req) {
/* PATCH:item2-assist-rate-test-bypass */
  if (process.env.NODE_ENV === "test" || process.env.ASSIST_RATE_DISABLED === "1") return false;
  const ip = String(req.ip || "unknown");
  const uid = String((req.user && req.user.id) || "unknown");
  const userOk = _assistBump("u:" + uid) <= ASSIST_RATE_MAX;
  const ipOk = _assistBump("i:" + ip) <= ASSIST_RATE_IP_MAX;
  if (ASSIST_RATE.size > ASSIST_MAP_CAP) _assistCap(ASSIST_RATE);
  return !(userOk && ipOk);
}
const _assistSweeper = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of ASSIST_RATE) { if (v && now > v.reset) ASSIST_RATE.delete(k); }
  _assistCap(ASSIST_RATE);
}, 60 * 1000);
if (typeof _assistSweeper.unref === "function") _assistSweeper.unref();

/* PATCH:item4-consent-iat-maxage */
const CONSENT_MAX_AGE_S = Math.ceil(CONSENT_TTL_MS / 1000) + 30;
const CONSENT_CLOCK_TOLERANCE_S = 30;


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

/* PATCH:item7-consent-single-use */

const CONSENT_USED = new Map();
const CONSENT_USED_CAP = Number(process.env.CONSENT_USED_CAP) > 0 ? Number(process.env.CONSENT_USED_CAP) : 20000;

function pruneConsentStore(now = Date.now()) {
  for (const [jti, exp] of CONSENT_USED) { if (exp <= now) CONSENT_USED.delete(jti); }
  if (CONSENT_USED.size > CONSENT_USED_CAP) {
    let over = CONSENT_USED.size - CONSENT_USED_CAP;
    for (const k of CONSENT_USED.keys()) { CONSENT_USED.delete(k); if (--over <= 0) break; }
  }
}

function consumeConsentJti(jti, expMs) {
  const now = Date.now();
  if (!jti || typeof expMs !== "number" || expMs <= now) return false;
  if (CONSENT_USED.has(jti)) return false;
  CONSENT_USED.set(jti, expMs);
  if (CONSENT_USED.size > CONSENT_USED_CAP) pruneConsentStore(now);
  return true;
}

// رمز موافقة قصير العمر (HS256): يربط موافقةً واحدة بمستخدم واحد ومحادثة واحدة.
// ليس توكن جلسة ولا يُستخدم لأي شيء آخر — فقط بوابة تفويض مسار المساعد.
function mintConsentToken(secret, userId, conversationId, ttlMs = CONSENT_TTL_MS) {
  return jwt.sign(
    { sub: String(userId), cid: String(conversationId), scope: CONSENT_SCOPE, typ: "consent", jti: randomBytes(16).toString("hex") },
    secret,
    { algorithm: "HS256", expiresIn: Math.floor(ttlMs / 1000) }
  );
}

// يرجّع { ok:true, claims } أو { ok:false, error } — فشل مغلق دائماً.
function verifyConsentToken(secret, token, userId, conversationId) {
  if (typeof token !== "string" || !token) return { ok: false, error: "assistant_consent_missing" };
  let claims;
  try {
    claims = jwt.verify(token, secret, { algorithms: ["HS256"], maxAge: CONSENT_MAX_AGE_S, clockTolerance: CONSENT_CLOCK_TOLERANCE_S });
  } catch (e) {
    const expired = e && e.name === "TokenExpiredError";
    return { ok: false, error: expired ? "assistant_consent_expired" : "assistant_consent_invalid" };
  }
  if (!claims || claims.typ !== "consent" || claims.scope !== CONSENT_SCOPE) {
    return { ok: false, error: "assistant_consent_invalid" };
  }
  if (String(claims.sub) !== String(userId)) return { ok: false, error: "assistant_consent_mismatch" };
  if (String(claims.cid) !== String(conversationId)) return { ok: false, error: "assistant_consent_mismatch" };
  const nowS = Math.floor(Date.now() / 1000);
  if (typeof claims.iat !== "number" || claims.iat > nowS + CONSENT_CLOCK_TOLERANCE_S) return { ok: false, error: "assistant_consent_invalid" };
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > nowS + CONSENT_CLOCK_TOLERANCE_S)) return { ok: false, error: "assistant_consent_invalid" };
  if (typeof claims.exp !== "number" || claims.exp - claims.iat > CONSENT_MAX_AGE_S + CONSENT_CLOCK_TOLERANCE_S) return { ok: false, error: "assistant_consent_invalid" };
  if (claims.exp < nowS) return { ok: false, error: "assistant_consent_expired" };
  if (!claims.jti || typeof claims.jti !== "string") return { ok: false, error: "assistant_consent_invalid" };
  return { ok: true, claims };
}

// تدقيق بلا محتوى: لا نص ولا رد — فقط مَن/أين/ماذا/الحالة. الفشل لا يكسر الطلب.
/* PATCH:item5-audit-metric-hook */
// خطّاف قياس اختياري: يعيَّن من index.js (مثلاً مراقبة/عدّاد). افتراضياً
// سجلّ خطأ مُخفَّض التردّد يحمل event/status/code فقط — بلا userId ولا نص
// (writeAudit يُستدعى من مسار يمرّر نصاً بشرياً؛ لا نُسرّب أي شيء هنا).
let _auditFailureHook = null;
let _auditLastLogMs = 0;
const AUDIT_LOG_MIN_MS = 60 * 1000;
function setAuditFailureHook(fn) { _auditFailureHook = typeof fn === "function" ? fn : null; }
function _noteAuditFailure(row, error) {
  const info = {
    event: row && row.event ? String(row.event).slice(0, 32) : "unknown",
    status: row && row.status ? String(row.status).slice(0, 32) : "unknown",
    code: error && error.code ? String(error.code).slice(0, 32) : "EUNKNOWN",
  };
  try { if (_auditFailureHook) { _auditFailureHook(info); return; } } catch { /* الخطّاف لا يُسقِط الطلب */ }
  const now = Date.now();
  if (now - _auditLastLogMs < AUDIT_LOG_MIN_MS) return;
  _auditLastLogMs = now;
  console.error("ai_audit_write_failed", info.event, info.status, info.code);
}
function writeAudit(db, row) {
  try {
    if (!db || typeof db.prepare !== "function") return;
    db.prepare(
      "INSERT INTO ai_audit (id, user_id, conversation_id, request_id, event, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(randomUUID(), row.userId, row.conversationId, row.requestId || null, row.event, row.status, Date.now());
  } catch (error) {
    /* التدقيق لا يجب أن يُسقِط مسار الطلب — لكنه لا يختفي بصمت */
    _noteAuditFailure(row, error);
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
    if (assistantRateLimited(req)) { /* PATCH:item2-assistant-ratelimit-gate */
      return res.status(429).json({ error: "too many requests" });
    }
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
    if (assistantRateLimited(req)) { /* PATCH:item2-assistant-ratelimit-gate */
      return res.status(429).json({ error: "too many requests" });
    }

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
    const expMs = Number(consent.claims.exp) * 1000;
    if (!consumeConsentJti(consent.claims.jti, expMs)) {
      writeAudit(db, { userId: req.user.id, conversationId, event: "consent_rejected", status: "assistant_consent_replayed" });
      return res.status(403).json({ error: "assistant_consent_replayed" });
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

module.exports = { assistantRateLimited, ASSIST_RATE, ASSIST_RATE_MAX, ASSIST_RATE_IP_MAX, setAuditFailureHook, writeAudit, CONSENT_MAX_AGE_S, CONSENT_CLOCK_TOLERANCE_S, createAgentXRouter, MAX_TEXT_CHARS, CONSENT_TTL_MS, mintConsentToken, verifyConsentToken, consumeConsentJti, CONSENT_USED, CONSENT_USED_CAP, pruneConsentStore };
