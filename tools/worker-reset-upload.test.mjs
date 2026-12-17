// Draft worker 3.5.0 routes: POST /reset, POST /upload, GET /uploads, GET /audio. In-memory KV only;
// nothing here talks to Cloudflare. Run: node --test tools/worker-reset-upload.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Cloudflare Workers add crypto.subtle.timingSafeEqual; Node does not, so stand in for it here.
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
const load = async () => (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#ru-' + (++n))).default;

function fakeKv() {
  const m = new Map();
  return {
    m,
    async get(k, type) {
      if (!m.has(k)) return null;
      const v = m.get(k).value;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async getWithMetadata(k) {
      return m.has(k) ? { value: m.get(k).value, metadata: m.get(k).metadata || null } : { value: null, metadata: null };
    },
    async put(k, value, opts) { m.set(k, { value, metadata: opts && opts.metadata }); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: m.get(name).metadata || null }));
      return { keys, list_complete: true, cursor: '' };
    }
  };
}
const KEY = 'test-host-key-not-a-secret';
const env = (kv, extra) => Object.assign({ AIU_QUEUE_KV: kv, AIU_HOST_KEY: KEY }, extra || {});
const req = (path, init) => new Request('https://worker-fixture.invalid' + path, init);
const post = (path, body, key) => req(path, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { 'X-AIU-Host-Key': key } : {}), body: JSON.stringify(body) });

test('health advertises /reset and keeps uploads off by default', async () => {
  const w = await load();
  const body = await (await w.fetch(req('/health'), env(fakeKv()), {})).json();
  assert.equal(body.version, '3.5.0');
  assert.ok(body.endpoints.includes('/reset'));
  assert.equal(body.uploadsEnabled, false);
  assert.ok(!body.endpoints.includes('/upload'));
});

test('POST /reset needs the host key and the confirm word, then empties queue, inbox and take-backs', async () => {
  const w = await load();
  const kv = fakeKv();
  await kv.put('queue:v1', JSON.stringify({ data: { tracks: [{ id: 'a', status: 'incoming' }, { id: 'b', status: 'played' }], nowPlaying: { id: 'c' }, preCue: { id: 'd' }, submissionsOpen: false, deckVersion: '4.1' }, updatedAt: 1, version: 1 }));
  await kv.put('sub:1', JSON.stringify({ id: 'sub:1' }));
  await kv.put('sub:2', JSON.stringify({ id: 'sub:2' }));
  await kv.put('withdrawn:v1', JSON.stringify([{ wid: 'x', owner: 'o', at: Date.now() }]));
  await kv.put('acct:sam', JSON.stringify({ name: 'Sam' }));
  assert.equal((await w.fetch(post('/reset', { confirm: 'reset-all' }), env(kv), {})).status, 401);
  assert.equal((await w.fetch(post('/reset', {}, KEY), env(kv), {})).status, 400);
  assert.equal((await w.fetch(req('/reset', { method: 'GET' }), env(kv), {})).status, 405);
  const res = await w.fetch(post('/reset', { confirm: 'reset-all' }, KEY), env(kv), {});
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.inboxDeleted, 2);
  const q = JSON.parse(kv.m.get('queue:v1').value).data;
  assert.deepEqual(q.tracks, []);
  assert.equal(q.nowPlaying, null);
  assert.equal(q.preCue, null);
  assert.equal(q.submissionsOpen, false, 'pause switch is kept');
  assert.ok(!kv.m.has('sub:1') && !kv.m.has('sub:2') && !kv.m.has('withdrawn:v1'));
  assert.ok(kv.m.has('acct:sam'), 'guest names and PINs are kept');
  const pl = await (await w.fetch(req('/playlist'), env(kv), {})).json();
  assert.equal(pl.pendingCount, 0);
  assert.equal(pl.playedSongs.length, 0);
});

test('POST /upload is 404 while UPLOADS_ENABLED is off', async () => {
  const w = await load();
  const fd = new FormData();
  fd.set('file', new File([new Uint8Array(8)], 'a.mp3', { type: 'audio/mpeg' }));
  const res = await w.fetch(req('/upload', { method: 'POST', body: fd }), env(fakeKv()), {});
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'uploads_disabled');
});

test('POST /upload (enabled) checks type/size/PIN, stores the file, and /audio + /uploads read it back', async () => {
  const w = await load();
  const kv = fakeKv();
  const e = env(kv, { UPLOADS_ENABLED: 'true', SUBMIT_GAP_SECONDS: '0' });
  const form = (file) => { const fd = new FormData(); fd.set('name', 'Sam'); fd.set('pin', '1234'); fd.set('blurb', 'hi'); if (file) fd.set('file', file); return fd; };
  const send = (file) => w.fetch(req('/upload', { method: 'POST', body: form(file) }), e, {});
  assert.equal((await send(null)).status, 400);
  assert.equal((await send(new File([new Uint8Array(8)], 'a.flac', { type: 'audio/flac' }))).status, 415);
  assert.equal((await send(new File([new Uint8Array(8)], 'a.mp3', { type: 'audio/wav' }))).status, 415);
  assert.equal((await send(new File([], 'a.mp3', { type: 'audio/mpeg' }))).status, 400);
  const ok = await send(new File([new Uint8Array([1, 2, 3, 4])], 'Song.mp3', { type: 'audio/mpeg' }));
  const body = await ok.json();
  assert.equal(ok.status, 200, JSON.stringify(body));
  assert.ok(body.id.startsWith('upl:'));
  const audio = await w.fetch(req('/audio?id=' + encodeURIComponent(body.id)), e, {});
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('Content-Type'), 'audio/mpeg');
  assert.deepEqual([...new Uint8Array(await audio.arrayBuffer())], [1, 2, 3, 4]);
  const list = await (await w.fetch(req('/uploads', { headers: { 'X-AIU-Host-Key': KEY } }), e, {})).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].fileName, 'Song.mp3');
  assert.equal((await w.fetch(req('/uploads'), e, {})).status, 401);
  assert.ok(![...kv.m.keys()].some((k) => k.startsWith('sub:')), 'uploads stay out of the deck inbox');
});
