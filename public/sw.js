/* Nypun HRMS service worker — static assets only; authenticated HTML is never persisted. */
const STATIC_CACHE = "nypunhrms-static-v7";
const PRECACHE = ["/manifest.json", "/offline.html", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  // Cache each asset independently: cache.addAll rejects as a whole if one
  // URL 404s (e.g. icons not generated), which would abort SW installation.
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then((cache) => Promise.allSettled(PRECACHE.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith("nypunhrms-static-") && key !== STATIC_CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "PURGE_PRIVATE_DATA") {
    // Older versions cached authenticated navigations. Remove HRMS caches on logout,
    // then recreate only the public static precache on the next install/load.
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter(key => key.startsWith("nypunhrms-") && !key.startsWith("nypunhrms-attendance-")).map((key) => caches.delete(key)))));
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/api/")) {
    event.respondWith(fetch(request).catch(() => new Response(
      JSON.stringify({ error: "You are offline. Reconnect to sync." }),
      { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
    )));
    return;
  }

  // Never cache page navigations: they may contain salary or employee data.
  // Offline, serve the static precached fallback page instead of a raw error.
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(async () => {
      const cached = await caches.match("/offline.html");
      return cached || new Response(
        "You are offline. Reconnect to view Nypun HRMS securely.",
        { status: 503, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } },
      );
    }));
    return;
  }

  if (url.pathname.startsWith("/_next/") || url.pathname.startsWith("/icons/") || url.pathname === "/manifest.json") {
    event.respondWith(caches.match(request).then((hit) => hit || fetch(request).then((response) => {
      if (response.ok && !response.headers.get("Cache-Control")?.includes("no-store")) {
        caches.open(STATIC_CACHE).then((cache) => cache.put(request, response.clone()));
      }
      return response;
    })));
  }
});
