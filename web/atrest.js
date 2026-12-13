// F4 — تشفير البيانات الحساسة في المخزن المحلي (IndexedDB) على الجهاز نفسه.
// يشفّر القيم الحساسة فقط (مفتاح الهوية، مفتاح القصص، والنسخة السابقة) بحيث لا
// تظهر المفاتيح الخاصة كنص واضح في تفريغ IndexedDB. المفتاح مشتق من سر جهاز
// عشوائي عبر PBKDF2-SHA256 (600k) → AES-GCM-256.
// حدّ صريح: سر الجهاز نفسه محفوظ في localStorage — من يملك النطاق كاملاً (سكربت
// XSS أو نسخ كامل للجهاز) يمكنه اشتقاق المفتاح؛ الحماية هنا ضد تفريغ/نسخ
// IndexedDB وحده (نسخ احتياطي، أدوات فحص) وليس ضد سكربت داخل الصفحة.
(function () {
  const SENSITIVE = ["myKeypair", "myKeypair_prev", "selfStoryKey"];
  const ITERATIONS = 600000;
  const PREFIX = "r1:";
  const LS_SECRET = "rasan_atrest_secret";

  function b64(buf) {
    const bytes = typeof buf === "string" ? new TextEncoder().encode(buf) : new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function unb64(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function deviceSecret() {
    let s = null;
    try { s = localStorage.getItem(LS_SECRET); } catch {}
    if (!s || !/^[A-Za-z0-9+/=]{40,}$/.test(s)) {
      s = b64(crypto.getRandomValues(new Uint8Array(32)));
      try { localStorage.setItem(LS_SECRET, s); } catch {}
    }
    return s;
  }

  async function deriveKey(secret, saltB64) {
    const base = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: unb64(saltB64), iterations: ITERATIONS, hash: "SHA-256" },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }

  async function seal(text, secret) {
    const sec = secret || await deviceSecret();
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(sec, salt);
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(String(text)));
    return PREFIX + b64(JSON.stringify({ s: salt, i: b64(iv), c: b64(ct) }));
  }

  async function open(value, secret) {
    if (typeof value !== "string" || !value.startsWith(PREFIX)) return null;
    try {
      const obj = JSON.parse(new TextDecoder().decode(unb64(value.slice(PREFIX.length))));
      const sec = secret || await deviceSecret();
      const key = await deriveKey(sec, obj.s);
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(obj.i) }, key, unb64(obj.c));
      return new TextDecoder().decode(pt);
    } catch { return null; }
  }

  function isSensitive(key) { return SENSITIVE.indexOf(key) !== -1; }

  async function sealJson(key, val, secret) { return seal(JSON.stringify(val), secret); }

  // توافق خلفي: قيمة غير مشفّرة (قديمة) تُعاد كما هي، والقيمة المشفّرة تُفكّ؛
  // فك فاشل (تلف/سر مختلف) يعيد null بدل رمي استثناء.
  async function openJson(key, stored, secret) {
    if (typeof stored !== "string" || !stored.startsWith(PREFIX)) return stored;
    const text = await open(stored, secret);
    if (text == null) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  const api = { SENSITIVE, ITERATIONS, PREFIX, deriveKey, seal, open, sealJson, openJson, isSensitive, deviceSecret };
  if (typeof window !== "undefined") window.RasanAtRest = api;
  else if (typeof globalThis !== "undefined") globalThis.RasanAtRest = api;
})();
