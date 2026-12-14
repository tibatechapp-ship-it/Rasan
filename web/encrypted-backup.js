// F5 — النسخة الاحتياطية المشفّرة: استعادة حسابك على جهاز جديد.
//
// ما يُنسخ: مفاتيح الهوية والتوقيع وجلسات ratchet (كل ما في IndexedDB تحت
// مفاتيح معروفة). ما لا يُنسخ أبداً: عبارة المرور نفسها أو مفتاحها — الخادم
// يرى blob مشفّراً فقط، وعبارة المرور لا تصل إليه أبداً.
//
// التشفير هنا scrypt (N=2^15) عبر web/scrypt.js — أقوى ضد القاموس من PBKDF2
// بنفس الزمن على الهاتف؛ الخادم يخزّن kdf/N/salt/iv/ciphertext فقط.
window.RasanBackup = (() => {
  const MAX_KEYS = 400;

  // يجمع حالة الجهاز من IndexedDB عبر دوال محقونة (list/get) — الوحدة لا
  // تلمس indexedDB مباشرة كي تعمل في الاختبارات بخريطة.
  async function collect({ list, get }) {
    const out = {};
    const keys = await list();
    for (const k of keys) {
      if (typeof k !== "string") continue;
      // لا ننسخ أسرار at-rest الخاصة بالجهاز نفسه: مفتاح الخزنة المحلي
      // (atrest secret) مشتق من بصمة هذا الجهاز، نسخه لجهاز آخر يجعله بلا
      // معنى وقد يفتح بيانات قديمة بمفتاح ميت. المفاتيح المنطقية تُنسخ كما هي.
      if (k === "ratchet:meta:_device") continue;
      try {
        const v = await get(k);
        if (v !== undefined) out[k] = v;
      } catch { /* مفتاح تالف يُترك */ }
    }
    const names = Object.keys(out);
    if (names.length > MAX_KEYS) throw new Error("backup: too many keys");
    return out;
  }

  async function create({ passphrase, list, get, deviceId = null }) {
    const state = await collect({ list, get });
    const body = {
      format: "rasan-backup", v: 1, createdAt: Date.now(),
      deviceId, keys: state,
    };
    const env = await RasanVault.sealText(passphrase, JSON.stringify(body));
    return { ...env, payloadVersion: 1 };
  }

  async function upload({ backup, api }) {
    if (!backup || backup.kdf !== "scrypt") throw new Error("backup: bad envelope");
    return api("/api/backup", {
      method: "PUT",
      body: JSON.stringify({
        version: 2, kdf: "scrypt", iterations: backup.N,
        salt: backup.salt, iv: backup.iv, ciphertext: backup.ct,
      }),
    });
  }

  async function download({ api }) {
    return api("/api/backup");
  }

  async function restore({ remote, passphrase, put, deviceId = null }) {
    if (!remote || remote.kdf !== "scrypt") throw new Error("backup: server has no scrypt backup");
    const text = await RasanVault.openText(passphrase, {
      kdf: "scrypt", N: remote.iterations, salt: remote.salt, iv: remote.iv, ct: remote.ciphertext,
    });
    const body = JSON.parse(text);
    if (body?.format !== "rasan-backup") throw new Error("backup: wrong payload");
    // جهاز جديد يحتفظ بمعرّف جهازه الحالي: نسخ deviceId القديم يجعل جهازين
    // يحملان نفس المعرّف فتنكسر أرقام التسلسل وسجلات المزامنة.
    const keys = { ...body.keys };
    if (deviceId) {
      try { await put("deviceId", deviceId); } catch { /* المتجر قد يرفض */ }
      delete keys.deviceId;
    }
    let written = 0;
    for (const [k, v] of Object.entries(keys)) {
      await put(k, v);
      written += 1;
    }
    return { ok: true, written, createdAt: body.createdAt, fromDevice: body.deviceId || null };
  }

  async function wipe({ api }) {
    return api("/api/backup", { method: "DELETE" });
  }

  return { collect, create, upload, download, restore, wipe, MAX_KEYS };
})();
