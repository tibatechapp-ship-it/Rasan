// F5 — Tor / Onion: تشغيل نفس التطبيق عبر عنوان .onion بلا تسريبات.
//
// المبدأ: حين يُفتح التطبيق من عنوان onion، لا يجوز أن يلمس أي شيء خارج
// نفس الأصل (same-origin): لا CDN، لا WebPush لموزّع Clearnet (يكشف IP)،
// لا WebRTC (يكشف IP عبر ICE حتى مع TURN). الوحدة تحسم السياسة من الـ hostname
// وتحرس كل fetch خارجي — التطبيق نفسه لا يحتاج أي عنوان ثابت مكتوب يدوياً.
window.RasanTor = (() => {
  const ONION_RE = /^[a-z2-7]{16,56}\.onion$/;

  function isOnion(host) {
    return ONION_RE.test(String(host || '').toLowerCase());
  }

  // سياسة التشغيل حسب الأصل: onion → بلا دفعات خارجية، بلا وسائط خارجية، بلا WebRTC.
  function policy(host) {
    const onion = isOnion(host);
    return { onion, push: !onion, external: !onion, webrtc: !onion };
  }

  // عنوان API/WS من نفس الأصل — لا نكتب نطاقاً ثابتاً في أي مكان.
  function serviceLinks(location) {
    const proto = location?.protocol === 'https:' ? 'https:' : 'http:';
    const wsProto = proto === 'https:' ? 'wss:' : 'ws:';
    return { api: '/api', ws: `${wsProto}//${location.host}` };
  }

  // يحوّل رابطاً مطلقاً إلى مسار نفس-الأصل إن أمكن؛ وإلا يرفضه في وضع onion.
  function guardUrl(url, { host, allowExternal = false } = {}) {
    const raw = String(url || '');
    if (!/^https?:\/\//i.test(raw)) return raw; // مسار نسبي = نفس الأصل دائماً
    if (!isOnion(host)) return raw;
    if (allowExternal) throw new Error('tor: external blocked');
    let u;
    try { u = new URL(raw); } catch { throw new Error('tor: bad url'); }
    if (u.hostname.toLowerCase() !== String(host).toLowerCase()) throw new Error('tor: cross-origin blocked');
    return u.pathname + u.search + u.hash;
  }

  // غلاف fetch: في onion يمنع أي طلب خارج الأصل قبل خروجه من المتصفح.
  function guardFetch(fetchImpl, host) {
    return (input, init) => {
      const url = typeof input === 'string' ? input : input?.url;
      return fetchImpl(guardUrl(url, { host }), init);
    };
  }

  // شارة واجهة صغيرة: يقرأها app.js لإخفاء أزرار الدفع/المشاركة في وضع onion.
  function describe(host) {
    const p = policy(host);
    return p.onion
      ? { label: 'Tor', hint: 'وضع Tor: بلا إشعارات خارجية ولا WebRTC' }
      : { label: '', hint: '' };
  }

  return { isOnion, policy, serviceLinks, guardUrl, guardFetch, describe };
})();
