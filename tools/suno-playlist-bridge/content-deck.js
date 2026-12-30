/* Runs on the AIU Host Deck tab (and auto-injects into already-open Host Deck tabs without reload).
   Marks document.documentElement.dataset.aiuSunoBridge = 'ready', announces readiness via postMessage,
   and relays AIU_EXPORT_SUNO_PLAYLIST <-> AIU_SUNO_PLAYLIST_RESULT between the deck and background.js. */
(() => {
  'use strict';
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
    document.documentElement.dataset.aiuSunoBridgeVersion = '6.1.1';
    window.postMessage(Object.assign({
      type: 'AIU_SUNO_BRIDGE_READY',
      version: '6.1.1'
    }, extra || {}), location.origin);
    return true;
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
            window.postMessage(Object.assign({ type: 'AIU_SUNO_BRIDGE_STATUS', version: '6.1.1' }, st), location.origin);
          }
        }).catch(() => {});
      } catch (err) { /* ignore */ }
      return;
    }

    if (d.type === 'AIU_EXPORT_SUNO_PLAYLIST') {
      const requestId = typeof d.requestId === 'string' && d.requestId ? d.requestId : 'suno_' + Date.now();
      try {
        chrome.runtime.sendMessage({
          type: 'AIU_SYNC_SUNO_PLAYLIST',
          payload: {
            requestId: requestId,
            showTitle: d.showTitle,
            playlistId: d.playlistId || null,
            sunoClipIds: Array.isArray(d.sunoClipIds) ? d.sunoClipIds : [],
            mode: d.mode === 'auto' ? 'auto' : 'manual'
          }
        }).then((res) => {
          window.postMessage(Object.assign({
            type: 'AIU_SUNO_PLAYLIST_RESULT',
            requestId: requestId
          }, res || { ok: false, error: 'No response from Suno Bridge background worker' }), location.origin);
        }).catch((err) => {
          window.postMessage({
            type: 'AIU_SUNO_PLAYLIST_RESULT',
            requestId: requestId,
            ok: false,
            error: 'Suno Bridge extension reloaded — try Send to Suno Playlist again (' + String((err && err.message) || err) + ')'
          }, location.origin);
        });
      } catch (err) {
        window.postMessage({
          type: 'AIU_SUNO_PLAYLIST_RESULT',
          requestId: requestId,
          ok: false,
          error: 'Suno Bridge connection unavailable — reload the extension'
        }, location.origin);
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'AIU_BRIDGE_DECK_PING') {
      const ok = announceReady();
      respond({ ok: ok, deck: ok, version: '6.1.1' });
      return;
    }
    if (msg.type === 'AIU_BRIDGE_PUSH_STATUS' && isDeck()) {
      announceReady();
      window.postMessage(Object.assign({ type: 'AIU_SUNO_BRIDGE_STATUS', version: '6.1.1' }, msg.status || {}), location.origin);
      respond({ ok: true });
    }
  });

  if (announceReady()) {
    try {
      chrome.runtime.sendMessage({ type: 'AIU_BRIDGE_STATUS' }).then((st) => {
        if (st && typeof st === 'object') {
          window.postMessage(Object.assign({ type: 'AIU_SUNO_BRIDGE_STATUS', version: '6.1.1' }, st), location.origin);
        }
      }).catch(() => {});
    } catch (err) { /* ignore */ }
  }
})();
