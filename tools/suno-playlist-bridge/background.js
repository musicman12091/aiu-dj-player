/* AIU Suno Playlist Bridge — MV3 background service worker.
   - Auto-injects content-deck.js into already-open AIU Host Deck tabs so #btnSendSunoPlaylist
     enables immediately without tab reloads.
   - Executes playlist create, detail fetch (for server-side dedup), and clip addition inside
     the user's open, logged-in suno.com tab using world: 'MAIN'.
   - Stores ZERO auth tokens, cookies, or credentials anywhere. */
'use strict';

importScripts('core.js');
const Core = globalThis.AiuSunoBridgeCore;

const DECK_URLS = [
  'https://musicman12091.github.io/*',
  'http://127.0.0.1/*',
  'http://localhost/*'
];
const SUNO_URLS = [
  'https://suno.com/*',
  'https://*.suno.com/*'
];

let syncChain = Promise.resolve();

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

// Self-contained playlist sync executed in world: 'MAIN' of the suno.com tab.
// Verified against live 2026 suno.com bundles:
//   Hosts: https://studio-api.prod.suno.com (primary) + https://suno.com/a (same-origin fallback)
//   Headers: Authorization: Bearer <token>, Browser-Token, Device-Id, Content-Type: application/json
//   Endpoints:
//     - POST /api/playlist/create/               body: { name }
//     - GET  /api/playlist/<id>/?page=<n>        -> { id, name, num_total_results, playlist_clips: [{ clip: { id } }] }
//     - POST /api/playlist/v2/<id>/tracks/add    body: { clip_ids }
//     - POST /api/playlist/update_clips/         body: { playlist_id, update_type: "add", metadata: { clip_ids } } (V1 fallback)
// Zero tokens are stored or returned.
async function sunoMainWorldSync(req) {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  let token = null;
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

  async function apiCall(path, method, bodyObj) {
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
      try {
        const resp = await fetch(base + path, init);
        const text = await resp.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && i + 1 < bases.length) {
          lastErr = new Error('HTTP ' + resp.status);
          continue;
        }
        return { ok: resp.ok, status: resp.status, data: data, rawText: text.slice(0, 240), base: base };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Network request to Suno API failed');
  }

  try {
    let playlistId = req && typeof req.playlistId === 'string' && UUID_RE.test(req.playlistId)
      ? req.playlistId.toLowerCase()
      : '';
    let playlistName = req && req.showTitle ? String(req.showTitle) : 'AI: UNDERGROUND — Live Set';
    let created = false;
    const existingIds = new Set();

    if (playlistId) {
      // Load existing playlist clips across pages so we never double-add songs already on the playlist.
      for (let page = 1; page <= 10; page++) {
        const detail = await apiCall('/api/playlist/' + playlistId + '/?page=' + page, 'GET');
        if (detail.status === 401 || detail.status === 403) {
          return {
            ok: false,
            errorCode: 'unauthorized',
            error: 'Suno rejected authorization (' + detail.status + '). Refresh your suno.com tab and sign in.'
          };
        }
        if (detail.status === 404) {
          return {
            ok: false,
            errorCode: 'playlist_not_found',
            error: 'Target Suno playlist ' + playlistId.slice(0, 8) + '… was not found on suno.com.'
          };
        }
        if (!detail.ok || !detail.data) {
          return {
            ok: false,
            errorCode: 'load_failed',
            error: 'Could not read target Suno playlist (HTTP ' + detail.status + ').'
          };
        }
        if (page === 1 && typeof detail.data.name === 'string' && detail.data.name.trim()) {
          playlistName = detail.data.name.trim();
        }
        const rows = Array.isArray(detail.data.playlist_clips) ? detail.data.playlist_clips : [];
        for (const row of rows) {
          const cid = row && row.clip && typeof row.clip.id === 'string' ? row.clip.id : (row && typeof row.clip_id === 'string' ? row.clip_id : '');
          if (UUID_RE.test(cid)) existingIds.add(cid.toLowerCase());
        }
        const total = Number(detail.data.num_total_results) || 0;
        if (!rows.length || existingIds.size >= total || rows.length < 20) break;
      }
    } else {
      const createRes = await apiCall('/api/playlist/create/', 'POST', { name: playlistName });
      if (createRes.status === 401 || createRes.status === 403) {
        return {
          ok: false,
          errorCode: 'unauthorized',
          error: 'Suno rejected playlist creation (' + createRes.status + '). Sign into suno.com and try again.'
        };
      }
      const newId = createRes.data && typeof createRes.data.id === 'string' ? createRes.data.id.trim() : '';
      if (!createRes.ok || !UUID_RE.test(newId)) {
        const detailMsg = (createRes.data && (createRes.data.detail || createRes.data.error)) || ('HTTP ' + createRes.status);
        return {
          ok: false,
          errorCode: 'create_failed',
          error: 'Failed to create Suno playlist: ' + String(detailMsg)
        };
      }
      playlistId = newId.toLowerCase();
      if (typeof createRes.data.name === 'string' && createRes.data.name.trim()) {
        playlistName = createRes.data.name.trim();
      }
      created = true;
    }

    const requestedIds = Array.isArray(req && req.clipIds)
      ? req.clipIds.filter((id) => typeof id === 'string' && UUID_RE.test(id)).map((id) => id.toLowerCase())
      : [];
    const toAdd = [];
    const skipped = [];
    const seenBatch = new Set();
    for (const id of requestedIds) {
      if (seenBatch.has(id)) continue;
      seenBatch.add(id);
      if (existingIds.has(id)) skipped.push(id);
      else toAdd.push(id);
    }

    let addEndpoint = 'none';
    if (toAdd.length > 0) {
      // Primary 2026 V2 add tracks endpoint; falls back to V1 /api/playlist/update_clips/ if 404/405.
      let addRes = await apiCall('/api/playlist/v2/' + playlistId + '/tracks/add', 'POST', { clip_ids: toAdd });
      addEndpoint = 'v2/tracks/add';
      if (addRes.status === 404 || addRes.status === 405) {
        addRes = await apiCall('/api/playlist/update_clips/', 'POST', {
          playlist_id: playlistId,
          update_type: 'add',
          metadata: { clip_ids: toAdd }
        });
        addEndpoint = 'v1/update_clips';
      }
      if (!addRes.ok) {
        const detailMsg = (addRes.data && (addRes.data.detail || addRes.data.error)) || ('HTTP ' + addRes.status);
        return {
          ok: false,
          errorCode: 'add_clips_failed',
          created: created,
          playlistId: playlistId,
          playlistName: playlistName,
          playlistUrl: 'https://suno.com/playlist/' + playlistId,
          addedClipIds: [],
          skippedClipIds: skipped,
          error: 'Failed to add tracks to Suno playlist: ' + String(detailMsg)
        };
      }
    }

    return {
      ok: true,
      created: created,
      playlistId: playlistId,
      playlistName: playlistName,
      playlistUrl: 'https://suno.com/playlist/' + playlistId,
      addedClipIds: toAdd,
      skippedClipIds: skipped,
      totalClips: existingIds.size + toAdd.length,
      addEndpoint: addEndpoint
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'network_error',
      error: 'Suno playlist sync error: ' + String((err && err.message) || err)
    };
  } finally {
    token = null;
  }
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

async function executeSync(rawPayload) {
  const req = Core.sanitizeSyncRequest(rawPayload);
  if (!req) return { ok: false, errorCode: 'bad_request', error: 'Invalid playlist sync payload' };
  if (req.error) return { ok: false, errorCode: 'invalid_playlist', error: req.error };
  if (!req.clipIds.length && !req.playlistId) {
    return { ok: false, errorCode: 'no_clips', error: 'No Suno tracks to sync yet' };
  }

  const sunoTab = await findSunoTab();
  if (!sunoTab || !sunoTab.id) {
    return {
      ok: false,
      errorCode: 'no_suno_tab',
      error: 'No open suno.com tab found. Open https://suno.com and sign in, then try again.'
    };
  }

  let execRes;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: sunoTab.id },
      world: 'MAIN',
      func: sunoMainWorldSync,
      args: [req]
    });
    execRes = results && results[0] ? results[0].result : null;
  } catch (err) {
    return {
      ok: false,
      errorCode: 'inject_failed',
      error: 'Could not run sync in suno.com tab: ' + String((err && err.message) || err)
    };
  }

  if (!execRes || typeof execRes !== 'object') {
    return { ok: false, errorCode: 'empty_result', error: 'Suno tab returned no response' };
  }

  if (execRes.ok) {
    const { stats = {} } = await chrome.storage.session.get('stats');
    stats.syncs = (stats.syncs || 0) + 1;
    stats.added = (stats.added || 0) + ((execRes.addedClipIds && execRes.addedClipIds.length) || 0);
    if (execRes.created) stats.created = (stats.created || 0) + 1;
    const lastSync = {
      playlistId: execRes.playlistId,
      playlistName: execRes.playlistName,
      playlistUrl: execRes.playlistUrl,
      addedCount: (execRes.addedClipIds && execRes.addedClipIds.length) || 0,
      totalClips: execRes.totalClips || 0,
      at: Date.now()
    };
    await chrome.storage.session.set({ stats, lastSync });
  }

  return execRes;
}

function enqueueSync(rawPayload) {
  const next = syncChain.then(() => executeSync(rawPayload), () => executeSync(rawPayload));
  syncChain = next.catch(() => {});
  return next;
}

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'AIU_SYNC_SUNO_PLAYLIST') {
    enqueueSync(msg.payload).then(respond, (err) => {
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
