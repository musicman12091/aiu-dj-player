// Worker 3.7.0 mobile remote bus: POST/GET /remote/state, POST /remote/cmd, POST /remote/ack, and the
// remoteCmds piggyback on GET /inbox + remoteIds on POST /inbox/ack. In-memory KV only; nothing here
// talks to Cloudflare. Run: node --test tools/worker-remote.test.mjs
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
const load = async () => (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#remote-' + (++n))).default;

function fakeKv() {
  const m = new Map();
  const ops = { get: 0, put: 0, list: 0, delete: 0 };
  return {
    m, ops,
    async get(k, type) { ops.get++; if (!m.has(k)) return null; const v = m.get(k).value; return type === 'json' ? JSON.parse(v) : v; },
    async put(k, value, opts) { ops.put++; m.set(k, { value, ttl: opts && opts.expirationTtl, metadata: opts && opts.metadata }); },
    async delete(k) { ops.delete++; m.delete(k); },
    async list({ prefix }) { ops.list++; return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: m.get(name).metadata || null })), list_complete: true, cursor: '' }; }
  };
}
const KEY = 'test-host-key-not-a-secret';
const rig = async () => {
  const worker = await load(), kv = fakeKv(), env = { AIU_QUEUE_KV: kv, AIU_HOST_KEY: KEY };
  const call = async (path, body, key, method) => {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, key ? { 'X-AIU-Host-Key': key } : {});
    const init = body === undefined ? { method: method || 'GET', headers } : { method: method || 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const res = await worker.fetch(new Request('https://worker-fixture.invalid' + path, init), env, {});
    return { status: res.status, body: await res.json(), cache: res.headers.get('Cache-Control') };
  };
  return { worker, kv, env, call };
};
const sample = () => ({
  masterHostId: 'h_test_1',
  nowPlaying: { id: 'trk_1', songUuid: '11111111-1111-4111-8111-111111111111', title: 'Now', artist: '@a', durationSeconds: 120, status: 'playing' },
  preCue: { id: 'trk_2', songUuid: 'yt-dQw4w9WgXcQ', title: 'Next', artist: 'YouTube', status: 'queued' },
  clock: { seconds: 12.5, running: true, estimated: true },
  tracks: [{ id: 'trk_2', songUuid: 'yt-dQw4w9WgXcQ', title: 'Next', artist: 'YouTube', status: 'queued' }, { id: 'trk_3', songUuid: '33333333-3333-4333-8333-333333333333', title: 'Third', artist: '@c', status: 'queued' }],
  inbox: [{ id: 'cap:abc123', songUuid: '44444444-4444-4444-8444-444444444444', title: 'Suno song · 44444444', submittedBy: 'Dana', blurb: 'spin this', local: true }],
  toggles: { autoNext: true, stageVideo: false, onePerUser: true, blockRepeats: true, autoApprove: false },
  hygieneTossed: 3,
  lyricOffset: -2
});

test('health reports 3.7.0 and lists the /remote routes', async () => {
  const { call } = await rig();
  const h = await call('/health');
  assert.equal(h.body.version, '3.7.0');
  for (const route of ['/remote/state', '/remote/cmd', '/remote/ack', '/inbox', '/queue', '/reset']) assert.ok(h.body.endpoints.includes(route), route);
  assert.equal(h.body.remoteProtected, true);
  assert.equal(h.body.maxRemoteStateBytes, 128 * 1024);
});

test('every /remote/* route is 401 without the host key and reads or writes nothing', async () => {
  const { call, kv } = await rig();
  await call('/remote/state', sample(), KEY);
  const before = Object.assign({}, kv.ops), keys = [...kv.m.keys()].join();
  for (const [path, body, method] of [
    ['/remote/state'], ['/remote/state?since=0'], ['/remote/state', sample()], ['/remote/cmd', { cmdId: 'cmd_000001', action: 'transport', payload: { op: 'next' } }],
    ['/remote/ack', { ids: ['rcmd:x'] }], ['/remote/anything'], ['/remote'], ['/remote/state', undefined, 'DELETE']
  ]) {
    for (const key of [undefined, 'wrong-key', KEY + 'x']) {
      const r = await call(path, body, key, method);
      assert.equal(r.status, 401, path + ' with ' + key);
      assert.deepEqual(r.body, { ok: false, error: 'unauthorized' });
      assert.equal(r.cache, 'no-store');
    }
  }
  assert.deepEqual(kv.ops, before, 'no KV traffic for an unauthorised caller');
  assert.equal([...kv.m.keys()].join(), keys);
  // Known key, unknown route or method.
  assert.equal((await call('/remote/anything', undefined, KEY)).status, 404);
  assert.equal((await call('/remote/state', undefined, KEY, 'DELETE')).status, 405);
  assert.equal((await call('/remote/cmd', undefined, KEY)).status, 405);
  // No host key configured: nothing is open by accident.
  const worker = await load();
  const res = await worker.fetch(new Request('https://worker-fixture.invalid/remote/state'), { AIU_QUEUE_KV: fakeKv() }, {});
  assert.equal(res.status, 503);
});

test('remote state never reaches the public routes', async () => {
  const { call, kv } = await rig();
  await call('/remote/state', sample(), KEY);
  await call('/remote/cmd', { cmdId: 'cmd_000001', action: 'transport', payload: { op: 'next' } }, KEY);
  for (const path of ['/queue', '/playlist', '/health']) {
    const r = await call(path);
    assert.equal(r.status, 200, path);
    assert.ok(!/Dana|spin this|h_test_1|cap:abc123|rcmd:|cmd_000001/.test(JSON.stringify(r.body)), path + ' leaks nothing from the remote bus');
  }
  assert.deepEqual((await call('/queue')).body, { ok: true, data: null, updatedAt: 0 });
  assert.ok(kv.m.has('remote:state') && !kv.m.has('queue:v1'));
});

test('POST /remote/state stores a clean mirror for 6 hours; GET returns it and skips when nothing is newer', async () => {
  const { call, kv } = await rig();
  assert.deepEqual(Object.keys((await call('/remote/state', undefined, KEY)).body).sort(), ['issuedAt', 'now', 'ok', 'state']);
  assert.equal((await call('/remote/state', undefined, KEY)).body.state, null);

  const dirty = sample();
  dirty.hostKey = KEY;
  dirty.nowPlaying.lyrics = 'private words';
  dirty.nowPlaying.apiKey = 'sk-or-v1-abc';
  dirty.nowPlaying.nested = { a: 1 };
  dirty.toggles.openRouterKey = 'sk-or-v1-abc';
  dirty.toggles.autoNext = 'yes'; // not a boolean: dropped
  dirty.clock.token = 'tok';
  dirty.tracks.push({ title: 'no id' }, null, 'junk');
  dirty.extra = { anything: true };
  const saved = await call('/remote/state', dirty, KEY);
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.body.tracks, saved.body.inbox], [2, 1]);
  const rec = kv.m.get('remote:state');
  assert.equal(rec.ttl, 21600);
  assert.ok(rec.value.length <= 128 * 1024);
  assert.ok(!/test-host-key|sk-or-v1|private words|apiKey|hostKey|openRouterKey|token|nested|anything/.test(rec.value), 'no key, token, lyrics or unknown field is stored: ' + rec.value);
  const stored = JSON.parse(rec.value);
  assert.deepEqual(Object.keys(stored), ['issuedAt', 'masterHostId', 'nowPlaying', 'preCue', 'clock', 'tracks', 'inbox', 'toggles', 'hygieneTossed', 'lyricOffset']);
  assert.equal(stored.issuedAt, saved.body.issuedAt);
  assert.deepEqual([stored.masterHostId, stored.nowPlaying.title, stored.preCue.id, stored.tracks.length, stored.inbox[0].submittedBy, stored.inbox[0].local, stored.hygieneTossed, stored.lyricOffset],
    ['h_test_1', 'Now', 'trk_2', 2, 'Dana', true, 3, -2]);
  assert.deepEqual(stored.clock, { seconds: 12.5, running: true, estimated: true });
  assert.deepEqual(stored.toggles, { stageVideo: false, onePerUser: true, blockRepeats: true, autoApprove: false });

  const full = await call('/remote/state', undefined, KEY);
  assert.deepEqual(full.body.state, stored);
  assert.ok(full.body.now >= stored.issuedAt);
  const older = await call('/remote/state?since=' + (stored.issuedAt - 1), undefined, KEY);
  assert.deepEqual(older.body.state, stored);
  for (const since of [stored.issuedAt, stored.issuedAt + 5000]) {
    const skip = await call('/remote/state?since=' + since, undefined, KEY);
    assert.deepEqual(Object.keys(skip.body).sort(), ['issuedAt', 'now', 'ok', 'skipped']);
    assert.deepEqual([skip.body.ok, skip.body.skipped, skip.body.issuedAt], [true, true, stored.issuedAt]);
  }
  // The wrapped form { state: {...} } is accepted too.
  assert.equal((await call('/remote/state', { state: sample() }, KEY)).status, 200);
});

test('POST /remote/state refuses bad input: over 128 KB, not JSON, no tracks, or the host key as a value', async () => {
  const { call, kv } = await rig();
  const big = sample();
  big.tracks = Array.from({ length: 400 }, (_, i) => ({ id: 'trk_' + i, songUuid: 'x', title: 'T'.repeat(500), status: 'queued' }));
  const r = await call('/remote/state', big, KEY);
  assert.deepEqual([r.status, r.body.error, r.body.maxBytes], [413, 'too_large', 131072]);
  assert.equal((await call('/remote/state', '{nope', KEY)).body.error, 'invalid_json');
  assert.equal((await call('/remote/state', { nowPlaying: null }, KEY)).body.error, 'invalid_state');
  assert.equal((await call('/remote/state', [1, 2], KEY)).body.error, 'invalid_state');
  const leak = sample();
  leak.nowPlaying.title = 'oops ' + KEY;
  assert.deepEqual([(await call('/remote/state', leak, KEY)).status, (await call('/remote/state', leak, KEY)).body.error], [400, 'secret_in_state']);
  assert.equal(kv.m.has('remote:state'), false, 'nothing was stored');
  // 500 rows at most, 200 inbox rows at most.
  const many = sample();
  many.tracks = Array.from({ length: 520 }, (_, i) => ({ id: 't' + i }));
  many.inbox = Array.from({ length: 230 }, (_, i) => ({ id: 's' + i }));
  const ok = await call('/remote/state', many, KEY);
  assert.deepEqual([ok.status, ok.body.tracks, ok.body.inbox], [200, 500, 200]);
});

test('POST /remote/cmd validates { cmdId, action, payload }, stores it for 5 minutes and bumps the marker', async () => {
  const { call, kv } = await rig();
  const good = [
    ['transport', { op: 'next' }], ['transport', { op: 'pause_resume' }], ['transport', { op: 'stop' }],
    ['play_now', { id: 'trk_2' }], ['swap_up_next', { id: 'trk_3' }], ['remove_track', { id: 'trk_3' }],
    ['move_track', { id: 'trk_3', dir: 'up' }], ['move_track', { id: 'trk_3', dir: 'down' }],
    ['add_links', { text: 'https://suno.com/song/11111111-1111-4111-8111-111111111111\nTitle - @Artist' }],
    ['inbox_action', { id: 'sub:000000abc:xyz123', action: 'approve' }], ['inbox_action', { id: 'cap:abc123', action: 'next' }], ['inbox_action', { id: 'cap:abc123', action: 'reject' }],
    ['toggle_setting', { name: 'autoNext', value: true }], ['toggle_setting', { name: 'blockRepeats', value: false }],
    ['lyric_offset', { delta: -2 }], ['lyric_offset', { delta: 2 }], ['lyric_offset', { value: 0 }]
  ];
  let i = 0;
  for (const [action, payload] of good) {
    const cmdId = 'cmd_' + String(++i).padStart(6, '0');
    const r = await call('/remote/cmd', { cmdId, action, payload: Object.assign({ hostKey: KEY, junk: { deep: 1 } }, payload) }, KEY);
    assert.equal(r.status, 200, action + ' ' + JSON.stringify(payload) + ' -> ' + JSON.stringify(r.body));
    assert.match(r.body.id, /^rcmd:[0-9a-z]{9}:[0-9a-z]{6}$/);
    const rec = kv.m.get(r.body.id);
    assert.equal(rec.ttl, 300);
    assert.deepEqual(JSON.parse(rec.value), { id: r.body.id, cmdId, action, payload, at: r.body.at }, 'only the fields the action allows are kept');
    assert.equal(kv.m.get('remote:cmd_mark').value, String(r.body.at));
  }
  assert.ok(![...kv.m.values()].some((v) => String(v.value).includes(KEY)), 'the host key is not stored with a command');
  const count = kv.m.size;
  const bad = [
    [{ action: 'transport', payload: { op: 'next' } }, 'invalid_cmd_id'],
    [{ cmdId: 'ab', action: 'transport', payload: { op: 'next' } }, 'invalid_cmd_id'],
    [{ cmdId: 'has space 1', action: 'transport', payload: { op: 'next' } }, 'invalid_cmd_id'],
    [{ cmdId: 'cmd_bad001', action: 'publish_queue', payload: {} }, 'invalid_action'],
    [{ cmdId: 'cmd_bad002', action: 'constructor', payload: {} }, 'invalid_action'],
    [{ cmdId: 'cmd_bad003', payload: {} }, 'invalid_action'],
    [{ cmdId: 'cmd_bad004', action: 'transport', payload: { op: 'eject' } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad005', action: 'transport' }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad006', action: 'play_now', payload: { id: '' } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad007', action: 'play_now', payload: { id: 'a b<script>' } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad008', action: 'move_track', payload: { id: 'trk_1', dir: 'sideways' } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad009', action: 'add_links', payload: { text: '   \n ' } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad010', action: 'add_links', payload: { text: 42 } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad011', action: 'inbox_action', payload: { id: 'cap:abc123', action: 'delete_all' } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad012', action: 'toggle_setting', payload: { name: 'hostKey', value: true } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad013', action: 'toggle_setting', payload: { name: 'autoNext', value: 'on' } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad014', action: 'lyric_offset', payload: { delta: 9999 } }, 'invalid_payload'],
    [{ cmdId: 'cmd_bad015', action: 'lyric_offset', payload: { value: 'NaN' } }, 'invalid_payload'],
    ['[1]', 'invalid_json'], ['{nope', 'invalid_json']
  ];
  for (const [body, error] of bad) {
    const r = await call('/remote/cmd', body, KEY);
    assert.deepEqual([r.status, r.body.error], [400, error], JSON.stringify(body));
  }
  assert.equal((await call('/remote/cmd', { cmdId: 'cmd_big001', action: 'add_links', payload: { text: 'x'.repeat(9000) } }, KEY)).status, 413);
  assert.equal(kv.m.size, count, 'a refused command writes nothing');
});

test('GET /inbox?rcmdSince= hands commands to the PC master, oldest first, and costs no KV list while idle', async () => {
  const { call, kv } = await rig();
  // Without rcmdSince the answer is exactly the 3.6.1 one.
  assert.deepEqual(Object.keys((await call('/inbox', undefined, KEY)).body).sort(), ['items', 'marker', 'more', 'ok', 'withdrawn']);
  assert.deepEqual(Object.keys((await call('/inbox?since=0', undefined, KEY)).body).sort(), ['items', 'marker', 'ok', 'skipped', 'withdrawn']);
  // Idle: marker 0, no listing.
  let lists = kv.ops.list;
  const idle = await call('/inbox?since=0&rcmdSince=0', undefined, KEY);
  assert.deepEqual([idle.body.skipped, idle.body.remoteCmds, idle.body.remoteCmdMarker], [true, [], 0]);
  assert.equal(kv.ops.list, lists, 'no KV list for an idle remote bus');

  const a = await call('/remote/cmd', { cmdId: 'cmd_aaaaaa', action: 'transport', payload: { op: 'next' } }, KEY);
  await new Promise((r) => setTimeout(r, 3));
  const b = await call('/remote/cmd', { cmdId: 'cmd_bbbbbb', action: 'lyric_offset', payload: { delta: 2 } }, KEY);
  const got = await call('/inbox?since=0&rcmdSince=0', undefined, KEY);
  assert.equal(got.body.skipped, true, 'the guest inbox itself is still skipped');
  assert.deepEqual(got.body.remoteCmds.map((c) => [c.id, c.cmdId, c.action]), [[a.body.id, 'cmd_aaaaaa', 'transport'], [b.body.id, 'cmd_bbbbbb', 'lyric_offset']]);
  assert.equal(got.body.remoteCmdMarker, b.body.at);
  // A full inbox check carries them as well.
  const full = await call('/inbox?rcmdSince=0', undefined, KEY);
  assert.deepEqual([full.body.items, full.body.remoteCmds.length, full.body.remoteCmdMarker], [[], 2, b.body.at]);
  // Caught up: nothing is listed again.
  lists = kv.ops.list;
  const quiet = await call('/inbox?since=0&rcmdSince=' + b.body.at, undefined, KEY);
  assert.deepEqual([quiet.body.remoteCmds, quiet.body.remoteCmdMarker], [[], b.body.at]);
  assert.equal(kv.ops.list, lists);
  // No key, no commands.
  assert.equal((await call('/inbox?rcmdSince=0')).status, 401);

  // Acknowledged with the inbox ack: only rcmd: keys are touched.
  await kv.put('sub:keepme', '{}');
  await kv.put('acct:someone', '{}');
  const ack = await call('/inbox/ack', { ids: [], withdrawn: [], remoteIds: [a.body.id, 'acct:someone', 'sub:keepme', 'remote:state', 42] }, KEY);
  assert.deepEqual(ack.body, { ok: true, deleted: 0, cleared: 0, remoteDeleted: 1 });
  assert.ok(!kv.m.has(a.body.id) && kv.m.has(b.body.id) && kv.m.has('sub:keepme') && kv.m.has('acct:someone'));
  assert.deepEqual((await call('/inbox/ack', { ids: [], withdrawn: [] }, KEY)).body, { ok: true, deleted: 0, cleared: 0 }, 'an ack without remoteIds answers as before');
  // ...or on its own route.
  const ack2 = await call('/remote/ack', { ids: [b.body.id, 'sub:keepme'] }, KEY);
  assert.deepEqual(ack2.body, { ok: true, deleted: 1 });
  assert.ok(!kv.m.has(b.body.id) && kv.m.has('sub:keepme'));
  assert.equal((await call('/remote/ack', '{nope', KEY)).body.error, 'invalid_json');
  assert.deepEqual((await call('/inbox?since=0&rcmdSince=0', undefined, KEY)).body.remoteCmds, []);
});
