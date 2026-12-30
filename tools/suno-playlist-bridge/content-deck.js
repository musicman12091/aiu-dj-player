/* Runs on the AIU Host Deck tab (and auto-injects into already-open Host Deck tabs without reload).
   Marks document.documentElement.dataset.aiuSunoBridge = 'ready', announces readiness via postMessage,
   and relays AIU_EXPORT_SUNO_PLAYLIST <-> AIU_SUNO_PLAYLIST_RESULT (plus progress and clear) between
   the deck and background.js.
   Pre-v15 guard: a sync call is forwarded only when it is tagged schemaVersion 15 AND the page carries
   dataset.partyPlaylistVersion === 'v15'. A stale cached deck (the build that dumped ~200 old Played
   rows) is answered with a "close and reopen" toast and nothing reaches Suno. */
(() => {
  'use strict';
  const BRIDGE_VERSION = '6.1.2';
  const Core = globalThis.AiuSunoBridgeCore;
  const SCHEMA_VERSION = Core ? Core.SCHEMA_VERSION : 15;
  const STALE_DECK_ERROR = Core
    ? Core.STALE_DECK_ERROR
    : 'Stale Host Deck tab (pre-v15) blocked: nothing was sent to Suno. Close this tab and reopen the AIU Host Deck, then try again.';

  try {
    if (typeof globalThis.__aiuSunoBridgeDeckAlive === 'function' && globalThis.__aiuSunoBridgeDeckAlive()) {
      announceReady();
      return;
    }
  } catch (err) { /* stale isolated world after extension reload */ }

  globalThis.__aiuSunoBridgeDeckAlive = () => {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (err) { return false; }
  };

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

  function isCurrentDeck(msg) {
    const tag = document.documentElement.dataset.partyPlaylistVersion || '';
    return Core
      ? Core.isCurrentDeckMessage(msg, tag)
      : !!msg && msg.schemaVersion === SCHEMA_VERSION && tag === 'v15';
  }

  // A stale deck may not know how to show our error, so the reopen notice is also written straight
  // into the deck's own toast element. Text only: no markup is injected.
  let staleToastTimer = null;
  function showStaleDeckToast() {
    const el = document.getElementById('deckToast');
    if (!el) return;
    el.textContent = STALE_DECK_ERROR;
    el.classList.remove('hidden', 'is-error');
    el.classList.add('is-warn');
    clearTimeout(staleToastTimer);
    staleToastTimer = setTimeout(() => { el.classList.add('hidden'); }, 9000);
  }

  // Every answer from this bridge is tagged schemaVersion 15. The v15 deck ignores untagged answers,
  // e.g. the "connection unavailable" noise from an orphaned pre-v15 content script after an update.
  function postResult(requestId, res) {
    window.postMessage(Object.assign({}, res, {
      type: 'AIU_SUNO_PLAYLIST_RESULT',
      requestId: requestId,
      schemaVersion: SCHEMA_VERSION
    }), location.origin);
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || typeof d.type !== 'string') return;
    if (!isDeck()) return;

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
        showStaleDeckToast();
        postResult(requestId, { ok: false, errorCode: 'stale_deck', error: STALE_DECK_ERROR });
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
  });

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'AIU_BRIDGE_DECK_PING') {
      const ok = announceReady();
      respond({ ok: ok, deck: ok, version: BRIDGE_VERSION });
      return;
    }
    if (msg.type === 'AIU_BRIDGE_PUSH_PROGRESS' && isDeck()) {
      const p = msg.progress && typeof msg.progress === 'object' ? msg.progress : {};
      window.postMessage({
        type: 'AIU_SUNO_PLAYLIST_PROGRESS',
        requestId: typeof p.requestId === 'string' ? p.requestId : '',
        done: Number(p.done) || 0,
        total: Number(p.total) || 0,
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
    try {
      chrome.runtime.sendMessage({ type: 'AIU_BRIDGE_STATUS' }).then((st) => {
        if (st && typeof st === 'object') {
          window.postMessage(Object.assign({ type: 'AIU_SUNO_BRIDGE_STATUS', version: BRIDGE_VERSION }, st), location.origin);
        }
      }).catch(() => {});
    } catch (err) { /* ignore */ }
  }
})();
