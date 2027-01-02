// Now Playing / Pre-cue / Playlist.
// Pre-cue is the only song an advance is allowed to start. It is never the song
// already in the embed. The deck and tools/deck-slots.test.mjs both use this file.
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AiuSlots = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function inferTrackType(track) {
    if (track) {
      var s = track.source || track.trackType;
      if (s === 'placeholder' || s === 'youtube' || s === 'file' || s === 'suno' || s === 'soundcloud') return s;
    }
    var uuid = (track && track.songUuid) || '';
    if (uuid.indexOf('yt-') === 0) return 'youtube';
    if (uuid.indexOf('sc-') === 0 || uuid.indexOf('scshort-') === 0) return 'soundcloud';
    if (uuid.indexOf('file-') === 0) return 'file';
    return 'suno';
  }

  function parsePlaceholder(line) {
    if (typeof line !== 'string' || /:\/\/|www\.|\b[\w.-]+\.[a-z]{2,}\//i.test(line)) return null;
    const match = /^([^\s](?:.*\S)?) - (@[\p{L}\p{M}\p{N}_.-]+)$/u.exec(line);
    return match ? { kind: 'placeholder', title: match[1], artist: match[2] } : null;
  }

  function formatActiveList(state) {
    const rows = remainingPlaylist(state);
    if (state.preCue) rows.unshift(state.preCue);
    return rows.map(function (track) {
      const artist = String(track.artist || '').trim();
      const label = track.title + (artist ? ' - ' + (artist.startsWith('@') ? '' : '@') + artist : '');
      return label + (track.originalUrl ? ' | ' + track.originalUrl : '');
    }).join('\n');
  }

  function snapshot(track) {
    if (!track) return null;
    var uuid = track.songUuid || '';
    var ttype = inferTrackType(track);
    var defaultUrl = ttype === 'youtube' && track.youtubeId
      ? 'https://www.youtube.com/watch?v=' + track.youtubeId
      : ttype === 'file' || ttype === 'placeholder'
      ? ''
      : ttype === 'soundcloud'
      ? (track.soundcloudUrl || '')
      : (uuid ? 'https://suno.com/song/' + uuid : '');
    var dur = typeof track.durationSeconds === 'number' && isFinite(track.durationSeconds) && track.durationSeconds > 0
      ? track.durationSeconds
      : null;
    var out = {
      id: track.id,
      songUuid: uuid,
      trackType: ttype,
      source: ttype,
      title: track.title,
      artist: track.artist,
      originalUrl: track.originalUrl || defaultUrl,
      startedAt: track.startedAt || null,
      durationSeconds: dur,
      coverUrl: track.coverUrl || null,
      submittedBy: track.submittedBy || null,
      blurb: track.blurb || null
    };
    if (track.youtubeId) out.youtubeId = track.youtubeId;
    if (track.soundcloudUrl) out.soundcloudUrl = track.soundcloudUrl;
    if (track.fileName) out.fileName = track.fileName;
    if (track.fileMime) out.fileMime = track.fileMime;
    return out;
  }

  function queuedExcept(state, np) {
    var out = [];
    var tracks = state.tracks || [];
    for (var i = 0; i < tracks.length; i++) {
      var t = tracks[i];
      if (!t || t.status !== 'queued') continue;
      if (np && t.id === np.id) continue;
      out.push(t);
    }
    return out;
  }

  // Remaining Active Playlist rows (all queued tracks except the currently armed Pre-cue).
  function remainingPlaylist(state) {
    var out = [];
    var tracks = (state && state.tracks) || [];
    var cueId = state && state.preCue ? state.preCue.id : null;
    var npId = state && state.nowPlaying ? state.nowPlaying.id : null;
    for (var i = 0; i < tracks.length; i++) {
      var t = tracks[i];
      if (!t || t.status !== 'queued') continue;
      if (npId && t.id === npId) continue;
      if (cueId && t.id === cueId) continue;
      out.push(t);
    }
    return out;
  }

  // A different song still waiting. Same-uuid copies are not "next" while one of
  // these exists — that copy is what made auto-next restart the embed.
  function differentQueued(state, np, exceptId) {
    var rows = queuedExcept(state, np);
    for (var i = 0; i < rows.length; i++) {
      var t = rows[i];
      if (exceptId && t.id === exceptId) continue;
      if (!np || t.songUuid !== np.songUuid) return t;
    }
    return null;
  }

  function rowById(state, id) {
    if (!id) return null;
    var tracks = state.tracks || [];
    for (var i = 0; i < tracks.length; i++) {
      if (tracks[i] && tracks[i].id === id) return tracks[i];
    }
    return null;
  }

  function isValidCue(state) {
    var cue = state.preCue;
    var np = state.nowPlaying;
    if (!cue || !cue.id) return false;
    if (np && cue.id === np.id) return false;
    var row = rowById(state, cue.id);
    if (!row || row.status !== 'queued') return false;
    if (np && cue.songUuid === np.songUuid && differentQueued(state, np, cue.id)) return false;
    return true;
  }

  // The audible row is "playing". A Pre-cue that points at it is dropped.
  function normalize(state) {
    if (!state.tracks) state.tracks = [];
    // Purge any accidental null/falsy entries
    state.tracks = state.tracks.filter(Boolean);
    var np = state.nowPlaying;
    if (np && np.id) {
      for (var i = 0; i < state.tracks.length; i++) {
        var t = state.tracks[i];
        if (!t) continue;
        if (t.id === np.id) {
          if (t.status !== 'failed' && t.status !== 'played' && t.status !== 'incoming') t.status = 'playing';
        } else if (t.status === 'playing') {
          t.status = 'played';
        }
      }
    }
    if (isValidCue(state)) state.preCue = snapshot(rowById(state, state.preCue.id));
    else state.preCue = null;
    return state;
  }

  function fillPreCue(state) {
    normalize(state);
    if (state.preCue) return state.preCue;
    var np = state.nowPlaying;
    var row = differentQueued(state, np, null);
    if (!row) {
      var same = queuedExcept(state, np);
      row = same.length ? same[0] : null;
    }
    state.preCue = row ? snapshot(row) : null;
    return state.preCue;
  }

  function seal(state) {
    normalize(state);
    fillPreCue(state);
    return state;
  }

  // Null-safe 1-click Swap to Up Next:
  // - If state.preCue exists (and has a queued row): displace old preCue to playlist[0]
  //   and promote the chosen track to state.preCue.
  // - If state.preCue is null: promote chosen track to state.preCue and splice it out of
  //   remainingPlaylist (never insert null into state.tracks).
  function swapToPreCue(state, trackId) {
    if (!state || !state.tracks || !trackId) return { swapped: false, preCue: state ? state.preCue : null, displaced: null };
    state.tracks = state.tracks.filter(Boolean);
    var chosenIdx = -1;
    for (var i = 0; i < state.tracks.length; i++) {
      if (state.tracks[i] && state.tracks[i].id === trackId) {
        chosenIdx = i;
        break;
      }
    }
    if (chosenIdx === -1) return { swapped: false, preCue: state.preCue || null, displaced: null };
    var chosen = state.tracks[chosenIdx];
    if (chosen.status !== 'queued') return { swapped: false, preCue: state.preCue || null, displaced: null };
    if (state.nowPlaying && state.nowPlaying.id === chosen.id) return { swapped: false, preCue: state.preCue || null, displaced: null };
    if (state.preCue && state.preCue.id === chosen.id) return { swapped: false, preCue: state.preCue, displaced: null };

    var oldCueRow = state.preCue ? rowById(state, state.preCue.id) : null;
    if (oldCueRow && oldCueRow.status !== 'queued') oldCueRow = null;

    // Remove chosen from its current position
    state.tracks.splice(chosenIdx, 1);

    // If an old preCue existed, remove it from its old position so we can place it at playlist[0]
    if (oldCueRow) {
      var oldIdx = state.tracks.indexOf(oldCueRow);
      if (oldIdx !== -1) state.tracks.splice(oldIdx, 1);
    }

    // Find the first remaining queued index
    var firstQueuedIdx = -1;
    for (var j = 0; j < state.tracks.length; j++) {
      if (state.tracks[j] && state.tracks[j].status === 'queued') {
        firstQueuedIdx = j;
        break;
      }
    }
    var insertAt = firstQueuedIdx === -1 ? state.tracks.length : firstQueuedIdx;

    if (oldCueRow) {
      // chosen (new preCue) sits before oldCueRow, so oldCueRow is playlist[0]
      state.tracks.splice(insertAt, 0, chosen, oldCueRow);
    } else {
      // No old preCue: chosen becomes preCue (and is excluded from remainingPlaylist); no null inserted
      state.tracks.splice(insertAt, 0, chosen);
    }

    state.preCue = snapshot(chosen);
    return {
      swapped: true,
      preCue: state.preCue,
      displaced: oldCueRow ? snapshot(oldCueRow) : null
    };
  }

  function archivePrevious(state, incoming, now) {
    var prev = state.nowPlaying;
    if (!prev || (incoming && incoming.id === prev.id)) return;
    var row = rowById(state, prev.id);
    if (row) {
      if (row.status !== 'failed' && row.status !== 'played') {
        row.status = 'played';
        if (!row.startedAt) row.startedAt = prev.startedAt || now;
      }
    } else {
      var copy = snapshot(prev);
      copy.status = 'played';
      copy.titled = true;
      copy.startedAt = prev.startedAt || now;
      state.tracks.push(copy);
    }
  }

  // incoming has resolved and is allowed to become Now Playing.
  // The old Now Playing goes to Played. Pre-cue refills from Playlist.
  function commitPlayed(state, track, now) {
    if (!track) return null;
    archivePrevious(state, track, now);
    var sameRow = state.nowPlaying && state.nowPlaying.id === track.id;
    track.status = 'playing';
    if (!sameRow || !track.startedAt) track.startedAt = now || Date.now();
    state.nowPlaying = snapshot(track);
    if (state.preCue && (state.preCue.id === track.id || state.preCue.songUuid === track.songUuid)) {
      state.preCue = null;
    }
    seal(state);
    return state.nowPlaying;
  }

  // While this deck is the one making sound, a saved queue must not arm the
  // audible song as Pre-cue (that is the repeat). A Pre-cue this deck already
  // armed wins over a stale remote cue.
  function reconcileRemote(local, remote, opts) {
    var playingLocally = !!(opts && opts.playingLocally && local && local.nowPlaying);
    var state = {
      nowPlaying: remote && remote.nowPlaying ? Object.assign({}, remote.nowPlaying) : null,
      preCue: remote && remote.preCue ? Object.assign({}, remote.preCue) : null,
      tracks: remote && remote.tracks ? remote.tracks : []
    };
    if (playingLocally) {
      state.nowPlaying = Object.assign({}, local.nowPlaying);
      state.preCue = null;
      normalize(state);
      if (local.preCue) {
        state.preCue = Object.assign({}, local.preCue);
        if (!isValidCue(state)) state.preCue = null;
      }
      if (!state.preCue && remote && remote.preCue) {
        state.preCue = Object.assign({}, remote.preCue);
        if (!isValidCue(state)) state.preCue = null;
      }
    }
    return seal(state);
  }


  var UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  function extractUuid(raw) {
    if (!raw || typeof raw !== 'string') return null;
    var m = raw.match(UUID_RE);
    return m ? m[0].toLowerCase() : null;
  }

  function safeHttpUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    var s = raw.trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function formatNowPlayingChatLine(track) {
    if (!track || typeof track !== 'object') return '';
    var title = String(track.title || '').trim();
    if (!title) return '';
    var artist = String(track.artist || '').trim();
    var ttype = inferTrackType(track);
    var url = ttype === 'file' || ttype === 'placeholder' ? '' : safeHttpUrl(track.canonicalUrl || track.url || track.originalUrl);
    var out = 'Now Playing: ' + title;
    if (artist) out += ' — ' + artist;
    if (url) out += ' | ' + url;
    return out;
  }

  function buildPlayedSunoPayload(tracks, opts) {
    var list = Array.isArray(tracks) ? tracks : [];
    var showTitle = (opts && opts.showTitle) || 'AI: UNDERGROUND — Afterparty Setlist';
    var exportedAt = (opts && opts.exportedAt) || new Date().toISOString();
    var sunoClipIds = [];
    var seen = Object.create(null);
    var exportedTracks = [];

    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || typeof t !== 'object') continue;
      var ttype = inferTrackType(t);
      // SoundCloud rows (sc-*, scshort-*) stay in the Party Playlist and Copy Full Setlist only: the Suno
      // bridge payload (schema 15) carries neither the row nor a clip ID for them.
      if (ttype === 'soundcloud' || /^(?:sc|scshort)-/.test(String(t.songUuid || t.key || ''))) continue;
      var url = ttype === 'file' || ttype === 'placeholder' ? '' : safeHttpUrl(t.canonicalUrl || t.url || t.originalUrl);
      var clipId = null;
      if (ttype === 'suno') {
        clipId = extractUuid(t.clipId)
          || extractUuid(t.sunoId)
          || extractUuid(t.canonicalUrl)
          || extractUuid(t.url)
          || extractUuid(t.originalUrl)
          || extractUuid(t.songUuid);
        if (clipId && !seen[clipId]) {
          seen[clipId] = true;
          sunoClipIds.push(clipId);
        }
      }
      exportedTracks.push({
        title: String(t.title || '').trim() || 'Untitled',
        artist: String(t.artist || '').trim(),
        url: url || null,
        source: ttype,
        clipId: clipId,
        playedAt: t.startedAt || t.playedAt || null
      });
    }

    return {
      showTitle: showTitle,
      exportedAt: exportedAt,
      sunoClipIds: sunoClipIds,
      tracks: exportedTracks
    };
  }

  function formatPlayedSetlistText(tracks, showTitle) {
    var list = Array.isArray(tracks) ? tracks.filter(Boolean) : [];
    var header = (showTitle || 'AI: UNDERGROUND — Afterparty Setlist') + ' (' + new Date().toLocaleDateString() + ')';
    var lines = [];
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      var title = String(t.title || '').trim() || 'Untitled';
      var artist = String(t.artist || '').trim();
      var ttype = inferTrackType(t);
      var url = ttype === 'file' || ttype === 'placeholder' ? '' : safeHttpUrl(t.canonicalUrl || t.url || t.originalUrl);
      var line = (i + 1) + '. ' + title;
      if (artist) line += ' — ' + artist;
      if (url) line += ' | ' + url;
      lines.push(line);
    }
    return header + '\n' + lines.join('\n');
  }

  return {
    parsePlaceholder: parsePlaceholder,
    formatActiveList: formatActiveList,
    snapshot: snapshot,
    remainingPlaylist: remainingPlaylist,
    normalize: normalize,
    fillPreCue: fillPreCue,
    seal: seal,
    swapToPreCue: swapToPreCue,
    commitPlayed: commitPlayed,
    reconcileRemote: reconcileRemote,
    extractUuid: extractUuid,
    safeHttpUrl: safeHttpUrl,
    formatNowPlayingChatLine: formatNowPlayingChatLine,
    buildPlayedSunoPayload: buildPlayedSunoPayload,
    formatPlayedSetlistText: formatPlayedSetlistText
  };
});
