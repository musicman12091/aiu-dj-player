/* Pure validation, URL/UUID parsing, and header helpers for AIU Suno Playlist Bridge.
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

  function normalizeClipIds(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = Object.create(null);
    for (let i = 0; i < list.length && out.length < MAX_CLIPS_PER_SYNC; i++) {
      const raw = typeof list[i] === 'string' ? list[i].trim() : '';
      if (!UUID_RE.test(raw)) continue;
      const id = raw.toLowerCase();
      if (seen[id]) continue;
      seen[id] = true;
      out.push(id);
    }
    return out;
  }

  function defaultPlaylistTitle(now) {
    const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return 'AI: UNDERGROUND — Live Set (' + yyyy + '-' + mm + '-' + dd + ')';
  }

  function cleanTitle(raw, now) {
    if (typeof raw !== 'string') return defaultPlaylistTitle(now);
    const flat = Array.from(raw)
      .map(function (ch) {
        const c = ch.codePointAt(0);
        return c < 32 || c === 127 || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
          ? ' '
          : ch;
      })
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    return flat ? Array.from(flat).slice(0, MAX_TITLE_LEN).join('').trim() : defaultPlaylistTitle(now);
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

  function sanitizeSyncRequest(raw, now) {
    if (!raw || typeof raw !== 'object') return null;
    const rawTarget = raw.playlistId === null || raw.playlistId === undefined ? '' : String(raw.playlistId).trim();
    let playlistId = null;
    if (rawTarget) {
      playlistId = parsePlaylistId(rawTarget);
      if (!playlistId) {
        return { error: 'Invalid target Suno playlist URL or UUID: ' + rawTarget.slice(0, 80) };
      }
    }
    const clipIds = normalizeClipIds(raw.sunoClipIds || raw.clipIds);
    return {
      requestId: typeof raw.requestId === 'string' && raw.requestId ? raw.requestId.slice(0, 80) : 'suno_' + Date.now(),
      playlistId: playlistId,
      showTitle: cleanTitle(raw.showTitle, now),
      clipIds: clipIds,
      mode: raw.mode === 'auto' ? 'auto' : 'manual'
    };
  }

  return {
    UUID_RE: UUID_RE,
    MAX_CLIPS_PER_SYNC: MAX_CLIPS_PER_SYNC,
    isSunoAppHost: isSunoAppHost,
    isSunoTabUrl: isSunoTabUrl,
    isDeckTabUrl: isDeckTabUrl,
    parsePlaylistId: parsePlaylistId,
    playlistUrl: playlistUrl,
    normalizeClipIds: normalizeClipIds,
    defaultPlaylistTitle: defaultPlaylistTitle,
    cleanTitle: cleanTitle,
    makeBrowserToken: makeBrowserToken,
    cleanDeviceId: cleanDeviceId,
    sanitizeSyncRequest: sanitizeSyncRequest
  };
});
