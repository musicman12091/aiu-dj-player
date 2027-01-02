// THADEUS-009: visualizer removed, direct-stream warning stays off, PWA shell is wired.
// Run: node --test tools/deck-shell.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';

const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const submitHtml = await readFile(new URL('../submit.html', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
const sw = await readFile(new URL('../sw.js', import.meta.url), 'utf8');

function outsideCompiledCss(html) {
  return html.replace(/<style id="tailwind-compiled">[\s\S]*?<\/style>/, '');
}

test('host deck has no visualizer DOM, shaders, or audio-hook script', () => {
  const page = outsideCompiledCss(indexHtml);
  for (const gone of [
    'visualizerCanvas',
    'vizGL',
    'btnVizScene',
    'btnVizSync',
    'vizLabel',
    'modeBadge',
    'audio-reactivity.js',
    'getContext(\'webgl\'',
    'gl_FragColor',
    'Cyber Tunnel',
    'Sync to music',
    '<canvas'
  ]) {
    assert.equal(page.includes(gone), false, gone + ' still in the deck');
  }
  assert.match(page, /id="npTitle"/);
  assert.match(page, /id="npArtist"/);
  assert.match(page, /id="npExternalLink"/);
  assert.match(page, /id="sunoEmbedFrame"/);
  assert.match(page, /id="sunoPreCueFrame"/);
  assert.match(page, /id="preCueSlot"/);
  assert.match(page, /id="btnAdvanceNext"/);
  assert.match(page, /Play Next/);
  assert.match(page, /id="btnReloadCurrent"/);
  assert.match(page, /id="btnMarkFailed"/);
  assert.match(page, /id="btnAutoToggle"/);
  assert.match(page, /id="btnHold"/);
  assert.match(page, /id="btnPlus30"/);
  assert.match(page, /id="addLinkForm"/);
  assert.doesNotMatch(page, /data-tab="incoming"/);
  assert.match(page, /id="activePlaylistSection"/);
  assert.match(page, /id="historyDrawer"/);
  assert.match(page, /data-drawer="played"/);
  assert.match(page, /data-drawer="failed"/);
  assert.match(page, /function startEmbedFrameClock/);
  assert.match(page, /function maybeEmbedAdvance/);
});

test('direct stream stays off and the warning banner is not in the page', () => {
  assert.match(indexHtml, /const STREAM_ENABLED = false;/);
  assert.equal(indexHtml.includes('Direct stream unavailable'), false);
  assert.equal(indexHtml.includes('canPlayDirectAudio'), false);
  assert.match(indexHtml, /if \(!STREAM_ENABLED\)/);
});

test('the deck links the manifest; both pages keep the Apple web-app metas and the service worker', () => {
  assert.match(indexHtml, /<link rel="manifest" href="\.\/manifest\.json"\s*\/?>/);
  // v4.2: the guest page has no manifest link, so installing it can't open the deck.
  assert.doesNotMatch(submitHtml, /rel="manifest"/);
  for (const html of [indexHtml, submitHtml]) {
    assert.match(html, /<meta name="theme-color" content="#07050D"\s*\/?>/);
    assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes"\s*\/?>/);
    assert.match(html, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"\s*\/?>/);
    assert.match(html, /<meta name="apple-mobile-web-app-title" content="DJ Deck"\s*\/?>/);
    assert.match(html, /navigator\.serviceWorker\.register\('\.\/sw\.js'\)/);
  }
});

test('manifest is a standalone portrait app with installable PNG icons', () => {
  assert.equal(manifest.name, 'DJ Deck');
  assert.equal(manifest.short_name, 'DJ Deck');
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.orientation, 'portrait');
  assert.equal(manifest.background_color, '#07050D');
  assert.equal(manifest.theme_color, '#07050D');
  const anyIcons = manifest.icons.filter((icon) => icon.purpose === 'any');
  assert.deepEqual(anyIcons.map((icon) => icon.sizes).sort(), ['192x192', '512x512']);
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\.\/icons\/.+\.png$/);
    assert.equal(icon.type, 'image/png');
    const png = readFileSync(new URL('../' + icon.src.slice(2), import.meta.url));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.equal(String(width) + 'x' + String(height), icon.sizes);
  }
  assert.equal(manifest.shortcuts[0].short_name, 'Submit');
  assert.equal(manifest.shortcuts[0].url, './submit.html');
  const shortcut = manifest.shortcuts[0].icons[0];
  const shortcutPng = readFileSync(new URL('../' + shortcut.src.slice(2), import.meta.url));
  assert.equal(shortcutPng.readUInt32BE(16), 192);
});

test('service worker caches the app shell and leaves the Worker and Suno alone', () => {
  assert.match(sw, /if \(url\.origin !== self\.location\.origin\) return true;/);
  assert.match(sw, /if \(networkOnly\(url\)\) return;/);
  assert.match(sw, /\\\.workers\\\.dev\$\/i\.test\(url\.hostname\)/);
  assert.match(sw, /addEventListener\('fetch'/);
  assert.equal(sw.includes('aiu-dj-worker.musicman12091.workers.dev'), false);
  assert.equal(sw.includes('suno.com'), false);
  for (const file of ['index.html', 'submit.html', 'submit-uploader.js', 'theme.css', 'deck-slots.js', 'manifest.json', 'icon-192.png', 'icon-512.png']) {
    assert.match(sw, new RegExp(file.replace('.', '\\.')));
  }
});

test('v5.0: guest page stays locked down (no AIU/Underground); host deck carries AI: UNDERGROUND + AFTERPARTY HOST DECK + ON AIR', () => {
  const visibleBits = (html) => {
    const page = outsideCompiledCss(html).replace(/<script[\s\S]*?<\/script>/g, '');
    const text = page.replace(/<[^>]+>/g, ' ');
    const attrs = [...page.matchAll(/\s(?:content|title|aria-label|placeholder|alt|value)="([^"]*)"/g)].map((m) => m[1]);
    return text + ' ' + attrs.join(' ');
  };
  // Guest submit.html stays locked down with zero AIU/Underground branding
  assert.doesNotMatch(visibleBits(submitHtml), /aiu|aui|ai:\s*underground/i);
  assert.doesNotMatch(manifest.name + ' ' + manifest.short_name + ' ' + manifest.shortcuts.map((s) => s.name + ' ' + s.short_name).join(' '), /aiu|aui|underground/i);
  // Host deck v5.0 broadcast header + new features
  const deckPage = outsideCompiledCss(indexHtml);
  assert.match(deckPage, /AI: UNDERGROUND/);
  assert.match(deckPage, /BROADCAST CONTROL/);
  assert.match(deckPage, /id="onAirPill"/);
  assert.match(deckPage, /id="btnCopyList"/);
  assert.match(deckPage, /id="v6OpenStage"/);
  assert.match(deckPage, /id="v6Side"/);
  assert.doesNotMatch(deckPage, /btnStageOverlay|stageOverlayBar|setStageOverlay|stage-overlay/);
  assert.match(deckPage, /id="btnCopyChatLink"/);
  assert.match(deckPage, /id="btnExportSetlist"/);
  assert.match(deckPage, /id="btnSendSunoPlaylist"/);
  assert.match(deckPage, /url\("\.\/assets\/castle-ice\.webp"\)/);
  assert.doesNotMatch(deckPage, /["'(]\/assets\//);
  assert.doesNotMatch(sw, /["'(]\/assets\//);
  assert.doesNotMatch(deckPage, /backdrop-blur/);
  // Routing and storage identifiers are intentionally unchanged.
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.scope, './');
  assert.match(indexHtml, /const STORAGE_KEY = 'aiu_a57_dj_deck_v2';/);
});

test('v5.0: shared theme, reset modal, Auto-Next default OFF, sw cache v8 + castle backdrop', () => {
  for (const html of [indexHtml, submitHtml]) assert.match(html, /<link rel="stylesheet" href="\.\/theme\.css" \/>/);
  const theme = readFileSync(new URL('../theme.css', import.meta.url), 'utf8');
  for (const v of ['--surface-0: #07050D', '--surface-1: #0D0915', '--surface-2: #191129', '--text: #F8F6FA', '--text-muted: #D6CFE2', '--crimson: #9E142B', '--indigo-edge: #9984DC', '--indigo: #2B1E5C', '--accent: #C5AAFF', '--accent-strong: #A38ADA']) {
    assert.ok(theme.includes(v), v);
  }
  assert.match(indexHtml, /id="btnReset"/);
  assert.match(indexHtml, /id="resetModal"[^>]*class="hidden/);
  assert.match(indexHtml, /id="btnResetConfirm"/);
  assert.match(indexHtml, /let autoAdvance = false;/);
  assert.match(indexHtml, /autoAdvance = lsGet\(SETTINGS\.autoNext\) === 'on';/);
  assert.match(indexHtml, /a\.loop = false;/);
  assert.match(sw, /const CACHE = 'aiu-deck-shell-v20';/);
  assert.match(sw, /\.\/assets\/castle-ice\.webp/);
});

test('v4.2: guest page has no way back to the deck and no developer wording', () => {
  // No link, redirect or manifest that leads to index.html, ./ or /.
  assert.doesNotMatch(submitHtml, /index\.html/);
  assert.doesNotMatch(submitHtml, /href="(?:\.\/|\/|\.)"/);
  assert.doesNotMatch(submitHtml, /location\.(?:href|assign|replace)\s*[=(]/);
  assert.doesNotMatch(submitHtml, /linkBackToDeck/);
  assert.doesNotMatch(submitHtml + readFileSync(new URL('../submit-uploader.js', import.meta.url), 'utf8'), /SUBMISSION_ENDPOINT/);
  const visible = outsideCompiledCss(submitHtml).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  assert.doesNotMatch(visible, /json|payload|backend|endpoint/i);
  const uploader = readFileSync(new URL('../submit-uploader.js', import.meta.url), 'utf8');
  for (const quoted of uploader.match(/'[^'\n]*'/g)) assert.doesNotMatch(quoted, /json|payload|backend|endpoint/i, quoted);
  // Send to DJ posts the existing Worker route; the hostname is untouched.
  assert.match(submitHtml, /const DEFAULT_WORKER_URL = 'https:\/\/aiu-dj-worker\.musicman12091\.workers\.dev';/);
  assert.match(submitHtml, /post\('\/submit', \{ url: link, name: creds\.name, pin: creds\.pin, blurb: \$\('upNote'\)\.value \}\)/);
  assert.match(submitHtml, /'Sent! Your track is in the queue\.'/);
  assert.match(submitHtml, /id="upSend" type="submit" class="btn-send"/);
  assert.match(submitHtml, /id="upClear" type="button" class="btn-clear"/);
  assert.match(submitHtml, /\.btn-send \{[^}]*background: #9E142B; color: #FFFFFF; border: 2px solid #C5AAFF;/);
  assert.match(submitHtml, /\.btn-send:disabled \{[^}]*color: #D6CFE2;[^}]*opacity: 1;/);
  assert.match(submitHtml, /\.btn-clear \{[^}]*border: 1px solid #9984DC;/);
  assert.match(uploader, /var LIVE = \{ suno: true, youtube: false, soundcloud: true, file: false \};/);
  assert.match(uploader, /'SoundCloud track link ✓'/);
  assert.match(uploader, /'That\\'s a SoundCloud set\. Open one track and share that\.'/);
  assert.match(submitHtml, /Paste the link to one Suno song or one SoundCloud track\./);
  assert.match(uploader, /Audio file uploads coming soon — paste a Suno link for now\./);
  assert.match(uploader, /YouTube links coming soon — paste a Suno link for now\./);
  assert.match(uploader, /URL\.revokeObjectURL\(previewUrl\)/);
});

test('v4.2: no hard-coded /aiu-dj-player/ paths in the app files', () => {
  for (const [name, text] of [['index.html', indexHtml], ['submit.html', submitHtml], ['sw.js', sw], ['manifest.json', JSON.stringify(manifest)]]) {
    assert.doesNotMatch(text, /\/aiu-dj-player\//, name);
  }
});

test('v5.0: deck Reset is local-only (stops players, blanks Pre-cue, revokes ObjectURLs, clears RESET_KEYS, zero remote KV calls)', () => {
  assert.match(indexHtml, /function resetDeck\(\)/);
  assert.match(indexHtml, /stopAllPlayers\(\);/);
  assert.match(indexHtml, /blankPreCueEmbed\(\);/);
  assert.match(indexHtml, /revokeObjectUrls\(\);/);
  assert.match(indexHtml, /RESET_KEYS\.forEach/);
  assert.doesNotMatch(indexHtml, /\/reset/);
  assert.doesNotMatch(indexHtml, /resetRemote/);
});

test('v4.3: host audio file dropper + YouTube player inside Suno card, mutual exclusion, ObjectURL cleanup', () => {
  const page = outsideCompiledCss(indexHtml);
  assert.match(page, /id="hostDropZone"/);
  assert.match(page, /id="inputHostAudioFiles"[^>]*multiple/);
  assert.match(page, /id="btnChooseAudio"[^>]*>\s*Drop or Choose Audio \(\.wav, \.ogg, \.mp3\)\s*<\/button>/);
  assert.match(page, /placeholder="Paste Discord chat, Suno, YouTube or Title - @Artist"/);
  assert.doesNotMatch(page, /linkSubmitPage|standalone submit page/);
  assert.match(page, /id="youtubeWrap"/);
  assert.match(page, /id="youtubeEmbedFrame"/);
  assert.match(indexHtml, /enablejsapi=1/);
  assert.match(indexHtml, /loop=0/);
  assert.match(indexHtml, /function stopAllPlayers\(\)/);
  assert.match(indexHtml, /if \(ytState === 0\) onTrackEnded\('youtube-ended'\);/);
  assert.match(indexHtml, /window\.addEventListener\('pagehide', revokeObjectUrls\);/);
  assert.match(indexHtml, /window\.addEventListener\('beforeunload', revokeObjectUrls\);/);
  assert.match(indexHtml, /const DEFAULT_WORKER_URL = 'https:\/\/aiu-dj-worker\.musicman12091\.workers\.dev';/);
});

test('v5.0: local-only PC host deck — zero guest UI, zero Pending, zero KV sync, cover art & runtimes', () => {
  const page = outsideCompiledCss(indexHtml);
  assert.doesNotMatch(page, /Copy guest link/i);
  assert.doesNotMatch(page, /submit\.html/i);
  assert.doesNotMatch(page, /id="tabPending"/);
  assert.doesNotMatch(page, /id="btnCopyGuestLink"/);
  assert.doesNotMatch(page, /Read-only \(no host key\)/);
  assert.doesNotMatch(page, /async function pushQueue/);
  assert.doesNotMatch(page, /async function pullQueue/);
  assert.doesNotMatch(page, /async function pollInbox/);
  assert.doesNotMatch(page, /async function resetRemote/);
  assert.match(page, /id="npCoverWrap"/);
  assert.match(page, /id="preCueCoverWrap"/);
  assert.match(page, /id="npRuntime"/);
  assert.match(page, /id="preCueRuntime"/);
  assert.match(page, /id="playlistTotalRuntime"/);
  assert.match(page, /function probeLocalFileDuration/);
  assert.match(page, /function swapToUpNext/);
  assert.match(page, /data-action="swap-up-next"/);
  assert.match(page, /const LOOKUP_TIMEOUT_MS = 8000;/);
});

test('every installed shell path exists and activation only removes obsolete host shells', async () => {
  const { runInNewContext } = await import('node:vm');
  const handlers = {};
  const removed = [];
  let installed;
  const context = {
    self: {
      addEventListener: (name, fn) => { handlers[name] = fn; },
      skipWaiting() {},
      clients: { claim() {} }
    },
    caches: {
      open: async () => ({ addAll: paths => { installed = paths; } }),
      keys: async () => ['aiu-deck-shell-v7', 'aiu-deck-shell-v8', 'aiu-deck-shell-v9', 'aiu-deck-shell-v10', 'aiu-deck-shell-v11', 'aiu-deck-shell-v12', 'aiu-deck-shell-v13', 'aiu-deck-shell-v14', 'aiu-deck-shell-v15', 'aiu-deck-shell-v16', 'aiu-deck-shell-v17', 'aiu-deck-shell-v18', 'aiu-deck-shell-v19', 'aiu-deck-shell-v20', 'other', 'aiu-beta-deck-shell-v9', 'zur-shell', 'zur-shell-v21', 'AIU-DECK-SHELL-v3', 'xaiu-deck-shell-v1'],
      delete: key => removed.push(key)
    }
  };
  runInNewContext(sw, context);
  for (const name of ['install', 'activate']) {
    let work;
    handlers[name]({ waitUntil: task => { work = task; } });
    await work;
  }
  assert.ok(installed.includes('./assets/castle-ice.webp'));
  // fs.existsSync precache guard: one missing file would fail cache.addAll and the whole install.
  assert.ok(installed.length >= 17);
  for (const path of installed) {
    assert.match(path, /^\.\/[^?#]+$/, 'relative shell path: ' + path);
    assert.ok(existsSync(new URL('../' + path, import.meta.url)), path);
  }
  assert.equal(new Set(installed).size, installed.length, 'no duplicate shell paths');
  // Strict aiu-deck-shell-* eviction: every older deck shell goes (including v19), v20 and every other cache stay.
  assert.deepEqual(removed, ['aiu-deck-shell-v7', 'aiu-deck-shell-v8', 'aiu-deck-shell-v9', 'aiu-deck-shell-v10', 'aiu-deck-shell-v11', 'aiu-deck-shell-v12', 'aiu-deck-shell-v13', 'aiu-deck-shell-v14', 'aiu-deck-shell-v15', 'aiu-deck-shell-v16', 'aiu-deck-shell-v17', 'aiu-deck-shell-v18', 'aiu-deck-shell-v19']);
});

test('v6.1.2: sw v15 serves request.mode === "navigate" network-first (revalidated) with cache fallback', async () => {
  const { runInNewContext } = await import('node:vm');
  assert.match(sw, /if \(request\.mode === 'navigate'\) \{/);
  assert.match(sw, /cache: 'no-cache'/);

  const ROOT = 'https://example.test/aiu-dj-player/';
  function boot(fetchImpl) {
    const handlers = {};
    const store = new Map();
    const puts = [];
    const fetched = [];
    const cache = {
      addAll: async () => {},
      put: async (key, res) => { const k = typeof key === 'string' ? key : key.url; puts.push(k); store.set(k, res); },
      match: async (key) => store.get(typeof key === 'string' ? key : key.url)
    };
    class FakeRequest {
      constructor(input, init) {
        this.url = typeof input === 'string' ? input : input.url;
        this.method = (input && input.method) || 'GET';
        this.mode = init ? 'same-origin' : ((input && input.mode) || 'cors'); // a re-issued navigation becomes same-origin
        this.cache = (init && init.cache) || (input && input.cache) || 'default';
      }
    }
    const context = {
      self: {
        location: { href: ROOT + 'sw.js', origin: 'https://example.test' },
        addEventListener: (name, fn) => { handlers[name] = fn; },
        skipWaiting() {},
        clients: { claim() {} }
      },
      caches: { open: async () => cache, keys: async () => [], delete: async () => true },
      fetch: (req) => { fetched.push(req); return fetchImpl(req); },
      Request: FakeRequest,
      Response: class { constructor(body, init) { this.body = body; this.status = (init && init.status) || 200; this.ok = this.status < 400; } },
      URL
    };
    runInNewContext(sw, context);
    const visit = async (url, mode) => {
      let answer;
      handlers.fetch({ request: { url, method: 'GET', mode: mode || 'navigate', cache: 'default' }, respondWith: (p) => { answer = p; } });
      return { handled: answer !== undefined, response: await answer };
    };
    return { visit, store, puts, fetched };
  }
  const page = (tag) => ({ ok: true, status: 200, type: 'basic', redirected: false, tag, clone() { return { tag, cloned: true }; } });
  const tick = () => new Promise((r) => setTimeout(r, 5));

  // Online: the network answer wins even though an older copy is cached, and it refreshes the cached shell.
  const online = boot(async () => page('fresh'));
  online.store.set('./index.html', { tag: 'stale-v12' });
  const nav = await online.visit(ROOT);
  assert.equal(nav.handled, true);
  assert.equal(nav.response.tag, 'fresh', 'a reload runs the deployed deck, never the stale cached build');
  assert.equal(online.fetched[0].cache, 'no-cache', 'navigation is revalidated past the HTTP cache');
  await tick();
  assert.deepEqual(online.puts, ['./index.html']);
  assert.equal(online.store.get('./index.html').tag, 'fresh');

  await online.visit(ROOT + 'index.html?x=1');
  await online.visit(ROOT + 'stage.html');
  await online.visit(ROOT + 'playlist.html');
  await tick();
  assert.deepEqual(online.puts, ['./index.html', './index.html', './stage.html', './playlist.html']);

  // A 200 for any other path under the folder never overwrites the cached deck.
  const before = online.puts.length;
  await online.visit(ROOT + '__seed');
  await online.visit(ROOT + 'tools/suno-playlist-bridge/popup.html');
  await tick();
  assert.equal(online.puts.length, before);

  // Not a 200 / redirected: passed through, not cached.
  const redirect = boot(async () => ({ ok: false, status: 0, type: 'opaqueredirect', redirected: false, clone() { return {}; } }));
  assert.equal((await redirect.visit(ROOT)).response.type, 'opaqueredirect');
  await tick();
  assert.deepEqual(redirect.puts, []);

  // Offline: cache fallback, per page.
  const offline = boot(async () => { throw new TypeError('Failed to fetch'); });
  offline.store.set('./index.html', { tag: 'cached-deck' });
  offline.store.set('./stage.html', { tag: 'cached-stage' });
  assert.equal((await offline.visit(ROOT)).response.tag, 'cached-deck');
  assert.equal((await offline.visit(ROOT + 'stage.html')).response.tag, 'cached-stage');
  assert.equal((await offline.visit(ROOT + 'unknown/')).response.tag, 'cached-deck');
  const cold = boot(async () => { throw new TypeError('Failed to fetch'); });
  assert.equal((await cold.visit(ROOT)).response.status, 504);

  // Worker / cross-origin requests are still never handled by the shell.
  assert.equal((await online.visit('https://aiu-dj-worker.example.workers.dev/queue', 'cors')).handled, false);
  assert.equal((await online.visit(ROOT + 'queue', 'cors')).handled, false);
});

test('v6.1.2: Unpublished Vault Shield toggle (default ON), v15 tagging, send lock and synchronous copy clicks', () => {
  const page = outsideCompiledCss(indexHtml);
  assert.equal(indexHtml.split('id="btnPublicOnlySuno"').length, 2, 'unique id=btnPublicOnlySuno');
  assert.match(page, /id="btnPublicOnlySuno"[^>]*aria-pressed="true"[^>]*data-state="on"[^>]*>Vault Shield: ON<\/button>/);
  assert.match(indexHtml, /publicOnlySuno: 'aiu_suno_public_only_v1'/);
  assert.match(indexHtml, /let publicOnlySuno = true;/);
  assert.match(indexHtml, /publicOnlySuno = parseAutoPlaylistPlayedSetting\(lsGet\(SETTINGS\.publicOnlySuno\)\);/);
  assert.match(indexHtml, /publicOnly: publicOnlySuno,/);
  // v15 calls are tagged twice: schemaVersion 15 in the message and dataset.partyPlaylistVersion on <html>.
  assert.match(indexHtml, /const SUNO_BRIDGE_SCHEMA = 15;/);
  assert.match(indexHtml, /document\.documentElement\.dataset\.partyPlaylistVersion = 'v15';/);
  assert.match(indexHtml, /type: 'AIU_EXPORT_SUNO_PLAYLIST',\s*schemaVersion: SUNO_BRIDGE_SCHEMA,/);
  assert.match(indexHtml, /type: 'AIU_CLEAR_SUNO_PLAYLIST',\s*schemaVersion: SUNO_BRIDGE_SCHEMA,/);
  assert.match(indexHtml, /if \(d\.schemaVersion !== SUNO_BRIDGE_SCHEMA\) return;/);
  // #btnSendSunoPlaylist locks and reads 'Syncing X/Y...' while a sync is in flight.
  assert.match(indexHtml, /btn\.textContent = 'Syncing ' \+ done \+ '\/' \+ total \+ '\.\.\.';/);
  assert.match(indexHtml, /function setSunoSendLock\(done, total\) \{[\s\S]*?btn\.disabled = true;/);
  // Copy clicks write synchronously: no promise-based copy helper, no await before a clipboard write.
  assert.doesNotMatch(indexHtml, /function copyText\(|function fallbackCopy\(|await copyText|copyText\(/);
  assert.doesNotMatch(indexHtml, /await navigator\.clipboard/);
  assert.equal(indexHtml.match(/navigator\.clipboard\.writeText\(/g).length, 1, 'one clipboard write site: copyTextSyncBranch');
  for (const fn of ['copyPartySunoUrls', 'copyPartyFullSetlist', 'copySunoPlaylistLink', 'copyNowPlayingChatLink', 'exportPlayedSetlist']) {
    assert.match(indexHtml, new RegExp('function ' + fn + '\\(\\) \\{[\\s\\S]*?copyTextSyncBranch\\('), fn);
  }
  for (const id of ['v6CopyLink', 'v6CopyUrls', 'btnCopyList', 'btnCopyPlaybackStatus']) {
    const at = indexHtml.lastIndexOf("'" + id + "')");
    assert.ok(at > -1, id);
    assert.match(indexHtml.slice(at, at + 700), /copyTextSyncBranch\(/, id + ' copies synchronously in its click');
  }
  const playlistJs = readFileSync(new URL('../playlist.js', import.meta.url), 'utf8');
  assert.doesNotMatch(playlistJs, /await navigator\.clipboard/);
  assert.doesNotMatch(page, /backdrop-filter|-webkit-backdrop-filter|backdrop-blur/i);
});

test('Studio keeps exactly one of each persistent player and a multiline playlist input', () => {
  for (const id of ['sunoEmbedFrame', 'sunoPreCueFrame', 'youtubeEmbedFrame', 'nativeAudioPlayer', 'btnCopyList']) {
    assert.equal(indexHtml.split('id="' + id + '"').length, 2);
  }
  assert.match(indexHtml, /<textarea\s+id="inputSunoUrl"/);
  assert.match(indexHtml, /const DECK_VERSION = '6.0'/);
  const art = readFileSync(new URL('../assets/castle-ice.webp', import.meta.url));
  assert.equal(art.subarray(8, 12).toString(), 'WEBP');
  assert.ok(art.length <= 200000);
});

test('v6.0.1: 16:9 YouTube host layout, Stage Video toggle default ON, 500ms Worker ticker, Web Audio keep-alive, YT duration fallback', () => {
  const page = outsideCompiledCss(indexHtml);
  assert.match(page, /id="btnStageVideoToggle"[^>]*aria-pressed="true"[^>]*data-state="on"[^>]*>Stage Video: ON<\/button>/);
  assert.match(indexHtml, /function parseStageVideoSetting\(raw\)/);
  assert.match(indexHtml, /function syncStageVideoToggle\(\)/);
  assert.match(indexHtml, /\.theme-toggle\[aria-pressed="true"\]/);
  assert.match(indexHtml, /\.theme-toggle\[aria-pressed="false"\]/);
  assert.match(indexHtml, /#youtubeWrap\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9;[^}]*min-height:\s*158px;/);
  assert.match(indexHtml, /#youtubeEmbedFrame\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9;/);
  assert.doesNotMatch(page, /id="youtubeEmbedFrame"[\s\S]{0,160}h-\[152px\]/);
  assert.doesNotMatch(indexHtml, /document\.hidden/);
  assert.match(indexHtml, /B\.startTicker\([\s\S]*?,\s*500\)/);
  assert.match(indexHtml, /gain\.gain\.value = 0\.00001;/);
  assert.match(indexHtml, /function stopKeepAliveAudio\(\)/);
  assert.match(indexHtml, /msg\.info && validDuration\(msg\.info\.duration\)/);
  assert.match(indexHtml, /onTrackEnded\('youtube-wallclock'\)/);
});

test('v6.1.0: Live-DJ Party Playlist Maker in index.html, persistent aiu_party_playlist_v1, Auto-Add Played default ON, Capture Stable Queue, zero backdrop-filter', () => {
  const page = outsideCompiledCss(indexHtml);
  for (const id of [
    'partyPlaylistSection',
    'countPartyPlaylist',
    'btnAutoPlaylistPlayed',
    'btnCaptureStableQueue',
    'btnClearPartyPlaylist',
    'partyPlaylistContainer',
    'btnCopyPartySunoUrls',
    'btnCopyPartySetlist',
    'btnExportSetlist',
    'btnSendSunoPlaylist',
    'sunoBridgeBadge',
    'btnAutoSyncSuno',
    'inputTargetSunoPlaylist',
    'btnCopySunoPlaylistLink',
    'btnOpenSunoPlaylist',
    'sunoSyncStatus'
  ]) {
    assert.equal(indexHtml.split('id="' + id + '"').length, 2, 'unique id=' + id);
  }
  assert.match(page, /id="btnAutoPlaylistPlayed"[^>]*aria-pressed="true"[^>]*data-state="on"[^>]*>Auto-Add Played: ON<\/button>/);
  assert.match(page, /id="btnAutoSyncSuno"[^>]*aria-pressed="true"[^>]*data-state="on"[^>]*>Auto-Sync Suno: ON<\/button>/);
  assert.match(page, /id="btnCaptureStableQueue"[^>]*>Capture Stable Queue<\/button>/);
  assert.match(page, /id="btnClearPartyPlaylist"[^>]*>New \/ Clear Playlist<\/button>/);
  assert.match(page, /id="btnCopySunoPlaylistLink"[^>]*>Copy Suno Playlist Link<\/button>/);
  assert.match(page, /id="btnOpenSunoPlaylist"[^>]*>Open Suno Playlist ↗<\/button>/);
  assert.match(indexHtml, /const PARTY_PLAYLIST_KEY = 'aiu_party_playlist_v1';/);
  assert.match(indexHtml, /const SUNO_SYNC_KEY = 'aiu_suno_sync_v1';/);
  assert.match(indexHtml, /AIU_SUNO_PLAYLIST_RESULT/);
  assert.match(indexHtml, /data-action="add-party-playlist"/);
  assert.doesNotMatch(page, /backdrop-filter|-webkit-backdrop-filter|backdrop-blur/i);
});
