// No cards, assets, storage or UI changes on a live page. Both windows use the
// same rehearsal flag and isolated snapshot namespace from broadcast-v6.js.
(() => {
  'use strict';
  if (!window.AiuBroadcast.rehearsal) return;
  const key = window.AiuBroadcast.KEY + ':covers';
  const titles = ['Nine Eyes', 'Recollection', 'The Call', 'Sandman', 'Cinders', 'Daydreamz', 'Klaxxon'];
  const art = [null, 1, 0, 3, 2, 4, 5];
  let covers = {};
  function read() {
    try { covers = JSON.parse(localStorage.getItem(key)) || {}; } catch { covers = {}; }
  }
  read();
  addEventListener('storage', e => { if (e.key === key) read(); });
  function cover(track) {
    const i = covers[track?.id];
    return Number.isInteger(i) && i >= 0 && i < 6 && track.songUuid?.startsWith('placeholder-') && !track.coverUrl
      ? 'assets/rehearsal/cover' + i + '.webp' : '';
  }
  function start() {
    const state = window.__aiuDeck.getState();
    const input = document.getElementById('inputSunoUrl');
    if (state.tracks.length || state.nowPlaying || state.preCue || input.value) return;
    input.value = titles.map(title => title + ' - @MonDaain').join('\n');
    document.getElementById('addLinkForm').requestSubmit();
    if (state.tracks.length !== titles.length) return;
    covers = Object.fromEntries(state.tracks.map((track, i) => [track.id, art[i]]));
    try { localStorage.setItem(key, JSON.stringify(covers)); } catch {}
    document.getElementById('btnAdvanceNext').click();
  }
  window.Rehearsal = { cover, start };
})();
