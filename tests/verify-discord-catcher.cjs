/* Loads the real extension (tools/discord-link-catcher) into Chromium and drives it end to end:
   - Stand-in Discord channel page -> Arm in popup -> new messages -> host deck's Bot Inbox
   - SPA entry from https://discord.com/app -> history.pushState into Voice Channel URL
   - Voice Channel right-side chat drawer outside <main> (chat-messages-<msgId>, data-list-item-id, plain-text URLs)
   - Auto-injection via chrome.scripting.executeScript onto pre-existing Discord & Host Deck tabs after extension reload

   Needs Playwright with its bundled Chromium (extensions do not load in branded Chrome).
     node tests/static-server.mjs 8766 &
     node tests/verify-discord-catcher.cjs            (PORT=8766 is optional) */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const http = require('node:http');
const { join } = require('node:path');
const { loadWorker, KEY } = require('./lib-worker-fixture.cjs');

const REPO = join(__dirname, '..');
const EXT = join(REPO, 'tools/discord-link-catcher');
const PORT = Number(process.env.PORT) || 8766;
const BASE = 'http://127.0.0.1:' + PORT + '/aiu-dj-player/';
const G = '111111111111111111', CH = '222222222222222222', OTHER = '333333333333333333';
const VOICE_CH = '9833219561414721567'; // ends with ...33219561414721567 (AFTER PARTY / VIBE LOUNGE)
const CHANNEL = 'https://discord.com/channels/' + G + '/' + CH;
const VOICE_URL = 'https://discord.com/channels/' + G + '/' + VOICE_CH + '?voice=1#side-chat';
const song = (n) => 'https://suno.com/song/' + String(n).repeat(8) + '-' + String(n).repeat(4) + '-4' + String(n).repeat(3) + '-8' + String(n).repeat(3) + '-' + String(n).repeat(12);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Timer polling: a tab that is not in front gets no animation frames, so the default would stall.
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { polling: 200, timeout: 15000 }).catch(async (e) => {
  const seen = await page.evaluate(() => (document.querySelector('#state') || document.querySelector('#v6InboxList') || document.body).innerText).catch(() => '?');
  throw new Error(e.message.split('\n')[0] + ' | waiting for: ' + String(fn).slice(0, 120) + ' | page shows: ' + seen);
});
const passed = [];
const ok = (name) => { passed.push(name); console.log('PASS ' + name); };

const row = (id, channel, author, body) => '<li id="chat-messages-' + channel + '-' + id + '"><div>' +
  (author ? '<h3><span id="message-username-' + id + '">' + author + '</span></h3>' : '') +
  '<div id="message-content-' + id + '">' + body + '</div><div id="message-accessories-' + id + '"></div></div></li>';
const link = (href) => '<a href="' + href + '">' + href + '</a>';
const discordPage = (channel) => '<!doctype html><title>Discord fixture</title><link rel="icon" href="data:,"><main><ol data-list-id="chat-messages">' +
  row('1000000000000000001', channel, 'OldUser', 'posted before arming ' + link(song(9))) +
  row('1000000000000000002', channel, 'OldUser', 'just chatting') + '</ol></main>';

// Voice Channel layout: <main> has only voice stage tiles (no chat list), while a sibling right-hand
// chat drawer outside <main> uses chat-messages-<msgId> and data-list-item-id patterns.
const voiceStageAndDrawerPage = (voiceChan, holdIdle) => '<!doctype html><title>AFTER PARTY / VIBE LOUNGE</title><link rel="icon" href="data:,">' +
  (holdIdle ? '<img src="/__hold_idle__" alt="">' : '') +
  '<div id="app-mount"><main class="voiceStage"><h2>AFTER PARTY / VIBE LOUNGE</h2><div class="tiles">Voice tiles only</div></main>' +
  '<aside class="chatLayerWrapper" aria-label="Voice chat drawer"><ol data-list-id="chat-messages">' +
  '<li id="chat-messages-2000000000000000001"><div data-list-item-id="chat-messages___' + voiceChan + '-2000000000000000001">' +
    '<h3><span class="username_drawer">PriorGuest</span></h3>' +
    '<div class="messageContent_drawer">old link https://suno.com/s/OldPreArm1</div></div></li>' +
  '</ol></aside></div>';

(async () => {
  const W = await loadWorker(REPO);
  // The extension's background script cannot be intercepted, so the Worker is also reachable here.
  const shim = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const init = { method: req.method, headers: req.headers };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) init.body = Buffer.concat(chunks);
    const out = await W.worker.fetch(new Request('http://127.0.0.1' + req.url, init), W.env, {});
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise((r) => shim.listen(0, '127.0.0.1', r));
  const WORKER = 'http://127.0.0.1:' + shim.address().port;

  const ctx = await chromium.launchPersistentContext('', {
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chromium' }), headless: true, viewport: { width: 1280, height: 800 },
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions-except=' + EXT, '--load-extension=' + EXT]
  });
  try {
    const discordRequests = [], errors = [], heldRoutes = [];
    let holdDeckAsset = false;
    const releaseHeldRoutes = () => {
      holdDeckAsset = false;
      while (heldRoutes.length) {
        const r = heldRoutes.shift();
        if (r.request().resourceType() === 'script') { r.fulfill({ status: 200, contentType: 'text/javascript', body: '' }).catch(() => {}); continue; }
        r.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64') }).catch(() => {});
      }
    };
    await ctx.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/__hold_idle__' || (holdDeckAsset && (u.pathname.endsWith('/eclipse.webp') || u.pathname.endsWith('/castle-ice.webp')))) {
        heldRoutes.push(route);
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
      // the extension's own pages and scripts, and the local deck, load for real
      if (u.protocol === 'chrome-extension:' || u.hostname === '127.0.0.1') return route.continue();
      if (u.hostname === 'discord.com' || u.hostname.endsWith('.discord.com')) {
        discordRequests.push(route.request().method() + ' ' + u.hostname + u.pathname);
        if (u.pathname.includes(VOICE_CH) || u.pathname === '/app') {
          return route.fulfill({ contentType: 'text/html', body: voiceStageAndDrawerPage(VOICE_CH, u.searchParams.get('hold_idle') === '1') });
        }
        const m = u.pathname.match(/^\/channels\/\d+\/(\d+)/);
        return route.fulfill({ contentType: 'text/html', body: discordPage(m ? m[1] : CH) });
      }
      if (u.hostname.endsWith('workers.dev')) return route.fulfill({ status: 200, json: { ok: false, error: 'offline_in_test' }, headers: { 'access-control-allow-origin': '*' } });
      if (/\.(jpe?g|png|webp)$/i.test(u.pathname)) return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64') });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}', headers: { 'access-control-allow-origin': '*' } });
    });
    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent('serviceworker');
    const extId = sw.url().split('/')[2];

    const openDeck = async () => {
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push(e.message));
      await p.goto(BASE);
      await until(p, () => !!window.__aiuDeck);
      // Real Chrome (MV3): #v6InboxList is only laid out on the Bot Inbox tab, and innerText of a hidden list is empty.
      const inboxTab = p.locator('[data-view=inbox]');
      await inboxTab.waitFor({ state: 'visible', timeout: 15000 });
      await inboxTab.click();
      return p;
    };
    let deck = await openDeck();
    const inbox = () => deck.locator('#v6InboxList').innerText();

    const discord = await ctx.newPage();
    discord.on('pageerror', (e) => errors.push(e.message));
    const post = (id, author, body, channel) => discord.evaluate(([html]) => { document.querySelector('ol').insertAdjacentHTML('beforeend', html); }, [row(id, channel || CH, author, body)]);

    // ---- a direct-message page can never be armed, and popup surfaces exact URL + reason
    await discord.goto('https://discord.com/channels/@me');
    const tabId = await sw.evaluate(async () => {
      for (const t of await chrome.tabs.query({})) {
        if (t.url && t.url.startsWith('https://discord.com/')) return t.id;
      }
      return null;
    });
    assert.ok(tabId, 'located the discord.com tab');
    let popup = await ctx.newPage();
    popup.on('pageerror', (e) => errors.push(e.message));
    await popup.goto('chrome-extension://' + extId + '/popup.html?tab=' + tabId);
    await until(popup, () => document.querySelector('#state').textContent === 'Not a server channel');
    assert.match(await popup.locator('#hint').textContent(), /https:\/\/discord\.com\/channels\/@me.*Direct messages/);
    assert.equal(await popup.locator('#arm').isDisabled(), true);
    ok('direct-message page: not armable and surfaces URL + reason');

    // ---- one exact server channel: nothing happens until Arm
    await discord.goto(CHANNEL);
    await until(popup, () => document.querySelector('#state').textContent === 'Ready · not armed');
    await post('1000000000000000003', 'Early', 'not armed yet ' + link(song(8)));
    await sleep(700);
    assert.doesNotMatch(await inbox(), /Early/);
    await popup.locator('#arm').click();
    await until(popup, () => /^ARMED/.test(document.querySelector('#state').textContent));
    ok('idle until Arm is pressed');

    // ---- only new messages in the armed channel, each link once
    await post('1000000000000000000', 'History', 'older message scrolled into view ' + link(song(7)));
    await post('1000000000000000010', 'Repost', 'link that was on screen at Arm time ' + link(song(9)));
    await post('1000000000000000011', 'Alice\u202E', 'my new one! ' + link(song(1) + '?sh=abc') + ' enjoy ' + link('https://example.com/other'));
    // v6.1.3: the deck's 1-Track Limit is ON by default. Alice's first link waits in the Bot Inbox; her follow-up link
    // (a message without a name header, so the same author) is relayed by the extension and tossed by the deck.
    // The first link is given time to land so the order of the two relays is fixed.
    await until(deck, () => document.querySelectorAll('#v6InboxList .v6-inbox-row').length === 1);
    assert.equal((await deck.locator('#hygieneTossCount').textContent()).trim(), 'Tossed: 0');
    await post('1000000000000000012', '', link('https://youtu.be/dQw4w9WgXcQ?si=x') + ' and a playlist ' + link('https://suno.com/playlist/55555555-5555-4555-8555-555555555555'));
    await post('1000000000000000013', 'Carol', 'same song again ' + link(song(1)));
    await post('1000000000000000014', 'Elsewhere', 'other channel ' + link(song(6)), OTHER);
    await until(deck, () => document.querySelector('#hygieneTossCount').textContent.trim() === 'Tossed: 1');
    await sleep(600);
    const text = await inbox();
    assert.equal(await deck.locator('#v6InboxList .v6-inbox-row').count(), 1, text);
    assert.match(text, /Suno song · 11111111\nAlice · Discord · this PC only\n“my new one! enjoy”/);
    assert.match(await deck.locator('#v6InboxStatus').textContent(), /^Tossed extra link from Alice \(YouTube · dQw4w9WgXcQ\): 1-Track Limit/, 'a follow-up message without a name header belongs to the same author');
    assert.equal((await deck.locator('#hygieneTossCount').textContent()).trim(), 'Tossed: 1', 'only the follow-up was tossed: the repost of a link already seen is never relayed');
    assert.doesNotMatch(text, /History|Repost|Carol|Elsewhere|Early|OldUser|55555555|dQw4w9WgXcQ/);
    // The popup re-reads its count every 1.5 s: both of Alice's links were passed on by the extension, and only those two.
    await until(popup, () => /ARMED · 2 link/.test(document.querySelector('#state').textContent));
    ok('captures only new messages of the armed channel, once per link, into the deck Bot Inbox; a second link from the same author is tossed (1-Track Limit)');

    // ---- read-only: the Discord tab made no request of its own, and nothing reached the Worker
    assert.deepEqual([...new Set(discordRequests)], ['GET discord.com/channels/@me', 'GET discord.com/channels/' + G + '/' + CH]);
    assert.equal(W.ops.put, 0, 'no Worker write');
    ok('no network activity from the Discord tab, no Worker writes');

    // ---- approving in the deck uses the captured name
    await deck.locator('[data-view=inbox]').click();
    await deck.locator('.v6-inbox-row').filter({ hasText: 'Suno song' }).getByRole('button', { name: 'Approve' }).click();
    await until(deck, () => window.__aiuDeck.getState().tracks.length === 1);
    const added = await deck.evaluate(() => window.__aiuDeck.getState().tracks[0]);
    assert.deepEqual([added.songUuid, added.submittedBy, added.blurb], ['11111111-1111-4111-8111-111111111111', 'Alice', 'my new one! enjoy']);
    ok('approve adds the track with the Discord name');

    // ---- leaving the channel (Discord changes channel without a page load) disarms
    await discord.evaluate((p) => history.pushState({}, '', p), '/channels/' + G + '/' + OTHER);
    await until(popup, () => document.querySelector('#state').textContent === 'Ready · not armed');
    await post('1000000000000000020', 'AfterLeave', link(song(5)), OTHER);
    await post('1000000000000000021', 'AfterLeave', link(song(4)));
    await sleep(900);
    assert.doesNotMatch(await inbox(), /AfterLeave/);
    ok('leaving the armed channel disarms');

    // ---- SPA boot from https://discord.com/app -> pushState to Voice Channel + pre-existing tab auto-inject
    // Open Discord via /app (exact fresh-tab SPA entry) and pushState to Voice Channel AFTER PARTY/VIBE LOUNGE
    await discord.goto('https://discord.com/app');
    await discord.evaluate((p) => history.pushState({}, '', p), '/channels/' + G + '/' + VOICE_CH + '?voice=1#side-chat');
    await until(popup, () => document.querySelector('#state').textContent === 'Ready · not armed');
    assert.equal(await popup.locator('#arm').isDisabled(), false, 'SPA-routed voice channel from /app is armable immediately');
    ok('SPA boot from /app into voice channel URL is recognized without reload');

    // Now open BOTH a Discord Voice Channel tab (on ptb.discord.com with 3rd segment + query + hash)
    // AND a fresh Host Deck tab where declarative document_idle content scripts have NOT injected yet
    // (exact state of pre-existing tabs / slow-loading Discord voice tabs where tabs.sendMessage fails).
    await popup.close();
    // The first deck tab registered sw.js: with it still active, the next deck load would be answered by
    // the service worker and never pass through the held routes.
    await deck.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return;
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    });
    await deck.close();
    holdDeckAsset = true;
    deck = await ctx.newPage();
    deck.on('pageerror', (e) => errors.push(e.message));
    // 'commit': DOMContentLoaded is held back (see ctx.route), so the deck's scripts have run but it has not booted.
    await deck.goto(BASE + '?preexisting=1', { waitUntil: 'commit' });
    await until(deck, () => !!window.__aiuDeck);
    // Once the held routes are released and the deck has booted: the Bot Inbox view and 1-Track Limit OFF.
    const bootHeldDeck = async () => {
      // Same as openDeck(): show the Bot Inbox tab so #v6InboxList innerText keeps its line breaks.
      await deck.locator('[data-view=inbox]').waitFor({ state: 'visible', timeout: 15000 });
      await deck.locator('[data-view=inbox]').click();
      // 1-Track Limit OFF from here on: the voice-drawer check below needs both links of one author to reach the Bot Inbox.
      await until(deck, () => {
        const b = document.getElementById('btnOnePerUser');
        if (b.getAttribute('aria-pressed') === 'true') b.click();
        return b.getAttribute('aria-pressed') === 'false';
      });
      assert.deepEqual(await deck.evaluate(() => [document.getElementById('btnOnePerUser').getAttribute('aria-pressed'), document.getElementById('btnOnePerUser').textContent.trim(), localStorage.getItem('aiu_hygiene_one_per_user_v1')]),
        ['false', '1-Track Limit: OFF', 'off']);
    };

    const preVoiceUrl = 'https://ptb.discord.com/channels/' + G + '/' + VOICE_CH + '/threads?voice=1&hold_idle=1#side-chat';
    await discord.goto(preVoiceUrl, { waitUntil: 'domcontentloaded' });
    await until(discord, () => !!document.querySelector('aside ol[data-list-id="chat-messages"]'));

    // Prove that BEFORE opening popup / Arm, neither tab has an injected content script listener!
    const preCheck = await sw.evaluate(async (vUrl) => {
      const tabs = await chrome.tabs.query({});
      const dTab = tabs.find((t) => (t.url || t.pendingUrl || '').includes('ptb.discord.com'));
      const hTab = tabs.find((t) => (t.url || t.pendingUrl || '').includes('preexisting=1'));
      let discordPing = 'injected', deckPing = 'injected';
      try { await chrome.tabs.sendMessage(dTab.id, { type: 'AIU_STATUS' }); } catch (e) { discordPing = 'uninjected'; }
      try { await chrome.tabs.sendMessage(hTab.id, { type: 'AIU_DECK_PING' }); } catch (e) { deckPing = 'uninjected'; }
      return { discordTabId: dTab.id, deckTabId: hTab.id, discordPing, deckPing };
    }, preVoiceUrl);
    assert.equal(preCheck.discordPing, 'uninjected', 'Discord tab starts with no content script listener');
    assert.equal(preCheck.deckPing, 'uninjected', 'Host Deck tab starts with no content script listener (readyState ' + await deck.evaluate(() => document.readyState) + ', held routes ' + heldRoutes.length + ')');
    assert.equal(await deck.evaluate(() => document.readyState), 'loading', 'the deck tab is still before DOMContentLoaded');

    // Open popup on the uninjected Discord voice-channel tab WITHOUT reloading discord or deck tabs:
    // popup.js catches tabs.sendMessage failure and auto-injects core.js + content-discord.js via chrome.scripting.executeScript!
    popup = await ctx.newPage();
    popup.on('pageerror', (e) => errors.push(e.message));
    await popup.goto('chrome-extension://' + extId + '/popup.html?tab=' + preCheck.discordTabId);
    await until(popup, () => document.querySelector('#state').textContent === 'Ready · not armed');
    assert.equal(await popup.locator('#arm').isDisabled(), false, 'auto-injected content-discord.js on uninjected tab');
    // Pressing Arm also auto-injects content-deck.js into the uninjected Host Deck tab!
    await popup.locator('#arm').click();
    await until(popup, () => /^ARMED/.test(document.querySelector('#state').textContent));
    // Arm asked for content-deck.js in the deck tab (chrome.scripting.executeScript also waits for document
    // idle, so it lands once the tab is released). Release held assets so declarative document_idle fires
    // too — verifying idempotency (zero duplicate listeners), with no reload of either tab!
    releaseHeldRoutes();
    await bootHeldDeck();
    for (let i = 0; i < 50; i++) {
      const ping = await sw.evaluate(async (id) => { try { await chrome.tabs.sendMessage(id, { type: 'AIU_DECK_PING' }); return 'injected'; } catch (e) { return 'uninjected'; } }, preCheck.deckTabId);
      if (ping === 'injected') break;
      assert.ok(i < 49, 'content-deck.js reaches the pre-existing Host Deck tab without a reload');
      await sleep(100);
    }
    await sleep(300);

    // Post into the Voice Channel right-side chat drawer (outside <main>) using data-list-item-id, chat-messages-<msgId>, and plain-text Suno/YouTube links
    await discord.evaluate(() => {
      const ol = document.querySelector('aside ol[data-list-id="chat-messages"]');
      // Older snowflake <= baseline (2000000000000000001) must be ignored
      ol.insertAdjacentHTML('beforeend',
        '<li><div data-list-item-id="chat-messages___2000000000000000000"><span class="username_drawer">OldVoice</span>' +
        '<div class="messageContent_drawer">https://suno.com/s/OldIgnored99</div></div></li>'
      );
      // Pre-arm link reposted in a new message must also be ignored
      ol.insertAdjacentHTML('beforeend',
        '<li id="chat-messages-2000000000000000005"><div class="messageContent_drawer">https://suno.com/s/OldPreArm1</div></li>'
      );
      // New voice-drawer message #1: data-list-item-id without outer li id, plain-text suno.ai link (no <a> tag!) + BiDi override
      ol.insertAdjacentHTML('beforeend',
        '<li><div data-list-item-id="chat-messages___chat-messages-2000000000000000010">' +
        '<h3><span class="username_drawer">VibeHost\u202E</span></h3>' +
        '<div class="messageContent_drawer">vibe lounge drop &lt;https://suno.ai/s/VibeDrop77&gt;!</div></div></li>'
      );
      // New voice-drawer message #2: follow-up by same author (no username header) with music.youtube.com link in div#chat-messages-<msgId>
      ol.insertAdjacentHTML('beforeend',
        '<li><div id="chat-messages-2000000000000000011">' +
        '<div class="messageContent_drawer">and afterparty video https://music.youtube.com/watch?v=Zz99Yy88Xx7</div></div></li>'
      );
    });
    // Both links must arrive in the pre-existing Host Deck tab (auto-injected content-deck.js without reloading deck!)
    await until(deck, () => {
      const t = document.querySelector('#v6InboxList').innerText;
      return t.includes('VibeDrop77') && t.includes('Zz99Yy88Xx7');
    });
    const voiceInbox = await inbox();
    assert.match(voiceInbox, /Suno link · VibeDrop77\nVibeHost · Discord · this PC only\n“vibe lounge drop”/);
    assert.match(voiceInbox, /YouTube · Zz99Yy88Xx7\nVibeHost · Discord · this PC only\n“and afterparty video”/);
    assert.doesNotMatch(voiceInbox, /OldVoice|OldIgnored99|OldPreArm1/);
    ok('auto-injects pre-existing Discord + Host Deck tabs and captures Voice Channel side-drawer links');

    // ---- v6.1.0 SoundCloud in the voice drawer: a canonical track link (anchor, tracking parameters) and an
    // on.soundcloud.com short link (plain text) are captured; a /sets/ link and a site page are ignored.
    await discord.evaluate(() => {
      const ol = document.querySelector('aside ol[data-list-id="chat-messages"]');
      ol.insertAdjacentHTML('beforeend',
        '<li><div data-list-item-id="chat-messages___chat-messages-2000000000000000020">' +
        '<h3><span class="username_drawer">CloudHost</span></h3>' +
        '<div class="messageContent_drawer">cloud drop <a href="https://m.soundcloud.com/Forss/Flickermood?si=abc&amp;utm_source=clipboard">soundcloud.com/forss/flickermood</a>' +
        ' and a set https://soundcloud.com/forss/sets/soulhack plus https://soundcloud.com/discover</div></div></li>'
      );
      ol.insertAdjacentHTML('beforeend',
        '<li><div id="chat-messages-2000000000000000021">' +
        '<div class="messageContent_drawer">short one https://on.soundcloud.com/VoiceSc01</div></div></li>'
      );
    });
    await until(deck, () => {
      const t = document.querySelector('#v6InboxList').innerText;
      return t.includes('Flickermood') && t.includes('VoiceSc01');
    });
    await sleep(500);
    const cloudInbox = await inbox();
    assert.match(cloudInbox, /Flickermood\nCloudHost · Discord · this PC only\n“cloud drop soundcloud\.com\/forss\/flickermood and a set plus”/);
    assert.match(cloudInbox, /SoundCloud link · VoiceSc01\nCloudHost · Discord · this PC only\n“short one”/);
    assert.doesNotMatch(cloudInbox, /soulhack|Soulhack|Discover/);
    assert.deepEqual(await deck.evaluate(() => JSON.parse(localStorage.getItem('aiu_discord_captures_v1')).filter((c) => /soundcloud/.test(c.url)).map((c) => [c.url, c.songUuid])),
      [['https://soundcloud.com/forss/flickermood', 'sc-forss/flickermood'], ['https://on.soundcloud.com/VoiceSc01', 'scshort-VoiceSc01']]);
    ok('voice drawer: canonical SoundCloud track link + on.soundcloud.com short link reach the Bot Inbox; /sets/ and site pages ignored');

    // ---- no deck tab open and no key: held, then delivered when the deck opens
    await deck.close();
    await discord.evaluate(([s3]) => {
      const ol = document.querySelector('aside ol[data-list-id="chat-messages"]');
      ol.insertAdjacentHTML('beforeend',
        '<li id="chat-messages-2000000000000000030"><h3><span id="message-username-2000000000000000030">Held</span></h3>' +
        '<div id="message-content-2000000000000000030">while the deck was closed <a href="' + s3 + '">' + s3 + '</a></div></li>'
      );
    }, [song(3)]);
    await until(popup, () => /1 waiting for a deck tab/.test(document.querySelector('#stats').textContent));
    deck = await openDeck();
    await until(deck, () => document.querySelector('#v6InboxList').textContent.includes('Held'));
    assert.match(await inbox(), /Suno song · 33333333\nHeld · Discord · this PC only/);
    assert.match(await inbox(), /YouTube · Zz99Yy88Xx7/, 'captures not yet approved survive a deck reload');
    assert.equal(await deck.locator('#btnOnePerUser').getAttribute('aria-pressed'), 'false', 'the 1-Track Limit choice survives a deck reload');
    ok('held while no deck tab is open, delivered when it opens');

    // ---- optional: with a host key and no deck tab, the link goes to the Worker inbox
    await deck.close();
    await popup.locator('summary').click();
    await popup.locator('#workerUrl').fill(WORKER);
    await popup.locator('#hostKey').fill(KEY);
    await popup.locator('#save').click();
    await until(popup, () => /Saved/.test(document.querySelector('#saved').textContent));
    assert.equal(await popup.locator('#hostKey').inputValue(), '', 'the key is not left in the form');
    await discord.evaluate(() => {
      const ol = document.querySelector('aside ol[data-list-id="chat-messages"]');
      ol.insertAdjacentHTML('beforeend',
        '<li id="chat-messages-2000000000000000040"><h3><span id="message-username-2000000000000000040">ViaWorker</span></h3>' +
        '<div id="message-content-2000000000000000040">deck is closed https://www.youtube.com/watch?v=abcdefghijk</div></li>'
      );
    });
    for (let i = 0; i < 40 && ![...W.kv.m.keys()].some((k) => k.startsWith('sub:')); i++) await sleep(250);
    const subs = [...W.kv.m.keys()].filter((k) => k.startsWith('sub:'));
    assert.equal(subs.length, 1);
    const record = JSON.parse(W.kv.value(subs[0]));
    assert.deepEqual([record.songUuid, record.submittedBy, record.blurb, record.source, record.title], ['yt-abcdefghijk', 'ViaWorker', 'deck is closed', 'ingest', 'A YouTube title']);
    await until(popup, () => /1 to Worker/.test(document.querySelector('#stats').textContent));
    ok('host-key fallback posts to /inbox/ingest');

    // ---- v6.1.0: a SoundCloud track link takes the same route; the set next to it is never sent
    W.scTracks.set('/forss/worker-cut', { title: 'Worker Cut by Forss', author_name: 'Forss' });
    await discord.evaluate(() => {
      const ol = document.querySelector('aside ol[data-list-id="chat-messages"]');
      ol.insertAdjacentHTML('beforeend',
        '<li id="chat-messages-2000000000000000050"><h3><span id="message-username-2000000000000000050">CloudViaWorker</span></h3>' +
        '<div id="message-content-2000000000000000050">deck still closed https://soundcloud.com/Forss/Worker-Cut?si=zz and https://soundcloud.com/forss/sets/soulhack</div></li>'
      );
    });
    for (let i = 0; i < 40 && [...W.kv.m.keys()].filter((k) => k.startsWith('sub:')).length < 2; i++) await sleep(250);
    await sleep(500);
    const cloudSubs = [...W.kv.m.keys()].filter((k) => k.startsWith('sub:') && !subs.includes(k));
    assert.equal(cloudSubs.length, 1, 'one SoundCloud track stored, the set is not');
    const cloudRecord = JSON.parse(W.kv.value(cloudSubs[0]));
    assert.deepEqual([cloudRecord.songUuid, cloudRecord.trackType, cloudRecord.originalUrl, cloudRecord.submittedBy, cloudRecord.blurb, cloudRecord.source, cloudRecord.title, cloudRecord.artist],
      ['sc-forss/worker-cut', 'soundcloud', 'https://soundcloud.com/forss/worker-cut', 'CloudViaWorker', 'deck still closed and', 'ingest', 'Worker Cut', 'Forss']);
    await until(popup, () => /2 to Worker/.test(document.querySelector('#stats').textContent));
    ok('host-key fallback posts a SoundCloud track to /inbox/ingest; /sets/ is not relayed');

    assert.deepEqual(errors, []);
    ok('no page errors');
    console.log('SUMMARY discord catcher: ' + passed.length + ' groups passed');
  } finally {
    await ctx.close();
    shim.close();
  }
})().catch((e) => { console.error(e); console.log('FAIL discord catcher'); process.exitCode = 1; });
