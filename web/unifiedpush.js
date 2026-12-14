// F5 — UnifiedPush: إشعارات بلا Google (بديل FCM).
//
// المبدأ: تطبيق موزّع (distributor مثل ntfy) يمنحك endpoint. المتصفح يشترك في
// PushManager ويحصل على زوج مفاتيح (p256dh/auth). نرسل الثلاثة للخادم، والخادم
// يشفّر كل حمولة aes128gcm (RFC 8291) *لهذا الجهاز* ثم يرسلها — بلا Google ولا
// Firebase. المفتاح الخاص لا يغادر الجهاز؛ الخادم لا يرى إلا نصاً مشفّراً.
window.RasanUnifiedPush = (() => {
  const ENDPOINT_RE = /^https?:\/\/[^\s]+$/;

  function available() {
    return typeof navigator !== "undefined"
      && "serviceWorker" in navigator && "PushManager" in window;
  }

  // PushSubscription → الحقول الثلاثة التي يخزّنها الخادم.
  function subscriptionToKeys(sub) {
    const json = typeof sub?.toJSON === "function" ? sub.toJSON() : sub;
    const keys = json?.keys || {};
    const out = { endpoint: json?.endpoint, p256dh: keys.p256dh, auth: keys.auth };
    if (!ENDPOINT_RE.test(String(out.endpoint || ""))) throw new Error("push: bad endpoint");
    if (!out.p256dh || !out.auth) throw new Error("push: missing keys");
    return out;
  }

  function validate({ endpoint, p256dh, auth }) {
    if (!ENDPOINT_RE.test(String(endpoint || ""))) throw new Error("push: bad endpoint");
    if (typeof p256dh !== "string" || typeof auth !== "string") throw new Error("push: bad keys");
    return { endpoint, p256dh, auth };
  }

  async function register({ endpoint, p256dh, auth, api }) {
    const body = validate({ endpoint, p256dh, auth });
    return api("/api/push/subscribe", { method: "POST", body: JSON.stringify(body) });
  }

  async function unregister({ endpoint, api }) {
    return api("/api/push/subscribe", { method: "DELETE", body: JSON.stringify({ endpoint }) });
  }

  async function sendTest({ api }) {
    return api("/api/push/test", { method: "POST", body: "{}" });
  }

  // الاشتراك المباشر حيث يدعم الموزّع ذلك (UnifiedPush عبر WebPush).
  // applicationServerKey يمرّره app.js من إعدادات الموزّع إن لزم (بعض الموزّعات
  // تقبله فارغاً — عندها VAPID غير مطلوب لأنه لا يوجد خادم Google وسيط).
  async function subscribeBrowser({ api, applicationServerKey = null }) {
    if (!available()) throw new Error("push: unsupported");
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription()
      || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    const keys = subscriptionToKeys(sub);
    await register({ ...keys, api });
    return { subscription: sub, ...keys };
  }

  async function unsubscribeBrowser({ api }) {
    if (!available()) return { ok: true, skipped: true };
    const reg = await navigator.serviceWorker.getRegistration("/") || await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return { ok: true, skipped: true };
    try { await unregister({ endpoint: sub.endpoint, api }); } catch { /* الخادم قد يكون محى */ }
    await sub.unsubscribe();
    return { ok: true };
  }

  return {
    available, validate, subscriptionToKeys,
    register, unregister, sendTest,
    subscribeBrowser, unsubscribeBrowser,
  };
})();
