// Cross-origin isolation for static hosts (GitHub Pages etc.).
// WebAssembly threads need SharedArrayBuffer, which needs the COOP/COEP headers.
// If the server doesn't send them, this service worker adds them to every response.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  event.respondWith((async () => {
    const res = await fetch(req);
    if (res.status === 0) return res; // opaque responses can't be modified
    const headers = new Headers(res.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  })());
});
