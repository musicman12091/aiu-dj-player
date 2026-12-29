/* App shell for the host deck and guest page.
   Same-origin static files only, all paths relative to this file (./), so the
   app runs from any folder. Worker / API requests are network-only: they are
   never answered from or written to the cache. */
// Broadcast suite v6.0.2 (locked stage column tracks, zero-ghosting compositor isolation, Stage Video toggle default ON) on Studio v5.0. This origin also hosts other apps.
const CACHE = 'aiu-deck-shell-v12';
// Worker routes, in case the Worker is ever served from this same origin.
const API_PATH = /\/(queue|playlist|submit|unsubmit|login|inbox|inbox\/ack|inbox\/ingest|account\/reset|reset|upload|uploads|audio|resolve|stream|health)\/?$/;

function networkOnly(url) {
  if (url.origin !== self.location.origin) return true; // aiu-dj-worker (*.workers.dev), Suno, YouTube…
  if (/\.workers\.dev$/i.test(url.hostname)) return true;
  return API_PATH.test(url.pathname);
}
const SHELL = [
  './index.html',
  './stage.html',
  './playlist.html',
  './broadcast-v6.js',
  './broadcast.css',
  './stage.js',
  './playlist.js',
  './submit.html',
  './submit-uploader.js',
  './theme.css',
  './assets/castle-ice.webp',
  './deck-slots.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/shortcut-submit.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.addAll(SHELL);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (key) {
        return key.startsWith("aiu-deck-shell-") && key !== CACHE;
      }).map(function (key) {
        return caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }
  if (networkOnly(url)) return; // no respondWith: the browser goes straight to the network

  event.respondWith(
    fetch(request).then(function (response) {
      const shellFile = /\.(html|js|css|json|png|svg|webp)$/.test(url.pathname) || url.pathname.indexOf('/icons/') !== -1;
      if (response && response.ok && shellFile) {
        const copy = response.clone();
        caches.open(CACHE).then(function (cache) {
          cache.put(request, copy);
        });
      }
      return response;
    }).catch(function () {
      return caches.open(CACHE).then(async function (cache) {
        const hit = await cache.match(request);
        if (hit) return hit;
        if (request.mode === 'navigate') {
          for (const page of ['submit.html', 'stage.html', 'playlist.html']) {
            if (url.pathname.endsWith('/' + page)) return cache.match('./' + page);
          }
          return cache.match('./index.html');
        }
        return new Response('', { status: 504, statusText: 'Offline' });
      });
    })
  );
});
