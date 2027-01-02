// aiu-dj-worker — backend for the AI: Underground DJ Deck
//
// GET  /resolve?url=<suno link | short link | song id>  → song id + metadata (+ lyrics when the page has them)
// GET  /resolve?url=https://suno.com/playlist/<id>       → { kind: "playlist", tracks: [...] } (public playlists, ≤ 75 songs)
// GET  /resolve?url=<soundcloud.com track | on.soundcloud.com/<code> | soundcloud.app.goo.gl/<code>>
//        → 3.8.0: { provider: "soundcloud", songUuid: "sc-<artist>/<track>", canonicalUrl, title, artist, coverUrl }
//          (short links are followed to the track page; metadata is SoundCloud's public oEmbed)
// GET  /stream?id=<song id>                             → Suno MP3 relayed with CORS + byte ranges
// GET  /queue                                           → saved deck state (public read, cacheable for 10 s)
// POST /queue   (header X-AIU-Host-Key)                 → save deck state (≤ 500 tracks)
// GET  /playlist                                        → slim public view for the guest page
// POST /login   { name, pin }                          → check a guest name + 4-digit PIN (first use claims the name)
// POST /submit  { url, name, pin, blurb }               → guest song request into the inbox
// POST /unsubmit { name, pin, songUuid, subId }         → guest takes back their own song (until it plays)
// GET  /inbox[?since=]  (header X-AIU-Host-Key)         → waiting guest requests + take-backs (deck pulls these)
// POST /inbox/ack { ids, withdrawn, remoteIds } (header X-AIU-Host-Key) → remove requests/take-backs/remote commands the deck has handled
// POST /remote/state (header X-AIU-Host-Key)            → 3.7.0: the PC master deck saves what a phone remote mirrors (≤ 128 KB, kept 6 h)
// GET  /remote/state[?since=<issuedAt>] (header X-AIU-Host-Key) → that state, or { skipped: true } when nothing is newer
// POST /remote/cmd { cmdId, action, payload } (header X-AIU-Host-Key) → a phone remote's tap, kept 5 minutes for the PC master
//        GET /inbox?rcmdSince=<marker> hands waiting commands to the PC master as remoteCmds + remoteCmdMarker.
// POST /remote/ack { ids } (header X-AIU-Host-Key)      → remove remote commands the PC master has run
//        Every /remote/* route needs the host key: without it the answer is 401 and nothing is read or written.
// POST /inbox/ingest { items: [{ url, submittedBy, blurb, capturedAt }] } (header X-AIU-Host-Key)
//        → host-side intake (e.g. the Discord link catcher): Suno + YouTube + SoundCloud links straight into the inbox, no cooldown
//        3.8.0: /submit, /unsubmit and /inbox/ingest take SoundCloud track and short links; a set is refused (400 "playlist").
//        3.8.1: durationSeconds comes only from the song's own clip object (findDuration), never a neighbour, parent or seed clip.
// POST /account/reset { name } (header X-AIU-Host-Key)  → forget a guest's PIN so they can pick a new one
// POST /reset { confirm: "reset-all" } (header X-AIU-Host-Key) → DRAFT 3.5.0: empty the saved queue (Pending,
//        Playlist, Pre-cue, Now Playing, Played, Failed) AND the guest inbox + take-back list. Guest names/PINs stay.
// POST /upload (multipart: name, pin, blurb, file)       → DRAFT 3.5.0, off unless UPLOADS_ENABLED = "true":
//        guest .wav/.ogg/.mp3 (≤ 20 MB) stored in KV for 3 days. Not in the deck's inbox yet (see worker/README.md).
// GET  /uploads (header X-AIU-Host-Key)                 → DRAFT: list waiting uploads (metadata only)
// GET  /audio?id=<upl:…>                                → DRAFT: stream an uploaded file back (for a future deck player)
// GET  /                                                → health / config check
//
// Bindings: AIU_QUEUE_KV (KV namespace), AIU_HOST_KEY (secret), STREAM_ENABLED ("true" to relay audio; default off),
// SUBMIT_GAP_SECONDS (optional, default 15: minimum gap between requests from one address),
// UPLOADS_ENABLED ("true" turns on the draft /upload route; default off).
// TEST_SUNO_ORIGIN / TEST_SUNO_API_ORIGIN / TEST_YT_ORIGIN / TEST_SC_ORIGIN / TEST_SC_SHORT_ORIGIN / TEST_CDN_ORIGINS exist
// only for local tests; never set them in production.

const VERSION = '3.8.1';
const UUID_SRC = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_FULL = new RegExp('^' + UUID_SRC + '$');
const SONG_PATH = new RegExp('/(?:song|embed)/(' + UUID_SRC + ')', 'i');
const QUEUE_KEY = 'queue:v1';
const MAX_TRACKS = 500;
const MAX_QUEUE_BYTES = 1000000;
const MAX_HTML_BYTES = 1500000;
const RESOLVE_CACHE_MAX = 500;
const RESOLVE_TTL_MS = 6 * 60 * 60 * 1000;
const RESOLVE_INCOMPLETE_TTL_MS = 15 * 1000;
const UA = 'AIU-DJ-Worker/' + VERSION + ' (+https://musicman12091.github.io/aiu-dj-player/)';
// Browser-like headers. Suno serves the real audio_url to document navigations, not to bot UAs.
const PAGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SUB_PREFIX = 'sub:';
const INBOX_MARK = 'inbox:last';
const SUB_TTL_SECONDS = 3 * 24 * 60 * 60; // unclaimed requests disappear after 3 days
const MAX_INBOX = 100;
const MAX_NAME = 40;
const MAX_BLURB = 280;
const MAX_SUBMIT_BYTES = 4000;
const ACCT_PREFIX = 'acct:';
const PIN_RE = /^[0-9]{4}$/;
const PIN_MAX_FAILS = 5; // wrong PINs in a row before the name locks
const PIN_LOCK_MS = 15 * 60 * 1000; // how long a locked name stays locked
const ADDR_TRIES_MAX = 20; // wrong PINs + new names from one address per window
const ADDR_WINDOW_MS = 10 * 60 * 1000;
const WITHDRAWN_KEY = 'withdrawn:v1';
const MAX_WITHDRAWN = 200;
const WITHDRAWN_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const UPL_PREFIX = 'upl:';
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // KV values cap at 25 MiB; keep headroom
const UPLOAD_TYPES = { wav: ['audio/wav', 'audio/x-wav'], ogg: ['audio/ogg'], mp3: ['audio/mpeg'] };
const MAX_LYRICS = 30000; // characters; lyrics go to the host deck only, never into the public queue
const MAX_PLAYLIST_TRACKS = 75;
const PLAYLIST_TTL_MS = 5 * 60 * 1000;
const MAX_JSON_BYTES = 2000000;
const YT_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const MAX_INGEST_ITEMS = 20;
const MAX_INGEST_BYTES = 16000;
const QUEUE_READ_TTL_MS = 10 * 1000; // listeners poll GET /queue; one KV read serves them all for this long
const QUEUE_CACHE_CONTROL = 'public, max-age=10';
// 3.7.0 mobile remote. The PC master deck is the only player; a phone only mirrors it and sends taps.
const REMOTE_STATE_KEY = 'remote:state';
const REMOTE_STATE_TTL_SECONDS = 6 * 60 * 60;
const MAX_REMOTE_STATE_BYTES = 128 * 1024;
const MAX_REMOTE_INBOX = 200;
const RCMD_PREFIX = 'rcmd:';
const RCMD_MARK = 'remote:cmd_mark';
const RCMD_TTL_SECONDS = 300; // a tap the PC master never picked up is dropped after 5 minutes
const MAX_RCMD_BYTES = 8000;
const MAX_RCMDS = 50;
const MAX_REMOTE_TEXT = 4000;
const REMOTE_ID = /^[A-Za-z0-9_:.-]{1,80}$/;
const REMOTE_CMD_ID = /^[A-Za-z0-9_-]{6,64}$/;
const REMOTE_ACTIONS = ['transport', 'play_now', 'swap_up_next', 'move_track', 'remove_track', 'add_links', 'inbox_action', 'toggle_setting', 'lyric_offset'];
const REMOTE_TRANSPORT = ['next', 'pause_resume', 'stop'];
const REMOTE_TOGGLES = ['autoNext', 'stageVideo', 'onePerUser', 'blockRepeats', 'autoApprove', 'autoPlaylistPlayed'];
const REMOTE_INBOX_ACTIONS = ['approve', 'next', 'reject'];
// Field names that could carry a credential are never stored, whatever the deck sends.
const REMOTE_SECRET_NAME = /key|token|secret|passw|^pin$|authorization/i;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, X-AIU-Host-Key',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, X-AIU-Source',
  'Access-Control-Max-Age': '86400'
};

// Per-isolate memory cache for /resolve (the Cache API is a no-op on workers.dev).
const resolveMemo = new Map();
// Per-isolate copy of the last GET /queue answer. Backs up the edge cache ([cache] in wrangler.toml):
// even when every request reaches the Worker, the KV is read at most once per QUEUE_READ_TTL_MS.
let queueMemo = null;
// Per-isolate memory of recent requests by (hashed) address, for the submit cooldown.
// Kept in memory rather than KV so a request costs one KV write, not two.
const submitSeen = new Map();
// Per-isolate count of wrong PINs and new names by (hashed) address, on top of the per-name lock.
const addrTries = new Map();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (url.pathname === '/remote' || url.pathname.indexOf('/remote/') === 0) return await handleRemote(request, url, env);
      switch (url.pathname) {
        case '/':
        case '/health':
          return json({
            ok: true,
            service: 'aiu-dj-worker',
            version: VERSION,
            endpoints: ['/resolve?url=', '/stream?id=', '/queue', '/playlist', '/login', '/submit', '/unsubmit', '/inbox', '/inbox/ingest', '/account/reset', '/reset', '/remote/state', '/remote/cmd', '/remote/ack']
              .concat(uploadsEnabled(env) ? ['/upload', '/uploads', '/audio?id='] : []),
            uploadsEnabled: uploadsEnabled(env),
            maxUploadBytes: uploadsEnabled(env) ? MAX_UPLOAD_BYTES : 0,
            queueBound: !!env.AIU_QUEUE_KV,
            writesProtected: !!env.AIU_HOST_KEY,
            streamEnabled: streamEnabled(env),
            remoteProtected: !!env.AIU_HOST_KEY,
            maxRemoteStateBytes: MAX_REMOTE_STATE_BYTES,
            maxTracks: MAX_TRACKS
          });
        case '/playlist':
          if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
          return await handlePlaylist(env);
        case '/login':
          return await handleLogin(request, env);
        case '/submit':
          return await handleSubmit(request, url, env);
        case '/unsubmit':
          return await handleUnsubmit(request, env);
        case '/account/reset':
          return await handleAccountReset(request, env);
        case '/reset':
          return await handleReset(request, env);
        case '/upload':
          return await handleUpload(request, env);
        case '/uploads':
          return await handleUploadList(request, env);
        case '/audio':
          return await handleAudio(request, url, env);
        case '/inbox':
        case '/inbox/ack':
          return await handleInbox(request, url, env);
        case '/inbox/ingest':
          return await handleIngest(request, url, env);
        case '/resolve':
          if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
          return await handleResolve(url, env);
        case '/stream':
          if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'method_not_allowed' }, 405);
          return await handleStream(request, url, env);
        case '/queue':
          return await handleQueue(request, env);
        default:
          return json({ ok: false, error: 'not_found' }, 404);
      }
    } catch (err) {
      return json({ ok: false, error: 'internal_error', detail: String((err && err.message) || err).slice(0, 200) }, 500);
    }
  }
};

// ---------- helpers ----------

function json(obj, status, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign(
      { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      CORS,
      extraHeaders || {}
    )
  });
}

function streamEnabled(env) {
  // Off unless the variable is exactly true. A missing value must not probe cdn1.suno.ai.
  return String(env.STREAM_ENABLED || 'false').toLowerCase() === 'true';
}

function origins(env) {
  return {
    suno: (env.TEST_SUNO_ORIGIN || 'https://suno.com').replace(/\/+$/, ''),
    sunoApi: (env.TEST_SUNO_API_ORIGIN || 'https://studio-api.prod.suno.com').replace(/\/+$/, ''),
    youtube: (env.TEST_YT_ORIGIN || 'https://www.youtube.com').replace(/\/+$/, ''),
    soundcloud: (env.TEST_SC_ORIGIN || 'https://soundcloud.com').replace(/\/+$/, ''),
    // Where a short link's first request goes in tests; in production each short host is fetched as itself.
    soundcloudShort: env.TEST_SC_SHORT_ORIGIN ? String(env.TEST_SC_SHORT_ORIGIN).replace(/\/+$/, '') : '',
    cdn: env.TEST_CDN_ORIGINS
      ? String(env.TEST_CDN_ORIGINS).split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
      : ['https://cdn1.suno.ai', 'https://cdn2.suno.ai']
  };
}

function safeCodePoint(n) {
  try {
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  } catch (err) {
    return '';
  }
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d{1,7});/g, (_, d) => safeCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

// Undo JSON-escaped slashes, HTML-escaped slashes and URL-encoding so song paths become visible.
function normalizeForIds(raw) {
  let s = String(raw || '')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\\//g, '/')
    .replace(/&#x2[fF];|&#47;/g, '/');
  for (let i = 0; i < 2; i++) {
    s = s
      .replace(/%25/g, '%')
      .replace(/%2[fF]/g, '/')
      .replace(/%3[aA]/g, ':')
      .replace(/%3[fF]/g, '?')
      .replace(/%3[dD]/g, '=')
      .replace(/%26/g, '&');
  }
  return s;
}

function songIdFromUrlish(s) {
  const m = normalizeForIds(s).match(SONG_PATH);
  return m ? m[1].toLowerCase() : null;
}

// Classify user input. Only suno.com / suno.ai links and bare song IDs are accepted.
function classifyInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return { error: 'missing_url' };
  if (s.length > 2048) return { error: 'url_too_long' };
  if (UUID_FULL.test(s)) return { kind: 'song', uuid: s.toLowerCase() };
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
  } catch (err) {
    return { error: 'invalid_url' };
  }
  const host = u.hostname.toLowerCase();
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch (err) {
    // keep raw path
  }
  if (!/(^|\.)suno\.(com|ai)$/.test(host)) return { error: 'not_suno' };
  if (/\/image_|\.(jpe?g|png|webp|gif|avif)$/i.test(path)) return { error: 'image_url' };
  let m = path.match(new RegExp('^/playlist/(' + UUID_SRC + ')/?$', 'i'));
  if (m) return { kind: 'playlist', uuid: m[1].toLowerCase() };
  if (/^\/playlists?\//i.test(path)) return { error: 'playlist' };
  m = path.match(/^\/s\/([A-Za-z0-9_-]{4,32})\/?$/);
  if (m) return { kind: 'short', code: m[1] };
  m = path.match(SONG_PATH);
  if (m) return { kind: 'song', uuid: m[1].toLowerCase() };
  m = path.match(new RegExp('^/(' + UUID_SRC + ')\\.(?:mp3|m4a|wav)$', 'i'));
  if (m) return { kind: 'song', uuid: m[1].toLowerCase() };
  return { error: 'not_a_song_link' };
}

async function readCapped(res, maxBytes) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    out += decoder.decode(value, { stream: true });
    if (total >= maxBytes) {
      try {
        await reader.cancel();
      } catch (err) {
        // ignore
      }
      break;
    }
  }
  return out + decoder.decode();
}

function headOf(html) {
  const i = html.search(/<\/head>/i);
  return i === -1 ? html.slice(0, 200000) : html.slice(0, i);
}

function metaContent(head, prop) {
  const p = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const a = head.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + p + '["\'][^>]*content=["\']([^"\']*)["\']', 'i'));
  if (a) return a[1];
  const b = head.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + p + '["\']', 'i'));
  return b ? b[1] : '';
}

// Song page's own ID: og:url / canonical first, then any /song/ path.
function songIdFromHtml(html) {
  const head = normalizeForIds(headOf(html));
  const tags = [/<meta[^>]+og:url[^>]*>/i, /<link[^>]+rel=["']canonical["'][^>]*>/i];
  for (const re of tags) {
    const tag = head.match(re);
    if (tag) {
      const m = tag[0].match(SONG_PATH);
      if (m) return m[1].toLowerCase();
    }
  }
  const any = normalizeForIds(html.slice(0, 400000)).match(SONG_PATH);
  return any ? any[1].toLowerCase() : null;
}

function cleanTitle(s) {
  const t = decodeEntities(s).replace(/\s*\|\s*Suno\s*$/i, '').trim();
  if (!t || /^suno(\s*[|\-–—:]|\s*$)/i.test(t)) return '';
  return t;
}

function findDuration(html, uuid, head) {
  const metaDur = parseFloat(metaContent(head, 'music:duration') || metaContent(head, 'video:duration') || '');
  if (metaDur > 0 && metaDur < 7200) return Math.round(metaDur * 100) / 100;
  const id = String(uuid || '').toLowerCase();
  if (!id || typeof html !== 'string') return null;
  const valid = (v) => v > 1 && v < 7200;
  const round = (v) => Math.round(v * 100) / 100;
  // 3.8.1: only a duration inside this song's own clip object counts. A page also carries other
  // clips (neighbours in a list, the parent or seed of an extension, a cover's source), each with its
  // own "id":"<uuid>" and duration; taking the first duration near the uuid could return one of theirs
  // and end the song early. Every clip object is fenced by its "id":"<uuid>" key.
  const joined = html.replace(/"\]\)<\/script>\s*<script[^>]*>\s*self\.__next_f\.push\(\[1,\s*"/g, '');
  const once = unescapeOnce(joined);
  let best = 0;
  for (const text of [joined, once, unescapeOnce(once)]) {
    const own = new RegExp('"id"\\s*:\\s*"' + id + '"', 'gi');
    let m;
    for (let n = 0; n < 60 && (m = own.exec(text)); n++) {
      for (const v of clipDurations(text, m.index, id)) if (valid(v) && v > best) best = v;
    }
    if (best) return round(best);
  }
  // Fallback for a page whose clip is not a well-formed object: the old +-2500 window around each
  // mention of the uuid, with escaped quotes loosened, cut at the neighbouring "id":"<uuid>" keys.
  const loose = joined.replace(/\\+"/g, '"');
  const lower = loose.toLowerCase();
  const CLIP_ID = /"id"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/g;
  const DUR = /"duration"\s*:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let from = 0;
  for (let n = 0; n < 25; n++) {
    const i = lower.indexOf(id, from);
    if (i === -1) break;
    from = i + id.length;
    const start = Math.max(0, i - 2500);
    const win = loose.slice(start, i + 2500);
    const at = i - start;
    // the piece of the window this mention sits in: from the last "id" key at or before it to the next one
    let lo = 0;
    let hi = win.length;
    let owner = null;
    let fenced = false; // another "id" key sits before `lo` in the window
    let m;
    CLIP_ID.lastIndex = 0;
    while ((m = CLIP_ID.exec(win))) {
      if (m.index <= at) {
        fenced = owner !== null;
        lo = m.index;
        owner = m[1].toLowerCase();
      } else {
        hi = m.index;
        break;
      }
    }
    if (owner && owner !== id) continue; // the uuid is only mentioned inside another clip (parent, seed, history)
    // fields written before the id belong to this clip too when no other clip precedes it in the window
    const piece = win.slice(fenced ? lo : 0, hi);
    DUR.lastIndex = 0;
    while ((m = DUR.exec(piece))) {
      const v = parseFloat(m[1]);
      if (valid(v) && v > best) best = v;
    }
  }
  return best ? round(best) : null;
}

// Every "duration" number inside the object whose "id" key starts at text[at], nested objects
// included (metadata.duration), up to that object's closing brace. A nested object that names a
// different clip ("history":[{"id":"<parent>", ...}]) is skipped. Strings are stepped over whole,
// so braces and quotes inside lyrics do not move the fence.
function clipDurations(text, at, id) {
  const out = [];
  const end = Math.min(text.length, at + 60000);
  let depth = 0;
  let foreign = -1;
  let p = at;
  while (p < end) {
    const c = text.charCodeAt(p);
    if (c === 34) {
      let q = p + 1;
      while (q < end) {
        const d = text.charCodeAt(q);
        if (d === 92) q += 2;
        else if (d === 34) break;
        else q++;
      }
      if (q >= end) break;
      const len = q - p - 1;
      if (len === 2 || len === 8) {
        const key = text.slice(p + 1, q);
        const rest = /^\s*:\s*(?:([0-9]+(?:\.[0-9]+)?)|"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")/.exec(text.slice(q + 1, q + 60));
        if (rest && key === 'duration' && rest[1] && foreign === -1) out.push(parseFloat(rest[1]));
        else if (rest && key === 'id' && rest[2] && p !== at && rest[2].toLowerCase() !== id) {
          if (depth <= 0) break; // the next clip at this level: the fence
          if (foreign === -1) foreign = depth;
        }
      }
      p = q + 1;
      continue;
    }
    if (c === 123) depth++;
    else if (c === 125) {
      depth--;
      if (depth < 0) break;
      if (foreign !== -1 && depth < foreign) foreign = -1;
    }
    p++;
  }
  return out;
}

function pageHeaders() {
  return {
    'User-Agent': PAGE_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://suno.com/',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1'
  };
}

// Undo JSON escaping so "audio_url":"https://..." is visible in Next.js payloads.
function loosen(html) {
  return String(html || '')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/&#x2[fF];|&#47;/g, '/');
}

function forbiddenAudio(u) {
  return /\/api\/forbidden(?:\/|$|\?)/i.test(String(u || ''));
}

function audioScore(u) {
  let s = 0;
  if (/\.mp3(\?|$)/i.test(u)) s += 8;
  else if (/\.wav(\?|$)/i.test(u) || /\.aac(\?|$)/i.test(u)) s += 6;
  else if (/\.m4a(\?|$)/i.test(u) || /\.mp4(\?|$)/i.test(u)) s += 4;
  else if (/\.(ogg|opus|webm)(\?|$)/i.test(u)) s += 3;
  if (/cdn1\.suno\.ai/i.test(u)) s += 1;
  return s;
}

// A playable https URL that belongs to this song. Rejects the "api/forbidden" placeholder.
function allowedAudioUrl(u, uuid) {
  let parsed;
  try {
    parsed = new URL(String(u || ''));
  } catch (err) {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (forbiddenAudio(parsed.href)) return false;
  const host = parsed.hostname.toLowerCase();
  const hostOk = host.endsWith('.suno.ai') || host.endsWith('.suno.com') || host.endsWith('.cloudfront.net') || host === 'suno.com' || host === 'suno.ai';
  if (!hostOk) return false;
  if (uuid && parsed.href.toLowerCase().indexOf(String(uuid).toLowerCase()) === -1) return false;
  return /\.(mp3|m4a|aac|wav|ogg|opus|webm|mp4)(\?|$)/i.test(parsed.pathname);
}

// Canonical file URL from the embed/song payload: og:audio, JSON audio_url, then media_urls.
function extractAudioUrl(html, uuid) {
  const text = loosen(html);
  const head = headOf(text);
  const found = [];
  const push = (raw) => {
    const u = decodeEntities(raw || '').trim();
    if (allowedAudioUrl(u, uuid) && found.indexOf(u) === -1) found.push(u);
  };
  push(metaContent(head, 'og:audio'));
  push(metaContent(head, 'og:audio:url'));
  push(metaContent(head, 'og:audio:secure_url'));
  let m;
  const reAudio = /"audio_url"\s*:\s*"(https:[^"]+)"/g;
  while ((m = reAudio.exec(text))) push(m[1]);
  const reMedia = /"url"\s*:\s*"(https:[^"]+)"/g;
  while ((m = reMedia.exec(text))) push(m[1]);
  found.sort((a, b) => audioScore(b) - audioScore(a));
  return found.length ? found[0] : null;
}

function audioMagic(bytes) {
  if (!bytes || bytes.length < 4) return false;
  const b = bytes;
  const four = String.fromCharCode(b[0], b[1], b[2], b[3]);
  if (four === 'OggS' || four === 'RIFF' || four === 'fLaC') return true;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true; // ID3
  if (b.length >= 8 && String.fromCharCode(b[4], b[5], b[6], b[7]) === 'ftyp') return true;
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return true;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true;
  return false;
}

// ---------- lyrics ----------

// Plain multi-line text: line breaks kept, no control characters or direction-override tricks,
// at most MAX_LYRICS characters. Returns null when nothing readable is left.
function cleanLyrics(raw) {
  if (typeof raw !== 'string') return null;
  const chars = Array.from(raw.replace(/\r\n?/g, '\n')).map((ch) => {
    const c = ch.codePointAt(0);
    const bad = (c < 32 && c !== 10) || c === 127 || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
    return bad ? ' ' : ch;
  });
  const text = chars.join('').split('\n').map((line) => line.replace(/ {2,}/g, ' ').trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return null;
  return Array.from(text).slice(0, MAX_LYRICS).join('').trim() || null;
}

// One level of JS-string unescaping: Next.js flight payloads carry the clip JSON inside a string.
function unescapeOnce(text) {
  return text.replace(/\\(u[0-9a-fA-F]{4}|[^])/g, (whole, c) => {
    if (c.length === 5) return String.fromCharCode(parseInt(c.slice(1), 16));
    return c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c;
  });
}

// The JSON string literal that starts at text[start] === '"', decoded; null if it is not one.
function jsonStringAt(text, start) {
  let i = start + 1;
  const end = Math.min(text.length, start + 400000);
  for (; i < end; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === '"') break;
    else if (ch === '\n' || ch === '\r') return null;
  }
  if (i >= end) return null;
  try {
    const v = JSON.parse(text.slice(start, i + 1));
    return typeof v === 'string' ? v : null;
  } catch (err) {
    return null;
  }
}

// A long string in a Next.js flight payload is not stored inline: the field holds "$<hex id>" and
// the text sits in its own row, "<hex id>:T<hex byte length>,<text>", with the next row starting
// straight after it. Returns that text, or null when the row is not there.
function flightText(text, ref) {
  const m = new RegExp('(?:^|[^0-9A-Za-z$])' + ref + ':T([0-9a-f]{1,6}),', 'i').exec(text);
  if (!m) return null;
  const bytes = parseInt(m[1], 16);
  if (!(bytes > 0) || bytes > 4 * MAX_LYRICS) return null;
  const start = m.index + m[0].length;
  // The length counts UTF-8 bytes; `bytes` characters always cover at least that many.
  const encoded = new TextEncoder().encode(text.slice(start, start + bytes));
  return new TextDecoder().decode(encoded.subarray(0, bytes));
}

// Lyrics for this song from a Suno song/embed page. Suno keeps them in the song's clip object as
// metadata.prompt: {"id":"<song id>", ..., "metadata":{"tags":..., "prompt":"<lyrics>", ...}}. On the
// live site (checked December 2026) that JSON is carried once-escaped inside flight payloads, and
// lyrics longer than about a thousand characters are a "$<id>" pointer to a text row (see flightText).
// Only the prompt inside the metadata of this song's own clip is accepted. The page also holds
// interface labels such as "lyrics":"Lyrics" and other songs' clips; neither is ever returned.
function findLyrics(html, uuid) {
  const id = String(uuid || '').toLowerCase();
  if (!id || typeof html !== 'string') return null;
  const CLIP_ID = /"id"\s*:\s*"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-/g;
  const META = /"metadata"\s*:\s*\{/g;
  const PROMPT = /"prompt"\s*:\s*"/g;
  const WINDOW = 24000;
  // The flight stream is split over several <script> pushes; join them so a row is in one piece.
  const joined = html.replace(/"\]\)<\/script>\s*<script[^>]*>\s*self\.__next_f\.push\(\[1,\s*"/g, '');
  // metadata.prompt of the clip object in `scope`; `from` is where scope starts inside `text`.
  const promptIn = (text, scope, from) => {
    META.lastIndex = 0;
    const meta = META.exec(scope);
    if (!meta) return null;
    PROMPT.lastIndex = meta.index + meta[0].length;
    const key = PROMPT.exec(scope);
    // tags and prompt are the first metadata fields; a "prompt" far from the metadata start is not ours
    if (!key || key.index - meta.index > 6000) return null;
    let value = jsonStringAt(text, from + key.index + key[0].length - 1);
    if (typeof value !== 'string') return null;
    const ref = /^\$([0-9a-f]{1,8})$/i.exec(value);
    if (ref) value = flightText(text, ref[1]);
    else if (value.startsWith('$$')) value = value.slice(1); // flight escapes a leading "$"
    else if (value.startsWith('$')) return null; // some other kind of reference, not text
    return cleanLyrics(value);
  };
  for (const text of [joined, unescapeOnce(joined)]) {
    const lower = text.toLowerCase();
    const own = '"id":"' + id + '"';
    const anchors = [];
    for (let at = lower.indexOf(own); at !== -1 && anchors.length < 20; at = lower.indexOf(own, at + own.length)) anchors.push(at);
    for (const at of anchors) {
      // forward: this clip's fields, up to the next clip object
      const chunk = text.slice(at, at + WINDOW);
      const nextClip = chunk.slice(own.length).search(CLIP_ID);
      const scope = nextClip === -1 ? chunk : chunk.slice(0, own.length + nextClip);
      const found = promptIn(text, scope, at);
      if (found) return found;
    }
    for (const at of anchors) {
      // some payloads write the metadata before the id: look back, no further than the previous clip
      const from = Math.max(0, at - 4 * WINDOW);
      let scope = text.slice(from, at);
      let cut = -1;
      let m;
      CLIP_ID.lastIndex = 0;
      while ((m = CLIP_ID.exec(scope))) cut = m.index;
      const start = cut === -1 ? from : from + cut;
      scope = text.slice(start, at);
      // the last metadata object before the id is this clip's
      let last = -1;
      META.lastIndex = 0;
      while ((m = META.exec(scope))) last = m.index;
      if (last === -1) continue;
      const found = promptIn(text, scope.slice(last), start + last);
      if (found) return found;
    }
  }
  return null;
}

function parseSongPage(html, uuid) {
  const head = headOf(html);
  const ogTitle = metaContent(head, 'og:title');
  const tm = head.match(/<title[^>]*>([^<]*)<\/title>/i);
  const pageTitle = decodeEntities(tm ? tm[1] : '').trim();
  let title = cleanTitle(ogTitle);
  let artist = '';
  const noSuffix = pageTitle.replace(/\s*\|\s*Suno\s*$/i, '');
  if (title && noSuffix.toLowerCase().startsWith((title + ' by ').toLowerCase())) {
    artist = noSuffix.slice(title.length + 4).trim();
  } else {
    const by = noSuffix.match(/^(.*) by (.+)$/);
    if (by) {
      if (!title) title = cleanTitle(by[1]);
      artist = by[2].trim();
    }
  }
  if (!title) title = cleanTitle(pageTitle);
  const ogImage = decodeEntities(metaContent(head, 'og:image'));
  const ogAudio = decodeEntities(metaContent(head, 'og:audio') || metaContent(head, 'og:audio:url'));
  return {
    title: title || null,
    artist: artist || null,
    coverUrl: /^https:\/\//.test(ogImage) ? ogImage : null,
    audioUrl: extractAudioUrl(html, uuid),
    durationSeconds: findDuration(html, uuid, head),
    lyrics: findLyrics(html, uuid)
  };
}

async function fetchHtml(url) {
  const res = await fetch(url, { redirect: 'manual', headers: pageHeaders() });
  return res;
}

// Follow suno.com/s/<code> hop by hop so the song ID can be read from any redirect,
// including /auth/session-recovery?...redirect=%2Fsong%2F<id>.
async function followShortLink(code, env) {
  const { suno } = origins(env);
  let next = suno + '/s/' + code;
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetchHtml(next);
    const loc = res.headers.get('Location');
    if (res.status >= 300 && res.status < 400 && loc) {
      const abs = new URL(loc, next).toString();
      const id = songIdFromUrlish(abs);
      if (id) return { uuid: id };
      next = abs;
      continue;
    }
    if (res.ok) {
      const html = await readCapped(res, MAX_HTML_BYTES);
      const id = songIdFromHtml(html);
      return { uuid: id, html: id ? html : null };
    }
    return { uuid: null, upstreamStatus: res.status };
  }
  return { uuid: null, upstreamStatus: 'too_many_redirects' };
}

async function handleResolve(url, env) {
  const input = url.searchParams.get('url') || url.searchParams.get('id') || '';
  const scUrl = soundcloudUrlFrom(input);
  if (scUrl) {
    const sc = await resolveSoundCloud(scUrl, env);
    return json(sc.body, sc.status);
  }
  const c = classifyInput(input);
  const r = c.kind === 'playlist' ? await resolvePlaylist(c.uuid, env) : await resolveSong(input, env, url.origin);
  return json(r.body, r.status);
}

// Shared by /resolve and /submit. Returns { status, body }.
async function resolveSong(input, env, selfOrigin) {
  const c = classifyInput(input);
  if (c.error) return { status: 400, body: { ok: false, error: c.error } };
  // One song only here: /submit and /inbox/ingest must never take a whole playlist.
  if (c.kind === 'playlist') return { status: 400, body: { ok: false, error: 'playlist' } };

  const memoKey = c.kind + ':' + (c.uuid || c.code);
  const hit = resolveMemo.get(memoKey);
  // A title-only page is not enough to arm the deck's auto-next timer. Briefly
  // cache it to limit repeat lookups, then allow duration recovery on retry.
  const hitTtl = hit && hit.body.durationSeconds > 0 ? RESOLVE_TTL_MS : RESOLVE_INCOMPLETE_TTL_MS;
  if (hit && Date.now() - hit.at < hitTtl) return { status: 200, body: Object.assign({}, hit.body, { cached: true }) };

  let uuid = c.uuid || null;
  let html = null;
  if (c.kind === 'short') {
    const r = await followShortLink(c.code, env);
    if (!r.uuid) {
      const blocked = r.upstreamStatus === 403 || r.upstreamStatus === 429;
      return { status: blocked ? 502 : 404, body: { ok: false, error: blocked ? 'upstream_blocked' : 'not_found', upstreamStatus: r.upstreamStatus || null } };
    }
    uuid = r.uuid;
    html = r.html;
  }

  const pages = [];
  if (html) pages.push(html);
  let metaStatus = 'ok';
  const { suno } = origins(env);
  // Embed first (that's where the player payload lives), then the song page for og:audio / title.
  const fetched = await Promise.all(['/embed/' + uuid, '/song/' + uuid].map(async (path) => {
    try {
      const res = await fetchHtml(suno + path);
      if (res.ok) return await readCapped(res, MAX_HTML_BYTES);
      if (res.body) {
        try { await res.body.cancel(); } catch (err) { /* ignore */ }
      }
      return { status: res.status };
    } catch (err) {
      return { status: 'error' };
    }
  }));
  let upstreamStatus = null;
  for (const item of fetched) {
    if (typeof item === 'string') pages.push(item);
    else if (!upstreamStatus && item && item.status) upstreamStatus = item.status;
  }
  if (!pages.length) metaStatus = 'upstream_' + (upstreamStatus || 'error');

  let meta = { title: null, artist: null, coverUrl: null, audioUrl: null, durationSeconds: null, lyrics: null };
  for (const page of pages) {
    const parsed = parseSongPage(page, uuid);
    if (!meta.title && parsed.title) meta.title = parsed.title;
    if (!meta.artist && parsed.artist) meta.artist = parsed.artist;
    if (!meta.coverUrl && parsed.coverUrl) meta.coverUrl = parsed.coverUrl;
    if (!meta.durationSeconds && parsed.durationSeconds) meta.durationSeconds = parsed.durationSeconds;
    if (!meta.lyrics && parsed.lyrics) meta.lyrics = parsed.lyrics;
    if (parsed.audioUrl && (!meta.audioUrl || audioScore(parsed.audioUrl) > audioScore(meta.audioUrl))) meta.audioUrl = parsed.audioUrl;
  }

  const self = selfOrigin;
  const scraped = meta.audioUrl;
  const body = {
    ok: true,
    songUuid: uuid,
    title: meta.title,
    artist: meta.artist,
    originalUrl: 'https://suno.com/song/' + uuid,
    embedUrl: 'https://suno.com/embed/' + uuid,
    audioUrl: scraped || 'https://cdn1.suno.ai/' + uuid + '.mp3',
    audioUrlSource: scraped ? 'page' : 'cdn_guess',
    streamProxyUrl: streamEnabled(env) ? self + '/stream?id=' + uuid : null,
    coverUrl: meta.coverUrl,
    durationSeconds: meta.durationSeconds,
    // For the host deck's stage only. The deck never sends lyrics back and /queue drops them.
    lyrics: meta.lyrics,
    metaStatus: metaStatus
  };
  if (metaStatus === 'ok') {
    if (resolveMemo.size >= RESOLVE_CACHE_MAX) resolveMemo.delete(resolveMemo.keys().next().value);
    resolveMemo.set(memoKey, { at: Date.now(), body: body });
  }
  return { status: 200, body: body };
}

// ---------- public Suno playlists ----------

function httpsOrNull(u) {
  return typeof u === 'string' && /^https:\/\//.test(u) ? u.slice(0, 600) : null;
}

// One song of a playlist, from Suno's clip JSON. Null when it is not a usable public song.
function playlistTrack(clip) {
  if (!clip || typeof clip !== 'object' || typeof clip.id !== 'string' || !UUID_FULL.test(clip.id)) return null;
  if (clip.is_trashed === true || clip.is_public === false) return null;
  const meta = clip.metadata && typeof clip.metadata === 'object' ? clip.metadata : {};
  const dur = Number(meta.duration);
  const id = clip.id.toLowerCase();
  return {
    songUuid: id,
    originalUrl: 'https://suno.com/song/' + id,
    title: cleanText(clip.title, 200) || null,
    artist: cleanText(clip.display_name || clip.handle, MAX_NAME) || null,
    coverUrl: httpsOrNull(clip.image_large_url) || httpsOrNull(clip.image_url),
    durationSeconds: dur > 1 && dur < 7200 ? Math.round(dur * 100) / 100 : null,
    lyrics: cleanLyrics(meta.prompt)
  };
}

// Suno's public playlist API first (it carries titles, lengths and lyrics), then the playlist page
// itself as a fallback that only yields song ids.
async function resolvePlaylist(uuid, env) {
  const memoKey = 'playlist:' + uuid;
  const hit = resolveMemo.get(memoKey);
  if (hit && Date.now() - hit.at < PLAYLIST_TTL_MS) return { status: 200, body: Object.assign({}, hit.body, { cached: true }) };

  const { suno, sunoApi } = origins(env);
  const tracks = [];
  const seen = new Set();
  let title = null;
  let total = null;
  let source = null;
  let upstreamStatus = null;
  const add = (t) => {
    if (!t || seen.has(t.songUuid) || tracks.length >= MAX_PLAYLIST_TRACKS) return;
    seen.add(t.songUuid);
    tracks.push(t);
  };

  for (let page = 1; page <= 3 && tracks.length < MAX_PLAYLIST_TRACKS; page++) {
    let data = null;
    try {
      const res = await fetch(sunoApi + '/api/playlist/' + uuid + '/?page=' + page, {
        redirect: 'manual',
        headers: { 'User-Agent': PAGE_UA, Accept: 'application/json', Referer: 'https://suno.com/', Origin: 'https://suno.com' }
      });
      if (!res.ok) {
        upstreamStatus = res.status;
        if (res.body) {
          try { await res.body.cancel(); } catch (err) { /* ignore */ }
        }
        break;
      }
      data = JSON.parse(await readCapped(res, MAX_JSON_BYTES));
    } catch (err) {
      upstreamStatus = upstreamStatus || 'error';
      break;
    }
    if (!data || typeof data !== 'object') break;
    source = 'api';
    if (!title) title = cleanText(data.name || data.title, 200) || null;
    if (typeof data.num_total_results === 'number') total = data.num_total_results;
    const rows = Array.isArray(data.playlist_clips) ? data.playlist_clips : Array.isArray(data.clips) ? data.clips : Array.isArray(data.songs) ? data.songs : [];
    const before = seen.size;
    for (const row of rows) add(playlistTrack(row && row.clip ? row.clip : row));
    if (!rows.length || seen.size === before || (total !== null && seen.size >= total)) break;
  }

  if (!tracks.length) {
    try {
      const res = await fetchHtml(suno + '/playlist/' + uuid);
      if (res.ok) {
        const html = normalizeForIds(await readCapped(res, MAX_HTML_BYTES));
        const head = headOf(html);
        if (!title) title = cleanTitle(metaContent(head, 'og:title')) || null;
        // Song ids only where the page ties them to a song: a /song/ link or a song's own CDN file.
        const re = new RegExp('(?:/song/|cdn[12]\\.suno\\.ai/(?:image_(?:large_)?)?)(' + UUID_SRC + ')', 'gi');
        let m;
        while ((m = re.exec(html))) {
          const id = m[1].toLowerCase();
          if (id !== uuid) add({ songUuid: id, originalUrl: 'https://suno.com/song/' + id, title: null, artist: null, coverUrl: null, durationSeconds: null, lyrics: null });
        }
        if (tracks.length) source = 'html';
      } else {
        upstreamStatus = upstreamStatus || res.status;
        if (res.body) {
          try { await res.body.cancel(); } catch (err) { /* ignore */ }
        }
      }
    } catch (err) {
      upstreamStatus = upstreamStatus || 'error';
    }
  }

  if (!tracks.length) {
    const blocked = upstreamStatus === 401 || upstreamStatus === 403 || upstreamStatus === 429;
    return {
      status: blocked ? 502 : 404,
      body: { ok: false, error: blocked ? 'upstream_blocked' : source ? 'playlist_empty' : 'playlist_not_found', upstreamStatus: upstreamStatus }
    };
  }
  const body = {
    ok: true,
    kind: 'playlist',
    playlistId: uuid,
    title: title,
    originalUrl: 'https://suno.com/playlist/' + uuid,
    source: source,
    total: total !== null ? total : tracks.length,
    truncated: total !== null ? total > tracks.length : tracks.length >= MAX_PLAYLIST_TRACKS,
    tracks: tracks
  };
  if (resolveMemo.size >= RESOLVE_CACHE_MAX) resolveMemo.delete(resolveMemo.keys().next().value);
  resolveMemo.set(memoKey, { at: Date.now(), body: body });
  return { status: 200, body: body };
}

// ---------- YouTube (inbox intake only; playback stays the deck's own iframe) ----------

function youtubeIdFrom(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 2048) return null;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
  } catch (err) {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([^/?#]+)/);
    id = m ? m[1] : u.pathname === '/watch' ? u.searchParams.get('v') : null;
  }
  return id && YT_VIDEO_ID.test(id) ? id : null;
}

// Title and channel from YouTube's public oEmbed. A failed lookup still yields a usable record.
async function resolveYouTube(videoId, env) {
  const watch = 'https://www.youtube.com/watch?v=' + videoId;
  let title = null;
  let artist = null;
  try {
    const res = await fetch(origins(env).youtube + '/oembed?format=json&url=' + encodeURIComponent(watch), { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const data = JSON.parse(await readCapped(res, 100000));
      title = cleanText(data && data.title, 200) || null;
      artist = cleanText(data && data.author_name, MAX_NAME) || null;
    } else if (res.body) {
      try { await res.body.cancel(); } catch (err) { /* ignore */ }
    }
  } catch (err) {
    // keep nulls
  }
  return {
    ok: true,
    songUuid: 'yt-' + videoId,
    trackType: 'youtube',
    youtubeId: videoId,
    title: title,
    artist: artist,
    originalUrl: watch,
    coverUrl: 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg',
    durationSeconds: null
  };
}

// ---------- SoundCloud (3.8.0: /resolve only; playback is the deck's own widget iframe) ----------

const SC_TRACK_HOSTS = ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'];
const SC_SHORT_HOSTS = ['on.soundcloud.com', 'soundcloud.app.goo.gl'];
const SC_RESERVED = ['discover', 'stream', 'you', 'search', 'upload', 'settings'];
const SC_LISTS = ['tracks', 'albums', 'likes', 'reposts', 'followers', 'following', 'popular-tracks', 'toptracks', 'comments'];
const SC_TOKEN = /^s-[A-Za-z0-9]{1,60}$/;
const SC_SONG_ID = /^sc-[a-z0-9_-]{1,120}\/[a-z0-9_-]{1,200}(?:\/s-[a-z0-9]{1,60})?$/;

// A URL object when the input is on one of the SoundCloud hosts /resolve accepts, else null.
function soundcloudUrlFrom(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 2048) return null;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
  } catch (err) {
    return null;
  }
  const host = u.hostname.toLowerCase();
  return SC_TRACK_HOSTS.includes(host) || SC_SHORT_HOSTS.includes(host) ? u : null;
}

// soundcloud.com/<artist>/<track>[/s-<token>] → { songUuid, canonicalUrl }. Sets, profiles and site pages → { error }.
function soundcloudTrack(u) {
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length >= 2 && parts[1].toLowerCase() === 'sets') return { error: 'playlist' };
  if (!parts.length || SC_RESERVED.includes(parts[0].toLowerCase())) return { error: 'not_a_song_link' };
  const secret = u.searchParams.get('secret_token') || '';
  const token = parts.length === 3 ? parts[2] : SC_TOKEN.test(secret) ? secret : '';
  if (parts.length < 2 || parts.length > 3 || (parts.length === 3 && !SC_TOKEN.test(token))) return { error: 'not_a_song_link' };
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{1,200}$/.test(parts[1]) || SC_LISTS.includes(parts[1].toLowerCase())) {
    return { error: 'not_a_song_link' };
  }
  const path = parts[0].toLowerCase() + '/' + parts[1].toLowerCase();
  // utm_*, si and every other query parameter are dropped. A secret token keeps its case in the URL.
  return {
    songUuid: 'sc-' + (path + (token ? '/' + token : '')).toLowerCase(),
    canonicalUrl: 'https://soundcloud.com/' + path + (token ? '/' + token : '')
  };
}

// Follow a short link hop by hop. Only the SoundCloud short hosts are ever fetched; the first hop that
// lands on soundcloud.com is read as the track, and a hop to any other host ends the lookup.
async function followSoundCloud(start, env) {
  let next = start;
  for (let hop = 0; hop < 6; hop++) {
    const host = next.hostname.toLowerCase();
    if (SC_TRACK_HOSTS.includes(host)) return soundcloudTrack(next);
    if (!SC_SHORT_HOSTS.includes(host)) return { error: 'not_soundcloud' };
    const base = origins(env).soundcloudShort || 'https://' + host;
    let res;
    try {
      res = await fetch(base + next.pathname + next.search, { redirect: 'manual', headers: { 'User-Agent': PAGE_UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    } catch (err) {
      return { error: 'short_link_unreachable', status: 502 };
    }
    const loc = res.headers.get('Location');
    if (res.status >= 300 && res.status < 400 && loc) {
      if (res.body) { try { await res.body.cancel(); } catch (err) { /* ignore */ } }
      try {
        next = new URL(loc, next);
      } catch (err) {
        return { error: 'short_link_unresolved', status: 502 };
      }
      continue;
    }
    if (res.ok) {
      // Some short links answer with a page instead of a redirect: its canonical link names the track.
      const html = await readCapped(res, 300000);
      const m = html.match(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+property=["']og:url["'][^>]*content=["']([^"']+)["']/i);
      const found = m ? soundcloudUrlFrom(decodeEntities(m[1])) : null;
      if (found && SC_TRACK_HOSTS.includes(found.hostname.toLowerCase())) return soundcloudTrack(found);
      return { error: 'short_link_unresolved', status: 502 };
    }
    if (res.body) { try { await res.body.cancel(); } catch (err) { /* ignore */ } }
    return { error: 'short_link_unresolved', status: res.status === 404 || res.status === 410 ? 404 : 502, upstreamStatus: res.status };
  }
  return { error: 'short_link_unresolved', status: 502, upstreamStatus: 'too_many_redirects' };
}

// Returns { status, body }. Title, artist and cover come from SoundCloud's public oEmbed; a track
// oEmbed will not describe (private, removed) still resolves, with those three left null.
async function resolveSoundCloud(u, env) {
  const memoKey = 'sc:' + u.hostname.toLowerCase() + u.pathname + (u.searchParams.get('secret_token') ? '?' + u.searchParams.get('secret_token') : '');
  const hit = resolveMemo.get(memoKey);
  if (hit && Date.now() - hit.at < (hit.body.title ? RESOLVE_TTL_MS : RESOLVE_INCOMPLETE_TTL_MS)) {
    return { status: 200, body: Object.assign({}, hit.body, { cached: true }) };
  }
  const t = await followSoundCloud(u, env);
  if (t.error) {
    const body = { ok: false, error: t.error, provider: 'soundcloud' };
    if (t.upstreamStatus !== undefined) body.upstreamStatus = t.upstreamStatus;
    return { status: t.status || 400, body: body };
  }
  let title = null;
  let artist = null;
  let coverUrl = null;
  let metaStatus = 'unavailable';
  try {
    const res = await fetch(origins(env).soundcloud + '/oembed?format=json&url=' + encodeURIComponent(t.canonicalUrl), { headers: { Accept: 'application/json', 'User-Agent': UA } });
    if (res.ok) {
      const data = JSON.parse(await readCapped(res, 100000));
      artist = cleanText(data && data.author_name, MAX_NAME) || null;
      title = cleanText(data && data.title, 200) || null;
      // oEmbed titles read "<track> by <artist>".
      if (title && artist && title.length > artist.length + 4 && title.slice(-(artist.length + 4)) === ' by ' + artist) {
        title = title.slice(0, -(artist.length + 4)).trim() || title;
      }
      const thumb = data && typeof data.thumbnail_url === 'string' ? data.thumbnail_url.slice(0, 600) : '';
      coverUrl = /^https:\/\//.test(thumb) ? thumb : null;
      metaStatus = 'ok';
    } else if (res.body) {
      try { await res.body.cancel(); } catch (err) { /* ignore */ }
    }
  } catch (err) {
    // keep nulls
  }
  const body = {
    ok: true,
    provider: 'soundcloud',
    trackType: 'soundcloud',
    songUuid: t.songUuid,
    canonicalUrl: t.canonicalUrl,
    originalUrl: t.canonicalUrl,
    title: title,
    artist: artist,
    coverUrl: coverUrl,
    durationSeconds: null,
    metaStatus: metaStatus
  };
  if (resolveMemo.size >= RESOLVE_CACHE_MAX) resolveMemo.delete(resolveMemo.keys().next().value);
  resolveMemo.set(memoKey, { at: Date.now(), body: body });
  return { status: 200, body: body };
}

// One song for /submit and /inbox/ingest: a SoundCloud track or short link goes to the SoundCloud
// lookup (a set answers 400 'playlist'), anything else to the Suno lookup. Returns { status, body }.
async function resolveAnySong(input, env, selfOrigin) {
  const scUrl = soundcloudUrlFrom(input);
  return scUrl ? resolveSoundCloud(scUrl, env) : resolveSong(input, env, selfOrigin);
}

// ---------- /stream ----------

async function openAudio(request, upstreamUrl) {
  const range = request.headers.get('Range');
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const upstream = await fetch(upstreamUrl, {
    method: method,
    redirect: 'follow',
    headers: Object.assign(
      {
        'User-Agent': PAGE_UA,
        Referer: 'https://suno.com/',
        Origin: 'https://suno.com',
        Accept: 'audio/*,*/*;q=0.8'
      },
      range ? { Range: range } : {}
    )
  });
  if (upstream.status !== 200 && upstream.status !== 206 && upstream.status !== 416) {
    if (upstream.body) {
      try { await upstream.body.cancel(); } catch (err) { /* ignore */ }
    }
    return { upstream: null, status: upstream.status };
  }
  if (method === 'HEAD' || upstream.status === 416) return { upstream: upstream, status: upstream.status };
  const type = upstream.headers.get('Content-Type') || '';
  const startAtZero = !range || /^bytes=0-/i.test(range);
  if (startAtZero && upstream.body) {
    const reader = upstream.body.getReader();
    const first = await reader.read();
    const prefix = first.value || new Uint8Array();
    const peeked = new Response(new ReadableStream({
      async start(controller) {
        if (prefix.byteLength) controller.enqueue(prefix);
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      }
    }), { status: upstream.status, headers: upstream.headers });
    // Clear audio starts with a known container. Encrypted Suno blobs do not — leave those
    // for the browser to request directly from the listener's own IP.
    if (!/^audio\//i.test(type) || !audioMagic(prefix)) {
      try { await peeked.body.cancel(); } catch (err) { /* ignore */ }
      return { upstream: null, status: 415 };
    }
    return { upstream: peeked, status: upstream.status };
  }
  if (!/^audio\//i.test(type)) {
    if (upstream.body) {
      try { await upstream.body.cancel(); } catch (err) { /* ignore */ }
    }
    return { upstream: null, status: 415 };
  }
  return { upstream: upstream, status: upstream.status };
}

function proxyAudio(request, opened, sourceHost) {
  const upstream = opened.upstream;
  const h = new Headers(CORS);
  for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified']) {
    const v = upstream.headers.get(name);
    if (v) h.set(name, v);
  }
  const type = upstream.headers.get('Content-Type') || '';
  h.set('Content-Type', /^audio\//i.test(type) ? type : 'audio/mpeg');
  if (!h.has('Accept-Ranges')) h.set('Accept-Ranges', 'bytes');
  h.set('Cache-Control', upstream.status === 416 ? 'no-store' : 'public, max-age=86400');
  h.set('X-AIU-Source', sourceHost);
  return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: h });
}

async function handleStream(request, url, env) {
  if (!streamEnabled(env)) return json({ ok: false, error: 'stream_disabled' }, 404);
  const id = (url.searchParams.get('id') || '').toLowerCase();
  if (!UUID_FULL.test(id)) return json({ ok: false, error: 'invalid_id' }, 400);

  const candidates = [];
  try {
    const resolved = await resolveSong(id, env, url.origin);
    const scraped = resolved && resolved.body && resolved.body.audioUrlSource === 'page' ? resolved.body.audioUrl : '';
    if (scraped && allowedAudioUrl(scraped, id)) candidates.push(scraped);
  } catch (err) {
    // CDN guesses below still run
  }
  for (const base of origins(env).cdn) candidates.push(base + '/' + id + '.mp3');

  const tried = [];
  const seen = {};
  for (const target of candidates) {
    if (seen[target]) continue;
    seen[target] = true;
    let opened;
    try {
      opened = await openAudio(request, target);
    } catch (err) {
      tried.push('error');
      continue;
    }
    tried.push(opened.status);
    if (opened.upstream) {
      let host = 'audio';
      try { host = new URL(target).hostname; } catch (err) { /* ignore */ }
      return proxyAudio(request, opened, host);
    }
  }
  const locked = tried.some((s) => s === 401 || s === 403 || s === 415);
  return json({ ok: false, error: locked ? 'stream_locked' : 'stream_unavailable', upstreamStatus: tried }, locked ? 403 : 404);
}

// ---------- /queue ----------

async function keysMatch(given, expected) {
  const enc = new TextEncoder();
  const a = enc.encode(String(given || ''));
  const b = enc.encode(String(expected || ''));
  if (a.byteLength !== b.byteLength || a.byteLength === 0) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

function cleanTrack(t) {
  if (!t || typeof t !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(t)) {
    // The queue is public. Lyrics stay on the host deck.
    if (k.length > 40 || k === 'lyrics') continue;
    if (typeof v === 'string') out[k] = v.slice(0, k === 'audioUrl' ? 2000 : 600);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return typeof out.id === 'string' && typeof out.songUuid === 'string' ? out : null;
}

async function handleQueue(request, env) {
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);

  if (request.method === 'GET' || request.method === 'HEAD') {
    // Listeners poll this. The answer may be up to 10 s old: Cloudflare's edge cache serves it
    // without running the Worker where [cache] is enabled, and this copy saves the KV read otherwise.
    const now = Date.now();
    if (!queueMemo || queueMemo.kv !== env.AIU_QUEUE_KV || now < queueMemo.at || now - queueMemo.at >= QUEUE_READ_TTL_MS) {
      const stored = await env.AIU_QUEUE_KV.get(QUEUE_KEY, 'json');
      queueMemo = { kv: env.AIU_QUEUE_KV, at: now, body: { ok: true, data: stored ? stored.data : null, updatedAt: stored ? stored.updatedAt : 0 } };
    }
    return json(queueMemo.body, 200, { 'Cache-Control': QUEUE_CACHE_CONTROL });
  }

  if (request.method !== 'POST' && request.method !== 'PUT') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_HOST_KEY) return json({ ok: false, error: 'host_key_not_configured' }, 503);
  if (!(await keysMatch(request.headers.get('X-AIU-Host-Key'), env.AIU_HOST_KEY))) {
    return json({ ok: false, error: 'unauthorized' }, 401);
  }
  if (Number(request.headers.get('Content-Length') || 0) > MAX_QUEUE_BYTES) return json({ ok: false, error: 'too_large' }, 413);
  const text = await request.text();
  if (text.length > MAX_QUEUE_BYTES) return json({ ok: false, error: 'too_large' }, 413);

  let body;
  try {
    body = JSON.parse(text);
  } catch (err) {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  const data = body && typeof body === 'object' ? body.data : null;
  if (!data || typeof data !== 'object' || !Array.isArray(data.tracks)) return json({ ok: false, error: 'invalid_queue' }, 400);
  if (data.tracks.length > MAX_TRACKS) return json({ ok: false, error: 'too_many_tracks', max: MAX_TRACKS }, 413);

  const nowPlaying = cleanTrack(data.nowPlaying);
  let preCue = cleanTrack(data.preCue);
  // The audible song is not a legal Pre-cue. Keeping it there made the next
  // advance reload the song that was already playing.
  if (preCue && nowPlaying && preCue.id === nowPlaying.id) preCue = null;
  const clean = {
    tracks: data.tracks.map(cleanTrack).filter(Boolean),
    nowPlaying: nowPlaying,
    preCue: preCue,
    activeTab: typeof data.activeTab === 'string' ? data.activeTab.slice(0, 20) : 'incoming',
    deckVersion: typeof data.deckVersion === 'string' ? data.deckVersion.slice(0, 20) : null,
    submissionsOpen: data.submissionsOpen !== false
  };
  const updatedAt = Date.now();
  try {
    await env.AIU_QUEUE_KV.put(QUEUE_KEY, JSON.stringify({ data: clean, updatedAt: updatedAt, version: 1 }));
  } catch (err) {
    return json({ ok: false, error: 'kv_write_failed', detail: String((err && err.message) || err).slice(0, 200) }, 503);
  }
  queueMemo = null;
  return json({ ok: true, updatedAt: updatedAt, tracks: clean.tracks.length });
}

// ---------- guest requests ----------

// Returns a Response when the caller isn't the host, otherwise null.
async function hostCheck(request, env) {
  if (!env.AIU_HOST_KEY) return json({ ok: false, error: 'host_key_not_configured' }, 503);
  if (!(await keysMatch(request.headers.get('X-AIU-Host-Key'), env.AIU_HOST_KEY))) {
    return json({ ok: false, error: 'unauthorized' }, 401);
  }
  return null;
}

// Plain one-line text: no control characters or direction-override tricks, collapsed spaces,
// cut to `max` characters without splitting emoji.
function cleanText(s, max) {
  const chars = Array.from(String(s || '')).map((ch) => {
    const c = ch.codePointAt(0);
    const bad = c < 32 || c === 127 || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
    return bad ? ' ' : ch;
  });
  return Array.from(chars.join('').replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

async function addressTag(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  const data = new TextEncoder().encode('aiu:' + ip + ':' + (env.AIU_HOST_KEY || ''));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
}

function submitGapMs(env) {
  const s = Number(env.SUBMIT_GAP_SECONDS);
  return (s >= 0 && s <= 3600 ? s : 15) * 1000;
}

function randomTag(n) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}

async function readQueue(env) {
  const stored = await env.AIU_QUEUE_KV.get(QUEUE_KEY, 'json');
  return stored && stored.data ? stored : null;
}

// GET /playlist — what guests see: now playing, up next, recent, how many are waiting.
async function handlePlaylist(env) {
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const stored = await readQueue(env);
  const d = stored ? stored.data : null;
  const withdrawn = await readWithdrawn(env);
  const tracks = (d && Array.isArray(d.tracks) ? d.tracks : []).filter((t) => !isWithdrawn(t, withdrawn));
  const pick = (t) => ({
    id: t.id,
    owner: typeof t.owner === 'string' ? t.owner : null,
    songUuid: t.songUuid,
    title: t.title || null,
    artist: t.artist && t.artist !== '@SunoArtist' ? t.artist : null,
    durationSeconds: typeof t.durationSeconds === 'number' ? t.durationSeconds : null,
    coverUrl: typeof t.coverUrl === 'string' ? t.coverUrl : null,
    submittedBy: t.submittedBy || null,
    blurb: t.blurb || null,
    startedAt: typeof t.startedAt === 'number' ? t.startedAt : null
  });
  let nowPlaying = null;
  if (d && d.nowPlaying) {
    const rec = tracks.find((t) => t.id === d.nowPlaying.id) || {};
    nowPlaying = pick(Object.assign({}, d.nowPlaying, { owner: rec.owner, submittedBy: rec.submittedBy, blurb: rec.blurb, coverUrl: d.nowPlaying.coverUrl || rec.coverUrl }));
  }
  const played = tracks.filter((t) => t.status === 'played').sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const explicitlyPaused = !!(d && d.submissionsOpen === false);
  const sessionActive = !!nowPlaying || tracks.some((t) => t.status === 'incoming' || t.status === 'queued' || t.status === 'playing');
  const npId = nowPlaying && nowPlaying.id;
  let queued = tracks.filter((t) => t.status === 'queued' && t.id !== npId);
  const cue = d && d.preCue;
  if (cue && cue.id && cue.id !== npId) {
    const idx = queued.findIndex((t) => t.id === cue.id);
    if (idx > 0) {
      const row = queued[idx];
      queued.splice(idx, 1);
      queued.unshift(row);
    }
  }
  return json({
    ok: true,
    updatedAt: stored ? stored.updatedAt : 0,
    // New requests follow the DJ's pause switch. A live session still counts as an open inbox
    // so desktop and the guest page show Playlist / Recently Played instead of "not open yet".
    submissionsOpen: !explicitlyPaused,
    inboxOpen: sessionActive || !explicitlyPaused,
    nowPlaying: nowPlaying,
    upNext: queued.slice(0, 100).map(pick),
    recent: played.slice(0, 10).map(pick),
    pendingCount: tracks.filter((t) => t.status === 'incoming').length,
    pendingSongs: tracks.filter((t) => t.status === 'incoming').map((t) => t.songUuid),
    playedSongs: played.map((t) => t.songUuid)
  });
}

// POST /submit — a guest request, signed with the guest's name + PIN.
// One KV write per accepted request (plus a tiny "new mail" marker; a new name costs one more).
async function handleSubmit(request, url, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const text = await request.text();
  if (text.length > MAX_SUBMIT_BYTES) return json({ ok: false, error: 'too_large' }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch (err) {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid_json' }, 400);
  const name = cleanText(body.name, MAX_NAME);
  const blurb = cleanText(body.blurb, MAX_BLURB);
  if (!name) return json({ ok: false, error: 'missing_name' }, 400);

  const stored = await readQueue(env);
  const q = stored ? stored.data : null;
  if (q && q.submissionsOpen === false) return json({ ok: false, error: 'submissions_closed' }, 403);

  const tag = await addressTag(request, env);
  const now = Date.now();
  const gap = submitGapMs(env);
  const last = submitSeen.get(tag);
  if (last && now - last < gap) {
    return json({ ok: false, error: 'slow_down', retryAfter: Math.ceil((gap - (now - last)) / 1000) }, 429);
  }

  const acct = await checkAccount(request, env, name, body.pin);
  if (!acct.ok) return json(acct.body, acct.status);

  // 3.8.0: SoundCloud track and short links are taken too (a set is refused with 400 'playlist').
  const r = await resolveAnySong(body.url, env, url.origin);
  if (!r.body.ok) return json(r.body, r.status);
  const song = r.body;

  const withdrawn = await readWithdrawn(env);
  const tracks = (q && Array.isArray(q.tracks) ? q.tracks : []).filter((t) => !isWithdrawn(t, withdrawn));
  const active = tracks.find((t) => t.songUuid === song.songUuid && (t.status === 'incoming' || t.status === 'queued' || t.status === 'playing'));
  const playingNow = q && q.nowPlaying && q.nowPlaying.songUuid === song.songUuid;
  if (active || playingNow) {
    const where = playingNow || (active && active.status === 'playing') ? 'playing' : active.status === 'queued' ? 'queued' : 'pending';
    return json({ ok: false, error: 'already_in_queue', where: where, title: song.title }, 409);
  }

  const id = SUB_PREFIX + now.toString(36).padStart(9, '0') + ':' + randomTag(6);
  const record = {
    id: id,
    songUuid: song.songUuid,
    title: song.title,
    artist: song.artist,
    durationSeconds: song.durationSeconds,
    coverUrl: song.coverUrl,
    submittedBy: acct.name,
    owner: acct.owner,
    blurb: blurb || null,
    submittedAt: now
  };
  if (song.provider === 'soundcloud') {
    record.trackType = 'soundcloud';
    record.originalUrl = song.canonicalUrl;
  }
  try {
    await env.AIU_QUEUE_KV.put(id, JSON.stringify(record), { expirationTtl: SUB_TTL_SECONDS, metadata: { s: song.songUuid } });
  } catch (err) {
    return json({ ok: false, error: 'kv_write_failed' }, 503);
  }
  submitSeen.set(tag, now);
  if (submitSeen.size > 5000) submitSeen.delete(submitSeen.keys().next().value);
  try {
    await env.AIU_QUEUE_KV.put(INBOX_MARK, String(now));
  } catch (err) {
    // The marker only speeds up the deck's check; the deck also does a full check every few minutes.
  }
  return json({ ok: true, id: id, songUuid: song.songUuid, title: song.title, artist: song.artist, durationSeconds: song.durationSeconds, name: acct.name, owner: acct.owner, newName: acct.created });
}

// GET /inbox (host) — waiting requests. With ?since=<marker> it skips the listing when nothing new
// has arrived, which keeps the deck's polling inside KV's free daily allowance.
// POST /inbox/ack (host) — { ids: [...], withdrawn: [...] } removes requests the deck has taken in
// and take-backs the deck has applied.
// Every answer also carries `withdrawn`: songs guests took back, for the deck to remove.
async function handleInbox(request, url, env) {
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const denied = await hostCheck(request, env);
  if (denied) return denied;

  if (url.pathname === '/inbox/ack') {
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
    let body;
    try {
      body = JSON.parse(await request.text());
    } catch (err) {
      return json({ ok: false, error: 'invalid_json' }, 400);
    }
    const ids = (body && Array.isArray(body.ids) ? body.ids : [])
      .filter((k) => typeof k === 'string' && k.indexOf(SUB_PREFIX) === 0 && k.length <= 64)
      .slice(0, MAX_INBOX);
    await Promise.all(ids.map((k) => env.AIU_QUEUE_KV.delete(k).catch(() => null)));
    const done = (body && Array.isArray(body.withdrawn) ? body.withdrawn : []).filter((k) => typeof k === 'string');
    let cleared = 0;
    if (done.length) {
      const list = await readWithdrawn(env);
      const keep = list.filter((w) => done.indexOf(w.wid) === -1);
      cleared = list.length - keep.length;
      if (cleared) await writeWithdrawn(env, keep).catch(() => null);
    }
    const answer = { ok: true, deleted: ids.length, cleared: cleared };
    // 3.7.0: remote commands the PC master has run go out with the same call.
    if (body && Array.isArray(body.remoteIds)) answer.remoteDeleted = await deleteRemoteCmds(env, body.remoteIds);
    return json(answer);
  }

  if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
  const marker = Number(await env.AIU_QUEUE_KV.get(INBOX_MARK)) || 0;
  const withdrawn = await readWithdrawn(env);
  // 3.7.0: with ?rcmdSince=<marker> the answer also carries the phone remote's waiting commands.
  // One small KV read while nothing is waiting; the listing only runs once the marker has moved.
  const remote = url.searchParams.has('rcmdSince') ? await readRemoteCmds(env, Number(url.searchParams.get('rcmdSince')) || 0) : {};
  if (url.searchParams.has('since') && marker <= (Number(url.searchParams.get('since')) || 0)) {
    return json(Object.assign({ ok: true, items: [], withdrawn: withdrawn, marker: marker, skipped: true }, remote));
  }
  const list = await env.AIU_QUEUE_KV.list({ prefix: SUB_PREFIX, limit: MAX_INBOX });
  const values = await Promise.all(list.keys.map((k) => env.AIU_QUEUE_KV.get(k.name, 'json').catch(() => null)));
  const items = values.filter((v) => v && typeof v.id === 'string').sort((a, b) => (a.submittedAt || 0) - (b.submittedAt || 0));
  return json(Object.assign({ ok: true, items: items, withdrawn: withdrawn, marker: marker, more: !list.list_complete }, remote));
}

// ---------- 3.7.0 mobile remote bus ----------
//
// The PC master deck is the only thing that plays audio and the only thing that writes the queue.
// It saves a small mirror of itself here (POST /remote/state) and collects taps with its inbox
// check (GET /inbox?rcmdSince=). A phone remote reads the mirror (GET /remote/state) and sends taps
// (POST /remote/cmd). Every route needs the host key, so none of this is visible through /queue.

// Plain values only: a short clean string, a finite number, a boolean or null. Anything else is undefined.
function remoteScalar(v) {
  if (typeof v === 'string') return cleanText(v, 600);
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean' || v === null) return v;
  return undefined;
}

// A flat object of plain values. Nested data, lyrics and anything named like a credential are left out.
function remoteFlat(obj, maxKeys) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (n >= (maxKeys || 24)) break;
    if (k.length > 40 || k === 'lyrics' || REMOTE_SECRET_NAME.test(k)) continue;
    const clean = remoteScalar(v);
    if (clean === undefined) continue;
    out[k] = clean;
    n += 1;
  }
  return out;
}

function remoteRow(t) {
  const row = remoteFlat(t, 24);
  return typeof row.id === 'string' && row.id ? row : null;
}

function byteLength(text) {
  return new TextEncoder().encode(text).byteLength;
}

async function handleRemote(request, url, env) {
  // The key is checked before anything else, unknown /remote/* paths included.
  const denied = await hostCheck(request, env);
  if (denied) return denied;
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  if (url.pathname === '/remote/state') return await handleRemoteState(request, url, env);
  if (url.pathname === '/remote/cmd') return await handleRemoteCmd(request, env);
  if (url.pathname === '/remote/ack') return await handleRemoteAck(request, env);
  return json({ ok: false, error: 'not_found' }, 404);
}

async function handleRemoteState(request, url, env) {
  if (request.method === 'GET') {
    const stored = await env.AIU_QUEUE_KV.get(REMOTE_STATE_KEY, 'json');
    const issuedAt = stored && typeof stored.issuedAt === 'number' ? stored.issuedAt : 0;
    const now = Date.now();
    if (!issuedAt) return json({ ok: true, state: null, issuedAt: 0, now: now });
    if (url.searchParams.has('since') && issuedAt <= (Number(url.searchParams.get('since')) || 0)) {
      return json({ ok: true, skipped: true, issuedAt: issuedAt, now: now });
    }
    return json({ ok: true, state: stored, issuedAt: issuedAt, now: now });
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (Number(request.headers.get('Content-Length') || 0) > MAX_REMOTE_STATE_BYTES) return json({ ok: false, error: 'too_large', maxBytes: MAX_REMOTE_STATE_BYTES }, 413);
  const text = await request.text();
  if (byteLength(text) > MAX_REMOTE_STATE_BYTES) return json({ ok: false, error: 'too_large', maxBytes: MAX_REMOTE_STATE_BYTES }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch (err) {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  const src = body && typeof body === 'object' && body.state && typeof body.state === 'object' ? body.state : body;
  if (!src || typeof src !== 'object' || Array.isArray(src) || !Array.isArray(src.tracks)) return json({ ok: false, error: 'invalid_state' }, 400);
  const tossed = Number(src.hygieneTossed);
  const offset = Number(src.lyricOffset);
  const toggles = {};
  for (const [k, v] of Object.entries(remoteFlat(src.toggles, 24))) if (typeof v === 'boolean') toggles[k] = v;
  const issuedAt = Date.now();
  const clean = {
    issuedAt: issuedAt,
    masterHostId: cleanText(src.masterHostId, 64) || null,
    nowPlaying: remoteRow(src.nowPlaying),
    preCue: remoteRow(src.preCue),
    clock: remoteFlat(src.clock, 12),
    tracks: src.tracks.slice(0, MAX_TRACKS).map(remoteRow).filter(Boolean),
    inbox: (Array.isArray(src.inbox) ? src.inbox : []).slice(0, MAX_REMOTE_INBOX).map(remoteRow).filter(Boolean),
    toggles: toggles,
    hygieneTossed: tossed >= 0 && Number.isFinite(tossed) ? Math.round(tossed) : 0,
    lyricOffset: Number.isFinite(offset) ? Math.max(-600, Math.min(600, offset)) : 0
  };
  const out = JSON.stringify(clean);
  // The host key is never stored, not even as a value the deck sent by mistake.
  if (env.AIU_HOST_KEY && out.indexOf(String(env.AIU_HOST_KEY)) !== -1) return json({ ok: false, error: 'secret_in_state' }, 400);
  const bytes = byteLength(out);
  if (bytes > MAX_REMOTE_STATE_BYTES) return json({ ok: false, error: 'too_large', maxBytes: MAX_REMOTE_STATE_BYTES }, 413);
  try {
    await env.AIU_QUEUE_KV.put(REMOTE_STATE_KEY, out, { expirationTtl: REMOTE_STATE_TTL_SECONDS });
  } catch (err) {
    return json({ ok: false, error: 'kv_write_failed' }, 503);
  }
  return json({ ok: true, issuedAt: issuedAt, bytes: bytes, tracks: clean.tracks.length, inbox: clean.inbox.length });
}

// The fields each action may carry. Anything else in the payload is dropped; a bad one is refused.
function cleanRemotePayload(action, p) {
  p = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  const id = typeof p.id === 'string' && REMOTE_ID.test(p.id) ? p.id : '';
  switch (action) {
    case 'transport':
      return REMOTE_TRANSPORT.indexOf(p.op) !== -1 ? { op: p.op } : null;
    case 'play_now':
    case 'swap_up_next':
    case 'remove_track':
      return id ? { id: id } : null;
    case 'move_track':
      return id && (p.dir === 'up' || p.dir === 'down') ? { id: id, dir: p.dir } : null;
    case 'add_links': {
      if (typeof p.text !== 'string') return null;
      const lines = p.text.slice(0, MAX_REMOTE_TEXT).split(/\r\n?|\n/).map((line) => cleanText(line, 2048)).filter(Boolean).slice(0, 50);
      return lines.length ? { text: lines.join('\n') } : null;
    }
    case 'inbox_action':
      return id && REMOTE_INBOX_ACTIONS.indexOf(p.action) !== -1 ? { id: id, action: p.action } : null;
    case 'toggle_setting':
      return REMOTE_TOGGLES.indexOf(p.name) !== -1 && typeof p.value === 'boolean' ? { name: p.name, value: p.value } : null;
    case 'lyric_offset':
      if (typeof p.value === 'number' && Number.isFinite(p.value) && Math.abs(p.value) <= 600) return { value: p.value };
      if (typeof p.delta === 'number' && Number.isFinite(p.delta) && p.delta !== 0 && Math.abs(p.delta) <= 60) return { delta: p.delta };
      return null;
    default:
      return null;
  }
}

// POST /remote/cmd (host) — { cmdId, action, payload }. One KV write for the command and one for the
// marker the PC master watches. cmdId is the phone's own id for the tap: the PC master runs each cmdId once.
async function handleRemoteCmd(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  const text = await request.text();
  if (text.length > MAX_RCMD_BYTES) return json({ ok: false, error: 'too_large' }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch (err) {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ ok: false, error: 'invalid_json' }, 400);
  if (typeof body.cmdId !== 'string' || !REMOTE_CMD_ID.test(body.cmdId)) return json({ ok: false, error: 'invalid_cmd_id' }, 400);
  if (typeof body.action !== 'string' || REMOTE_ACTIONS.indexOf(body.action) === -1) return json({ ok: false, error: 'invalid_action' }, 400);
  const payload = cleanRemotePayload(body.action, body.payload);
  if (!payload) return json({ ok: false, error: 'invalid_payload' }, 400);
  const now = Date.now();
  const id = RCMD_PREFIX + now.toString(36).padStart(9, '0') + ':' + randomTag(6);
  try {
    await env.AIU_QUEUE_KV.put(id, JSON.stringify({ id: id, cmdId: body.cmdId, action: body.action, payload: payload, at: now }), { expirationTtl: RCMD_TTL_SECONDS });
    await env.AIU_QUEUE_KV.put(RCMD_MARK, String(now));
  } catch (err) {
    return json({ ok: false, error: 'kv_write_failed' }, 503);
  }
  return json({ ok: true, id: id, cmdId: body.cmdId, at: now });
}

// Waiting commands, oldest first, when the marker is past `since`.
async function readRemoteCmds(env, since) {
  const mark = Number(await env.AIU_QUEUE_KV.get(RCMD_MARK)) || 0;
  if (mark <= since) return { remoteCmds: [], remoteCmdMarker: mark };
  const list = await env.AIU_QUEUE_KV.list({ prefix: RCMD_PREFIX, limit: MAX_RCMDS });
  const values = await Promise.all(list.keys.map((k) => env.AIU_QUEUE_KV.get(k.name, 'json').catch(() => null)));
  const cmds = values.filter((v) => v && typeof v.id === 'string' && typeof v.cmdId === 'string' && typeof v.action === 'string')
    .sort((a, b) => (a.at || 0) - (b.at || 0) || (a.id < b.id ? -1 : 1));
  return { remoteCmds: cmds, remoteCmdMarker: mark };
}

async function deleteRemoteCmds(env, raw) {
  const ids = (Array.isArray(raw) ? raw : [])
    .filter((k) => typeof k === 'string' && k.indexOf(RCMD_PREFIX) === 0 && k.length <= 64)
    .slice(0, MAX_RCMDS);
  await Promise.all(ids.map((k) => env.AIU_QUEUE_KV.delete(k).catch(() => null)));
  return ids.length;
}

// POST /remote/ack (host) — { ids: [...] }. The same removal /inbox/ack does for remoteIds, on its own.
async function handleRemoteAck(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch (err) {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  return json({ ok: true, deleted: await deleteRemoteCmds(env, body && body.ids) });
}

// POST /inbox/ingest (host) — the host's own intake, e.g. the Discord link catcher.
// { items: [{ url, submittedBy, blurb, capturedAt }] } (or one such object). Suno song links and
// YouTube links go straight into the inbox: no name/PIN, no cooldown, and it works while guest
// requests are paused. A link already waiting, queued or playing is reported, not added twice.
async function handleIngest(request, url, env) {
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const denied = await hostCheck(request, env);
  if (denied) return denied;
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  const text = await request.text();
  if (text.length > MAX_INGEST_BYTES) return json({ ok: false, error: 'too_large' }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch (err) {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  const items = body && Array.isArray(body.items) ? body.items : body && typeof body === 'object' && typeof body.url === 'string' ? [body] : null;
  if (!items || !items.length) return json({ ok: false, error: 'missing_items' }, 400);
  if (items.length > MAX_INGEST_ITEMS) return json({ ok: false, error: 'too_many_items', max: MAX_INGEST_ITEMS }, 413);

  // Songs already in the set or already waiting in the inbox (one KV read + one list, no per-item reads).
  const taken = new Set();
  const stored = await readQueue(env);
  const q = stored ? stored.data : null;
  for (const t of q && Array.isArray(q.tracks) ? q.tracks : []) {
    if (t && (t.status === 'incoming' || t.status === 'queued' || t.status === 'playing')) taken.add(t.songUuid);
  }
  if (q && q.nowPlaying && q.nowPlaying.songUuid) taken.add(q.nowPlaying.songUuid);
  const waiting = await env.AIU_QUEUE_KV.list({ prefix: SUB_PREFIX, limit: MAX_INBOX });
  for (const k of waiting.keys) if (k.metadata && typeof k.metadata.s === 'string') taken.add(k.metadata.s);
  let room = MAX_INBOX - waiting.keys.length;

  const accepted = [];
  const rejected = [];
  const now = Date.now();
  for (const item of items) {
    const link = item && typeof item.url === 'string' ? item.url.trim() : '';
    const no = (error, extra) => rejected.push(Object.assign({ url: link.slice(0, 300), error: error }, extra || {}));
    if (!link) { no('missing_url'); continue; }
    const videoId = youtubeIdFrom(link);
    let song;
    if (videoId) {
      song = await resolveYouTube(videoId, env);
    } else {
      const r = await resolveAnySong(link, env, url.origin);
      if (!r.body.ok) { no(r.body.error); continue; }
      song = r.body;
    }
    if (taken.has(song.songUuid)) { no('already_in_queue', { title: song.title || null }); continue; }
    if (room <= 0) { no('inbox_full'); continue; }
    const id = SUB_PREFIX + (now + accepted.length).toString(36).padStart(9, '0') + ':' + randomTag(6);
    const captured = Number(item.capturedAt);
    const record = {
      id: id,
      songUuid: song.songUuid,
      title: song.title,
      artist: song.artist,
      durationSeconds: song.durationSeconds,
      coverUrl: song.coverUrl,
      originalUrl: song.originalUrl,
      submittedBy: cleanText(item.submittedBy, MAX_NAME) || 'Host intake',
      blurb: cleanText(item.blurb, MAX_BLURB) || null,
      submittedAt: now + accepted.length,
      source: 'ingest'
    };
    if (videoId) {
      record.trackType = 'youtube';
      record.youtubeId = videoId;
    }
    if (song.provider === 'soundcloud') record.trackType = 'soundcloud';
    if (captured > 0 && captured < 8640000000000000) record.capturedAt = Math.round(captured);
    try {
      await env.AIU_QUEUE_KV.put(id, JSON.stringify(record), { expirationTtl: SUB_TTL_SECONDS, metadata: { s: song.songUuid } });
    } catch (err) {
      no('kv_write_failed');
      continue;
    }
    taken.add(song.songUuid);
    room -= 1;
    accepted.push({ id: id, songUuid: song.songUuid, title: song.title, artist: song.artist });
  }
  if (accepted.length) {
    try {
      await env.AIU_QUEUE_KV.put(INBOX_MARK, String(Date.now()));
    } catch (err) {
      // The marker only speeds up the deck's check; the deck also does a full check every few minutes.
    }
  }
  return json({ ok: true, accepted: accepted, rejected: rejected });
}

// ---------- guest names + PINs ----------
//
// A guest's name is theirs once they've used it with a 4-digit PIN. The PIN is stored only as a
// salted SHA-256 hash, so nobody (the host included) can read it back. Five wrong PINs in a row lock
// the name for 15 minutes, which makes trying every PIN take weeks instead of minutes. The host can
// forget a name's PIN from the deck so the guest can pick a new one.

// The account key for a display name: "@Derek", "derek" and " Derek " are the same person.
function ownerKey(name) {
  return cleanText(name, MAX_NAME).replace(/^@+/, '').trim().toLowerCase();
}

async function pinHash(salt, pin) {
  const data = new TextEncoder().encode('aiu-pin:v1:' + salt + ':' + pin);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

function addrBlocked(tag, now) {
  const rec = addrTries.get(tag);
  if (!rec || now - rec.start >= ADDR_WINDOW_MS) return 0;
  return rec.count >= ADDR_TRIES_MAX ? Math.ceil((ADDR_WINDOW_MS - (now - rec.start)) / 1000) : 0;
}

function addrBump(tag, now) {
  const rec = addrTries.get(tag);
  if (!rec || now - rec.start >= ADDR_WINDOW_MS) addrTries.set(tag, { start: now, count: 1 });
  else rec.count += 1;
  if (addrTries.size > 5000) addrTries.delete(addrTries.keys().next().value);
}

// Checks a name + PIN, claiming the name if nobody has it yet.
// → { ok: true, owner, name, created } or { ok: false, status, body }
async function checkAccount(request, env, rawName, rawPin) {
  const no = (status, body) => ({ ok: false, status: status, body: Object.assign({ ok: false }, body) });
  const name = cleanText(rawName, MAX_NAME);
  const owner = ownerKey(name);
  if (!owner) return no(400, { error: 'missing_name' });
  const pin = String(rawPin === undefined || rawPin === null ? '' : rawPin).trim();
  if (!pin) return no(400, { error: 'missing_pin' });
  if (!PIN_RE.test(pin)) return no(400, { error: 'bad_pin' });

  const now = Date.now();
  const tag = await addressTag(request, env);
  const wait = addrBlocked(tag, now);
  if (wait) return no(429, { error: 'too_many_tries', retryAfter: wait });

  const key = ACCT_PREFIX + owner;
  const acct = await env.AIU_QUEUE_KV.get(key, 'json');
  if (!acct || typeof acct.hash !== 'string') {
    const salt = randomTag(16);
    const record = { name: name, salt: salt, hash: await pinHash(salt, pin), fails: 0, lockedUntil: 0, createdAt: now };
    try {
      await env.AIU_QUEUE_KV.put(key, JSON.stringify(record));
    } catch (err) {
      return no(503, { error: 'kv_write_failed' });
    }
    addrBump(tag, now);
    return { ok: true, owner: owner, name: name, created: true };
  }

  if (acct.lockedUntil && acct.lockedUntil > now) {
    return no(429, { error: 'locked', retryAfter: Math.ceil((acct.lockedUntil - now) / 1000) });
  }
  const good = await keysMatch(await pinHash(acct.salt, pin), acct.hash);
  if (!good) {
    addrBump(tag, now);
    const fails = (acct.fails || 0) + 1;
    const locked = fails >= PIN_MAX_FAILS;
    acct.fails = locked ? 0 : fails;
    acct.lockedUntil = locked ? now + PIN_LOCK_MS : 0;
    await env.AIU_QUEUE_KV.put(key, JSON.stringify(acct)).catch(() => null);
    return locked
      ? no(429, { error: 'locked', retryAfter: Math.ceil(PIN_LOCK_MS / 1000) })
      : no(401, { error: 'wrong_pin', triesLeft: PIN_MAX_FAILS - fails });
  }
  if (acct.fails || acct.lockedUntil) {
    acct.fails = 0;
    acct.lockedUntil = 0;
    await env.AIU_QUEUE_KV.put(key, JSON.stringify(acct)).catch(() => null);
  }
  return { ok: true, owner: owner, name: acct.name || name, created: false };
}

async function readJsonBody(request) {
  const text = await request.text();
  if (text.length > MAX_SUBMIT_BYTES) return { error: json({ ok: false, error: 'too_large' }, 413) };
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object') return { body: body };
  } catch (err) {
    // fall through
  }
  return { error: json({ ok: false, error: 'invalid_json' }, 400) };
}

// POST /login — { name, pin }. Lets the guest page confirm a name + PIN before they submit.
async function handleLogin(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const r = await readJsonBody(request);
  if (r.error) return r.error;
  const acct = await checkAccount(request, env, r.body.name, r.body.pin);
  if (!acct.ok) return json(acct.body, acct.status);
  return json({ ok: true, name: acct.name, owner: acct.owner, newName: acct.created });
}

// POST /account/reset (host) — { name }. Forgets that name's PIN; the next PIN used claims it again.
async function handleAccountReset(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const denied = await hostCheck(request, env);
  if (denied) return denied;
  const r = await readJsonBody(request);
  if (r.error) return r.error;
  const owner = ownerKey(r.body.name);
  if (!owner) return json({ ok: false, error: 'missing_name' }, 400);
  const existed = !!(await env.AIU_QUEUE_KV.get(ACCT_PREFIX + owner));
  if (existed) await env.AIU_QUEUE_KV.delete(ACCT_PREFIX + owner);
  return json({ ok: true, owner: owner, existed: existed });
}

// ---------- take-backs ----------
//
// The deck owns the queue and saves the whole thing, so the Worker can't just delete a song from it:
// the deck's next save would put it back. Instead a take-back goes on a short list that the deck reads
// with its inbox check. The deck removes the song and clears the entry; until then /playlist hides it.

async function readWithdrawn(env) {
  let list = null;
  try {
    list = await env.AIU_QUEUE_KV.get(WITHDRAWN_KEY, 'json');
  } catch (err) {
    list = null;
  }
  const cutoff = Date.now() - WITHDRAWN_TTL_MS;
  return (Array.isArray(list) ? list : []).filter((w) => w && typeof w.wid === 'string' && typeof w.owner === 'string' && (w.at || 0) > cutoff);
}

async function writeWithdrawn(env, list) {
  await env.AIU_QUEUE_KV.put(WITHDRAWN_KEY, JSON.stringify(list.slice(-MAX_WITHDRAWN)));
}

// A take-back only ever applies to a song by the same owner.
function isWithdrawn(t, withdrawn) {
  if (!t || typeof t.owner !== 'string') return false;
  return withdrawn.some((w) => w.owner === t.owner && ((w.trackId && w.trackId === t.id) || (w.subId && w.subId === t.subId)));
}

// POST /unsubmit — { name, pin, songUuid, subId }. Takes back the guest's own song while it's waiting
// for approval or in the playlist. Once it has started playing it stays.
async function handleUnsubmit(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const r = await readJsonBody(request);
  if (r.error) return r.error;
  const body = r.body;
  const acct = await checkAccount(request, env, body.name, body.pin);
  if (!acct.ok) return json(acct.body, acct.status);
  const owner = acct.owner;

  // A Suno song ID, or (3.8.0) a SoundCloud track ID as /submit returned it.
  const songUuid = typeof body.songUuid === 'string' && (UUID_FULL.test(body.songUuid) || SC_SONG_ID.test(body.songUuid)) ? body.songUuid.toLowerCase() : '';
  const subId = typeof body.subId === 'string' && body.subId.indexOf(SUB_PREFIX) === 0 && body.subId.length <= 64 ? body.subId : '';
  if (!songUuid && !subId) return json({ ok: false, error: 'missing_song' }, 400);

  const entry = { wid: randomTag(12), owner: owner, at: Date.now() };
  let title = null;
  let found = false;

  // 1. Still in the inbox: the deck hasn't taken it in yet.
  if (subId) {
    const sub = await env.AIU_QUEUE_KV.get(subId, 'json');
    if (sub) {
      if (sub.owner !== owner) return json({ ok: false, error: 'not_yours' }, 403);
      await env.AIU_QUEUE_KV.delete(subId);
      entry.subId = subId;
      entry.songUuid = sub.songUuid;
      title = sub.title || null;
      found = true;
    }
  }

  // 2. On the deck: waiting for approval or in the playlist.
  const stored = await readQueue(env);
  const q = stored ? stored.data : null;
  const tracks = q && Array.isArray(q.tracks) ? q.tracks : [];
  const matches = tracks.filter((t) => (subId && t.subId === subId) || (songUuid && t.songUuid === songUuid && (!subId || !t.subId || t.subId === subId)));
  const mine = matches.filter((t) => t.owner === owner);
  const live = mine.find((t) => t.status === 'incoming' || t.status === 'queued');
  if (live) {
    entry.trackId = live.id;
    entry.subId = entry.subId || live.subId;
    entry.songUuid = live.songUuid;
    title = title || live.title || null;
    found = true;
  } else if (!found) {
    const npMine = q && q.nowPlaying && mine.some((t) => t.id === q.nowPlaying.id);
    if (npMine || mine.some((t) => t.status === 'playing')) return json({ ok: false, error: 'already_playing' }, 409);
    if (mine.some((t) => t.status === 'played')) return json({ ok: false, error: 'already_played' }, 409);
    if (matches.length) return json({ ok: false, error: 'not_yours' }, 403);
    // Not in the inbox or the saved queue: the deck may be taking it in right now. Leave a take-back
    // for that request anyway; the deck only applies it to a song by this same owner.
    if (!subId) return json({ ok: false, error: 'not_found' }, 404);
    entry.subId = subId;
    entry.songUuid = songUuid || null;
  }

  const list = await readWithdrawn(env);
  list.push(entry);
  try {
    await writeWithdrawn(env, list);
  } catch (err) {
    return json({ ok: false, error: 'kv_write_failed' }, 503);
  }
  try {
    await env.AIU_QUEUE_KV.put(INBOX_MARK, String(entry.at));
  } catch (err) {
    // The deck still picks it up on its 5-minute full check.
  }
  return json({ ok: true, title: title, songUuid: entry.songUuid || songUuid || null });
}

// ---------- draft 3.5.0: full reset + guest audio uploads (not deployed) ----------

function uploadsEnabled(env) {
  return String(env.UPLOADS_ENABLED || 'false').toLowerCase() === 'true';
}

// Delete every KV key with a prefix (paged). Returns how many were deleted.
async function deletePrefix(env, prefix) {
  let cursor;
  let deleted = 0;
  for (let page = 0; page < 20; page++) {
    const list = await env.AIU_QUEUE_KV.list({ prefix: prefix, cursor: cursor, limit: 1000 });
    await Promise.all(list.keys.map((k) => env.AIU_QUEUE_KV.delete(k.name).catch(() => null)));
    deleted += list.keys.length;
    if (list.list_complete || !list.cursor) break;
    cursor = list.cursor;
  }
  return deleted;
}

// POST /reset (host) — { confirm: "reset-all" }. Empties the saved queue and the guest inbox in one call,
// so a deck Reset cannot be undone by the next sync or the next inbox check. Keeps the pause switch.
async function handleReset(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const denied = await hostCheck(request, env);
  if (denied) return denied;
  const r = await readJsonBody(request);
  if (r.error) return r.error;
  if (r.body.confirm !== 'reset-all') return json({ ok: false, error: 'confirm_required' }, 400);
  const stored = await readQueue(env);
  const prev = stored ? stored.data : null;
  const updatedAt = Date.now();
  const empty = {
    tracks: [],
    nowPlaying: null,
    preCue: null,
    activeTab: 'incoming',
    deckVersion: prev && typeof prev.deckVersion === 'string' ? prev.deckVersion : null,
    submissionsOpen: !(prev && prev.submissionsOpen === false)
  };
  try {
    await env.AIU_QUEUE_KV.put(QUEUE_KEY, JSON.stringify({ data: empty, updatedAt: updatedAt, version: 1 }));
    queueMemo = null;
  } catch (err) {
    return json({ ok: false, error: 'kv_write_failed' }, 503);
  }
  const inboxDeleted = await deletePrefix(env, SUB_PREFIX);
  const uploadsDeleted = await deletePrefix(env, UPL_PREFIX);
  await env.AIU_QUEUE_KV.delete(WITHDRAWN_KEY).catch(() => null);
  await env.AIU_QUEUE_KV.put(INBOX_MARK, String(updatedAt)).catch(() => null);
  return json({ ok: true, updatedAt: updatedAt, inboxDeleted: inboxDeleted, uploadsDeleted: uploadsDeleted });
}

// POST /upload — multipart/form-data { name, pin, blurb, file }. Off unless UPLOADS_ENABLED is "true".
// Stores the file under upl:<id> (3-day TTL) with its metadata. It does NOT enter the /inbox yet: the deck
// plays Suno embeds only, so a file request would need a deck-side player before it can be approved.
async function handleUpload(request, env) {
  if (!uploadsEnabled(env)) return json({ ok: false, error: 'uploads_disabled' }, 404);
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  if (Number(request.headers.get('Content-Length') || 0) > MAX_UPLOAD_BYTES + 64 * 1024) return json({ ok: false, error: 'too_large', maxBytes: MAX_UPLOAD_BYTES }, 413);
  const stored = await readQueue(env);
  if (stored && stored.data && stored.data.submissionsOpen === false) return json({ ok: false, error: 'submissions_closed' }, 403);
  let form;
  try {
    form = await request.formData();
  } catch (err) {
    return json({ ok: false, error: 'invalid_form' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ ok: false, error: 'missing_file' }, 400);
  const m = /\.([A-Za-z0-9]+)$/.exec(String(file.name || ''));
  const ext = m ? m[1].toLowerCase() : '';
  const mime = String(file.type || '').toLowerCase();
  if (!UPLOAD_TYPES[ext] || UPLOAD_TYPES[ext].indexOf(mime) === -1) return json({ ok: false, error: 'unsupported_type' }, 415);
  if (!(file.size > 0)) return json({ ok: false, error: 'empty_file' }, 400);
  if (file.size > MAX_UPLOAD_BYTES) return json({ ok: false, error: 'too_large', maxBytes: MAX_UPLOAD_BYTES }, 413);

  const tag = await addressTag(request, env);
  const now = Date.now();
  const last = submitSeen.get(tag);
  const gap = submitGapMs(env);
  if (last && now - last < gap) return json({ ok: false, error: 'slow_down', retryAfter: Math.ceil((gap - (now - last)) / 1000) }, 429);
  const acct = await checkAccount(request, env, form.get('name'), form.get('pin'));
  if (!acct.ok) return json(acct.body, acct.status);

  const id = UPL_PREFIX + now.toString(36).padStart(9, '0') + ':' + randomTag(6);
  const meta = {
    id: id,
    kind: 'file',
    fileName: cleanText(file.name, 120),
    mimeType: mime,
    sizeBytes: file.size,
    submittedBy: acct.name,
    owner: acct.owner,
    blurb: cleanText(form.get('blurb'), MAX_BLURB) || null,
    submittedAt: now
  };
  try {
    await env.AIU_QUEUE_KV.put(id, await file.arrayBuffer(), { expirationTtl: SUB_TTL_SECONDS, metadata: meta });
  } catch (err) {
    return json({ ok: false, error: 'kv_write_failed' }, 503);
  }
  submitSeen.set(tag, now);
  return json({ ok: true, id: id, title: meta.fileName, name: acct.name, owner: acct.owner, newName: acct.created, kind: 'file' });
}

// GET /uploads (host) — waiting uploads, metadata only.
async function handleUploadList(request, env) {
  if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.AIU_QUEUE_KV) return json({ ok: false, error: 'kv_not_bound' }, 503);
  const denied = await hostCheck(request, env);
  if (denied) return denied;
  const list = await env.AIU_QUEUE_KV.list({ prefix: UPL_PREFIX, limit: MAX_INBOX });
  return json({ ok: true, items: list.keys.map((k) => k.metadata).filter(Boolean) });
}

// GET /audio?id=upl:… — the uploaded file itself (unguessable id; expires with the upload).
async function handleAudio(request, url, env) {
  if (!uploadsEnabled(env)) return json({ ok: false, error: 'uploads_disabled' }, 404);
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'method_not_allowed' }, 405);
  const id = String(url.searchParams.get('id') || '');
  if (id.indexOf(UPL_PREFIX) !== 0 || id.length > 64) return json({ ok: false, error: 'not_found' }, 404);
  const hit = await env.AIU_QUEUE_KV.getWithMetadata(id, 'arrayBuffer');
  if (!hit || !hit.value) return json({ ok: false, error: 'not_found' }, 404);
  const mime = hit.metadata && hit.metadata.mimeType ? hit.metadata.mimeType : 'application/octet-stream';
  return new Response(request.method === 'HEAD' ? null : hit.value, {
    status: 200,
    headers: Object.assign({ 'Content-Type': mime, 'Cache-Control': 'no-store', 'Content-Length': String(hit.value.byteLength) }, CORS)
  });
}
