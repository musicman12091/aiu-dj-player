/* Guest song form helpers for submit.html.
   Checks the link and the optional audio file as the guest types, previews a chosen file on this
   device only (object URLs are always released), and decides when "Send to DJ" can be pressed.
   Sending itself lives in submit.html (POST /submit on the live Worker, the same request the page
   has always used). The Worker takes Suno song links and SoundCloud track links, so YouTube links
   and audio files are labelled "coming soon" and can never reach it. */
(function () {
  'use strict';

  var DRAFT_KEY = 'aiu_submit_draft_v1';
  var WARN_BYTES = 25 * 1024 * 1024;
  var MAX_BYTES = 200 * 1024 * 1024;
  var FILE_TYPES = {
    wav: ['audio/wav', 'audio/x-wav'],
    ogg: ['audio/ogg'],
    mp3: ['audio/mpeg']
  };
  // What the live Worker accepts today. Flip these only after the Worker and the deck support them.
  var LIVE = { suno: true, youtube: false, soundcloud: true, file: false };
  var SOON_YOUTUBE = 'YouTube links coming soon — paste a Suno link for now.';
  var SOON_FILE = 'Audio file uploads coming soon — paste a Suno link for now.';

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var SUNO_SHORT_RE = /^[A-Za-z0-9_-]{4,32}$/;
  var YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  var SC_PAGES = ['discover', 'stream', 'you', 'search', 'upload', 'settings'];
  var SC_LISTS = ['tracks', 'albums', 'likes', 'reposts', 'followers', 'following', 'popular-tracks', 'toptracks', 'comments'];
  var SC_TOKEN_RE = /^s-[A-Za-z0-9]{1,60}$/;
  var SC_SET = 'That\'s a SoundCloud set. Open one track and share that.';
  var SC_NOT_TRACK = 'That SoundCloud link doesn\'t point to one track.';

  function $(id) { return document.getElementById(id); }

  function fmtMB(bytes) {
    return (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 2 : 1) + ' MB';
  }

  // ---------- Checks ----------

  function classifyUrl(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return { ok: false, empty: true };
    if (/\s/.test(s)) return { ok: false, error: 'Paste one link only.' };
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
    var u;
    try {
      u = new URL(s);
    } catch (err) {
      return { ok: false, error: 'That isn\'t a valid link.' };
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, error: 'Paste a Suno song link (https://suno.com/…).' };
    if (u.username || u.password) return { ok: false, error: 'That link can\'t be used. Copy the song link again.' };
    var bare = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    var parts = u.pathname.split('/').filter(Boolean);

    if (bare === 'suno.com' || /\.suno\.com$/.test(bare) || bare === 'suno.ai' || /\.suno\.ai$/.test(bare)) {
      if ((parts[0] === 'song' || parts[0] === 'embed') && parts[1] && UUID_RE.test(parts[1])) {
        var id = parts[1].toLowerCase();
        return { ok: true, kind: 'suno', id: id, url: 'https://suno.com/song/' + id };
      }
      if (parts[0] === 's' && parts[1] && SUNO_SHORT_RE.test(parts[1])) {
        return { ok: true, kind: 'suno', id: 's/' + parts[1], url: 'https://suno.com/s/' + parts[1] };
      }
      if (parts[0] === 'playlist' || parts[0] === 'playlists') return { ok: false, error: 'That\'s a playlist link. Open the song itself and share that.' };
      return { ok: false, error: 'That Suno link doesn\'t point to one song.' };
    }

    // SoundCloud: one track (also a private share link), or a short link. Sets and site pages are not one track.
    if (bare === 'on.soundcloud.com' || bare === 'soundcloud.app.goo.gl') {
      if (parts.length === 1 && /^[A-Za-z0-9_-]{4,40}$/.test(parts[0])) return { ok: true, kind: 'soundcloud', id: parts[0], url: 'https://' + bare + '/' + parts[0] };
      return { ok: false, kind: 'soundcloud', error: SC_NOT_TRACK };
    }
    if (bare === 'soundcloud.com' || bare === 'm.soundcloud.com') {
      if (parts.length >= 2 && parts[1].toLowerCase() === 'sets') return { ok: false, kind: 'soundcloud', error: SC_SET };
      var secret = u.searchParams.get('secret_token') || '';
      var token = parts.length === 3 ? parts[2] : SC_TOKEN_RE.test(secret) ? secret : '';
      if (parts.length < 2 || parts.length > 3 || (parts.length === 3 && !SC_TOKEN_RE.test(token)) ||
          SC_PAGES.indexOf(parts[0].toLowerCase()) !== -1 || SC_LISTS.indexOf(parts[1].toLowerCase()) !== -1 ||
          !/^[A-Za-z0-9_-]{1,120}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{1,200}$/.test(parts[1])) {
        return { ok: false, kind: 'soundcloud', error: SC_NOT_TRACK };
      }
      var path = parts[0].toLowerCase() + '/' + parts[1].toLowerCase() + (token ? '/' + token : '');
      return { ok: true, kind: 'soundcloud', id: path.toLowerCase(), url: 'https://soundcloud.com/' + path };
    }

    if (bare === 'youtu.be' || bare === 'youtube.com' || bare === 'm.youtube.com' || bare === 'music.youtube.com') {
      var yt = null;
      if (bare === 'youtu.be') yt = parts[0] || null;
      else if (parts[0] === 'watch') yt = u.searchParams.get('v');
      else if ((parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') && parts[1]) yt = parts[1];
      if (yt && YT_ID_RE.test(yt)) return { ok: true, kind: 'youtube', id: yt, url: 'https://www.youtube.com/watch?v=' + yt };
      return { ok: false, kind: 'youtube', error: SOON_YOUTUBE };
    }

    return { ok: false, error: 'That isn\'t a Suno song link.' };
  }

  function validateFile(f) {
    if (!f) return { ok: false, empty: true };
    var name = String(f.name || '');
    var m = /\.([A-Za-z0-9]+)$/.exec(name);
    var ext = m ? m[1].toLowerCase() : '';
    var mime = String(f.type || '').toLowerCase();
    var size = Number(f.size) || 0;
    if (!FILE_TYPES[ext]) return { ok: false, error: 'Only .wav, .ogg or .mp3 files can be previewed (this one is ' + (ext ? '.' + ext : 'missing its extension') + ').' };
    if (FILE_TYPES[ext].indexOf(mime) === -1) return { ok: false, error: 'This file doesn\'t look like a real .' + ext + ' file.' };
    if (size <= 0) return { ok: false, error: 'That file is empty.' };
    if (size > MAX_BYTES) return { ok: false, error: 'That file is ' + fmtMB(size) + '. The limit is ' + fmtMB(MAX_BYTES) + '.' };
    var warn = size > WARN_BYTES ? 'Large file (' + fmtMB(size) + '). The preview may take a moment.' : null;
    return { ok: true, ext: ext, mime: mime, size: size, name: name, warn: warn };
  }

  // SoundCloud by its own rules, then Suno through the page's own link reader (the one sending uses), then YouTube / other.
  function checkLink(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return { state: 'empty' };
    var sc = classifyUrl(s);
    if (sc.kind === 'soundcloud') {
      return sc.ok && LIVE.soundcloud ? { state: 'soundcloud', url: sc.url } : { state: 'bad', message: sc.error || SC_NOT_TRACK };
    }
    var g = window.__guest;
    if (g && typeof g.extractLink === 'function') {
      var got = g.extractLink(s);
      if (typeof got === 'string') return { state: 'suno', url: got };
    }
    var c = classifyUrl(s);
    if (c.ok && c.kind === 'suno') return { state: 'suno', url: c.url };
    if (c.kind === 'youtube') return { state: LIVE.youtube ? 'youtube' : 'soon', message: SOON_YOUTUBE };
    return { state: 'bad', message: c.error || 'That isn\'t a Suno song link.' };
  }

  // ---------- State ----------

  var fileCheck = null;
  var previewUrl = null;
  var liveObjectUrls = 0;
  var gate = { closed: false, busy: false, connected: true };

  function releasePreview() {
    var a = $('upPreview');
    if (a) {
      try { a.pause(); } catch (err) { /* ignore */ }
      a.removeAttribute('src');
      try { a.load(); } catch (err) { /* ignore */ }
      a.classList.add('hidden');
    }
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
      liveObjectUrls = Math.max(0, liveObjectUrls - 1);
    }
  }

  function note(id, kind, text) {
    var el = $(id);
    if (!el) return;
    if (!text) {
      el.className = 'hidden';
      el.textContent = '';
      return;
    }
    el.className = kind === 'error' ? 'theme-err' : kind === 'ok' ? 'theme-ok' : 'theme-notice';
    el.textContent = text;
  }

  // Why sending is blocked right now (plain words), or null when the form can be sent.
  function blocker() {
    var link = checkLink($('upUrl').value);
    var hasFile = !!(fileCheck && !fileCheck.empty);
    if (hasFile && !LIVE.file) {
      return link.state === 'suno' || link.state === 'soundcloud' ? 'Remove the audio file to send your link. ' + SOON_FILE : SOON_FILE;
    }
    if (link.state === 'empty') return 'Paste a Suno song link first.';
    if (link.state === 'suno' || link.state === 'soundcloud') return null;
    return link.message;
  }

  function refresh() {
    var link = checkLink($('upUrl').value);
    var good = link.state === 'suno' ? 'Suno song link ✓' : link.state === 'soundcloud' ? 'SoundCloud track link ✓' : '';
    if (good) note('upLinkInfo', 'ok', good);
    else if (link.state === 'empty') note('upLinkInfo', null, '');
    else note('upLinkInfo', link.state === 'soon' ? 'notice' : 'error', link.message);
    if (good && fileCheck && !fileCheck.empty && !LIVE.file) {
      note('upLinkInfo', 'notice', good + ' — remove the audio file to send it.');
    }

    var btn = $('upSend');
    var blocked = !!blocker();
    var off = blocked || gate.closed || gate.busy || !gate.connected;
    btn.disabled = off;
    btn.setAttribute('aria-disabled', off ? 'true' : 'false');
    var left = 280 - $('upNote').value.length;
    $('blurbCount').textContent = left + ' left';
  }

  function onFile() {
    var input = $('upFile');
    var f = input.files && input.files[0] ? input.files[0] : null;
    releasePreview();
    fileCheck = validateFile(f);
    var info = $('upFileInfo');
    if (fileCheck.empty) {
      info.classList.add('hidden');
      info.textContent = '';
    } else if (!fileCheck.ok) {
      info.className = 'theme-err';
      info.textContent = fileCheck.error;
    } else {
      info.className = 'text-[11px] text-slate-300 leading-snug';
      info.textContent = fileCheck.name + ' · ' + fmtMB(fileCheck.size) + ' · preview only, on this device' + (fileCheck.warn ? '. ' + fileCheck.warn : '');
      previewUrl = URL.createObjectURL(f);
      liveObjectUrls++;
      var a = $('upPreview');
      a.src = previewUrl;
      a.classList.remove('hidden');
    }
    refresh();
  }

  function saveDraft() {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ url: $('upUrl').value.slice(0, 500), note: $('upNote').value.slice(0, 280) }));
    } catch (err) { /* private mode */ }
  }

  function loadDraft() {
    try {
      var d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
      if (d && typeof d === 'object') {
        if (typeof d.url === 'string') $('upUrl').value = d.url.slice(0, 500);
        if (typeof d.note === 'string') $('upNote').value = d.note.slice(0, 280);
      }
    } catch (err) { /* ignore */ }
  }

  function clearAll(keepStatus) {
    $('upUrl').value = '';
    $('upNote').value = '';
    $('upFile').value = '';
    releasePreview();
    fileCheck = null;
    $('upFileInfo').className = 'hidden';
    $('upFileInfo').textContent = '';
    if (!keepStatus) note('upStatus', null, '');
    try { localStorage.removeItem(DRAFT_KEY); } catch (err) { /* ignore */ }
    refresh();
  }

  function init() {
    $('upFileNote').textContent = SOON_FILE;
    loadDraft();
    $('upUrl').addEventListener('input', function () { saveDraft(); refresh(); });
    $('upNote').addEventListener('input', function () { saveDraft(); refresh(); });
    $('upFile').addEventListener('change', onFile);
    $('upClear').addEventListener('click', function () { clearAll(false); $('upUrl').focus(); });
    window.addEventListener('pagehide', releasePreview);
    window.addEventListener('beforeunload', releasePreview);
    refresh();
  }

  window.__submitPage = {
    live: LIVE,
    classifyUrl: classifyUrl,
    validateFile: validateFile,
    checkLink: checkLink,
    blocker: blocker,
    refresh: refresh,
    clear: clearAll,
    setGate: function (g) {
      gate = { closed: !!g.closed, busy: !!g.busy, connected: !!g.connected };
      refresh();
    },
    get liveObjectUrls() { return liveObjectUrls; },
    warnBytes: WARN_BYTES,
    maxBytes: MAX_BYTES
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
