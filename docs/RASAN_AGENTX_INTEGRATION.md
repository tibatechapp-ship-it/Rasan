# RASAN AgentX — integration design and release gates

## Decision

AgentX is the intelligent assistant capability of Rasan, intended to provide a business-assistant experience comparable in interaction style to WhatsApp Business assistants. It is not a separate consumer product and it is not a replacement for Rasan's end-to-end encrypted messaging.

The integration target is this repository: `tibatechapp-ship-it/Rasan`. The current Rasan application remains the system of record for identity, conversations, membership, and message delivery. AgentX remains a separately deployable Python runtime behind a narrow internal adapter.

## Verified repository boundary

- Rasan's primary server is Node.js/Express with Socket.IO and SQLite.
- Rasan authenticates users with JWTs in `server/auth.js`.
- Message payloads are stored and relayed as ciphertext in `server/server.js`; the server does not have plaintext message content to hand to an assistant.
- AgentX v0.8.0 is a Python package/CLI with `RasanBridge`, specialist agents, memory, tool registry, MCP support, durable journals, and human approval gates.
- AgentX's default provider is deterministic. Cloud model calls require explicit `RASAN_ALLOW_CLOUD=1` and a configured endpoint.

## Implemented first Node handoff slice (not production-enabled)

The current PR now adds `server/agentx.js` and mounts it at `POST /api/assistant/respond`.

- The route uses Rasan's existing `authRequired` middleware and verifies that the authenticated user belongs to the referenced conversation.
- The client must send `consent: true` and the selected plaintext in `text`; the server does not query message rows, read ciphertext, decrypt, or persist the prompt/response.
- The service call is private-configured through `AGENTX_SERVICE_URL` and `AGENTX_SERVICE_TOKEN` (minimum 32 characters). The feature remains disabled unless `RASAN_AGENTX_ENABLED=true`.
- The upstream contract is `POST /v1/assistant/respond`; the adapter requires a server-side `resolveAssistantScope` callback to supply tenant, business, and assistant IDs. As of Stage B it is wired in `server/server.js` and reads the `conversation_ai` table (`enabled != 1` or no row ⇒ fail-closed 403 `assistant_not_enabled_for_business`). The scope is never taken from client input. The adapter sends the resolved scope, authenticated actor ID, conversation reference, locale, request ID, and explicitly submitted text. It enforces an 8,000-character text limit, a 15-second timeout, and the per-message consent token gate described below.
- The adapter returns only a bounded `reply` field and does not expose upstream error bodies.

This is an integration seam, not a running AgentX service. There is no Python endpoint in Rasan yet, no assistant/business profile table or resolver, no durable cross-process memory, no business-owner permission model, no tool execution route, and no client UI. Do not set the feature flag in production until those pieces and the security review are complete.

## Required integration shape

1. **Business assistant identity**: introduce an explicit business/agent identity and owner-controlled configuration. Do not silently treat ordinary personal accounts as businesses.
2. **Conversation binding**: bind an assistant to an explicitly enabled business conversation. Verify membership/ownership on every request; never trust a client-supplied user or tenant ID.
3. **E2EE boundary**: the Node server must not decrypt messages or forward ciphertext as if it were prompt text. The client may invoke the assistant only after an explicit user action and pass the selected plaintext to the authenticated assistant endpoint. Any future server-side bot conversation must define a separate, explicit encryption/key model and user disclosure.
4. **Node-to-Python boundary**: run AgentX as an internal service, not as arbitrary Python execution inside the Node server. Authenticate service-to-service calls, apply request size/time limits, and keep the Python service private (no public unauthenticated listener).
5. **Tenant isolation**: derive tenant and user scope from verified server-side identity. Persist memory, sessions, journals, approvals, and audit records with tenant/user scope. Do not rely on AgentX's current in-process dictionaries for multi-worker production.
6. **Tool governance**: allow-list tools per business; destructive actions remain blocked until a one-time, user-bound approval is confirmed. Record who requested, approved, and executed each action.
7. **Data protection**: never send E2EE keys, ciphertext, credentials, or unrelated conversation history to model providers. Cloud providers remain opt-in and endpoint-configured. Define retention/deletion for prompts, memory, journals, generated files, and audit events.
8. **User experience**: expose the assistant as an explicit business-assistant participant/action, with visible AI disclosure, pause/disable controls, and a human handoff path.

## Proposed API contract (not yet implemented)

- Node gateway: authenticated Rasan route, e.g. `POST /api/assistant/message`.
- Request: server-derived `user_id`, `business_id`, `conversation_id`, client-generated idempotency key, selected plaintext message, and explicitly selected attachment metadata.
- Python service: private `POST /v1/messages`; validates schema and tenant binding, then calls `RasanBridge.handle_message`.
- Response: `reply_id`, reply text, specialist, evidence summary, approval-required state, and declared limitations. No raw internal chain-of-thought.
- Approval: a separate authenticated endpoint bound to the same user, tenant, task, and one-time approval token.

These paths are design names only; no public endpoint is claimed to exist yet.

## Security findings carried forward from AgentX v0.8.0 review

- The AST sandbox is defense-in-depth, not a security boundary for hostile code. Production execution of untrusted code requires OS/container isolation (e.g. unprivileged container, seccomp/AppArmor, no network by default, read-only filesystem, resource limits).
- AgentX's current user memory, rate limits, and delivery cache are process-local. They are not sufficient for horizontally scaled production until backed by a shared, tenant-scoped store and atomic idempotency.
- The PDF and Arabic shaping dependencies must be installed and tested in the target deployment image.
- Tool permissions must be narrower than the full development registry when exposed to business users.

## Staged delivery

### Stage A — package import (source vendored; runtime lock pending)
- ✅ Reviewed AgentX source and tests are vendored under `agentx/` at commit `51b2021` (v0.8.0), recorded in `agentx/VENDORED_SHA.txt` and `agentx/NOTICE`. Refresh with `scripts/sync-agentx.sh <sha>`.
- ⬜ Add a pinned Python runtime/dependency lock and an isolated test workflow for `agentx/`.
- ✅ AgentX's own tests are preserved (`agentx/tests/`); caches, bytecode, PDF output and local runtime data are excluded.

### Stage B — internal service
- Add a private Python service wrapper with health/readiness checks, strict request/response schemas, authentication, timeouts, and structured audit events.
- Add Node gateway integration behind a disabled-by-default feature flag.
- No automatic execution of destructive tools.

### Stage C — business product
- Add business/agent configuration, permissions, conversation binding, human handoff, retention controls, and UI.
- Add multi-tenant, cross-process, concurrency, abuse, and privacy tests.

### Release gates
- AgentX tests pass in the pinned target Python version, including PDF dependencies.
- Rasan's existing Node, web, Flutter, E2E, security, and dependency gates remain green.
- Cross-tenant access tests prove isolation for memory, files, approvals, journals, and idempotency.
- E2E tests prove encrypted ordinary conversations are not silently exposed to AgentX.
- Security review approves the service boundary and OS-level isolation before enabling tools that execute code or perform external side effects.

## Known limitation (Stage B)

The consent flow, the consent JWT, the audit log, and the API contract are
complete and tested. However, the Python `agentx/` service (v0.8.0) does not
implement an HTTP server — it is a library plus a REPL, with no
`POST /v1/assistant/respond` handler.

Impact:

- `RASAN_AGENTX_ENABLED` unset/false (the default) → `503 assistant_disabled`.
- Enabled without Stage C → `502 assistant_upstream_unavailable` (the adapter
  proxies to `AGENTX_SERVICE_URL`, which has nothing to answer).

Next: **Stage C** — implement `POST /v1/assistant/respond` as an HTTP server
inside `agentx/` and connect a real model provider. This PR delivers the
security layer, not the model server.

## Current status

This document records the integration decision and required architecture. AgentX
source is vendored under `agentx/` (Stage A, partial). Stage B ships the
consent-gated handoff seam and the client UI, but it does **not** claim that an
upstream HTTP service exists or that the assistant is enabled in production:

- `POST /v1/assistant/respond` still has no implementation in `agentx/`, so
  `/api/assistant/respond` proxies to `AGENTX_SERVICE_URL` and its reply is
  mocked in the test suite. There is no real model call end-to-end yet.
- `RASAN_AGENTX_ENABLED` stays off by default (unset ⇒ 503 `assistant_disabled`).
- `server/server.js` now wires `jwtSecret` and a fail-closed
  `resolveAssistantScope` that reads `conversation_ai` only; there is still no
  owner-facing UI to populate that table, so the feature is inert until an
  operator seeds a row (`enabled = 1`).
- Stage B privacy contract, enforced in `server/agentx.js`:
  - **Consent per message**: the client decrypts locally, shows an explicit
    disclosure, then `POST /api/assistant/consent` mints a 5-minute HS256 token
    bound to `(user, conversation)`. `POST /api/assistant/respond` rejects a
    missing/expired/invalid/mismatched token with 403 and never falls back to a
    boolean flag.
  - **No server-side decryption**: the route reads membership only
    (`conversations JOIN conversation_members`) and never touches
    `messages`/`ciphertext`.
  - **No prompt or reply persistence**: `ai_audit` stores who/where/event/status
    only (`consent_granted`, `consent_rejected`, `request_sent`,
    `response_received`, `error`) — never the text.
  - **Client UI**: a "🤖 اسأل AI" action appears in DM message menus; the modal
    previews the exact plaintext that will be sent and offers an opt-out
    "don't ask again" toggle stored locally.
- Tests: `tests/agentx.test.js` covers the consent matrix (missing, legacy
  boolean, expired, wrong conversation, wrong user, wrong secret, disabled
  secret), membership/scope fail-closed paths, text/response size limits,
  timeout, and a content-free audit assertion (22 tests).
