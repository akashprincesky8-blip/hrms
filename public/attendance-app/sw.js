// Shared attendance terminal service worker.
// Personal data is never cached: the roster, records and GPS stay network-only.
// Only the app shell fallback is provided, so a dead-zone terminal tells the
// worker plainly that no punch was recorded instead of pretending it worked.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  const url = new URL(event.request.url);
  if (url.origin !== location.origin || !url.pathname.startsWith('/attendance-app')) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><meta name="viewport" content="width=device-width"><title>Offline</title>' +
    '<body style="font-family:system-ui;padding:24px"><h2>Offline</h2>' +
    '<p>No punch was recorded. Reconnect and try again, then ask HR for a correction if the time was missed.</p>' +
    '<a href="/attendance-app">Retry</a></body>',
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )));
});
