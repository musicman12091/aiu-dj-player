// Slot machine for Now Playing / Pre-cue / Playlist.
// Run: node --test tools/deck-slots.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const slots = require('../deck-slots.js');

const AAA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BBB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CCC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DDD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function row(id, uuid, title, status) {
  return {
    id: id,
    songUuid: uuid,
    title: title,
    artist: 'A',
    originalUrl: 'https://suno.com/song/' + uuid,
    status: status || 'queued',
    titled: true,
    durationSeconds: 30
  };
}

test('seal parks the next playlist song in Pre-cue, not the song that is playing', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    // The bug: Pre-cue was never a slot, so the "next" row is the song already playing.
    preCue: { id: 'a', songUuid: AAA, title: 'Alpha' },
    tracks: [
      row('a', AAA, 'Alpha', 'queued'),
      row('b', BBB, 'Bravo', 'queued'),
      row('c', CCC, 'Charlie', 'queued')
    ]
  };
  slots.seal(state);
  assert.equal(state.tracks.find((t) => t.id === 'a').status, 'playing');
  assert.equal(state.preCue.id, 'b');
  assert.equal(state.preCue.songUuid, BBB);
  assert.notEqual(state.preCue.songUuid, state.nowPlaying.songUuid);
});

test('each advance plays the Pre-cue song and refills Pre-cue from Playlist', () => {
  const state = {
    nowPlaying: null,
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha'),
      row('b', BBB, 'Bravo'),
      row('c', CCC, 'Charlie')
    ]
  };
  const heard = [];
  for (let i = 0; i < 3; i++) {
    slots.seal(state);
    const cue = state.preCue;
    assert.ok(cue, 'a song is armed in Pre-cue before the advance');
    if (state.nowPlaying) {
      assert.notEqual(cue.id, state.nowPlaying.id);
      assert.notEqual(cue.songUuid, state.nowPlaying.songUuid);
    }
    const track = state.tracks.find((t) => t.id === cue.id);
    slots.commitPlayed(state, track, 1_000 + i);
    heard.push(state.nowPlaying.songUuid);
  }
  assert.deepEqual(heard, [AAA, BBB, CCC]);
  assert.equal(state.tracks.find((t) => t.id === 'a').status, 'played');
  assert.equal(state.tracks.find((t) => t.id === 'b').status, 'played');
  assert.equal(state.tracks.find((t) => t.id === 'c').status, 'playing');
  assert.equal(state.preCue, null);
});

test('a same-uuid copy is not Pre-cue while a different song is still queued', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha', startedAt: 5 },
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('a2', AAA, 'Alpha again'),
      row('b', BBB, 'Bravo'),
      row('c', CCC, 'Charlie')
    ]
  };
  slots.seal(state);
  assert.equal(state.preCue.id, 'b');
  slots.commitPlayed(state, state.tracks.find((t) => t.id === 'b'), 50);
  assert.equal(state.nowPlaying.songUuid, BBB);
  assert.notEqual(state.preCue.songUuid, BBB);
});

test('an intentional repeat can be Pre-cue only when nothing else is left', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('a2', AAA, 'Alpha again')
    ]
  };
  slots.seal(state);
  assert.equal(state.preCue.id, 'a2');
  assert.equal(state.preCue.songUuid, AAA);
});

test('Play Next arms that song as Pre-cue without dropping the previous one from Playlist', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('b', BBB, 'Bravo'),
      row('c', CCC, 'Charlie')
    ]
  };
  slots.seal(state);
  assert.equal(state.preCue.id, 'b');
  const charlie = state.tracks.find((t) => t.id === 'c');
  charlie.status = 'queued';
  state.preCue = slots.snapshot(charlie);
  slots.seal(state);
  assert.equal(state.preCue.id, 'c');
  assert.equal(state.tracks.find((t) => t.id === 'b').status, 'queued');
  slots.commitPlayed(state, charlie, 80);
  assert.equal(state.nowPlaying.id, 'c');
  assert.equal(state.preCue.id, 'b');
});

test('remote sync cannot put the song playing on this deck back into Pre-cue', () => {
  const local = {
    nowPlaying: { id: 'b', songUuid: BBB, title: 'Bravo', startedAt: 20 },
    preCue: { id: 'c', songUuid: CCC, title: 'Charlie' },
    tracks: [
      row('a', AAA, 'Alpha', 'played'),
      row('b', BBB, 'Bravo', 'playing'),
      row('c', CCC, 'Charlie'),
      row('d', DDD, 'Delta')
    ]
  };
  const remote = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: { id: 'b', songUuid: BBB, title: 'Bravo' },
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('b', BBB, 'Bravo', 'queued'),
      row('c', CCC, 'Charlie', 'queued'),
      row('d', DDD, 'Delta', 'queued')
    ]
  };
  const out = slots.reconcileRemote(local, remote, { playingLocally: true });
  assert.equal(out.nowPlaying.id, 'b');
  assert.equal(out.nowPlaying.songUuid, BBB);
  assert.ok(out.preCue);
  assert.notEqual(out.preCue.id, 'b');
  assert.notEqual(out.preCue.songUuid, BBB);
  assert.equal(out.preCue.id, 'c');
  assert.equal(out.tracks.find((t) => t.id === 'b').status, 'playing');
});

test('sync with no local Pre-cue still refuses the playing song and arms the next different one', () => {
  const local = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: null,
    tracks: [row('a', AAA, 'Alpha', 'playing'), row('b', BBB, 'Bravo')]
  };
  const remote = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: { id: 'a', songUuid: AAA, title: 'Alpha' },
    tracks: [row('a', AAA, 'Alpha', 'queued'), row('b', BBB, 'Bravo', 'queued')]
  };
  const out = slots.reconcileRemote(local, remote, { playingLocally: true });
  assert.equal(out.preCue.id, 'b');
  assert.equal(out.tracks.find((t) => t.id === 'a').status, 'playing');
});

test('mixed Suno, YouTube and local audio file tracks preserve trackType and URLs through seal and commitPlayed', () => {
  const yt = { id: 'yt1', songUuid: 'yt-dQw4w9WgXcQ', trackType: 'youtube', youtubeId: 'dQw4w9WgXcQ', title: 'YouTube · dQw4w9WgXcQ', artist: 'YouTube', originalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'queued', titled: true };
  const lf = { id: 'f1', songUuid: 'file-f1', trackType: 'file', fileName: 'tone.wav', fileMime: 'audio/wav', title: 'tone', artist: 'Local Audio', originalUrl: '', status: 'queued', titled: true };
  const state = { nowPlaying: null, preCue: null, tracks: [row('a', AAA, 'Alpha'), yt, lf] };
  slots.seal(state);
  assert.equal(state.preCue.id, 'a');
  assert.equal(state.preCue.trackType, 'suno');
  slots.commitPlayed(state, state.tracks[0], 100);
  assert.equal(state.preCue.id, 'yt1');
  assert.equal(state.preCue.trackType, 'youtube');
  assert.equal(state.preCue.youtubeId, 'dQw4w9WgXcQ');
  assert.equal(state.preCue.originalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  slots.commitPlayed(state, state.tracks[1], 200);
  assert.equal(state.nowPlaying.trackType, 'youtube');
  assert.equal(state.preCue.id, 'f1');
  assert.equal(state.preCue.trackType, 'file');
  assert.equal(state.preCue.originalUrl, '');
  slots.commitPlayed(state, state.tracks[2], 300);
  assert.equal(state.nowPlaying.trackType, 'file');
  assert.equal(state.nowPlaying.fileName, 'tone.wav');
  assert.equal(state.preCue, null);
});

test('v5.0 swapToPreCue: swaps with populated preCue (displaced moves to playlist[0]) and handles null preCue without inserting null', () => {
  const yt = { id: 'yt1', songUuid: 'yt-dQw4w9WgXcQ', trackType: 'youtube', source: 'youtube', youtubeId: 'dQw4w9WgXcQ', title: 'YouTube Track', artist: 'YouTube', originalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'queued', titled: true };
  const lf = { id: 'f1', songUuid: 'file-f1', trackType: 'file', source: 'file', fileName: 'drop.mp3', fileMime: 'audio/mpeg', title: 'drop', artist: 'Local Audio', originalUrl: '', status: 'queued', titled: true };

  // Case A: preCue is null -> promote chosen without inserting null
  const stateNull = {
    nowPlaying: row('np', AAA, 'Now Playing', 'playing'),
    preCue: null,
    tracks: [row('np', AAA, 'Now Playing', 'playing'), row('b', BBB, 'Bravo', 'queued'), yt, lf]
  };
  const rNull = slots.swapToPreCue(stateNull, 'f1');
  assert.equal(rNull.swapped, true);
  assert.equal(rNull.displaced, null);
  assert.equal(stateNull.preCue.id, 'f1');
  assert.equal(stateNull.preCue.source, 'file');
  const remNull = slots.remainingPlaylist(stateNull);
  assert.equal(remNull.some((t) => t === null || t === undefined), false);
  assert.deepEqual(remNull.map((t) => t.id), ['b', 'yt1']);

  // Case B: preCue is populated (f1) -> swap yt1 into preCue, displaced f1 lands at playlist[0]
  const rPop = slots.swapToPreCue(stateNull, 'yt1');
  assert.equal(rPop.swapped, true);
  assert.equal(rPop.displaced.id, 'f1');
  assert.equal(stateNull.preCue.id, 'yt1');
  assert.equal(stateNull.preCue.source, 'youtube');
  const remPop = slots.remainingPlaylist(stateNull);
  assert.equal(remPop.some((t) => t === null || t === undefined), false);
  assert.deepEqual(remPop.map((t) => t.id), ['f1', 'b']);

  // Case C: swap Suno track b into preCue -> displaced yt1 moves to playlist[0], source === 'suno'
  const rSuno = slots.swapToPreCue(stateNull, 'b');
  assert.equal(rSuno.swapped, true);
  assert.equal(stateNull.preCue.id, 'b');
  assert.equal(stateNull.preCue.source, 'suno');
  assert.deepEqual(slots.remainingPlaylist(stateNull).map((t) => t.id), ['yt1', 'f1']);
});
