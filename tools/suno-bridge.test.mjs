// Unit, static-security and simulated-service-worker tests for tools/suno-playlist-bridge (v6.1.2, deck contract v15).
// Run: node --test tools/suno-bridge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const Core = require('./suno-playlist-bridge/core.js');
const dir = new URL('./suno-playlist-bridge/', import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), 'utf8');

const PL = '55555555-5555-4555-8555-555555555555';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const TITLE = 'AI: UNDERGROUND — Live Set (2026-12-30)';
const TOKEN = 'unit-clerk-bearer-jwt-v612';
const clip = (n) => 'c0000000-0000-4000-8000-' + String(n).padStart(12, '0');
const plId = (n) => 'f0000000-0000-4000-8000-' + String(n).padStart(12, '0');

test('parsePlaylistId accepts bare UUIDs and suno.com/playlist/<uuid> links and rejects song/YouTube/malformed inputs', () => {
  assert.equal(Core.parsePlaylistId(PL.toUpperCase()), PL);
  assert.equal(Core.parsePlaylistId('  https://suno.com/playlist/' + PL.toUpperCase() + '?sh=abc#top '), PL);
  assert.equal(Core.parsePlaylistId('https://www.suno.com/playlist/' + PL + '/'), PL);
  assert.equal(Core.parsePlaylistId('suno.com/playlist/' + PL), PL);
  assert.equal(Core.parsePlaylistId('https://app.suno.ai/playlist/' + PL), PL);

  for (const bad of [
    '',
    '   ',
    'https://suno.com/song/' + A,
    'https://suno.com/embed/' + A,
    'https://suno.com/s/AbCd1234',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://suno.com.evil.test/playlist/' + PL,
    'javascript:alert(1)',
    'not-a-uuid'
  ]) {
    assert.equal(Core.parsePlaylistId(bad), null, 'must reject: ' + bad);
  }
  assert.equal(Core.playlistUrl(PL), 'https://suno.com/playlist/' + PL);
});

test('normalizeClipIds keeps only valid 36-char lowercase Suno UUIDs in exact order, skipping yt-*, file-*, short-*, and duplicates', () => {
  assert.deepEqual(
    Core.normalizeClipIds([
      A.toUpperCase(),
      'yt-dQw4w9WgXcQ',
      'file-trk_123',
      'short-AbCd1234',
      'placeholder-1',
      B,
      A,
      null,
      ''
    ]),
    [A, B]
  );
});

test('makeBrowserToken and cleanDeviceId match verified 2026 Suno header formats', () => {
  const raw = Core.makeBrowserToken(1798660000000);
  const outer = JSON.parse(raw);
  assert.equal(typeof outer.token, 'string');
  const inner = JSON.parse(Buffer.from(outer.token, 'base64').toString('utf8'));
  assert.deepEqual(inner, { timestamp: 1798660000000 });

  assert.equal(Core.cleanDeviceId('"%22dev-abc-123%22"'), 'dev-abc-123');
  assert.equal(Core.cleanDeviceId('"a1b2c3d4-e5f6"'), 'a1b2c3d4-e5f6');
  assert.equal(Core.cleanDeviceId('bad;drop=1'), 'baddrop1');
});

test('tab URL matchers identify interactive suno.com tabs and AIU Host Deck tabs while excluding embeds and API subdomains', () => {
  assert.equal(Core.isSunoTabUrl('https://suno.com/'), true);
  assert.equal(Core.isSunoTabUrl('https://suno.com/create'), true);
  assert.equal(Core.isSunoTabUrl('https://www.suno.com/playlist/' + PL), true);
  assert.equal(Core.isSunoTabUrl('https://suno.com/embed/' + A), false, 'embed iframe is not a user app tab');
  assert.equal(Core.isSunoTabUrl('https://studio-api.prod.suno.com/api/playlist/me'), false);
  assert.equal(Core.isSunoTabUrl('https://auth.suno.com/v1/client'), false);
  assert.equal(Core.isSunoTabUrl('http://suno.com/'), false);

  assert.equal(Core.isDeckTabUrl('https://musicman12091.github.io/aiu-dj-player/'), true);
  assert.equal(Core.isDeckTabUrl('https://musicman12091.github.io/aiu-zur-visualizer/'), false);
  assert.equal(Core.isDeckTabUrl('http://127.0.0.1:8766/aiu-dj-player/'), true);
  assert.equal(Core.isDeckTabUrl('http://localhost:8765/'), true);
});

test('v15 contract: untagged pre-v15 dumps are rejected; v15 requests default the Vault Shield ON', () => {
  assert.equal(Core.SCHEMA_VERSION, 15);
  assert.equal(Core.PARTY_PLAYLIST_VERSION, 'v15');
  const dump = Array.from({ length: 200 }, (_, i) => clip(i + 1));

  // The cached-v12 shape: no schemaVersion at all.
  const stale = Core.sanitizeSyncRequest({ requestId: 'r1', showTitle: TITLE, playlistId: null, sunoClipIds: dump, mode: 'manual' });
  assert.equal(stale.errorCode, 'stale_deck');
  assert.match(stale.error, /reopen/i);
  assert.equal(stale.clipIds, undefined, 'a rejected dump carries no clips forward');
  for (const v of [14, '15', 16, null, undefined, 15.5]) {
    assert.equal(Core.sanitizeSyncRequest({ schemaVersion: v, sunoClipIds: [A] }).errorCode, 'stale_deck', 'schemaVersion ' + String(v));
  }
  // Both tags are needed: the message tag AND <html data-party-playlist-version="v15">.
  assert.equal(Core.isCurrentDeckMessage({ schemaVersion: 15 }, 'v15'), true);
  assert.equal(Core.isCurrentDeckMessage({ schemaVersion: 15 }, ''), false);
  assert.equal(Core.isCurrentDeckMessage({ schemaVersion: 15 }, 'v14'), false);
  assert.equal(Core.isCurrentDeckMessage({}, 'v15'), false);
  assert.equal(Core.isCurrentDeckMessage(null, 'v15'), false);

  const ok = Core.sanitizeSyncRequest({ schemaVersion: 15, requestId: 'suno_1_abc', showTitle: TITLE, playlistId: null, sunoClipIds: [B, A], allSunoClipIds: [C, B, A] });
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.clipIds, [B, A]);
  assert.deepEqual(ok.allClipIds, [C, B, A]);
  assert.equal(ok.publicOnly, true, 'Vault Shield default ON');
  assert.equal(ok.autoCreated, false);
  assert.equal(Core.sanitizeSyncRequest({ schemaVersion: 15, sunoClipIds: [A], publicOnly: false }).publicOnly, false);
  for (const v of [undefined, null, 0, '', 'false', true]) {
    assert.equal(Core.sanitizeSyncRequest({ schemaVersion: 15, sunoClipIds: [A], publicOnly: v }).publicOnly, true, 'only a literal false turns the shield off');
  }
  // allClipIds that does not cover the request is ignored.
  assert.deepEqual(Core.sanitizeSyncRequest({ schemaVersion: 15, sunoClipIds: [A, B], allSunoClipIds: [C] }).allClipIds, [A, B]);
  assert.equal(Core.sanitizeSyncRequest({ schemaVersion: 15, playlistId: 'https://suno.com/song/' + A, sunoClipIds: [A] }).errorCode, 'invalid_playlist');
  assert.equal(Core.sanitizeSyncRequest({ schemaVersion: 15, requestId: 'a b/c<script>', sunoClipIds: [A] }).requestId, 'abcscript');
});

test('Vault Shield verdicts: trashed always dropped, unpublished dropped unless publicOnly === false, exact index order kept', () => {
  const pub = { status: 200, found: true, isPublic: true, isTrashed: false };
  const priv = { status: 200, found: true, isPublic: false, isTrashed: false };
  const trash = { status: 200, found: true, isPublic: true, isTrashed: true };
  assert.equal(Core.classifyClipLookup(pub, true), 'keep');
  assert.equal(Core.classifyClipLookup(pub, undefined), 'keep');
  assert.equal(Core.classifyClipLookup(priv, true), 'unpublished');
  assert.equal(Core.classifyClipLookup(priv, undefined), 'unpublished', 'shield is ON unless publicOnly === false');
  assert.equal(Core.classifyClipLookup(priv, false), 'keep');
  assert.equal(Core.classifyClipLookup(trash, true), 'trashed');
  assert.equal(Core.classifyClipLookup(trash, false), 'trashed');
  // is_public must be exactly true: a clip with no flag is not confirmed public.
  assert.equal(Core.classifyClipLookup({ status: 200, found: true, isTrashed: false }, true), 'unpublished');
  // A clip the signed-in user cannot see (someone else's unpublished song) or that failed to load.
  assert.equal(Core.classifyClipLookup({ status: 404, found: false }, true), 'unpublished');
  assert.equal(Core.classifyClipLookup({ status: 403, found: false }, true), 'unpublished');
  assert.equal(Core.classifyClipLookup({ status: 500, found: false }, true), 'unverified');
  assert.equal(Core.classifyClipLookup({ status: 0, found: false }, true), 'unverified');
  assert.equal(Core.classifyClipLookup(null, true), 'unverified');
  assert.equal(Core.classifyClipLookup({ status: 404, found: false }, false), 'unavailable');
  assert.equal(Core.classifyClipLookup({ status: 500, found: false }, false), 'keep');

  const ids = [clip(1), clip(2), clip(3), clip(4), clip(5), clip(6)];
  const rows = [
    Object.assign({ id: clip(1) }, pub),   // owned, public
    Object.assign({ id: clip(2) }, priv),  // owned, unpublished WIP
    Object.assign({ id: clip(3) }, pub),   // guest, public
    Object.assign({ id: clip(4) }, trash),
    { id: clip(5), status: 404, found: false },
    Object.assign({ id: clip(6) }, pub)
  ];
  const on = Core.applyVaultShield(ids, rows, true);
  assert.deepEqual(on.keep, [clip(1), clip(3), clip(6)], 'kept clips stay in input order');
  assert.deepEqual(on.skippedUnpublished, [clip(2), clip(5)]);
  assert.deepEqual(on.skippedTrashed, [clip(4)]);
  const off = Core.applyVaultShield(ids, rows, false);
  assert.deepEqual(off.keep, [clip(1), clip(2), clip(3), clip(6)]);
  assert.deepEqual(off.skippedTrashed, [clip(4)]);
  assert.deepEqual(off.skippedUnavailable, [clip(5)]);
  // An answer for the wrong clip is no answer.
  const crossed = Core.applyVaultShield([clip(1)], [Object.assign({ id: clip(2) }, pub)], true);
  assert.deepEqual(crossed.keep, []);
  assert.deepEqual(crossed.skippedUnverified, [clip(1)]);
  assert.deepEqual(Core.applyVaultShield([clip(1), clip(2)], [], true).skippedUnverified, [clip(1), clip(2)]);
});

test('batches of 30 keep order; persisted state is a strict whitelist that cannot carry a token', () => {
  const ids = Array.from({ length: 95 }, (_, i) => clip(i + 1));
  const batches = Core.chunkClipIds(ids, Core.ADD_BATCH_SIZE);
  assert.equal(Core.ADD_BATCH_SIZE, 30);
  assert.deepEqual(batches.map((b) => b.length), [30, 30, 30, 5]);
  assert.deepEqual(batches.flat(), ids);
  assert.deepEqual(Core.chunkClipIds([], 30), []);
  assert.equal(Core.CLIP_LOOKUP_CONCURRENCY, 4);
  assert.equal(Core.MAX_PLAYLIST_PAGES, 15);

  const now = 1798660000000;
  const dirty = {
    updatedAt: now,
    playlistId: 'https://suno.com/playlist/' + PL.toUpperCase(),
    playlistName: 'Set\u202e\n' + 'x'.repeat(300),
    autoTitle: TITLE,
    autoCreated: 'yes',
    token: TOKEN,
    authorization: 'Bearer ' + TOKEN,
    cookie: '__session=' + TOKEN,
    syncedByPlaylist: { [PL]: [A, A.toUpperCase(), 'yt-x', B, TOKEN], 'not-a-playlist': [A], [plId(9)]: TOKEN },
    nonces: {
      done1: { at: now - 1000, state: 'done', result: { ok: true, playlistId: PL, addedClipIds: [A], token: TOKEN, error: TOKEN } },
      run1: { at: now - 500, state: 'running', result: { token: TOKEN } },
      old1: { at: now - 25 * 60 * 60 * 1000, state: 'done', result: { ok: true } },
      'bad id': { at: now, state: 'done' },
      junk: TOKEN
    }
  };
  const clean = Core.sanitizeBridgeState(dirty, now);
  assert.equal(clean.playlistId, PL);
  assert.equal(clean.autoCreated, false, 'autoCreated must be exactly true');
  assert.ok(clean.playlistName.length <= 120);
  assert.deepEqual(clean.syncedByPlaylist[PL], [A, B]);
  assert.deepEqual(clean.syncedByPlaylist[plId(9)], []);
  assert.deepEqual(Object.keys(clean.syncedByPlaylist).sort(), [PL, plId(9)].sort());
  assert.deepEqual(Object.keys(clean.nonces).sort(), ['done1', 'run1'], 'expired and malformed nonces dropped');
  assert.equal(clean.nonces.run1.result, undefined);
  assert.deepEqual(clean.nonces.done1.result.addedClipIds, [A]);
  assert.ok(!JSON.stringify(clean).includes(TOKEN), 'no token survives the whitelist');
  assert.deepEqual(Core.sanitizeBridgeState(null, now), Core.emptyBridgeState());
  assert.equal(Core.sanitizeBridgeState({ playlistId: PL, autoCreated: true }, now).autoCreated, true);

  const st = Core.emptyBridgeState();
  Core.mergeSyncedClips(st, PL, [B, A]);
  Core.mergeSyncedClips(st, PL, [A, C]);
  assert.deepEqual(st.syncedByPlaylist[PL], [B, A, C]);
  st.playlistId = PL; st.autoCreated = true; st.autoTitle = TITLE;
  Core.forgetAutoPlaylist(st, PL);
  assert.equal(st.playlistId, '');
  assert.equal(st.autoCreated, false);
  assert.equal(st.syncedByPlaylist[PL], undefined);

  const failed = Core.sanitizeResultForStore({ ok: false, errorCode: 'add_clips_failed', error: 'x'.repeat(999), playlistId: PL });
  assert.equal(failed.ok, false);
  assert.ok(failed.error.length <= 240);
});

test('extension manifest, MAIN-world execution, zero stored tokens, and zero Discord coupling', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(files, ['background.js', 'content-deck.js', 'core.js', 'popup.js']);
  assert.deepEqual(readdirSync(dir).sort(), ['README.md', 'background.js', 'content-deck.js', 'core.js', 'manifest.json', 'popup.html', 'popup.js'], 'exactly the 7 bridge files');

  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '6.1.2');
  assert.deepEqual(manifest.permissions, ['storage', 'tabs', 'activeTab', 'scripting']);
  for (const hp of [
    'https://suno.com/*',
    'https://*.suno.com/*',
    'https://musicman12091.github.io/*',
    'http://127.0.0.1/*',
    'http://localhost/*'
  ]) {
    assert.ok(manifest.host_permissions.includes(hp), 'missing host_permission: ' + hp);
  }
  assert.ok(!JSON.stringify(manifest).includes('discord.com'), 'must stay 100% separate from discord-link-catcher');
  assert.ok(!JSON.stringify(manifest).includes('<all_urls>'));

  const bg = read('background.js');
  assert.match(bg, /world:\s*'MAIN'/);
  assert.match(bg, /window\.Clerk\.session\.getToken\(\)/);
  assert.match(bg, /https:\/\/studio-api\.prod\.suno\.com/);
  assert.match(bg, /\/api\/playlist\/create\//);
  assert.match(bg, /\/api\/playlist\/v2\/'\s*\+\s*playlistId\s*\+\s*'\/tracks\/add/);
  assert.match(bg, /\/api\/playlist\/update_clips\//);
  // Clip lookup works for owned AND guest clips; the owner-only feed listing is never called.
  assert.match(bg, /apiCall\('\/api\/clip\/' \+ id, 'GET'\)/);
  assert.equal((bg.match(/apiCall\(/g) || []).length, 5, 'playlist GET, create, clip GET, v2 add, v1 add: nothing else is called');
  assert.doesNotMatch(bg.replace(/\/\/[^\n]*/g, ''), /\/api\/feed/);

  // Persisted state: one write site, through the whitelist sanitizer, to local + session only. Never sync storage.
  assert.equal((bg.match(/chrome\.storage\.local\.set\(/g) || []).length, 1);
  assert.match(bg, /const clean = Core\.sanitizeBridgeState\(state, Date\.now\(\)\);[\s\S]{0,200}chrome\.storage\.local\.set\(payload\)/);
  assert.doesNotMatch(bg, /chrome\.storage\.sync/);
  assert.match(bg, /token\s*=\s*null;/);
  // One queue serializes every create/add (sync) and clear job: each is defined once and called once, inside enqueue().
  assert.equal((bg.match(/enqueue\(\(\) =>/g) || []).length, 2);
  assert.match(bg, /enqueue\(\(\) => executeSync\(msg\.payload, deckTabId\)\)/);
  assert.match(bg, /enqueue\(\(\) => clearAutoPlaylist\(msg\.payload\)\)/);
  for (const fn of ['executeSync', 'clearAutoPlaylist', 'runSync']) {
    assert.equal((bg.match(new RegExp('\\b' + fn + '\\(', 'g')) || []).length, 2, fn + ': one definition, one call site');
  }
  for (const f of files) {
    assert.doesNotMatch(read(f), /discord\.com|AIU_DISCORD_CAPTURE/);
  }

  const deckSide = read('content-deck.js');
  assert.match(deckSide, /if \(!isCurrentDeck\(d\)\) \{\s*showStaleDeckToast\(\);/);
  assert.match(deckSide, /dataset\.partyPlaylistVersion/);
  assert.doesNotMatch(deckSide, /innerHTML/);
});

// ---------- Simulated MV3 service worker: background.js runs unmodified inside node:vm against a fake
// chrome.* API and a fake Suno API. "Sleep" = throw the whole context away and boot a new one over the
// same chrome.storage, exactly what Chrome does to an idle MV3 worker after 30 seconds.

function makeSuno() {
  const suno = {
    playlists: new Map(),
    clips: new Map(),
    calls: [],
    seq: 0,
    forceV1: new Set(),
    pageSize: 20,
    lookupDelay: () => 0,
    inFlight: 0,
    maxInFlight: 0
  };
  suno.addClip = (id, flags) => suno.clips.set(id, Object.assign({ id, is_public: true, is_trashed: false, owner: 'me' }, flags || {}));
  suno.count = (re, method) => suno.calls.filter((c) => re.test(c.path) && (!method || c.method === method)).length;
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
  suno.fetch = async (url, init) => {
    const u = new URL(url);
    const method = (init && init.method) || 'GET';
    const headers = (init && init.headers) || {};
    const body = init && init.body ? JSON.parse(init.body) : null;
    const path = u.pathname + u.search;
    suno.calls.push({ method, path, body, auth: headers.Authorization || '', browserToken: headers['Browser-Token'] || '', deviceId: headers['Device-Id'] || '' });
    if (headers.Authorization !== 'Bearer ' + TOKEN) return json(401, { detail: 'Unauthorized.' });
    let m;
    if (method === 'POST' && u.pathname === '/api/playlist/create/') {
      const id = plId(++suno.seq);
      suno.playlists.set(id, { id, name: body.name, clips: [], is_trashed: false });
      return json(200, { id, name: body.name, playlist_clips: [], num_total_results: 0 });
    }
    if (method === 'GET' && (m = /^\/api\/playlist\/([0-9a-f-]{36})\/$/.exec(u.pathname))) {
      const pl = suno.playlists.get(m[1]);
      if (!pl) return json(404, { detail: 'Playlist not found.' });
      const page = Number(u.searchParams.get('page')) || 1;
      const rows = pl.clips.slice((page - 1) * suno.pageSize, page * suno.pageSize);
      return json(200, { id: pl.id, name: pl.name, is_trashed: pl.is_trashed, num_total_results: pl.clips.length, playlist_clips: rows.map((cid) => ({ clip: { id: cid } })) });
    }
    if (method === 'GET' && (m = /^\/api\/clip\/([0-9a-f-]{36})$/.exec(u.pathname))) {
      suno.inFlight += 1;
      suno.maxInFlight = Math.max(suno.maxInFlight, suno.inFlight);
      const wait = suno.lookupDelay(m[1]);
      if (wait) await new Promise((r) => setTimeout(r, wait));
      suno.inFlight -= 1;
      const c = suno.clips.get(m[1]);
      // Someone else's unpublished clip is invisible to this account: 404, like a clip that does not exist.
      if (!c || (c.owner !== 'me' && !c.is_public)) return json(404, { detail: 'Not found.' });
      return json(200, { id: c.id, is_public: c.is_public, is_trashed: c.is_trashed, title: 'Clip' });
    }
    if (method === 'POST' && (m = /^\/api\/playlist\/v2\/([0-9a-f-]{36})\/tracks\/add$/.exec(u.pathname))) {
      const pl = suno.playlists.get(m[1]);
      if (!pl || suno.forceV1.has(m[1])) return json(404, { detail: 'Not found' });
      pl.clips.push(...body.clip_ids);
      return json(200, { successes: body.clip_ids, failures: [] });
    }
    if (method === 'POST' && u.pathname === '/api/playlist/update_clips/') {
      const pl = suno.playlists.get(body.playlist_id);
      if (!pl || body.update_type !== 'add') return json(400, { detail: 'Bad update_clips' });
      pl.clips.push(...body.metadata.clip_ids);
      return json(200, { ok: true });
    }
    return json(404, { detail: 'Unhandled' });
  };
  return suno;
}

function makeStorageArea() {
  const data = new Map();
  return {
    data,
    writes: 0,
    async get(keys) {
      const out = {};
      const list = keys === null || keys === undefined ? [...data.keys()] : (Array.isArray(keys) ? keys : [keys]);
      for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k));
      return out;
    },
    async set(obj) {
      this.writes += 1;
      for (const [k, v] of Object.entries(obj)) data.set(k, structuredClone(v));
    }
  };
}

// Boots a fresh "service worker" over the given storage and Suno. Calling it again = waking after a sleep.
function bootWorker(storage, suno, opts) {
  const o = opts || {};
  const listeners = [];
  const progress = [];
  const window = { Clerk: { session: { getToken: async () => (o.signedOut ? null : TOKEN) } } };
  const chrome = {
    storage,
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} }
    },
    tabs: {
      query: async (q) => (q.url.some((x) => x.includes('suno.com')) ? [{ id: 7, url: 'https://suno.com/create', active: true }] : []),
      sendMessage: async (tabId, msg) => { if (msg.type === 'AIU_BRIDGE_PUSH_PROGRESS') progress.push(structuredClone(msg.progress)); return { ok: true }; },
      onUpdated: { addListener() {} }
    },
    scripting: {
      // world: 'MAIN' stand-in: the function is serialized, so it only ever sees its own arguments.
      executeScript: async ({ func, args, world }) => {
        assert.equal(world, 'MAIN');
        return [{ result: structuredClone(await func(...structuredClone(args || []))) }];
      }
    }
  };
  // The bridge's only timers are guard timeouts (20s per API call, 30s in-page wait); unref'd here so a
  // deliberately hung call in a test cannot hold the test process open.
  const guardTimeout = (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; };
  const context = vm.createContext({
    chrome, window, console, URL, setTimeout: guardTimeout, clearTimeout, AbortController,
    fetch: suno.fetch,
    document: { cookie: '' },
    localStorage: { getItem: (k) => (k === 'ajs_anonymous_id' ? '"dev-unit-1"' : null) },
    location: { origin: 'https://suno.com' },
    atob, btoa, crypto: globalThis.crypto
  });
  context.importScripts = (name) => vm.runInContext(read(name), context, { filename: name });
  vm.runInContext(read('background.js'), context, { filename: 'background.js' });
  // Answers are cloned into this realm, like a real message channel does.
  const send = (type, payload) => new Promise((resolve) => {
    const respond = (value) => resolve(value === undefined ? undefined : structuredClone(value));
    let kept = false;
    for (const fn of listeners) kept = fn({ type, payload }, { tab: { id: 3 } }, respond) === true || kept;
    if (!kept) resolve(undefined);
  });
  const reqSeq = { n: 0 };
  const sync = (extra) => send('AIU_SYNC_SUNO_PLAYLIST', Object.assign({
    schemaVersion: 15, requestId: 'req_' + (++reqSeq.n) + '_' + Math.random().toString(36).slice(2, 8), showTitle: TITLE, playlistId: null, mode: 'manual'
  }, extra));
  return { send, sync, progress, context };
}

async function waitFor(check, label) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail('timed out waiting for ' + label);
}

function freshRig() {
  const storage = { local: makeStorageArea(), session: makeStorageArea() };
  const suno = makeSuno();
  return { storage, suno, worker: bootWorker(storage, suno) };
}

const stored = (storage) => storage.session.data.get('aiuSunoBridgeState');

test('simulated worker: unpublished block + guest allow in exact order, 4 lookups at a time, verified headers, 0 stored tokens', async () => {
  const { storage, suno, worker } = freshRig();
  const ids = Array.from({ length: 12 }, (_, i) => clip(i + 1));
  ids.forEach((id) => suno.addClip(id));
  suno.addClip(ids[1], { is_public: false });                    // owned, unpublished WIP
  suno.addClip(ids[3], { owner: 'guest', is_public: true });     // guest, public -> allowed
  suno.addClip(ids[5], { owner: 'guest', is_public: false });    // guest, unpublished -> 404 to us
  suno.addClip(ids[7], { is_trashed: true });                    // owned, trashed
  suno.clips.delete(ids[9]);                                     // does not exist
  // Later lookups finish first: order must still follow the input index, not arrival time.
  suno.lookupDelay = (id) => (12 - ids.indexOf(id)) * 3;

  const res = await worker.sync({ sunoClipIds: ids, allSunoClipIds: ids });
  assert.equal(res.ok, true);
  assert.equal(res.created, true);
  const expectKept = [ids[0], ids[2], ids[3], ids[4], ids[6], ids[8], ids[10], ids[11]];
  assert.deepEqual(res.addedClipIds, expectKept);
  assert.deepEqual(suno.playlists.get(res.playlistId).clips, expectKept, 'playlist order = input order minus blocked');
  assert.deepEqual(res.skippedUnpublished, [ids[1], ids[5], ids[9]]);
  assert.deepEqual(res.skippedTrashed, [ids[7]]);
  assert.deepEqual(res.skippedUnverified, []);
  assert.equal(res.publicOnly, true);
  assert.equal(suno.maxInFlight, 4, 'clip lookups run 4 at a time');
  assert.equal(suno.count(/^\/api\/clip\//, 'GET'), 12);
  assert.equal(suno.count(/\/api\/feed/), 0, 'owner-only feed is never used');
  assert.deepEqual(suno.calls.filter((c) => c.path.startsWith('/api/clip/')).map((c) => c.path.slice(10)).sort(), ids.slice().sort());

  for (const call of suno.calls) {
    assert.equal(call.auth, 'Bearer ' + TOKEN);
    assert.equal(call.deviceId, 'dev-unit-1');
    assert.ok(JSON.parse(Buffer.from(JSON.parse(call.browserToken).token, 'base64').toString('utf8')).timestamp > 0);
  }
  const everything = JSON.stringify([[...storage.local.data], [...storage.session.data], res]);
  assert.ok(!everything.includes(TOKEN), '0 tokens in chrome.storage.local, chrome.storage.session or the answer');
  assert.deepEqual(stored(storage).syncedByPlaylist[res.playlistId], expectKept);
  assert.deepEqual(storage.local.data.get('aiuSunoBridgeState'), stored(storage), 'local and session hold the same state');

  // Vault Shield OFF (publicOnly:false): the owned WIP goes in; trashed and missing stay out.
  const off = await worker.sync({ playlistId: res.playlistId, autoCreated: true, publicOnly: false, sunoClipIds: [ids[1], ids[5], ids[7], ids[9]], allSunoClipIds: ids });
  assert.equal(off.ok, true);
  assert.deepEqual(off.addedClipIds, [ids[1]]);
  assert.deepEqual(off.skippedTrashed, [ids[7]]);
  assert.deepEqual(off.skippedUnavailable, [ids[5], ids[9]]);

  // Nothing publishable + blank target: no empty playlist is created.
  const lone = freshRig();
  lone.suno.addClip(clip(1), { is_public: false });
  const none = await lone.worker.sync({ sunoClipIds: [clip(1)] });
  assert.equal(none.ok, true);
  assert.equal(none.playlistId, '');
  assert.deepEqual(none.skippedUnpublished, [clip(1)]);
  assert.equal(lone.suno.count(/create/), 0);
});

test('simulated worker: pre-v15 dump is refused before any Suno call', async () => {
  const { storage, suno, worker } = freshRig();
  const dump = Array.from({ length: 200 }, (_, i) => clip(i + 1));
  dump.forEach((id) => suno.addClip(id));
  const res = await worker.send('AIU_SYNC_SUNO_PLAYLIST', { requestId: 'legacy_1', showTitle: TITLE, playlistId: null, sunoClipIds: dump, mode: 'manual' });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'stale_deck');
  assert.match(res.error, /reopen/i);
  assert.equal(suno.calls.length, 0, 'not one request reached Suno');
  assert.equal(storage.local.writes + storage.session.writes, 0);
  const clear = await worker.send('AIU_CLEAR_SUNO_PLAYLIST', { requestId: 'legacy_clear' });
  assert.equal(clear.errorCode, 'stale_deck');
});

test('simulated worker: double-click -> 1 playlist with N unique clips, serialized through one queue', async () => {
  const { suno, worker } = freshRig();
  const ids = Array.from({ length: 70 }, (_, i) => clip(i + 1));
  ids.forEach((id) => suno.addClip(id));
  suno.lookupDelay = () => 1;

  // Two requests fired in the same tick with a blank target and different request ids.
  const [first, second, third] = await Promise.all([
    worker.sync({ sunoClipIds: ids, allSunoClipIds: ids }),
    worker.sync({ sunoClipIds: ids, allSunoClipIds: ids }),
    worker.sync({ sunoClipIds: ids, allSunoClipIds: ids })
  ]);
  assert.equal(suno.count(/^\/api\/playlist\/create\/$/, 'POST'), 1, 'exactly one playlist created');
  assert.equal(suno.playlists.size, 1);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.playlistId, first.playlistId);
  assert.equal(third.playlistId, first.playlistId);
  const onSuno = suno.playlists.get(first.playlistId).clips;
  assert.deepEqual(onSuno, ids, 'N unique clips, in order');
  assert.equal(new Set(onSuno).size, 70);
  assert.deepEqual(second.addedClipIds, []);
  assert.equal(second.skippedClipIds.length, 70);

  // Batches of 30, in order: 30 + 30 + 10.
  const adds = suno.calls.filter((c) => /tracks\/add$/.test(c.path));
  assert.deepEqual(adds.map((c) => c.body.clip_ids.length), [30, 30, 10]);
  assert.deepEqual(adds.flatMap((c) => c.body.clip_ids), ids);
  assert.equal(first.batches, 3);
  // Strict serialization: the second job's first call comes after the first job's last add.
  const lastAdd = suno.calls.lastIndexOf(adds[2]);
  const secondRead = suno.calls.findIndex((c) => c.method === 'GET' && c.path.startsWith('/api/playlist/'));
  assert.ok(secondRead > lastAdd, 'no interleaving between queued jobs');
  // Progress counts up to the total.
  assert.deepEqual(worker.progress.filter((p) => p.total === 70).map((p) => p.done).slice(0, 5), [0, 0, 30, 60, 70]);

  // Replay of a finished request id: answered from the nonce cache with zero API calls.
  const before = suno.calls.length;
  const replay = await worker.sync({ requestId: first.requestId, sunoClipIds: ids, allSunoClipIds: ids });
  assert.equal(replay.replayed, true);
  assert.equal(replay.playlistId, first.playlistId);
  assert.equal(suno.calls.length, before);
});

test('simulated worker: MV3 sleep keeps playlistId, autoCreated, syncedByPlaylist and nonces', async () => {
  const storage = { local: makeStorageArea(), session: makeStorageArea() };
  const suno = makeSuno();
  const ids = Array.from({ length: 40 }, (_, i) => clip(i + 1));
  ids.forEach((id) => suno.addClip(id));

  let worker = bootWorker(storage, suno);
  const first = await worker.sync({ sunoClipIds: ids.slice(0, 5), allSunoClipIds: ids.slice(0, 5) });
  assert.equal(first.created, true);
  const st = stored(storage);
  assert.equal(st.playlistId, first.playlistId);
  assert.equal(st.autoCreated, true);
  assert.equal(st.autoTitle, TITLE);
  assert.deepEqual(st.syncedByPlaylist[first.playlistId], ids.slice(0, 5));
  assert.equal(st.nonces[first.requestId].state, 'done');

  // 30s idle: Chrome kills the worker. A brand-new context has no memory of the first run.
  worker = bootWorker(storage, suno);
  // The deck never heard the first answer, so it asks again with a blank target and more clips.
  const second = await worker.sync({ sunoClipIds: ids.slice(0, 12), allSunoClipIds: ids.slice(0, 12) });
  assert.equal(second.created, false, 'no second playlist after the sleep');
  assert.equal(second.playlistId, first.playlistId);
  assert.deepEqual(second.addedClipIds, ids.slice(5, 12));
  assert.equal(suno.count(/create/), 1);
  // The finished request id from before the sleep still answers from the stored nonce.
  const replay = await worker.sync({ requestId: first.requestId, sunoClipIds: ids.slice(0, 5) });
  assert.equal(replay.replayed, true);

  // Browser restart: chrome.storage.session is empty, chrome.storage.local still has it.
  storage.session.data.clear();
  worker = bootWorker(storage, suno);
  const third = await worker.sync({ sunoClipIds: ids.slice(0, 15), allSunoClipIds: ids.slice(0, 15) });
  assert.equal(third.playlistId, first.playlistId);
  assert.deepEqual(third.addedClipIds, ids.slice(12, 15));
  assert.equal(suno.count(/create/), 1);
  assert.deepEqual(suno.playlists.get(first.playlistId).clips, ids.slice(0, 15));

  // Sleep in the middle of a run: the worker dies after batch 1 of 2 was added (playlist already persisted).
  const big = freshRig();
  const many = Array.from({ length: 45 }, (_, i) => clip(i + 1));
  many.forEach((id) => big.suno.addClip(id));
  const realFetch = big.suno.fetch;
  let adds = 0;
  big.suno.fetch = async (url, init) => {
    if (/tracks\/add$/.test(new URL(url).pathname) && ++adds === 2) return new Promise(() => {}); // never answers: worker is gone
    return realFetch(url, init);
  };
  const dying = bootWorker(big.storage, big.suno);
  dying.sync({ sunoClipIds: many, allSunoClipIds: many });
  await waitFor(() => adds === 2, 'the second add to start');
  const mid = stored(big.storage);
  assert.equal(mid.autoCreated, true, 'playlist id was persisted before the first add');
  assert.deepEqual(mid.syncedByPlaylist[mid.playlistId], many.slice(0, 30), 'batch 1 is in the ledger');
  big.suno.fetch = realFetch;
  const woke = bootWorker(big.storage, big.suno);
  const resumed = await woke.sync({ sunoClipIds: many, allSunoClipIds: many });
  assert.equal(resumed.created, false);
  assert.equal(resumed.playlistId, mid.playlistId);
  assert.deepEqual(resumed.addedClipIds, many.slice(30));
  assert.equal(big.suno.count(/create/), 1, 'still one playlist');
  assert.deepEqual(big.suno.playlists.get(mid.playlistId).clips, many, 'every clip exactly once, in order');
});

test('simulated worker: deleted (404) or trashed auto-created playlist is cleared and recreated; pasted playlists are not', async () => {
  const { storage, suno, worker } = freshRig();
  const ids = Array.from({ length: 6 }, (_, i) => clip(i + 1));
  ids.forEach((id) => suno.addClip(id));
  const first = await worker.sync({ sunoClipIds: ids.slice(0, 4), allSunoClipIds: ids.slice(0, 4) });
  const oldId = first.playlistId;

  // The host deletes the playlist on suno.com. The deck still targets it and thinks 4 clips are synced,
  // so it sends only the 2 new ones.
  suno.playlists.delete(oldId);
  const again = await worker.sync({ playlistId: oldId, autoCreated: true, sunoClipIds: ids.slice(4), allSunoClipIds: ids });
  assert.equal(again.ok, true);
  assert.equal(again.recreated, true);
  assert.equal(again.created, true);
  assert.equal(again.previousPlaylistId, oldId);
  assert.notEqual(again.playlistId, oldId);
  assert.deepEqual(again.addedClipIds, ids, 'the whole Party Playlist is rebuilt, in order');
  assert.deepEqual(suno.playlists.get(again.playlistId).clips, ids);
  assert.equal(stored(storage).playlistId, again.playlistId);
  assert.equal(stored(storage).syncedByPlaylist[oldId], undefined, 'old ledger cleared');

  // Trashed counts the same as deleted. The bridge knows this playlist is its own even without the deck's flag.
  suno.playlists.get(again.playlistId).is_trashed = true;
  const third = await worker.sync({ playlistId: again.playlistId, sunoClipIds: [], allSunoClipIds: ids });
  assert.equal(third.recreated, true);
  assert.notEqual(third.playlistId, again.playlistId);
  assert.deepEqual(suno.playlists.get(third.playlistId).clips, ids);
  assert.equal(suno.count(/^\/api\/playlist\/create\/$/, 'POST'), 3);

  // A playlist the host pasted is never recreated behind their back.
  const before = suno.count(/create/);
  const pasted = await worker.sync({ playlistId: plId(999), sunoClipIds: ids, allSunoClipIds: ids });
  assert.equal(pasted.ok, false);
  assert.equal(pasted.errorCode, 'playlist_not_found');
  suno.playlists.set(plId(998), { id: plId(998), name: 'Mine', clips: [], is_trashed: true });
  const trashedPaste = await worker.sync({ playlistId: plId(998), sunoClipIds: ids, allSunoClipIds: ids });
  assert.equal(trashedPaste.errorCode, 'playlist_trashed');
  assert.equal(suno.count(/create/), before);

  // #btnClearPartyPlaylist: the bridge forgets its playlist, so the next blank sync starts a new one.
  const cleared = await worker.send('AIU_CLEAR_SUNO_PLAYLIST', { schemaVersion: 15, requestId: 'clear_1' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.previousPlaylistId, third.playlistId);
  assert.equal(stored(storage).playlistId, '');
  assert.deepEqual(stored(storage).syncedByPlaylist, {});
  const fresh = await worker.sync({ sunoClipIds: ids.slice(0, 2), allSunoClipIds: ids.slice(0, 2) });
  assert.equal(fresh.created, true);
  assert.notEqual(fresh.playlistId, third.playlistId);
});

test('simulated worker: existing playlist is read across pages 1..15 with dedup, V1 fallback sticks, signed-out is actionable', async () => {
  const { suno, worker } = freshRig();
  const have = Array.from({ length: 55 }, (_, i) => clip(i + 1));
  const extra = Array.from({ length: 35 }, (_, i) => clip(i + 101));
  have.concat(extra).forEach((id) => suno.addClip(id));
  suno.playlists.set(PL, { id: PL, name: 'Pasted Set', clips: have.slice(), is_trashed: false });
  suno.forceV1.add(PL);

  const res = await worker.sync({ playlistId: 'https://suno.com/playlist/' + PL, sunoClipIds: have.slice(40).concat(extra), allSunoClipIds: have.concat(extra) });
  assert.equal(res.ok, true);
  assert.equal(res.playlistName, 'Pasted Set');
  assert.deepEqual(suno.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/playlist/')).map((c) => c.path),
    [1, 2, 3].map((p) => '/api/playlist/' + PL + '/?page=' + p), '55 clips = pages 1..3 at 20 per page');
  assert.deepEqual(res.skippedClipIds, have.slice(40), 'clips found on page 3 are not added again');
  assert.deepEqual(res.addedClipIds, extra);
  assert.equal(res.addEndpoint, 'v1/update_clips');
  assert.equal(suno.count(/tracks\/add$/, 'POST'), 1, 'V2 is tried once, then V1 is used for the remaining batches');
  assert.deepEqual(suno.calls.filter((c) => c.path === '/api/playlist/update_clips/').map((c) => c.body.metadata.clip_ids.length), [30, 5]);
  assert.equal(suno.count(/^\/api\/clip\//), 35, 'clips already on the playlist are not looked up');
  assert.deepEqual(suno.playlists.get(PL).clips, have.concat(extra));

  // A huge playlist stops at page 15.
  const wide = freshRig();
  wide.suno.pageSize = 2;
  const lots = Array.from({ length: 80 }, (_, i) => clip(i + 1));
  wide.suno.playlists.set(PL, { id: PL, name: 'Wide', clips: lots.slice(), is_trashed: false });
  const w = await wide.worker.sync({ playlistId: PL, sunoClipIds: [] });
  assert.equal(w.ok, true);
  assert.equal(wide.suno.count(/^\/api\/playlist\/[0-9a-f-]{36}\/\?page=/), 15);

  // Reading stops as soon as every clip the playlist reports has been seen.
  const flat = freshRig();
  flat.suno.pageSize = 1000;
  const few = [clip(1), clip(2), clip(3)];
  flat.suno.playlists.set(PL, { id: PL, name: 'Flat', clips: few.slice(), is_trashed: false });
  await flat.worker.sync({ playlistId: PL, sunoClipIds: [] });
  assert.equal(flat.suno.count(/\?page=/), 1);

  const out = freshRig();
  out.suno.addClip(clip(1));
  const signedOut = bootWorker(out.storage, out.suno, { signedOut: true });
  const no = await signedOut.sync({ sunoClipIds: [clip(1)] });
  assert.equal(no.ok, false);
  assert.equal(no.errorCode, 'not_signed_in');
  assert.match(no.error, /not signed in/i);
  assert.equal(out.suno.calls.length, 0);
});
