const CACHE_NAME = 'dva-web-v51';
const SHELL_ASSETS = ['./', './styles.css?v=51', './memory.css?v=51', './assets/app.js?v=51', './assets/memory.js?v=51', './assets/auth-card.js', './assets/qrcode.js', './assets/attachment-queue.js', './assets/task-progress.js', './assets/voice-client.js', './manifest.webmanifest', './favicon.png?v=black', './dva2.jpg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((asset) =>
            fetch(asset, { cache: 'no-store' }).then((res) => (res.ok ? cache.put(asset, res) : undefined)),
          ),
        ),
      ),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.pathname.includes('/api/') || url.pathname.includes('/ws/')) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request).then((r) => r || caches.match('./'))),
  );
});
