// calls-hardening.test.js — F7: تشديد مسار المكالمات بعد تدقيق F6.
//
// العيوب الأربعة التي يثبت هذا الملف إغلاقها:
// 1. اقتران انشغال بلا TTL: عميل يتخلّى عن الرنين يترك الطرفين "مشغولين" للأبد
//    (كان server.js:475 يُسقط العرض لاحقاً بصمت). الحل: وحدة callpairs مع كنس،
//    وبالمراجعة F7.1: الاقتران المؤكد (answer وصل) مُعفى من الكنس إطلاقاً.
// 2. مهلة الرنين عند العميل لم تكن ترسل call:end — نفس التسرّب من الطرف الآخر.
// 3. call.peerFp المختوم كان يُخزَّن ولا يُقارن إطلاقاً (بيانات ميتة).
// 4. جهازا مستجيب يمكنهما القبول معاً — بلا إشارة answered_elsewhere.
//
// الاختبارات السلوكية تشغّل وحدة callpairs وحدةً، والعميل يُحمَّل عبر helpers.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGlobal, readSrc } from './f5-helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

describe('F7 server: call pairing TTL (behavioral)', () => {
  const { createCallPairs, CALL_PAIR_TTL_MS } = require('../server/callpairs.js');

  it('default TTL is 2 minutes (rings 45s; a live call refreshes on every event)', () => {
    expect(CALL_PAIR_TTL_MS).toBe(120000);
  });

  it('set() pairs both sides with a shared timestamp', () => {
    const p = createCallPairs();
    p.set(1, 2, 9, 1000);
    expect(p.get(1)).toMatchObject({ peer: 2, conversationId: 9, at: 1000 });
    expect(p.get(2)).toMatchObject({ peer: 1, conversationId: 9, at: 1000 });
  });

  it('sweep() removes BOTH sides once the pair is stale — no permanent busy', () => {
    const p = createCallPairs();
    p.set(1, 2, 9, 1000);
    expect(p.sweep(1000 + CALL_PAIR_TTL_MS)).toBe(0); // not yet
    expect(p.sweep(1000 + CALL_PAIR_TTL_MS + 1)).toBe(1);
    expect(p.has(1)).toBe(false);
    expect(p.has(2)).toBe(false);
  });

  it('touch() keeps a long live call alive (answer/ICE refresh the stamp)', () => {
    const p = createCallPairs();
    p.set(1, 2, 9, 1000);
    p.touch(1, 2, 1000 + CALL_PAIR_TTL_MS - 5);
    // لو لم يُجدَّد لكان الاقتران ميتاً هنا:
    expect(p.sweep(1000 + CALL_PAIR_TTL_MS + 100)).toBe(0);
    expect(p.get(1).peer).toBe(2);
  });

  it('confirm() pins an answered pair across the TTL — a live call never expires', () => {
    const p = createCallPairs();
    p.set(1, 2, 9, 1000);
    p.confirm(1, 2, 1000 + 500);
    expect(p.sweep(1e12)).toBe(0); // حتى بعد ساعة بلا أي إشارة
    expect(p.get(1)).toMatchObject({ peer: 2, confirmed: true });
    expect(p.get(2)).toMatchObject({ peer: 1, confirmed: true });
  });

  it('confirm() does not protect an unpaired or group entry', () => {
    const p = createCallPairs();
    p.map.set(7, { peer: null, conversationId: 5, group: true });
    p.confirm(7, 8, 1000);
    expect(p.get(7).confirmed).toBeUndefined();
    p.confirm(1, 2, 1000); // لا إدخال أصلاً — لا أثر
    expect(p.has(1)).toBe(false);
  });

  it('a confirmed pair is still released by clear() (end/reject/disconnect)', () => {
    const p = createCallPairs();
    p.set(1, 2, 9, 1000);
    p.confirm(1, 2, 2000);
    p.clear(1, 2);
    expect(p.has(1)).toBe(false);
    expect(p.has(2)).toBe(false);
  });

  it('a re-paired entry loses confirmation (set() starts a fresh ring)', () => {
    const p = createCallPairs();
    p.set(1, 2, 9, 1000);
    p.confirm(1, 2, 2000);
    p.set(1, 3, 9, 3000);
    expect(p.get(1).confirmed).toBeUndefined();
    expect(p.sweep(3000 + CALL_PAIR_TTL_MS + 1)).toBe(1);
    expect(p.has(2)).toBe(false);
  });

  it('group-call entries ({peer:null}) are never swept by the pair TTL', () => {
    const p = createCallPairs();
    p.map.set(7, { peer: null, conversationId: 5, group: true });
    p.set(1, 2, 9, 1000);
    expect(p.sweep(1e12)).toBe(1);
    expect(p.has(7)).toBe(true);
  });

  it('clear() drops both sides (end/reject/disconnect)', () => {
    const p = createCallPairs();
    p.set(1, 2, 9);
    p.clear(1, 2);
    expect(p.has(1)).toBe(false);
    expect(p.has(2)).toBe(false);
  });

  it('sweep() never deletes a peer that was re-paired with someone else', () => {
    const p = createCallPairs();
    p.set(1, 2, 9, 1000);
    // الطرف 2 أعاد الاقتران مع 3 قبل الكنس (نافذة سباق)
    p.map.set(2, { peer: 3, conversationId: 9, at: 5000 });
    p.sweep(1000 + CALL_PAIR_TTL_MS + 1);
    expect(p.has(1)).toBe(false);
    expect(p.get(2)?.peer).toBe(3);
  });
});

describe('F7 server: source contracts', () => {
  const server = read('server/server.js');
  // معالجات الإشارات تعيش داخل io.on("connection") قبل عنوان القسم الثابت —
  // الشريحة الصحيحة من أول معالج إلى disconnect.
  const callSection = server.slice(
    server.indexOf('socket.on("call:offer"'),
    server.indexOf('socket.on("disconnect"')
  );

  it('wires the TTL module and a 30s sweep timer (unref’d so it never holds the process)', () => {
    expect(server).toMatch(/const \{ createCallPairs \} = require\("\.\/callpairs"\)/);
    expect(server).toMatch(/const callPairs = createCallPairs\(\);/);
    expect(server).toMatch(/setInterval\(\(\) => callPairs\.sweep\(\), 30000\)/);
    expect(server).toMatch(/callSweepTimer\.unref/);
  });

  it('refreshes the pair on answer and on every ICE candidate', () => {
    expect(callSection.match(/callPairs\.touch\(uid, toUserId\);/g)?.length).toBe(2);
  });

  it('pins the pair on relayed answer so a live call is TTL-exempt (F7.1)', () => {
    expect(callSection).toMatch(/callPairs\.confirm\(uid, toUserId\);/);
    // الترتيب: touch ثم confirm قبل ترحيل الإجابة
    expect(callSection.indexOf('callPairs.confirm(uid, toUserId)')).toBeLessThan(
      callSection.indexOf('target.emit("call:answer"')
    );
  });

  it('a caller already busy is told, never silently dropped', () => {
    expect(callSection).not.toMatch(/if \(callBusy\.has\(uid\)\) return;/);
    expect(callSection).toMatch(/socket\.emit\("call:busy", \{ self: true \}\)/);
  });

  it('relays answered_elsewhere to the answering user’s OTHER sockets only', () => {
    expect(callSection).toMatch(
      /for \(const target of userSockets\(uid\)\) \{\s*if \(target\.id !== socket\.id\) target\.emit\("call:end", \{ from: toUserId, reason: "answered_elsewhere" \}\);/
    );
  });
});

describe('F7 client: DTLS fingerprint pin (behavioral)', () => {
  loadGlobal('web/calls.js');
  const C = globalThis.RasanCalls;

  const offerSdp = [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    'a=fingerprint:sha-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  ].join('\r\n');

  it('accepts the exact sealed fingerprint', () => {
    const fp = C.dtlsFingerprint(offerSdp);
    expect(fp).toBe('sha-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89');
    expect(C.fingerprintMatches(offerSdp, fp)).toBe(true);
  });

  it('is case-insensitive on the algorithm and digest (SDP case varies by browser)', () => {
    expect(C.fingerprintMatches(offerSdp, 'SHA-256 ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89')).toBe(true);
  });

  it('rejects a different digest (SDP that does not match what was sealed)', () => {
    const other = offerSdp.replace('AB:CD', 'FF:EE');
    expect(C.fingerprintMatches(other, C.dtlsFingerprint(offerSdp))).toBe(false);
  });

  it('rejects a missing sealed fingerprint (downgrade hygiene)', () => {
    expect(C.fingerprintMatches(offerSdp, null)).toBe(false);
    expect(C.fingerprintMatches(offerSdp, '')).toBe(false);
    expect(C.fingerprintMatches(offerSdp, '   ')).toBe(false);
  });

  it('rejects an SDP with no fingerprint at all', () => {
    expect(C.fingerprintMatches('v=0\r\nm=audio 9 RTP/AVP 0', 'sha-256 AA:BB')).toBe(false);
  });
});

describe('F7 client: wiring contracts (app.js / i18n / index.html)', () => {
  const app = readSrc('web/app.js');
  const i18n = read('web/i18n.js');
  const html = read('web/index.html');

  it('pins the fingerprint before applying the remote answer (caller side)', () => {
    expect(app).toMatch(
      /if \(!RasanCalls\.fingerprintMatches\(inner\.sdp, inner\.fp\)\) throw new Error\("dtls fingerprint mismatch"\);/
    );
  });

  it('pins the fingerprint before applying the stored offer (callee side)', () => {
    expect(app).toMatch(
      /if \(!RasanCalls\.fingerprintMatches\(call\.offer, call\.peerFp\)\) throw new Error\("dtls fingerprint mismatch"\);/
    );
  });

  it('both ringing timeouts tell the server (call:end) before tearing down', () => {
    expect(app).toMatch(
      /if \(state\.socket\) state\.socket\.emit\("call:end", \{ toUserId: call\.peerId \}\);\s*\n\s*teardownCall\(\);\s*\n\s*showToast\(t\("callNoAnswer"\), "info"\);/
    );
  });

  it('call:end with answered_elsewhere shows its own message, not "call ended"', () => {
    expect(app).toMatch(/reason === "answered_elsewhere"\) \{ showToast\(t\("callAnsweredElsewhere"\), "info"\); return; \}/);
  });

  it('i18n has callAnsweredElsewhere in Arabic and English', () => {
    expect(i18n).toMatch(/callAnsweredElsewhere:"رُدّ على المكالمة من جهاز آخر"/);
    expect(i18n).toMatch(/callAnsweredElsewhere:"Call was answered on another device"/);
  });

  it('calls.js is still loaded before app.js (fingerprint helper available)', () => {
    expect(html.indexOf('/calls.js')).toBeGreaterThan(-1);
    expect(html.indexOf('/calls.js')).toBeLessThan(html.indexOf('/app.js'));
  });
});
