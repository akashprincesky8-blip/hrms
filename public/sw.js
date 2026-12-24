/* Nypun HRMS service worker.
 *
 * Caching: only public static assets (Next.js build chunks, icons, manifest,
 * offline page). Authenticated pages and API responses are never stored —
 * they can contain salary, bank and attendance data.
 *
 * Updates: a new worker installs in the background and waits. The page shows
 * "Update available"; the worker takes over only when the user presses
 * Update now (SKIP_WAITING), so a half-filled form is never reloaded away.
 */
const VERSION = "v9";
const STATIC_CACHE = `nypunhrms-static-${VERSION}`;
const PRECACHE = [
  "/manifest.json",
  "/offline.html",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/maskable-192.png",
  "/icons/apple-touch-icon.png",
  "/icons/favicon-32.png",
];

self.addEventListener("install", (event) => {
  // Cache each asset independently: one missing icon must not abort install.
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then((cache) => Promise.allSettled(PRECACHE.map((url) => cache.add(new Request(url, { cache: "reload" }))))),
  );
  // First install has nothing to replace: take control right away.
  if (!self.registration.active) self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith("nypunhrms-") && key !== STATIC_CACHE && !key.startsWith("nypunhrms-attendance-")).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  const type = event.data && event.data.type;
  if (type === "SKIP_WAITING") {
    self.skipWaiting();
  } else if (type === "PURGE_PRIVATE_DATA") {
    // Sign-out: drop every HRMS cache; the static precache is rebuilt on the next install.
    // (The page clears the app badge itself: clearAppBadge from a worker crashes some Chromium builds.)
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith("nypunhrms-") && !key.startsWith("nypunhrms-attendance-")).map((key) => caches.delete(key)))),
    );
  }
});

const OFFLINE_MESSAGE = "You are offline. Reconnect to load this.";
// A punch is never queued (the server stamps the time), so say plainly that
// nothing was recorded rather than a generic "offline".
const OFFLINE_PUNCH_MESSAGE = "You are offline: no punch was recorded. Reconnect and try again.";
const PUNCH_PATHS = ["/api/attendance/check-in", "/api/attendance/check-out", "/api/punch", "/api/punch/buddy"];
const isPunch = (request, url) => request.method === "POST" && PUNCH_PATHS.includes(url.pathname);

const offlineJson = (message = OFFLINE_MESSAGE) => new Response(
  JSON.stringify({ error: message }),
  { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Offline": "1" } },
);

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // The terminal and kiosk have their own scoped workers.
  if (url.pathname.startsWith("/attendance-app") || url.pathname.startsWith("/clock")) return;

  if (url.pathname.startsWith("/api/")) {
    // Never cached. Offline, answer with a JSON 503 the page can show.
    const message = isPunch(request, url) ? OFFLINE_PUNCH_MESSAGE : OFFLINE_MESSAGE;
    event.respondWith(fetch(request).catch(() => offlineJson(message)));
    return;
  }
  if (request.method !== "GET") return;

  // Never cache page navigations: they may contain salary or employee data.
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(async () => (await caches.match("/offline.html")) || new Response(
      "You are offline. Reconnect to view Nypun HRMS securely.",
      { status: 503, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } },
    )));
    return;
  }

  // Hashed build assets never change: cache first.
  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(caches.match(request).then((hit) => hit || fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(STATIC_CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    })));
    return;
  }

  // Icons and manifest: network first so a rebrand shows up, cache when offline.
  if (url.pathname.startsWith("/icons/") || url.pathname === "/manifest.json") {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(STATIC_CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    }).catch(() => caches.match(request).then((hit) => hit || Response.error())));
  }
});

// ---------- Web Push ----------
// Payloads are generic by design (no names, dates or amounts) and carry only an in-app link.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const link = typeof data.link === "string" && data.link.startsWith("/") && !data.link.startsWith("//") ? data.link : "/dashboard";
  // The app-icon badge is set by the page from the unread count (badge calls
  // from a worker crash some Chromium builds).
  event.waitUntil(self.registration.showNotification(data.title || "Nypun HRMS", {
    body: data.body || "You have a new notification",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-96.png",
    tag: "nypun-update",
    renotify: true,
    data: { link },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const link = (event.notification.data && event.notification.data.link) || "/dashboard";
  event.waitUntil((async () => {
    const target = new URL(link, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin && "focus" in client) {
        await client.focus();
        if ("navigate" in client) return client.navigate(target).catch(() => client.postMessage({ type: "NAVIGATE", link }));
        return client.postMessage({ type: "NAVIGATE", link });
      }
    }
    return self.clients.openWindow(target);
  })());
});

// The push service rotated or expired the subscription: re-subscribe and tell
// the server (the browser still holds the session cookie).
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    try {
      const keyRes = await fetch("/api/push", { credentials: "same-origin" });
      if (!keyRes.ok) return;
      const { publicKey } = await keyRes.json();
      if (!publicKey) return;
      const raw = atob(publicKey.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (publicKey.length % 4)) % 4));
      const key = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await fetch("/api/push", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub.toJSON()) });
    } catch {
      /* the page re-subscribes on its next visit */
    }
  })());
});

// ---------- Background sync ----------
// The offline queue lives in the page (IndexedDB + Idempotency-Key). When the
// connection returns, wake an open window to replay it.
self.addEventListener("sync", (event) => {
  if (event.tag !== "nypun-queue") return;
  event.waitUntil(self.clients.matchAll({ type: "window" }).then((windows) => windows.forEach((client) => client.postMessage({ type: "FLUSH_QUEUE" }))));
});
