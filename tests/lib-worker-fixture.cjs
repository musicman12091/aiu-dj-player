/* Shared by the Playwright checks: this repo's own worker/src/index.js over an in-memory KV, with
   Suno pages, Suno's playlist API, YouTube oEmbed, and SoundCloud short links and oEmbed answered by
   local fixtures. Nothing live. */
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const KEY = 'test-host-key-not-a-secret';
const PLAYLIST = '55555555-5555-4555-8555-555555555555';
const PLAYLIST_SONGS = ['e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', 'e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2'];
const PLAYLIST_REPEAT = '11111111-1111-4111-8111-111111111111'; // also in the playlist; the deck test already has it queued
const lyricsFor = (uuid) => '[Verse]\nAuto lyrics for ' + uuid.slice(0, 4) + '\nsecond line';

async function loadWorker(repo) {
  // Cloudflare Workers add crypto.subtle.timingSafeEqual; Node does not.
  if (typeof crypto.subtle.timingSafeEqual !== 'function') {
    crypto.subtle.timingSafeEqual = (a, b) => {
      const x = new Uint8Array(a.buffer || a), y = new Uint8Array(b.buffer || b);
      if (x.length !== y.length) return false;
      let d = 0;
      for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
      return d === 0;
    };
  }
  const source = readFileSync(join(repo, 'worker/src/index.js'), 'utf8');
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
  const ops = { get: 0, put: 0, list: 0, delete: 0 };
  const m = new Map();
  const kv = {
    m,
    value: (k) => (m.has(k) ? m.get(k).value : null),
    async get(k, type) { ops.get++; if (!m.has(k)) return null; const v = m.get(k).value; return type === 'json' ? JSON.parse(v) : v; },
    async put(k, value, opts) { ops.put++; m.set(k, { value, metadata: (opts && opts.metadata) || null }); },
    async delete(k) { ops.delete++; m.delete(k); },
    async list({ prefix }) { ops.list++; return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: m.get(name).metadata })), list_complete: true, cursor: '' }; }
  };
  const SUNO = 'https://suno-fixture.invalid', API = 'https://suno-api-fixture.invalid', YT = 'https://yt-fixture.invalid';
  const SC = 'https://sc-fixture.invalid', SC_SHORT = 'https://sc-short-fixture.invalid';
  const env = { AIU_QUEUE_KV: kv, AIU_HOST_KEY: KEY, TEST_SUNO_ORIGIN: SUNO, TEST_SUNO_API_ORIGIN: API, TEST_YT_ORIGIN: YT, TEST_SC_ORIGIN: SC, TEST_SC_SHORT_ORIGIN: SC_SHORT, SUBMIT_GAP_SECONDS: '0' };
  const upstream = [];
  // suno.com/s/<code> -> song uuid. A test adds entries here to make a short link resolvable; an unknown code is a 404.
  const shortLinks = new Map();
  // on.soundcloud.com/<code> -> the address it redirects to (a soundcloud.com track link, tracking
  // parameters and all). An unknown code is a 404.
  const scShortLinks = new Map();
  // SoundCloud oEmbed: soundcloud.com path ('/artist/track') -> { title, author_name, thumbnail_url }.
  // A track that is not listed is a 404, the way oEmbed answers for a private or removed track.
  const scTracks = new Map();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input && input.url ? input.url : input));
    if (![SUNO, API, YT, SC, SC_SHORT].includes(u.origin)) return realFetch(input, init);
    upstream.push(u.origin.replace('https://', '').replace('.invalid', '') + u.pathname);
    const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
    if (u.origin === YT) return json({ title: 'A YouTube title', author_name: 'Some Channel' });
    if (u.origin === SC_SHORT) {
      const to = scShortLinks.get(u.pathname.slice(1));
      return to ? new Response(null, { status: 302, headers: { Location: to } }) : new Response('not found', { status: 404 });
    }
    if (u.origin === SC) {
      let path = '';
      try { path = new URL(u.searchParams.get('url')).pathname; } catch (e) { /* 404 below */ }
      return u.pathname === '/oembed' && scTracks.has(path) ? json(scTracks.get(path)) : json({}, 404);
    }
    if (u.origin === API) {
      if (u.pathname !== '/api/playlist/' + PLAYLIST + '/' || u.searchParams.get('page') !== '1') return json({ detail: 'Not found.' }, 404);
      const clip = (id, i) => ({ id, title: 'Playlist song ' + i, display_name: 'List Artist', image_large_url: 'https://cdn2.suno.ai/image_large_' + id + '.jpeg', is_public: true, metadata: { duration: 120 + i, prompt: lyricsFor(id) } });
      return json({ id: PLAYLIST, name: 'Fixture Playlist', num_total_results: 3, playlist_clips: [...PLAYLIST_SONGS, PLAYLIST_REPEAT].map((id, i) => ({ clip: clip(id, i + 1) })) });
    }
    // A short link answers the way Suno does: a redirect to the song page, which the Worker follows hop by hop.
    const short = u.origin === SUNO && u.pathname.match(/^\/s\/([A-Za-z0-9_-]{4,32})$/);
    if (short && shortLinks.has(short[1])) return new Response(null, { status: 302, headers: { Location: SUNO + '/song/' + shortLinks.get(short[1]) } });
    const hit = u.pathname.match(/\/(?:embed|song)\/([0-9a-f-]{36})/i);
    if (!hit) return new Response('not found', { status: 404 });
    const id = hit[1];
    // The clip JSON sits inside a flight payload, the way a Suno page carries it.
    const flight = JSON.stringify('5:' + JSON.stringify({ clip: { id, title: 'Track ' + id.slice(0, 4), metadata: { duration: 90, prompt: lyricsFor(id) } } }));
    return new Response('<html><head><title>Track ' + id.slice(0, 4) + ' | Suno</title><meta property="og:title" content="Track ' + id.slice(0, 4) + '"></head><body><script>self.__next_f.push([1,' + flight + '])</script></body></html>', { headers: { 'Content-Type': 'text/html' } });
  };
  const call = async (path, body, key) => {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, key ? { 'X-AIU-Host-Key': key } : {});
    const res = await worker.fetch(new Request('https://worker.invalid' + path, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) }), env, {});
    return { status: res.status, body: await res.json() };
  };
  return { worker, env, kv, ops, call, upstream, shortLinks, scShortLinks, scTracks };
}

// Answers a Playwright route for *.workers.dev from the Worker above and records the call.
async function fulfillFromWorker(route, W, calls, base) {
  const req = route.request(), u = new URL(req.url());
  const headers = {};
  for (const [k, v] of Object.entries(await req.allHeaders())) if (!k.startsWith(':')) headers[k] = v;
  const init = { method: req.method(), headers };
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) init.body = req.postData() || '';
  const res = await W.worker.fetch(new Request(req.url(), init), W.env, {});
  const from = ((req.frame() && req.frame().url()) || '').replace(base, '').split('?')[0] || 'index.html';
  calls.push({ from, method: req.method(), path: u.pathname, search: u.search, status: res.status, key: !!headers['x-aiu-host-key'], cache: res.headers.get('cache-control') });
  return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
}

module.exports = { loadWorker, fulfillFromWorker, KEY, PLAYLIST, PLAYLIST_SONGS, PLAYLIST_REPEAT, lyricsFor };
