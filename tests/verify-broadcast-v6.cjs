/* Two-window broadcast check: host deck -> viewer stage -> public playlist.
   Worker traffic is answered by this repo's own worker/src/index.js over an in-memory KV, so the
   pages are tested against the real Worker contract, not a hand-written mock. Suno pages, YouTube
   and artwork are local fixtures. Nothing reaches a live service and no real audio is played.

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
  // ---- Static & repo guard: 0 diffs in tools/discord-link-catcher/ and worker/, sw.js v15, 0 backdrop-filter
  const catcherWorkerDiff = execFileSync('git', ['diff', '4ae3da1', '--', 'tools/discord-link-catcher/', 'worker/'], { cwd: REPO, encoding: 'utf8' });
  const catcherWorkerStatus = execFileSync('git', ['status', '--porcelain', '--', 'tools/discord-link-catcher/', 'worker/'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(catcherWorkerDiff, '', 'tools/discord-link-catcher/ and worker/ must have 0 diffs vs 4ae3da1');
  assert.equal(catcherWorkerStatus, '', 'tools/discord-link-catcher/ and worker/ must have 0 untracked/dirty files');
  assert.match(readFileSync(join(REPO, 'sw.js'), 'utf8'), /const CACHE = 'aiu-deck-shell-v15';/);
  const deckOutsideTw = readFileSync(join(REPO, 'index.html'), 'utf8').replace(/<style id="tailwind-compiled">[\s\S]*?<\/style>/, '');
  assert.doesNotMatch(deckOutsideTw, /backdrop-filter|-webkit-backdrop-filter|backdrop-blur/i);
  ok('0 diffs in tools/discord-link-catcher/ and worker/, sw.js v15, 0 backdrop-filter blur');

  const W = await loadWorker(REPO);
  // CHROME=/path/to/chrome wins; otherwise Playwright's own browser, then the installed Google Chrome.
  const args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-site-isolation-trials', '--disable-features=site-per-process,IsolateOrigins'];
  const chrome = process.env.CHROME && existsSync(process.env.CHROME) ? process.env.CHROME : undefined;
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args })
    .catch(() => chromium.launch({ channel: 'chrome', headless: true, args }));
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const errors = [], calls = [];
    ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)));
    await ctx.route('**/*', async (route) => {
      const req = route.request(), u = new URL(req.url());
      if (u.hostname === '127.0.0.1') return route.continue();
      if (u.hostname.endsWith('workers.dev')) return fulfillFromWorker(route, W, calls, BASE);
      if (u.hostname.includes('youtube.com') && u.pathname.startsWith('/oembed')) return route.fulfill({ status: 200, json: {}, headers: { 'access-control-allow-origin': '*' } });
      if (u.hostname.includes('youtube.com')) return route.fulfill({ contentType: 'text/html', body: '<script>window.commands=[];addEventListener("message",e=>{commands.push(e.data)})</script>' });
      if (/\.(jpe?g|png|webp)$/i.test(u.pathname)) return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
      if (req.resourceType() === 'script' || /\.m?js$/i.test(u.pathname)) return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><p>Provider fixture (test only)</p>' });
    });

    const host = await ctx.newPage();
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
    await host.locator('#cueLink input').fill('https://suno.com/song/' + D);
    await host.locator('#cueLink button').click();
    await host.waitForFunction((d) => window.__aiuDeck.getState().tracks[0].songUuid === d, D);
    assert.equal((await state()).tracks[0].trackType, 'suno');
    assert.equal(await host.locator('#v6CueWrap').isVisible(), true);
    ok('multi-line ingest, title card pre-cue and Link editor (main behaviour kept)');

    // ---- inline edit on a linked row
    const rowB = host.locator('.playlist-row').filter({ hasText: 'Track 2222' }).first();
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
    const intake = await W.call('/inbox/ingest', { items: [{ url: 'https://youtu.be/ingest00001', submittedBy: 'Erin', blurb: 'from discord' }, { url: 'https://suno.com/song/ffffffff-ffff-4fff-8fff-ffffffffffff', submittedBy: 'Erin' }] }, KEY);
    assert.equal(intake.body.accepted.length, 2);
    await host.locator('#v6RefreshInbox').click();
    await host.waitForFunction(() => document.querySelector('#v6InboxList').textContent.includes('A YouTube title'));
    assert.match(await host.locator('#v6InboxList').innerText(), /A YouTube title[\s\S]*Some Channel · Erin[\s\S]*Track ffff/);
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
    await host.locator('#queueListContainer .playlist-row').filter({ hasText: 'YouTube' }).first().locator('button[data-action="swap-up-next"]').click();
    await host.waitForFunction((yt) => window.__aiuDeck.getState().preCue && window.__aiuDeck.getState().preCue.songUuid === 'yt-' + yt, YT);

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

    await host.setViewportSize({ width: 1280, height: 720 });
    await host.screenshot({ path: join(SHOTS, 'v6-host-1280x720.png'), fullPage: true });
    assert.deepEqual(errors, []);
    ok('no page errors');
    console.log('SUMMARY v6 broadcast: ' + passed.length + ' groups passed (screenshots in scratch/)');
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); console.log('FAIL v6 broadcast'); process.exitCode = 1; });
