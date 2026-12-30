'use strict';
const $ = (id) => document.getElementById(id);

function renderStatus(st) {
  if (!st || !st.ok) {
    $('sunoPill').className = 'pill warn';
    $('sunoPill').textContent = 'Suno: offline';
    $('deckPill').className = 'pill warn';
    $('deckPill').textContent = 'Deck: 0';
    $('state').textContent = 'Bridge service worker unavailable';
    $('hint').textContent = 'Reload the extension on chrome://extensions.';
    return;
  }

  const sunoOk = !!(st.sunoTabOpen && st.signedIn);
  $('sunoPill').className = 'pill ' + (sunoOk ? 'ok' : 'warn');
  $('sunoPill').textContent = !st.sunoTabOpen
    ? 'Suno: no tab'
    : st.signedIn
    ? 'Suno: signed in'
    : 'Suno: not signed in';

  const decks = Number(st.deckTabCount) || 0;
  $('deckPill').className = 'pill ' + (decks > 0 ? 'ok' : 'warn');
  $('deckPill').textContent = 'Deck: ' + decks + ' tab' + (decks === 1 ? '' : 's');

  if (sunoOk && decks > 0) {
    $('state').textContent = 'Ready · Live Suno Playlist Sync active';
    $('hint').textContent = 'Your AIU Host Deck can create and update playlists directly in your signed-in suno.com tab. Unpublished songs stay out unless the deck turns Vault Shield off. Zero tokens stored.';
  } else if (!st.sunoTabOpen) {
    $('state').textContent = 'Open suno.com to enable playlist sync';
    $('hint').textContent = 'Keep one signed-in https://suno.com tab open in this browser window.';
  } else if (!st.signedIn) {
    $('state').textContent = 'Sign into suno.com';
    $('hint').textContent = 'A suno.com tab is open, but no active signed-in session was detected.';
  } else {
    $('state').textContent = 'Open your AIU Host Deck tab';
    $('hint').textContent = 'Suno is signed in. Open the AIU Host Deck to start syncing your Party Playlist.';
  }

  const stats = st.stats || {};
  $('stats').textContent =
    'Session: ' + (stats.syncs || 0) + ' sync(s) · ' + (stats.added || 0) + ' track(s) added' +
    (stats.created ? ' · ' + stats.created + ' playlist(s) created' : '') +
    (stats.blocked ? ' · ' + stats.blocked + ' unpublished/trashed blocked' : '');

  const last = st.lastSync;
  const lastEl = $('lastSync');
  lastEl.replaceChildren();
  if (last && last.playlistUrl) {
    const label = document.createTextNode('Last playlist: ');
    const a = document.createElement('a');
    a.href = last.playlistUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.color = '#b39aff';
    a.textContent = (last.playlistName || last.playlistId) + ' ↗';
    lastEl.append(label, a);
  }
}

async function refresh(ensureDecks) {
  try {
    if (ensureDecks) {
      const res = await chrome.runtime.sendMessage({ type: 'AIU_BRIDGE_ENSURE_DECKS' });
      if (res && res.status) {
        renderStatus(res.status);
        return;
      }
    }
    const st = await chrome.runtime.sendMessage({ type: 'AIU_BRIDGE_STATUS' });
    renderStatus(st);
  } catch (err) {
    renderStatus(null);
  }
}

$('btnReconnect').onclick = () => refresh(true);
refresh(true);
setInterval(() => refresh(false), 2500);
