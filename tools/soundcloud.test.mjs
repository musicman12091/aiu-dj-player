// SoundCloud support (deck v6 + Worker 3.8.0): link parser and identity, the Suno-bridge skip, and the
// Worker's /resolve for SoundCloud links. Every upstream answer is a local fixture; nothing reaches SoundCloud.
// Run: node --test tools/soundcloud.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const B = require('../broadcast-v6.js');
const Slots = require('../deck-slots.js');
const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const stageJs = readFileSync(new URL('../stage.js', import.meta.url), 'utf8');
const workerSource = readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');

test('parser: soundcloud.com/<artist>/<track>[/s-<token>] becomes sc-<lower path>, tracking parameters dropped', () => {
  const plain = B.parseSoundCloud('https://soundcloud.com/Forss/Flickermood?utm_source=clipboard&utm_medium=text&utm_campaign=social_sharing&si=abc123');
  assert.deepEqual(plain, {
    kind: 'soundcloud', trackType: 'soundcloud', songUuid: 'sc-forss/flickermood',
    originalUrl: 'https://soundcloud.com/forss/flickermood', soundcloudUrl: 'https://soundcloud.com/forss/flickermood'
  });
  for (const raw of ['soundcloud.com/forss/flickermood', 'http://www.soundcloud.com/forss/flickermood/', 'https://m.soundcloud.com/forss/flickermood?si=x']) {
    assert.equal(B.parseSoundCloud(raw).songUuid, 'sc-forss/flickermood', raw);
  }
  // A private share link: the ID is lower-cased, the URL keeps the token's case (it is case-sensitive).
  const secret = B.parseSoundCloud('https://soundcloud.com/some-artist/My_Track/s-AbC123xyZ?si=1&utm_source=x');
  assert.equal(secret.songUuid, 'sc-some-artist/my_track/s-abc123xyz');
  assert.equal(secret.soundcloudUrl, 'https://soundcloud.com/some-artist/my_track/s-AbC123xyZ');
  assert.equal(B.parseSoundCloud('https://soundcloud.com/a/b?secret_token=s-QwErTy').soundcloudUrl, 'https://soundcloud.com/a/b/s-QwErTy');
  assert.ok(B.sc.test(plain.songUuid) && B.sc.test(secret.songUuid));
});

test('parser: short links are scshort-<code>; sets count as playlists; site pages and profiles are rejected', () => {
  assert.deepEqual(B.parseSoundCloud('https://on.soundcloud.com/AbC12xyZ9'), {
    kind: 'scshort', trackType: 'soundcloud', songUuid: 'scshort-AbC12xyZ9', shortCode: 'AbC12xyZ9', originalUrl: 'https://on.soundcloud.com/AbC12xyZ9'
  });
  const goo = B.parseSoundCloud('soundcloud.app.goo.gl/QwEr7');
  assert.equal(goo.songUuid, 'scshort-QwEr7');
  assert.equal(goo.originalUrl, 'https://soundcloud.app.goo.gl/QwEr7');
  assert.ok(B.scShort.test(goo.songUuid));

  assert.deepEqual(B.parseSoundCloud('https://soundcloud.com/forss/sets/soulhack'), { rejected: 'playlist' });
  assert.deepEqual(B.parseSoundCloud('https://soundcloud.com/forss/sets/soulhack/s-Tok3n'), { rejected: 'playlist' });
  for (const path of ['discover', 'discover/sets/charts-top:all-music', 'stream', 'you/likes', 'search?q=forss', 'search/sounds?q=x', 'upload', 'settings/account', 'forss', 'forss/tracks', 'forss/likes', 'forss/flickermood/comments', '']) {
    const got = B.parseSoundCloud('https://soundcloud.com/' + path);
    assert.ok(got && got.rejected && !got.songUuid, path + ' -> ' + JSON.stringify(got));
  }
  assert.deepEqual(B.parseSoundCloud('https://on.soundcloud.com/a/b'), { rejected: 'other' });
  // Not SoundCloud at all: the widget host, the API host and look-alikes are not parsed as tracks.
  for (const raw of ['https://w.soundcloud.com/player/?url=x', 'https://api.soundcloud.com/tracks/1', 'https://soundcloud.com.evil.test/a/b', 'https://notsoundcloud.com/a/b', 'https://suno.com/song/x', 'not a url']) {
    assert.equal(B.parseSoundCloud(raw), null, raw);
  }
});

test('identity helpers: link, stage / public projection and slug fallback', () => {
  const row = { id: 'r1', songUuid: 'sc-forss/flickermood', trackType: 'soundcloud', soundcloudUrl: 'https://soundcloud.com/forss/flickermood', title: 'Flickermood', artist: 'Forss', coverUrl: 'https://i1.sndcdn.com/artworks-000-t500x500.jpg', status: 'queued' };
  assert.equal(B.songLink(row), 'https://soundcloud.com/forss/flickermood');
  assert.equal(B.cover(row), 'https://i1.sndcdn.com/artworks-000-t500x500.jpg');
  assert.equal(B.cover({ songUuid: 'sc-forss/flickermood' }), '', 'no cover is guessed for SoundCloud');
  const p = B.project(row);
  assert.deepEqual([p.songUuid, p.originalUrl, p.coverUrl], ['sc-forss/flickermood', 'https://soundcloud.com/forss/flickermood', row.coverUrl]);
  // A stored URL that names another track is not trusted; the ID's own path is used.
  assert.equal(B.soundCloudUrl({ songUuid: 'sc-a/b', soundcloudUrl: 'https://soundcloud.com/x/y' }), 'https://soundcloud.com/a/b');
  assert.equal(B.soundCloudUrl({ songUuid: 'sc-a/b/s-tok', soundcloudUrl: 'https://soundcloud.com/a/b/s-ToK' }), 'https://soundcloud.com/a/b/s-ToK');
  assert.equal(B.songLink({ songUuid: 'scshort-AbC12' }), 'https://on.soundcloud.com/AbC12');
  assert.equal(B.songLink({ songUuid: 'scshort-AbC12', originalUrl: 'https://soundcloud.app.goo.gl/AbC12' }), 'https://soundcloud.app.goo.gl/AbC12');
  assert.deepEqual(B.soundCloudSlug('sc-some-artist/my_cool-track'), { title: 'My Cool Track', artist: 'Some Artist' });
  assert.deepEqual(B.soundCloudSlug('scshort-AbC12'), { title: 'SoundCloud link · AbC12', artist: 'SoundCloud' });
  const pub = B.workerPayload({ tracks: [row], nowPlaying: null, preCue: null }).data.tracks[0];
  assert.equal(pub.originalUrl, 'https://soundcloud.com/forss/flickermood');
});

test('public /queue never carries a private SoundCloud secret token; stage and remote projections keep the full link', () => {
  const secret = { id: 'p1', songUuid: 'sc-some-artist/private-cut/s-abc123xyz', trackType: 'soundcloud', soundcloudUrl: 'https://soundcloud.com/some-artist/private-cut/s-AbC123xyZ', originalUrl: 'https://soundcloud.com/some-artist/private-cut/s-AbC123xyZ', title: 'Private Cut', artist: 'Some Artist', status: 'queued' };
  const st = { tracks: [{ ...secret, status: 'playing' }, { ...secret, id: 'p2' }], nowPlaying: { ...secret }, preCue: { ...secret, id: 'p2' }, submissionsOpen: true };
  const out = B.workerPayload(st);
  assert.doesNotMatch(JSON.stringify(out), /s-abc123xyz/i, 'no token anywhere in the published queue');
  for (const p of [out.data.nowPlaying, out.data.preCue, ...out.data.tracks]) {
    assert.deepEqual([p.songUuid, p.originalUrl, p.title], ['sc-some-artist/private-cut', '', 'Private Cut']);
  }
  assert.equal(B.project(secret).originalUrl, 'https://soundcloud.com/some-artist/private-cut/s-AbC123xyZ', 'host-side projection (stage, ?remote=1) is unchanged');
  assert.equal(B.snapshot(st, {}, {}).nowPlaying.songUuid, secret.songUuid);
});

test('AiuSlots: sc-* / scshort-* rows keep their type and link but are skipped by buildPlayedSunoPayload', () => {
  const SUNO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const snap = Slots.snapshot({ id: 's1', songUuid: 'sc-forss/flickermood', title: 'Flickermood', artist: 'Forss', soundcloudUrl: 'https://soundcloud.com/forss/flickermood' });
  assert.deepEqual([snap.trackType, snap.source, snap.originalUrl, snap.soundcloudUrl], ['soundcloud', 'soundcloud', 'https://soundcloud.com/forss/flickermood', 'https://soundcloud.com/forss/flickermood']);
  assert.equal(Slots.snapshot({ id: 's2', songUuid: 'scshort-AbC12', title: 'x', artist: 'y' }).originalUrl, '', 'an unresolved short link never gets a suno.com URL');

  const played = [
    { title: 'Suno One', artist: '@A', songUuid: SUNO, url: 'https://suno.com/song/' + SUNO, startedAt: 1 },
    { key: 'sc-forss/flickermood', songUuid: 'sc-forss/flickermood', trackType: 'soundcloud', source: 'soundcloud', title: 'Flickermood', artist: 'Forss', url: 'https://soundcloud.com/forss/flickermood', startedAt: 2 },
    { key: 'scshort-AbC12', songUuid: 'scshort-AbC12', trackType: 'soundcloud', title: 'SoundCloud link · AbC12', url: 'https://on.soundcloud.com/AbC12', startedAt: 3 },
    // Typed by ID only, and a slug that happens to contain a UUID: still never a Suno clip.
    { songUuid: 'sc-someone/' + SUNO, title: 'UUID slug', url: 'https://soundcloud.com/someone/' + SUNO, startedAt: 4 },
    { title: 'YT', source: 'youtube', songUuid: 'yt-dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', startedAt: 5 }
  ];
  const payload = Slots.buildPlayedSunoPayload(played, { showTitle: 'T', exportedAt: '2027-01-02T00:00:00.000Z' });
  assert.deepEqual(payload.sunoClipIds, [SUNO]);
  assert.deepEqual(payload.tracks.map((t) => t.source), ['suno', 'youtube']);
  assert.doesNotMatch(JSON.stringify(payload), /soundcloud|sc-|scshort-/);
  // Copy Full Setlist still lists them, with their links.
  const text = Slots.formatPlayedSetlistText(played, 'Set');
  assert.match(text, /2\. Flickermood — Forss \| https:\/\/soundcloud\.com\/forss\/flickermood/);
  assert.match(text, /3\. SoundCloud link · AbC12 \| https:\/\/on\.soundcloud\.com\/AbC12/);
  assert.equal(Slots.formatNowPlayingChatLine(played[1]), 'Now Playing: Flickermood — Forss | https://soundcloud.com/forss/flickermood');
});

test('deck shell: one SoundCloud frame, widget src, postMessage bridge, mutual exclusion, SC badge, bridge schema 15 kept', () => {
  assert.equal(indexHtml.split('id="soundcloudWrap"').length, 2);
  assert.equal(indexHtml.split('id="soundcloudEmbedFrame"').length, 2);
  assert.match(indexHtml, /id="soundcloudEmbedFrame"[\s\S]{0,160}src="about:blank"[\s\S]{0,120}allow="autoplay; encrypted-media"/);
  assert.match(indexHtml, /SC_WIDGET_ORIGIN \+ '\/player\/\?url=' \+ encodeURIComponent\(trackUrl\) \+ '&auto_play=' \+ \(play \? 'true' : 'false'\) \+\s*'&visual=true&show_teaser=false&buying=false&sharing=false&download=false'/);
  assert.match(indexHtml, /const SC_WIDGET_ORIGIN = 'https:\/\/w\.soundcloud\.com';/);
  assert.match(indexHtml, /const SC_WIDGET_EVENTS = \['ready', 'play', 'pause', 'playProgress', 'finish', 'error'\];/);
  assert.match(indexHtml, /sendSoundCloud\('getDuration'\)/);
  assert.match(indexHtml, /sendSoundCloud\('seekTo', at\)/);
  assert.match(indexHtml, /\(origin !== SC_WIDGET_ORIGIN && origin !== location\.origin\) \|\| e\.source !== scFrame\.contentWindow/);
  assert.match(indexHtml, /onTrackEnded\('soundcloud-ended'\)/);
  assert.match(indexHtml, /onTrackEnded\('soundcloud-wallclock'\)/);
  assert.match(indexHtml, /function stopAllPlayers\(\) \{\s*clearEmbedTimer\(\);\s*stopNative\(\);\s*stopEmbed\(\);\s*stopYouTube\(\);\s*stopSoundCloud\(\);\s*\}/);
  assert.match(indexHtml, /document\.getElementById\('embedWrap'\)\.classList\.toggle\('hidden', native \|\| yt \|\| sc\);/);
  assert.equal(indexHtml.split("ttype === 'soundcloud' ? ' · SC' : ''").length, 4, 'SC badge next to YT / FILE in Up Next, Active Playlist and Party Playlist');
  assert.match(indexHtml, /const SUNO_BRIDGE_SCHEMA = 15;/);
  assert.match(indexHtml, /dataset\.partyPlaylistVersion = 'v15';/);
  assert.match(indexHtml, /'https:\/\/soundcloud\.com\/oembed\?format=json&url=' \+ encodeURIComponent\(link\)/);
  assert.match(indexHtml, /const sc = SCB\.parseSoundCloud\(/);
  assert.match(stageJs, /const SC_RE = \/\^sc\(\?:short\)\?-\/;/);
  assert.match(stageJs, /const wantVideo = !!\(m && !soundcloud && s\.stageVideo !== false && !clock\.idle\);/);
});

// ---- Worker 3.8.0 /resolve

let fixtureNumber = 0;
async function workerFixture(run) {
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(workerSource).toString('base64') + '#soundcloud-' + (++fixtureNumber))).default;
  const realFetch = globalThis.fetch;
  const calls = [];
  const state = { redirects: {}, oembed: { status: 200, body: { title: 'Flickermood by Forss', author_name: 'Forss', thumbnail_url: 'https://i1.sndcdn.com/artworks-000067273316-smsiqx-t500x500.jpg' } } };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.href);
    assert.equal((init && init.redirect) || 'follow', url.origin === 'https://soundcloud.com' ? 'follow' : 'manual', 'short links are followed by hand: ' + url.href);
    if (url.origin === 'https://soundcloud.com') {
      assert.equal(url.pathname, '/oembed', 'only oEmbed is read on soundcloud.com: ' + url.href);
      assert.equal(url.searchParams.get('format'), 'json');
      return new Response(JSON.stringify(state.oembed.body), { status: state.oembed.status, headers: { 'Content-Type': 'application/json' } });
    }
    const hit = state.redirects[url.origin + url.pathname];
    if (hit === undefined) return new Response('not found', { status: 404 });
    if (typeof hit === 'object') return new Response(hit.html, { status: 200, headers: { 'Content-Type': 'text/html' } });
    return new Response(null, { status: 302, headers: { Location: hit } });
  };
  const resolve = async (link) => {
    const res = await worker.fetch(new Request('https://worker-fixture.invalid/resolve?url=' + encodeURIComponent(link)), {}, {});
    assert.match(res.headers.get('Content-Type') || '', /application\/json/);
    return { status: res.status, body: await res.json() };
  };
  try {
    await run(state, resolve, calls, worker);
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('Worker 3.8.0: health reports the version', async () => {
  await workerFixture(async (state, resolve, calls, worker) => {
    const res = await worker.fetch(new Request('https://worker-fixture.invalid/'), {}, {});
    assert.equal((await res.json()).version, '3.8.0');
    assert.match(workerSource, /const VERSION = '3\.8\.0';/);
  });
});

test('Worker /resolve: a soundcloud.com track is canonicalised without a page fetch and described by oEmbed', async () => {
  await workerFixture(async (state, resolve, calls) => {
    const r = await resolve('https://www.soundcloud.com/Forss/Flickermood?utm_source=clipboard&si=abc');
    assert.equal(r.status, 200);
    assert.deepEqual(
      { ok: r.body.ok, provider: r.body.provider, songUuid: r.body.songUuid, canonicalUrl: r.body.canonicalUrl, title: r.body.title, artist: r.body.artist, coverUrl: r.body.coverUrl },
      { ok: true, provider: 'soundcloud', songUuid: 'sc-forss/flickermood', canonicalUrl: 'https://soundcloud.com/forss/flickermood', title: 'Flickermood', artist: 'Forss', coverUrl: 'https://i1.sndcdn.com/artworks-000067273316-smsiqx-t500x500.jpg' }
    );
    assert.deepEqual(calls, ['https://soundcloud.com/oembed?format=json&url=' + encodeURIComponent('https://soundcloud.com/forss/flickermood')]);
    // Answered from memory the second time.
    const again = await resolve('https://www.soundcloud.com/Forss/Flickermood?utm_source=clipboard&si=abc');
    assert.equal(again.body.cached, true);
    assert.equal(calls.length, 1);
    assert.equal(B.parseSoundCloud(r.body.canonicalUrl).songUuid, r.body.songUuid, 'Worker and deck agree on the ID');
  });
});

test('Worker /resolve: on.soundcloud.com and soundcloud.app.goo.gl redirects are followed to the track, then oEmbed', async () => {
  await workerFixture(async (state, resolve, calls) => {
    state.redirects['https://on.soundcloud.com/AbC12xyZ9'] = 'https://soundcloud.com/forss/flickermood?si=deadbeef&utm_source=clipboard&utm_medium=text&utm_campaign=social_sharing';
    const r = await resolve('https://on.soundcloud.com/AbC12xyZ9');
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.provider, r.body.songUuid, r.body.canonicalUrl, r.body.title, r.body.artist], ['soundcloud', 'sc-forss/flickermood', 'https://soundcloud.com/forss/flickermood', 'Flickermood', 'Forss']);
    assert.deepEqual(calls, ['https://on.soundcloud.com/AbC12xyZ9', 'https://soundcloud.com/oembed?format=json&url=' + encodeURIComponent('https://soundcloud.com/forss/flickermood')]);

    // Two hops, a private share link at the end, and an oEmbed that will not describe it: still resolved.
    calls.length = 0;
    state.redirects['https://soundcloud.app.goo.gl/QwEr7'] = 'https://on.soundcloud.com/HopTwo22';
    state.redirects['https://on.soundcloud.com/HopTwo22'] = 'https://m.soundcloud.com/Some-Artist/private-cut/s-AbC123xyZ?si=1';
    state.oembed = { status: 404, body: {} };
    const p = await resolve('soundcloud.app.goo.gl/QwEr7');
    assert.equal(p.status, 200);
    assert.deepEqual([p.body.ok, p.body.songUuid, p.body.canonicalUrl, p.body.title, p.body.artist, p.body.coverUrl], [true, 'sc-some-artist/private-cut/s-abc123xyz', 'https://soundcloud.com/some-artist/private-cut/s-AbC123xyZ', null, null, null]);
    assert.deepEqual(calls.slice(0, 2), ['https://soundcloud.app.goo.gl/QwEr7', 'https://on.soundcloud.com/HopTwo22']);

    // A short link that answers with a page: its canonical link names the track.
    state.oembed = { status: 200, body: { title: 'Page Track by Page Artist', author_name: 'Page Artist', thumbnail_url: 'http://insecure.example/x.jpg' } };
    state.redirects['https://on.soundcloud.com/PageOne1'] = { html: '<html><head><link rel="canonical" href="https://soundcloud.com/page-artist/page-track"></head></html>' };
    const c = await resolve('https://on.soundcloud.com/PageOne1');
    assert.deepEqual([c.status, c.body.songUuid, c.body.title, c.body.artist, c.body.coverUrl], [200, 'sc-page-artist/page-track', 'Page Track', 'Page Artist', null]);
  });
});

test('Worker /resolve: 400 JSON for a redirect off SoundCloud, a set, and a non-track page; nothing off-host is fetched', async () => {
  await workerFixture(async (state, resolve, calls) => {
    state.redirects['https://on.soundcloud.com/Evil0001'] = 'https://evil.example/steal?x=1';
    const off = await resolve('https://on.soundcloud.com/Evil0001');
    assert.deepEqual([off.status, off.body.ok, off.body.error], [400, false, 'not_soundcloud']);
    assert.deepEqual(calls, ['https://on.soundcloud.com/Evil0001'], 'the off-site address is never requested');

    calls.length = 0;
    state.redirects['https://on.soundcloud.com/SetLink01'] = 'https://soundcloud.com/forss/sets/soulhack?si=1';
    const set = await resolve('https://on.soundcloud.com/SetLink01');
    assert.deepEqual([set.status, set.body.ok, set.body.error], [400, false, 'playlist']);
    const direct = await resolve('https://soundcloud.com/forss/sets/soulhack');
    assert.deepEqual([direct.status, direct.body.error], [400, 'playlist']);
    assert.ok(!calls.some((u) => u.includes('/oembed')), 'a set is never sent to oEmbed');

    for (const link of ['https://soundcloud.com/discover', 'https://soundcloud.com/stream', 'https://soundcloud.com/you/likes', 'https://soundcloud.com/search?q=x', 'https://soundcloud.com/upload', 'https://soundcloud.com/settings', 'https://soundcloud.com/forss']) {
      const r = await resolve(link);
      assert.deepEqual([r.status, r.body.ok, r.body.error], [400, false, 'not_a_song_link'], link);
    }
    const dead = await resolve('https://on.soundcloud.com/Gone0000');
    assert.deepEqual([dead.status, dead.body.ok, dead.body.error], [404, false, 'short_link_unresolved']);
    // Hosts outside the allow-list never reach the SoundCloud path (and stay refused as before).
    for (const link of ['https://w.soundcloud.com/player/?url=x', 'https://api.soundcloud.com/tracks/1', 'https://soundcloud.com.evil.example/a/b']) {
      const r = await resolve(link);
      assert.deepEqual([r.status, r.body.error], [400, 'not_suno'], link);
    }
  });
});
