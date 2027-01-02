/* Two-window broadcast check: host deck -> viewer stage -> public playlist.
   Worker traffic is answered by this repo's own worker/src/index.js over an in-memory KV, so the
   pages are tested against the real Worker contract, not a hand-written mock. Suno pages, YouTube
   and artwork are local fixtures. Nothing reaches a live service and no real audio is played.

   v6.1.3 host-deck playlist hygiene is checked here too: 1-Track Limit (2-link burst toss, Now-Playing unlock, toggle OFF),
   captures drained after a busy inbox, the /inbox sweep with one batched ack for tossed requests, tonight's duplicate check
   (Played history from before the page load ignored), short-link eviction, and no overflow at 412x915 and 1280x720.

   Needs Playwright. Run through tests/run-browser-verify.sh, or by hand:
     node tests/static-server.mjs 8766 &
     node tests/verify-broadcast-v6.cjs            (CHROME=/path/to/chrome and PORT=8766 are optional) */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { loadWorker, fulfillFromWorker, KEY, PLAYLIST, PLAYLIST_SONGS, lyricsFor } = require('./lib-worker-fixture.cjs');

const REPO = join(__dirname, '..');
const PORT = Number(process.env.PORT) || 8766;
const BASE = 'http://127.0.0.1:' + PORT + '/aiu-dj-player/';
const SHOTS = join(REPO, 'scratch');
const A = '11111111-1111-4111-8111-111111111111', B2 = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333', D = '44444444-4444-4444-8444-444444444444';
const YT = 'dQw4w9WgXcQ';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const passed = [];
const ok = (name) => { passed.push(name); console.log('PASS ' + name); };

(async () => {
  // ---- Static & repo guard: 0 diffs in tools/discord-link-catcher/ and worker/, sw.js v17, 0 backdrop-filter
  const catcherWorkerDiff = execFileSync('git', ['diff', '5d6f65c', '--', 'tools/discord-link-catcher/', 'worker/'], { cwd: REPO, encoding: 'utf8' });
  const catcherWorkerStatus = execFileSync('git', ['status', '--porcelain', '--', 'tools/discord-link-catcher/', 'worker/'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(catcherWorkerDiff, '', 'tools/discord-link-catcher/ and worker/ must have 0 diffs vs 5d6f65c');
  assert.equal(catcherWorkerStatus, '', 'tools/discord-link-catcher/ and worker/ must have 0 untracked/dirty files');
  assert.match(readFileSync(join(REPO, 'sw.js'), 'utf8'), /const CACHE = 'aiu-deck-shell-v17';/);
  const deckOutsideTw = readFileSync(join(REPO, 'index.html'), 'utf8').replace(/<style id="tailwind-compiled">[\s\S]*?<\/style>/, '');
  assert.doesNotMatch(deckOutsideTw, /backdrop-filter|-webkit-backdrop-filter|backdrop-blur/i);
  ok('0 diffs in tools/discord-link-catcher/ and worker/, sw.js v17, 0 backdrop-filter blur');

  const W = await loadWorker(REPO);
  // CHROME=/path/to/chrome wins; otherwise Playwright's own browser, then the installed Google Chrome.
  const args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-site-isolation-trials', '--disable-features=site-per-process,IsolateOrigins'];
  const chrome = process.env.CHROME && existsSync(process.env.CHROME) ? process.env.CHROME : undefined;
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args })
    .catch(() => chromium.launch({ channel: 'chrome', headless: true, args }));
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const errors = [], calls = [];
    // For the v6.1.3 hygiene checks: every /inbox/ack body is recorded, and GET /inbox can be held open so the deck's inbox stays busy.
    const acks = [];
    let inboxGate = null, inboxHeld = 0, failQueue = false, failAck = false, loseAck = false, ackLost = 0, ackGate = null, ackHeld = 0, resolveGate = null, resolveHeld = 0;
    // AI lyric sync: every OpenRouter request is recorded, and any other request that carries the key is a leak.
    const OR_KEY = 'sk-or-v1-test-0123456789abcdef', aiCalls = [], keyLeaks = [];
    let aiMode = 'ok';
    ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)));
    await ctx.route('**/*', async (route) => {
      const req = route.request(), u = new URL(req.url());
      if (u.hostname !== 'openrouter.ai' && (req.url() + (req.postData() || '') + JSON.stringify(req.headers())).includes(OR_KEY)) keyLeaks.push(req.url());
      if (u.hostname === '127.0.0.1') return route.continue();
      if (u.hostname.endsWith('workers.dev')) {
        if (u.pathname === '/inbox/ack' && req.method() === 'POST') {
          try { acks.push(JSON.parse(req.postData() || 'null')); } catch (e) { acks.push(null); }
          // An acknowledgement the Worker cannot take, or one that is slow to come back.
          if (failAck) return route.fulfill({ status: 503, json: { ok: false, error: 'ack_down' }, headers: { 'access-control-allow-origin': '*' } });
          if (loseAck) { // the Worker does its part, the answer never arrives
            ackLost += 1;
            await W.call('/inbox/ack', JSON.parse(req.postData() || '{}'), KEY);
            return route.abort('connectionreset');
          }
          if (ackGate) {
            ackHeld += 1;
            await ackGate;
          }
        }
        if (u.pathname === '/inbox' && req.method() === 'GET' && inboxGate) {
          inboxHeld += 1;
          await inboxGate;
        }
        // A short-link lookup that is slow to answer: the row stays queued under its short code meanwhile.
        if (u.pathname === '/resolve' && resolveGate && String(u.searchParams.get('url')).includes(resolveGate.code)) {
          resolveHeld += 1;
          await resolveGate.open;
        }
        // A publish the Worker cannot store (KV writes used up): the deck keeps the request and asks for a retry.
        if (u.pathname === '/queue' && req.method() === 'POST' && failQueue) {
          return route.fulfill({ status: 503, json: { ok: false, error: 'kv_write_failed' }, headers: { 'access-control-allow-origin': '*' } });
        }
        return fulfillFromWorker(route, W, calls, BASE);
      }
      // OpenRouter (AI lyric sync) is answered here: nothing reaches openrouter.ai.
      if (u.hostname === 'openrouter.ai') {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST, OPTIONS' };
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        let body = null;
        try { body = JSON.parse(req.postData() || 'null'); } catch (e) { /* recorded as null */ }
        aiCalls.push({ path: u.pathname, method: req.method(), auth: req.headers()['authorization'] || '', body });
        // OpenRouter can report a failure inside a 200 answer.
        if (aiMode === 'error') return route.fulfill({ status: 200, json: { error: { code: 429, message: 'Rate limited (test)' } }, headers: cors });
        return route.fulfill({ status: 200, json: { choices: [{ message: { role: 'assistant', content: '```json\n[[0, 0], [5, 10], [10, 24]]\n```' } }] }, headers: cors });
      }
      if (u.hostname.includes('youtube.com') && u.pathname.startsWith('/oembed')) return route.fulfill({ status: 200, json: {}, headers: { 'access-control-allow-origin': '*' } });
      if (u.hostname.includes('youtube.com')) return route.fulfill({ contentType: 'text/html', body: '<script>window.commands=[];addEventListener("message",e=>{commands.push(e.data)})</script>' });
      if (/\.(jpe?g|png|webp)$/i.test(u.pathname)) return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
      if (req.resourceType() === 'script' || /\.m?js$/i.test(u.pathname)) return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>Provider fixture (test only)</p>' });
    });

    const host = await ctx.newPage();
    const view = name => host.locator('button[data-view=' + name + ']').click();
    await host.goto(BASE);
    await host.waitForFunction(() => !!window.__aiuDeck);
    const state = () => host.evaluate(() => window.__aiuDeck.getState());
    const frameSrc = (id) => host.locator('#' + id).getAttribute('src');

    // ---- ingest: the deck's own multi-line handler; a title card is cue-able, as on main
    await host.locator('#inputSunoUrl').fill(['Pending title - @Artist', 'https://suno.com/song/' + A, 'https://www.youtube.com/watch?v=' + YT, 'https://suno.com/song/' + B2].join('\n'));
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 4);
    let st = await state();
    assert.equal(st.tracks[0].trackType, 'placeholder');
    assert.equal(st.preCue.id, st.tracks[0].id, 'first row is the pre-cue, title card included');
    assert.equal(await host.locator('#v6CueWrap').isHidden(), true, 'title cards use the deck Link editor, not the v6 inline editor');
    await host.locator('#openLink').click();
    await host.locator('#cueLink input').fill('https://suno.com/song/' + D);
    await host.locator('#cueLink button').click();
    await host.waitForFunction((d) => window.__aiuDeck.getState().tracks[0].songUuid === d, D);
    assert.equal((await state()).tracks[0].trackType, 'suno');
    assert.equal(await host.locator('#v6CueWrap').isVisible(), true);
    ok('multi-line ingest, title card pre-cue and Link editor (main behaviour kept)');

    // ---- inline edit on a linked row
    const rowB = host.locator('.playlist-row').filter({ hasText: 'Track 2222' }).first();
    await rowB.locator('.row-link').click();
    await rowB.getByRole('textbox', { name: /^Title for/ }).fill('Host renamed');
    await rowB.getByRole('textbox', { name: /^Title for/ }).press('Tab');
    await host.waitForFunction((b) => window.__aiuDeck.getState().tracks.find((t) => t.songUuid === b).title === 'Host renamed', B2);
    ok('inline title edit');

    // ---- Suno playlist link: the Worker expands it and the deck builds the rows from that one answer
    const resolvesBefore = calls.filter((c) => c.path === '/resolve').length;
    await host.locator('#inputSunoUrl').fill('https://suno.com/playlist/' + PLAYLIST + '\nhttps://suno.com/playlist/66666666-6666-4666-8666-666666666666');
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 6);
    await host.waitForFunction(() => !document.querySelector('#btnFetchAndSubmit').disabled);
    st = await state();
    const seeded = st.tracks.filter((t) => PLAYLIST_SONGS.includes(t.songUuid));
    assert.deepEqual(seeded.map((t) => [t.title, t.artist, t.durationSeconds, t.trackType]), [['Playlist song 1', 'List Artist', 121, 'suno'], ['Playlist song 2', 'List Artist', 122, 'suno']]);
    assert.deepEqual(seeded.map((t) => t.lyrics), PLAYLIST_SONGS.map(lyricsFor), 'lyrics arrive with the playlist');
    assert.equal(st.tracks.filter((t) => t.songUuid === A).length, 1, 'a song already in the set is not added twice');
    await sleep(600);
    const playlistResolves = calls.filter((c) => c.path === '/resolve').slice(resolvesBefore);
    assert.equal(playlistResolves.length, 2, 'one call per playlist link and none per song: ' + JSON.stringify(playlistResolves.map((c) => c.search)));
    assert.deepEqual(playlistResolves.map((c) => c.status), [200, 404]);
    assert.match(await host.locator('#inputSunoUrl').inputValue(), /^https:\/\/suno\.com\/playlist\/66666666/, 'a playlist that cannot be read stays in the box');
    await host.locator('#inputSunoUrl').fill('');
    ok('playlist expands into seeded rows with no per-song lookups; unreadable playlist retained');

    // ---- Discord capture: window.postMessage from this window only, local to this PC
    const putsBefore = W.ops.put, keyedBefore = calls.filter((c) => c.key).length;
    await host.evaluate(() => {
      const send = (data) => window.postMessage(data, location.origin);
      send({ type: 'AIU_DISCORD_CAPTURE', url: 'https://youtu.be/capture0001?t=3', submittedBy: '  Dana\u202E ', blurb: 'spin this', capturedAt: 1700000000000 });
      send({ type: 'AIU_DISCORD_CAPTURE', url: 'https://youtu.be/capture0001' });                       // same song again
      send({ type: 'AIU_DISCORD_CAPTURE', url: 'https://suno.com/playlist/55555555-5555-4555-8555-555555555555' }); // not one song
      send({ type: 'AIU_DISCORD_CAPTURE', url: 'javascript:alert(1)' });
      send({ type: 'SOMETHING_ELSE', url: 'https://youtu.be/ignored00001' });
      // the same message from another window (a frame) must be ignored
      const f = document.createElement('iframe');
      f.srcdoc = '<script>parent.postMessage({ type: "AIU_DISCORD_CAPTURE", url: "https://youtu.be/framed00001", submittedBy: "Frame" }, "*")<\/script>';
      f.style.display = 'none';
      document.body.append(f);
    });
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Dana'));
    await sleep(400);
    assert.equal(await host.locator('#v6InboxList .v6-inbox-row').count(), 1, await host.locator('#v6InboxList').innerText());
    assert.match(await host.locator('#v6InboxList').innerText(), /YouTube · capture0001[\s\S]*Dana · Discord · this PC only[\s\S]*spin this/);
    assert.doesNotMatch(await host.locator('#v6InboxList').innerText(), /Frame|framed|ignored/);
    assert.equal(JSON.parse(await host.evaluate(() => localStorage.getItem('aiu_discord_captures_v1'))).length, 1);
    // v6.1.3: the repeat of the same song is tossed and counted; a link that is not one song is not a request at all.
    assert.equal((await host.locator('#hygieneTossCount').textContent()).trim(), 'Tossed: 1');
    assert.equal(await host.locator('#v6InboxStatus').textContent(), 'Tossed duplicate from Discord: already waiting in Bot Inbox — YouTube · capture0001');
    await view('inbox');
    await host.locator('#v6InboxList').getByRole('button', { name: 'Approve' }).click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === 'yt-capture0001'));
    st = await state();
    const captured = st.tracks.find((t) => t.songUuid === 'yt-capture0001');
    assert.deepEqual([captured.trackType, captured.submittedBy, captured.blurb, captured.status], ['youtube', 'Dana', 'spin this', 'queued']);
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_discord_captures_v1')), null);
    assert.equal(W.ops.put, putsBefore, 'a capture and its approval write nothing to the Worker store');
    assert.equal(calls.filter((c) => c.key).length, keyedBefore, 'no host-key call while not connected');
    ok('AIU_DISCORD_CAPTURE reaches the Bot Inbox from this window only; approval is local');

    // ---- play + viewer stage
    await host.locator('#btnAdvanceNext').click();
    await host.waitForFunction((d) => document.querySelector('#sunoEmbedFrame').src.includes(d), D);
    const popup = ctx.waitForEvent('page');
    await host.locator('#v6OpenStage').click();
    const stage = await popup;
    await stage.waitForLoadState();
    await stage.waitForFunction(() => document.querySelector('#stageTitle').textContent !== 'No track loaded');
    assert.equal(await stage.locator('button,input,textarea,audio,canvas,video,form').count(), 0);
    assert.equal(await stage.locator('#stageYoutubeFrame').getAttribute('src'), 'about:blank');
    assert.equal(await stage.locator('#stageYoutubeWrap').isHidden(), true);
    // auto-lyrics: the Worker read them from the song page, the host typed nothing
    await stage.waitForFunction((want) => document.querySelector('#stageLyrics').textContent === want, lyricsFor(D));
    assert.equal(await host.locator('#v6Lyrics').inputValue(), lyricsFor(D), 'the editorial box shows what the stage shows');
    assert.notEqual((await state()).tracks.find((t) => t.songUuid === D).hostLyricsOverride, true);
    // a manual edit wins and locks auto-lyrics out for this track
    await view('editor');
    await host.locator('#v6Title').fill('Live title override');
    await host.locator('#v6Lyrics').fill('Line one\nLine two\nLine three');
    await host.locator('#v6Apply').click();
    await stage.waitForFunction(() => document.querySelector('#stageTitle').textContent === 'Live title override');
    assert.match(await stage.locator('#stageLyrics').textContent(), /Line two/);
    st = await state();
    assert.deepEqual([st.tracks.find((t) => t.songUuid === D).hostLyricsOverride, st.tracks.find((t) => t.songUuid === D).lyrics], [true, 'Line one\nLine two\nLine three']);
    await stage.setViewportSize({ width: 1280, height: 720 });
    const box = await stage.locator('.stage-canvas').boundingBox();
    assert.ok(Math.abs(box.width / box.height - 16 / 9) < 0.01 && Math.round(box.width) === 1280, '16:9 at 1280x720');
    mkdirSync(SHOTS, { recursive: true });
    await stage.screenshot({ path: join(SHOTS, 'v6-stage-1280x720.png') });
    await stage.setViewportSize({ width: 412, height: 915 });
    await sleep(300);
    const phone = await stage.evaluate(() => ({
      lyricPx: parseFloat(getComputedStyle(document.querySelector('#stageLyrics')).fontSize),
      titlePx: parseFloat(getComputedStyle(document.querySelector('#stageTitle')).fontSize),
      railPx: parseFloat(getComputedStyle(document.querySelector('.stage-next b') || document.querySelector('.stage-empty')).fontSize),
      sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight
    }));
    assert.ok(phone.lyricPx >= 14 && phone.titlePx >= 22 && phone.railPx >= 13, 'stage text readable on a phone: ' + JSON.stringify(phone));
    assert.ok(phone.sw <= phone.iw && phone.sh <= phone.ih, 'no stage overflow on a phone');
    await stage.screenshot({ path: join(SHOTS, 'v6-stage-412x915.png') });
    await stage.setViewportSize({ width: 1280, height: 720 });
    ok('stage sync, auto-lyrics then manual override, 16:9 desktop and readable portrait');

    // ---- connect: a rejected key must not go live, must not be stored, must not start polling
    await view('share');
    await host.locator('#v6Key').fill('wrong-key');
    await host.locator('#v6Connect').click();
    await host.waitForFunction(() => /Not published/.test(document.querySelector('#v6LiveStatus').textContent));
    assert.match(await host.locator('#v6LiveStatus').textContent(), /unauthorized/);
    assert.equal((await host.locator('#v6Connect').textContent()).trim(), 'Connect & publish');
    assert.equal(await host.locator('#syncChip').textContent(), 'Local PC');
    assert.notEqual(await host.evaluate(() => localStorage.getItem('aiu_host_key')), 'wrong-key');
    assert.equal(calls.filter((c) => c.path.startsWith('/inbox')).length, 0);
    ok('wrong host key: stays local, key not kept, no inbox polling');

    await host.locator('#v6Key').fill(KEY);
    await host.locator('#v6Connect').click();
    await host.waitForFunction(() => /Live set published/.test(document.querySelector('#v6LiveStatus').textContent));
    assert.equal((await host.locator('#v6Connect').textContent()).trim(), 'Disconnect');
    let stored = JSON.parse(W.kv.value('queue:v1'));
    assert.equal(stored.data.deckVersion, '6.0');
    assert.equal(stored.data.tracks.length, (await state()).tracks.length);
    assert.equal(stored.data.tracks.length, 7);
    assert.ok(!/Line one|Auto lyrics|lyrics/.test(JSON.stringify(stored)) && !JSON.stringify(stored).includes(KEY), 'no lyrics (typed or automatic) and no key in the public store');
    assert.ok(!/Dana|spin this/.test(JSON.stringify(stored)), 'Discord names and message text are not published');
    ok('connect publishes the set; lyrics and key stay private');

    // ---- host-key intake (what the Discord catcher uses with no deck tab open): YouTube + Suno
    await host.waitForFunction(() => /pending/.test(document.querySelector('#v6InboxStatus').textContent));
    const intake = await W.call('/inbox/ingest', { items: [{ url: 'https://youtu.be/ingest00001', submittedBy: 'Erin', blurb: 'from discord' }, { url: 'https://suno.com/song/ffffffff-ffff-4fff-8fff-ffffffffffff', submittedBy: 'Frank' }] }, KEY);
    assert.equal(intake.body.accepted.length, 2);
    await view('inbox');
    await host.locator('#v6RefreshInbox').click();
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('A YouTube title'));
    assert.match(await host.locator('#v6InboxList').innerText(), /A YouTube title[\s\S]*Some Channel · Erin[\s\S]*Track ffff[\s\S]*Frank/);
    await host.locator('.v6-inbox-row').filter({ hasText: 'A YouTube title' }).getByRole('button', { name: 'Approve' }).click();
    await host.waitForFunction(() => !document.querySelector('#v6InboxList').textContent.includes('A YouTube title'));
    st = await state();
    const ytRow = st.tracks.find((t) => t.songUuid === 'yt-ingest00001');
    assert.deepEqual([ytRow.trackType, ytRow.youtubeId, ytRow.title, ytRow.artist, ytRow.subId, ytRow.submittedBy], ['youtube', 'ingest00001', 'A YouTube title', 'Some Channel', intake.body.accepted[0].id, 'Erin']);
    await host.locator('.v6-inbox-row').filter({ hasText: 'Track ffff' }).getByRole('button', { name: 'Reject' }).click();
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('No pending'));
    stored = JSON.parse(W.kv.value('queue:v1'));
    assert.ok(stored.data.tracks.some((t) => t.songUuid === 'yt-ingest00001') && !stored.data.tracks.some((t) => t.songUuid.startsWith('ffffffff')));
    assert.ok(![...W.kv.m.keys()].some((k) => k.startsWith('sub:')), 'both intake rows acknowledged');
    ok('YouTube and Suno from /inbox/ingest: approve and reject');

    // ---- guest request through the real Worker -> Bot Inbox -> Play Next -> publish, then ack
    const sub = await W.call('/submit', { url: 'https://suno.com/song/' + C, name: 'Guest', pin: '1234', blurb: 'private note' });
    assert.equal(sub.body.ok, true);
    await host.locator('#v6RefreshInbox').click();
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Track 3333'));
    await host.locator('#v6InboxList').getByRole('button', { name: 'Play Next' }).click();
    await host.waitForFunction((c) => { const s = window.__aiuDeck.getState(); return s.preCue && s.preCue.songUuid === c; }, C);
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('No pending'));
    stored = JSON.parse(W.kv.value('queue:v1'));
    const guest = stored.data.tracks.find((t) => t.songUuid === C);
    assert.ok(guest && guest.owner === 'guest' && guest.subId === sub.body.id);
    assert.ok(!JSON.stringify(stored).includes('private note'));
    assert.ok(![...W.kv.m.keys()].some((k) => k.startsWith('sub:')), 'request removed after ack');
    assert.deepEqual(calls.filter((c) => c.method === 'POST').slice(-2).map((c) => c.path), ['/queue', '/inbox/ack']);
    await host.waitForFunction((want) => { const t = window.__aiuDeck.getState().tracks.find((x) => x.songUuid === '33333333-3333-4333-8333-333333333333'); return t && t.lyrics === want; }, lyricsFor(C));
    ok('inbox accept publishes before ack; the cued row fetches its lyrics');

    // ---- the scheduled inbox poll asks ?since= and costs no KV listing when nothing is new
    const listsBefore = W.ops.list, inboxBefore = calls.filter((c) => c.path === '/inbox').length;
    for (let i = 0; i < 46 && calls.filter((c) => c.path === '/inbox').length === inboxBefore; i++) await sleep(500);
    const quick = calls.filter((c) => c.path === '/inbox').slice(inboxBefore);
    assert.ok(quick.length >= 1, 'a scheduled inbox poll ran');
    assert.ok(quick.every((c) => /^\?since=\d+$/.test(c.search)), 'scheduled polls carry ?since=: ' + JSON.stringify(quick));
    assert.equal(W.ops.list, listsBefore, 'no KV list for an idle inbox');
    // ...and a new request still shows up on the next scheduled poll
    const sub2 = await W.call('/submit', { url: 'https://suno.com/song/99999999-9999-4999-8999-999999999999', name: 'Guest', pin: '1234' });
    assert.equal(sub2.body.ok, true);
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Track 9999'), null, { timeout: 30000 });
    await host.locator('#v6InboxList').getByRole('button', { name: 'Reject' }).click();
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('No pending'));
    ok('inbox polling is quiet when idle and still catches new requests');

    // ---- public playlist: one GET /queue per poll, no key
    const listener = await ctx.newPage();
    await listener.goto(BASE + 'playlist.html');
    await listener.waitForFunction(() => document.querySelector('#publicNow').textContent.includes('Live title override'));
    assert.ok(await listener.getByRole('link', { name: /Open in Suno/ }).count());
    assert.match(await listener.locator('#publicNext article').first().textContent(), /Track 3333/, 'pre-cue is first in Up Next');
    const fromPlaylist = calls.filter((c) => c.from === 'playlist.html');
    assert.ok(fromPlaylist.length >= 1 && fromPlaylist.every((c) => c.method === 'GET' && c.path === '/queue' && !c.key && c.cache === 'public, max-age=10'), JSON.stringify(fromPlaylist));
    assert.ok(!/Auto lyrics|Line one/.test(await listener.content()), 'no lyrics on the public page');
    await listener.setViewportSize({ width: 412, height: 915 });
    assert.ok(await listener.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await listener.screenshot({ path: join(SHOTS, 'v6-playlist-412x915.png'), fullPage: true });
    ok('public playlist from a single /queue read');

    // ---- YouTube frame rules
    await host.bringToFront();
    const yt = host.locator('.playlist-row').filter({ hasText: 'YouTube' }).first();
    await view('queue');
    await yt.getByRole('button', { name: 'Play Now' }).click();
    await host.waitForFunction(() => document.querySelector('#youtubeEmbedFrame').src.includes('enablejsapi=1'));
    assert.equal(await frameSrc('sunoEmbedFrame'), 'about:blank', 'switching source blanks the Suno frame');
    await stage.waitForFunction(() => document.querySelector('#stageYoutubeFrame').src.includes('mute=1'));
    assert.equal(await stage.locator('#stageYoutubeWrap').isHidden(), false);
    const playingSrc = await frameSrc('youtubeEmbedFrame');
    const ytFrame = () => host.frames().find((f) => f.url().includes('youtube.com/embed/'));
    // Wait for the player document itself (not the blank frame it replaces) before sending commands.
    for (let i = 0; i < 50 && !ytFrame(); i++) await sleep(100);
    // Timer polling: a frame in a tab that is not in front gets no animation frames.
    await ytFrame().waitForFunction(() => Array.isArray(window.commands), null, { polling: 100 });
    await host.locator('#btnPauseResume').click();
    await ytFrame().waitForFunction(() => window.commands.some((x) => String(x).includes('pauseVideo')), null, { polling: 100 });
    assert.equal(await frameSrc('youtubeEmbedFrame'), playingSrc, 'Pause keeps the frame');
    await host.locator('#btnPauseResume').click();
    await ytFrame().waitForFunction(() => window.commands.some((x) => String(x).includes('playVideo')), null, { polling: 100 });
    const np = (await state()).nowPlaying.id;
    await host.evaluate(() => window.postMessage(JSON.stringify({ event: 'onStateChange', info: 0 }), '*'));
    await sleep(250);
    assert.equal(await frameSrc('youtubeEmbedFrame'), playingSrc, 'an ENDED message not sent by the player frame is ignored');
    await ytFrame().evaluate(() => parent.postMessage(JSON.stringify({ event: 'onStateChange', info: 0 }), '*'));
    await host.waitForFunction(() => window.__aiuDeck.player.embedEnded === true);
    const endedSrc = await frameSrc('youtubeEmbedFrame');
    assert.ok(/autoplay=0/.test(endedSrc) && /stopped=/.test(endedSrc) && endedSrc !== 'about:blank', 'track end re-mounts paused, not blank: ' + endedSrc);
    assert.equal((await state()).nowPlaying.id, np, 'Auto-Next OFF: no advance');
    await host.locator('#btnStopBroadcast').click();
    await host.waitForFunction(() => document.querySelector('#youtubeEmbedFrame').getAttribute('src') === 'about:blank');
    await stage.waitForFunction(() => document.querySelector('#stageTitle').textContent === 'No track loaded');
    assert.equal(await stage.locator('#stageYoutubeFrame').getAttribute('src'), 'about:blank');
    ok('YouTube: Pause by postMessage, end re-mounts paused, Stop blanks');

    // ---- Reset blanks both frames and publishes the empty set
    await host.locator('#btnAdvanceNext').click();
    await host.waitForFunction(() => document.querySelector('#sunoEmbedFrame').getAttribute('src') !== 'about:blank');
    await host.locator('#btnReset').click();
    await host.locator('#btnResetConfirm').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 0);
    assert.equal(await frameSrc('sunoEmbedFrame'), 'about:blank');
    assert.equal(await frameSrc('youtubeEmbedFrame'), 'about:blank');
    for (let i = 0; i < 30 && JSON.parse(W.kv.value('queue:v1')).data.tracks.length; i++) await sleep(500);
    assert.equal(JSON.parse(W.kv.value('queue:v1')).data.tracks.length, 0);
    assert.equal(await host.evaluate(() => window.__aiuDeck.partyPlaylist().length), 0);
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_party_playlist_v1')), null);
    ok('Reset blanks players, clears partyPlaylist, and publishes the empty set');

    // ---- v6.1.0 Live-DJ Playlist Maker: 0 historical Played dump on load (200 old Played rows) + manual + Playlist backfill
    await view('share');
    await host.locator('#v6Connect').click(); // disconnect so local playlist maker tests don't spam publish timers
    await host.evaluate(() => {
      const hist = Array.from({ length: 200 }, (_, i) => {
        const hex = String(i).padStart(12, '0');
        const uuid = '50000000-0000-4000-8000-' + hex;
        return {
          id: 'trk_hist_' + i,
          songUuid: uuid,
          trackType: 'suno',
          source: 'suno',
          title: 'Historical Track ' + (i + 1),
          artist: '@ArchiveDJ',
          originalUrl: 'https://suno.com/song/' + uuid,
          status: 'played',
          titled: true,
          durationSeconds: 150,
          startedAt: 1700000000000 + i * 1000
        };
      });
      localStorage.removeItem('aiu_party_playlist_v1');
      localStorage.removeItem('aiu_auto_playlist_played_v1');
      localStorage.setItem('aiu_a57_dj_deck_v2', JSON.stringify({
        activeTab: 'played',
        nowPlaying: null,
        preCue: null,
        submissionsOpen: true,
        tracks: hist
      }));
    });
    await host.reload();
    await host.waitForFunction(() => !!window.__aiuDeck);
    assert.equal((await host.locator('#countPlayed').textContent()).trim(), '200');
    assert.equal((await host.locator('#countPartyPlaylist').textContent()).trim(), '0');
    assert.equal(await host.evaluate(() => window.__aiuDeck.partyPlaylist().length), 0, 'NEVER auto-dump pre-existing historical Played rows on load');
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_party_playlist_v1')), null);
    assert.equal(await host.locator('#btnExportSetlist').isDisabled(), true);
    assert.equal(await host.locator('#btnAutoPlaylistPlayed').getAttribute('aria-pressed'), 'true');
    assert.equal(await host.evaluate(() => window.__aiuDeck.autoPlaylistPlayed()), true);

    await host.evaluate(() => { document.getElementById('historyDrawer').open = true; });
    const firstBackfillBtn = host.locator('#historyListContainer button[data-action="add-party-playlist"]').first();
    await firstBackfillBtn.click();
    assert.equal((await host.locator('#countPartyPlaylist').textContent()).trim(), '1');
    await firstBackfillBtn.click(); // duplicate manual click must dedup
    assert.equal((await host.locator('#countPartyPlaylist').textContent()).trim(), '1');
    assert.equal(await host.evaluate(() => window.__aiuDeck.partyPlaylist()[0].songUuid), '50000000-0000-4000-8000-000000000199');
    await view('party');
    await host.locator('#btnClearPartyPlaylist').click();
    assert.equal((await host.locator('#countPartyPlaylist').textContent()).trim(), '0');
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_party_playlist_v1')), null);
    assert.equal((await host.locator('#countPlayed').textContent()).trim(), '200', 'clearing Party Playlist keeps historical Played rows intact');
    await host.locator('#btnReset').click();
    await host.locator('#btnResetConfirm').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 0);
    ok('0 historical Played dump (200 old rows kept out of partyPlaylist), manual + Playlist backfill & dedup, New / Clear Playlist');

    // ---- v6.1.0 Auto-Add on Played: skips URL-less title cards and Failed rows, appends playable in chronological order, respects toggle OFF
    await host.locator('#inputSunoUrl').fill([
      'Silent Intro - @Host',
      'https://suno.com/song/' + A,
      'https://suno.com/song/' + B2,
      'https://www.youtube.com/watch?v=' + YT,
      'https://suno.com/song/' + C
    ].join('\n'));
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 5 && !document.querySelector('#btnFetchAndSubmit').disabled);

    await host.locator('#btnAdvanceNext').click(); // Now Playing = Silent Intro (placeholder)
    await host.waitForFunction(() => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.trackType === 'placeholder');
    await host.locator('#btnAdvanceNext').click(); // Silent Intro -> Played, Now Playing = A
    await host.waitForFunction((a) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === a, A);
    assert.equal(await host.evaluate(() => window.__aiuDeck.getState().tracks.filter((t) => t.status === 'played').length), 1);
    assert.equal(await host.evaluate(() => window.__aiuDeck.partyPlaylist().length), 0, 'URL-less title-card placeholder skipped on Played transition');

    await host.locator('#btnAdvanceNext').click(); // A -> Played, Now Playing = B2
    await host.waitForFunction((b) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === b, B2);
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A]);

    // Mark B2 Failed (tap twice): B2 -> Failed (skipped), Now Playing advances to YT
    await host.locator('#btnMarkFailed').click();
    await host.locator('#btnMarkFailed').click();
    await host.waitForFunction((yt) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === 'yt-' + yt, YT);
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A], 'Failed track skipped');

    await host.locator('#btnAdvanceNext').click(); // YT -> Played, Now Playing = C
    await host.waitForFunction((c) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === c, C);
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A, 'yt-' + YT]);

    // Toggle Auto-Add Played OFF: stopping C moves C -> Played without auto-appending
    await view('party');
    await host.locator('#btnAutoPlaylistPlayed').click();
    assert.equal(await host.locator('#btnAutoPlaylistPlayed').getAttribute('aria-pressed'), 'false');
    await host.locator('#btnStopBroadcast').click();
    assert.equal(await host.evaluate((c) => window.__aiuDeck.getState().tracks.find((t) => t.songUuid === c).status, C), 'played');
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A, 'yt-' + YT]);
    await host.locator('#btnAutoPlaylistPlayed').click();
    assert.equal(await host.locator('#btnAutoPlaylistPlayed').getAttribute('aria-pressed'), 'true');
    await host.locator('#btnReset').click();
    await host.locator('#btnResetConfirm').click();
    await host.waitForFunction(() => window.__aiuDeck.partyPlaylist().length === 0);
    ok('Played auto-append: chronological order, skips URL-less placeholders & Failed, respects #btnAutoPlaylistPlayed toggle');

    // ---- v6.1.0 Capture Stable Queue: [Now Playing, Pre-cue / Up Next, ...Active Queue] order + dedup when Now Playing finishes + exports
    await host.locator('#inputSunoUrl').fill([
      'https://suno.com/song/' + A,
      'https://suno.com/song/' + B2,
      'Break Card - @Host',
      'https://www.youtube.com/watch?v=' + YT,
      'https://suno.com/song/' + D
    ].join('\n'));
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 5 && !document.querySelector('#btnFetchAndSubmit').disabled);

    await host.locator('#btnAdvanceNext').click(); // Now Playing = A, Pre-cue = B2
    await host.waitForFunction((a) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === a, A);
    // Swap YouTube into Pre-cue / Up Next so arranged order is: Now Playing = A, Up Next = yt-YT, Active Queue = [B2, Break Card (placeholder), D]
    await view('queue');
    await host.locator('#queueListContainer .playlist-row').filter({ hasText: 'YouTube' }).first().locator('button[data-action="swap-up-next"]').click();
    await host.waitForFunction((yt) => window.__aiuDeck.getState().preCue && window.__aiuDeck.getState().preCue.songUuid === 'yt-' + yt, YT);

    await view('party');
    await host.locator('#btnCaptureStableQueue').click();
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A, 'yt-' + YT, B2, D]);
    assert.equal((await host.locator('#countPartyPlaylist').textContent()).trim(), '4');
    assert.deepEqual(await host.evaluate(() => JSON.parse(localStorage.getItem('aiu_party_playlist_v1')).map((e) => e.key)), [A, 'yt-' + YT, B2, D]);

    // Advance twice so Now Playing A and Up Next yt-YT both finish -> transition into Played; order MUST NOT scramble or duplicate!
    await host.locator('#btnAdvanceNext').click(); // A -> Played, Now Playing = yt-YT
    await host.waitForFunction((yt) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === 'yt-' + yt, YT);
    await host.locator('#btnAdvanceNext').click(); // yt-YT -> Played, Now Playing = B2
    await host.waitForFunction((b) => window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === b, B2);
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A, 'yt-' + YT, B2, D], 'order never scrambles and dedup skips tracks already captured');

    // Per-row remove on B2 -> [A, yt-YT, D]
    await host.locator('#partyPlaylistContainer button[data-party-remove="' + B2 + '"]').click();
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [A, 'yt-' + YT, D]);
    assert.equal((await host.locator('#countPartyPlaylist').textContent()).trim(), '3');

    // Copy Suno URLs, Copy Full Setlist, #btnExportSetlist, and #btnSendSunoPlaylist wired to partyPlaylist
    await host.locator('#btnCopyPartySunoUrls').click();
    assert.equal(await host.locator('#btnCopyPartySunoUrls').getAttribute('data-last-copied'), ['https://suno.com/song/' + A, 'https://suno.com/song/' + D].join('\n'));
    await host.locator('#btnCopyPartySetlist').click();
    const fullSetlist = await host.locator('#btnCopyPartySetlist').getAttribute('data-last-copied');
    assert.match(fullSetlist, new RegExp('1\\.[\\s\\S]*' + A + '[\\s\\S]*2\\.[\\s\\S]*' + YT + '[\\s\\S]*3\\.[\\s\\S]*' + D));
    await host.locator('#btnExportSetlist').click();
    assert.equal(await host.locator('#btnExportSetlist').getAttribute('data-last-copied'), fullSetlist);

    // v6.1.2: a bridge that does not announce contract v15 (an old extension build) gets nothing.
    await host.evaluate(() => {
      window.__exportedSunoBridge = null;
      window.__exportedSunoBridgeCount = 0;
      document.documentElement.dataset.aiuSunoBridge = 'ready';
      window.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'AIU_EXPORT_SUNO_PLAYLIST') { window.__exportedSunoBridge = e.data; window.__exportedSunoBridgeCount += 1; }
      });
    });
    await host.locator('#btnSendSunoPlaylist').click();
    await host.waitForFunction(() => /older than v6\.1\.2/.test(document.querySelector('#deckToast').textContent));
    assert.equal(await host.evaluate(() => window.__exportedSunoBridgeCount), 0, 'pre-v15 bridge receives no sync call');
    assert.equal((await host.locator('#sunoBridgeBadge').textContent()).trim(), 'Bridge: Update Needed');

    await host.evaluate(() => { document.documentElement.dataset.aiuSunoBridgeSchema = '15'; });
    await host.locator('#btnSendSunoPlaylist').click();
    await host.waitForFunction(() => !!window.__exportedSunoBridge);
    const bridgeMsg = await host.evaluate(() => window.__exportedSunoBridge);
    assert.deepEqual(bridgeMsg.sunoClipIds, [A, D]);
    assert.equal(bridgeMsg.tracks.length, 3);
    // v15 calls are tagged, carry the Vault Shield default (ON), and lock the button while in flight.
    assert.equal(bridgeMsg.schemaVersion, 15);
    assert.equal(bridgeMsg.publicOnly, true);
    assert.deepEqual(bridgeMsg.allSunoClipIds, [A, D]);
    assert.equal(await host.evaluate(() => document.documentElement.dataset.partyPlaylistVersion), 'v15');
    assert.equal(await host.locator('#btnPublicOnlySuno').getAttribute('aria-pressed'), 'true');
    assert.equal(await host.locator('#btnSendSunoPlaylist').isDisabled(), true);
    assert.equal((await host.locator('#btnSendSunoPlaylist').textContent()).trim(), 'Syncing 0/2...');
    // A double-click (or any extra click) while a sync is in flight sends nothing more.
    await host.locator('#btnSendSunoPlaylist').dispatchEvent('click');
    await host.locator('#btnSendSunoPlaylist').dispatchEvent('click');
    assert.equal(await host.evaluate(() => window.__exportedSunoBridgeCount), 1, 'one sync call for a double-click');

    await host.locator('#btnReset').click();
    await host.locator('#btnResetConfirm').click();
    await host.waitForFunction(() => window.__aiuDeck.partyPlaylist().length === 0);
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_party_playlist_v1')), null);
    ok('Capture Stable Queue exact [Now Playing, Up Next, ...Active Queue] order, dedup on finish, per-row remove, and Suno/Setlist exports');

    // ================= v6.1.3 host-deck playlist hygiene =================
    // The deck was just Reset and is not connected. Songs here are fresh ids the earlier checks never used.
    const H = (n) => { const p = (0xb000 + n).toString(16); return p + p + '-' + p + '-4' + p.slice(1) + '-8' + p.slice(1) + '-' + p + p + p; };
    const songUrl = (n) => 'https://suno.com/song/' + H(n);
    const capture = (list) => host.evaluate((items) => {
      for (const d of items) window.postMessage(Object.assign({ type: 'AIU_DISCORD_CAPTURE' }, d), location.origin);
    }, list);
    const tossCount = async () => (await host.locator('#hygieneTossCount').textContent()).trim();
    const tossIs = (n) => host.waitForFunction((want) => document.getElementById('hygieneTossCount').textContent.trim() === want, 'Tossed: ' + n);
    const rowsOf = (uuid) => host.evaluate((u) => window.__aiuDeck.getState().tracks.filter((t) => t.songUuid === u).map((t) => t.status), uuid);
    const queuedIs = (uuid) => host.waitForFunction((u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued'), uuid);
    const nowPlayingIs = (uuid) => host.waitForFunction((u) => { const s = window.__aiuDeck.getState(); return !!s.nowPlaying && s.nowPlaying.songUuid === u; }, uuid);
    const inboxRowsAre = (n) => host.waitForFunction((want) => document.querySelectorAll('#v6InboxList .v6-inbox-row').length === want, n);
    const subKeys = () => [...W.kv.m.keys()].filter((k) => k.startsWith('sub:')).sort();
    const toggleState = () => host.evaluate(() => {
      const b = document.getElementById('btnOnePerUser');
      return [b.getAttribute('aria-pressed'), b.dataset.state, b.textContent.trim(), localStorage.getItem('aiu_hygiene_one_per_user_v1'), window.__aiuDeck.onePerUser()];
    });
    // Every text the two status lines are given, in order. A later inbox poll may overwrite what is on screen,
    // so the checks below look at this log, not at the element.
    const watchStatus = () => host.evaluate(() => {
      window.__statusLog = { v6InboxStatus: [], statusText: [] };
      for (const id of Object.keys(window.__statusLog)) {
        new MutationObserver((records) => {
          for (const r of records) for (const n of r.addedNodes) window.__statusLog[id].push(n.textContent);
        }).observe(document.getElementById(id), { childList: true });
      }
    });
    const sawStatus = (id, re) => host.waitForFunction(({ key, src }) => window.__statusLog[key].some((t) => new RegExp(src).test(t)), { key: id, src: re.source })
      .catch(async () => { throw new Error('no ' + id + ' text matched ' + re + ': ' + JSON.stringify(await host.evaluate((key) => window.__statusLog[key].slice(-8), id))); });
    // Refresh Inbox is ignored while another poll is in flight, so it is pressed until the deck shows what is expected.
    const refreshUntil = async (fn, arg) => {
      for (let i = 0; i < 40; i++) {
        await view('inbox');
        await host.locator('#v6RefreshInbox').click();
        if (await host.waitForFunction(fn, arg, { timeout: 750 }).then(() => true, () => false)) return;
      }
      throw new Error('the inbox never reached the expected state: ' + String(fn).slice(0, 160));
    };
    // An inbox button press is ignored while a poll is in flight too: press, look for the effect, press again if needed.
    const inboxClick = async (rowText, button, done, arg) => {
      await view('inbox');
      for (let i = 0; i < 12; i++) {
        const btn = host.locator('.v6-inbox-row').filter({ hasText: rowText }).getByRole('button', { name: button });
        if (await btn.count()) await btn.first().click({ timeout: 3000 }).catch(() => {});
        if (await host.waitForFunction(done, arg, { timeout: 1500 }).then(() => true, () => false)) return;
      }
      throw new Error(button + ' on "' + rowText + '" had no effect');
    };
    // A queued row's inline Track URL box, filled and committed in one step. The list is redrawn whenever a background
    // lookup finishes, and a redraw between typing and leaving the box would throw the typed link away.
    const editTrackUrl = (trackId, url) => host.evaluate(({ id, value }) => {
      const row = [...document.querySelectorAll('#queueListContainer .playlist-row')].find((r) => r.querySelector('button[data-id="' + id + '"]'));
      const box = row.querySelector('input[aria-label^="Track URL for"]');
      box.value = value;
      box.dispatchEvent(new Event('change', { bubbles: true }));
    }, { id: trackId, value: url });
    const queuedRowOf = async (who) => (await state()).tracks.find((t) => t.submittedBy === who && t.status === 'queued').id;
    await watchStatus();

    // ---- 1-Track Limit: default ON, 2-link burst toss, duplicate toss, Now-Playing unlock
    assert.deepEqual(await toggleState(), ['true', 'on', '1-Track Limit: ON', null, true], '1-Track Limit defaults ON and needs no stored value');
    assert.equal(await host.evaluate(() => document.getElementById('btnOnePerUser').classList.contains('theme-toggle')), true);
    assert.equal(await tossCount(), 'Tossed: 0', 'Reset put the toss count back to 0');
    assert.deepEqual(await host.evaluate(() => ['@Derek', ' derek ', '@@DEREK   SE', '', 'Discord', '@guest', 'Host  intake']
      .map((n) => window.__aiuDeck.hygieneOwnerKey({ submittedBy: n }))
      .concat(window.__aiuDeck.hygieneOwnerKey({ owner: 'derek', submittedBy: 'Somebody Else' }), window.__aiuDeck.hygieneOwnerKey({}))),
    ['derek', 'derek', 'derek se', '', '', '', '', 'derek', ''], 'owner key: trimmed, @ stripped, spaces collapsed, lower-cased; stand-in names are nobody');
    await view('inbox');
    await host.locator('#v6AutoApprove').check();
    // Two links from one person in a single burst: the first is taken in, the second is tossed.
    await capture([{ url: songUrl(1), submittedBy: '@Mira' }, { url: songUrl(2), submittedBy: 'mira ' }]);
    await tossIs(1);
    assert.deepEqual([await rowsOf(H(1)), await rowsOf(H(2))], [['queued'], []]);
    await sawStatus('v6InboxStatus', /^Tossed extra link from mira \(Suno song · b002b002\): 1-Track Limit/);
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_discord_captures_v1')), null);
    // Somebody else posts the song Mira already has waiting: a duplicate.
    await capture([{ url: songUrl(1), submittedBy: 'Noor' }]);
    await tossIs(2);
    await sawStatus('v6InboxStatus', /^Tossed duplicate from Noor: already Up Next — /);
    assert.deepEqual(await rowsOf(H(1)), ['queued']);
    // Now-Playing unlock: once Mira's track is playing, her next request is welcome; the one after that is not.
    await host.locator('#btnAdvanceNext').click();
    await nowPlayingIs(H(1));
    await capture([{ url: songUrl(2), submittedBy: 'Mira' }]);
    await queuedIs(H(2));
    assert.equal(await tossCount(), 'Tossed: 2', 'accepted as soon as her own track is Now Playing');
    await capture([{ url: songUrl(3), submittedBy: 'Mira' }]);
    await tossIs(3);
    assert.deepEqual(await rowsOf(H(3)), [], 'and she is back to one waiting track');
    ok('1-Track Limit: default ON, 2-link burst toss, duplicate toss, Now-Playing unlock');

    // ---- 2-user busy drain: captures that arrive while the inbox is busy are approved as soon as it is free
    await view('share');
    await host.locator('#v6Connect').click(); // #v6Key still holds the stored host key
    await host.waitForFunction(() => /Live set published/.test(document.querySelector('#v6LiveStatus').textContent));
    await sawStatus('v6InboxStatus', /pending · synced/);
    let openGate;
    inboxGate = new Promise((r) => { openGate = r; });
    const heldBefore = inboxHeld;
    for (let i = 0; i < 20 && inboxHeld === heldBefore; i++) {
      await view('inbox');
      await host.locator('#v6RefreshInbox').click();
      await sleep(250);
    }
    assert.ok(inboxHeld > heldBefore, 'an inbox poll is in flight, so the inbox is busy');
    await capture([{ url: songUrl(4), submittedBy: 'Omar' }, { url: songUrl(5), submittedBy: 'Pia' }]);
    await inboxRowsAre(2);
    await sleep(300);
    assert.deepEqual([await rowsOf(H(4)), await rowsOf(H(5))], [[], []], 'nothing is approved while the inbox is busy');
    assert.equal(JSON.parse(await host.evaluate(() => localStorage.getItem('aiu_discord_captures_v1'))).length, 2);
    assert.equal(await host.locator('#v6InboxList button:not([disabled])').count(), 0, 'inbox buttons are locked while busy');
    inboxGate = null;
    openGate();
    await queuedIs(H(4));
    await queuedIs(H(5));
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_discord_captures_v1')), null, 'both captures were drained');
    assert.equal(await tossCount(), 'Tossed: 3', 'two different people: nothing tossed');
    ok('2-user busy drain: Discord captures that arrive during an inbox poll are approved when it ends');

    // ---- /inbox sweep with one batched ack, #btnOnePerUser OFF, and the limit enforced again at Approve
    await view('inbox');
    await host.locator('#v6AutoApprove').uncheck();
    await capture([{ url: songUrl(10), submittedBy: 'Quinn' }]); // waits in the Bot Inbox on this PC
    await inboxRowsAre(1);
    let acksBefore = acks.length;
    const sweep = await W.call('/inbox/ingest', { items: [
      { url: songUrl(6), submittedBy: 'Rosa' },    // kept
      { url: songUrl(7), submittedBy: '@rosa' },   // a second waiting request from Rosa: tossed
      { url: songUrl(8), submittedBy: 'Omar' },    // Omar already has a queued track on the deck: tossed
      { url: songUrl(9), submittedBy: 'Sami' },    // kept
      { url: songUrl(10), submittedBy: 'Tess' }    // the song Quinn's capture is already waiting with: tossed
    ] }, KEY);
    assert.equal(sweep.body.accepted.length, 5, JSON.stringify(sweep.body));
    const sid = sweep.body.accepted.map((x) => x.id);
    await refreshUntil(() => document.getElementById('hygieneTossCount').textContent.trim() === 'Tossed: 6');
    await sawStatus('v6InboxStatus', /^2 pending · synced · tossed 3 \(duplicate or over the 1-Track Limit\)$/);
    await inboxRowsAre(3);
    for (let i = 0; i < 40 && subKeys().length !== 2; i++) await sleep(100);
    assert.deepEqual(subKeys(), [sid[0], sid[3]].sort(), 'the three tossed requests are gone from the Worker inbox');
    assert.deepEqual(acks.slice(acksBefore), [{ ids: [sid[1], sid[2], sid[4]], withdrawn: [] }], 'one batched /inbox/ack for the tossed ids, oldest first');
    const afterSweep = await host.locator('#v6InboxList').innerText();
    assert.match(afterSweep, /Track b006[\s\S]*Rosa[\s\S]*Track b009[\s\S]*Sami[\s\S]*Suno song · b00ab00a[\s\S]*Quinn/);
    assert.doesNotMatch(afterSweep, /Track b007|Track b008|Tess/);
    // OFF: several waiting tracks per person are fine again. A duplicate song is still tossed.
    await view('queue');
    await host.locator('#btnOnePerUser').click();
    assert.deepEqual(await toggleState(), ['false', 'off', '1-Track Limit: OFF', 'off', false]);
    const second = await W.call('/inbox/ingest', { items: [{ url: songUrl(11), submittedBy: 'Rosa' }] }, KEY);
    assert.equal(second.body.accepted.length, 1, JSON.stringify(second.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b00b'));
    await capture([{ url: songUrl(12), submittedBy: 'Uma' }, { url: songUrl(13), submittedBy: 'Uma' }, { url: songUrl(12), submittedBy: 'Vik' }]);
    await tossIs(7);
    await sawStatus('v6InboxStatus', /^Tossed duplicate from Vik: already waiting in Bot Inbox — /);
    await inboxRowsAre(6); // Rosa x2, Sami, Quinn, Uma x2
    assert.deepEqual(subKeys(), [sid[0], sid[3], second.body.accepted[0].id].sort(), 'with the limit OFF Rosa\'s second request stays');
    // Back ON. Both of Rosa's requests are still only waiting, so the first one approved gets the slot ...
    await view('queue');
    await host.locator('#btnOnePerUser').click();
    assert.deepEqual(await toggleState(), ['true', 'on', '1-Track Limit: ON', 'on', true]);
    await inboxClick('Track b006', 'Approve', (u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued') && !document.querySelector('#v6InboxList').textContent.includes('Track b006'), H(6));
    assert.equal(await tossCount(), 'Tossed: 7');
    // ... and her other one is tossed and acknowledged when the host approves it.
    acksBefore = acks.length;
    await inboxClick('Track b00b', 'Approve', () => document.getElementById('hygieneTossCount').textContent.trim() === 'Tossed: 8' && !document.querySelector('#v6InboxList').textContent.includes('Track b00b'));
    await sawStatus('v6InboxStatus', /^Tossed extra request from Rosa \(Track b00b\): 1-Track Limit/);
    assert.deepEqual(await rowsOf(H(11)), []);
    assert.deepEqual(acks.slice(acksBefore), [{ ids: [second.body.accepted[0].id], withdrawn: [] }]);
    // The same goes for Discord captures, and for Play Next.
    await inboxClick('Suno song · b00cb00c', 'Approve', (u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued'), H(12));
    await inboxClick('Suno song · b00db00d', 'Play Next', () => document.getElementById('hygieneTossCount').textContent.trim() === 'Tossed: 9');
    await sawStatus('v6InboxStatus', /^Tossed extra request from Uma \(Suno song · b00db00d\): 1-Track Limit/);
    assert.deepEqual(await rowsOf(H(13)), []);
    // A Reject is not a toss.
    await inboxClick('Track b009', 'Reject', () => !document.querySelector('#v6InboxList').textContent.includes('Track b009'));
    await inboxClick('Suno song · b00ab00a', 'Reject', () => document.querySelector('#v6InboxList').textContent.includes('No pending'));
    assert.deepEqual(subKeys(), []);
    assert.equal(await tossCount(), 'Tossed: 9');
    // A guest who takes a waiting song back and sends another one before the next poll keeps the new one:
    // take-backs are applied before requests are judged.
    const zed1 = await W.call('/submit', { url: songUrl(30), name: 'Zed', pin: '4321' });
    assert.equal(zed1.body.ok, true, JSON.stringify(zed1.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b01e'));
    await inboxClick('Track b01e', 'Approve', (u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued' && t.owner === 'zed') && !document.querySelector('#v6InboxList').textContent.includes('Track b01e'), H(30));
    const takeBack = await W.call('/unsubmit', { name: 'Zed', pin: '4321', songUuid: H(30) });
    assert.equal(takeBack.body.ok, true, JSON.stringify(takeBack.body));
    const zed2 = await W.call('/submit', { url: songUrl(31), name: 'Zed', pin: '4321' });
    assert.equal(zed2.body.ok, true, JSON.stringify(zed2.body));
    acksBefore = acks.length;
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b01f'));
    assert.deepEqual([await rowsOf(H(30)), await tossCount()], [[], 'Tossed: 9'], 'the old row is gone and the new request was not tossed');
    assert.deepEqual(subKeys(), [zed2.body.id], 'the new request is still waiting on the Worker');
    for (let i = 0; i < 40 && !acks.slice(acksBefore).some((x) => x && x.withdrawn.length === 1); i++) await sleep(100);
    assert.ok(acks.slice(acksBefore).some((x) => x && x.withdrawn.length === 1) && acks.slice(acksBefore).every((x) => x && x.ids.length === 0), 'the take-back was acknowledged, and only the take-back: ' + JSON.stringify(acks.slice(acksBefore)));
    await inboxClick('Track b01f', 'Reject', () => document.querySelector('#v6InboxList').textContent.includes('No pending'));
    ok('/inbox sweep: tossed requests acknowledged in one POST; #btnOnePerUser OFF and ON; limit enforced at Approve and Play Next; a take-back frees the slot first');

    // ---- short-link eviction: a queued suno.com/s/<code> that turns out to be a song already in the set is tossed
    await host.locator('#btnAdvanceNext').click(); // H(1) -> Played (tonight, auto-added to the Party Playlist); Now Playing = H(2)
    await nowPlayingIs(H(2));
    assert.ok((await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids())).includes(H(1)));
    W.shortLinks.set('aiuDupNow01', H(2));     // resolves to the song that is Now Playing
    W.shortLinks.set('aiuDupPlayed1', H(1));   // resolves to a song already played tonight
    const embedBefore = await frameSrc('sunoEmbedFrame');
    const playingBefore = (await state()).nowPlaying.id;
    await capture([{ url: 'https://suno.com/s/aiuDupNow01', submittedBy: 'Wren' }]);
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Suno link · aiuDupNow01'));
    await inboxClick('Suno link · aiuDupNow01', 'Approve', () => document.getElementById('hygieneTossCount').textContent.trim() === 'Tossed: 10');
    assert.ok(!JSON.parse(await host.evaluate(() => localStorage.getItem('aiu_a57_dj_deck_v2'))).tracks.some((t) => String(t.songUuid).startsWith('short-')), 'the toss was saved at once: a reload would not bring the tossed row back');
    await sawStatus('statusText', /^Tossed duplicate short link: already Now Playing — /);
    await host.locator('#inputSunoUrl').fill('https://suno.com/s/aiuDupPlayed1');
    await host.locator('#btnFetchAndSubmit').click();
    await tossIs(11);
    await sawStatus('statusText', /^Tossed duplicate short link: already in Party Playlist — /);
    st = await state();
    assert.ok(!st.tracks.some((t) => String(t.songUuid).startsWith('short-')), 'both short-link rows are gone');
    assert.deepEqual([st.tracks.filter((t) => t.songUuid === H(2)).length, st.tracks.filter((t) => t.songUuid === H(1)).map((t) => t.status)], [1, ['played']], 'no second copy of either song');
    assert.equal(st.nowPlaying.id, playingBefore);
    assert.equal(await frameSrc('sunoEmbedFrame'), embedBefore, 'the playing embed was not reloaded or blanked');
    assert.equal(await host.evaluate(() => window.__aiuDeck.partyPlaylist().filter((e) => e.clipId).length), 1, 'the Party Playlist still has the played song once');
    const publishedShort = () => JSON.parse(W.kv.value('queue:v1')).data.tracks.filter((t) => String(t.songUuid).startsWith('short-')).map((t) => t.songUuid);
    for (let i = 0; i < 30 && publishedShort().length; i++) await sleep(100);
    assert.deepEqual(publishedShort(), [], 'the published set does not carry a tossed row');
    // With default settings a played song is in the Party Playlist too; the paste box names the replay button.
    await host.locator('#inputSunoUrl').fill(songUrl(1));
    await host.locator('#btnFetchAndSubmit').click();
    await sawStatus('statusText', /^Already in Party Playlist: .* — use \+ Queue again in the Played drawer to replay it$/);
    assert.deepEqual(await rowsOf(H(1)), ['played']);
    // The inline Track URL editor is the host's own re-point. A short link typed there may point at a song from tonight's
    // set (the host's call, like a replay) ...
    W.shortLinks.set('aiuHostEdit1', H(1));
    await editTrackUrl(await queuedRowOf('Pia'), 'https://suno.com/s/aiuHostEdit1');
    await host.waitForFunction((u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued' && t.submittedBy === 'Pia'), H(1));
    assert.equal(await tossCount(), 'Tossed: 11', 'a row the host re-pointed to a song from tonight\'s set is kept');
    // Re-pointed once more, by full link this time, the row forgets the short code it was typed under.
    await editTrackUrl(await queuedRowOf('Pia'), songUrl(43));
    await host.waitForFunction((u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued' && t.submittedBy === 'Pia'), H(43));
    assert.equal(await host.evaluate(() => window.__aiuDeck.findHygieneDuplicate('short-aiuHostEdit1', null, { replay: true, pending: false })), null, 'the old short code no longer points at that row');
    // ... but not at a song that is playing or queued right now: that row is tossed like any other duplicate.
    W.shortLinks.set('aiuHostEdit2', H(2));
    await editTrackUrl(await queuedRowOf('Rosa'), 'https://suno.com/s/aiuHostEdit2');
    await tossIs(12);
    assert.deepEqual([await rowsOf(H(6)), (await state()).tracks.filter((t) => t.songUuid === H(2)).length], [[], 1], 'no second copy of the playing song');
    // A short link that could not be looked up when it was approved is only resolved when it is played. If it then
    // turns out to be the song that is playing, Play Next tosses it, says so, and goes on to the next row.
    await capture([{ url: 'https://suno.com/s/aiuLateDup01', submittedBy: 'Xena' }]);
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Suno link · aiuLateDup01'));
    await inboxClick('Suno link · aiuLateDup01', 'Play Next', () => { const s = window.__aiuDeck.getState(); return !!s.preCue && s.preCue.songUuid === 'short-aiuLateDup01'; });
    await host.waitForFunction(() => { const t = window.__aiuDeck.getState().tracks.find((x) => x.songUuid === 'short-aiuLateDup01'); return !!t && !t.resolving && t.attempts >= 1 && t.status === 'queued'; });
    W.shortLinks.set('aiuLateDup01', H(2));
    await host.locator('#btnAdvanceNext').click();
    await nowPlayingIs(H(4));
    await tossIs(13);
    await sawStatus('statusText', /^Play Next: .* · tossed 1 duplicate short link$/);
    st = await state();
    assert.deepEqual([st.tracks.some((t) => String(t.songUuid).startsWith('short-')), st.tracks.filter((t) => t.songUuid === H(2)).map((t) => t.status)], [false, ['played']], 'no second copy of the song that was playing');
    ok('short-link eviction: resolves to Now Playing / played tonight -> row tossed and counted, transport untouched; hand-edited rows skip tonight only; Play Next moves past a late duplicate');

    // ---- a request that is already a row here (its acknowledgement failed) does not hold the requester's slot once it plays
    failQueue = true;
    const yara = await W.call('/inbox/ingest', { items: [{ url: songUrl(32), submittedBy: 'Yara' }] }, KEY);
    assert.equal(yara.body.accepted.length, 1, JSON.stringify(yara.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b020'));
    await inboxClick('Track b020', 'Approve', (u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued'), H(32));
    await sawStatus('v6InboxStatus', /^Queue not saved\. Submission retained; retry\.$/);
    failQueue = false;
    assert.equal(await host.evaluate(() => window.__aiuDeck.hasWaitingSlot('yara')), true, 'while her row is queued she has a waiting track');
    await view('queue');
    await host.locator('#queueListContainer .playlist-row').filter({ hasText: 'Track b020' }).first().locator('button[data-action="play-now"]').click();
    await nowPlayingIs(H(32));
    assert.ok((await host.locator('#v6InboxList').innerText()).includes('Track b020'), 'the request is still listed until its acknowledgement goes through');
    assert.equal(await host.evaluate(() => window.__aiuDeck.hasWaitingSlot('yara')), false, 'Now Playing: her slot is free although the acknowledgement is outstanding');
    // Meanwhile a short link whose lookup is slow is queued under its code. Approving Yara's request again publishes
    // the whole set, that row included ...
    W.shortLinks.set('aiuSlowDup01', H(32)); // it will turn out to be the song that is Now Playing
    let openResolve;
    resolveGate = { code: 'aiuSlowDup01', open: new Promise((r) => { openResolve = r; }) };
    await capture([{ url: 'https://suno.com/s/aiuSlowDup01', submittedBy: 'Noor' }]);
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Suno link · aiuSlowDup01'));
    await inboxClick('Suno link · aiuSlowDup01', 'Approve', () => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === 'short-aiuSlowDup01' && t.status === 'queued'));
    for (let i = 0; i < 50 && !resolveHeld; i++) await sleep(100);
    assert.ok(resolveHeld >= 1, 'the lookup is in flight');
    await inboxClick('Track b020', 'Approve', () => !document.querySelector('#v6InboxList').textContent.includes('Track b020'));
    assert.deepEqual(subKeys(), []);
    assert.deepEqual(publishedShort(), ['short-aiuSlowDup01'], 'the row is in the published set while its lookup is pending');
    await view('party');
    await host.locator('#btnCaptureStableQueue').click(); // the Party Playlist takes the waiting row in under its short link
    const partyKeys = () => host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => String(e.key)));
    assert.ok((await partyKeys()).some((k) => k.includes('/s/aiuSlowDup01')), 'captured under its short link: ' + JSON.stringify(await partyKeys()));
    // ... and when the lookup shows it is a duplicate, the toss is published at once, not with the next scheduled publish (6 s later).
    const tossedAtYara = Number((await tossCount()).replace('Tossed: ', ''));
    resolveGate = null;
    openResolve();
    await tossIs(tossedAtYara + 1);
    await sawStatus('statusText', /^Tossed duplicate short link: already Now Playing — /);
    for (let i = 0; i < 30 && publishedShort().length; i++) await sleep(100);
    assert.deepEqual(publishedShort(), [], 'a tossed row leaves the published set right away');
    assert.ok(!(await partyKeys()).some((k) => k.includes('/s/aiuSlowDup01')) && (await partyKeys()).filter((k) => k === H(32)).length === 1, 'its Party Playlist entry went with it: the song is listed once, under its own ID');
    ok('a request whose acknowledgement is outstanding is spoken for by its row: it unlocks on Now Playing; a tossed short link is unpublished at once');

    // ---- both doors count for each other: a request waiting in the Worker inbox is seen by Discord captures
    const bea = await W.call('/inbox/ingest', { items: [{ url: songUrl(37), submittedBy: 'Bea' }] }, KEY);
    assert.equal(bea.body.accepted.length, 1, JSON.stringify(bea.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b025'));
    const tossedAtBea = Number((await tossCount()).replace('Tossed: ', ''));
    await capture([{ url: songUrl(38), submittedBy: 'bea' }]); // her second request, through Discord this time
    await tossIs(tossedAtBea + 1);
    await sawStatus('v6InboxStatus', /^Tossed extra link from bea \(Suno song · b026b026\): 1-Track Limit/);
    await capture([{ url: songUrl(37), submittedBy: 'Cy' }]); // the song her request is waiting with, from someone else
    await tossIs(tossedAtBea + 2);
    await sawStatus('v6InboxStatus', /^Tossed duplicate from Cy: already waiting in Bot Inbox — Track b025$/);
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_discord_captures_v1')), null, 'neither capture was kept');
    await host.locator('#inputSunoUrl').fill(songUrl(37)); // and so does the host's paste box
    await host.locator('#btnFetchAndSubmit').click();
    await sawStatus('statusText', /^Already waiting in Bot Inbox: Track b025$/);
    assert.deepEqual(await rowsOf(H(37)), []);
    await inboxClick('Track b025', 'Reject', () => !document.querySelector('#v6InboxList').textContent.includes('Track b025'));
    assert.deepEqual(subKeys(), []);
    ok('a request waiting in the Worker inbox counts for Discord captures: 1-Track Limit and duplicate check');

    // ---- what only the deck can know: the Worker takes these requests in, the inbox check tosses them
    //      A song that was played tonight (the Worker only refuses songs that are playing or waiting).
    const gil = await W.call('/inbox/ingest', { items: [{ url: songUrl(2), submittedBy: 'Gil' }] }, KEY);
    assert.equal(gil.body.accepted.length, 1, JSON.stringify(gil.body));
    await refreshUntil((want) => document.getElementById('hygieneTossCount').textContent.trim() === want, 'Tossed: ' + (tossedAtBea + 3));
    for (let i = 0; i < 40 && subKeys().length; i++) await sleep(100);
    assert.deepEqual(subKeys(), [], 'a request for a song played tonight is tossed and acknowledged');
    //      Two guests asking for the same new song before the next check: the earlier request stays.
    const dee = await W.call('/submit', { url: songUrl(39), name: 'Dee', pin: '1111' });
    await sleep(20);
    const eli = await W.call('/submit', { url: songUrl(39), name: 'Eli', pin: '2222' });
    assert.deepEqual([dee.body.ok, eli.body.ok], [true, true], JSON.stringify([dee.body, eli.body]));
    await refreshUntil((want) => document.getElementById('hygieneTossCount').textContent.trim() === want, 'Tossed: ' + (tossedAtBea + 4));
    for (let i = 0; i < 40 && subKeys().length !== 1; i++) await sleep(100);
    assert.deepEqual(subKeys(), [dee.body.id], 'the later request for the same song is tossed');
    assert.match(await host.locator('#v6InboxList').innerText(), /Track b027[\s\S]*Dee/);
    await inboxClick('Track b027', 'Reject', () => document.querySelector('#v6InboxList').textContent.includes('No pending'));
    //      A waiting request whose song reaches the deck another way before it is approved is tossed at Approve,
    //      and acknowledged, instead of staying behind with an error.
    const ida = await W.call('/inbox/ingest', { items: [{ url: songUrl(42), submittedBy: 'Ida' }] }, KEY);
    assert.equal(ida.body.accepted.length, 1, JSON.stringify(ida.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b02a'));
    await inboxClick('Track b02a', 'Approve', (u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued') && !document.querySelector('#v6InboxList').textContent.includes('Track b02a'), H(42));
    const hal = await W.call('/inbox/ingest', { items: [{ url: songUrl(40), submittedBy: 'Hal' }] }, KEY);
    assert.equal(hal.body.accepted.length, 1, JSON.stringify(hal.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b028'));
    await editTrackUrl(await queuedRowOf('Ida'), songUrl(40)); // the host points Ida's row at that song by hand
    await host.waitForFunction((u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued' && t.submittedBy === 'Ida'), H(40));
    acksBefore = acks.length;
    await inboxClick('Track b028', 'Approve', (want) => document.getElementById('hygieneTossCount').textContent.trim() === want && !document.querySelector('#v6InboxList .v6-inbox-row'), 'Tossed: ' + (tossedAtBea + 5));
    await sawStatus('v6InboxStatus', /^Tossed duplicate from Hal: already (in Active Playlist|Up Next) — /);
    assert.ok(acks.slice(acksBefore).some((a) => a && a.ids.length === 1 && a.ids[0] === hal.body.accepted[0].id), 'the tossed request was acknowledged: ' + JSON.stringify(acks.slice(acksBefore)));
    assert.deepEqual([subKeys(), (await state()).tracks.filter((t) => t.songUuid === H(40)).length], [[], 1]);
    ok('the inbox check tosses what the Worker cannot know: played tonight, two guests with one song; a late duplicate is tossed at Approve');

    // ---- Auto-Approve: a capture that arrives while an approval is still talking to the Worker is taken in when that ends
    const jan = await W.call('/inbox/ingest', { items: [{ url: songUrl(46), submittedBy: 'Jan' }] }, KEY);
    assert.equal(jan.body.accepted.length, 1, JSON.stringify(jan.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b02e'));
    let openJan;
    ackHeld = 0;
    ackGate = new Promise((r) => { openJan = r; });
    for (let i = 0; i < 12 && !ackHeld; i++) {
      const approveJan = host.locator('.v6-inbox-row').filter({ hasText: 'Track b02e' }).getByRole('button', { name: 'Approve' });
      await view('inbox');
      if (await approveJan.count()) await approveJan.first().click({ timeout: 3000 }).catch(() => {});
      for (let j = 0; j < 15 && !ackHeld; j++) await sleep(100);
    }
    assert.ok(ackHeld >= 1, 'the approval is waiting for the Worker');
    await view('inbox');
    await host.locator('#v6AutoApprove').check();
    await capture([{ url: songUrl(47), submittedBy: 'Kay' }]);
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Suno song · b02fb02f'));
    await sleep(300);
    assert.deepEqual(await rowsOf(H(47)), [], 'nothing is approved while the inbox is busy');
    ackGate = null;
    openJan();
    await host.waitForFunction((u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued'), H(47), { timeout: 5000 });
    await host.locator('#v6AutoApprove').uncheck();
    for (let i = 0; i < 40 && subKeys().length; i++) await sleep(100);
    assert.deepEqual([subKeys(), await rowsOf(H(46))], [[], ['queued']]);
    ok('Auto-Approve takes in a capture that arrived during an approval as soon as the approval ends');

    // ---- a swept request is counted only once the Worker has taken it out
    const ana = await W.call('/inbox/ingest', { items: [{ url: songUrl(34), submittedBy: 'Ana' }] }, KEY);
    assert.equal(ana.body.accepted.length, 1, JSON.stringify(ana.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b022'));
    await inboxClick('Track b022', 'Approve', (u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued') && !document.querySelector('#v6InboxList').textContent.includes('Track b022'), H(34));
    const tossedSoFar = Number((await tossCount()).replace('Tossed: ', ''));
    failAck = true;
    const ana2 = await W.call('/inbox/ingest', { items: [{ url: songUrl(35), submittedBy: 'Ana' }] }, KEY); // her second waiting request: over the limit
    assert.equal(ana2.body.accepted.length, 1, JSON.stringify(ana2.body));
    await refreshUntil(() => window.__statusLog.v6InboxStatus.some((t) => t === 'Inbox unavailable: ack_down'));
    assert.equal(await tossCount(), 'Tossed: ' + tossedSoFar, 'not counted while the Worker still holds the request');
    assert.deepEqual(subKeys(), [ana2.body.accepted[0].id]);
    failAck = false;
    await refreshUntil((want) => document.getElementById('hygieneTossCount').textContent.trim() === want, 'Tossed: ' + (tossedSoFar + 1));
    for (let i = 0; i < 40 && subKeys().length; i++) await sleep(100);
    assert.deepEqual(subKeys(), [], 'the retry took it out of the Worker inbox');
    await view('inbox');
    await host.locator('#v6RefreshInbox').click();
    await sleep(400);
    assert.equal(await tossCount(), 'Tossed: ' + (tossedSoFar + 1), 'counted once, however often it was swept');
    // An acknowledgement the Worker did take, but whose answer was lost on the way back, is settled by the next check.
    const anaLost = await W.call('/inbox/ingest', { items: [{ url: songUrl(50), submittedBy: 'Ana' }] }, KEY);
    assert.equal(anaLost.body.accepted.length, 1, JSON.stringify(anaLost.body));
    loseAck = true;
    for (let i = 0; i < 20 && !ackLost; i++) {
      await host.locator('#v6RefreshInbox').click();
      for (let j = 0; j < 8 && !ackLost; j++) await sleep(100);
    }
    loseAck = false;
    assert.ok(ackLost >= 1, 'the acknowledgement reached the Worker and its answer was dropped');
    assert.deepEqual(subKeys(), [], 'the Worker took the request out');
    await refreshUntil((want) => document.getElementById('hygieneTossCount').textContent.trim() === want, 'Tossed: ' + (tossedSoFar + 2));
    ok('a swept request whose acknowledgement fails is not counted; the retry tosses it and counts it once; a lost answer is settled by the next check');

    // ---- Reset: the toss count goes back to 0, the 1-Track Limit choice stays
    //      A toss that is still waiting for the Worker when Reset is pressed belongs to the old night.
    await view('queue');
    await host.locator('#btnOnePerUser').click(); // OFF: Ana's next request is kept ...
    const ana3 = await W.call('/inbox/ingest', { items: [{ url: songUrl(36), submittedBy: 'Ana' }] }, KEY);
    assert.equal(ana3.body.accepted.length, 1, JSON.stringify(ana3.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b024'));
    await view('queue');
    await host.locator('#btnOnePerUser').click(); // ... ON again: approving it now tosses it
    let openAcks;
    ackHeld = 0;
    ackGate = new Promise((r) => { openAcks = r; });
    for (let i = 0; i < 12 && !ackHeld; i++) {
      const approve = host.locator('.v6-inbox-row').filter({ hasText: 'Track b024' }).getByRole('button', { name: 'Approve' });
      await view('inbox');
      if (await approve.count()) await approve.first().click({ timeout: 3000 }).catch(() => {});
      for (let j = 0; j < 15 && !ackHeld; j++) await sleep(100);
    }
    assert.ok(ackHeld >= 1, 'the toss is waiting for its acknowledgement');
    const nightBefore = [await tossCount(), (await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids())).sort(), await host.evaluate(() => window.__aiuDeck.partyPlaylist().length > 0)];
    await view('party');
    await host.locator('#btnClearPartyPlaylist').click(); // New / Clear Playlist starts a new night meanwhile
    assert.equal(await tossCount(), 'Tossed: 0');
    ackGate = null;
    openAcks();
    for (let i = 0; i < 40 && subKeys().length; i++) await sleep(100);
    assert.deepEqual(subKeys(), [], 'the held acknowledgement went through');
    await host.waitForFunction(() => !document.querySelector('#v6InboxList').textContent.includes('Track b024'));
    await sleep(200);
    assert.equal(await tossCount(), 'Tossed: 0', 'a toss that finishes after New / Clear Playlist is not counted into the new night');
    await host.locator('#btnUndo').click(); // Undo: the Party Playlist, tonight's ledger and the count are back
    assert.deepEqual([await tossCount(), (await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids())).sort(), await host.evaluate(() => window.__aiuDeck.partyPlaylist().length > 0)], nightBefore);
    assert.equal(nightBefore[2], true, 'the Party Playlist was not empty here, so this was the full New / Clear path');
    //      The same for a request the inbox check tosses while Reset is pressed.
    await view('queue');
    await host.locator('#btnOnePerUser').click(); // OFF: kept ...
    const ana4 = await W.call('/inbox/ingest', { items: [{ url: songUrl(41), submittedBy: 'Ana' }] }, KEY);
    assert.equal(ana4.body.accepted.length, 1, JSON.stringify(ana4.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b029'));
    await view('queue');
    await host.locator('#btnOnePerUser').click(); // ... ON again: the next full check tosses it (Ana still has a track waiting)
    ackHeld = 0;
    ackGate = new Promise((r) => { openAcks = r; });
    for (let i = 0; i < 20 && !ackHeld; i++) {
      await view('inbox');
      await host.locator('#v6RefreshInbox').click();
      for (let j = 0; j < 8 && !ackHeld; j++) await sleep(100);
    }
    assert.ok(ackHeld >= 1, 'the swept request is waiting for its acknowledgement');
    await view('queue');
    await host.locator('#btnOnePerUser').click(); // OFF
    await host.locator('#btnReset').click();
    await host.locator('#btnResetConfirm').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 0);
    assert.deepEqual([await tossCount(), await toggleState(), await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids().length)],
      ['Tossed: 0', ['false', 'off', '1-Track Limit: OFF', 'off', false], 0]);
    ackGate = null;
    openAcks();
    for (let i = 0; i < 40 && subKeys().length; i++) await sleep(100);
    assert.deepEqual(subKeys(), [], 'the held acknowledgement went through');
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('No pending'));
    await sleep(300);
    assert.equal(await tossCount(), 'Tossed: 0', 'a toss that finishes after Reset is not counted into the new night');
    await host.locator('#btnOnePerUser').click(); // back ON
    assert.deepEqual(await toggleState(), ['true', 'on', '1-Track Limit: ON', 'on', true]);
    ok('Reset clears the toss count and tonight\'s ledger; the 1-Track Limit setting survives');

    // ---- a Disconnect while an inbox check is on its way stops it: nothing is judged, nothing is written to the Worker
    const ola = await W.call('/inbox/ingest', { items: [{ url: songUrl(48), submittedBy: 'Ola' }] }, KEY);
    assert.equal(ola.body.accepted.length, 1, JSON.stringify(ola.body));
    await refreshUntil(() => document.getElementById('v6InboxList').textContent.includes('Track b030'));
    await inboxClick('Track b030', 'Approve', (u) => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u && t.status === 'queued') && !document.querySelector('#v6InboxList').textContent.includes('Track b030'), H(48));
    let openInbox;
    const heldAt = inboxHeld;
    inboxGate = new Promise((r) => { openInbox = r; });
    for (let i = 0; i < 20 && inboxHeld === heldAt; i++) {
      await view('inbox');
      await host.locator('#v6RefreshInbox').click();
      await sleep(250);
    }
    assert.ok(inboxHeld > heldAt, 'an inbox check is in flight');
    const ola2 = await W.call('/inbox/ingest', { items: [{ url: songUrl(49), submittedBy: 'Ola' }] }, KEY); // her second: a live deck would toss it
    assert.equal(ola2.body.accepted.length, 1, JSON.stringify(ola2.body));
    acksBefore = acks.length;
    await view('share');
    await host.locator('#v6Connect').click(); // disconnect: the rest is local
    await host.waitForFunction(() => document.querySelector('#v6Connect').textContent.trim() === 'Connect & publish');
    inboxGate = null;
    openInbox();
    await sleep(700);
    assert.deepEqual([acks.length - acksBefore, subKeys(), await tossCount()], [0, [ola2.body.accepted[0].id], 'Tossed: 0'], 'a disconnected deck leaves the Worker inbox alone');
    ok('a Disconnect during an inbox check stops it: no toss, no acknowledgement');

    // ---- Play Next over a duplicate short link that is the only thing queued says so; ticking Auto-Approve takes in what is waiting
    await host.locator('#btnAdvanceNext').click(); // Ola's track, the only row on the deck
    await nowPlayingIs(H(48));
    await capture([{ url: 'https://suno.com/s/aiuLastDup01', submittedBy: 'Nia' }]); // cannot be looked up yet: it waits under its code
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('Suno link · aiuLastDup01'));
    await inboxClick('Suno link · aiuLastDup01', 'Approve', () => { const t = window.__aiuDeck.getState().tracks.find((x) => x.songUuid === 'short-aiuLastDup01'); return !!t && !t.resolving && t.attempts >= 1 && t.status === 'queued'; });
    W.shortLinks.set('aiuLastDup01', H(48));
    await host.locator('#btnAdvanceNext').click();
    await tossIs(1);
    await sawStatus('statusText', /^Up Next was a duplicate short link and was tossed — nothing else is queued, current song keeps playing$/);
    st = await state();
    assert.deepEqual([st.nowPlaying.songUuid, st.tracks.filter((t) => t.status === 'queued').length], [H(48), 0]);
    // With a link that cannot be looked up behind it, the closing line still names the toss.
    await capture([{ url: 'https://suno.com/s/aiuLastDup02', submittedBy: 'Oz' }, { url: 'https://suno.com/s/aiuNeverRes1', submittedBy: 'Pat' }]);
    await inboxRowsAre(2);
    for (const code of ['aiuLastDup02', 'aiuNeverRes1']) {
      await inboxClick('Suno link · ' + code, 'Approve', (c) => { const t = window.__aiuDeck.getState().tracks.find((x) => x.songUuid === 'short-' + c); return !!t && !t.resolving && t.attempts >= 1 && t.status === 'queued'; }, code);
    }
    W.shortLinks.set('aiuLastDup02', H(48));
    await host.locator('#btnAdvanceNext').click();
    await tossIs(2);
    await sawStatus('statusText', /^No playable links left — current song keeps playing · tossed 1 duplicate short link$/);
    await capture([{ url: songUrl(45), submittedBy: 'Mo' }]);
    await inboxRowsAre(1);
    assert.deepEqual(await rowsOf(H(45)), [], 'Auto-Approve is off: the capture waits');
    await view('inbox');
    await host.locator('#v6AutoApprove').check();
    await queuedIs(H(45));
    await host.locator('#v6AutoApprove').uncheck();
    ok('Play Next over a lone duplicate short link says what happened; ticking Auto-Approve takes in waiting captures');

    // ---- tonight's duplicate check: Played history from before this page load is ignored; a song played since is not taken twice
    const X = H(20), W1 = H(21), V1 = H(22);
    await host.evaluate((x) => {
      localStorage.removeItem('aiu_party_playlist_v1');
      localStorage.removeItem('aiu_discord_captures_v1');
      localStorage.setItem('aiu_auto_playlist_played_v1', 'off'); // keeps the Party Playlist out of it: this part is about the Played ledger alone
      localStorage.setItem('aiu_a57_dj_deck_v2', JSON.stringify({ activeTab: 'played', nowPlaying: null, preCue: null, submissionsOpen: true, tracks: [
        { id: 'trk_boot_x', songUuid: x, trackType: 'suno', source: 'suno', title: 'Boot history X', artist: '@Old', originalUrl: 'https://suno.com/song/' + x, status: 'played', titled: true, durationSeconds: 90, startedAt: 1700000000000 },
        // a short link whose lookup failed earlier; it is retried further down
        { id: 'trk_failed_short', songUuid: 'short-aiuRetry001', trackType: 'suno', source: 'suno', title: 'Suno link · aiuRetry001', artist: '@SunoArtist', originalUrl: 'https://suno.com/s/aiuRetry001', status: 'failed' }
      ] }));
    }, X);
    await host.reload();
    await host.waitForFunction(() => !!window.__aiuDeck);
    await watchStatus();
    assert.deepEqual([(await host.locator('#countPlayed').textContent()).trim(), (await host.locator('#countFailed').textContent()).trim()], ['1', '1']);
    assert.deepEqual([await tossCount(), await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids())], ['Tossed: 0', []], 'a Played row from before the page load is history, not tonight');
    await capture([{ url: 'https://suno.com/song/' + X, submittedBy: 'Hal' }]);
    await inboxRowsAre(1);
    assert.equal(await tossCount(), 'Tossed: 0', 'so a request for that song is taken in');
    await view('inbox');
    await host.locator('#v6InboxList').getByRole('button', { name: 'Approve' }).click();
    await queuedIs(X);
    await capture([{ url: 'https://suno.com/song/' + W1, submittedBy: 'Gus' }]);
    await inboxRowsAre(1);
    await host.locator('#v6InboxList').getByRole('button', { name: 'Approve' }).click();
    await queuedIs(W1);
    await host.locator('#inputSunoUrl').fill('https://suno.com/song/' + V1);
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.length === 5 && !document.querySelector('#btnFetchAndSubmit').disabled);
    for (const u of [X, W1, V1]) {
      await host.locator('#btnAdvanceNext').click();
      await nowPlayingIs(u);
    }
    assert.deepEqual((await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids())).sort(), [X, W1].sort(), 'X and W1 turned Played after boot');
    assert.equal(await host.evaluate(() => window.__aiuDeck.partyPlaylist().length), 0, 'Auto-Add Played is OFF here, so only the Played ledger knows');
    // A request for a song played tonight is tossed.
    await capture([{ url: 'https://suno.com/song/' + X, submittedBy: 'Ivy' }]);
    await tossIs(1);
    await sawStatus('v6InboxStatus', /^Tossed duplicate from Ivy: already played tonight — /);
    // A failed short link that is retried and turns out to be a song played tonight is tossed too, not queued again.
    W.shortLinks.set('aiuRetry001', X);
    await host.evaluate(() => { document.getElementById('historyDrawer').open = true; });
    await view('queue');
    await host.locator('#tabFailed').click();
    await host.locator('#historyListContainer button[data-action="retry-failed"][data-id="trk_failed_short"]').click();
    await tossIs(2);
    await sawStatus('statusText', /^Tossed duplicate short link: already played tonight — /);
    assert.ok(!(await host.evaluate(() => window.__statusLog.statusText)).some((t) => /^Still failing/.test(t)), 'the toss is the last word: no failure message follows it');
    st = await state();
    assert.deepEqual([st.tracks.some((t) => t.id === 'trk_failed_short'), st.tracks.filter((t) => t.songUuid === X).map((t) => t.status), (await host.locator('#countFailed').textContent()).trim()], [false, ['played', 'played'], '0']);
    await host.locator('#tabPlayed').click();
    // The paste box refuses a song played tonight and names the replay button.
    const rowsBeforePaste = (await state()).tracks.length;
    await host.locator('#inputSunoUrl').fill('https://suno.com/song/' + W1);
    await host.locator('#btnFetchAndSubmit').click();
    await sawStatus('statusText', /^Already played tonight: .* — use \+ Queue again in the Played drawer to replay it$/);
    assert.equal((await state()).tracks.length, rowsBeforePaste, 'nothing was added');
    // The host's own replay is allowed (it skips tonight's sets), but not twice while the first copy is still waiting.
    const w1Played = (await state()).tracks.find((t) => t.songUuid === W1 && t.status === 'played').id;
    const replay = host.locator('#historyListContainer button[data-action="requeue-played"][data-id="' + w1Played + '"]');
    await replay.click();
    await queuedIs(W1);
    await replay.click();
    await sawStatus('statusText', /^Already Up Next: /);
    assert.equal((await state()).tracks.filter((t) => t.songUuid === W1 && t.status === 'queued').length, 1);
    // That replay carries Gus's name but it is the host's track: Gus's own next request is still welcome.
    await capture([{ url: songUrl(24), submittedBy: 'Gus' }]);
    await inboxRowsAre(1);
    assert.equal(await tossCount(), 'Tossed: 2', 'a host replay does not use up the requester\'s slot');
    await view('inbox');
    await host.locator('#v6InboxList').getByRole('button', { name: 'Reject' }).click();
    await inboxRowsAre(0);
    // New / Clear Playlist starts a new night: the ledger and the count are emptied, and Undo puts them back.
    await view('party');
    await host.locator('#btnClearPartyPlaylist').click();
    assert.deepEqual([await tossCount(), await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids().length)], ['Tossed: 0', 0]);
    await host.locator('#btnUndo').click();
    assert.deepEqual([await tossCount(), (await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids())).sort()], ['Tossed: 2', [X, W1].sort()]);
    await host.locator('#btnClearPartyPlaylist').click();
    assert.equal(await tossCount(), 'Tossed: 0');
    await capture([{ url: 'https://suno.com/song/' + X, submittedBy: 'Ivy' }]);
    await inboxRowsAre(1);
    assert.equal(await tossCount(), 'Tossed: 0', 'after New / Clear the same song is welcome again');
    // The Party Playlist carries "tonight" across a reload: a song that was auto-added before the reload is still a duplicate.
    await host.locator('#btnAutoPlaylistPlayed').click(); // back ON
    assert.equal(await host.locator('#btnAutoPlaylistPlayed').getAttribute('aria-pressed'), 'true');
    await host.locator('#btnAdvanceNext').click(); // V1 -> Played and auto-added; Now Playing = the replayed W1
    await nowPlayingIs(W1);
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [V1]);
    await host.reload();
    await host.waitForFunction(() => !!window.__aiuDeck);
    await watchStatus();
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.sessionPlayedUuids()), []);
    await capture([{ url: 'https://suno.com/song/' + V1, submittedBy: 'Jo' }]);
    await tossIs(1);
    await sawStatus('v6InboxStatus', /^Tossed duplicate from Jo: already in Party Playlist — /);
    ok('tonight dedup: boot-time Played ignored; played since boot -> tossed, retried short link tossed, paste refused; Replay allowed and not the guest\'s slot; New / Clear and Undo; Party Playlist survives a reload');

    // ---- the paste box and a song from tonight's set: the replay button while its Played row is there, a lone link when it is not
    await host.locator('#inputSunoUrl').fill('https://suno.com/song/' + V1);
    await host.locator('#btnFetchAndSubmit').click();
    await sawStatus('statusText', /^Already in Party Playlist: .* — use \+ Queue again in the Played drawer to replay it$/);
    assert.deepEqual(await rowsOf(V1), ['played']);
    await host.evaluate(() => { document.getElementById('historyDrawer').open = true; });
    const v1Played = (await state()).tracks.find((t) => t.songUuid === V1 && t.status === 'played').id;
    await view('queue');
    await host.locator('#historyListContainer button[data-action="remove"][data-id="' + v1Played + '"]').click();
    await host.waitForFunction((u) => !window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u), V1);
    // In a longer paste it is still skipped ...
    await host.locator('#inputSunoUrl').fill(['https://suno.com/song/' + V1, songUrl(23)].join('\n'));
    await host.locator('#btnFetchAndSubmit').click();
    await sawStatus('statusText', /^Added 1 track\(s\) to Active Playlist · Already in Party Playlist: .* — paste that link on its own to replay it$/);
    assert.deepEqual([await rowsOf(V1), await rowsOf(H(23))], [[], ['queued']]);
    // ... and on its own it is the host's replay: there is no Played row left to replay it from.
    await host.locator('#inputSunoUrl').fill('https://suno.com/song/' + V1);
    await host.locator('#btnFetchAndSubmit').click();
    await sawStatus('statusText', /^Added 1 track\(s\) to Active Playlist \(a replay from tonight's set\)$/);
    assert.deepEqual(await rowsOf(V1), ['queued']);
    assert.equal(await tossCount(), 'Tossed: 1', 'a host paste is never counted as a toss');
    // The same holds for a short link pasted on its own: it is not tossed when it turns out to be that song.
    await view('inbox');
    await host.locator('#v6InboxList').getByRole('button', { name: 'Reject' }).click(); // Ivy's waiting request for X
    await inboxRowsAre(0);
    const xPlayed = (await state()).tracks.filter((t) => t.songUuid === X && t.status === 'played').map((t) => t.id);
    assert.equal(xPlayed.length, 2);
    await view('queue');
    await host.locator('#historyListContainer button[data-action="add-party-playlist"][data-id="' + xPlayed[0] + '"]').click();
    assert.deepEqual(await host.evaluate(() => window.__aiuDeck.partyPlaylist().map((e) => e.key)), [V1, X]);
    for (const id of xPlayed) await host.locator('#historyListContainer button[data-action="remove"][data-id="' + id + '"]').click();
    await host.waitForFunction((u) => !window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u), X);
    W.shortLinks.set('aiuSoloReplay1', X);
    await host.locator('#inputSunoUrl').fill('https://suno.com/s/aiuSoloReplay1');
    await host.locator('#btnFetchAndSubmit').click();
    await queuedIs(X);
    assert.equal(await tossCount(), 'Tossed: 1', 'the lone short link was kept as the host\'s replay');
    // A pasted playlist skips a song that is already waiting in the Bot Inbox.
    await capture([{ url: 'https://suno.com/song/' + PLAYLIST_SONGS[0], submittedBy: 'Lux' }]);
    await inboxRowsAre(1);
    await host.locator('#inputSunoUrl').fill('https://suno.com/playlist/' + PLAYLIST);
    await host.locator('#btnFetchAndSubmit').click();
    await sawStatus('statusText', /^Added 2 track\(s\) from playlist · 1 already in the set or not playable$/);
    assert.deepEqual([await rowsOf(PLAYLIST_SONGS[0]), await rowsOf(PLAYLIST_SONGS[1])], [[], ['queued']]);
    await view('inbox');
    await host.locator('#v6InboxList').getByRole('button', { name: 'Reject' }).click();
    await inboxRowsAre(0);
    // The replay pass belongs to the paste: a lone short link that could not be looked up then, and is retried
    // later, is judged like any other link.
    const v1Queued = (await state()).tracks.find((t) => t.songUuid === V1 && t.status === 'queued').id;
    await view('queue');
    await host.locator('#queueListContainer button[data-action="remove"][data-id="' + v1Queued + '"]').click();
    await host.waitForFunction((u) => !window.__aiuDeck.getState().tracks.some((t) => t.songUuid === u), V1);
    await host.locator('#inputSunoUrl').fill('https://suno.com/s/aiuStale001'); // cannot be looked up yet
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.some((t) => t.songUuid === 'short-aiuStale001' && t.status === 'failed' && !t.resolving));
    W.shortLinks.set('aiuStale001', V1);
    const staleId = await host.evaluate(() => { const t = window.__aiuDeck.getState().tracks.find((x) => x.songUuid === 'short-aiuStale001'); t.lastAttempt = 0; return t.id; }); // past the 20 s retry cool-down
    const tossedAtStale = Number((await tossCount()).replace('Tossed: ', ''));
    await host.locator('#tabFailed').click();
    await host.locator('#historyListContainer button[data-action="retry-failed"][data-id="' + staleId + '"]').click();
    await tossIs(tossedAtStale + 1);
    await sawStatus('statusText', /^Tossed duplicate short link: already in Party Playlist — /);
    assert.deepEqual(await rowsOf(V1), []);
    ok('paste box vs tonight\'s set: replay hint while the Played row exists; skipped in a longer paste; a lone link (full or short) replays it once the row is gone');

    // ---- Block Repeats: default ON; OFF lets a song be requested and pasted again while the 1-Track Limit still
    //      gives each requester one waiting slot; the choice is stored and is not a Reset key.
    const P = H(60), Q = H(61);
    const brState = () => host.evaluate(() => {
      const b = document.getElementById('btnBlockRepeats');
      return [b.getAttribute('aria-pressed'), b.dataset.state, b.textContent.trim(), localStorage.getItem('aiu_hygiene_block_repeats_v1'), window.__aiuDeck.blockRepeats(),
        b.classList.contains('theme-toggle'), getComputedStyle(b).whiteSpace, b.previousElementSibling.id];
    });
    const queuedCountIs = (uuid, n) => host.waitForFunction(({ u, want }) => window.__aiuDeck.getState().tracks.filter((t) => t.songUuid === u && t.status === 'queued').length === want, { u: uuid, want: n });
    const tossNow = async () => Number((await tossCount()).replace('Tossed: ', ''));
    assert.deepEqual(await brState(), ['true', 'on', 'Block Repeats: ON', null, true, true, 'nowrap', 'btnOnePerUser'], 'Block Repeats defaults ON beside the 1-Track Limit and needs no stored value');
    assert.equal((await toggleState())[4], true, '1-Track Limit is ON for this check');
    await view('inbox');
    await host.locator('#v6AutoApprove').check();
    await host.locator('#inputSunoUrl').fill(songUrl(60));
    await host.locator('#btnFetchAndSubmit').click();
    await queuedCountIs(P, 1);
    const tossedAtRepeats = await tossNow();
    await capture([{ url: songUrl(60), submittedBy: 'Sol' }]); // ON: a repeat of a waiting song is tossed
    await tossIs(tossedAtRepeats + 1);
    assert.deepEqual(await rowsOf(P), ['queued']);
    await view('queue');
    await host.locator('#btnBlockRepeats').click();
    assert.deepEqual((await brState()).slice(0, 5), ['false', 'off', 'Block Repeats: OFF', 'off', false]);
    await capture([{ url: songUrl(60), submittedBy: 'Rae' }]); // OFF: the same request is taken in ...
    await queuedCountIs(P, 2);
    assert.equal(await tossNow(), tossedAtRepeats + 1, 'a repeat is not tossed while Block Repeats is OFF');
    await capture([{ url: songUrl(61), submittedBy: 'rae' }]); // ... but Rae already has her one waiting track
    await tossIs(tossedAtRepeats + 2);
    assert.deepEqual(await rowsOf(Q), [], '1-Track Limit still blocks a second slot while Block Repeats is OFF');
    await host.locator('#inputSunoUrl').fill(songUrl(60)); // the host's own paste is a repeat too
    await host.locator('#btnFetchAndSubmit').click();
    await queuedCountIs(P, 3);
    assert.deepEqual(await host.evaluate(() => ['aiu_hygiene_block_repeats_v1', 'aiu_lyric_autopace_v1', 'aiu_openrouter_key_v1', 'aiu_lyric_cues_v1'].filter((k) => window.__aiuDeck.resetKeys.includes(k))), [],
      'Block Repeats, Auto-fit and the OpenRouter key are not Reset keys');
    await view('queue');
    await host.locator('#btnBlockRepeats').click();
    assert.deepEqual((await brState()).slice(0, 5), ['true', 'on', 'Block Repeats: ON', 'on', true]);
    await host.locator('#inputSunoUrl').fill(songUrl(60)); // back ON: refused again
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => /^Already /.test(document.getElementById('statusText').textContent));
    assert.deepEqual(await rowsOf(P), ['queued', 'queued', 'queued']);
    await view('inbox');
    await host.locator('#v6AutoApprove').uncheck();
    ok('#btnBlockRepeats: default ON tosses a repeat; OFF allows repeats (capture and paste) while 1-Track Limit blocks a 2nd slot; stored, not a Reset key');

    // ---- lyric Auto-fit: cues spread over the track, [Intro] / [Solo] / [Outro] hold the scroll, the stage follows them
    const sungLines = Array.from({ length: 12 }, (_, i) => 'Sung line number ' + (i + 1) + ' of the song\n\n\n');
    const LYR = ['[Intro]', '', ...sungLines.slice(0, 6), '[Solo]', '', ...sungLines.slice(6), '[Outro]'].join('\n');
    const fit = await host.evaluate((text) => ({ at180: window.__aiuDeck.buildLyricCues(text, 180), noDur: window.__aiuDeck.buildLyricCues(text), one: window.__aiuDeck.buildLyricCues('only line', 180) }), LYR);
    const lastLine = LYR.split('\n').length - 1, soloRatio = Math.round(LYR.split('\n').indexOf('[Solo]') / lastLine * 10000) / 10000;
    const plateaus = (cues) => cues.slice(1).map((c, i) => [cues[i], c]).filter(([a, b]) => a[1] === b[1] && b[0] > a[0]).map(([a, b]) => ({ from: a[0], to: b[0], ratio: a[1] }));
    assert.deepEqual([fit.at180[0], fit.at180[fit.at180.length - 1], fit.noDur[fit.noDur.length - 1], fit.one], [[0, 0], [180, 1], [180, 1], []], 'cues run from [0, 0] to [duration, 1]; no duration means 180 s');
    assert.ok(fit.at180.every((c, i) => i === 0 || (c[0] >= fit.at180[i - 1][0] && c[1] >= fit.at180[i - 1][1])), 'cues only move forward: ' + JSON.stringify(fit.at180));
    const held = plateaus(fit.at180);
    assert.deepEqual(held.map((p) => p.ratio), [0, soloRatio, 1], '[Intro], [Solo] and [Outro] each hold the scroll: ' + JSON.stringify(held));
    assert.ok(held.every((p) => p.to - p.from >= 15) && held[0].from === 0 && held[2].to === 180, 'each plateau lasts (three average lines) over 180 s: ' + JSON.stringify(held));
    assert.deepEqual([await host.locator('#v6Pace').inputValue(), await host.locator('#v6AutoPace').isChecked(), await host.evaluate(() => localStorage.getItem('aiu_lyric_autopace_v1'))], ['5', true, null], 'manual pace defaults to 5 px/s; Auto-fit defaults ON');
    if (!(await state()).nowPlaying) await host.locator('#btnAdvanceNext').click();
    await host.waitForFunction(() => !!window.__aiuDeck.getState().nowPlaying);
    await view('editor');
    await host.locator('#v6Lyrics').fill(LYR);
    await host.locator('#v6Apply').click();
    await stage.waitForFunction((text) => document.querySelector('#stageLyrics').textContent === text && !!snapshot && snapshot.lyrics.auto === true && Array.isArray(snapshot.lyrics.cues) && snapshot.lyrics.cues.length >= 2, LYR);
    const probe = () => stage.evaluate(() => {
      const el = document.querySelector('#stageLyrics'), c = snapshot.clock || {};
      const elapsed = Math.max(0, (c.seconds || 0) + (c.running ? (Date.now() - snapshot.issuedAt) / 1000 : 0));
      const offset = Number(snapshot.lyrics.offset) || 0, max = el.scrollHeight - el.clientHeight;
      return { elapsed, at: elapsed + offset, max, top: el.scrollTop, font: parseFloat(getComputedStyle(el).fontSize), cues: snapshot.lyrics.cues, auto: snapshot.lyrics.auto, pace: snapshot.lyrics.pace };
    });
    // Move the lyric clock to `sec` with the host's Timing offset, then let the stage tick.
    const seekLyrics = async (sec) => {
      const off = Math.round(sec - (await probe()).elapsed);
      await host.locator('#v6Offset').fill(String(off));
      await stage.waitForFunction((want) => Number(snapshot.lyrics.offset) === want, off);
      await sleep(500);
      return probe();
    };
    const live = (await probe()).cues, liveHeld = plateaus(live);
    assert.ok(liveHeld.length === 3 && liveHeld.every((p) => p.to - p.from >= 3), 'the stage got the plateaus: ' + JSON.stringify(liveHeld));
    const inIntro = await seekLyrics(liveHeld[0].to / 2);
    assert.ok(inIntro.max > 0 && inIntro.top === 0, 'the stage holds at the top through [Intro]: ' + JSON.stringify({ at: inIntro.at, max: inIntro.max, top: inIntro.top }));
    const inSolo = await seekLyrics(liveHeld[1].from + 0.5);
    await sleep(1200);
    const laterInSolo = await probe();
    assert.ok(laterInSolo.at < liveHeld[1].to, 'still inside [Solo]: ' + JSON.stringify({ at: laterInSolo.at, solo: liveHeld[1] }));
    assert.ok(inSolo.top > 0 && Math.abs(inSolo.top - liveHeld[1].ratio * inSolo.max) <= 2 && Math.abs(laterInSolo.top - inSolo.top) < 1,
      'the stage holds its place through [Solo]: ' + JSON.stringify({ first: inSolo.top, later: laterInSolo.top, want: liveHeld[1].ratio * inSolo.max }));
    const sungFrom = live.findIndex((c, i) => i > 0 && c[1] > live[i - 1][1] && c[0] - live[i - 1][0] > 2);
    const inVerse = await seekLyrics((live[sungFrom - 1][0] + live[sungFrom][0]) / 2);
    const wantVerse = await stage.evaluate(({ cues, at, max }) => cueRatio(cues, at) * max, { cues: live, at: inVerse.at, max: inVerse.max });
    assert.ok(inVerse.top > 0 && Math.abs(inVerse.top - wantVerse) <= 6, 'between cues the stage scrolls in step: ' + JSON.stringify({ top: inVerse.top, want: wantVerse }));
    // Auto-fit OFF: the manual pace (px/s) takes over, its text-size scale capped at 1.15.
    await host.locator('#v6AutoPace').uncheck();
    await stage.waitForFunction(() => snapshot.lyrics.auto === false);
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_lyric_autopace_v1')), 'off');
    const manual = await seekLyrics(20);
    const wantManual = Math.min(manual.max, manual.at * manual.pace * Math.min(1.15, manual.font / 16.14));
    assert.ok(manual.pace === 5 && Math.abs(manual.top - wantManual) <= 6, 'manual pace: ' + JSON.stringify({ top: manual.top, want: wantManual, font: manual.font }));
    await host.locator('#v6AutoPace').check();
    await stage.waitForFunction(() => snapshot.lyrics.auto === true);
    const publicBody = await host.evaluate(() => JSON.stringify(window.AiuBroadcast.workerPayload(window.__aiuDeck.getState())));
    assert.ok(!/"cues"|"auto"|"pace"|Sung line/.test(publicBody + (W.kv.value('queue:v1') || '')), 'no cues, pace or lyrics in the Worker payload');
    ok('Auto-fit: cues hold the [Intro] / [Solo] / [Outro] plateaus over 180 s, the stage follows them, manual pace 5 with the 1.15 cap, nothing in workerPayload');

    // ---- OpenRouter lyric sync (mocked): an error inside a 200 is reported; a good answer becomes stage cues and is
    //      cached; the key goes to openrouter.ai only.
    assert.deepEqual(await host.evaluate(() => [document.getElementById('v6OpenRouterKey').type, document.getElementById('v6OpenRouterModel').value, document.getElementById('v6AutoAiCue').checked,
      !!document.getElementById('v6OpenRouterKey').closest('details#v6AiLyricsBox'), localStorage.getItem('aiu_lyric_cues_v1')]), ['password', 'google/gemini-2.5-flash', true, true, null]);
    await host.evaluate(() => { document.getElementById('v6AiLyricsBox').open = true; });
    await host.locator('#v6RunAiCue').click();
    await host.waitForFunction(() => /OpenRouter key/.test(document.getElementById('v6AiCueStatus').textContent));
    assert.equal(aiCalls.length, 0, 'no key, no request');
    aiMode = 'error';
    await host.locator('#v6OpenRouterKey').fill(OR_KEY);
    await host.locator('#v6OpenRouterKey').press('Tab'); // stored; Auto-sync asks for the track that is playing
    await host.waitForFunction(() => /^Not synced: Rate limited \(test\)/.test(document.getElementById('v6AiCueStatus').textContent));
    assert.equal(await host.evaluate(() => localStorage.getItem('aiu_lyric_cues_v1')), null, 'an error inside a 200 answer caches nothing');
    assert.deepEqual((await probe()).cues, live, 'the stage keeps the duration fit');
    const errorCalls = aiCalls.length;
    await sleep(1500);
    assert.equal(aiCalls.filter((c) => JSON.stringify(c.body).includes('Sung line')).length, 1, 'a failed auto sync is not retried by itself: ' + errorCalls);
    aiMode = 'ok';
    await host.locator('#v6RunAiCue').click();
    await host.waitForFunction(() => /^Synced .*: 4 cues from text$/.test(document.getElementById('v6AiCueStatus').textContent));
    const r4 = (n) => Math.round(n / lastLine * 10000) / 10000;
    await stage.waitForFunction((n) => snapshot.lyrics.cues.length === n, 4);
    const aiCues = (await probe()).cues;
    assert.deepEqual([aiCues.slice(0, 3), aiCues[3][1], aiCues[3][0] > 10], [[[0, 0], [5, r4(10)], [10, r4(24)]], 1, true], 'the model\'s [[sec, lineIdx]] reached the stage as [sec, ratio01]');
    const cached = JSON.parse(await host.evaluate(() => localStorage.getItem('aiu_lyric_cues_v1')));
    const npUuid = (await state()).nowPlaying.songUuid;
    assert.ok(Object.keys(cached).some((k) => k.startsWith(npUuid + ':') && JSON.stringify(cached[k].c) === JSON.stringify(aiCues)) && Object.keys(cached).length <= 150, 'cached per track and text: ' + Object.keys(cached));
    const sent = aiCalls.filter((c) => JSON.stringify(c.body).includes('Sung line')).pop();
    assert.deepEqual([sent.path, sent.method, sent.auth, sent.body.model, sent.body.temperature, sent.body.messages.length, sent.body.messages[0].content.length, sent.body.messages[0].content[0].type],
      ['/api/v1/chat/completions', 'POST', 'Bearer ' + OR_KEY, 'google/gemini-2.5-flash', 0, 1, 1, 'text'], 'a Suno track sends numbered lines only, no audio');
    assert.match(sent.body.messages[0].content[0].text, /durationSeconds: \d+\.[\s\S]*\[\[seconds, lineIndex\], \.\.\.\][\s\S]*\n0: \[Intro\]\n1: \n2: Sung line number 1 /);
    assert.ok(aiCalls.every((c) => c.auth === 'Bearer ' + OR_KEY && !JSON.stringify(c.body).includes(OR_KEY)), 'the key travels in the Authorization header only');
    // A cached track is not asked for again, and the key is nowhere but its own setting.
    const callsWhenCached = aiCalls.length;
    await host.locator('#v6Offset').fill('0');
    await sleep(1200);
    assert.equal(aiCalls.filter((c) => JSON.stringify(c.body).includes('Sung line')).length, aiCalls.slice(0, callsWhenCached).filter((c) => JSON.stringify(c.body).includes('Sung line')).length, 'cached cues: no new request');
    const keyHomes = await host.evaluate((k) => Object.keys(localStorage).filter((name) => String(localStorage.getItem(name)).includes(k)), OR_KEY);
    assert.deepEqual(keyHomes, ['aiu_openrouter_key_v1'], 'the key is stored under its own setting only (not in the snapshot, the deck state or the cue cache)');
    assert.ok(!JSON.stringify(await stage.evaluate(() => snapshot)).includes(OR_KEY) && ![...W.kv.m.values()].join('\n').includes(OR_KEY) && !JSON.stringify(acks).includes(OR_KEY), 'no key in the stage snapshot or the Worker store');
    assert.deepEqual(keyLeaks, [], 'no request outside openrouter.ai carried the key');
    await view('queue');
    ok('OpenRouter lyric sync (mocked): error-in-200 reported, cues reach the stage and the cache, 0 key leaks');

    // ---- no errors and no overflow at a phone and a desktop size. The new header controls stay inside the panel in both
    //      toggle states (the OFF label is the longer one) and with a three-digit toss count.
    //      At desktop size a full Active Playlist still leaves the Played / Failed drawer bar on screen.
    await host.locator('#inputSunoUrl').fill(Array.from({ length: 14 }, (_, i) => 'Filler card ' + (i + 1) + ' - @Host').join('\n'));
    await host.locator('#btnFetchAndSubmit').click();
    await host.waitForFunction(() => window.__aiuDeck.getState().tracks.filter((t) => t.status === 'queued').length >= 14);
    const realCount = await tossCount();
    for (const [w, h] of [[412, 915], [1280, 720]]) {
      await host.setViewportSize({ width: w, height: h });
      for (const mode of ['ON', 'OFF']) {
        if ((await host.locator('#btnOnePerUser').textContent()).trim() !== '1-Track Limit: ' + mode) await host.locator('#btnOnePerUser').click();
        assert.equal((await host.locator('#btnOnePerUser').textContent()).trim(), '1-Track Limit: ' + mode);
        // Layout only: the counter is given the width it has late in a long night.
        await host.evaluate((text) => { document.getElementById('hygieneTossCount').textContent = text; }, mode === 'OFF' ? 'Tossed: 128' : realCount);
        await sleep(200);
        const fit = await host.evaluate(() => {
          const sec = document.getElementById('activePlaylistSection').getBoundingClientRect();
          const head = document.getElementById('btnOnePerUser').parentElement.parentElement;
          const boxes = ['countQueued', 'btnOnePerUser', 'hygieneTossCount', 'btnCopyList', 'playlistTotalRuntime'].map((id) => {
            const r = document.getElementById(id).getBoundingClientRect();
            return { id, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
          });
          return { overflow: document.documentElement.scrollWidth - window.innerWidth, left: Math.round(sec.left), right: Math.round(sec.right), headScroll: head.scrollWidth, headClient: head.clientWidth, boxes };
        });
        const at = w + 'x' + h + ' (' + mode + '): ' + JSON.stringify(fit);
        assert.ok(fit.overflow <= 0, 'no horizontal overflow at ' + at);
        assert.ok(fit.headScroll <= fit.headClient, 'the Active Playlist header row does not spill at ' + at);
        for (const b of fit.boxes) {
          assert.ok(b.width > 0 && b.height > 0 && b.left >= fit.left && b.right <= fit.right, '#' + b.id + ' fits inside the Active Playlist panel at ' + at);
        }
        assert.equal(await host.locator('#btnOnePerUser').isVisible() && await host.locator('#hygieneTossCount').isVisible(), true);
        if (w >= 1024) {
          const drawer = await host.evaluate(() => {
            window.scrollTo(0, 0);
            const r = document.querySelector('#historyDrawer > summary').getBoundingClientRect();
            const list = document.getElementById('queueListContainer');
            return { top: Math.round(r.top), bottom: Math.round(r.bottom), viewport: window.innerHeight, listScrolls: list.scrollHeight > list.clientHeight };
          });
          assert.ok(drawer.listScrolls, 'the Active Playlist list is full: ' + JSON.stringify(drawer));
          assert.ok(drawer.top > 0 && drawer.bottom <= drawer.viewport, 'the Played / Failed drawer bar is on screen under a full list at ' + w + 'x' + h + ' (' + mode + '): ' + JSON.stringify(drawer));
        }
      }
      await host.locator('#btnOnePerUser').click(); // back ON
      await host.evaluate((text) => { document.getElementById('hygieneTossCount').textContent = text; }, realCount);
      assert.deepEqual(await toggleState(), ['true', 'on', '1-Track Limit: ON', 'on', true]);
      await host.screenshot({ path: join(SHOTS, 'v6-host-' + w + 'x' + h + '.png'), fullPage: true });
    }
    assert.deepEqual(errors, []);
    ok('no page errors and no overflow at 412x915 and 1280x720');
    console.log('SUMMARY v6 broadcast: ' + passed.length + ' groups passed (screenshots in scratch/)');
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); console.log('FAIL v6 broadcast'); process.exitCode = 1; });
