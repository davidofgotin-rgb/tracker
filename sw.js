// Keeps the whole app on the phone so it opens without internet. The version changes with every build.
const V = 'lt-a0cfe8e93531', FILES = ['./', 'app.js', 'manifest.webmanifest', 'archivo-latin.woff2', 'archivo-ext.woff2', 'anton.woff2', 'vinyl-180.png', 'vinyl-192.png', 'vinyl-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(V).then(c => c.addAll(FILES.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('lt-') && k != V).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method != 'GET' || u.origin != location.origin) return;
  e.respondWith(caches.open(V).then(async c => await c.match(e.request.mode == 'navigate' ? './' : e.request, { ignoreSearch: true }) || fetch(e.request)));
});
