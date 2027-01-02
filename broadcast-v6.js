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
  function url(raw) { try { const u = new URL(raw); return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''; } catch { return ''; } }
  function songLink(t) {
    const id = String(t?.songUuid || '');
    if (uuid.test(id)) return 'https://suno.com/song/' + id;
    if (short.test(id)) return 'https://suno.com/s/' + id.slice(6);
    if (yt.test(id)) return 'https://www.youtube.com/watch?v=' + id.slice(3);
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
  const api={rehearsal,CHANNEL,KEY,DEFAULT_WORKER,uuid,project,queue,snapshot,workerPayload,publicView,channel,read,listen,startTicker,workerBase,request,songLink,cover,url};
  if(typeof module==='object'&&module.exports)module.exports=api;
  root.AiuBroadcast=api;
})(typeof globalThis!=='undefined'?globalThis:this);
