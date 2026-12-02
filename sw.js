// Service worker : permet d'ouvrir l'application sans réseau.
// Stratégie "réseau d'abord" : la version en ligne est toujours utilisée quand elle est disponible,
// le cache ne sert qu'en secours hors ligne. Les données (Firestore) ont leur propre cache.
const CACHE = 'durees-v1';
const CACHED_ORIGINS = [self.location.origin, 'https://www.gstatic.com', 'https://cdn.jsdelivr.net'];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!CACHED_ORIGINS.includes(url.origin)) return;
  e.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: url.origin === self.location.origin })),
  );
});
