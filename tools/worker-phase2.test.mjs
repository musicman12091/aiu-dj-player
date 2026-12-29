// Worker 3.6.0: lyrics in /resolve, public playlist expansion, cacheable GET /queue, YouTube + host-key
// inbox intake. In-memory KV and fixture upstreams only; nothing here talks to Suno, YouTube or Cloudflare.
// The Suno page and playlist shapes below are the shapes the parser is written for. They have not been
// checked against the live site from this test. Run: node --test tools/worker-phase2.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

if (typeof crypto.subtle.timingSafeEqual !== 'function') {
  crypto.subtle.timingSafeEqual = (a, b) => {
    const x = new Uint8Array(a.buffer || a), y = new Uint8Array(b.buffer || b);
    if (x.length !== y.length) return false;
    let d = 0;
    for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
    return d === 0;
  };
}
const source = await readFile(new URL('../worker/src/index.js', import.meta.url), 'utf8');
let n = 0;
const load = async () => (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#p2-' + (++n))).default;

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const KEY = 'test-host-key-not-a-secret';
const SUNO = 'https://suno-fixture.invalid', API = 'https://suno-api-fixture.invalid', YT = 'https://yt-fixture.invalid';

function fakeKv() {
  const m = new Map();
  const ops = { get: 0, put: 0, list: 0, delete: 0 };
  return {
    m, ops,
    async get(k, type) { ops.get++; if (!m.has(k)) return null; const v = m.get(k).value; return type === 'json' ? JSON.parse(v) : v; },
    async put(k, value, opts) { ops.put++; m.set(k, { value, metadata: (opts && opts.metadata) || null }); },
    async delete(k) { ops.delete++; m.delete(k); },
    async list({ prefix }) { ops.list++; return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: m.get(name).metadata })), list_complete: true, cursor: '' }; }
  };
}
const env = (kv, extra) => Object.assign({ AIU_QUEUE_KV: kv, AIU_HOST_KEY: KEY, TEST_SUNO_ORIGIN: SUNO, TEST_SUNO_API_ORIGIN: API, TEST_YT_ORIGIN: YT }, extra || {});
const get = (w, e, path) => w.fetch(new Request('https://worker-fixture.invalid' + path), e, {});
const post = (w, e, path, body, key) => w.fetch(new Request('https://worker-fixture.invalid' + path, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { 'X-AIU-Host-Key': key } : {}), body: JSON.stringify(body) }), e, {});

// Runs `run` with fetch answered by `routes(url) -> Response | undefined` (undefined = 404).
async function withUpstream(routes, run) {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input) => {
    const u = new URL(String(input && input.url ? input.url : input));
    seen.push(u.href);
    assert.ok([SUNO, API, YT].includes(u.origin), 'no live upstream in tests: ' + u.href);
    return (await routes(u)) || new Response('not found', { status: 404 });
  };
  try {
    return await run(seen);
  } finally {
    globalThis.fetch = real;
  }
}
const html = (body, head) => new Response('<html><head><title>T | Suno</title>' + (head || '') + '</head><body>' + body + '</body></html>', { headers: { 'Content-Type': 'text/html' } });
const jsonRes = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
const songPage = (id, clipJson) => (u) => (u.origin === SUNO && u.pathname.endsWith('/' + id) ? html(clipJson, '<meta property="og:title" content="Song">') : undefined);
// A clip the way a Next.js flight payload carries it: JSON inside a JS string.
const flight = (clip) => '<script>self.__next_f.push([1,' + JSON.stringify('5:' + JSON.stringify(clip)) + '])</script>';

test('/resolve returns lyrics from plain JSON and from an escaped flight payload, line breaks kept', async () => {
  const lyrics = '[Verse 1]\nNeon rain on "empty" streets\nBack\\slash and caf\u00e9\n\n[Chorus]\nWe go underground';
  for (const [name, body] of [
    ['__NEXT_DATA__', '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { clip: { id: A, title: 'Song', metadata: { tags: 'synth', prompt: lyrics, duration: 90 } } } }) + '</script>'],
    ['flight payload', flight({ clip: { id: A, title: 'Song', metadata: { duration: 90, prompt: lyrics } } })]
  ]) {
    const w = await load();
    const res = await withUpstream(songPage(A, body), () => get(w, env(fakeKv()), '/resolve?url=https://suno.com/song/' + A));
    const out = await res.json();
    assert.equal(res.status, 200, name);
    assert.equal(out.lyrics, lyrics, name);
    assert.equal(out.songUuid, A, name);
  }
});

// The layout of a live suno.com song page (checked against the site in December 2026): one flight
// stream split over several pushes, interface labels named "lyrics" and "prompt", and the clip as
// {"id":..., "metadata":{"tags":..., "prompt":...}}. Lyrics over about a thousand characters are a
// "$<row>" pointer to a text row "<row>:T<hex byte length>,<text>" that the next row follows directly.
function livePage(id, prompt, rows) {
  const clip = { status: 'complete', title: 'Song', play_count: 5, id, entity_type: 'song_schema', audio_url: 'https://cdn1.suno.ai/' + id + '.mp3',
    model_name: 'chirp-v4', metadata: { tags: '', prompt, type: 'gen', duration: 184.8 }, user_id: '99999999-9999-4999-8999-999999999999', display_name: 'Someone' };
  const stream = '1a:["$","$L5",null,{"labels":{"lyrics":"Lyrics","lyrics_speech":"Speech","prompt":"Prompt","promptBar":"Describe a song"}}]\n' +
    (rows || '') + '33:["$","$L73",null,{"clip":' + JSON.stringify(clip) + '}]\n';
  const cut = Math.floor(stream.length / 2);
  return [stream.slice(0, cut), stream.slice(cut)].map((part) => '<script>self.__next_f.push([1,' + JSON.stringify(part) + '])</script>').join('');
}
const textRow = (row, text) => row + ':T' + Buffer.byteLength(text, 'utf8').toString(16) + ',' + text;

test('live page layout: long lyrics behind a "$row" pointer, split pushes, multi-byte text, and interface labels ignored', async () => {
  const long = '(Verse 1)\nStep into the groove, it\u2019s a brand-new day\n' + 'caf\u00e9 \u2014 na\u00efve \ud83c\udfb6 line\n'.repeat(60) + 'last "quoted" line with a back\\slash';
  assert.ok(Buffer.byteLength(long) > long.length, 'the fixture has multi-byte characters');
  const cases = [
    ['pointer to a text row', livePage(A, '$74', textRow('74', long)), long],
    ['pointer, row split across the two pushes', livePage(A, '$9d', '2:"x"\n' + textRow('9d', long + '\n' + long)), long + '\n' + long],
    ['short lyrics inline', livePage(A, '[Intro]\nWelcome\n\n[Verse]\nHum a few bars'), '[Intro]\nWelcome\n\n[Verse]\nHum a few bars'],
    ['inline text that starts with a dollar sign', livePage(A, '$$5 in my pocket\nand a song'), '$5 in my pocket\nand a song'],
    ['instrumental: empty prompt, labels must not be returned', livePage(A, ''), null],
    ['pointer to a row that is not on the page', livePage(A, '$74'), null],
    ['pointer to something that is not text', livePage(A, '$L74'), null]
  ];
  for (const [name, body, want] of cases) {
    const w = await load();
    const out = await (await withUpstream(songPage(A, body), () => get(w, env(fakeKv()), '/resolve?url=https://suno.com/song/' + A))).json();
    assert.equal(out.ok, true, name);
    assert.equal(out.lyrics, want, name);
  }
});

test('lyrics belong to the requested song only, are sanitized, capped at 30000 characters, and null when absent', async () => {
  const w = await load();
  const mine = 'my words\r\nsecond\tline\u202E\u0007   spaced\n\n\n\n\nlast';
  const page = flight({ clips: [{ id: B, title: 'Other', metadata: { prompt: 'NOT MINE' } }, { id: A, title: 'Mine', metadata: { prompt: mine, duration: 61 } }, { id: C, metadata: { prompt: 'ALSO NOT MINE' } }] });
  let out = await (await withUpstream(songPage(A, page), () => get(w, env(fakeKv()), '/resolve?url=' + A))).json();
  assert.equal(out.lyrics, 'my words\nsecond line spaced\n\nlast');

  // metadata written before the id
  const w2 = await load();
  const before = '<script type="application/json">[{"metadata":{"prompt":"NOT MINE"},"id":"' + B + '"},{"metadata":{"prompt":"mine again"},"id":"' + A + '"}]</script>';
  out = await (await withUpstream(songPage(A, before), () => get(w2, env(fakeKv()), '/resolve?url=' + A))).json();
  assert.equal(out.lyrics, 'mine again');

  const w3 = await load();
  const long = 'la '.repeat(20000);
  out = await (await withUpstream(songPage(A, flight({ id: A, metadata: { prompt: long, duration: 30 } })), () => get(w3, env(fakeKv()), '/resolve?url=' + A))).json();
  assert.ok(out.lyrics.length <= 30000 && out.lyrics.length > 29000);

  const w4 = await load();
  // a neighbour's lyrics and a description prompt must not be mistaken for this song's lyrics
  const none = flight({ clips: [{ id: A, title: 'Instrumental', metadata: { gpt_description_prompt: 'a moody synth piece', duration: 45, prompt: '' } }, { id: B, metadata: { prompt: 'NOT MINE' } }] });
  out = await (await withUpstream(songPage(A, none), () => get(w4, env(fakeKv()), '/resolve?url=' + A))).json();
  assert.equal(out.ok, true);
  assert.equal(out.lyrics, null);
});

test('lyrics never reach the public queue', async () => {
  const w = await load();
  const kv = fakeKv();
  const e = env(kv);
  const track = { id: 't1', songUuid: A, title: 'Song', status: 'queued', lyrics: 'SECRET WORDS' };
  const res = await post(w, e, '/queue', { data: { tracks: [track], nowPlaying: Object.assign({}, track), preCue: Object.assign({}, track, { id: 't2' }) } }, KEY);
  assert.equal(res.status, 200);
  assert.doesNotMatch(kv.m.get('queue:v1').value, /SECRET WORDS|lyrics/);
  const pub = await (await get(w, e, '/queue')).text();
  assert.doesNotMatch(pub, /SECRET WORDS|lyrics/);
  assert.doesNotMatch(await (await get(w, e, '/playlist')).text(), /SECRET WORDS|lyrics/);
});

const clip = (id, i, extra) => Object.assign({ id, title: 'Track ' + i, display_name: 'Artist ' + i, handle: 'artist' + i, image_url: 'https://cdn2.suno.ai/image_' + id + '.jpeg', image_large_url: 'https://cdn2.suno.ai/image_large_' + id + '.jpeg', is_public: true, metadata: { duration: 100 + i, prompt: 'lyrics ' + i } }, extra || {});
const uid = (i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');

test('/resolve expands a public Suno playlist from the API: order kept, 75 max, hidden songs skipped, cached', async () => {
  const w = await load();
  const all = Array.from({ length: 90 }, (_, i) => clip(uid(i + 1), i + 1));
  all[1].is_trashed = true; // skipped
  all[2].is_public = false; // skipped
  const routes = (u) => {
    if (u.origin !== API || u.pathname !== '/api/playlist/' + PL + '/') return undefined;
    const page = Number(u.searchParams.get('page'));
    const rows = all.slice((page - 1) * 50, page * 50).map((c, i) => ({ clip: c, relative_index: i }));
    return jsonRes({ id: PL, name: 'Friday  Night\u0007 Set', num_total_results: all.length, playlist_clips: rows });
  };
  await withUpstream(routes, async (seen) => {
    const res = await get(w, env(fakeKv()), '/resolve?url=' + encodeURIComponent('https://suno.com/playlist/' + PL + '?sh=abc'));
    const out = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual([out.ok, out.kind, out.playlistId, out.title, out.source], [true, 'playlist', PL, 'Friday Night Set', 'api']);
    assert.equal(out.tracks.length, 75);
    assert.equal(out.truncated, true);
    assert.deepEqual(out.tracks[0], { songUuid: uid(1), originalUrl: 'https://suno.com/song/' + uid(1), title: 'Track 1', artist: 'Artist 1', coverUrl: 'https://cdn2.suno.ai/image_large_' + uid(1) + '.jpeg', durationSeconds: 101, lyrics: 'lyrics 1' });
    assert.equal(out.tracks[1].songUuid, uid(4), 'trashed and private songs are skipped');
    assert.equal(new Set(out.tracks.map((t) => t.songUuid)).size, 75);
    const calls = seen.length;
    const again = await (await get(w, env(fakeKv()), '/resolve?url=https://suno.com/playlist/' + PL)).json();
    assert.equal(again.cached, true);
    assert.equal(seen.length, calls, 'second lookup is served from memory');
  });
});

test('playlist falls back to the playlist page for song ids, and reports a missing or blocked playlist', async () => {
  const w = await load();
  const page = '<a href="/song/' + A + '">one</a><img src="https://cdn2.suno.ai/image_large_' + B + '.jpeg"><script>"audio_url":"https:\\u002F\\u002Fcdn1.suno.ai\\u002F' + C + '.mp3","playlist":"' + PL + '","user_id":"99999999-9999-4999-8999-999999999999"</script><a href="/song/' + A + '">again</a>';
  const routes = (u) => (u.origin === API ? jsonRes({ detail: 'Unauthorized' }, 401) : u.pathname === '/playlist/' + PL ? html(page, '<meta property="og:title" content="Page Title | Suno">') : undefined);
  let out = await (await withUpstream(routes, () => get(w, env(fakeKv()), '/resolve?url=https://suno.com/playlist/' + PL))).json();
  assert.equal(out.source, 'html');
  assert.equal(out.title, 'Page Title');
  assert.deepEqual(out.tracks.map((t) => t.songUuid), [A, B, C], 'only ids tied to a song; no user or playlist ids');
  assert.deepEqual([out.tracks[0].title, out.tracks[0].durationSeconds, out.tracks[0].lyrics], [null, null, null]);

  const w2 = await load();
  let res = await withUpstream(() => undefined, () => get(w2, env(fakeKv()), '/resolve?url=https://suno.com/playlist/' + PL));
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'playlist_not_found');
  const w3 = await load();
  res = await withUpstream((u) => new Response('no', { status: 403 }), () => get(w3, env(fakeKv()), '/resolve?url=https://suno.com/playlist/' + PL));
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'upstream_blocked');
  // a playlist path that is not a playlist id is still refused outright, with no upstream call
  const w4 = await load();
  await withUpstream(() => undefined, async (seen) => {
    res = await get(w4, env(fakeKv()), '/resolve?url=https://suno.com/playlists/trending');
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'playlist');
    assert.equal(seen.length, 0);
  });
});

test('GET /queue is cacheable for 10 seconds and costs one KV read per window; a publish is visible at once', async () => {
  const w = await load();
  const kv = fakeKv();
  const e = env(kv);
  const realNow = Date.now;
  let now = 1700000000000;
  Date.now = () => now;
  try {
    const put = (title) => post(w, e, '/queue', { data: { tracks: [{ id: 't', songUuid: A, title, status: 'queued' }] } }, KEY);
    assert.equal((await put('one')).status, 200);
    const first = await get(w, e, '/queue');
    assert.equal(first.headers.get('Cache-Control'), 'public, max-age=10');
    assert.equal(first.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal((await first.json()).data.tracks[0].title, 'one');
    const reads = kv.ops.get;
    for (let i = 0; i < 50; i++) { now += 100; await get(w, e, '/queue'); }
    assert.equal(kv.ops.get, reads, '50 polls inside the window add no KV reads');
    now += 6000;
    await get(w, e, '/queue');
    assert.equal(kv.ops.get, reads + 1, 'the next window reads once');
    assert.equal((await put('two')).status, 200);
    assert.equal((await (await get(w, e, '/queue')).json()).data.tracks[0].title, 'two', 'a publish clears the copy');
    // every other route stays uncacheable
    for (const path of ['/playlist', '/health', '/resolve?url=nope']) assert.equal((await get(w, e, path)).headers.get('Cache-Control'), 'no-store', path);
    assert.equal((await put('three')).headers.get('Cache-Control'), 'no-store');
    const toml = await readFile(new URL('../worker/wrangler.toml', import.meta.url), 'utf8');
    assert.match(toml, /^\[cache\]\r?\nenabled = true\r?$/m);
  } finally {
    Date.now = realNow;
  }
});

const upstreamForIngest = (u) => {
  if (u.origin === YT && u.pathname === '/oembed') {
    const watch = new URL(u.searchParams.get('url'));
    if (watch.searchParams.get('v') === 'failfailfai') return new Response('nope', { status: 401 });
    return jsonRes({ title: 'A  YouTube\u202E title', author_name: 'Some Channel' });
  }
  const m = u.origin === SUNO && u.pathname.match(/\/(?:embed|song)\/([0-9a-f-]{36})/);
  if (m) return html('<script>' + JSON.stringify({ id: m[1], duration: 77 }) + '</script>', '<meta property="og:title" content="Suno ' + m[1].slice(0, 4) + '">');
  return undefined;
};

test('POST /inbox/ingest takes Suno and YouTube links with the host key, no cooldown, into the normal inbox', async () => {
  const w = await load();
  const kv = fakeKv();
  const e = env(kv, { SUBMIT_GAP_SECONDS: '3600' });
  await withUpstream(upstreamForIngest, async () => {
    assert.equal((await post(w, e, '/inbox/ingest', { items: [{ url: 'https://suno.com/song/' + A }] })).status, 401);
    assert.equal((await post(w, e, '/inbox/ingest', { items: [{ url: 'https://suno.com/song/' + A }] }, 'wrong')).status, 401);
    assert.equal((await w.fetch(new Request('https://worker-fixture.invalid/inbox/ingest', { headers: { 'X-AIU-Host-Key': KEY } }), e, {})).status, 405);
    assert.equal(kv.m.size, 0);

    // guest requests are paused; the host's own intake still works
    await post(w, e, '/queue', { data: { tracks: [{ id: 'q', songUuid: C, status: 'queued', title: 'Queued' }], submissionsOpen: false } }, KEY);
    const res = await post(w, e, '/inbox/ingest', { items: [
      { url: 'https://suno.com/song/' + A, submittedBy: '  @Alice\u202E ', blurb: 'check   this out', capturedAt: 1700000000123 },
      { url: 'https://youtu.be/dQw4w9WgXcQ?t=10', submittedBy: 'Bob' },
      { url: 'https://www.youtube.com/watch?v=failfailfai' },
      { url: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&feature=share', submittedBy: 'Dup' },
      { url: 'https://suno.com/song/' + C },
      { url: 'https://suno.com/playlist/' + PL },
      { url: 'https://example.com/not-music' },
      { url: 'https://www.youtube.com/channel/UCabc' },
      {}
    ] }, KEY);
    const out = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(out.accepted.map((a) => a.songUuid), [A, 'yt-dQw4w9WgXcQ', 'yt-failfailfai']);
    assert.deepEqual(out.rejected.map((r) => r.error), ['already_in_queue', 'already_in_queue', 'playlist', 'not_suno', 'not_suno', 'missing_url']);
    for (const a of out.accepted) assert.match(a.id, /^sub:[0-9a-z]{9}:[0-9a-z]{6}$/);
    assert.ok(out.accepted.every((a) => a.id.length <= 64));
    assert.equal(new Set(out.accepted.map((a) => a.id)).size, 3);

    // a second burst right away: no cooldown, duplicates of waiting items are refused
    const burst = await (await post(w, e, '/inbox/ingest', { url: 'https://suno.com/song/' + B, submittedBy: 'Carol' }, KEY)).json();
    assert.equal(burst.accepted.length, 1);
    const dup = await (await post(w, e, '/inbox/ingest', { items: [{ url: 'https://suno.com/song/' + A }] }, KEY)).json();
    assert.deepEqual([dup.accepted.length, dup.rejected[0].error], [0, 'already_in_queue']);

    const inbox = await (await w.fetch(new Request('https://worker-fixture.invalid/inbox', { headers: { 'X-AIU-Host-Key': KEY } }), e, {})).json();
    assert.equal(inbox.items.length, 4);
    const [suno, yt, ytNoTitle] = inbox.items;
    assert.deepEqual([suno.songUuid, suno.title, suno.durationSeconds, suno.submittedBy, suno.blurb, suno.capturedAt, suno.source, suno.originalUrl],
      [A, 'Suno aaaa', 77, '@Alice', 'check this out', 1700000000123, 'ingest', 'https://suno.com/song/' + A]);
    assert.equal('owner' in suno, false, 'host intake is not tied to a guest account');
    assert.equal('lyrics' in suno, false);
    assert.deepEqual([yt.songUuid, yt.trackType, yt.youtubeId, yt.title, yt.artist, yt.originalUrl, yt.coverUrl, yt.submittedBy],
      ['yt-dQw4w9WgXcQ', 'youtube', 'dQw4w9WgXcQ', 'A YouTube title', 'Some Channel', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg', 'Bob']);
    assert.deepEqual([ytNoTitle.title, ytNoTitle.submittedBy], [null, 'Host intake'], 'a failed oEmbed still yields a usable row');

    // the deck acknowledges them exactly like guest requests
    const ack = await (await post(w, e, '/inbox/ack', { ids: inbox.items.map((i) => i.id), withdrawn: [] }, KEY)).json();
    assert.equal(ack.deleted, 4);
    assert.equal([...kv.m.keys()].filter((k) => k.startsWith('sub:')).length, 0);

    assert.equal((await post(w, e, '/inbox/ingest', { items: [] }, KEY)).status, 400);
    assert.equal((await post(w, e, '/inbox/ingest', { items: Array.from({ length: 21 }, () => ({ url: 'x' })) }, KEY)).status, 413);
    // guests still cannot submit YouTube or playlists, and still have their cooldown
    const guest = await post(w, e, '/submit', { url: 'https://youtu.be/dQw4w9WgXcQ', name: 'G', pin: '1234' });
    assert.equal(guest.status, 403, 'submissions are closed for guests');
    await post(w, e, '/queue', { data: { tracks: [], submissionsOpen: true } }, KEY);
    assert.equal((await (await post(w, e, '/submit', { url: 'https://youtu.be/dQw4w9WgXcQ', name: 'G', pin: '1234' })).json()).error, 'not_suno');
    assert.equal((await (await post(w, e, '/submit', { url: 'https://suno.com/playlist/' + PL, name: 'G', pin: '1234' })).json()).error, 'playlist');
  });
});
