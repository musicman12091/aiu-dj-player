/* Runs on the AIU Host Deck tab (and auto-injects into already-open Host Deck tabs without reload).
   Marks document.documentElement.dataset.aiuSunoBridge = 'ready', announces readiness via postMessage,
   and relays AIU_EXPORT_SUNO_PLAYLIST <-> AIU_SUNO_PLAYLIST_RESULT (plus progress and clear) between
   the deck and background.js.

   v15 deck (dataset.partyPlaylistVersion === 'v15'): native Party Playlist Maker, plain relay.

   Any older live deck (the v12 build GitHub Pages still serves): no tab is refused. A compact
   LIVE SUNO PLAYLIST MAKER bar is mounted inside #activePlaylistSection instead:
     - first attach snapshots every existing Played row id as a baseline, so old history is never sent;
     - a watcher appends ONLY rows that turn Played afterwards to localStorage 'aiu_party_playlist_v1'
       and syncs their Suno UUIDs through background.js;
     - Capture Stable Queue snapshots [nowPlaying, preCue, ...queue] in order;
     - New / Clear empties the live playlist and forgets the auto-created Suno playlist;
     - Copy Suno Link copies the playlist link;
     - #btnSendSunoPlaylist / AIU_EXPORT_SUNO_PLAYLIST are intercepted so only the live playlist is
       sent. The old deck's own Played-history clip list is never forwarded. */
(() => {
  'use strict';
  const BRIDGE_VERSION = '6.1.2';
  const Core = globalThis.AiuSunoBridgeCore;
  const SCHEMA_VERSION = Core ? Core.SCHEMA_VERSION : 15;
  const DECK_KEY = 'aiu_a57_dj_deck_v2';
  const PARTY_KEY = 'aiu_party_playlist_v1';
  const SHIM_KEY = 'aiu_suno_live_shim_v1';
  const BAR_ID = 'aiuLiveSunoBar';
  const SCAN_MS = 2000;
  // More new Played rows than this in one scan is a bulk load (import, cloud restore), not live play.
  const BULK_LIMIT = 4;
  const CLEAR_ARM_MS = 5000;
  const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  try {
    if (typeof globalThis.__aiuSunoBridgeDeckAlive === 'function' && globalThis.__aiuSunoBridgeDeckAlive()) {
      announceReady();
      return;
    }
  } catch (err) { /* stale isolated world after extension reload */ }

  globalThis.__aiuSunoBridgeDeckAlive = () => {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (err) { return false; }
  };
  const alive = globalThis.__aiuSunoBridgeDeckAlive;

  function isDeck() {
    return !!(
      document.getElementById('btnSendSunoPlaylist') ||
      document.getElementById('partyPlaylistSection') ||
      document.getElementById('nowPlayingSection')
    );
  }

  function announceReady(extra) {
    if (!isDeck()) return false;
    document.documentElement.dataset.aiuSunoBridge = 'ready';
    document.documentElement.dataset.aiuSunoBridgeVersion = BRIDGE_VERSION;
    // The v15 deck syncs only through a bridge that announces this contract (an older bridge has no Vault Shield).
    document.documentElement.dataset.aiuSunoBridgeSchema = String(SCHEMA_VERSION);
    window.postMessage(Object.assign({
      type: 'AIU_SUNO_BRIDGE_READY',
      version: BRIDGE_VERSION,
      schemaVersion: SCHEMA_VERSION
    }, extra || {}), location.origin);
    return true;
  }

  function isV15Deck() {
    return document.documentElement.dataset.partyPlaylistVersion === 'v15';
  }

  function isCurrentDeck(msg) {
    const tag = document.documentElement.dataset.partyPlaylistVersion || '';
    return Core
      ? Core.isCurrentDeckMessage(msg, tag)
      : !!msg && msg.schemaVersion === SCHEMA_VERSION && tag === 'v15';
  }

  // An older deck that has the Active Playlist panel gets the live shim instead of the native relay.
  function isLegacyDeck() {
    return !isV15Deck() && !!document.getElementById('activePlaylistSection');
  }

  // Every answer from this bridge is tagged schemaVersion 15. The v15 deck ignores untagged answers,
  // e.g. the "connection unavailable" noise from an orphaned content script after an update.
  function postResult(requestId, res) {
    window.postMessage(Object.assign({}, res, {
      type: 'AIU_SUNO_PLAYLIST_RESULT',
      requestId: requestId,
      schemaVersion: SCHEMA_VERSION
    }), location.origin);
  }

  // ---------- Live Suno Playlist Maker shim (older decks only) ----------

  function lsRead(key) {
    try { return localStorage.getItem(key) || ''; } catch (err) { return ''; }
  }

  function lsWrite(key, val) {
    try {
      if (val === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(val));
      return true;
    } catch (err) {
      return false;
    }
  }

  function parseJson(raw, fallback) {
    if (!raw) return fallback;
    try {
      const v = JSON.parse(raw);
      return v === null || v === undefined ? fallback : v;
    } catch (err) {
      return fallback;
    }
  }

  function readDeck(raw) {
    const d = parseJson(raw === undefined ? lsRead(DECK_KEY) : raw, null);
    const o = d && typeof d === 'object' ? d : {};
    return {
      tracks: Array.isArray(o.tracks) ? o.tracks.filter((t) => t && typeof t === 'object') : [],
      nowPlaying: o.nowPlaying && typeof o.nowPlaying === 'object' ? o.nowPlaying : null,
      preCue: o.preCue && typeof o.preCue === 'object' ? o.preCue : null
    };
  }

  function readParty() {
    const p = parseJson(lsRead(PARTY_KEY), []);
    return Array.isArray(p)
      ? p.filter((e) => e && typeof e === 'object' && typeof e.key === 'string' && e.key)
      : [];
  }

  function writeParty(list) {
    return lsWrite(PARTY_KEY, list.length ? list : null);
  }

  function strList(v, cap) {
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x).slice(-cap) : [];
  }

  // Shim ledger: seen Played row ids (the baseline plus everything handled since), the Suno playlist
  // this shim created, and which clip ids are already synced or blocked. Ids and a title only.
  let shimMem = null;
  function loadShim() {
    const s = parseJson(lsRead(SHIM_KEY), null);
    if (!s || typeof s !== 'object' || !Array.isArray(s.seen)) return shimMem;
    return {
      v: 1,
      seen: strList(s.seen, 5000),
      playlistId: typeof s.playlistId === 'string' ? s.playlistId : '',
      title: typeof s.title === 'string' ? s.title : '',
      synced: strList(s.synced, 1000),
      blocked: strList(s.blocked, 1000)
    };
  }

  function saveShim(st) {
    shimMem = st;
    lsWrite(SHIM_KEY, st);
  }

  function rowKey(t) {
    return String((t && (t.id || t.songUuid)) || '');
  }

  function playedRowKeys(deck) {
    return deck.tracks.filter((t) => t.status === 'played').map(rowKey).filter(Boolean);
  }

  // First attach: every Played row that already exists becomes the baseline and is never sent.
  let baselineJustTaken = -1;
  function ensureShim(deck) {
    let st = loadShim();
    if (st) return st;
    st = { v: 1, seen: playedRowKeys(deck), playlistId: '', title: '', synced: [], blocked: [] };
    baselineJustTaken = st.seen.length;
    saveShim(st);
    return st;
  }

  function typeOf(t) {
    const s = t.source || t.trackType;
    if (s === 'placeholder' || s === 'youtube' || s === 'file' || s === 'suno') return s;
    const su = String(t.songUuid || '');
    if (su.indexOf('yt-') === 0) return 'youtube';
    if (su.indexOf('file-') === 0) return 'file';
    if (su.indexOf('placeholder-') === 0) return 'placeholder';
    return 'suno';
  }

  function uuidIn(raw) {
    const m = typeof raw === 'string' ? raw.match(UUID_ANY) : null;
    return m ? m[0].toLowerCase() : null;
  }

  function clipIdOf(t) {
    if (!t || typeof t !== 'object' || typeOf(t) !== 'suno') return null;
    return uuidIn(t.clipId) || uuidIn(t.sunoId) || uuidIn(t.canonicalUrl) || uuidIn(t.url) ||
      uuidIn(t.originalUrl) || uuidIn(t.songUuid);
  }

  // Same entry shape the v15 deck stores in aiu_party_playlist_v1, so v15 reads it back unchanged.
  function buildEntry(t) {
    if (!t || typeof t !== 'object' || t.status === 'failed') return null;
    const type = typeOf(t);
    if (type === 'placeholder') return null;
    const su = String(t.songUuid || '').trim();
    const rawUrl = [t.canonicalUrl, t.url, t.originalUrl]
      .find((u) => typeof u === 'string' && /^https?:\/\//i.test(u)) || '';
    let key = '';
    let url = '';
    let clipId = null;
    let vid = '';
    let shortCode = '';
    if (type === 'suno') {
      clipId = clipIdOf(t);
      const short = /^short-([A-Za-z0-9_-]{4,32})$/.exec(su);
      if (clipId) {
        key = clipId;
        url = 'https://suno.com/song/' + clipId;
      } else if (short) {
        shortCode = short[1];
        key = url = 'https://suno.com/s/' + shortCode;
      } else {
        key = url = rawUrl;
      }
    } else if (type === 'youtube') {
      const m = /^yt-([A-Za-z0-9_-]{11})$/.exec(su);
      vid = typeof t.youtubeId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(t.youtubeId) ? t.youtubeId : (m ? m[1] : '');
      key = vid ? 'yt-' + vid : rawUrl;
      url = vid ? 'https://www.youtube.com/watch?v=' + vid : rawUrl;
    } else if (type === 'file') {
      key = su.indexOf('file-') === 0 ? su : '';
    }
    if (!key) return null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const dur = num(t.durationSeconds);
    const entry = {
      key: key,
      songUuid: clipId || (vid ? 'yt-' + vid : su || key),
      trackType: type,
      source: type,
      title: String(t.title || '').trim() || 'Untitled',
      artist: String(t.artist || '').trim(),
      originalUrl: url,
      url: url,
      canonicalUrl: url,
      clipId: clipId,
      durationSeconds: dur !== null && dur > 0 ? dur : null,
      coverUrl: typeof t.coverUrl === 'string' && /^https:\/\//.test(t.coverUrl) ? t.coverUrl : null,
      startedAt: num(t.startedAt),
      addedAt: Date.now(),
      rowId: rowKey(t)
    };
    if (vid) entry.youtubeId = vid;
    if (shortCode) entry.shortCode = shortCode;
    return entry;
  }

  function appendRows(party, rows) {
    let added = 0;
    rows.forEach((t) => {
      const e = buildEntry(t);
      if (!e || party.some((p) => p.key === e.key)) return;
      party.push(e);
      added += 1;
    });
    return added;
  }

  // A short link that resolved to a full clip id after it was added gets its id filled in.
  function refreshUnresolved(party, deck) {
    let changed = false;
    party.forEach((p, i) => {
      if (p.clipId || p.trackType !== 'suno' || !p.rowId) return;
      const row = deck.tracks.find((t) => rowKey(t) === p.rowId);
      const next = row ? buildEntry(row) : null;
      if (!next || !next.clipId || party.some((q) => q.key === next.key)) return;
      next.addedAt = p.addedAt;
      party[i] = next;
      changed = true;
    });
    return changed;
  }

  function partyClipIds(party) {
    const out = [];
    party.forEach((p) => {
      const id = uuidIn(p.clipId);
      if (id && out.indexOf(id) === -1) out.push(id);
    });
    return out;
  }

  let ui = null;
  let shimStarted = false;
  let scanTimer = null;
  let lastDeckRaw = null;
  let clearArmedAt = 0;
  let syncing = false;
  let syncAgain = '';

  function make(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text) n.textContent = text;
    return n;
  }

  // Built with createElement + textContent only. Opaque dark/crimson, no blur or filter effects.
  function mountBar() {
    const section = document.getElementById('activePlaylistSection');
    if (!section) return false;
    const old = document.getElementById(BAR_ID);
    if (old && old.parentNode) old.parentNode.removeChild(old);

    const btnCss = 'flex:1 1 auto;min-height:30px;padding:5px 9px;border-radius:7px;border:1px solid #BA2E4E;' +
      'font:700 10.5px/1.2 system-ui,sans-serif;letter-spacing:.04em;text-transform:uppercase;cursor:pointer;';
    const bar = make('div', 'display:flex;flex-direction:column;gap:6px;flex:0 0 auto;padding:8px 10px;' +
      'border:1px solid #9E142B;border-radius:10px;background:#14060B;color:#F6DDE3;' +
      'font:600 11px/1.3 system-ui,sans-serif;');
    bar.id = BAR_ID;
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Live Suno Playlist Maker');

    const head = make('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;');
    const title = make('span', 'letter-spacing:.08em;color:#FF5C7A;font-weight:800;', 'LIVE SUNO PLAYLIST MAKER');
    const count = make('span', 'color:#D9B8C0;white-space:nowrap;');
    head.appendChild(title);
    head.appendChild(count);

    const row = make('div', 'display:flex;flex-wrap:wrap;gap:6px;');
    const capture = make('button', btnCss + 'background:#9E142B;color:#FFFFFF;', 'Capture Stable Queue');
    const clear = make('button', btnCss + 'background:#2A0C14;color:#F6DDE3;', 'New / Clear');
    const copy = make('button', btnCss + 'background:#2A0C14;color:#F6DDE3;', 'Copy Suno Link');
    capture.id = 'aiuLiveSunoCapture';
    clear.id = 'aiuLiveSunoClear';
    copy.id = 'aiuLiveSunoCopy';
    [capture, clear, copy].forEach((b) => { b.type = 'button'; row.appendChild(b); });

    const status = make('div', 'min-height:14px;color:#E9C9D0;font-weight:500;overflow-wrap:anywhere;');
    status.id = 'aiuLiveSunoStatus';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    bar.appendChild(head);
    bar.appendChild(row);
    bar.appendChild(status);

    // First child that is not a decorative corner, so the bar sits above the panel's own header.
    let anchor = null;
    const kids = section.children || [];
    for (let i = 0; i < kids.length; i++) {
      const cls = kids[i].getAttribute ? String(kids[i].getAttribute('class') || '') : '';
      if (cls.indexOf('kintsugi-corner') === -1) { anchor = kids[i]; break; }
    }
    section.insertBefore(bar, anchor);

    capture.addEventListener('click', () => { if (alive()) captureStableQueue(); });
    clear.addEventListener('click', () => { if (alive()) clearLivePlaylist(); });
    copy.addEventListener('click', () => { if (alive()) copySunoLink(); });
    ui = { bar: bar, count: count, status: status, clear: clear };
    return true;
  }

  function say(text, tone) {
    if (!ui) return;
    ui.status.textContent = text;
    ui.status.style.color = tone === 'error' ? '#FF8A9C' : tone === 'warn' ? '#FFD27A' : '#E9C9D0';
  }

  function render() {
    if (!ui) return;
    const party = readParty();
    const st = loadShim();
    const ids = partyClipIds(party);
    const synced = st && st.playlistId ? ids.filter((id) => st.synced.indexOf(id) !== -1).length : 0;
    ui.count.textContent = party.length + (party.length === 1 ? ' track' : ' tracks') + ' · ' + ids.length + ' Suno · ' + synced + ' synced';
    ui.clear.textContent = clearArmedAt && Date.now() - clearArmedAt < CLEAR_ARM_MS ? 'Click again to clear' : 'New / Clear';
  }

  function lockSend(locked, label) {
    const btn = document.getElementById('btnSendSunoPlaylist');
    if (!btn) return;
    if (locked) {
      if (!btn.dataset.aiuLiveLabel) btn.dataset.aiuLiveLabel = btn.textContent || 'Send to Suno Playlist';
      btn.disabled = true;
      btn.textContent = label;
    } else {
      btn.disabled = false;
      if (btn.dataset.aiuLiveLabel) btn.textContent = btn.dataset.aiuLiveLabel;
      delete btn.dataset.aiuLiveLabel;
    }
  }

  // Sends only what is in the live playlist. One sync at a time; a request that arrives meanwhile
  // runs once afterwards. background.js keeps its own queue, Vault Shield and playlist de-dup.
  function shimSync(mode) {
    if (syncing) {
      syncAgain = syncAgain === 'manual' || mode === 'manual' ? 'manual' : 'auto';
      return;
    }
    const st = loadShim();
    if (!st) return;
    const all = partyClipIds(readParty());
    if (!all.length) {
      if (mode === 'manual') say('No Suno tracks in the live playlist yet. Play or capture one first.', 'warn');
      return;
    }
    const synced = st.playlistId ? st.synced : [];
    const blocked = mode === 'auto' ? st.blocked : [];
    const push = all.filter((id) => synced.indexOf(id) === -1 && blocked.indexOf(id) === -1);
    if (!push.length) {
      if (mode === 'manual') say('All ' + all.length + ' Suno track(s) are already in your Suno playlist.', 'info');
      return;
    }
    // The title is fixed before the first send so a retry lands in the same auto-created playlist.
    if (!st.title) {
      st.title = Core ? Core.defaultPlaylistTitle(new Date()) : 'AI: UNDERGROUND — Live Set';
      saveShim(st);
    }
    syncing = true;
    lockSend(true, 'Syncing ' + push.length + '...');
    say('Syncing ' + push.length + ' Suno track(s)...', 'info');
    const requestId = 'live_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    let pending;
    try {
      pending = chrome.runtime.sendMessage({
        type: 'AIU_SYNC_SUNO_PLAYLIST',
        payload: {
          schemaVersion: SCHEMA_VERSION,
          requestId: requestId,
          showTitle: st.title,
          playlistId: st.playlistId || null,
          sunoClipIds: push,
          allSunoClipIds: all,
          mode: mode === 'auto' ? 'auto' : 'manual',
          publicOnly: true,
          autoCreated: !!st.playlistId
        }
      });
    } catch (err) {
      pending = Promise.reject(err);
    }
    Promise.resolve(pending).then(
      (res) => res || { ok: false, error: 'No response from Suno Bridge background worker' },
      (err) => ({ ok: false, error: 'Suno Bridge extension reloaded. Reload this tab and try again (' + String((err && err.message) || err) + ')' })
    ).then((res) => {
      onSyncResult(res);
      syncing = false;
      lockSend(false);
      const again = syncAgain;
      syncAgain = '';
      if (again) shimSync(again);
    });
  }

  function onSyncResult(res) {
    const st = loadShim();
    if (!st) return;
    const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    if (typeof res.playlistId === 'string' && res.playlistId) {
      if (st.playlistId !== res.playlistId) { st.synced = []; st.blocked = []; }
      st.playlistId = res.playlistId;
      list(res.addedClipIds).concat(list(res.skippedClipIds)).forEach((id) => {
        if (st.synced.indexOf(id) === -1) st.synced.push(id);
      });
    }
    const blockedNow = list(res.skippedUnpublished).concat(list(res.skippedTrashed), list(res.skippedUnavailable));
    blockedNow.forEach((id) => { if (st.blocked.indexOf(id) === -1) st.blocked.push(id); });
    st.blocked = st.blocked.filter((id) => st.synced.indexOf(id) === -1);
    saveShim(st);
    render();
    if (res.ok) {
      const added = list(res.addedClipIds).length;
      const shield = list(res.skippedUnpublished).length;
      const later = list(res.skippedUnverified).length;
      say((res.created || res.recreated ? 'Suno playlist created. ' : '') + 'Synced +' + added + ' to Suno' +
        (shield ? ' · ' + shield + ' unpublished blocked by Vault Shield' : '') +
        (later ? ' · ' + later + ' not verified yet, will retry' : ''), shield || later ? 'warn' : 'info');
    } else {
      say(String(res.error || 'Suno playlist sync failed'), 'error');
    }
  }

  // Watcher: appends only rows that turned Played since the baseline.
  function scan() {
    if (!alive()) { stopShim(); return; }
    if (!isLegacyDeck()) { stopShim(); removeBar(); return; }
    if (clearArmedAt && Date.now() - clearArmedAt >= CLEAR_ARM_MS) { clearArmedAt = 0; render(); }
    const raw = lsRead(DECK_KEY);
    if (raw === lastDeckRaw) return;
    lastDeckRaw = raw;
    const deck = readDeck(raw);
    const st = ensureShim(deck);
    const seen = Object.create(null);
    st.seen.forEach((k) => { seen[k] = true; });
    const fresh = deck.tracks.filter((t) => t.status === 'played' && rowKey(t) && !seen[rowKey(t)]);
    const party = readParty();
    let partyChanged = refreshUnresolved(party, deck);
    let added = 0;
    if (fresh.length) {
      fresh.forEach((t) => st.seen.push(rowKey(t)));
      saveShim(st);
      if (fresh.length > BULK_LIMIT) {
        say('Ignored ' + fresh.length + ' Played rows that arrived at once (old history, not sent).', 'warn');
      } else {
        fresh.sort((a, b) => (typeof a.startedAt === 'number' && typeof b.startedAt === 'number' ? a.startedAt - b.startedAt : 0));
        added = appendRows(party, fresh);
        if (added) {
          partyChanged = true;
          say('Auto-added ' + added + ' played track(s) to the live playlist.', 'info');
        }
      }
    }
    if (partyChanged) {
      writeParty(party);
      render();
      shimSync('auto');
    }
  }

  function captureStableQueue() {
    const deck = readDeck();
    ensureShim(deck);
    const byId = (id) => deck.tracks.find((t) => t.id === id);
    const np = deck.nowPlaying ? (byId(deck.nowPlaying.id) || deck.nowPlaying) : null;
    const cue = deck.preCue && (!np || deck.preCue.id !== np.id) ? (byId(deck.preCue.id) || deck.preCue) : null;
    const rows = [];
    if (np) rows.push(np);
    if (cue) rows.push(cue);
    deck.tracks.forEach((t) => {
      if (t.status !== 'queued') return;
      if ((np && t.id === np.id) || (cue && t.id === cue.id)) return;
      rows.push(t);
    });
    const party = readParty();
    const added = appendRows(party, rows);
    if (added) writeParty(party);
    render();
    if (!rows.length) { say('Nothing in Now Playing, Up Next or the queue to capture.', 'warn'); return; }
    say(added ? 'Captured +' + added + ' track(s) in queue order.' : 'Every queue track is already in the live playlist.', 'info');
    shimSync('manual');
  }

  // Two clicks within 5 seconds, so a stray click mid-show cannot wipe the live playlist.
  function clearLivePlaylist() {
    if (!clearArmedAt || Date.now() - clearArmedAt >= CLEAR_ARM_MS) {
      clearArmedAt = Date.now();
      render();
      say('Click "Click again to clear" within 5 seconds to start a new live playlist.', 'warn');
      return;
    }
    clearArmedAt = 0;
    const deck = readDeck();
    const st = ensureShim(deck);
    playedRowKeys(deck).forEach((k) => { if (st.seen.indexOf(k) === -1) st.seen.push(k); });
    st.playlistId = '';
    st.title = '';
    st.synced = [];
    st.blocked = [];
    saveShim(st);
    writeParty([]);
    try {
      chrome.runtime.sendMessage({
        type: 'AIU_CLEAR_SUNO_PLAYLIST',
        payload: { schemaVersion: SCHEMA_VERSION, requestId: 'live_clear_' + Date.now() }
      }).catch(() => {});
    } catch (err) { /* ignore */ }
    render();
    say('Live playlist cleared. The next sync creates a new Suno playlist.', 'info');
  }

  function legacyCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (err) {
      return false;
    }
  }

  function copySunoLink() {
    const st = loadShim();
    const link = st && st.playlistId ? 'https://suno.com/playlist/' + st.playlistId : '';
    if (!link) { say('No Suno playlist yet. It is created on the first sync.', 'warn'); return; }
    const done = (ok) => say(ok ? 'Copied ' + link : 'Copy failed. Link: ' + link, ok ? 'info' : 'warn');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(() => done(true), () => done(legacyCopy(link)));
        return;
      }
    } catch (err) { /* fall through */ }
    done(legacyCopy(link));
  }

  // SEND TO SUNO PLAYLIST on an older deck: the live playlist only. If it is empty, the Suno track
  // playing right now is added first. The old deck's Played history is never read here.
  function sendLivePlaylist() {
    const deck = readDeck();
    ensureShim(deck);
    const party = readParty();
    if (!party.length && deck.nowPlaying && clipIdOf(deck.nowPlaying)) {
      if (appendRows(party, [deck.nowPlaying])) writeParty(party);
    }
    render();
    shimSync('manual');
  }

  // Capture phase on window: runs before the old deck's own click handler, which never fires.
  function onSendClickCapture(e) {
    if (!alive() || !shimStarted || !isLegacyDeck()) return;
    const t = e.target && typeof e.target.closest === 'function' ? e.target.closest('#btnSendSunoPlaylist') : null;
    if (!t) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    sendLivePlaylist();
  }

  function removeBar() {
    const old = document.getElementById(BAR_ID);
    if (old && old.parentNode) old.parentNode.removeChild(old);
    ui = null;
  }

  function stopShim() {
    if (scanTimer !== null) clearInterval(scanTimer);
    scanTimer = null;
    shimStarted = false;
    try { delete document.documentElement.dataset.aiuSunoLiveShim; } catch (err) { /* ignore */ }
  }

  function startShim() {
    if (shimStarted || !isLegacyDeck() || !mountBar()) return shimStarted;
    shimStarted = true;
    document.documentElement.dataset.aiuSunoLiveShim = 'on';
    const st = ensureShim(readDeck());
    render();
    say(baselineJustTaken >= 0
      ? 'Baseline locked: ' + baselineJustTaken + ' old Played row(s) ignored. New plays auto-add.'
      : 'Watching for newly played tracks (' + st.seen.length + ' old Played rows ignored).', 'info');
    window.addEventListener('click', onSendClickCapture, true);
    scan();
    scanTimer = setInterval(scan, SCAN_MS);
    return true;
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || typeof d.type !== 'string') return;
    if (!alive() || !isDeck()) return;

    if (d.type === 'AIU_SUNO_BRIDGE_PING') {
      announceReady();
      try {
        chrome.runtime.sendMessage({ type: 'AIU_BRIDGE_STATUS' }).then((st) => {
          if (st && typeof st === 'object') {
            window.postMessage(Object.assign({ type: 'AIU_SUNO_BRIDGE_STATUS', version: BRIDGE_VERSION }, st), location.origin);
          }
        }).catch(() => {});
      } catch (err) { /* ignore */ }
      return;
    }

    if (d.type === 'AIU_CLEAR_SUNO_PLAYLIST') {
      // Only the v15 deck clears through the page; the shim's New / Clear talks to background directly.
      if (!isCurrentDeck(d)) return;
      try {
        chrome.runtime.sendMessage({
          type: 'AIU_CLEAR_SUNO_PLAYLIST',
          payload: { schemaVersion: SCHEMA_VERSION, requestId: typeof d.requestId === 'string' ? d.requestId : '' }
        }).then((res) => {
          window.postMessage(Object.assign({ type: 'AIU_SUNO_PLAYLIST_CLEARED' }, res || { ok: false }), location.origin);
        }).catch(() => {});
      } catch (err) { /* ignore */ }
      return;
    }

    if (d.type === 'AIU_EXPORT_SUNO_PLAYLIST') {
      const requestId = typeof d.requestId === 'string' && d.requestId ? d.requestId : 'suno_' + Date.now();
      if (!isCurrentDeck(d)) {
        // An older deck's export carries its whole Played history. That list is dropped here and the
        // live playlist is sent instead.
        e.stopImmediatePropagation();
        if (isLegacyDeck()) {
          startShim();
          sendLivePlaylist();
        } else {
          postResult(requestId, { ok: false, errorCode: 'bad_request', error: 'Untagged Suno sync call ignored' });
        }
        return;
      }
      try {
        chrome.runtime.sendMessage({
          type: 'AIU_SYNC_SUNO_PLAYLIST',
          payload: {
            schemaVersion: SCHEMA_VERSION,
            requestId: requestId,
            showTitle: d.showTitle,
            playlistId: d.playlistId || null,
            sunoClipIds: Array.isArray(d.sunoClipIds) ? d.sunoClipIds : [],
            allSunoClipIds: Array.isArray(d.allSunoClipIds) ? d.allSunoClipIds : [],
            mode: d.mode === 'auto' ? 'auto' : 'manual',
            publicOnly: d.publicOnly !== false,
            autoCreated: d.autoCreated === true
          }
        }).then((res) => {
          postResult(requestId, res || { ok: false, error: 'No response from Suno Bridge background worker' });
        }).catch((err) => {
          postResult(requestId, {
            ok: false,
            error: 'Suno Bridge extension reloaded — try Send to Suno Playlist again (' + String((err && err.message) || err) + ')'
          });
        });
      } catch (err) {
        postResult(requestId, {
          ok: false,
          error: 'Suno Bridge connection unavailable — reload the extension'
        });
      }
    }
  }, true);

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'AIU_BRIDGE_DECK_PING') {
      const ok = announceReady();
      if (ok) startShim();
      respond({ ok: ok, deck: ok, version: BRIDGE_VERSION });
      return;
    }
    if (msg.type === 'AIU_BRIDGE_PUSH_PROGRESS' && isDeck()) {
      const p = msg.progress && typeof msg.progress === 'object' ? msg.progress : {};
      const done = Number(p.done) || 0;
      const total = Number(p.total) || 0;
      if (shimStarted && syncing && total) {
        lockSend(true, 'Syncing ' + done + '/' + total + '...');
        say('Syncing ' + done + '/' + total + '...', 'info');
      }
      window.postMessage({
        type: 'AIU_SUNO_PLAYLIST_PROGRESS',
        requestId: typeof p.requestId === 'string' ? p.requestId : '',
        done: done,
        total: total,
        phase: typeof p.phase === 'string' ? p.phase : ''
      }, location.origin);
      respond({ ok: true });
      return;
    }
    if (msg.type === 'AIU_BRIDGE_PUSH_STATUS' && isDeck()) {
      announceReady();
      window.postMessage(Object.assign({ type: 'AIU_SUNO_BRIDGE_STATUS', version: BRIDGE_VERSION }, msg.status || {}), location.origin);
      respond({ ok: true });
    }
  });

  if (announceReady()) {
    startShim();
    try {
      chrome.runtime.sendMessage({ type: 'AIU_BRIDGE_STATUS' }).then((st) => {
        if (st && typeof st === 'object') {
          window.postMessage(Object.assign({ type: 'AIU_SUNO_BRIDGE_STATUS', version: BRIDGE_VERSION }, st), location.origin);
        }
      }).catch(() => {});
    } catch (err) { /* ignore */ }
  }
})();
