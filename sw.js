// Service worker: o "app shell" abre instantaneamente e funciona offline.
// Só arquivos do próprio app são cacheados; os jogos (outras origens) nunca passam por aqui.
const CACHE = 'bgs-shell-v0.8.0';
const SHELL = ['./', 'index.html', 'styles.css', 'app.mjs', 'model.mjs', 'frames.mjs', 'native-pool.mjs', 'manifest.webmanifest', 'icon.svg'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Stale-while-revalidate: responde do cache e atualiza em segundo plano.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    const hit = await cache.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(r => { if (r.ok) cache.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
