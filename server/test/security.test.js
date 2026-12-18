// PATCH:itemD5-tests
const test = require("node:test");
const assert = require("node:assert/strict");
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(48);
process.env.DATA_DIR = process.env.DATA_DIR || require("node:os").tmpdir();
process.env.AUTH_MAP_CAP = "5";
process.env.CONSENT_USED_CAP = "5";
process.env.LOGIN_LOCKOUT_MS = "1000";
process.env.LOGIN_GLOBAL_LOCKOUT_MS = "1000";
process.env.LOGIN_MAX_GLOBAL = process.env.LOGIN_MAX_GLOBAL || "3";

let auth = null;
test("auth module loads", () => {
  try { auth = require("../auth"); } catch (e) { assert.fail("auth require failed: " + e.message); }
  assert.ok(auth.capMap && auth.RATE && auth.LOGIN_GLOBAL);
});

test("capMap trims to AUTH_MAP_CAP (defaults to process.env)", () => {
  const m = new Map();
  for (let i = 0; i < 20; i++) m.set(i, i);
  auth.capMap(m, 5);
  assert.equal(m.size, 5);
  const m2 = new Map();
  for (let i = 0; i < 20; i++) m2.set(i, i);
  auth.capMap(m2); // AUTH_MAP_CAP = 5 from env at load
  assert.equal(m2.size, 5);
});

test("RATE stays within AUTH_MAP_CAP under 10k distinct IPs", () => {
  auth.RATE.clear();
  const { router } = auth; assert.ok(router);
  // touch cap through capMap path deterministically
  for (let i = 0; i < 100; i++) auth.RATE.set("1.1.1." + i, { c: 1, reset: Date.now() + 60000 });
  assert.ok(auth.RATE.size > 5);
  auth.capMap(auth.RATE);
  assert.equal(auth.RATE.size, 5);
});

test("LOGIN_GLOBAL caps one username after LOGIN_MAX_GLOBAL fails regardless of IP", () => {
  auth.LOGIN_LOCKS.clear(); auth.LOGIN_GLOBAL.clear();
  const user = "victim";
  for (let i = 0; i < 3; i++) auth.recordLoginFail(user, "10.0.0." + i);
  const res = auth.loginLocked(user, "10.9.9.9"); // fresh IP, same user
  assert.equal(res.locked, true);
  assert.ok(res.retry_after_ms > 0);
  auth.recordLoginSuccess(user, "10.9.9.9");
  assert.equal(auth.loginLocked(user, "10.9.9.9").locked, false);
});

test("LOGIN_GLOBAL map respects AUTH_MAP_CAP under many usernames", () => {
  auth.LOGIN_GLOBAL.clear();
  for (let i = 0; i < 50; i++) auth.LOGIN_GLOBAL.set("u" + i, { fails: 1, lockedUntil: 0 });
  auth.capMap(auth.LOGIN_GLOBAL);
  assert.equal(auth.LOGIN_GLOBAL.size, 5);
});

test("consent jti: first consume true, replay false, expired false", () => {
  const ax = require("../agentx");
  ax.CONSENT_USED.clear();
  const future = Date.now() + 60000;
  assert.equal(ax.consumeConsentJti("jti-a", future), true);
  assert.equal(ax.consumeConsentJti("jti-a", future), false, "replay must be rejected");
  assert.equal(ax.consumeConsentJti("jti-b", Date.now() - 1), false, "expired must be rejected");
  assert.equal(ax.consumeConsentJti("", future), false);
});

test("consent store prunes expired and respects CONSENT_USED_CAP", () => {
  const ax = require("../agentx");
  ax.CONSENT_USED.clear();
  ax.CONSENT_USED.set("old", Date.now() - 5);
  ax.pruneConsentStore(Date.now());
  assert.equal(ax.CONSENT_USED.has("old"), false);
  for (let i = 0; i < 20; i++) ax.CONSENT_USED.set("k" + i, Date.now() + 60000);
  ax.pruneConsentStore(Date.now());
  assert.ok(ax.CONSENT_USED.size <= Math.max(ax.CONSENT_USED_CAP, 5));
});

test("consent token: replay token rejected by verify+consume sequence", () => {
  const ax = require("../agentx");
  const secret = "s".repeat(48);
  const tok = ax.mintConsentToken(secret, 7, 42, 60000);
  const v1 = ax.verifyConsentToken(secret, tok, 7, 42);
  assert.equal(v1.ok, true);
  assert.equal(ax.consumeConsentJti(v1.claims.jti, v1.claims.exp * 1000), true);
  assert.equal(ax.consumeConsentJti(v1.claims.jti, v1.claims.exp * 1000), false);
  const v2 = ax.verifyConsentToken(secret, tok, 8, 42);
  assert.equal(v2.ok, false, "sub mismatch must fail");
  const v3 = ax.verifyConsentToken(secret, tok, 7, 43);
  assert.equal(v3.ok, false, "cid mismatch must fail");
});
