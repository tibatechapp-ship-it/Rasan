// Rasan service worker — network-first for app shell, never cache API/socket.
// (UX audit: cache-first for everything caused stale assets + unbounded cache growth)
// /vendor/qrcode.min.js is deliberately NOT precached: it is lazy-loaded on
// first use (perf pass) and the fetch handler caches it at runtime after the
// first fetch, so offline use still works without paying for it at install.
const CACHE = "rasan-v3";
const PRECACHE = [
  "/", "/index.html", "/style.css", "/app.js", "/i18n.js", "/crypto.js",
  "/identity.js", "/session.js", "/ui-identity.js", "/manifest.json",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// F5: UnifiedPush — الحمولة تصل مشفّرة aes128gcm (RFC 8291) ويفكّها المتصفح
// بمفتاح الاشتراك الخاص، فلا يراها أي خادم وسيط. الخادم يرسل {title, body, convId}.
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : "" }; }
  const title = d.title || "رسن";
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || "",
    icon: "/manifest.json",
    tag: d.convId ? `conv-${d.convId}` : "rasan",
    data: { convId: d.convId || null },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) return c.focus(); }
    return clients.openWindow("/");
  })());
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;                      // let cross-origin pass through
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/socket.io/")) return; // never cache dynamic data
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const clone = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, clone));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match("/index.html")))
  );
});
