// F6 — إشارات مكالمات مشفّرة طرفاً لطرف (WebRTC signaling sealing).
//
// الوسائط نفسها مشفّرة أصلاً بـDTLS-SRTP بين الطرفين، لكن الإشارات (SDP + مرشحات
// ICE) كانت تمرّ نصاً صريحاً عبر الخادم: يكشف عنوان IP لكل طرف عبر المرشحات،
// ويستطيع خادم خبيث حقن بصمة DTLS بديلة (MITM على المصافحة).
//
// الحل: مفتاح لكل مكالمة = HKDF-SHA256( ECDH(هويتي الخاصة, هوية الطرف العامة),
// salt عشوائي للمكالمة, info "rasan-call-v1|conv:<id>" ) ثم AES-GCM-256 يلفّ
// كامل الحمولة، مع AAD يربط: المحادثة + المرسل + المستقبل + نوع الإشارة.
// بصمة DTLS تسافر داخل المظروف المشفّر ⇒ لا يمكن للخادم استبدالها.
// على .onion: المكالمات ممنوعة كلياً (WebRTC يكشف IP حتى مع TURN) — سياسة RasanTor.
window.RasanCalls = (() => {
  const INFO = 'rasan-call-v1';
  const PREFIX = 'c1:';
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const ECDH = { name: 'ECDH', namedCurve: 'P-256' };

  const enc = (s) => new TextEncoder().encode(String(s));
  const dec = (b) => new TextDecoder().decode(b);

  function b64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function unb64(str) {
    const raw = atob(String(str));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  // deriveBits قد يعيد ArrayBuffer من realm مختلف (jsdom/Node) — فحص duck-typed
  // بدل instanceof كي لا تفشل الوحدة خارج المتصفح.
  function toBytes(v) {
    if (v instanceof Uint8Array) return v;
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    if (v && typeof v.byteLength === 'number') return new Uint8Array(v);
    throw new Error('call: bad bytes');
  }

  async function importPriv(pkcs8B64) {
    return crypto.subtle.importKey('pkcs8', unb64(pkcs8B64), ECDH, false, ['deriveBits']);
  }

  async function importPub(spkiB64) {
    return crypto.subtle.importKey('spki', unb64(spkiB64), ECDH, false, []);
  }

  // مفتاح AES-GCM للمكالمة — يُشتق مرتين (عند المرسل والمستقبل) بنفس المدخلات.
  async function callKey({ myIdentityPriv, peerIdentityPub, conversationId, salt }) {
    if (!myIdentityPriv || !peerIdentityPub) throw new Error('call: missing identity key');
    const convId = Number(conversationId);
    if (!Number.isInteger(convId) || convId <= 0) throw new Error('call: bad conversation');
    const saltBytes = unb64(salt);
    if (saltBytes.length !== SALT_BYTES) throw new Error('call: bad salt');
    const priv = await importPriv(myIdentityPriv);
    const pub = await importPub(peerIdentityPub);
    const ikm = toBytes(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
    const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: enc(`${INFO}|conv:${convId}`) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  function newSalt() {
    return b64(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));
  }

  function aad({ conversationId, from, to, kind }) {
    return enc(`${INFO}|conv:${Number(conversationId)}|from:${Number(from)}|to:${Number(to)}|kind:${String(kind)}`);
  }

  // يلفّ حمولة JSON (SDP أو مرشح ICE) في مظروف c1:<iv>.<ct>.
  async function sealSignal(key, meta, payload) {
    if (!key) throw new Error('call: no key');
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad(meta) },
      key,
      enc(JSON.stringify(payload))
    );
    return `${PREFIX}${b64(iv)}.${b64(ct)}`;
  }

  // يفكّ المظروف ويتحقق من AAD (المحادثة/الطرفان/النوع). أي عبث ⇒ استثناء.
  async function openSignal(key, meta, blob) {
    if (!key) throw new Error('call: no key');
    const raw = String(blob || '');
    if (!raw.startsWith(PREFIX)) throw new Error('call: bad envelope');
    const [ivB64, ctB64] = raw.slice(PREFIX.length).split('.');
    if (!ivB64 || !ctB64) throw new Error('call: bad envelope');
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(ivB64), additionalData: aad(meta) },
      key,
      unb64(ctB64)
    );
    return JSON.parse(dec(pt));
  }

  // بصمة DTLS من SDP.
  function dtlsFingerprint(sdp) {
    const m = /a=fingerprint:([A-Za-z0-9-]+)\s+([0-9A-Fa-f:]+)/.exec(String(sdp || ''));
    if (!m) return null;
    return `${m[1].toLowerCase()} ${m[2].toUpperCase()}`;
  }

  // F7: مطابقة البصمة المختومة داخل المظروف مع البصمة الفعلية للـSDP الذي
  // سيُطبَّق فعلاً. ليست مرساة ثقة مستقلة (المرساة هي المظروف نفسه) بل قفل
  // اتساق: يمنع تطبيق SDP لا يطابق ما خُتم، ويرفض مظروفاً بلا بصمة (تخفيض).
  function fingerprintMatches(sdp, fp) {
    const want = String(fp || '').trim().toLowerCase();
    if (!want) return false;
    const got = dtlsFingerprint(sdp);
    return !!got && got.toLowerCase() === want;
  }

  // هل المكالمات مسموحة على هذا الأصل؟ onion ⇒ لا (WebRTC يكشف IP).
  function callsAllowed(host) {
    try {
      if (globalThis.RasanTor) return globalThis.RasanTor.policy(host).webrtc === true;
      return !/\.onion$/i.test(String(host || ''));
    } catch {
      return false;
    }
  }

  return { callKey, newSalt, sealSignal, openSignal, dtlsFingerprint, fingerprintMatches, callsAllowed, PREFIX, SALT_BYTES };
})();

// Node/test export (no-op in browser)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = globalThis.RasanCalls;
}
