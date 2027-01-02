// Early-cutoff hotfix (deck + Worker 3.8.1): the Worker's song length comes only from the song's own
// clip object, and the deck's end-of-song clocks cannot fire early. Offline: upstream HTML is a fixture.
// Run: node --test tools/early-cutoff.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workerSource = readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const swSource = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PARENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SUNO = 'https://suno-fixture.invalid';
let n = 0;

// durationSeconds the Worker's /resolve reports for song A when suno.com answers with `body`.
async function durationFor(body) {
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(workerSource).toString('base64') + '#cutoff-' + (++n))).default;
  const real = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input && input.url ? input.url : input));
    assert.equal(url.origin, SUNO, 'no live upstream in tests: ' + url.href);
    return new Response('<html><head><title>Mine by Someone | Suno</title><meta property="og:title" content="Mine"></head><body>' + body + '</body></html>',
      { headers: { 'Content-Type': 'text/html' } });
  };
  try {
    const res = await worker.fetch(new Request('https://worker-fixture.invalid/resolve?id=' + A), { TEST_SUNO_ORIGIN: SUNO }, {});
    assert.equal(res.status, 200);
    return (await res.json()).durationSeconds;
  } finally {
    globalThis.fetch = real;
  }
}

const plain = (obj) => '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify(obj) + '</script>';
// A clip the way a Next.js flight payload carries it: JSON inside a JS string, split over two pushes.
const flight = (obj) => {
  const stream = '33:["$","$L73",null,' + JSON.stringify(obj) + ']\n';
  const cut = Math.floor(stream.length / 2);
  return [stream.slice(0, cut), stream.slice(cut)].map((part) => '<script>self.__next_f.push([1,' + JSON.stringify(part) + '])</script>').join('');
};
const clip = (id, duration, extra) => Object.assign({ status: 'complete', title: 'Song ' + id.slice(0, 4), id, entity_type: 'song_schema',
  audio_url: 'https://cdn1.suno.ai/' + id + '.mp3', metadata: Object.assign({ tags: 'synth', prompt: '[Verse]\nla {la} "la"', type: 'gen' }, duration == null ? {} : { duration }) }, extra || {});

test('Worker 3.8.1: version', () => {
  assert.match(workerSource, /const VERSION = '3\.8\.1';/);
});

test('findDuration: a short neighbour before the song, a parent in its history and a child after it never win', async () => {
  // B (12 s) is listed first; A (184.8 s) is an extension whose metadata names its parent before its own
  // duration; C (30 s) was extended from A, so A's uuid sits inside C right before C's duration.
  const own = clip(A, null);
  own.metadata = { tags: 'synth', prompt: '[Verse]\nla {la} "la"', history: [{ id: PARENT, continue_at: 60.5, type: 'gen', duration: 61 }], type: 'gen', duration: 184.8 };
  const child = clip(C, null);
  child.metadata = { tags: '', prompt: 'x', history: [{ id: A, continue_at: 120 }], concat_history: [{ id: A }, { id: C }], type: 'gen', duration: 30 };
  const page = { clips: [clip(B, 12), own, child], seed: clip(PARENT, 61) };
  for (const [name, body] of [['plain JSON', plain(page)], ['flight payload', flight(page)], ['flight payload, escaped twice', flight({ row: JSON.stringify(page) })]]) {
    assert.equal(await durationFor(body), 184.8, name);
  }
});

test('findDuration: the longest duration inside the song\'s own clip object is the length', async () => {
  // A preview length on the clip itself and the full length in metadata: the full one is the song.
  const own = clip(A, 201.36, { duration: 45.2 });
  for (const body of [plain({ clip: own, related: [clip(B, 300)] }), flight({ clip: own, related: [clip(B, 300)] })]) {
    assert.equal(await durationFor(body), 201.36);
  }
  // The same song carried twice (a stale streaming row, then the finished one).
  assert.equal(await durationFor(flight({ rows: [clip(A, 38.04), clip(B, 12), clip(A, 176.2)] })), 176.2);
});

test('findDuration: a song that is only mentioned inside other clips has no length (never a neighbour\'s)', async () => {
  const child = clip(C, 30);
  child.metadata.history = [{ id: A, continue_at: 10 }];
  assert.equal(await durationFor(plain({ clips: [clip(B, 12), child] })), null);
  assert.equal(await durationFor(flight({ clips: [clip(B, 12), child, clip(A, null)] })), null, 'own clip without a duration');
});

test('findDuration: loose fallback keeps a duration written before the id, fenced from the next clip', async () => {
  // Not a closed object around the id: the strict reader finds nothing and the fenced window is used.
  const loose = '<script>x = "\\"duration\\":99.5,\\"title\\":\\"Mine\\",\\"id\\":\\"' + A + '\\"},{\\"id\\":\\"' + B + '\\",\\"duration\\":20"</script>';
  assert.equal(await durationFor(loose), 99.5);
  // The other way round: the neighbour comes first, so its duration is fenced off and nothing is reported.
  const fenced = '<script>x = "\\"id\\":\\"' + B + '\\",\\"duration\\":20},{\\"title\\":\\"Mine\\"}],\\"id\\":\\"' + A + '\\"}"</script>';
  assert.equal(await durationFor(fenced), null);
});

test('findDuration: a plain one-clip page still resolves', async () => {
  assert.equal(await durationFor('<script>' + JSON.stringify({ id: A, duration: 77 }) + '</script>'), 77);
});

test('deck: resolve cache key is v3 and v1/v2 are flushed', () => {
  assert.match(indexHtml, /const CACHE_KEY = 'aiu_resolve_cache_v3';/);
  assert.match(indexHtml, /const OLD_CACHE_KEYS = \['aiu_resolve_cache_v1', 'aiu_resolve_cache_v2'\];/);
});

test('deck: 15 s Suno end buffer, Stage-editor input, key survives Reset', () => {
  assert.match(indexHtml, /const EMBED_START_GRACE_S = 15;/);
  assert.match(indexHtml, /End buffer \(s\)<input id="v6EmbedGrace" type="number" min="0" max="60" step="1" value="15">/);
  assert.match(indexHtml, /embedGrace: 'aiu_embed_grace_s_v1'/);
  const resetKeys = /const RESET_KEYS = \[([\s\S]*?)\];/.exec(indexHtml)[1];
  assert.doesNotMatch(resetKeys, /embed_grace|embedGrace/);
  assert.match(indexHtml, /return started \+ \(dur \+ embedGraceS\) \* 1000 \+ \(player\.embedPauseMs \|\| 0\);/);
});

test('deck: the Suno deadline counts from the frame load, and the load anchor is cleared with the timer', () => {
  assert.match(indexHtml, /started = Math\.max\(started, player\.embedLoadedAt \|\| 0\);/);
  assert.match(indexHtml, /if \(!player\.embedEnded && src && src !== 'about:blank'\) onEmbedFrameLoaded\(Date\.now\(\)\);/);
  const clear = /function clearEmbedTimer\(\) \{([\s\S]*?)\n      \}/.exec(indexHtml)[1];
  assert.match(clear, /player\.embedLoadedAt = 0;/);
  // testing.expireClock stays immediate: it sets the deadline itself and runs the check in the same turn.
  assert.match(indexHtml, /player\.embedDeadline = Date\.now\(\) - 1;\s*embedAdvanceLock = 0;\s*maybeEmbedAdvance\(\);/);
});

test('deck: Pre-cue embed is deferred 4000 ms after a Suno mount and cancelled on Stop / switch / Reset', () => {
  assert.match(indexHtml, /const PRECUE_DEFER_MS = 4000;/);
  const start = /function startEmbedFor\(track, reason, forceReload, play\) \{([\s\S]*?)\n      \}/.exec(indexHtml)[1];
  assert.match(start, /mountEmbed\(track, forceReload, play\);\s*deferPreCueEmbed\(PRECUE_DEFER_MS\);/);
  assert.doesNotMatch(start, /\bmountPreCueEmbed\(\)/);
  assert.match(indexHtml, /function mountPreCueEmbed\(\) \{[\s\S]{0,140}if \(preCueDeferUntil > Date\.now\(\)\) return;/);
  // stopEmbed() is on every Stop, source switch and Reset path (stopAllPlayers).
  assert.match(indexHtml, /function stopEmbed\(\) \{\s*clearEmbedTimer\(\);\s*cancelPreCueDefer\(\);/);
});

test('deck: Pause on a Suno song holds the end-of-song timer (deck button and phone remote share the path)', () => {
  const toggle = /function togglePauseResume\(\) \{([\s\S]*?)\n      \}/.exec(indexHtml)[1];
  assert.match(toggle, /else if \(player\.mode === 'embed' && !player\.embedEnded\) \{[\s\S]*?toggleEmbedHold\(\);/);
  const hold = /function toggleEmbedHold\(\) \{([\s\S]*?)\n      \}/.exec(indexHtml)[1];
  for (const re of [/updateEmbedPause\(Date\.now\(\)\);\s*player\.embedHold = !player\.embedHold;\s*updateEmbedPause\(Date\.now\(\)\);/, /setPauseButton\(player\.embedHold\)/, /renderAutoRow\(\)/, /v6Broadcast\(\)/]) assert.match(hold, re);
  assert.match(indexHtml, /if \(p\.op === 'pause_resume'\) \{ togglePauseResume\(\);/);
});

test('deck: YouTube and SoundCloud wall clocks only run while playing, with room for the native end event', () => {
  const yt = /function maybeYouTubeAdvance\(\) \{([\s\S]*?)\n      \}/.exec(indexHtml)[1];
  assert.match(yt, /if \(player\.ytPaused \|\| player\.ytState !== 1\) return;/);
  assert.match(yt, /const grace = player\.ytHasTime \? 5\.0 : 8\.0;/);
  assert.match(indexHtml, /if \(ytState === 0\) onTrackEnded\('youtube-ended'\);/);
  const sc = /function maybeSoundCloudAdvance\(\) \{([\s\S]*?)\n      \}/.exec(indexHtml)[1];
  assert.match(sc, /if \(player\.scPlaySeen !== true \|\| player\.scPaused\) return;/);
  assert.match(sc, /if \(elapsed < dur \+ \(player\.scHasTime \? 6\.0 : 10\.0\)\) return;/);
});

test('service worker cache is v20', () => {
  assert.match(swSource, /const CACHE = 'aiu-deck-shell-v20';/);
});
