'use strict';
const B = AiuBroadcast, $ = id => document.getElementById(id);
let saved = [], last = '', busy = false;

function rows(id, list) {
  const target = $(id);
  target.replaceChildren();
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'stage-empty';
    p.textContent = 'No tracks';
    target.append(p);
    return;
  }
  for (const t of list) {
    const row = document.createElement('article'), img = document.createElement('img'), meta = document.createElement('div'), title = document.createElement('strong'), artist = document.createElement('small');
    row.className = 'playlist-row-public';
    img.alt = '';
    img.src = B.cover(t) || 'icons/icon-512.png';
    img.onerror = () => { img.onerror = null; img.src = 'icons/icon-512.png'; };
    title.textContent = t.title || 'Untitled';
    artist.textContent = t.artist || '';
    meta.append(title, artist);
    row.append(img, meta);
    const link = B.songLink(t);
    if (link) {
      const a = document.createElement('a');
      a.href = link;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = link.includes('suno.com/') ? 'Open in Suno ↗' : link.includes('soundcloud.com/') ? 'Open in SoundCloud ↗' : 'Open in YouTube ↗';
      row.append(a);
    }
    target.append(row);
  }
}

// One request per poll. GET /queue carries the whole set, so Now Playing, Up Next and the full
// Played list all come from it. The Worker marks it cacheable for 10 seconds, so many listeners
// share one answer from Cloudflare's edge. A hidden tab does not poll.
async function poll() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    const res = await B.request(B.workerBase(), '/queue', '', undefined, true);
    const view = B.publicView(res.data);
    const now = view.nowPlaying ? [view.nowPlaying] : [];
    const sig = JSON.stringify([now, view.upNext, view.played]);
    if (sig !== last) {
      last = sig;
      rows('publicNow', now);
      rows('publicNext', view.upNext);
      rows('publicPlayed', view.played);
      saved = [...now, ...view.upNext, ...view.played];
    }
    $('playlistStatus').textContent = res.updatedAt ? 'Updated ' + new Date(res.updatedAt).toLocaleTimeString() : 'No published set yet';
  } catch (e) {
    $('playlistStatus').textContent = 'Connection unavailable. Showing last received setlist.';
  } finally {
    busy = false;
  }
}

// The clipboard write is issued synchronously inside the click; only the status text waits for it.
$('copyUrls').onclick = () => {
  const links = [...new Set(saved.map(B.songLink).filter(s => s.startsWith('https://suno.com/')))];
  let write;
  try {
    write = navigator.clipboard.writeText(links.join('\n'));
  } catch {
    $('playlistStatus').textContent = 'Clipboard unavailable';
    return;
  }
  write.then(
    () => { $('playlistStatus').textContent = 'Copied ' + links.length + ' Suno links'; },
    () => { $('playlistStatus').textContent = 'Clipboard unavailable'; }
  );
};
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
poll();
setInterval(poll, 15000);
