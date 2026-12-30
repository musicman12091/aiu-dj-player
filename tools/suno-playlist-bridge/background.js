/* AIU Suno Playlist Bridge — MV3 background service worker (v6.1.2, deck contract v15).
   - Auto-injects content-deck.js into already-open AIU Host Deck tabs so #btnSendSunoPlaylist
     enables immediately without tab reloads.
   - Runs every playlist create / read / clip lookup / add as a short call inside the user's open,
     logged-in suno.com tab (world: 'MAIN'). ALL of them go through ONE queue in this file, so two
     requests can never create two playlists or add the same clips twice.
   - Persists only playlistId, autoCreated, syncedByPlaylist and requestId nonces (ids, names,
     booleans) in chrome.storage.local + chrome.storage.session, so an MV3 worker that sleeps after
     30s resumes the same playlist instead of creating a new one.
   - Unpublished Vault Shield: every clip is looked up (GET /api/clip/<uuid>, owned AND guest clips)
     before it is added. Trashed clips are always dropped; unpublished clips are dropped unless the
     deck sends publicOnly:false.
   - Stores ZERO auth tokens, cookies, or credentials anywhere. */
'use strict';

importScripts('core.js');
const Core = globalThis.AiuSunoBridgeCore;

const BRIDGE_VERSION = '6.1.2';
const STATE_KEY = 'aiuSunoBridgeState';
const DECK_URLS = [
  'https://musicman12091.github.io/*',
  'http://127.0.0.1/*',
  'http://localhost/*'
];
const SUNO_URLS = [
  'https://suno.com/*',
  'https://*.suno.com/*'
];

// The one queue. Sync and clear jobs run strictly one after another.
let opQueue = Promise.resolve();

function enqueue(job) {
  const next = opQueue.then(job, job);
  opQueue = next.catch(() => {});
  return next;
}

async function injectDeckTab(tabId) {
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['core.js', 'content-deck.js']
    });
    return true;
  } catch (err) {
    return false;
  }
}

async function findDeckTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: DECK_URLS });
  } catch (err) {
    return [];
  }
  return tabs.filter((t) => t && t.id && Core.isDeckTabUrl(t.url || t.pendingUrl || ''));
}

async function ensureDeckTabs() {
  const tabs = await findDeckTabs();
  let readyCount = 0;
  for (const tab of tabs) {
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { type: 'AIU_BRIDGE_DECK_PING' });
      if (pong && pong.deck) {
        readyCount += 1;
        continue;
      }
    } catch (err) {
      if (await injectDeckTab(tab.id)) {
        try {
          const pong = await chrome.tabs.sendMessage(tab.id, { type: 'AIU_BRIDGE_DECK_PING' });
          if (pong && pong.deck) readyCount += 1;
        } catch (err2) { /* tab is not the host deck */ }
      }
    }
  }
  return readyCount;
}

async function findSunoTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: SUNO_URLS });
  } catch (err) {
    return null;
  }
  const candidates = tabs.filter((t) => t && t.id && Core.isSunoTabUrl(t.url || t.pendingUrl || ''));
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (!!b.active !== !!a.active) return b.active ? 1 : -1;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
  return candidates[0];
}

// Self-contained probe executed in world: 'MAIN' of the suno.com tab.
// Never returns any token or cookie value — only boolean signedIn state.
async function sunoMainWorldProbe() {
  function parseJwtClaims(jwt) {
    if (typeof jwt !== 'string') return null;
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=');
      const json = decodeURIComponent(
        Array.prototype.map.call(atob(padded), (ch) => '%' + ('00' + ch.charCodeAt(0).toString(16)).slice(-2)).join('')
      );
      return JSON.parse(json);
    } catch (err) {
      return null;
    }
  }

  try {
    if (window.Clerk && window.Clerk.session && typeof window.Clerk.session.getToken === 'function') {
      const tok = await window.Clerk.session.getToken();
      if (typeof tok === 'string' && tok.trim()) {
        return { signedIn: true, authSource: 'clerk' };
      }
    }
  } catch (err) { /* fall through to cookie check */ }

  const rawCookie = typeof document !== 'undefined' && document.cookie ? document.cookie : '';
  for (const part of rawCookie.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq === -1 || trimmed.slice(0, eq) !== '__session') continue;
    let val = trimmed.slice(eq + 1);
    try { val = decodeURIComponent(val); } catch (err) { /* ignore */ }
    const claims = parseJwtClaims(val);
    if (!claims) continue;
    const isVisitor = claims['suno.com/claims/visitor'] === true;
    const userId = claims['suno.com/claims/user_id'] || claims.sub || null;
    if (!isVisitor && userId) {
      return { signedIn: true, authSource: 'suno-session' };
    }
  }

  return { signedIn: false, authSource: 'none' };
}

// One self-contained Suno API operation executed in world: 'MAIN' of the suno.com tab.
// Verified against live 2026 suno.com bundles:
//   Hosts: https://studio-api.prod.suno.com (primary) + https://suno.com/a (same-origin fallback)
//   Headers: Authorization: Bearer <token>, Browser-Token, Device-Id, Content-Type: application/json
//   op.kind:
//     playlist  GET  /api/playlist/<id>/?page=1..15   -> { name, is_trashed, num_total_results, playlist_clips: [{ clip: { id } }] }
//     create    POST /api/playlist/create/            body: { name }
//     clips     GET  /api/clip/<uuid>                 -> { id, is_public, is_trashed } for owned AND guest clips
//               (never the owner-only /api/feed/ listing), 4 at a time, answers in exact input index order
//     add       POST /api/playlist/v2/<id>/tracks/add body: { clip_ids } (max 30 per call)
//               POST /api/playlist/update_clips/      body: { playlist_id, update_type: "add", metadata: { clip_ids } } (V1 fallback)
// The orchestration (what to create, what to add, what to persist) lives in the sync runner below.
// Zero tokens are stored or returned: only ids, names, HTTP statuses and booleans leave this function.
async function sunoMainWorldOp(op) {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const CALL_TIMEOUT_MS = 20000;

  // In-page mutex: bridge operations never overlap inside this tab, even if the MV3 worker restarted
  // while an earlier call was still running here.
  const prevOp = window.__aiuSunoBridgeOpChain;
  let releaseOp = function () {};
  window.__aiuSunoBridgeOpChain = new Promise(function (resolve) { releaseOp = resolve; });
  if (prevOp && typeof prevOp.then === 'function') {
    let waitTimer = null;
    await Promise.race([
      Promise.resolve(prevOp).catch(function () {}),
      new Promise(function (resolve) { waitTimer = setTimeout(resolve, 30000); })
    ]);
    clearTimeout(waitTimer);
  }

  function parseJwtClaims(jwt) {
    if (typeof jwt !== 'string') return null;
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=');
      const json = decodeURIComponent(
        Array.prototype.map.call(atob(padded), (ch) => '%' + ('00' + ch.charCodeAt(0).toString(16)).slice(-2)).join('')
      );
      return JSON.parse(json);
    } catch (err) {
      return null;
    }
  }

  function readCookieValues(name) {
    const out = [];
    const raw = typeof document !== 'undefined' && document.cookie ? document.cookie : '';
    for (const part of raw.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1 || trimmed.slice(0, eq) !== name) continue;
      let val = trimmed.slice(eq + 1);
      try { val = decodeURIComponent(val); } catch (err) { /* ignore */ }
      if (val) out.push(val);
    }
    return out;
  }

  async function resolveBearerToken() {
    if (window.Clerk && window.Clerk.session && typeof window.Clerk.session.getToken === 'function') {
      const tok = await window.Clerk.session.getToken();
      if (typeof tok === 'string' && tok.trim()) return tok.trim();
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const cookies = readCookieValues('__session');
    let bestValid = null;
    let expiredSessionId = null;
    for (const tok of cookies) {
      const claims = parseJwtClaims(tok);
      if (!claims) continue;
      const isVisitor = claims['suno.com/claims/visitor'] === true;
      const userId = claims['suno.com/claims/user_id'] || claims.sub || null;
      if (isVisitor || !userId) continue;
      if (typeof claims.exp === 'number' && claims.exp > nowSec + 10) {
        if (!bestValid || (claims.iat || 0) > (bestValid.iat || 0)) {
          bestValid = { token: tok, iat: claims.iat || 0 };
        }
      } else if (typeof claims.sid === 'string' && claims.sid) {
        expiredSessionId = claims.sid;
      }
    }
    if (bestValid) return bestValid.token;

    if (expiredSessionId) {
      const fapiBases = ['https://auth.suno.com', location.origin + '/api/clerk'];
      for (const base of fapiBases) {
        try {
          const r = await fetch(base + '/v1/client/sessions/' + encodeURIComponent(expiredSessionId) + '/tokens', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: ''
          });
          if (r.ok) {
            const d = await r.json();
            if (d && typeof d.jwt === 'string' && d.jwt.trim()) return d.jwt.trim();
          }
        } catch (err) { /* try next FAPI base */ }
      }
    }
    return null;
  }

  function resolveDeviceId() {
    const clean = (v) => String(v || '').replace(/^"+|"+$/g, '').replace(/[^a-zA-Z0-9-]/g, '');
    try {
      const ls = localStorage.getItem('ajs_anonymous_id');
      if (ls && clean(ls)) return clean(ls);
    } catch (err) { /* ignore */ }
    for (const c of readCookieValues('ajs_anonymous_id')) {
      if (clean(c)) return clean(c);
    }
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'default-' + Date.now();
  }

  function makeBrowserToken() {
    return JSON.stringify({ token: btoa(JSON.stringify({ timestamp: Date.now() })) });
  }

  function cleanId(raw) {
    return typeof raw === 'string' && UUID_RE.test(raw.trim()) ? raw.trim().toLowerCase() : '';
  }

  function cleanIdList(list) {
    const out = [];
    const seen = new Set();
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      const id = cleanId(raw);
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(id);
    });
    return out;
  }

  function detailOf(res) {
    const d = res && res.data;
    const msg = d && (d.detail || d.error);
    return typeof msg === 'string' && msg ? msg.slice(0, 160) : 'HTTP ' + (res ? res.status : 0);
  }

  let token = null;
  try {
    try {
      token = await resolveBearerToken();
    } catch (err) {
      return {
        ok: false,
        errorCode: 'auth_error',
        error: 'Could not read Suno session token: ' + String((err && err.message) || err)
      };
    }

    if (!token) {
      return {
        ok: false,
        errorCode: 'not_signed_in',
        error: 'Your suno.com tab is not signed in. Log into suno.com and try again.'
      };
    }

    const deviceId = resolveDeviceId();
    const bases = typeof window.__AIU_SUNO_API_BASE__ === 'string' && window.__AIU_SUNO_API_BASE__
      ? [window.__AIU_SUNO_API_BASE__.replace(/\/+$/, '')]
      : ['https://studio-api.prod.suno.com', location.origin + '/a'];

    const apiCall = async function (path, method, bodyObj) {
      let lastErr = null;
      for (let i = 0; i < bases.length; i++) {
        const base = bases[i];
        const headers = {
          'Accept': 'application/json',
          'Authorization': 'Bearer ' + token,
          'Browser-Token': makeBrowserToken(),
          'Device-Id': deviceId
        };
        const init = {
          method: method || 'GET',
          headers: headers,
          credentials: 'include'
        };
        if (bodyObj !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(bodyObj);
        }
        const ctl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ctl ? setTimeout(function () { ctl.abort(); }, CALL_TIMEOUT_MS) : null;
        if (ctl) init.signal = ctl.signal;
        try {
          const resp = await fetch(base + path, init);
          const text = await resp.text();
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
          if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && i + 1 < bases.length) {
            lastErr = new Error('HTTP ' + resp.status);
            continue;
          }
          return { ok: resp.ok, status: resp.status, data: data };
        } catch (err) {
          lastErr = err;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      throw lastErr || new Error('Network request to Suno API failed');
    };

    const kind = op && typeof op.kind === 'string' ? op.kind : '';

    if (kind === 'playlist') {
      const playlistId = cleanId(op.playlistId);
      if (!playlistId) return { ok: false, errorCode: 'bad_request', error: 'Invalid Suno playlist id' };
      const maxPages = Math.max(1, Math.min(15, Math.floor(Number(op.maxPages) || 15)));
      const clipIds = [];
      const seen = new Set();
      let name = '';
      let total = 0;
      let pages = 0;
      // Load existing playlist clips across pages (deduped) so we never double-add songs already on the playlist.
      for (let page = 1; page <= maxPages; page++) {
        const detail = await apiCall('/api/playlist/' + playlistId + '/?page=' + page, 'GET');
        if (detail.status === 401 || detail.status === 403) {
          return {
            ok: false,
            errorCode: 'unauthorized',
            status: detail.status,
            error: 'Suno rejected authorization (' + detail.status + '). Refresh your suno.com tab and sign in.'
          };
        }
        if (detail.status === 404) {
          if (page === 1) return { ok: true, status: 404, gone: true, isTrashed: false, name: '', clipIds: [], total: 0, pages: 0 };
          break; // past the last page
        }
        if (!detail.ok || !detail.data || typeof detail.data !== 'object') {
          return {
            ok: false,
            errorCode: 'load_failed',
            status: detail.status,
            error: 'Could not read target Suno playlist (HTTP ' + detail.status + ').'
          };
        }
        if (page === 1) {
          if (typeof detail.data.name === 'string' && detail.data.name.trim()) name = detail.data.name.trim().slice(0, 120);
          if (detail.data.is_trashed === true) {
            return { ok: true, status: 200, gone: true, isTrashed: true, name: name, clipIds: [], total: 0, pages: 1 };
          }
        }
        total = Number(detail.data.num_total_results) || total;
        const rows = Array.isArray(detail.data.playlist_clips) ? detail.data.playlist_clips : [];
        let fresh = 0;
        for (const row of rows) {
          const cid = cleanId(row && row.clip && typeof row.clip.id === 'string' ? row.clip.id : (row && typeof row.clip_id === 'string' ? row.clip_id : ''));
          if (!cid || seen.has(cid)) continue;
          seen.add(cid);
          clipIds.push(cid);
          fresh += 1;
        }
        pages = page;
        if (!rows.length || fresh === 0) break;
        if (total > 0 && seen.size >= total) break;
      }
      return { ok: true, status: 200, gone: false, isTrashed: false, name: name, clipIds: clipIds, total: total, pages: pages };
    }

    if (kind === 'create') {
      const name = typeof op.name === 'string' && op.name.trim() ? op.name.trim().slice(0, 120) : 'AI: UNDERGROUND — Live Set';
      const createRes = await apiCall('/api/playlist/create/', 'POST', { name: name });
      if (createRes.status === 401 || createRes.status === 403) {
        return {
          ok: false,
          errorCode: 'unauthorized',
          status: createRes.status,
          error: 'Suno rejected playlist creation (' + createRes.status + '). Sign into suno.com and try again.'
        };
      }
      const newId = cleanId(createRes.data && typeof createRes.data.id === 'string' ? createRes.data.id : '');
      if (!createRes.ok || !newId) {
        return {
          ok: false,
          errorCode: 'create_failed',
          status: createRes.status,
          error: 'Failed to create Suno playlist: ' + detailOf(createRes)
        };
      }
      const madeName = typeof createRes.data.name === 'string' && createRes.data.name.trim() ? createRes.data.name.trim().slice(0, 120) : name;
      return { ok: true, status: createRes.status, id: newId, name: madeName };
    }

    if (kind === 'clips') {
      const ids = cleanIdList(op.clipIds);
      const lookups = new Array(ids.length);
      const width = Math.max(1, Math.min(4, Math.floor(Number(op.concurrency) || 4)));
      let cursor = 0;
      let unauthorized = false;

      // The answer may be the clip itself, { clip: {...} } or a one-item list. Only an object that
      // names this exact clip and carries boolean flags counts as found.
      const pickClip = function (data, id) {
        if (!data || typeof data !== 'object') return null;
        if (Array.isArray(data)) {
          for (const item of data) {
            const hit = pickClip(item, id);
            if (hit) return hit;
          }
          return null;
        }
        if (data.clip && typeof data.clip === 'object') return pickClip(data.clip, id);
        if (typeof data.id !== 'string' || data.id.toLowerCase() !== id) return null;
        if (typeof data.is_public !== 'boolean' && typeof data.is_trashed !== 'boolean') return null;
        return data;
      };

      const worker = async function () {
        for (;;) {
          const i = cursor;
          cursor += 1;
          if (i >= ids.length) return;
          const id = ids[i];
          try {
            const res = await apiCall('/api/clip/' + id, 'GET');
            if (res.status === 401) unauthorized = true;
            const clip = res.ok ? pickClip(res.data, id) : null;
            // Written by index, so the answers stay in the exact input order whatever finishes first.
            lookups[i] = {
              id: id,
              status: res.status,
              found: !!clip,
              isPublic: !!clip && clip.is_public === true,
              isTrashed: !!clip && clip.is_trashed === true
            };
          } catch (err) {
            lookups[i] = { id: id, status: 0, found: false, isPublic: false, isTrashed: false };
          }
        }
      };

      const workers = [];
      for (let w = 0; w < Math.min(width, ids.length); w++) workers.push(worker());
      await Promise.all(workers);
      if (unauthorized) {
        return {
          ok: false,
          errorCode: 'unauthorized',
          status: 401,
          error: 'Suno rejected authorization (401). Refresh your suno.com tab and sign in.'
        };
      }
      return { ok: true, lookups: lookups };
    }

    if (kind === 'add') {
      const playlistId = cleanId(op.playlistId);
      const batch = cleanIdList(op.clipIds).slice(0, 30);
      if (!playlistId || !batch.length) return { ok: false, errorCode: 'bad_request', error: 'Nothing to add' };
      let endpoint = 'v2/tracks/add';
      let addRes = null;
      if (op.preferV1 !== true) {
        // Primary 2026 V2 add tracks endpoint; falls back to V1 /api/playlist/update_clips/ if 404/405.
        addRes = await apiCall('/api/playlist/v2/' + playlistId + '/tracks/add', 'POST', { clip_ids: batch });
      }
      if (!addRes || addRes.status === 404 || addRes.status === 405) {
        addRes = await apiCall('/api/playlist/update_clips/', 'POST', {
          playlist_id: playlistId,
          update_type: 'add',
          metadata: { clip_ids: batch }
        });
        endpoint = 'v1/update_clips';
      }
      if (!addRes.ok) {
        return {
          ok: false,
          errorCode: addRes.status === 401 || addRes.status === 403 ? 'unauthorized' : 'add_clips_failed',
          status: addRes.status,
          endpoint: endpoint,
          error: 'Failed to add tracks to Suno playlist: ' + detailOf(addRes)
        };
      }
      // V2 may answer { successes, failures }. Clips it names as failures are reported, not counted as added.
      const failed = [];
      const rawFailures = addRes.data && Array.isArray(addRes.data.failures) ? addRes.data.failures : [];
      rawFailures.forEach(function (f) {
        const fid = cleanId(typeof f === 'string' ? f : (f && (f.clip_id || f.id)) || '');
        if (fid && batch.indexOf(fid) !== -1 && failed.indexOf(fid) === -1) failed.push(fid);
      });
      return { ok: true, status: addRes.status, endpoint: endpoint, failedClipIds: failed };
    }

    return { ok: false, errorCode: 'bad_request', error: 'Unknown Suno bridge operation' };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'network_error',
      error: 'Suno playlist sync error: ' + String((err && err.message) || err)
    };
  } finally {
    token = null;
    releaseOp();
  }
}

// ---- Persisted state: playlistId, autoCreated, syncedByPlaylist, requestId nonces. Written to
// chrome.storage.local (survives a browser restart) and chrome.storage.session (survives the MV3
// worker sleeping). Core.sanitizeBridgeState is a strict whitelist, so no token can be written.

async function readStateFrom(area) {
  try {
    const got = await area.get(STATE_KEY);
    return got && got[STATE_KEY] && typeof got[STATE_KEY] === 'object' ? got[STATE_KEY] : null;
  } catch (err) {
    return null;
  }
}

async function loadBridgeState() {
  const fromSession = await readStateFrom(chrome.storage.session);
  const fromLocal = await readStateFrom(chrome.storage.local);
  let raw = fromSession || fromLocal;
  if (fromSession && fromLocal && (Number(fromLocal.updatedAt) || 0) > (Number(fromSession.updatedAt) || 0)) raw = fromLocal;
  return Core.sanitizeBridgeState(raw, Date.now());
}

async function saveBridgeState(state) {
  const clean = Core.sanitizeBridgeState(state, Date.now());
  clean.updatedAt = Date.now();
  const payload = {};
  payload[STATE_KEY] = clean;
  await Promise.all([
    chrome.storage.local.set(payload).catch(() => {}),
    chrome.storage.session.set(payload).catch(() => {})
  ]);
  return clean;
}

async function callSuno(tabId, op) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: sunoMainWorldOp,
      args: [op]
    });
  } catch (err) {
    return {
      ok: false,
      errorCode: 'inject_failed',
      error: 'Could not run sync in suno.com tab: ' + String((err && err.message) || err)
    };
  }
  const res = results && results[0] ? results[0].result : null;
  if (!res || typeof res !== 'object') {
    return { ok: false, errorCode: 'empty_result', error: 'Suno tab returned no response' };
  }
  return res;
}

function pushProgress(deckTabId, requestId, done, total, phase) {
  if (typeof deckTabId !== 'number') return;
  try {
    chrome.tabs.sendMessage(deckTabId, {
      type: 'AIU_BRIDGE_PUSH_PROGRESS',
      progress: { requestId: requestId, done: done, total: total, phase: phase }
    }).catch(() => {});
  } catch (err) { /* deck tab went away */ }
}

function baseResult(req) {
  return {
    ok: false,
    schemaVersion: Core.SCHEMA_VERSION,
    requestId: req.requestId,
    mode: req.mode,
    publicOnly: req.publicOnly,
    created: false,
    recreated: false,
    autoCreated: false,
    previousPlaylistId: '',
    playlistId: '',
    playlistName: '',
    playlistUrl: '',
    addedClipIds: [],
    skippedClipIds: [],
    skippedUnpublished: [],
    skippedTrashed: [],
    skippedUnverified: [],
    skippedUnavailable: [],
    failedClipIds: [],
    totalClips: 0,
    batches: 0,
    addEndpoint: 'none'
  };
}

function failWith(out, src, fallbackCode, fallbackMsg) {
  out.ok = false;
  out.errorCode = (src && typeof src.errorCode === 'string' && src.errorCode) || fallbackCode;
  out.error = (src && typeof src.error === 'string' && src.error) || fallbackMsg;
  return out;
}

function setPlaylist(out, playlistId, playlistName, isAuto) {
  out.playlistId = playlistId;
  out.playlistName = playlistName;
  out.playlistUrl = playlistId ? 'https://suno.com/playlist/' + playlistId : '';
  out.autoCreated = !!(playlistId && isAuto);
}

// Runs one sync. Only ever called from the queue, so no two runs overlap.
async function runSync(req, sunoTabId, deckTabId) {
  const out = baseResult(req);
  let state = await loadBridgeState();

  // 1. Which playlist? An explicit target wins. A blank target reuses the playlist this bridge already
  //    auto-created for the same dated title (so a double-click, or a deck that never heard the first
  //    answer because the worker slept, lands in the SAME playlist instead of making a second one).
  let targetId = req.playlistId || '';
  let targetIsAuto = false;
  if (targetId) {
    targetIsAuto = req.autoCreated || (state.autoCreated && state.playlistId === targetId);
  } else if (state.autoCreated && state.playlistId && state.autoTitle === req.showTitle) {
    targetId = state.playlistId;
    targetIsAuto = true;
  }

  let clipIds = req.clipIds;
  let playlistName = req.showTitle;
  let serverCount = 0;
  const present = new Set();

  if (targetId) {
    const pl = await callSuno(sunoTabId, { kind: 'playlist', playlistId: targetId, maxPages: Core.MAX_PLAYLIST_PAGES });
    if (!pl.ok) return failWith(out, pl, 'load_failed', 'Could not read target Suno playlist.');
    if (pl.gone) {
      if (!targetIsAuto) {
        return failWith(out, null, pl.isTrashed ? 'playlist_trashed' : 'playlist_not_found',
          'Target Suno playlist ' + targetId.slice(0, 8) + '… ' +
          (pl.isTrashed ? 'is in the Suno trash.' : 'was not found on suno.com.') +
          ' Paste another playlist link or clear the target to auto-create one.');
      }
      // 404 / trashed auto-created playlist: forget it and its ledger, then recreate from the whole Party Playlist.
      out.recreated = true;
      out.previousPlaylistId = targetId;
      Core.forgetAutoPlaylist(state, targetId);
      state = await saveBridgeState(state);
      targetId = '';
      clipIds = req.allClipIds;
    } else {
      if (pl.name) playlistName = pl.name;
      const onServer = Array.isArray(pl.clipIds) ? pl.clipIds : [];
      serverCount = Math.max(onServer.length, Number(pl.total) || 0);
      onServer.forEach((id) => present.add(id));
      (state.syncedByPlaylist[targetId] || []).forEach((id) => present.add(id));
      setPlaylist(out, targetId, playlistName, targetIsAuto);
    }
  }

  // 2. Candidates, in the exact order the deck sent them.
  const candidates = [];
  for (const id of clipIds) {
    if (present.has(id)) out.skippedClipIds.push(id);
    else candidates.push(id);
  }
  const total = clipIds.length;
  let done = out.skippedClipIds.length;
  pushProgress(deckTabId, req.requestId, done, total, 'checking');

  // 3. Unpublished Vault Shield: look every candidate up before anything is created or added.
  let keep = [];
  if (candidates.length) {
    const lookups = [];
    for (const chunk of Core.chunkClipIds(candidates, Core.CLIP_LOOKUP_CHUNK)) {
      const lk = await callSuno(sunoTabId, { kind: 'clips', clipIds: chunk, concurrency: Core.CLIP_LOOKUP_CONCURRENCY });
      if (!lk.ok) return failWith(out, lk, 'lookup_failed', 'Could not verify Suno clips.');
      const rows = Array.isArray(lk.lookups) ? lk.lookups : [];
      for (let i = 0; i < chunk.length; i++) lookups.push(rows[i] || null);
    }
    const verdict = Core.applyVaultShield(candidates, lookups, req.publicOnly);
    keep = verdict.keep;
    out.skippedUnpublished = verdict.skippedUnpublished;
    out.skippedTrashed = verdict.skippedTrashed;
    out.skippedUnverified = verdict.skippedUnverified;
    out.skippedUnavailable = verdict.skippedUnavailable;
    done = total - keep.length;
    pushProgress(deckTabId, req.requestId, done, total, 'adding');
  }

  // 4. Create the playlist only when there is something to put in it, and persist its id BEFORE the first add.
  if (!targetId && keep.length) {
    const cr = await callSuno(sunoTabId, { kind: 'create', name: req.showTitle });
    if (!cr.ok) return failWith(out, cr, 'create_failed', 'Failed to create Suno playlist.');
    targetId = cr.id;
    playlistName = cr.name || req.showTitle;
    targetIsAuto = true;
    out.created = true;
    state.playlistId = targetId;
    state.playlistName = playlistName;
    state.autoTitle = req.showTitle;
    state.autoCreated = true;
    state.syncedByPlaylist[targetId] = [];
    state = await saveBridgeState(state);
    setPlaylist(out, targetId, playlistName, true);
  }

  // 5. Add in batches of 30, in order, persisting the ledger after every batch.
  if (targetId && out.skippedClipIds.length) {
    Core.mergeSyncedClips(state, targetId, out.skippedClipIds);
    state = await saveBridgeState(state);
  }
  let preferV1 = false;
  for (const batch of Core.chunkClipIds(keep, Core.ADD_BATCH_SIZE)) {
    const ar = await callSuno(sunoTabId, { kind: 'add', playlistId: targetId, clipIds: batch, preferV1: preferV1 });
    if (!ar.ok) {
      out.totalClips = serverCount + out.addedClipIds.length;
      return failWith(out, ar, 'add_clips_failed', 'Failed to add tracks to Suno playlist.');
    }
    preferV1 = ar.endpoint === 'v1/update_clips';
    out.addEndpoint = ar.endpoint || out.addEndpoint;
    const failed = new Set(Core.normalizeClipIds(ar.failedClipIds));
    const added = batch.filter((id) => !failed.has(id));
    batch.forEach((id) => { if (failed.has(id)) out.failedClipIds.push(id); });
    added.forEach((id) => out.addedClipIds.push(id));
    out.batches += 1;
    Core.mergeSyncedClips(state, targetId, added);
    state = await saveBridgeState(state);
    done += batch.length;
    pushProgress(deckTabId, req.requestId, done, total, 'adding');
  }

  out.totalClips = serverCount + out.addedClipIds.length;
  out.ok = true;
  return out;
}

async function recordStats(result) {
  const { stats = {} } = await chrome.storage.session.get('stats');
  stats.syncs = (stats.syncs || 0) + 1;
  stats.added = (stats.added || 0) + result.addedClipIds.length;
  stats.blocked = (stats.blocked || 0) + result.skippedUnpublished.length + result.skippedTrashed.length;
  if (result.created) stats.created = (stats.created || 0) + 1;
  const patch = { stats };
  if (result.playlistId) {
    patch.lastSync = {
      playlistId: result.playlistId,
      playlistName: result.playlistName,
      playlistUrl: result.playlistUrl,
      addedCount: result.addedClipIds.length,
      totalClips: result.totalClips || 0,
      at: Date.now()
    };
  }
  await chrome.storage.session.set(patch);
}

async function executeSync(rawPayload, deckTabId) {
  const req = Core.sanitizeSyncRequest(rawPayload);
  if (!req) return { ok: false, errorCode: 'bad_request', error: 'Invalid playlist sync payload' };
  if (req.error) return { ok: false, errorCode: req.errorCode || 'invalid_playlist', error: req.error };
  if (!req.clipIds.length && !req.playlistId) {
    return { ok: false, errorCode: 'no_clips', error: 'No Suno tracks to sync yet' };
  }

  // requestId nonce: a request id that already finished is answered from the stored result. Zero API calls.
  let state = await loadBridgeState();
  const prior = state.nonces[req.requestId];
  if (prior && prior.state === 'done' && prior.result) {
    return Object.assign({}, prior.result, { requestId: req.requestId, replayed: true });
  }

  const sunoTab = await findSunoTab();
  if (!sunoTab || !sunoTab.id) {
    return {
      ok: false,
      errorCode: 'no_suno_tab',
      error: 'No open suno.com tab found. Open https://suno.com and sign in, then try again.'
    };
  }

  state.nonces[req.requestId] = { at: Date.now(), state: 'running' };
  await saveBridgeState(state);

  let result;
  try {
    result = await runSync(req, sunoTab.id, deckTabId);
  } catch (err) {
    result = failWith(baseResult(req), null, 'internal', 'Suno Bridge error: ' + String((err && err.message) || err));
  }

  state = await loadBridgeState();
  state.nonces[req.requestId] = { at: Date.now(), state: 'done', result: Core.sanitizeResultForStore(result) };
  await saveBridgeState(state);

  if (result.ok) {
    try { await recordStats(result); } catch (err) { /* stats are best effort */ }
  }
  return result;
}

// #btnClearPartyPlaylist / deck Reset / a blanked target: forget the auto-created playlist and every ledger.
async function clearAutoPlaylist(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || rawPayload.schemaVersion !== Core.SCHEMA_VERSION) {
    return { ok: false, errorCode: 'stale_deck', error: Core.STALE_DECK_ERROR };
  }
  const state = await loadBridgeState();
  const previous = state.playlistId;
  const next = Core.emptyBridgeState();
  next.nonces = state.nonces;
  await saveBridgeState(next);
  return { ok: true, cleared: true, schemaVersion: Core.SCHEMA_VERSION, previousPlaylistId: previous };
}

async function probeBridgeStatus() {
  const deckTabs = await findDeckTabs();
  const sunoTab = await findSunoTab();
  let signedIn = false;
  let authSource = 'none';
  if (sunoTab && sunoTab.id) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: sunoTab.id },
        world: 'MAIN',
        func: sunoMainWorldProbe
      });
      const r = results && results[0] && results[0].result;
      if (r && r.signedIn) {
        signedIn = true;
        authSource = r.authSource || 'clerk';
      }
    } catch (err) {
      signedIn = false;
    }
  }
  const { lastSync = null, stats = {} } = await chrome.storage.session.get(['lastSync', 'stats']);
  return {
    ok: true,
    ready: true,
    bridgeVersion: BRIDGE_VERSION,
    schemaVersion: Core.SCHEMA_VERSION,
    deckTabCount: deckTabs.length,
    sunoTabOpen: !!sunoTab,
    sunoTabUrl: sunoTab ? (sunoTab.url || '') : '',
    signedIn: signedIn,
    authSource: authSource,
    lastSync: lastSync,
    stats: stats
  };
}

async function notifyDeckStatus() {
  const status = await probeBridgeStatus();
  const deckTabs = await findDeckTabs();
  for (const tab of deckTabs) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'AIU_BRIDGE_PUSH_STATUS', status });
    } catch (err) { /* ignore */ }
  }
  return status;
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'AIU_SYNC_SUNO_PLAYLIST') {
    const deckTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
    enqueue(() => executeSync(msg.payload, deckTabId)).then(respond, (err) => {
      respond({ ok: false, errorCode: 'internal', error: String((err && err.message) || err) });
    });
    return true;
  }
  if (msg.type === 'AIU_CLEAR_SUNO_PLAYLIST') {
    enqueue(() => clearAutoPlaylist(msg.payload)).then(respond, (err) => {
      respond({ ok: false, errorCode: 'internal', error: String((err && err.message) || err) });
    });
    return true;
  }
  if (msg.type === 'AIU_BRIDGE_STATUS') {
    probeBridgeStatus().then(respond, () => respond({ ok: false, ready: true, sunoTabOpen: false, signedIn: false }));
    return true;
  }
  if (msg.type === 'AIU_BRIDGE_ENSURE_DECKS') {
    ensureDeckTabs().then(async (ready) => {
      const status = await notifyDeckStatus();
      respond({ ok: true, ready, status });
    }, () => respond({ ok: false, ready: 0 }));
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  ensureDeckTabs().then(() => notifyDeckStatus()).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureDeckTabs().then(() => notifyDeckStatus()).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  const url = (tab && tab.url) || '';
  if (Core.isDeckTabUrl(url)) {
    ensureDeckTabs().then(() => notifyDeckStatus()).catch(() => {});
  } else if (Core.isSunoTabUrl(url)) {
    notifyDeckStatus().catch(() => {});
  }
});

// Immediately auto-inject any pre-existing open Host Deck tabs as soon as the service worker starts!
ensureDeckTabs().then(() => notifyDeckStatus()).catch(() => {});
