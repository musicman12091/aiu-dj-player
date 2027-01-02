/* App shell for the host deck and guest page.
   Same-origin static files only, all paths relative to this file (./), so the
   app runs from any folder. Worker / API requests are network-only: they are
   never answered from or written to the cache. */
// Broadcast suite v6.1.3 (host-deck playlist hygiene: 1-Track Limit, tonight's duplicate check; network-first navigations) on Studio v5.0. This origin also hosts other apps.
// v19: SoundCloud on the deck, stage, guest page and Discord catcher intake.
const CACHE = 'aiu-deck-shell-v19';
// Worker routes, in case the Worker is ever served from this same origin.
const API_PATH = /\/(queue|playlist|submit|unsubmit|login|inbox|inbox\/ack|inbox\/ingest|account\/reset|reset|upload|uploads|audio|resolve|stream|health)\/?$/;

function networkOnly(url) {
  if (url.origin !== self.location.origin) return true; // aiu-dj-worker (*.workers.dev), Suno, YouTube…
  if (/\.workers\.dev$/i.test(url.hostname)) return true;
  return API_PATH.test(url.pathname);
}
const SHELL = [
  './index.html',
  './eclipse.css',
  './studio.js',
  './rehearsal.js',
  './viewer.css',
  './studio.css',
  './aiu.svg',
  './assets/eclipse.webp',
  './BarlowCondensed_700Bold_Italic.woff',
  './DMMono_400Regular.woff',
  './Inter_400Regular.woff',
  './Inter_700Bold.woff',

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
const PAGES = ['submit.html', 'stage.html', 'playlist.html'];

// Offline fallback for a navigation: one of the named pages, otherwise the deck.
function shellPageFor(url) {
  for (const page of PAGES) {
    if (url.pathname.endsWith('/' + page)) return './' + page;
  }
  return './index.html';
}

// Cache slot a fresh navigation response may refresh. Only the app's own pages have one, so a
// 200 for any other path under this folder can never overwrite the cached deck.
function shellSlotFor(url) {
  const root = new URL('./', self.location.href).pathname; // the folder this file is served from
  if (url.pathname === root || url.pathname === root + 'index.html') return './index.html';
  for (const page of PAGES) {
    if (url.pathname === root + page) return './' + page;
  }
  return null;
}

// A navigation request re-issued with cache: 'no-cache', so the browser revalidates with the server
// instead of trusting its HTTP cache. Falls back to the original request where that is not allowed.
function revalidated(request) {
  try {
    return new Request(request, { cache: 'no-cache' });
  } catch (err) {
    return request;
  }
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.addAll(SHELL);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

// Strict eviction: only this app's own older shells (aiu-deck-shell-*) are removed. Every other
// cache on this origin (other apps, audio data) is left alone.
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

  if (request.mode === 'navigate') {
    // Page loads are network-first and revalidated ('no-cache' skips the browser's HTTP cache
    // freshness window), so a reload always runs the deployed deck, never a stale cached build.
    // The cached shell is used only when the network is unreachable.
    const slot = shellSlotFor(url);
    event.respondWith(
      fetch(revalidated(request)).then(function (response) {
        if (slot && response && response.ok && response.type === 'basic' && !response.redirected) {
          const copy = response.clone();
          caches.open(CACHE).then(function (cache) {
            cache.put(slot, copy);
          });
        }
        return response;
      }).catch(function () {
        return caches.open(CACHE).then(async function (cache) {
          const hit = (await cache.match(request)) || (await cache.match(shellPageFor(url)));
          return hit || new Response('', { status: 504, statusText: 'Offline' });
        });
      })
    );
    return;
  }

  event.respondWith(
    fetch(request).then(function (response) {
      const shellFile = /\.(html|js|css|json|png|svg|webp|woff)$/.test(url.pathname) || url.pathname.indexOf('/icons/') !== -1;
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
        return new Response('', { status: 504, statusText: 'Offline' });
      });
    })
  );
});
