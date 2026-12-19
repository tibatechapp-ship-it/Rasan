// F4 — تقوية إعادة الاتصال: كل رسالة تدخل الطابور أولاً، لا تُحذف إلا بإقرار
// أو رفض يحمل clientId، ولا تُعاد بلا حدود.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const appSrc = read('web/app.js');
const serverSrc = read('server/server.js');

function loadOutbox() {
  const wire = appSrc.slice(appSrc.indexOf('function wireMessage'), appSrc.indexOf('// F4 (reconnect hardening)'));
  const flow = appSrc.slice(appSrc.indexOf('const MAX_OUTBOX_ATTEMPTS'), appSrc.indexOf('\napplyI18n(state.locale);'));
  const body = `${wire}\n${flow}\nreturn { sendOrQueue, flushOutbox, wireMessage, MAX_OUTBOX_ATTEMPTS };`;
  return body;
}

function harness() {
  const emitted = [];
  const toasts = [];
  const statuses = [];
  const rendered = [];
  const state = { outbox: [], activeConv: { id: 7 }, user: { id: 42, username: 'me' }, locale: 'ar', socket: { connected: true, id: 'S1', emit: (ev, p) => emitted.push({ ev, p }) } };
  const document = { querySelector: (sel) => rendered.find((r) => sel.includes(r.clientId)) || null };
  const fn = new Function('state', 'document', 'appendMessage', 'showToast', 'setMsgStatus', 'saveOutbox', 'newClientId', 'I18N', loadOutbox());
  const api = fn(state, document, (m) => rendered.push(m), (m, k) => toasts.push({ m, k }), (c, s) => statuses.push({ c, s }), () => {}, () => 'cid-' + Math.floor(Math.random() * 1e6), { ar: { sendFailed: 'فشل' } });
  return { api, state, emitted, toasts, statuses, rendered };
}

const base = () => ({ conversationId: 7, ciphertext: 'c', iv: 'i', type: 'file', _preview: 'صورة' });

describe('طابور الإرسال وإعادة الاتصال', () => {
  it('الإرسال يدخل الطابور أولاً ثم يُرسل من الطابور بنوع محايد', () => {
    const h = harness();
    h.api.sendOrQueue(base(), { preview: 'صورة', pendingRender: true });
    expect(h.state.outbox.length).toBe(1);
    expect(h.emitted.length).toBe(1);
    expect(h.emitted[0].p.type).toBe('text'); // F4: النوع الحقيقي لا يعبر السلك
    expect(h.emitted[0].p._preview).toBeUndefined(); // الحقول المحلية لا تُرسل
    expect(h.rendered[0].pending).toBe(true);
  });

  it('لا تكرار داخل نفس الاتصال قبل نافذة الإقرار، ويعيد المحاولة على اتصال جديد', () => {
    const h = harness();
    h.api.sendOrQueue(base());
    h.api.flushOutbox();
    expect(h.emitted.length).toBe(1); // خلال 3 ثوانٍ — لا إرسال مكرر
    h.state.socket.id = 'S2'; // اتصال جديد
    h.api.flushOutbox();
    expect(h.emitted.length).toBe(2);
  });

  it('سقف المحاولات يُسقط العنصر ويوسمه فاشلاً بدل حلقة لا نهائية', () => {
    const h = harness();
    h.api.sendOrQueue(base());
    const item = h.state.outbox[0];
    // حاكِ محاولات متكررة على اتصالات متتالية
    for (let i = 0; i < h.api.MAX_OUTBOX_ATTEMPTS + 1; i++) {
      item._lastEmit = 0; item._socketId = 'old';
      h.api.flushOutbox();
    }
    expect(h.state.outbox.length).toBe(0);
    expect(h.statuses.at(-1)).toEqual({ c: item.clientId, s: 'failed' });
    expect(h.toasts.at(-1).k).toBe('error');
  });

  it('الإقرار يحذف العنصر، ورفض clientId يحذف عنصرًا واحدًا فقط', () => {
    const ack = appSrc.slice(appSrc.indexOf('state.socket.on("message:ack"'), appSrc.indexOf('state.socket.on("message", async'));
    expect(ack).toMatch(/findIndex\(o => o\.clientId === clientId\)/);
    expect(ack).toMatch(/box\.splice\(idx, 1\); saveOutbox\(\)/);

    const rej = appSrc.slice(appSrc.indexOf('state.socket.on("message:rejected"'), appSrc.indexOf('// ===== أحداث الإشراف'));
    expect(rej).toMatch(/clientId: rejCid/);
    expect(rej).toMatch(/findIndex\(\(o\) => o\.clientId === rejCid\)/);
    expect(rej).toMatch(/setMsgStatus\(rejCid, "failed"\)/);
    // bad_counter يبقى يُفرّغ المحادثة كلها (إعادة ترقيم) — سلوك قديم محفوظ
    expect(rej).toMatch(/state\.outbox = state\.outbox\.filter\(\(o\) => o\.conversationId !== rejConvId\)/);
  });

  it('ربط connect يعيد ضبط المحاولات ثم يفرّغ الطابور', () => {
    const conn = appSrc.slice(appSrc.indexOf('state.socket.on("connect"'), appSrc.indexOf('state.socket.on("disconnect"'));
    expect(conn).toMatch(/loadOutbox\(\)/);
    expect(conn).toMatch(/delete o\._lastEmit; delete o\._socketId/);
    expect(conn).toMatch(/flushOutbox\(\)/);
    expect(conn.indexOf('flushOutbox')).toBeGreaterThan(conn.indexOf('delete o._lastEmit'));
  });

  it('الخادم يُرفق clientId (نصّ ≤64) بكل رفض داخل معالج الرسالة', () => {
    expect(serverSrc).toMatch(/const rejCid = typeof clientId === "string" && clientId\.length <= 64 \? clientId : undefined/);
    expect(serverSrc).toMatch(/\.\.\.\(rejCid \? \{ clientId: rejCid \} : \{\}\)/);
    const handler = serverSrc.slice(serverSrc.indexOf('socket.on("message", (payload)'), serverSrc.indexOf('socket.on("message:delete"'));
    const reasons = [...handler.matchAll(/reject\(\{ reason: "([a-z0-9_]+)"/g)].map((m) => m[1]);
    expect(reasons.length).toBe(14); // bad_counter مرتان + aad_version_deprecated: تحقق صيغة + فحص تعاقب
    for (const r of ["bad_nonce", "bad_counter", "bad_ratchet", "bad_ratchet_pn", "bad_x3dh_hdr", "ratchet_requires_device", "blocked", "reply_invalid", "channel_readonly", "key_version_mismatch", "bad_attachment", "bad_msg_num"]) expect(reasons).toContain(r);
    // الإرسال المباشر الوحيد المسموح داخل المعالج هو جسم المساعد reject نفسه
    expect(handler.match(/socket\.emit\("message:rejected"/g).length).toBe(1);
    expect(handler).toMatch(/const reject = \(extra\) => socket\.emit\("message:rejected"/);
  });
});
