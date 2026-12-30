/* Pure validation, URL/UUID parsing, header helpers, Vault Shield verdicts and persisted-state
   sanitizers for AIU Suno Playlist Bridge (v6.1.2, deck contract v15).
   Shared across content-deck.js, popup.js, background.js, and Node unit tests.
   Never touches Discord or stores credentials/tokens. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AiuSunoBridgeCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const PLAYLIST_PATH_RE = /^\/playlist\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;
  const MAX_CLIPS_PER_SYNC = 200;
  const MAX_TITLE_LEN = 120;

  // Deck <-> bridge contract. A Host Deck build must send schemaVersion 15 AND carry
  // <html data-party-playlist-version="v15">; anything else is a stale cached tab and is refused.
  const SCHEMA_VERSION = 15;
  const PARTY_PLAYLIST_VERSION = 'v15';
  const ADD_BATCH_SIZE = 30;
  const CLIP_LOOKUP_CONCURRENCY = 4;
  const CLIP_LOOKUP_CHUNK = 40;
  const MAX_PLAYLIST_PAGES = 15;
  const MAX_LEDGER_PLAYLISTS = 20;
  const MAX_LEDGER_CLIPS = 1000;
  const MAX_NONCES = 40;
  const NONCE_TTL_MS = 24 * 60 * 60 * 1000;
  const STALE_DECK_ERROR = 'Stale Host Deck tab (pre-v15) blocked: nothing was sent to Suno. Close this tab and reopen the AIU Host Deck, then try again.';

  // Non-app subdomains (API, auth, CDN) and embed iframes are not interactive user tabs.
  const NON_APP_SUBDOMAINS = new Set([
    'studio-api.prod.suno.com',
    'studio-api-prod.suno.com',
    'studio-api.suno.com',
    'auth.suno.com',
    'clerk.suno.com',
    'cdn1.suno.com',
    'cdn2.suno.com'
  ]);

  function isSunoAppHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    if (!h) return false;
    if (NON_APP_SUBDOMAINS.has(h)) return false;
    if (h.startsWith('studio-api.') || h.startsWith('cdn')) return false;
    return h === 'suno.com' || h.endsWith('.suno.com');
  }

  function isSunoTabUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'https:') return false;
      if (!isSunoAppHost(u.hostname)) return false;
      if (/^\/embed(?:\/|$)/i.test(u.pathname)) return false;
      if (/^\/api(?:\/|$)/i.test(u.pathname) || /^\/a\/api(?:\/|$)/i.test(u.pathname)) return false;
      return true;
    } catch (err) {
      return false;
    }
  }

  function isDeckTabUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'musicman12091.github.io') {
        return u.pathname === '/aiu-dj-player' || u.pathname.startsWith('/aiu-dj-player/');
      }
      if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
        return true;
      }
      return false;
    } catch (err) {
      return false;
    }
  }

  // Accepts either a bare 36-char UUID or a suno.com/playlist/<uuid> link.
  // Rejects suno.com/song/<uuid>, YouTube URLs, malformed strings, etc.
  function parsePlaylistId(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s) return null;
    if (UUID_RE.test(s)) return s.toLowerCase();
    const withProto = /^https?:\/\//i.test(s) ? s : (/^(?:www\.|app\.)?suno\.(?:com|ai)\//i.test(s) ? 'https://' + s : '');
    if (!withProto) return null;
    try {
      const u = new URL(withProto);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      const host = u.hostname.toLowerCase().replace(/^(?:www|app)\./, '');
      if (host !== 'suno.com' && host !== 'suno.ai') return null;
      const m = PLAYLIST_PATH_RE.exec(u.pathname);
      return m ? m[1].toLowerCase() : null;
    } catch (err) {
      return null;
    }
  }

  function playlistUrl(playlistId) {
    const id = parsePlaylistId(String(playlistId || ''));
    return id ? 'https://suno.com/playlist/' + id : '';
  }

  function normalizeClipIdList(list, cap) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = Object.create(null);
    for (let i = 0; i < list.length && out.length < cap; i++) {
      const raw = typeof list[i] === 'string' ? list[i].trim() : '';
      if (!UUID_RE.test(raw)) continue;
      const id = raw.toLowerCase();
      if (seen[id]) continue;
      seen[id] = true;
      out.push(id);
    }
    return out;
  }

  function normalizeClipIds(list) {
    return normalizeClipIdList(list, MAX_CLIPS_PER_SYNC);
  }

  // Splits an ordered clip list into ordered batches (default 30). Order inside and across batches is the input order.
  function chunkClipIds(list, size) {
    const n = Math.max(1, Math.floor(Number(size) || ADD_BATCH_SIZE));
    const src = Array.isArray(list) ? list : [];
    const out = [];
    for (let i = 0; i < src.length; i += n) out.push(src.slice(i, i + n));
    return out;
  }

  function defaultPlaylistTitle(now) {
    const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return 'AI: UNDERGROUND — Live Set (' + yyyy + '-' + mm + '-' + dd + ')';
  }

  function flattenText(raw) {
    return Array.from(String(raw))
      .map(function (ch) {
        const c = ch.codePointAt(0);
        return c < 32 || c === 127 || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
          ? ' '
          : ch;
      })
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function cleanTitle(raw, now) {
    if (typeof raw !== 'string') return defaultPlaylistTitle(now);
    const flat = flattenText(raw);
    return flat ? Array.from(flat).slice(0, MAX_TITLE_LEN).join('').trim() : defaultPlaylistTitle(now);
  }

  function cleanShortText(raw, max) {
    if (typeof raw !== 'string') return '';
    return Array.from(flattenText(raw)).slice(0, max).join('').trim();
  }

  function encodeBase64(str) {
    if (typeof btoa === 'function') return btoa(str);
    if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
    return '';
  }

  // Exact verified 2026 Suno Browser-Token header JSON: {"token":"<base64({timestamp})>"}
  function makeBrowserToken(timestampMs) {
    const ts = typeof timestampMs === 'number' && Number.isFinite(timestampMs) ? Math.round(timestampMs) : Date.now();
    return JSON.stringify({ token: encodeBase64(JSON.stringify({ timestamp: ts })) });
  }

  // Exact verified 2026 Suno Device-Id sanitizer (alphanumeric + hyphen only)
  function cleanDeviceId(raw) {
    if (typeof raw !== 'string') return '';
    let s = raw.trim();
    try { s = decodeURIComponent(s); } catch (err) { /* ignore */ }
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) s = s.slice(1, -1);
    return s.replace(/[^a-zA-Z0-9-]/g, '');
  }

  function cleanRequestId(raw, now) {
    const s = typeof raw === 'string' ? raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) : '';
    return s || 'suno_' + (typeof now === 'number' ? now : Date.now());
  }

  // True only for a v15 Host Deck: the message is tagged schemaVersion 15 and the page carries
  // dataset.partyPlaylistVersion === 'v15'. Untagged calls come from a stale cached build.
  function isCurrentDeckMessage(msg, datasetVersion) {
    return !!msg && typeof msg === 'object' && msg.schemaVersion === SCHEMA_VERSION && datasetVersion === PARTY_PLAYLIST_VERSION;
  }

  function sanitizeSyncRequest(raw, now) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.schemaVersion !== SCHEMA_VERSION) {
      return { error: STALE_DECK_ERROR, errorCode: 'stale_deck' };
    }
    const rawTarget = raw.playlistId === null || raw.playlistId === undefined ? '' : String(raw.playlistId).trim();
    let playlistId = null;
    if (rawTarget) {
      playlistId = parsePlaylistId(rawTarget);
      if (!playlistId) {
        return { error: 'Invalid target Suno playlist URL or UUID: ' + rawTarget.slice(0, 80), errorCode: 'invalid_playlist' };
      }
    }
    const clipIds = normalizeClipIds(raw.sunoClipIds || raw.clipIds);
    const allRaw = normalizeClipIds(raw.allSunoClipIds || raw.allClipIds);
    // allClipIds is the whole Party Playlist in order; it must contain every requested clip.
    const allSeen = Object.create(null);
    allRaw.forEach(function (id) { allSeen[id] = true; });
    const allClipIds = allRaw.length && clipIds.every(function (id) { return allSeen[id]; }) ? allRaw : clipIds.slice();
    return {
      schemaVersion: SCHEMA_VERSION,
      requestId: cleanRequestId(raw.requestId, now instanceof Date ? now.getTime() : undefined),
      playlistId: playlistId,
      showTitle: cleanTitle(raw.showTitle, now),
      clipIds: clipIds,
      allClipIds: allClipIds,
      mode: raw.mode === 'auto' ? 'auto' : 'manual',
      // Unpublished Vault Shield is ON unless the deck explicitly sends publicOnly:false.
      publicOnly: raw.publicOnly !== false,
      autoCreated: raw.autoCreated === true
    };
  }

  // One clip lookup (GET /api/clip/<uuid>) -> verdict. `lookup` carries only status + booleans.
  //   keep        add it
  //   trashed     is_trashed === true (always dropped)
  //   unpublished Vault Shield ON and the clip is not confirmed is_public === true
  //   unverified  Vault Shield ON and the lookup failed transiently (retried on a later sync)
  //   unavailable Vault Shield OFF and the clip does not exist (404)
  function classifyClipLookup(lookup, publicOnly) {
    const shield = publicOnly !== false;
    const l = lookup && typeof lookup === 'object' ? lookup : null;
    if (l && l.found === true) {
      if (l.isTrashed === true) return 'trashed';
      if (shield && l.isPublic !== true) return 'unpublished';
      return 'keep';
    }
    const status = l && typeof l.status === 'number' ? l.status : 0;
    if (shield) return status === 403 || status === 404 ? 'unpublished' : 'unverified';
    return status === 404 ? 'unavailable' : 'keep';
  }

  // Applies the shield to an ordered clip list. `lookups[i]` must describe `clipIds[i]`;
  // every output list keeps the exact input index order.
  function applyVaultShield(clipIds, lookups, publicOnly) {
    const ids = Array.isArray(clipIds) ? clipIds : [];
    const rows = Array.isArray(lookups) ? lookups : [];
    const out = { keep: [], skippedUnpublished: [], skippedTrashed: [], skippedUnverified: [], skippedUnavailable: [] };
    for (let i = 0; i < ids.length; i++) {
      const row = rows[i] && typeof rows[i] === 'object' ? rows[i] : null;
      // A lookup that answers for a different clip is treated as no answer at all.
      const aligned = row && (typeof row.id !== 'string' || row.id.toLowerCase() === ids[i]) ? row : null;
      const verdict = classifyClipLookup(aligned, publicOnly);
      if (verdict === 'keep') out.keep.push(ids[i]);
      else if (verdict === 'trashed') out.skippedTrashed.push(ids[i]);
      else if (verdict === 'unpublished') out.skippedUnpublished.push(ids[i]);
      else if (verdict === 'unavailable') out.skippedUnavailable.push(ids[i]);
      else out.skippedUnverified.push(ids[i]);
    }
    return out;
  }

  // ---- Persisted bridge state (chrome.storage.local + chrome.storage.session). Strict whitelist: ids,
  // names, booleans and timestamps only. Nothing here can carry a token, cookie or header value.

  function emptyBridgeState() {
    return {
      v: SCHEMA_VERSION,
      updatedAt: 0,
      playlistId: '',
      playlistName: '',
      autoTitle: '',
      autoCreated: false,
      syncedByPlaylist: {},
      nonces: {}
    };
  }

  function sanitizeResultForStore(res) {
    if (!res || typeof res !== 'object') return null;
    const pid = parsePlaylistId(String(res.playlistId || '')) || '';
    const prev = parsePlaylistId(String(res.previousPlaylistId || '')) || '';
    const out = {
      ok: res.ok === true,
      schemaVersion: SCHEMA_VERSION,
      created: res.created === true,
      recreated: res.recreated === true,
      autoCreated: res.autoCreated === true,
      publicOnly: res.publicOnly !== false,
      playlistId: pid,
      playlistName: cleanShortText(res.playlistName, MAX_TITLE_LEN),
      playlistUrl: pid ? 'https://suno.com/playlist/' + pid : '',
      previousPlaylistId: prev,
      addedClipIds: normalizeClipIds(res.addedClipIds),
      skippedClipIds: normalizeClipIds(res.skippedClipIds),
      skippedUnpublished: normalizeClipIds(res.skippedUnpublished),
      skippedTrashed: normalizeClipIds(res.skippedTrashed),
      skippedUnverified: normalizeClipIds(res.skippedUnverified),
      skippedUnavailable: normalizeClipIds(res.skippedUnavailable),
      totalClips: Math.max(0, Math.floor(Number(res.totalClips) || 0)),
      batches: Math.max(0, Math.floor(Number(res.batches) || 0)),
      addEndpoint: cleanShortText(res.addEndpoint, 40) || 'none'
    };
    if (!out.ok) {
      out.errorCode = cleanShortText(res.errorCode, 40) || 'sync_failed';
      out.error = cleanShortText(res.error, 240) || 'Suno playlist sync failed';
    }
    return out;
  }

  function sanitizeBridgeState(raw, nowMs) {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const out = emptyBridgeState();
    if (!raw || typeof raw !== 'object') return out;
    out.updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
    const pid = parsePlaylistId(String(raw.playlistId || ''));
    if (pid) {
      out.playlistId = pid;
      out.playlistName = cleanShortText(raw.playlistName, MAX_TITLE_LEN);
      out.autoTitle = cleanShortText(raw.autoTitle, MAX_TITLE_LEN);
      out.autoCreated = raw.autoCreated === true;
    }
    if (raw.syncedByPlaylist && typeof raw.syncedByPlaylist === 'object') {
      const keys = Object.keys(raw.syncedByPlaylist).slice(-MAX_LEDGER_PLAYLISTS);
      keys.forEach(function (k) {
        const cleanPid = parsePlaylistId(k);
        if (!cleanPid) return;
        out.syncedByPlaylist[cleanPid] = normalizeClipIdList(raw.syncedByPlaylist[k], MAX_LEDGER_CLIPS);
      });
    }
    if (raw.nonces && typeof raw.nonces === 'object') {
      const rows = [];
      Object.keys(raw.nonces).forEach(function (k) {
        const id = typeof k === 'string' ? k.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) : '';
        const n = raw.nonces[k];
        if (!id || id !== k || !n || typeof n !== 'object') return;
        const at = typeof n.at === 'number' && Number.isFinite(n.at) ? n.at : 0;
        if (!at || now - at > NONCE_TTL_MS) return;
        const done = n.state === 'done';
        const row = { at: at, state: done ? 'done' : 'running' };
        if (done) row.result = sanitizeResultForStore(n.result);
        rows.push([id, row]);
      });
      rows.sort(function (a, b) { return a[1].at - b[1].at; });
      rows.slice(-MAX_NONCES).forEach(function (pair) { out.nonces[pair[0]] = pair[1]; });
    }
    return out;
  }

  // Appends clip ids to one playlist's ledger, keeping first-seen order and dropping duplicates.
  function mergeSyncedClips(state, playlistId, clipIds) {
    const pid = parsePlaylistId(String(playlistId || ''));
    if (!state || typeof state !== 'object' || !pid) return state;
    if (!state.syncedByPlaylist || typeof state.syncedByPlaylist !== 'object') state.syncedByPlaylist = {};
    const existing = Array.isArray(state.syncedByPlaylist[pid]) ? state.syncedByPlaylist[pid] : [];
    state.syncedByPlaylist[pid] = normalizeClipIdList(existing.concat(Array.isArray(clipIds) ? clipIds : []), MAX_LEDGER_CLIPS);
    return state;
  }

  // Forgets the auto-created playlist (and, when given, one playlist's ledger). Nonces are kept so a
  // replayed request id still answers from the cache.
  function forgetAutoPlaylist(state, playlistId) {
    if (!state || typeof state !== 'object') return state;
    const pid = playlistId ? parsePlaylistId(String(playlistId)) : '';
    if (pid && state.syncedByPlaylist && typeof state.syncedByPlaylist === 'object') delete state.syncedByPlaylist[pid];
    if (!pid || state.playlistId === pid) {
      state.playlistId = '';
      state.playlistName = '';
      state.autoTitle = '';
      state.autoCreated = false;
    }
    return state;
  }

  return {
    UUID_RE: UUID_RE,
    MAX_CLIPS_PER_SYNC: MAX_CLIPS_PER_SYNC,
    SCHEMA_VERSION: SCHEMA_VERSION,
    PARTY_PLAYLIST_VERSION: PARTY_PLAYLIST_VERSION,
    ADD_BATCH_SIZE: ADD_BATCH_SIZE,
    CLIP_LOOKUP_CONCURRENCY: CLIP_LOOKUP_CONCURRENCY,
    CLIP_LOOKUP_CHUNK: CLIP_LOOKUP_CHUNK,
    MAX_PLAYLIST_PAGES: MAX_PLAYLIST_PAGES,
    STALE_DECK_ERROR: STALE_DECK_ERROR,
    isSunoAppHost: isSunoAppHost,
    isSunoTabUrl: isSunoTabUrl,
    isDeckTabUrl: isDeckTabUrl,
    parsePlaylistId: parsePlaylistId,
    playlistUrl: playlistUrl,
    normalizeClipIds: normalizeClipIds,
    chunkClipIds: chunkClipIds,
    defaultPlaylistTitle: defaultPlaylistTitle,
    cleanTitle: cleanTitle,
    makeBrowserToken: makeBrowserToken,
    cleanDeviceId: cleanDeviceId,
    isCurrentDeckMessage: isCurrentDeckMessage,
    sanitizeSyncRequest: sanitizeSyncRequest,
    classifyClipLookup: classifyClipLookup,
    applyVaultShield: applyVaultShield,
    emptyBridgeState: emptyBridgeState,
    sanitizeBridgeState: sanitizeBridgeState,
    sanitizeResultForStore: sanitizeResultForStore,
    mergeSyncedClips: mergeSyncedClips,
    forgetAutoPlaylist: forgetAutoPlaylist
  };
});
