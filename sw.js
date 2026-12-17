const CACHE_NAME = "yusuf-takip-network-first-v129-2";

const APP_FILES = ["./index.html", "./yusuf-core.js?v=129.2", "./yusuf-auth.js?v=129.2", "./manifest.json"];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // Ilk acilistan sonra internet olmadan da acilabilsin
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_FILES)).catch(() => {}));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })
        .then((hit) => hit || (event.request.mode === "navigate" ? caches.match("./index.html") : Response.error())))
  );
});

self.addEventListener("message", e => { if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting(); });

// Sunucudan gelen bildirim (uygulama kapaliyken de calisir).
// iPhone, gosterilmeyen bildirimden sonra izni iptal eder; bu yuzden icerik okunamasa da bir bildirim gosterilir.
self.addEventListener("push", (event) => {
  let msg = {};
  try { msg = event.data.json(); } catch (_) {}
  event.waitUntil(self.registration.showNotification(msg.title || "Yusuf Takip", {
    body: msg.body || "Yeni bir hatırlatma var.",
    icon: "icon-192.png",
    tag: msg.tag || "yusuf"
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then((tabs) => tabs.length ? tabs[0].focus() : self.clients.openWindow("./index.html")));
});
