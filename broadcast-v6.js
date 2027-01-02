/* Shared, read-only broadcast protocol. No audio, host credentials or inbox data. */
(function (root) {
  'use strict';
  // Explicit, unambiguous opt-in. Never mix sample snapshots with a live stage.
  const flags = typeof location !== 'undefined' ? new URLSearchParams(location.search).getAll('rehearsal') : [];
  const rehearsal = flags.length === 1 && flags[0] === '1';
  const CHANNEL = rehearsal ? 'aiu_broadcast_v6_rehearsal' : 'aiu_broadcast_v6', KEY = CHANNEL + ':snapshot';
  const DEFAULT_WORKER = 'https://aiu-dj-worker.musicman12091.workers.dev';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const short = /^short-([a-z0-9_-]{4,32})$/i;
  const yt = /^yt-([a-z0-9_-]{11})$/i;
  // SoundCloud identity: 'sc-' + lower('<artist>/<track>[/s-<token>]'); a short link is 'scshort-<code>' until resolved.
  const sc = /^sc-[a-z0-9_-]{1,120}\/[a-z0-9_-]{1,200}(?:\/s-[a-z0-9]{1,60})?$/;
  const scShort = /^scshort-[A-Za-z0-9_-]{4,40}$/;
  const SC_RESERVED = ['discover', 'stream', 'you', 'search', 'upload', 'settings'];
  const SC_LISTS = ['tracks', 'albums', 'likes', 'reposts', 'followers', 'following', 'popular-tracks', 'toptracks', 'comments'];
  function url(raw) { try { const u = new URL(raw); return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''; } catch { return ''; } }
  // One SoundCloud link. null: not a SoundCloud link at all. { rejected: 'playlist' | 'other' }: a set, a
  // profile or a site page. Otherwise the row identity; utm_*, si and every other query parameter are dropped.
  function parseSoundCloud(raw) {
    let u;
    try { const s = String(raw || '').trim(); u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch { return null; }
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.split('/').filter(Boolean);
    if (host === 'on.soundcloud.com' || host === 'soundcloud.app.goo.gl') {
      if (parts.length !== 1 || !/^[A-Za-z0-9_-]{4,40}$/.test(parts[0])) return { rejected: 'other' };
      return { kind: 'scshort', trackType: 'soundcloud', songUuid: 'scshort-' + parts[0], shortCode: parts[0], originalUrl: 'https://' + host + '/' + parts[0] };
    }
    if (!/^(?:www\.|m\.)?soundcloud\.com$/.test(host)) return null;
    if (parts.length >= 2 && parts[1].toLowerCase() === 'sets') return { rejected: 'playlist' };
    if (!parts.length || SC_RESERVED.includes(parts[0].toLowerCase())) return { rejected: 'other' };
    const secret = u.searchParams.get('secret_token') || '';
    const token = parts.length === 3 ? parts[2] : /^s-[A-Za-z0-9]{1,60}$/.test(secret) ? secret : '';
    if (parts.length < 2 || parts.length > 3 || (parts.length === 3 && !/^s-[A-Za-z0-9]{1,60}$/.test(token))) return { rejected: 'other' };
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{1,200}$/.test(parts[1]) || SC_LISTS.includes(parts[1].toLowerCase())) return { rejected: 'other' };
    const path = parts[0].toLowerCase() + '/' + parts[1].toLowerCase();
    // The secret token of a private share link is case-sensitive in the URL; only the ID is lower-cased.
    const link = 'https://soundcloud.com/' + path + (token ? '/' + token : '');
    return { kind: 'soundcloud', trackType: 'soundcloud', songUuid: 'sc-' + (path + (token ? '/' + token : '')).toLowerCase(), originalUrl: link, soundcloudUrl: link };
  }
  // The link a SoundCloud row plays from: its stored URL when that still names the same track, else the ID's own path.
  function soundCloudUrl(t) {
    const id = String(t?.songUuid || '');
    for (const raw of [t?.soundcloudUrl, t?.originalUrl, t?.canonicalUrl, t?.url]) {
      const p = typeof raw === 'string' && raw ? parseSoundCloud(raw) : null;
      if (p && p.songUuid === id) return p.originalUrl;
    }
    if (sc.test(id)) return 'https://soundcloud.com/' + id.slice(3);
    if (scShort.test(id)) return 'https://on.soundcloud.com/' + id.slice(8);
    return '';
  }
  // Last-resort title and artist: the words of the link itself ("my-cool-track" -> "My Cool Track").
  function soundCloudSlug(id) {
    const s = String(id || '');
    if (scShort.test(s)) return { title: 'SoundCloud link · ' + s.slice(8), artist: 'SoundCloud' };
    if (!sc.test(s)) return { title: 'SoundCloud track', artist: 'SoundCloud' };
    const words = v => v.split(/[-_]+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    const parts = s.slice(3).split('/');
    return { title: words(parts[1]) || 'SoundCloud track', artist: words(parts[0]) || 'SoundCloud' };
  }
  function songLink(t) {
    const id = String(t?.songUuid || '');
    if (uuid.test(id)) return 'https://suno.com/song/' + id;
    if (short.test(id)) return 'https://suno.com/s/' + id.slice(6);
    if (yt.test(id)) return 'https://www.youtube.com/watch?v=' + id.slice(3);
    if (sc.test(id) || scShort.test(id)) return soundCloudUrl(t);
    return '';
  }
  function cover(t) {
    if (!t) return '';
    return url(t.coverUrl) || (uuid.test(t.songUuid) ? 'https://cdn2.suno.ai/image_large_' + t.songUuid + '.jpeg' : yt.test(t.songUuid) ? 'https://i.ytimg.com/vi/' + t.songUuid.slice(3) + '/hqdefault.jpg' : '');
  }
  function project(t) {
    if (!t) return null;
    return {id: String(t.id || ''), songUuid: String(t.songUuid || ''), title: String(t.title || 'Untitled').slice(0,600), artist: String(t.artist || '').slice(0,600), coverUrl: cover(t), originalUrl: songLink(t), durationSeconds: Number.isFinite(t.durationSeconds) ? t.durationSeconds : null, startedAt: Number.isFinite(t.startedAt) ? t.startedAt : null, status: t.status || 'queued'};
  }
  function queue(state) {
    const queued = state.tracks.filter(t => t.status === 'queued' && t.id !== state.nowPlaying?.id);
    const cue = queued.find(t => t.id === state.preCue?.id);
    return cue ? [cue, ...queued.filter(t => t !== cue)] : queued;
  }
  function snapshot(state, clock, lyrics, opts) {
    return {version:6, issuedAt:Date.now(), nowPlaying:project(state.nowPlaying), upNext:queue(state).slice(0,5).map(project), clock, lyrics, stageVideo:opts?.stageVideo !== false, ...(opts?.hostId ? {hostId:String(opts.hostId)} : {})};
  }
  // /queue is public. A local file's default title is its file name, so it is published as
  // "Local audio" unless the host typed a title for it.
  function publish(t, rows) {
    const p = project(t);
    if (!p) return null;
    if (/^file-/.test(p.songUuid)) {
      const row = rows.find(r => r.id === p.id) || t;
      if (!row.hostOverride) p.title = 'Local audio';
    }
    // A private SoundCloud share link carries a secret '/s-<token>'. The public queue gets neither the
    // token nor a link; the host deck, the stage and the phone remote keep the full link for playback.
    if (sc.test(p.songUuid) && /\/s-[a-z0-9]+$/.test(p.songUuid)) {
      p.songUuid = p.songUuid.replace(/\/s-[a-z0-9]+$/, '');
      p.originalUrl = '';
    }
    return p;
  }
  function workerPayload(state) {
    // Publish only intended setlist metadata, never notes, lyrics, keys, file names or local paths.
    const active=state.tracks.filter(t=>['queued','playing'].includes(t.status));
    const history=state.tracks.filter(t=>t.status==='played').sort((a,b)=>(b.startedAt||0)-(a.startedAt||0));
    const tracks=[...active,...history].slice(0,500).map(t=>({...publish(t,state.tracks),...(t.owner?{owner:t.owner}:{}),...(t.subId?{subId:t.subId}:{})}));
    return {data:{deckVersion:'6.0',tracks,nowPlaying:publish(state.nowPlaying,state.tracks),preCue:publish(state.preCue,state.tracks),submissionsOpen:state.submissionsOpen !== false}};
  }
  // Listener view built from one GET /queue body: now playing, up next (pre-cue first), full played list.
  function publicView(data) {
    const tracks = Array.isArray(data?.tracks) ? data.tracks.filter(t => t && typeof t === 'object' && typeof t.songUuid === 'string') : [];
    const nowPlaying = data?.nowPlaying && typeof data.nowPlaying.songUuid === 'string' ? data.nowPlaying : null;
    const played = tracks.filter(t => t.status === 'played').sort((a,b)=>(b.startedAt||0)-(a.startedAt||0));
    return {nowPlaying, upNext: queue({tracks, nowPlaying, preCue: data?.preCue || null}), played};
  }
  function channel() { try { return new BroadcastChannel(CHANNEL); } catch { return null; } }
  function read() { try { return JSON.parse(localStorage.getItem(KEY)||'null'); } catch { return null; } }
  function listen(fn) {
    const bc = channel();
    const consume = s => { if (s?.version === 6 && Array.isArray(s.upNext)) fn(s); };
    if (bc) bc.onmessage = e => consume(e.data);
    addEventListener('storage', e => { if (e.key === KEY) consume(read()); });
    consume(read()); return bc;
  }
  function startTicker(fn, ms) {
    const period = Math.max(50, Number(ms) || 500);
    let worker = null, blobUrl = '', revoked = false;
    if (typeof Worker === 'function' && typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        blobUrl = URL.createObjectURL(new Blob(['setInterval(function(){postMessage(Date.now())},' + period + ')'], { type: 'text/javascript' }));
        worker = new Worker(blobUrl);
        const releaseUrl = () => { if (!revoked) { revoked = true; try { URL.revokeObjectURL(blobUrl); } catch {} } };
        worker.onmessage = () => { releaseUrl(); fn(); };
        worker.onerror = () => { releaseUrl(); };
        return { kind: 'worker', stop() { try { worker.terminate(); } catch {} releaseUrl(); } };
      } catch {
        if (blobUrl && !revoked) { revoked = true; try { URL.revokeObjectURL(blobUrl); } catch {} }
      }
    }
    const id = setInterval(fn, period);
    return { kind: 'interval', stop() { clearInterval(id); } };
  }
  function workerBase() {
    const val = new URLSearchParams(location.search).get('worker');
    try { const u = new URL(val || DEFAULT_WORKER); if (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost','127.0.0.1'].includes(u.hostname))) return u.origin + u.pathname.replace(/\/$/,''); } catch {}
    return DEFAULT_WORKER;
  }
  // `shared` is for the public playlist poll: no forced no-cache request headers, so Cloudflare's edge
  // (and the browser, for 10 s) may answer GET /queue without waking the Worker.
  async function request(base,path,key,body,shared) {
    if (rehearsal && (key || body !== undefined)) throw Error('Rehearsal cannot publish');
    const controller = new AbortController(), timer = setTimeout(()=>controller.abort(),10000);
    try {
      const headers = {}; if (key) headers['X-AIU-Host-Key']=key;
      if (body !== undefined) headers['Content-Type']='application/json';
      const r = await fetch(base+path,{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body),cache:shared&&body===undefined&&!key?'default':'no-store',signal:controller.signal});
      const data = await r.json(); if (!r.ok || data.ok===false) throw Error(data.error || 'HTTP '+r.status); return data;
    } finally { clearTimeout(timer); }
  }
  const api={rehearsal,CHANNEL,KEY,DEFAULT_WORKER,uuid,project,queue,snapshot,workerPayload,publicView,channel,read,listen,startTicker,workerBase,request,songLink,cover,url,sc,scShort,parseSoundCloud,soundCloudUrl,soundCloudSlug};
  if(typeof module==='object'&&module.exports)module.exports=api;
  root.AiuBroadcast=api;
})(typeof globalThis!=='undefined'?globalThis:this);
