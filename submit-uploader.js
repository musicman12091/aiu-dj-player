/* Standalone uploader for submit.html: Suno / YouTube links and local
   .wav / .ogg / .mp3 files. Validates on the client, previews files locally,
   builds a JSON submission payload to copy or download, and only sends it
   when SUBMISSION_ENDPOINT (set in submit.html) is configured. */
(function () {
  'use strict';

  var SCHEMA = 'dj-deck.submission/v1';
  var DRAFT_KEY = 'aiu_submit_draft_v1';
  var WARN_BYTES = 25 * 1024 * 1024; // many drop links / free backends cap uploads near this size
  var MAX_BYTES = 200 * 1024 * 1024; // beyond this the browser preview and upload are impractical
  var FILE_TYPES = {
    wav: ['audio/wav', 'audio/x-wav'],
    ogg: ['audio/ogg'],
    mp3: ['audio/mpeg']
  };
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var SUNO_SHORT_RE = /^[A-Za-z0-9_-]{4,32}$/;
  var YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function endpoint() {
    try {
      // Declared with const in submit.html's config script (global lexical scope).
      return typeof SUBMISSION_ENDPOINT === 'string' ? SUBMISSION_ENDPOINT.trim() : '';
    } catch (err) {
      return '';
    }
  }

  function $(id) { return document.getElementById(id); }

  function fmtMB(bytes) {
    return (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 2 : 1) + ' MB';
  }

  // ---------- Validation ----------

  function classifyUrl(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return { ok: false, empty: true };
    if (/\s/.test(s)) return { ok: false, error: 'Paste one link only (no spaces).' };
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
    var u;
    try {
      u = new URL(s);
    } catch (err) {
      return { ok: false, error: 'That is not a valid link.' };
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, error: 'Only https:// links are accepted.' };
    if (u.username || u.password) return { ok: false, error: 'Links with a username or password are not accepted.' };
    var host = u.hostname.toLowerCase().replace(/\.$/, '');
    var bare = host.replace(/^www\./, '');
    var parts = u.pathname.split('/').filter(Boolean);

    if (bare === 'suno.com' || /\.suno\.com$/.test(bare) || bare === 'suno.ai' || /\.suno\.ai$/.test(bare)) {
      if ((parts[0] === 'song' || parts[0] === 'embed') && parts[1] && UUID_RE.test(parts[1])) {
        var id = parts[1].toLowerCase();
        return { ok: true, kind: 'suno', id: id, url: 'https://suno.com/song/' + id };
      }
      if (parts[0] === 's' && parts[1] && SUNO_SHORT_RE.test(parts[1])) {
        return { ok: true, kind: 'suno', id: 's/' + parts[1], url: 'https://suno.com/s/' + parts[1] };
      }
      if (parts[0] === 'playlist' || parts[0] === 'playlists') return { ok: false, error: 'Suno playlists are not accepted. Send one song link.' };
      return { ok: false, error: 'Suno links must point to one song: suno.com/song/<id> or suno.com/s/<code>.' };
    }

    if (bare === 'youtu.be' || bare === 'youtube.com' || bare === 'm.youtube.com' || bare === 'music.youtube.com') {
      var yt = null;
      if (bare === 'youtu.be') yt = parts[0] || null;
      else if (parts[0] === 'watch') yt = u.searchParams.get('v');
      else if ((parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') && parts[1]) yt = parts[1];
      if (yt && YT_ID_RE.test(yt)) return { ok: true, kind: 'youtube', id: yt, url: 'https://www.youtube.com/watch?v=' + yt };
      if (u.searchParams.get('list')) return { ok: false, error: 'YouTube playlists are not accepted. Send one video link.' };
      return { ok: false, error: 'YouTube links must point to one video: youtube.com/watch?v=<id> or youtu.be/<id>.' };
    }

    return { ok: false, error: 'Only Suno and YouTube links are accepted.' };
  }

  function validateFile(f) {
    if (!f) return { ok: false, empty: true };
    var name = String(f.name || '');
    var m = /\.([A-Za-z0-9]+)$/.exec(name);
    var ext = m ? m[1].toLowerCase() : '';
    var mime = String(f.type || '').toLowerCase();
    var size = Number(f.size) || 0;
    if (!FILE_TYPES[ext]) return { ok: false, error: 'Only .wav, .ogg or .mp3 files are accepted (got ' + (ext ? '.' + ext : 'no extension') + ').' };
    if (FILE_TYPES[ext].indexOf(mime) === -1) {
      return { ok: false, error: 'File type "' + (mime || 'unknown') + '" does not match .' + ext + ' (expected ' + FILE_TYPES[ext].join(' or ') + ').' };
    }
    if (size <= 0) return { ok: false, error: 'That file is empty.' };
    if (size > MAX_BYTES) return { ok: false, error: 'File is ' + fmtMB(size) + '. The limit is ' + fmtMB(MAX_BYTES) + '.' };
    var warn = size > WARN_BYTES
      ? 'Large file (' + fmtMB(size) + '). Preview works, but many drop links and backends cap uploads near ' + fmtMB(WARN_BYTES) + '.'
      : null;
    return { ok: true, ext: ext, mime: mime, size: size, name: name, warn: warn };
  }

  // ---------- State ----------

  var current = { link: null, file: null, fileCheck: null, durationSeconds: null, payload: null };
  var previewUrl = null;
  var liveObjectUrls = 0;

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
    current.durationSeconds = null;
  }

  function setStatus(kind, text) {
    var el = $('upStatus');
    if (!text) {
      el.className = 'hidden';
      el.textContent = '';
      return;
    }
    el.className = kind === 'error' ? 'theme-err' : kind === 'ok' ? 'theme-ok' : 'theme-notice';
    el.textContent = text;
  }

  function textOrNull(id, max) {
    var v = String($(id).value || '').trim().slice(0, max);
    return v || null;
  }

  function buildPayload() {
    var src;
    if (current.file && current.fileCheck && current.fileCheck.ok) {
      src = {
        kind: 'file',
        url: null,
        id: null,
        file: {
          name: current.fileCheck.name,
          sizeBytes: current.fileCheck.size,
          mimeType: current.fileCheck.mime,
          extension: current.fileCheck.ext,
          durationSeconds: current.durationSeconds
        }
      };
    } else if (current.link && current.link.ok) {
      src = { kind: current.link.kind, url: current.link.url, id: current.link.id, file: null };
    } else {
      return null;
    }
    return {
      schema: SCHEMA,
      createdAt: new Date().toISOString(),
      source: src,
      title: textOrNull('upTitle', 120),
      artist: textOrNull('upArtist', 80),
      note: textOrNull('upNote', 280),
      client: { page: 'submit.html', endpointConfigured: !!endpoint() }
    };
  }

  function saveDraft() {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({
        url: $('upUrl').value || '',
        title: $('upTitle').value || '',
        artist: $('upArtist').value || '',
        note: $('upNote').value || ''
      }));
    } catch (err) { /* storage unavailable */ }
  }

  function loadDraft() {
    try {
      var d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
      if (!d || typeof d !== 'object') return;
      $('upUrl').value = typeof d.url === 'string' ? d.url.slice(0, 500) : '';
      $('upTitle').value = typeof d.title === 'string' ? d.title.slice(0, 120) : '';
      $('upArtist').value = typeof d.artist === 'string' ? d.artist.slice(0, 80) : '';
      $('upNote').value = typeof d.note === 'string' ? d.note.slice(0, 280) : '';
    } catch (err) { /* ignore a damaged draft */ }
  }

  function render() {
    var hasUrl = !!String($('upUrl').value || '').trim();
    var hasFile = !!current.file;
    current.link = hasUrl ? classifyUrl($('upUrl').value) : null;
    var msg = null;
    var kind = 'info';
    if (hasUrl && hasFile) {
      msg = 'Choose a link or a file, not both. Clear one of them.';
      kind = 'error';
      current.payload = null;
    } else if (hasFile) {
      var fc = current.fileCheck;
      if (!fc.ok) {
        msg = fc.error;
        kind = 'error';
      } else if (fc.warn) {
        msg = fc.warn;
        kind = 'info';
      } else {
        msg = 'Ready: ' + fc.name + ' (' + fmtMB(fc.size) + ', ' + fc.mime + '). Preview it below.';
        kind = 'ok';
      }
      current.payload = fc.ok ? buildPayload() : null;
    } else if (hasUrl) {
      if (!current.link.ok) {
        msg = current.link.error;
        kind = 'error';
      } else {
        msg = 'Valid ' + (current.link.kind === 'suno' ? 'Suno' : 'YouTube') + ' link: ' + current.link.url;
        kind = 'ok';
      }
      current.payload = current.link.ok ? buildPayload() : null;
    } else {
      current.payload = null;
    }
    setStatus(kind, msg);
    var ready = !!current.payload;
    $('upCopy').disabled = !ready;
    $('upDownload').disabled = !ready;
    // Honesty guard: with no endpoint, sending is never possible.
    $('upSend').disabled = !ready || !endpoint();
    $('upEndpointNotice').classList.toggle('hidden', !!endpoint());
    $('upPayload').textContent = ready ? JSON.stringify(current.payload, null, 2) : '{}';
    var info = $('upFileInfo');
    if (hasFile && current.fileCheck) {
      info.textContent = current.file.name + ' · ' + fmtMB(current.file.size || 0) + ' · ' + (current.file.type || 'unknown type') +
        (current.durationSeconds ? ' · ' + Math.round(current.durationSeconds) + 's' : '');
      info.classList.remove('hidden');
    } else {
      info.textContent = '';
      info.classList.add('hidden');
    }
  }

  function onFileChange() {
    var input = $('upFile');
    var f = input.files && input.files[0] ? input.files[0] : null;
    releasePreview(); // revoke the previous file's preview URL on replacement
    current.file = f;
    current.fileCheck = f ? validateFile(f) : null;
    if (f && current.fileCheck.ok) {
      previewUrl = URL.createObjectURL(f);
      liveObjectUrls++;
      var a = $('upPreview');
      a.loop = false;
      a.autoplay = false;
      a.src = previewUrl;
      a.classList.remove('hidden');
    }
    render();
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function copyJson() {
    if (!current.payload) return;
    var text = JSON.stringify(current.payload, null, 2);
    var done = function (ok) {
      setStatus(ok ? 'ok' : 'error', ok ? 'Payload JSON copied.' : 'Copy is blocked in this browser. Open "Submission payload" below and copy it by hand.');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallbackCopy(text)); });
    } else {
      done(fallbackCopy(text));
    }
  }

  function downloadJson() {
    if (!current.payload) return;
    var blob = new Blob([JSON.stringify(current.payload, null, 2) + '\n'], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'submission-' + current.payload.source.kind + '-' + current.payload.createdAt.replace(/[:.]/g, '-') + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('ok', 'Payload JSON downloaded (' + a.download + ').');
  }

  async function send() {
    var ep = endpoint();
    if (!ep) {
      // Never pretend: nothing was sent.
      setStatus('info', 'Not sent. Remote sending needs a configured backend or drop link (SUBMISSION_ENDPOINT). Copy or download the JSON instead.');
      return;
    }
    if (!current.payload) return;
    var btn = $('upSend');
    btn.disabled = true;
    setStatus('info', 'Sending…');
    try {
      var form = new FormData();
      form.append('payload', JSON.stringify(current.payload));
      if (current.payload.source.kind === 'file' && current.file) form.append('file', current.file, current.file.name);
      var resp = await fetch(ep, { method: 'POST', body: form });
      var body = null;
      try { body = await resp.json(); } catch (err) { body = null; }
      if (resp.ok && body && body.ok === true) {
        setStatus('ok', 'Sent. The DJ\'s backend confirmed it' + (body.id ? ' (id ' + String(body.id).slice(0, 64) + ')' : '') + '.');
      } else {
        setStatus('error', 'Not sent: the backend answered ' + resp.status + (body && body.error ? ' (' + String(body.error).slice(0, 120) + ')' : '') + '. Your JSON is still here to copy or download.');
      }
    } catch (err) {
      setStatus('error', 'Not sent: the backend could not be reached. Your JSON is still here to copy or download.');
    } finally {
      btn.disabled = !current.payload || !endpoint();
    }
  }

  function clearAll() {
    releasePreview();
    $('upFile').value = '';
    current.file = null;
    current.fileCheck = null;
    $('upUrl').value = '';
    $('upTitle').value = '';
    $('upArtist').value = '';
    $('upNote').value = '';
    try { localStorage.removeItem(DRAFT_KEY); } catch (err) { /* ignore */ }
    render();
  }

  function init() {
    if (!$('uploaderCard')) return;
    loadDraft();
    $('upFile').addEventListener('change', onFileChange);
    ['upUrl', 'upTitle', 'upArtist', 'upNote'].forEach(function (id) {
      $(id).addEventListener('input', function () {
        saveDraft();
        render();
      });
    });
    $('upPreview').addEventListener('loadedmetadata', function () {
      var d = this.duration;
      current.durationSeconds = Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : null;
      render();
    });
    $('upCopy').addEventListener('click', copyJson);
    $('upDownload').addEventListener('click', downloadJson);
    $('upSend').addEventListener('click', send);
    $('upClear').addEventListener('click', clearAll);
    // Release the preview's object URL when the page is hidden for good / unloaded.
    window.addEventListener('pagehide', releasePreview);
    window.addEventListener('beforeunload', releasePreview);
    render();
  }

  window.__submitPage = {
    schema: SCHEMA,
    endpoint: endpoint,
    classifyUrl: classifyUrl,
    validateFile: validateFile,
    payload: function () { return current.payload; },
    liveObjectUrls: function () { return liveObjectUrls; },
    warnBytes: WARN_BYTES,
    maxBytes: MAX_BYTES
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
