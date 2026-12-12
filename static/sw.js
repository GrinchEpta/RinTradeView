/* RinTradeView Service Worker — PWA Shell + Background Web Push Notifications */
const CACHE_NAME = "rintradeview-shell-v2";

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Always bypass cache for live API, WebSockets, and non-GET requests
  if (
    event.request.method !== "GET" ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/ws")
  ) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});

/* Native OS Push Notifications (works even when phone screen is off / app is closed!) */
self.addEventListener("push", (event) => {
  let data = {
    title: "🔔 RinTradeView",
    body: "Достигнута ценовая отметка!",
    tag: "rintradeview-alert",
    url: "/",
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        data = { ...data, ...parsed };
      }
    } catch (_) {
      const txt = event.data.text();
      if (txt) data.body = txt;
    }
  }

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/static/icon-192.png",
      badge: "/static/icon-192.png",
      vibrate: [200, 100, 200],
      tag: data.tag || "rintradeview-alert",
      renotify: true,
      data: { url: data.url || "/", alertId: data.alertId || "" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ("focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
