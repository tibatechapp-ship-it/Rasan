// أدوات مشتركة لاختبارات F5:
// 1) تحميل وحدات المتصفح (IIFE تضع globalThis.*) في jsdom كما يفعل المتصفح.
// 2) تشغيل راوتر f5 على منفذ عشوائي مع auth وهمي + قاعدة بيانات مؤقتة.
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const ROOT = process.cwd();
export const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ينفّذ ملفاً كاملاً (سكربت كلاسيكي يضع globalThis.<Name>) — نفس ما يفعله <script>.
export function loadGlobal(rel) {
  // eslint-disable-next-line no-new-func
  new Function(readSrc(rel))();
}

// ينفّذ ملفاً يكتب window.<name> ويعيده (بدون تلويث window العام في jsdom).
export function loadWindow(rel, name) {
  // eslint-disable-next-line no-new-func
  return new Function('window', `${readSrc(rel)}\nreturn window.${name};`)({});
}

// مخزن key/value في الذاكرة بعقد IndexedDB المبسّط المستخدم في app.js.
export function memStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    get: async (k) => (map.has(k) ? map.get(k) : null),
    put: async (k, v) => { map.set(k, v); },
    del: async (k) => { map.delete(k); },
    _map: map,
  };
}

/**
 * يشغّل راوتر F5 على قاعدة بيانات مؤقتة.
 * يعيد { db, port, call, apiFor, close }.
 * `call`  → { status, data } بلا رمي.
 * `apiFor(token)` → يرمي عند 4xx/5xx (مثل api() في app.js)، ويعيد JSON.
 */
export async function bootF5({ sendPush } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'rasan-f5-'));
  process.env.DATA_DIR = dataDir;

  const { db } = await import('../server/db.js');
  const express = (await import('express')).default;
  const { createRouter } = await import('../server/f5.js');

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const authRequired = (req, res, next) => {
    const m = /^Bearer u:(\d+)$/.exec(req.headers.authorization || '');
    if (!m) return res.status(401).json({ error: 'unauthorized' });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(m[1]));
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    req.user = user;
    return next();
  };
  app.use('/api', createRouter({ authRequired, ...(sendPush ? { sendPush } : {}) }));

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const call = async (path, { method = 'GET', token, body } = {}) => {
    const headers = {};
    if (token) headers.authorization = `Bearer u:${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  };

  const apiFor = (token) => async (path, { method = 'GET', body } = {}) => {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    // app.js's api() gets full paths like "/api/devices"; call() already adds "/api".
    const rel = path.startsWith('/api/') ? path.slice(4) : path;
    const r = await call(rel, { method, token, body: parsed });
    if (r.status >= 400) throw new Error(r.data?.error || `HTTP ${r.status}`);
    return r.data;
  };

  const close = () => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  };

  return { db, port, call, apiFor, close };
}

// يزرع مستخدماً بسيطاً (نفس أعمدة group_keys.test.js).
export function seedUser(db, id, username) {
  db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(id, username, 'x', Date.now());
}
