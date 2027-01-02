/* Real-Chromium end-to-end verification of tools/suno-playlist-bridge + index.html Live Suno Playlist Sync (v6.1.2, deck contract v15):
    0. Repo & Desktop parity guard: 0 diffs vs 5d6f65c in tools/discord-link-catcher/ and worker/; Desktop\AIU-Suno-Bridge SHA-256 parity (7 files).
    1. Pre-existing Host Deck tab auto-injection without tab reload (#btnSendSunoPlaylist enabled, Bridge: Suno Ready, v15 handshake).
    2. Mock logged-in suno.com tab (window.Clerk.session.getToken() + ajs_anonymous_id) + mock https://studio-api.prod.suno.com endpoints:
       verifies Authorization: Bearer, Browser-Token, Device-Id, and 0 stored tokens in chrome.storage or deck localStorage.
       Blank target: clip lookup first, then auto-create of the dated AIU playlist on the Played transition.
    3. Unpublished Vault Shield (default ON): owned unpublished WIP, guest unpublished (404) and trashed clips are blocked; a guest PUBLIC
       clip is allowed; order follows the input even when lookups finish out of order; Vault Shield OFF lets the owned WIP through.
    4. Pasted existing target: GET /api/playlist/<uuid>/?page=1..2 dedup + V1 POST /api/playlist/update_clips/ fallback.
    5. Pre-v15 handling after 86d04c1 (no deck tab is refused any more): an untagged ~200-row dump on a v15 deck is ignored; on a page
       without dataset.partyPlaylistVersion the live shim mounts, baselines the existing Played rows and sends only the live playlist
       (0 old Played clip ids reach Suno); an untagged sync sent straight to the background worker is still answered 'stale_deck'.
    6. Double-click: two simultaneous blank-target requests -> 1 playlist, N unique clips, batches of 30; a real dblclick on
       #btnSendSunoPlaylist -> 1 request, button locked with 'Syncing X/Y...'.
    7. 404 recovery: the auto-created playlist deleted on suno.com is cleared and recreated from the whole Party Playlist.
    8. MV3 sleep: the extension service worker is stopped; the restarted worker reuses the persisted playlist (0 new creates) and still
       answers a finished requestId from its nonce cache.
    9. Extension popup stats and the signed-out message. */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const REPO = join(__dirname, '..');
const EXT = join(REPO, 'tools/suno-playlist-bridge');
const DESKTOP_EXT = 'C:\\Users\\DerekSE\\Desktop\\AIU-Suno-Bridge';
const PORT = Number(process.env.PORT) || 8766;
const BASE = 'http://127.0.0.1:' + PORT + '/aiu-dj-player/';

const A = '11111111-1111-4111-8111-111111111111'; // owned, public
const B = '22222222-2222-4222-8222-222222222222'; // GUEST, public  -> allowed
const C = '33333333-3333-4333-8333-333333333333'; // owned, public
const W = '44444444-4444-4444-8444-444444444444'; // owned, UNPUBLISHED work in progress
const G = '55555555-5555-4555-8555-555555555555'; // guest, unpublished -> invisible (404)
const T = '66666666-6666-4666-8666-666666666666'; // owned, trashed
const X = '77777777-7777-4777-8777-777777777777'; // owned, public, added after the worker sleeps
const EXISTING_PL_V1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const playlistIdAt = (n) => 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(n).padStart(12, '0');
const fillerClip = (n) => 'f1111111-1111-4111-8111-' + String(n).padStart(12, '0');
const raceClip = (n) => 'e2222222-2222-4222-8222-' + String(n).padStart(12, '0');
const dumpClip = (n) => 'd3333333-3333-4333-8333-' + String(n).padStart(12, '0');
const YT = 'dQw4w9WgXcQ';
const CLERK_JWT = 'mock-clerk-bearer-jwt-v612';
const DEVICE_ID = 'dev-aiu-bridge-2026';
const PAGE_SIZE = 20;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { polling: 150, timeout: 15000 }).catch(async (e) => {
  const seen = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 500) : '?').catch(() => '?');
  throw new Error(e.message.split('\n')[0] + ' | waiting for: ' + String(fn).slice(0, 140) + ' | page: ' + seen);
});
const passed = [];
const ok = (name) => { passed.push(name); console.log('PASS ' + name); };
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

(async () => {
  // ---- Guard 0: 0 diffs in the two extensions under tools/ (worker/ is not frozen: Worker 3.7.0 adds the remote bus),
  //      plus Desktop\AIU-Suno-Bridge SHA-256 parity
  const FROZEN = ['tools/discord-link-catcher/', 'tools/suno-playlist-bridge/'];
  const diff = execFileSync('git', ['diff', '5d6f65c', '--'].concat(FROZEN), { cwd: REPO, encoding: 'utf8' });
  const status = execFileSync('git', ['status', '--porcelain', '--'].concat(FROZEN), { cwd: REPO, encoding: 'utf8' });
  assert.equal(diff, '', 'tools/discord-link-catcher/ and tools/suno-playlist-bridge/ must have 0 diffs vs 5d6f65c');
  assert.equal(status, '', 'tools/discord-link-catcher/ and tools/suno-playlist-bridge/ must have 0 dirty/untracked files');
  const extFiles = readdirSync(EXT).sort();
  assert.deepEqual(extFiles, ['README.md', 'background.js', 'content-deck.js', 'core.js', 'manifest.json', 'popup.html', 'popup.js'], 'the bridge is exactly 7 files');
  assert.equal(JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8')).version, '6.1.2');
  if (existsSync(DESKTOP_EXT)) {
    assert.deepEqual(readdirSync(DESKTOP_EXT).sort(), extFiles, 'Desktop\\AIU-Suno-Bridge file list matches tools/suno-playlist-bridge');
    for (const f of extFiles) {
      assert.equal(sha256(join(DESKTOP_EXT, f)), sha256(join(EXT, f)), 'SHA-256 match for ' + f);
    }
  }
  ok('0 diffs in tools/discord-link-catcher/ and tools/suno-playlist-bridge/ + Desktop\\AIU-Suno-Bridge SHA-256 parity (7 files)');

  // ---- Mock studio-api.prod.suno.com state
  const apiCalls = [];
  const clipsDb = new Map(); // id -> { is_public, is_trashed, owner }
  const clipDelay = new Map(); // id -> ms the lookup is held (to finish out of order)
  const setClip = (id, flags) => clipsDb.set(id, Object.assign({ is_public: true, is_trashed: false, owner: 'me' }, flags || {}));
  setClip(A);
  setClip(B, { owner: 'guest' });
  setClip(C);
  setClip(W, { is_public: false });
  setClip(G, { owner: 'guest', is_public: false });
  setClip(T, { is_trashed: true });
  setClip(X);
  const fillers = Array.from({ length: 24 }, (_, i) => fillerClip(i + 1));
  fillers.forEach((id) => setClip(id));
  const racers = Array.from({ length: 35 }, (_, i) => raceClip(i + 1));
  racers.forEach((id) => setClip(id));
  // The pasted playlist has 25 clips = 2 pages of 20; A sits on page 2, so dedup has to read past page 1.
  const playlists = new Map([
    [EXISTING_PL_V1, { id: EXISTING_PL_V1, name: 'Existing V1 Fallback Set', clips: fillers.concat([A]), forceV1: true, trashed: false }]
  ]);
  let createCount = 0;
  let createDelayMs = 0;
  let sunoSignedIn = true;
  const calls = (re, method) => apiCalls.filter((c) => re.test(c.path) && (!method || c.method === method));
  const addedTotal = () => calls(/tracks\/add$|update_clips\/$/, 'POST')
    .filter((c) => c.status === 200)
    .reduce((n, c) => n + ((c.body.clip_ids || (c.body.metadata && c.body.metadata.clip_ids) || []).length), 0);

  const sunoAppHtml = () => '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Suno Mock</title></head><body>' +
    '<p id="sunoUser">Mock Suno Tab</p><script>' +
    'try { localStorage.setItem("ajs_anonymous_id", JSON.stringify(' + JSON.stringify(DEVICE_ID) + ')); } catch (e) {}' +
    'window.__signedIn = ' + JSON.stringify(sunoSignedIn) + ';' +
    'window.Clerk = { session: { async getToken() { return window.__signedIn ? ' + JSON.stringify(CLERK_JWT) + ' : null; } } };' +
    '</script></body></html>';

  const chromeExec = process.env.CHROME && existsSync(process.env.CHROME) ? process.env.CHROME : undefined;
  const ctx = await chromium.launchPersistentContext('', Object.assign(
    chromeExec ? { executablePath: chromeExec } : { channel: 'chromium' },
    {
      headless: true,
      viewport: { width: 1360, height: 900 },
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-site-isolation-trials',
        '--disable-features=site-per-process,IsolateOrigins',
        '--disable-extensions-except=' + EXT,
        '--load-extension=' + EXT
      ]
    }
  ));

  try {
    const errors = [];
    const heldDeckRoutes = [];
    let holdDeckAsset = true;
    const releaseDeckRoutes = () => {
      holdDeckAsset = false;
      while (heldDeckRoutes.length) {
        const held = heldDeckRoutes.shift();
        held.fulfill(held.request().resourceType() === 'script' ? { status: 200, contentType: 'text/javascript', body: '' } : { status: 200, contentType: 'image/png', body: PNG }).catch(() => {});
      }
    };

    const corsHeaders = {
      'access-control-allow-origin': 'https://suno.com',
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'accept, authorization, content-type, browser-token, device-id'
    };

    await ctx.route('**/*', async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.pathname === '/__hold_idle__' || (holdDeckAsset && (u.pathname.endsWith('/eclipse.webp') || u.pathname.endsWith('/castle-ice.webp')))) {
        heldDeckRoutes.push(route);
        return;
      }
      // The pre-existing deck tab must stay uninjected until the held routes are released. Chromium runs
      // document_idle content scripts 200 ms after DOMContentLoaded whether or not images are still
      // loading (and since ECLIPSE the deck no longer fetches castle-ice.webp at all), so a held image
      // cannot do it. A held parser-blocking script at the end of <body> keeps DOMContentLoaded itself
      // from firing: every deck script has run, but the deck boots only on release.
      if (holdDeckAsset && u.hostname === '127.0.0.1' && u.searchParams.get('preexisting') === '1') {
        const res = await route.fetch();
        const html = (await res.text()).replace('</body>', '<script src="https://hold.invalid/__hold_idle__"></script></body>');
        return route.fulfill({ response: res, body: html });
      }
      if (u.protocol === 'chrome-extension:' || u.hostname === '127.0.0.1') return route.continue();

      if (u.hostname === 'studio-api.prod.suno.com') {
        if (req.method() === 'OPTIONS') {
          return route.fulfill({ status: 200, headers: corsHeaders, body: '' });
        }
        const hdrs = await req.allHeaders();
        let body = null;
        try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
        const call = {
          method: req.method(),
          path: u.pathname + u.search,
          auth: hdrs['authorization'] || '',
          browserToken: hdrs['browser-token'] || '',
          deviceId: hdrs['device-id'] || '',
          body,
          status: 0
        };
        apiCalls.push(call);
        const reply = (httpStatus, payload) => {
          call.status = httpStatus;
          return route.fulfill({ status: httpStatus, headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders), body: JSON.stringify(payload) });
        };

        if (hdrs['authorization'] !== 'Bearer ' + CLERK_JWT) return reply(401, { detail: 'Unauthorized.' });
        // The owner-only library listing must never be used: it cannot see guest clips.
        if (u.pathname.startsWith('/api/feed')) return reply(500, { detail: 'owner-only feed must not be called' });

        // GET /api/clip/<id>: works for owned and guest clips. Someone else's unpublished clip is a 404.
        const mClip = /^\/api\/clip\/([0-9a-f-]{36})$/i.exec(u.pathname);
        if (req.method() === 'GET' && mClip) {
          const id = mClip[1].toLowerCase();
          if (clipDelay.get(id)) await sleep(clipDelay.get(id));
          const c = clipsDb.get(id);
          if (!c || (c.owner !== 'me' && !c.is_public)) return reply(404, { detail: 'Not found.' });
          return reply(200, { id, title: 'Clip ' + id.slice(0, 4), is_public: c.is_public, is_trashed: c.is_trashed });
        }

        // POST /api/playlist/create/
        if (req.method() === 'POST' && u.pathname === '/api/playlist/create/') {
          if (createDelayMs) await sleep(createDelayMs);
          const name = (body && body.name) || 'Untitled';
          const id = playlistIdAt(++createCount);
          playlists.set(id, { id, name, clips: [], forceV1: false, trashed: false });
          return reply(200, { id, name, playlist_clips: [], num_total_results: 0 });
        }

        // GET /api/playlist/<id>/?page=<n>
        const mGet = /^\/api\/playlist\/([0-9a-f-]{36})\/?$/i.exec(u.pathname);
        if (req.method() === 'GET' && mGet) {
          const pl = playlists.get(mGet[1].toLowerCase());
          if (!pl) return reply(404, { detail: 'Playlist not found.' });
          const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
          const rows = pl.clips.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
          return reply(200, {
            id: pl.id,
            name: pl.name,
            is_trashed: pl.trashed,
            num_total_results: pl.clips.length,
            playlist_clips: rows.map((cid) => ({ clip: { id: cid } }))
          });
        }

        // POST /api/playlist/v2/<id>/tracks/add
        const mAddV2 = /^\/api\/playlist\/v2\/([0-9a-f-]{36})\/tracks\/add$/i.exec(u.pathname);
        if (req.method() === 'POST' && mAddV2) {
          const pl = playlists.get(mAddV2[1].toLowerCase());
          if (!pl) return reply(404, { detail: 'Not found' });
          if (pl.forceV1) return reply(404, { detail: 'V2 disabled for fixture' });
          const incoming = (body && Array.isArray(body.clip_ids)) ? body.clip_ids : [];
          pl.clips.push(...incoming);
          return reply(200, { successes: incoming, failures: [] });
        }

        // POST /api/playlist/update_clips/ (V1 fallback)
        if (req.method() === 'POST' && u.pathname === '/api/playlist/update_clips/') {
          const pid = body && typeof body.playlist_id === 'string' ? body.playlist_id.toLowerCase() : '';
          const pl = playlists.get(pid);
          if (!pl || body.update_type !== 'add') return reply(400, { detail: 'Bad update_clips' });
          const incoming = (body.metadata && Array.isArray(body.metadata.clip_ids)) ? body.metadata.clip_ids : [];
          pl.clips.push(...incoming);
          return reply(200, { ok: true });
        }

        return reply(404, { detail: 'Unhandled mock route' });
      }

      if (u.hostname === 'suno.com' || u.hostname.endsWith('.suno.com')) {
        if (u.pathname.startsWith('/embed/')) {
          return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>Suno embed stub</p>' });
        }
        return route.fulfill({ status: 200, contentType: 'text/html', body: sunoAppHtml() });
      }

      if (u.hostname.endsWith('workers.dev')) {
        const target = u.searchParams.get('url') || '';
        const um = target.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        if (u.pathname === '/resolve' && um) {
          const id = um[0].toLowerCase();
          return route.fulfill({
            status: 200,
            json: { ok: true, songUuid: id, title: 'Suno ' + id.slice(0, 4), artist: '@DJ', durationSeconds: 120 },
            headers: { 'access-control-allow-origin': '*' }
          });
        }
        return route.fulfill({ status: 200, json: { ok: true, data: null }, headers: { 'access-control-allow-origin': '*' } });
      }

      if (u.hostname.includes('youtube.com') && u.pathname.startsWith('/oembed')) {
        return route.fulfill({ status: 200, json: { title: 'YT Video' }, headers: { 'access-control-allow-origin': '*' } });
      }
      if (u.hostname.includes('youtube.com')) {
        return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>YT embed stub</p>' });
      }
      if (/\.(jpe?g|png|webp)$/i.test(u.pathname)) {
        return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
      }
      if (req.resourceType() === 'script') {
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent('serviceworker');
    const extId = sw.url().split('/')[2];
    const bridgeStorage = (worker) => worker.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      session: await chrome.storage.session.get(null)
    }));

    // ---- 1. Open mock logged-in suno.com tab + uninjected Host Deck tab (holdDeckAsset delays document_idle)
    const sunoTab = await ctx.newPage();
    sunoTab.on('pageerror', (e) => errors.push('suno: ' + e.message));
    await sunoTab.goto('https://suno.com/create');

    const deck = await ctx.newPage();
    deck.on('pageerror', (e) => errors.push('deck: ' + e.message));
    // 'commit': DOMContentLoaded is held back (see ctx.route), so the deck's scripts have run but it has not booted.
    await deck.goto(BASE + '?preexisting=1', { waitUntil: 'commit' });
    await until(deck, () => !!window.__aiuDeck);
    // Everything the deck sends to and hears from the bridge, for the checks below.
    await deck.evaluate(() => {
      window.__bridgeResults = [];
      window.__bridgeExports = [];
      window.__bridgeCleared = [];
      window.addEventListener('message', (e) => {
        const d = e.data;
        if (e.source !== window || !d || typeof d !== 'object') return;
        if (d.type === 'AIU_SUNO_PLAYLIST_RESULT') window.__bridgeResults.push(d);
        if (d.type === 'AIU_EXPORT_SUNO_PLAYLIST') window.__bridgeExports.push(d);
        if (d.type === 'AIU_SUNO_PLAYLIST_CLEARED') window.__bridgeCleared.push(d);
      });
    });
    // Clicks New / Clear Playlist and waits until the bridge has confirmed that it forgot its playlist.
    const clearAndWait = async () => {
      const seen = await deck.evaluate(() => window.__bridgeCleared.length);
      await deck.locator('#btnClearPartyPlaylist').click();
      await until(deck, (n) => window.__bridgeCleared.length > n, seen);
      const answer = await deck.evaluate(() => window.__bridgeCleared[window.__bridgeCleared.length - 1]);
      assert.equal(answer.ok, true, 'bridge confirmed the clear');
      return answer;
    };
    const resultCount = () => deck.evaluate(() => window.__bridgeResults.length);
    const exportCount = () => deck.evaluate(() => window.__bridgeExports.length);
    const resultAt = (i) => deck.evaluate((n) => window.__bridgeResults[n], i);
    const waitResults = async (n) => { await until(deck, (want) => window.__bridgeResults.length >= want, n); };
    const resultFor = async (requestId) => {
      await until(deck, (id) => window.__bridgeResults.some((r) => r.requestId === id), requestId);
      return deck.evaluate((id) => window.__bridgeResults.find((r) => r.requestId === id), requestId);
    };
    const post = (msg) => deck.evaluate((m) => { window.postMessage(m, location.origin); }, msg);
    const toast = () => deck.locator('#deckToast').textContent();
    const sendLabel = async () => (await deck.locator('#btnSendSunoPlaylist').textContent()).trim();
    const ledger = (pl) => deck.evaluate((id) => (window.__aiuDeck.sunoSyncState().syncedByPlaylist || {})[id] || null, pl);
    const targetValue = () => deck.locator('#inputTargetSunoPlaylist').inputValue();

    // Verify deck tab initially hasn't fired document_idle content script yet
    const preInjected = await deck.evaluate(() => document.documentElement.dataset.aiuSunoBridge || '');
    assert.equal(preInjected, '', 'deck starts uninjected before document_idle while asset is held (readyState ' + await deck.evaluate(() => document.readyState) + ', held routes ' + heldDeckRoutes.length + ')');
    assert.equal(await deck.evaluate(() => document.readyState), 'loading', 'the deck tab is still before DOMContentLoaded');

    // Opening popup (or service worker ensureDeckTabs) auto-injects content-deck.js WITHOUT reloading deck!
    const popup = await ctx.newPage();
    popup.on('pageerror', (e) => errors.push('popup: ' + e.message));
    await popup.goto('chrome-extension://' + extId + '/popup.html');
    await until(popup, () => /Ready · Live Suno Playlist Sync active/.test(document.querySelector('#state').textContent));
    // The bridge has asked for content-deck.js in the deck tab (chrome.scripting.executeScript also waits
    // for document idle, so it lands once the tab is released). Let the deck boot, with no reload.
    releaseDeckRoutes();
    await deck.locator('[data-view=party]').waitFor({ state: 'visible', timeout: 15000 });
    await deck.locator('[data-view=party]').click();
    await until(deck, () => document.documentElement.dataset.aiuSunoBridge === 'ready');
    await until(deck, () => /Bridge: Suno Ready|Bridge: Connected/.test(document.querySelector('#sunoBridgeBadge').textContent));
    assert.equal(await deck.locator('#btnSendSunoPlaylist').isDisabled(), false);
    assert.deepEqual(await deck.evaluate(() => ({
      bridge: document.documentElement.dataset.aiuSunoBridgeVersion,
      schema: document.documentElement.dataset.aiuSunoBridgeSchema,
      deck: document.documentElement.dataset.partyPlaylistVersion
    })), { bridge: '6.1.2', schema: '15', deck: 'v15' }, 'bridge 6.1.2 and deck v15 shake hands on contract 15');
    releaseDeckRoutes();
    await sleep(250);
    ok('auto-injects into pre-existing open Host Deck tab without reload, detects signed-in suno.com tab, v15 handshake');

    // ---- 2. Blank target: clip lookup, then auto-create of the dated AIU playlist on Played + verified headers + 0 stored tokens
    await deck.bringToFront();
    assert.equal(await targetValue(), '');
    assert.equal(await deck.locator('#btnAutoSyncSuno').getAttribute('aria-pressed'), 'true');
    assert.equal(await deck.locator('#btnPublicOnlySuno').getAttribute('aria-pressed'), 'true', 'Unpublished Vault Shield defaults ON');
    assert.equal((await deck.locator('#btnPublicOnlySuno').textContent()).trim(), 'Vault Shield: ON');
    assert.equal(await deck.evaluate(() => localStorage.getItem('aiu_suno_public_only_v1')), null, 'default needs no stored value');
    assert.equal(await deck.locator('#btnCopySunoPlaylistLink').isDisabled(), true);
    assert.equal(await deck.locator('#btnOpenSunoPlaylist').isDisabled(), true);

    await deck.locator('#inputSunoUrl').fill([
      'https://suno.com/song/' + A,
      'https://www.youtube.com/watch?v=' + YT,
      'https://suno.com/song/' + B,
      'Title Card - @Host',
      'https://suno.com/song/' + W,
      'https://suno.com/song/' + C,
      'https://suno.com/song/' + G,
      'https://suno.com/song/' + T
    ].join('\n'));
    await deck.locator('#btnFetchAndSubmit').click();
    await until(deck, () => window.__aiuDeck.getState().tracks.length === 8 && !document.querySelector('#btnFetchAndSubmit').disabled);

    // Play A -> advance to YT so A transitions into Played -> Auto-Add + Auto-Sync creates playlist & adds [A]
    await deck.locator('#btnAdvanceNext').click();
    await until(deck, (a) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === a, A);
    await deck.locator('#btnAdvanceNext').click();
    await until(deck, (yt) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === 'yt-' + yt, YT);

    // Wait for Auto-Sync to create the first playlist and populate #inputTargetSunoPlaylist
    const P1 = playlistIdAt(1);
    await until(deck, (pl) => document.querySelector('#inputTargetSunoPlaylist').value === 'https://suno.com/playlist/' + pl, P1);
    assert.deepEqual(playlists.get(P1).clips, [A]);
    assert.match(playlists.get(P1).name, /^AI: UNDERGROUND — Live Set \(\d{4}-\d{2}-\d{2}\)$/);
    const datedTitle = playlists.get(P1).name;
    assert.deepEqual(apiCalls.map((c) => c.method + ' ' + c.path), [
      'GET /api/clip/' + A,
      'POST /api/playlist/create/',
      'POST /api/playlist/v2/' + P1 + '/tracks/add'
    ], 'the clip is verified before a playlist is created, then 1 create + 1 add');
    for (const call of apiCalls) {
      assert.equal(call.auth, 'Bearer ' + CLERK_JWT);
      assert.equal(call.deviceId, DEVICE_ID);
      const bt = JSON.parse(call.browserToken);
      assert.ok(JSON.parse(Buffer.from(bt.token, 'base64').toString('utf8')).timestamp > 0);
    }
    const firstExport = await deck.evaluate(() => window.__bridgeExports[0]);
    assert.equal(firstExport.schemaVersion, 15);
    assert.equal(firstExport.publicOnly, true);
    assert.equal(firstExport.playlistId, null);

    // Verify ZERO tokens stored in extension storage or deck storage; the persisted bridge state is ids and names only.
    const storedExt = await bridgeStorage(sw);
    const storedDeck = await deck.evaluate(() => JSON.stringify(localStorage));
    assert.ok(!JSON.stringify(storedExt).includes(CLERK_JWT) && !storedDeck.includes(CLERK_JWT), '0 stored tokens anywhere');
    for (const area of ['local', 'session']) {
      const st = storedExt[area].aiuSunoBridgeState;
      assert.equal(st.playlistId, P1, area + ': playlistId persisted');
      assert.equal(st.autoCreated, true, area + ': autoCreated persisted');
      assert.deepEqual(st.syncedByPlaylist[P1], [A], area + ': syncedByPlaylist persisted');
      assert.equal(Object.values(st.nonces).filter((n) => n.state === 'done').length, 1, area + ': requestId nonce persisted');
      assert.deepEqual(Object.keys(st).sort(), ['autoCreated', 'autoTitle', 'nonces', 'playlistId', 'playlistName', 'syncedByPlaylist', 'updatedAt', 'v']);
    }

    // Copy Suno Playlist Link is now enabled and copies exact URL
    assert.equal(await deck.locator('#btnCopySunoPlaylistLink').isDisabled(), false);
    assert.equal(await deck.locator('#btnOpenSunoPlaylist').isDisabled(), false);
    await deck.locator('#btnCopySunoPlaylistLink').click();
    assert.equal(await deck.locator('#btnCopySunoPlaylistLink').getAttribute('data-last-copied'), 'https://suno.com/playlist/' + P1);
    ok('clip lookup then auto-create of the dated Suno playlist on Played; verified Clerk Bearer/Browser-Token/Device-Id headers; 0 stored tokens');

    // ---- 3. Unpublished Vault Shield: Capture Stable Queue sends [B, W, C, G, T]; only guest-public B and owned-public C are added, in order
    const callsBeforeYt = apiCalls.length;
    await deck.locator('#btnAdvanceNext').click(); // YT -> Played, Now Playing = B
    await until(deck, (b) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === b, B);
    await sleep(350);
    assert.equal(apiCalls.length, callsBeforeYt, 'non-Suno yt-* track skipped cleanly with 0 Suno API calls');

    // B's lookup is held so C, W, G and T answer first: the add order must still be the input order.
    clipDelay.set(B, 400);
    let seenResults = await resultCount();
    await deck.locator('#btnCaptureStableQueue').click();
    await until(deck, (pl) => {
      const st = window.__aiuDeck.sunoSyncState();
      return st.syncedByPlaylist && st.syncedByPlaylist[pl] && st.syncedByPlaylist[pl].length === 3;
    }, P1);
    clipDelay.clear();
    assert.deepEqual(await deck.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A, 'yt-' + YT, B, W, C, G, T]);
    assert.deepEqual(playlists.get(P1).clips, [A, B, C], 'A not double-added; guest-public B and owned C appended in exact order; W, G, T kept out');
    const captureCalls = apiCalls.slice(callsBeforeYt);
    const captureAddCalls = captureCalls.filter((c) => c.method === 'POST' && c.path.includes('/tracks/add'));
    assert.equal(captureAddCalls.length, 1);
    assert.deepEqual(captureAddCalls[0].body, { clip_ids: [B, C] });
    assert.deepEqual(captureCalls.filter((c) => c.path.startsWith('/api/clip/')).map((c) => c.path.slice(10)).sort(), [B, W, C, G, T].sort(),
      'every candidate, owned or guest, was looked up through /api/clip/<uuid>');
    assert.equal(calls(/\/api\/feed/).length, 0, 'owner-only /api/feed/ never called');
    await waitResults(seenResults + 1);
    const shieldResult = await resultAt(seenResults);
    assert.equal(shieldResult.ok, true);
    assert.equal(shieldResult.publicOnly, true);
    assert.deepEqual(shieldResult.addedClipIds, [B, C]);
    assert.deepEqual(shieldResult.skippedUnpublished, [W, G], 'owned WIP and guest-unpublished reported as skippedUnpublished, in order');
    assert.deepEqual(shieldResult.skippedTrashed, [T]);
    assert.match(await toast(), /2 unpublished blocked by Vault Shield/);
    assert.equal(await deck.locator('#partyPlaylistContainer .party-blocked-tag').count(), 3, 'W, G and T rows are tagged BLOCKED');
    assert.match(await deck.locator('#sunoSyncStatus').textContent(), /3\/6 Suno track\(s\) synced · 3 blocked/);

    // A manual Send re-checks the blocked clips (lookups only) and adds nothing.
    let before = apiCalls.length;
    seenResults = await resultCount();
    await deck.locator('#btnSendSunoPlaylist').click();
    await waitResults(seenResults + 1);
    assert.equal(apiCalls.slice(before).filter((c) => c.method === 'POST').length, 0, '0 adds / creates for blocked clips');
    assert.deepEqual(playlists.get(P1).clips, [A, B, C]);
    assert.match(await toast(), /No Suno tracks were added · 2 unpublished blocked by Vault Shield · 1 trashed skipped/);
    // Auto-sync does not keep retrying clips the shield already refused.
    before = apiCalls.length;
    await deck.locator('#btnCaptureStableQueue').click();
    await sleep(400);
    assert.equal(apiCalls.length, before, '0 API calls: blocked clips are not auto-retried');

    // Vault Shield OFF (publicOnly:false): the owned unpublished WIP goes in; the trashed and the invisible guest clip still do not.
    await deck.locator('#btnPublicOnlySuno').click();
    assert.equal(await deck.locator('#btnPublicOnlySuno').getAttribute('aria-pressed'), 'false');
    assert.equal((await deck.locator('#btnPublicOnlySuno').textContent()).trim(), 'Vault Shield: OFF');
    assert.equal(await deck.evaluate(() => localStorage.getItem('aiu_suno_public_only_v1')), 'off');
    seenResults = await resultCount();
    await deck.locator('#btnSendSunoPlaylist').click();
    await waitResults(seenResults + 1);
    const offResult = await resultAt(seenResults);
    assert.equal(offResult.publicOnly, false);
    assert.deepEqual(offResult.addedClipIds, [W]);
    assert.deepEqual(offResult.skippedTrashed, [T], 'trashed is dropped even with the shield off');
    assert.deepEqual(offResult.skippedUnavailable, [G]);
    assert.deepEqual(playlists.get(P1).clips, [A, B, C, W]);
    await deck.locator('#btnPublicOnlySuno').click();
    assert.equal(await deck.locator('#btnPublicOnlySuno').getAttribute('aria-pressed'), 'true');
    assert.equal(await deck.evaluate(() => localStorage.getItem('aiu_suno_public_only_v1')), 'on');
    ok('Unpublished Vault Shield: owned WIP / guest-unpublished / trashed blocked, guest-public allowed, exact order, shield OFF lets the WIP in');

    // ---- 4. Switch target to existing suno.com/playlist/<EXISTING_PL_V1> (25 clips on 2 pages, A on page 2, V1 fallback)
    await deck.locator('#inputTargetSunoPlaylist').fill('https://suno.com/playlist/' + EXISTING_PL_V1);
    await deck.locator('#inputTargetSunoPlaylist').dispatchEvent('change');
    assert.equal(await deck.evaluate(() => window.__aiuDeck.sunoSyncState().playlistId), EXISTING_PL_V1);
    assert.equal(await deck.evaluate(() => window.__aiuDeck.sunoSyncState().autoCreated), false, 'a pasted playlist is not marked auto-created');

    before = apiCalls.length;
    await deck.locator('#btnSendSunoPlaylist').click();
    await until(deck, (pl) => {
      const st = window.__aiuDeck.sunoSyncState();
      return st.syncedByPlaylist && st.syncedByPlaylist[pl] && st.syncedByPlaylist[pl].length === 3;
    }, EXISTING_PL_V1);
    assert.deepEqual(apiCalls.slice(before).filter((c) => c.method === 'GET' && c.path.startsWith('/api/playlist/')).map((c) => c.path), [
      '/api/playlist/' + EXISTING_PL_V1 + '/?page=1',
      '/api/playlist/' + EXISTING_PL_V1 + '/?page=2'
    ], 'paginated read: page 1 then page 2');
    assert.deepEqual(playlists.get(EXISTING_PL_V1).clips, fillers.concat([A, B, C]), 'server-side dedup found A on page 2 and added [B, C] via V1 update_clips fallback');
    const v1Call = apiCalls.find((c) => c.path === '/api/playlist/update_clips/');
    assert.ok(v1Call, 'exercised V1 /api/playlist/update_clips/ fallback');
    assert.deepEqual(v1Call.body, {
      playlist_id: EXISTING_PL_V1,
      update_type: 'add',
      metadata: { clip_ids: [B, C] }
    });
    ok('existing target playlist URL: paginated GET dedup (?page=1..2) + V1 /api/playlist/update_clips/ fallback');

    // ---- 5. Pre-v15 handling after 86d04c1. content-deck.js no longer refuses any deck tab:
    //         a. an untagged call on a v15 deck is ignored (nothing forwarded, no shim);
    //         b. a page WITHOUT dataset.partyPlaylistVersion (the v12 build GitHub Pages still serves) gets the live shim, which drops
    //            the old deck's Played-history clip list and sends only the live playlist;
    //         c. an untagged payload sent straight to the background worker is still refused with 'stale_deck'.
    before = apiCalls.length;
    const dump = Array.from({ length: 200 }, (_, i) => dumpClip(i + 1));
    const dumpSent = (list) => list.filter((c) => dump.some((id) => c.path.includes(id) || JSON.stringify(c.body || '').includes(id))).length;
    const sendIdle = () => until(deck, () => {
      const b = document.querySelector('#btnSendSunoPlaylist');
      return !b.disabled && b.textContent.trim() === 'Send to Suno Playlist';
    });

    // 5a. v15 deck page, untagged call (no schemaVersion).
    await post({ type: 'AIU_EXPORT_SUNO_PLAYLIST', requestId: 'legacy_dump_1', showTitle: 'Old Played Dump', playlistId: null, sunoClipIds: dump, mode: 'manual' });
    const untagged = await resultFor('legacy_dump_1');
    assert.equal(untagged.ok, false);
    assert.equal(untagged.errorCode, 'bad_request', 'an untagged call on a v15 deck is ignored, not relayed');
    assert.equal(await deck.locator('#aiuLiveSunoBar').count(), 0, 'a v15 deck never gets the live shim bar');
    await sleep(300);
    assert.equal(apiCalls.length, before, '0 Suno API calls for an untagged call on a v15 deck');

    // 5b. No dataset.partyPlaylistVersion -> the 86d04c1 live shim. Its baseline is every Played row that already exists; the old
    //     deck's export (here a 200-row Played dump) is swallowed and the live playlist is synced in its place.
    await sendIdle();
    const playedRowIds = await deck.evaluate(() => window.__aiuDeck.getState().tracks.filter((t) => t.status === 'played').map((t) => t.id));
    assert.equal(playedRowIds.length, 2, 'A and the YouTube row are already Played when the shim attaches');
    const liveClipIds = await deck.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.clipId).filter(Boolean));
    assert.deepEqual(liveClipIds, [A, B, W, C, G, T]);
    await deck.evaluate(() => { delete document.documentElement.dataset.partyPlaylistVersion; });
    await post({ type: 'AIU_EXPORT_SUNO_PLAYLIST', requestId: 'legacy_dump_2', showTitle: 'Old Played Dump', playlistId: null, sunoClipIds: dump, mode: 'manual' });
    await until(deck, () => document.documentElement.dataset.aiuSunoLiveShim === 'on' && !!document.getElementById('aiuLiveSunoBar'));
    assert.equal(await deck.locator('#activePlaylistSection #aiuLiveSunoBar').count(), 1, 'LIVE SUNO PLAYLIST MAKER bar is mounted in #activePlaylistSection');
    await until(deck, () => /^Synced \+\d+ to Suno/.test(document.querySelector('#aiuLiveSunoStatus').textContent));
    await sendIdle();
    const shim = await deck.evaluate(() => JSON.parse(localStorage.getItem('aiu_suno_live_shim_v1')));
    assert.deepEqual(shim.seen, playedRowIds, 'baseline: every Played row that existed at first attach is marked seen and never sent');
    assert.equal(shim.playlistId, P1, 'the shim landed in the playlist the bridge already auto-created today');
    assert.deepEqual(shim.blocked.slice().sort(), [G, T].sort(), 'Vault Shield still applies to the shim');
    const shimCalls = apiCalls.slice(before);
    assert.ok(shimCalls.length > 0, 'the shim synced the live playlist through the background worker');
    assert.equal(dumpSent(shimCalls), 0, '0 of the 200 old Played clip ids reached Suno');
    assert.equal(shimCalls.filter((c) => c.method === 'POST').length, 0, 'nothing created or added: every live clip was already on Suno or blocked');
    for (const c of shimCalls.filter((x) => x.path.startsWith('/api/clip/'))) {
      assert.ok(liveClipIds.includes(c.path.slice(10)), 'only live-playlist clips are looked up: ' + c.path);
    }
    assert.equal(await deck.evaluate(() => window.__bridgeResults.some((r) => r.requestId === 'legacy_dump_2')), false, 'the old export is swallowed; the shim reports in its own bar');
    assert.equal(await deck.evaluate(() => window.__aiuDeck.partyPlaylist().length), 7, 'the live Party Playlist is unchanged');
    assert.equal(playlists.size, 2, 'no playlist was created for a dump');
    // What the shim's one sync adds to the popup stats in section 9 (it answers in its bar, not through the page).
    const shimSyncs = 1;
    const shimBlocked = shim.blocked.length;
    // Back to a v15 deck: the shim notices on its next scan and takes its bar away.
    await deck.evaluate(() => { document.documentElement.dataset.partyPlaylistVersion = 'v15'; });
    await until(deck, () => !document.getElementById('aiuLiveSunoBar') && document.documentElement.dataset.aiuSunoLiveShim === undefined);
    await sendIdle();

    // 5c. The background worker refuses an untagged payload on its own (defense in depth behind the content script).
    const callsBeforeDirect = apiCalls.length;
    const direct = await popup.evaluate((ids) => chrome.runtime.sendMessage({
      type: 'AIU_SYNC_SUNO_PLAYLIST',
      payload: { requestId: 'legacy_dump_3', showTitle: 'Old Played Dump', playlistId: null, sunoClipIds: ids, mode: 'manual' }
    }), dump);
    assert.equal(direct.ok, false);
    assert.equal(direct.errorCode, 'stale_deck');
    assert.match(direct.error, /Stale Host Deck tab \(pre-v15\) blocked.*reopen the AIU Host Deck/);
    await sleep(300);
    assert.equal(apiCalls.length, callsBeforeDirect, '0 Suno API calls for an untagged background sync');
    assert.equal(dumpSent(apiCalls), 0, 'no old Played clip id ever reached Suno');
    assert.equal(playlists.size, 2, 'no playlist was created for a dump');
    assert.equal(createCount, 1);
    ok('pre-v15 after 86d04c1: untagged call ignored on a v15 deck; no partyPlaylistVersion -> live shim, 0 old Played sent; untagged background sync -> stale_deck');

    // ---- 6. Double-click -> 1 playlist with N unique clips
    await deck.locator('#btnAutoSyncSuno').click(); // OFF: the next captures must not sync by themselves
    assert.equal(await deck.locator('#btnAutoSyncSuno').getAttribute('aria-pressed'), 'false');
    const firstClear = await clearAndWait();
    assert.equal(firstClear.previousPlaylistId, P1, 'the bridge forgot the playlist it had auto-created');
    assert.equal(await targetValue(), '');
    const clearedState = (await bridgeStorage(sw)).local.aiuSunoBridgeState;
    assert.equal(clearedState.playlistId, '');
    assert.equal(clearedState.autoCreated, false);
    assert.deepEqual(clearedState.syncedByPlaylist, {}, '#btnClearPartyPlaylist cleared the bridge state too');

    // 6a. Two requests in the same tick, blank target, different request ids: the bridge queue makes ONE playlist.
    const createsBeforeRace = createCount;
    before = apiCalls.length;
    await deck.evaluate(({ ids, title }) => {
      for (const requestId of ['race_1', 'race_2']) {
        window.postMessage({ type: 'AIU_EXPORT_SUNO_PLAYLIST', schemaVersion: 15, requestId, showTitle: title, playlistId: null, sunoClipIds: ids, allSunoClipIds: ids, mode: 'manual', publicOnly: true }, location.origin);
      }
    }, { ids: racers, title: datedTitle });
    const race1 = await resultFor('race_1');
    const race2 = await resultFor('race_2');
    assert.equal(createCount - createsBeforeRace, 1, 'exactly 1 playlist for 2 simultaneous requests');
    const P2 = playlistIdAt(createCount);
    assert.equal(race1.created, true);
    assert.equal(race2.created, false);
    assert.equal(race1.playlistId, P2);
    assert.equal(race2.playlistId, P2);
    assert.deepEqual(playlists.get(P2).clips, racers, '35 unique clips, in order, no duplicates');
    assert.equal(new Set(playlists.get(P2).clips).size, 35);
    assert.deepEqual(race2.addedClipIds, []);
    assert.equal(race2.skippedClipIds.length, 35);
    assert.deepEqual(apiCalls.slice(before).filter((c) => /tracks\/add$/.test(c.path)).map((c) => c.body.clip_ids.length), [30, 5], 'batches of 30, in order');
    assert.deepEqual(apiCalls.slice(before).filter((c) => /tracks\/add$/.test(c.path)).flatMap((c) => c.body.clip_ids), racers);

    // 6b. A real double-click on #btnSendSunoPlaylist: one request, button locked with 'Syncing X/Y...' while in flight.
    assert.equal((await clearAndWait()).previousPlaylistId, P2);
    await deck.locator('#btnCaptureStableQueue').click(); // Now Playing B + queue [W, C, G, T] (Title Card skipped)
    assert.deepEqual(await deck.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [B, W, C, G, T]);
    await sleep(300);
    const createsBeforeDbl = createCount;
    const exportsBeforeDbl = await exportCount();
    createDelayMs = 900;
    await deck.locator('#btnSendSunoPlaylist').dblclick();
    await until(deck, () => {
      const b = document.querySelector('#btnSendSunoPlaylist');
      return b.disabled && /^Syncing \d+\/5\.\.\.$/.test(b.textContent.trim());
    });
    assert.equal(await deck.locator('#btnSendSunoPlaylist').getAttribute('aria-busy'), 'true');
    await deck.locator('#btnSendSunoPlaylist').dispatchEvent('click'); // a third click while locked
    assert.match(await deck.locator('#sunoSyncStatus').textContent(), /Syncing \d+\/5 Suno track\(s\)/);
    await until(deck, () => /^https:\/\/suno\.com\/playlist\//.test(document.querySelector('#inputTargetSunoPlaylist').value));
    createDelayMs = 0;
    const P3 = playlistIdAt(createCount);
    assert.equal(createCount - createsBeforeDbl, 1, 'double-click created exactly 1 playlist');
    assert.equal((await exportCount()) - exportsBeforeDbl, 1, 'double-click sent exactly 1 sync request');
    assert.equal(await targetValue(), 'https://suno.com/playlist/' + P3);
    assert.deepEqual(playlists.get(P3).clips, [B, C], '1 playlist, N unique clips');
    await until(deck, () => {
      const b = document.querySelector('#btnSendSunoPlaylist');
      return !b.disabled && b.textContent.trim() === 'Send to Suno Playlist' && !b.hasAttribute('aria-busy');
    });
    assert.equal(await deck.evaluate(() => window.__aiuDeck.sunoSyncState().autoCreated), true);
    ok('double-click: 2 simultaneous requests -> 1 playlist with 35 unique clips in batches of 30; real dblclick -> 1 request, locked "Syncing X/Y..."');

    // ---- 7. 404 recovery: the auto-created playlist was deleted on suno.com
    playlists.delete(P3);
    await deck.locator('#btnPublicOnlySuno').click(); // Vault Shield OFF so W is pending and the rebuilt list is [B, W, C]
    const createsBefore404 = createCount;
    seenResults = await resultCount();
    await deck.locator('#btnSendSunoPlaylist').click();
    await waitResults(seenResults + 1);
    const recovered = await resultAt(seenResults);
    const P4 = playlistIdAt(createCount);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.recreated, true);
    assert.equal(recovered.created, true);
    assert.equal(recovered.previousPlaylistId, P3);
    assert.equal(recovered.playlistId, P4);
    assert.equal(createCount - createsBefore404, 1);
    assert.deepEqual(recovered.addedClipIds, [B, W, C], 'recreated from the whole Party Playlist, in order');
    assert.deepEqual(playlists.get(P4).clips, [B, W, C]);
    assert.equal(await targetValue(), 'https://suno.com/playlist/' + P4);
    assert.match(await toast(), /Old Suno playlist was deleted — created/);
    assert.equal(await ledger(P3), null, 'deck dropped the deleted playlist ledger');
    assert.deepEqual(await ledger(P4), [B, W, C]);
    const after404 = (await bridgeStorage(sw)).local.aiuSunoBridgeState;
    assert.equal(after404.playlistId, P4);
    assert.equal(after404.syncedByPlaylist[P3], undefined, 'bridge cleared the deleted playlist ledger');
    await deck.locator('#btnPublicOnlySuno').click(); // back ON
    assert.equal(await deck.locator('#btnPublicOnlySuno').getAttribute('aria-pressed'), 'true');
    // A pasted (not auto-created) playlist that is gone is reported, never recreated.
    const createsBeforePaste = createCount;
    await post({ type: 'AIU_EXPORT_SUNO_PLAYLIST', schemaVersion: 15, requestId: 'gone_paste_1', showTitle: datedTitle, playlistId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', sunoClipIds: [A], allSunoClipIds: [A], mode: 'auto', publicOnly: true });
    const gonePaste = await resultFor('gone_paste_1');
    assert.equal(gonePaste.errorCode, 'playlist_not_found');
    assert.equal(createCount, createsBeforePaste);
    ok('404 recovery: deleted auto-created playlist cleared + recreated with [B, W, C]; a missing pasted playlist is not recreated');

    // ---- 8. MV3 sleep: stop the extension service worker; the restarted worker resumes the same playlist
    const beforeSleep = await bridgeStorage(sw);
    for (const area of ['local', 'session']) {
      const st = beforeSleep[area].aiuSunoBridgeState;
      assert.equal(st.playlistId, P4, area + ' has playlistId before sleep');
      assert.equal(st.autoCreated, true);
      assert.deepEqual(st.syncedByPlaylist[P4], [B, W, C]);
    }
    await sw.evaluate(() => { globalThis.__aiuPreSleepMarker = 'awake'; });
    assert.equal(await sw.evaluate(() => globalThis.__aiuPreSleepMarker), 'awake');
    // Chrome's own stop is what a 30s idle does to an MV3 worker. Running states are read from the browser
    // (ServiceWorker.workerVersionUpdated); Playwright keeps one handle across the restart.
    const swStates = [];
    const cdp = await ctx.newCDPSession(popup);
    cdp.on('ServiceWorker.workerVersionUpdated', (e) => { for (const v of e.versions) swStates.push(v.runningStatus); });
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    for (let i = 0; i < 80 && !swStates.includes('stopped'); i++) await sleep(100);
    assert.ok(swStates.includes('stopped'), 'extension service worker was stopped: ' + swStates.join(','));
    const stoppedAt = swStates.lastIndexOf('stopped');
    // The deck never heard an answer, so it asks again with a BLANK target (same dated title) plus one new clip.
    const createsBeforeSleep = createCount;
    before = apiCalls.length;
    await post({ type: 'AIU_EXPORT_SUNO_PLAYLIST', schemaVersion: 15, requestId: 'after_sleep_1', showTitle: datedTitle, playlistId: null, sunoClipIds: [B, W, C, X], allSunoClipIds: [B, W, C, X], mode: 'auto', publicOnly: true });
    const afterSleep = await resultFor('after_sleep_1');
    assert.ok(swStates.slice(stoppedAt).includes('running'), 'a restarted service worker answered: ' + swStates.join(','));
    assert.equal(await sw.evaluate(() => globalThis.__aiuPreSleepMarker), undefined, 'in-memory state was lost: this is a fresh MV3 worker');
    const sw2 = sw;
    assert.equal(afterSleep.ok, true);
    assert.equal(afterSleep.created, false, 'no second playlist after the worker slept');
    assert.equal(afterSleep.playlistId, P4);
    assert.deepEqual(afterSleep.addedClipIds, [X]);
    assert.equal(createCount, createsBeforeSleep);
    assert.deepEqual(playlists.get(P4).clips, [B, W, C, X]);
    assert.equal(apiCalls.slice(before).filter((c) => c.method === 'POST' && c.path === '/api/playlist/create/').length, 0);
    // requestId nonce survives the sleep: replaying a finished request makes 0 API calls.
    before = apiCalls.length;
    const replayCount = await resultCount();
    await post({ type: 'AIU_EXPORT_SUNO_PLAYLIST', schemaVersion: 15, requestId: 'after_sleep_1', showTitle: datedTitle, playlistId: null, sunoClipIds: [B, W, C, X], allSunoClipIds: [B, W, C, X], mode: 'auto', publicOnly: true });
    await waitResults(replayCount + 1);
    const replay = await resultAt(replayCount);
    assert.equal(replay.replayed, true);
    assert.equal(replay.playlistId, P4);
    assert.equal(apiCalls.length, before, 'replayed requestId answered from the persisted nonce with 0 API calls');
    const storedAfter = await bridgeStorage(sw2);
    assert.ok(!JSON.stringify(storedAfter).includes(CLERK_JWT), '0 stored tokens after every flow');
    assert.deepEqual(storedAfter.local.aiuSunoBridgeState.syncedByPlaylist[P4], [B, W, C, X]);
    assert.deepEqual(storedAfter.session.aiuSunoBridgeState, storedAfter.local.aiuSunoBridgeState, 'local and session copies agree');
    ok('MV3 sleep: stopped service worker restarts, reuses persisted playlistId/autoCreated/syncedByPlaylist, 0 new playlists, nonce replay = 0 calls');

    // ---- 9. Popup UI stats & signed-out error handling
    const allResults = await deck.evaluate(() => window.__bridgeResults);
    const okRuns = allResults.filter((r) => r.ok && !r.replayed);
    const blockedTotal = okRuns.reduce((n, r) => n + r.skippedUnpublished.length + r.skippedTrashed.length, 0);
    await popup.bringToFront();
    await popup.locator('#btnReconnect').click();
    const statsLine = (okRuns.length + shimSyncs) + ' sync(s) · ' + addedTotal() + ' track(s) added · ' + createCount + ' playlist(s) created · ' + (blockedTotal + shimBlocked) + ' unpublished/trashed blocked';
    await until(popup, (line) => document.querySelector('#stats').textContent.includes(line), statsLine);
    assert.equal(createCount, 4, '4 playlists in the whole run: first auto-create, race, double-click, 404 recreate');
    assert.match(await popup.locator('#lastSync').textContent(), /AI: UNDERGROUND — Live Set/);
    assert.match(await popup.locator('#hint').textContent(), /Unpublished songs stay out/);

    // Simulate signed-out suno.com tab and start a new Party Playlist -> clear actionable message
    await sunoTab.evaluate(() => { window.__signedIn = false; });
    await deck.bringToFront();
    await deck.locator('#btnAutoSyncSuno').click(); // back ON
    assert.equal(await deck.locator('#btnAutoSyncSuno').getAttribute('aria-pressed'), 'true');
    await deck.locator('#btnClearPartyPlaylist').click();
    assert.equal(await targetValue(), '');
    await deck.locator('#btnCaptureStableQueue').click(); // captures the active deck into a fresh partyPlaylist; auto-sync attempts & surfaces sign-in notice
    await until(deck, () => /not signed in/i.test(document.querySelector('#sunoSyncStatus').textContent));
    assert.equal(await deck.locator('#btnSendSunoPlaylist').isDisabled(), false, 'button unlocks after a failed sync');
    assert.equal(await sendLabel(), 'Send to Suno Playlist');
    ok('popup reflects live session sync counts and signed-out suno.com tab reports actionable message');

    assert.deepEqual(errors, []);
    ok('no page errors');
    console.log('SUMMARY suno bridge: ' + passed.length + ' groups passed');
  } finally {
    await ctx.close();
  }
})().catch((e) => { console.error(e); console.log('FAIL suno bridge'); process.exitCode = 1; });
