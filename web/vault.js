// F5 — الخزنة (Vault): ملف واحد مشفّر بعبارة مرور، يخرج من الجهاز كملف عادي.
//
// الفرق عن النسخة الاحتياطية (encrypted-backup.js): الخزنة ملف قابل للحفظ في
// أي مكان (تنزيل/مشاركة/سحابة المستخدم) وتفتحها بأي جهاز؛ النسخة الاحتياطية
// blob على الخادم مرتبط بالحساب. الاثنان يستخدمان نفس البدائية (scrypt →
// AES-256-GCM) وكلاهما لا يكشف شيئاً للخادم.
//
// scrypt-js وحدها (vendored في web/scrypt.js) لأن Web Crypto لا توفّر scrypt.
// N=2^15، r=8، p=1 = ~32MB ذاكرة، إطار زمني مقبول على الهاتف ويصعّب القاموس.
window.RasanVault = (() => {
  const FORMAT = "rasan-vault";
  const DEFAULTS = { N: 32768, r: 8, p: 1 };
  const SALT_LEN = 16;

  function randB64(n) {
    return RasanCrypto.b64(crypto.getRandomValues(new Uint8Array(n)));
  }
  async function scryptKey(passphrase, saltB64, { N = DEFAULTS.N, r = DEFAULTS.r, p = DEFAULTS.p } = {}) {
    if (typeof RasanScrypt === "undefined") throw new Error("vault: scrypt module missing");
    if (typeof passphrase !== "string" || passphrase.length < 8) throw new Error("vault: passphrase too short");
    const salt = RasanCrypto.unb64(saltB64);
    const raw = await RasanScrypt.kdf(new TextEncoder().encode(passphrase.normalize("NFKC")), salt, N, r, p, 32); // ggignore
    return RasanCrypto.aesFromBytes(RasanCrypto.b64(raw));
  }

  // النص → مظروف {kdf, N, r, p, salt, iv, ct} — يُستخدم للخزنة وللنسخة الاحتياطية.
  async function sealText(passphrase, text, params = {}) {
    const { N, r, p } = { ...DEFAULTS, ...params };
    const salt = randB64(SALT_LEN);
    const key = await scryptKey(passphrase, salt, { N, r, p });
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(text));
    return { kdf: "scrypt", N, r, p, salt, iv: RasanCrypto.b64(iv), ct: RasanCrypto.b64(ct), iterations: N };
  }

  async function openText(passphrase, env) {
    const e = env || {};
    if (e.kdf !== "scrypt") throw new Error("vault: unsupported kdf");
    const N = Number(e.N || e.iterations);
    const key = await scryptKey(passphrase, e.salt, { N, r: Number(e.r || DEFAULTS.r), p: Number(e.p || DEFAULTS.p) });
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: RasanCrypto.unb64(e.iv) }, key, RasanCrypto.unb64(e.ct || e.ciphertext),
    );
    return new TextDecoder().decode(pt);
  }

  // ===== ملف الخزنة =====
  async function create({ passphrase, data, label = "" }) {
    const body = { format: FORMAT, v: 1, label, createdAt: Date.now(), data };
    const env = await sealText(passphrase, JSON.stringify(body));
    return { format: FORMAT, v: 1, ...env, createdAt: body.createdAt, label };
  }

  async function open({ vault, passphrase }) {
    if (!vault || vault.format !== FORMAT) throw new Error("vault: not a rasan vault");
    const text = await openText(passphrase, { ...vault, ct: vault.ct });
    const body = JSON.parse(text);
    return { label: body.label || "", createdAt: body.createdAt, data: body.data };
  }

  function toFileText(vault) { return JSON.stringify(vault, null, 2); }
  function parse(text) {
    const v = typeof text === "string" ? JSON.parse(text) : text;
    if (v?.format !== FORMAT) throw new Error("vault: not a rasan vault");
    return v;
  }
  function download(vault, filename = "rasan.vault.json") {
    const blob = new Blob([toFileText(vault)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return { FORMAT, DEFAULTS, sealText, openText, create, open, toFileText, parse, download };
})();
