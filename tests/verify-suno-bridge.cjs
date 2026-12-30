/* Real-Chromium end-to-end verification of tools/suno-playlist-bridge + index.html Live Suno Playlist Sync (v6.1.1):
   1. Repo & Desktop parity guard: 0 diffs vs 4ae3da1 in tools/discord-link-catcher/ and worker/; Desktop\AIU-Suno-Bridge SHA-256 parity.
   2. Pre-existing Host Deck tab auto-injection without tab reload (#btnSendSunoPlaylist enabled, Bridge: Suno Ready).
   3. Mock logged-in suno.com tab (window.Clerk.session.getToken() + ajs_anonymous_id) + mock https://studio-api.prod.suno.com endpoints:
      verifies Authorization: Bearer, Browser-Token, Device-Id, and 0 stored tokens in chrome.storage or deck localStorage.
   4. Blank target auto-creates dated AIU playlist on Played transition, fills #inputTargetSunoPlaylist, enables Copy/Open Suno Playlist Link,
      skips yt-* / placeholder tracks cleanly, and auto-syncs newly added tracks on #btnCaptureStableQueue with 0 double-adds.
   5. Pasting existing target suno.com/playlist/<uuid> checks GET /api/playlist/<uuid>/?page=1, skips already-present clips, and exercises
      V1 POST /api/playlist/update_clips/ fallback alongside V2 POST /api/playlist/v2/<uuid>/tracks/add.
   6. Extension popup UI reflects live signed-in Suno tab, connected Host Deck count, and session sync stats. */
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

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const CREATED_PL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EXISTING_PL_V1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const YT = 'dQw4w9WgXcQ';
const CLERK_JWT = 'mock-clerk-bearer-jwt-v611';
const DEVICE_ID = 'dev-aiu-bridge-2026';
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
  // ---- Guard 0: 0 diffs in tools/discord-link-catcher/ and worker/, plus Desktop\AIU-Suno-Bridge SHA-256 parity
  const diff = execFileSync('git', ['diff', '4ae3da1', '--', 'tools/discord-link-catcher/', 'worker/'], { cwd: REPO, encoding: 'utf8' });
  const status = execFileSync('git', ['status', '--porcelain', '--', 'tools/discord-link-catcher/', 'worker/'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(diff, '', 'tools/discord-link-catcher/ and worker/ must have 0 diffs vs 4ae3da1');
  assert.equal(status, '', 'tools/discord-link-catcher/ and worker/ must have 0 dirty/untracked files');
  if (existsSync(DESKTOP_EXT)) {
    const extFiles = readdirSync(EXT).sort();
    assert.deepEqual(readdirSync(DESKTOP_EXT).sort(), extFiles, 'Desktop\\AIU-Suno-Bridge file list matches tools/suno-playlist-bridge');
    for (const f of extFiles) {
      assert.equal(sha256(join(DESKTOP_EXT, f)), sha256(join(EXT, f)), 'SHA-256 match for ' + f);
    }
  }
  ok('0 diffs in tools/discord-link-catcher/ and worker/ + Desktop\\AIU-Suno-Bridge SHA-256 parity');

  // Mock studio-api.prod.suno.com state
  const apiCalls = [];
  const playlists = new Map([
    [EXISTING_PL_V1, { id: EXISTING_PL_V1, name: 'Existing V1 Fallback Set', clips: [A], forceV1: true }]
  ]);
  let sunoSignedIn = true;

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
        heldDeckRoutes.shift().fulfill({ status: 200, contentType: 'image/png', body: PNG }).catch(() => {});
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
      if (holdDeckAsset && u.pathname.endsWith('/castle-ice.webp')) {
        heldDeckRoutes.push(route);
        return;
      }
      if (u.protocol === 'chrome-extension:' || u.hostname === '127.0.0.1') return route.continue();

      if (u.hostname === 'studio-api.prod.suno.com') {
        if (req.method() === 'OPTIONS') {
          return route.fulfill({ status: 200, headers: corsHeaders, body: '' });
        }
        const hdrs = await req.allHeaders();
        let body = null;
        try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
        apiCalls.push({
          method: req.method(),
          path: u.pathname + u.search,
          auth: hdrs['authorization'] || '',
          browserToken: hdrs['browser-token'] || '',
          deviceId: hdrs['device-id'] || '',
          body
        });

        if (hdrs['authorization'] !== 'Bearer ' + CLERK_JWT) {
          return route.fulfill({ status: 401, headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders), body: JSON.stringify({ detail: 'Unauthorized.' }) });
        }

        // POST /api/playlist/create/
        if (req.method() === 'POST' && u.pathname === '/api/playlist/create/') {
          const name = (body && body.name) || 'Untitled';
          playlists.set(CREATED_PL, { id: CREATED_PL, name, clips: [], forceV1: false });
          return route.fulfill({
            status: 200,
            headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders),
            body: JSON.stringify({ id: CREATED_PL, name, playlist_clips: [], num_total_results: 0 })
          });
        }

        // GET /api/playlist/<id>/
        const mGet = /^\/api\/playlist\/([0-9a-f-]{36})\/?$/i.exec(u.pathname);
        if (req.method() === 'GET' && mGet) {
          const pl = playlists.get(mGet[1].toLowerCase());
          if (!pl) {
            return route.fulfill({ status: 404, headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders), body: JSON.stringify({ detail: 'Playlist not found.' }) });
          }
          return route.fulfill({
            status: 200,
            headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders),
            body: JSON.stringify({
              id: pl.id,
              name: pl.name,
              num_total_results: pl.clips.length,
              playlist_clips: pl.clips.map((cid) => ({ clip: { id: cid } }))
            })
          });
        }

        // POST /api/playlist/v2/<id>/tracks/add
        const mAddV2 = /^\/api\/playlist\/v2\/([0-9a-f-]{36})\/tracks\/add$/i.exec(u.pathname);
        if (req.method() === 'POST' && mAddV2) {
          const pl = playlists.get(mAddV2[1].toLowerCase());
          if (!pl) return route.fulfill({ status: 404, headers: corsHeaders, body: JSON.stringify({ detail: 'Not found' }) });
          if (pl.forceV1) {
            return route.fulfill({ status: 404, headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders), body: JSON.stringify({ detail: 'V2 disabled for fixture' }) });
          }
          const incoming = (body && Array.isArray(body.clip_ids)) ? body.clip_ids : [];
          pl.clips.push(...incoming);
          return route.fulfill({
            status: 200,
            headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders),
            body: JSON.stringify({ successes: incoming, failures: [] })
          });
        }

        // POST /api/playlist/update_clips/ (V1 fallback)
        if (req.method() === 'POST' && u.pathname === '/api/playlist/update_clips/') {
          const pid = body && typeof body.playlist_id === 'string' ? body.playlist_id.toLowerCase() : '';
          const pl = playlists.get(pid);
          if (!pl || body.update_type !== 'add') {
            return route.fulfill({ status: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Bad update_clips' }) });
          }
          const incoming = (body.metadata && Array.isArray(body.metadata.clip_ids)) ? body.metadata.clip_ids : [];
          pl.clips.push(...incoming);
          return route.fulfill({
            status: 200,
            headers: Object.assign({ 'content-type': 'application/json' }, corsHeaders),
            body: JSON.stringify({ ok: true })
          });
        }

        return route.fulfill({ status: 404, headers: corsHeaders, body: JSON.stringify({ detail: 'Unhandled mock route' }) });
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

    // ---- 1. Open mock logged-in suno.com tab + uninjected Host Deck tab (holdDeckAsset delays document_idle)
    const sunoTab = await ctx.newPage();
    sunoTab.on('pageerror', (e) => errors.push('suno: ' + e.message));
    await sunoTab.goto('https://suno.com/create');

    const deck = await ctx.newPage();
    deck.on('pageerror', (e) => errors.push('deck: ' + e.message));
    await deck.goto(BASE + '?preexisting=1', { waitUntil: 'domcontentloaded' });
    await until(deck, () => !!window.__aiuDeck);

    // Verify deck tab initially hasn't fired document_idle content script yet
    const preInjected = await deck.evaluate(() => document.documentElement.dataset.aiuSunoBridge || '');
    assert.equal(preInjected, '', 'deck starts uninjected before document_idle while asset is held');

    // Opening popup (or service worker ensureDeckTabs) auto-injects content-deck.js WITHOUT reloading deck!
    const popup = await ctx.newPage();
    popup.on('pageerror', (e) => errors.push('popup: ' + e.message));
    await popup.goto('chrome-extension://' + extId + '/popup.html');
    await until(popup, () => /Ready · Live Suno Playlist Sync active/.test(document.querySelector('#state').textContent));
    await until(deck, () => document.documentElement.dataset.aiuSunoBridge === 'ready');
    await until(deck, () => /Bridge: Suno Ready|Bridge: Connected/.test(document.querySelector('#sunoBridgeBadge').textContent));
    assert.equal(await deck.locator('#btnSendSunoPlaylist').isDisabled(), false);
    releaseDeckRoutes();
    await sleep(250);
    ok('auto-injects into pre-existing open Host Deck tab without reload and detects signed-in suno.com tab');

    // ---- 2. Blank target auto-creates dated AIU playlist on Played transition + skips yt-* / placeholders + verified headers + 0 stored tokens
    await deck.bringToFront();
    assert.equal(await deck.locator('#inputTargetSunoPlaylist').inputValue(), '');
    assert.equal(await deck.locator('#btnAutoSyncSuno').getAttribute('aria-pressed'), 'true');
    assert.equal(await deck.locator('#btnCopySunoPlaylistLink').isDisabled(), true);
    assert.equal(await deck.locator('#btnOpenSunoPlaylist').isDisabled(), true);

    await deck.locator('#inputSunoUrl').fill([
      'https://suno.com/song/' + A,
      'https://www.youtube.com/watch?v=' + YT,
      'https://suno.com/song/' + B,
      'Title Card - @Host',
      'https://suno.com/song/' + C
    ].join('\n'));
    await deck.locator('#btnFetchAndSubmit').click();
    await until(deck, () => window.__aiuDeck.getState().tracks.length === 5 && !document.querySelector('#btnFetchAndSubmit').disabled);

    // Play A -> advance to YT so A transitions into Played -> Auto-Add + Auto-Sync creates playlist & adds [A]
    await deck.locator('#btnAdvanceNext').click();
    await until(deck, (a) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === a, A);
    await deck.locator('#btnAdvanceNext').click();
    await until(deck, (yt) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === 'yt-' + yt, YT);

    // Wait for Auto-Sync to create CREATED_PL and populate #inputTargetSunoPlaylist
    await until(deck, (pl) => document.querySelector('#inputTargetSunoPlaylist').value === 'https://suno.com/playlist/' + pl, CREATED_PL);
    assert.deepEqual(playlists.get(CREATED_PL).clips, [A]);
    assert.match(playlists.get(CREATED_PL).name, /^AI: UNDERGROUND — Live Set \(\d{4}-\d{2}-\d{2}\)$/);
    assert.equal(apiCalls.length, 2, '1 POST /api/playlist/create/ + 1 POST /api/playlist/v2/<id>/tracks/add');
    for (const call of apiCalls) {
      assert.equal(call.auth, 'Bearer ' + CLERK_JWT);
      assert.equal(call.deviceId, DEVICE_ID);
      const bt = JSON.parse(call.browserToken);
      assert.ok(JSON.parse(Buffer.from(bt.token, 'base64').toString('utf8')).timestamp > 0);
    }

    // Verify ZERO tokens stored in extension storage or deck storage
    const storedExt = await sw.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      session: await chrome.storage.session.get(null)
    }));
    const storedDeck = await deck.evaluate(() => JSON.stringify(localStorage));
    assert.ok(!JSON.stringify(storedExt).includes(CLERK_JWT) && !storedDeck.includes(CLERK_JWT), '0 stored tokens anywhere');

    // Copy Suno Playlist Link is now enabled and copies exact URL
    assert.equal(await deck.locator('#btnCopySunoPlaylistLink').isDisabled(), false);
    assert.equal(await deck.locator('#btnOpenSunoPlaylist').isDisabled(), false);
    await deck.locator('#btnCopySunoPlaylistLink').click();
    assert.equal(await deck.locator('#btnCopySunoPlaylistLink').getAttribute('data-last-copied'), 'https://suno.com/playlist/' + CREATED_PL);
    ok('auto-creates dated Suno playlist on Played with verified Clerk Bearer/Browser-Token/Device-Id headers & 0 stored tokens');

    // ---- 3. Advance past YouTube track -> 0 API calls for yt-*; then #btnCaptureStableQueue pushes ONLY newly added [B, C] with 0 double-adds
    const callsBeforeYt = apiCalls.length;
    await deck.locator('#btnAdvanceNext').click(); // YT -> Played, Now Playing = B
    await until(deck, (b) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === b, B);
    await sleep(350);
    assert.equal(apiCalls.length, callsBeforeYt, 'non-Suno yt-* track skipped cleanly with 0 Suno API calls');

    // Now Playing = B, Pre-cue = Title Card (placeholder, skipped), Active Queue = [C]
    await deck.locator('#btnCaptureStableQueue').click();
    await until(deck, (pl) => {
      const st = window.__aiuDeck.sunoSyncState();
      return st.syncedByPlaylist && st.syncedByPlaylist[pl] && st.syncedByPlaylist[pl].length === 3;
    }, CREATED_PL);
    assert.deepEqual(playlists.get(CREATED_PL).clips, [A, B, C], 'A not double-added; [B, C] appended in exact order');
    const captureAddCalls = apiCalls.slice(callsBeforeYt).filter((c) => c.method === 'POST' && c.path.includes('/tracks/add'));
    assert.equal(captureAddCalls.length, 1);
    assert.deepEqual(captureAddCalls[0].body, { clip_ids: [B, C] });

    // Clicking #btnSendSunoPlaylist again when all 3 are already synced makes 0 duplicate tracks/add calls
    const callsBeforeRepeat = apiCalls.length;
    await deck.locator('#btnSendSunoPlaylist').click();
    await sleep(300);
    assert.equal(apiCalls.length, callsBeforeRepeat, '0 duplicate API calls when playlist is already synced');
    assert.match(await deck.locator('#deckToast').textContent(), /already synced/);
    ok('skips yt-* and placeholders, auto-syncs [B, C] on Capture Stable Queue, and prevents double-adds');

    // ---- 4. Switch target to existing suno.com/playlist/<EXISTING_PL_V1> (already has [A] on server, uses V1 /api/playlist/update_clips/ fallback)
    await deck.locator('#inputTargetSunoPlaylist').fill('https://suno.com/playlist/' + EXISTING_PL_V1);
    await deck.locator('#inputTargetSunoPlaylist').dispatchEvent('change');
    assert.equal(await deck.evaluate(() => window.__aiuDeck.sunoSyncState().playlistId), EXISTING_PL_V1);

    await deck.locator('#btnSendSunoPlaylist').click();
    await until(deck, (pl) => {
      const st = window.__aiuDeck.sunoSyncState();
      return st.syncedByPlaylist && st.syncedByPlaylist[pl] && st.syncedByPlaylist[pl].length === 3;
    }, EXISTING_PL_V1);
    assert.deepEqual(playlists.get(EXISTING_PL_V1).clips, [A, B, C], 'server-side dedup skipped A and added [B, C] via V1 update_clips fallback');
    const v1Call = apiCalls.find((c) => c.path === '/api/playlist/update_clips/');
    assert.ok(v1Call, 'exercised V1 /api/playlist/update_clips/ fallback');
    assert.deepEqual(v1Call.body, {
      playlist_id: EXISTING_PL_V1,
      update_type: 'add',
      metadata: { clip_ids: [B, C] }
    });
    ok('existing target playlist URL: server-side GET dedup + V1 /api/playlist/update_clips/ fallback');

    // ---- 5. Popup UI stats & signed-out error handling
    await popup.bringToFront();
    await popup.locator('#btnReconnect').click();
    await until(popup, () => /3 sync\(s\) · 5 track\(s\) added · 1 playlist\(s\) created/.test(document.querySelector('#stats').textContent));
    assert.match(await popup.locator('#lastSync').textContent(), /Existing V1 Fallback Set/);

    // Simulate signed-out suno.com tab and start a new Party Playlist -> clear actionable message
    await sunoTab.evaluate(() => { window.__signedIn = false; });
    await deck.bringToFront();
    await deck.locator('#btnClearPartyPlaylist').click();
    assert.equal(await deck.locator('#inputTargetSunoPlaylist').inputValue(), '');
    await deck.locator('#btnCaptureStableQueue').click(); // captures B, C from active deck into fresh partyPlaylist; auto-sync attempts & surfaces sign-in notice
    await until(deck, () => /not signed in/i.test(document.querySelector('#sunoSyncStatus').textContent));
    ok('popup reflects live session sync counts and signed-out suno.com tab reports actionable message');

    assert.deepEqual(errors, []);
    ok('no page errors');
    console.log('SUMMARY suno bridge: ' + passed.length + ' groups passed');
  } finally {
    await ctx.close();
  }
})().catch((e) => { console.error(e); console.log('FAIL suno bridge'); process.exitCode = 1; });
