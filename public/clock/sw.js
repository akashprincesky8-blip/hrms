// Never cache personal information, identity data, coordinates or authenticated pages.
// Immutable third-party assets (the face engine + model weights) *are* cached so
// the kiosk keeps working on a flaky office connection; they contain no user data.
const ASSETS = 'kiosk-assets-v1';
const PRECACHE = ['/vendor/face-api.esm.js', '/face-models/tiny_face_detector_model-weights_manifest.json'];
self.addEventListener('install', event => event.waitUntil(caches.open(ASSETS).then(cache => cache.addAll(PRECACHE)).catch(() => undefined).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const isAsset = url.origin === location.origin && (url.pathname.startsWith('/face-models/') || url.pathname === '/vendor/face-api.esm.js');
  if (event.request.method === 'GET' && isAsset) {
    event.respondWith(caches.match(event.request).then(hit => hit || fetch(event.request).then(res => {
      if (res.ok) caches.open(ASSETS).then(cache => cache.put(event.request, res.clone())).catch(() => undefined);
      return res;
    })));
    return;
  }
  if (event.request.mode === 'navigate') event.respondWith(fetch(event.request).catch(() => new Response('<meta name="viewport" content="width=device-width"><h2>Offline</h2><p>No punch recorded. Reconnect and retry or request a correction.</p><a href="/clock">Retry</a>', { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })));
});
