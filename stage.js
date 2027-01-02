'use strict';
const B = AiuBroadcast, $ = id => document.getElementById(id);
const art=$('stageArt'), ytWrap=$('stageYoutubeWrap'), ytFrame=$('stageYoutubeFrame'), stageMain=document.querySelector('.stage-main'), statusEl=$('stageStatus'), titleEl=$('stageTitle'), artistEl=$('stageArtist'), lyrics=$('stageLyrics'), rail=$('stageNext');
const YT_RE = /^yt-([a-z0-9_-]{11})$/i;
const SC_RE = /^sc(?:short)?-/;
let snapshot=null, lastSnapshotSig='', lastLyrics='', hasRealLyrics=false, lyricFontPx=0, lastQueue='', lastArt='', lastTrack='', stageYtKey='', stageYtPaused=false, stageYtLastElapsed=0;
function setText(el, val) {
  if (!el) return false;
  const str = String(val == null ? '' : val);
  if (el.childNodes.length === 1 && el.firstChild.nodeType === 3) {
    if (el.firstChild.nodeValue === str) return false;
    el.firstChild.nodeValue = str;
    return true;
  }
  if (el.textContent === str) return false;
  el.textContent = str;
  return true;
}
if (typeof addEventListener === 'function') addEventListener('resize', () => { lyricFontPx = 0; });
function image(src, target) { target.onerror=()=>{if(target.src.includes('/image_large_')){target.src=target.src.replace('/image_large_','/image_');return;}target.onerror=null;target.src='icons/icon-512.png'};target.src=src||'icons/icon-512.png'; }
function stageYtSrc(vid, elapsed) {
  const start = Math.max(0, Math.floor(Number(elapsed) || 0));
  let src = 'https://www.youtube.com/embed/' + encodeURIComponent(vid) +
    '?autoplay=1&mute=1&controls=0&rel=0&playsinline=1&enablejsapi=1&start=' + start;
  if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) {
    src += '&origin=' + encodeURIComponent(location.origin);
  }
  return src;
}
function stageYtCmd(func, args) {
  if (!ytFrame || !ytFrame.contentWindow || ytFrame.getAttribute('src') === 'about:blank') return;
  try {
    ytFrame.contentWindow.postMessage(JSON.stringify({ event: 'command', func: func, args: args || [] }), 'https://www.youtube.com');
  } catch {}
}
function unmountStageYt() {
  if (stageYtKey || (ytFrame && ytFrame.getAttribute('src') !== 'about:blank')) {
    stageYtCmd('pauseVideo');
    if (ytFrame) ytFrame.src = 'about:blank';
  }
  stageYtKey = '';
  stageYtPaused = false;
  stageYtLastElapsed = 0;
  if (ytWrap && !ytWrap.hidden) ytWrap.hidden = true;
  if (art && art.hidden) art.hidden = false;
  if (stageMain && stageMain.classList.contains('has-video')) stageMain.classList.remove('has-video');
}
function syncStageYt(s) {
  const t = s.nowPlaying, clock = s.clock || {};
  const m = t && typeof t.songUuid === 'string' ? YT_RE.exec(t.songUuid) : null;
  // SoundCloud has no video: #stageYoutubeWrap stays hidden and #stageArt shows the track's cover.
  const soundcloud = !!(t && typeof t.songUuid === 'string' && SC_RE.test(t.songUuid));
  const wantVideo = !!(m && !soundcloud && s.stageVideo !== false && !clock.idle);
  if (!wantVideo) {
    unmountStageYt();
    return;
  }
  const vid = m[1], key = (t.id || vid) + ':' + vid;
  const elapsed = Math.max(0, (Number(clock.seconds) || 0) + (clock.running ? Math.max(0, Date.now() - s.issuedAt) / 1000 : 0));
  if (art && !art.hidden) art.hidden = true;
  if (ytWrap && ytWrap.hidden) ytWrap.hidden = false;
  if (stageMain && !stageMain.classList.contains('has-video')) stageMain.classList.add('has-video');
  if (key !== stageYtKey || !ytFrame || ytFrame.getAttribute('src') === 'about:blank') {
    stageYtKey = key;
    stageYtPaused = !clock.running;
    stageYtLastElapsed = elapsed;
    if (ytFrame) ytFrame.src = stageYtSrc(vid, elapsed);
    return;
  }
  if (!clock.running && !stageYtPaused) {
    stageYtPaused = true;
    stageYtCmd('pauseVideo');
  } else if (clock.running && stageYtPaused) {
    stageYtPaused = false;
    stageYtCmd('mute');
    stageYtCmd('playVideo');
  } else if (clock.running && stageYtLastElapsed - elapsed > 5) {
    stageYtCmd('seekTo', [Math.max(0, Math.floor(elapsed)), true]);
    stageYtCmd('mute');
    stageYtCmd('playVideo');
  }
  stageYtLastElapsed = elapsed;
}
if (ytFrame) {
  ytFrame.addEventListener('load', () => {
    if (!stageYtKey || ytFrame.getAttribute('src') === 'about:blank') return;
    try {
      ytFrame.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), 'https://www.youtube.com');
    } catch {}
    stageYtCmd('mute');
    if (stageYtPaused || (snapshot && snapshot.clock && !snapshot.clock.running)) {
      stageYtPaused = true;
      stageYtCmd('pauseVideo');
    }
  });
}
function render(s) {
  if(snapshot && s.issuedAt < snapshot.issuedAt) return;
  if(snapshot && s.clock?.idle && !snapshot.clock?.idle && s.hostId && snapshot.hostId && s.hostId !== snapshot.hostId && Date.now() - snapshot.issuedAt < 4500) return;
  const sig = JSON.stringify(s);
  if(sig === lastSnapshotSig) return;
  lastSnapshotSig = sig;
  snapshot=s;
  const t=s.nowPlaying, track=t?.id||'';
  const nextTitle=t?.title||'No track loaded';
  // Title size tier: written only when the title text itself changed, never per tick.
  if(setText(titleEl, nextTitle)){
    const len=nextTitle.trim().length;
    if(len<=28)delete titleEl.dataset.len;
    else titleEl.dataset.len=len<=48?'med':len<=84?'long':'xlong';
  }
  setText(artistEl, t?.artist||'');
  const cover=B.cover(t)||window.Rehearsal?.cover(t)||''; if (cover!==lastArt) {lastArt=cover;image(cover,art)}
  syncStageYt(s);
  const rawLyrics=s.lyrics?.text?.trim()||'', words=rawLyrics||'Instrumental';
  hasRealLyrics=rawLyrics.length>0;
  if(words!==lastLyrics||track!==lastTrack){setText(lyrics,words);lastLyrics=words;lastTrack=track;lyricFontPx=0;if(lyrics.scrollTop!==0)lyrics.scrollTop=0}
  const next=s.upNext.slice(0,5), signature=JSON.stringify(next);
  if(signature!==lastQueue){lastQueue=signature;rail.replaceChildren(); for(const row of next){const item=document.createElement('article'), img=document.createElement('img'), text=document.createElement('div'), title=document.createElement('b'), artist=document.createElement('small');img.alt='';image(B.cover(row)||window.Rehearsal?.cover(row),img);title.textContent=row.title;artist.textContent=row.artist||'Link pending';text.append(title,artist);item.append(img,text);rail.append(item)}if(!next.length){let p=document.createElement('p');p.className='stage-empty';p.textContent='No tracks queued';rail.append(p)}}
  tick();
}
function tick(){
  if(snapshot && Date.now()-snapshot.issuedAt>=2500){
    const latest=B.read();
    if(latest && latest.version===6 && Array.isArray(latest.upNext) && latest.issuedAt>snapshot.issuedAt){render(latest);return;}
  }
  if(!snapshot)return;
  const clock=snapshot.clock||{}, fresh=Date.now()-snapshot.issuedAt<5000;
  setText(statusEl, !fresh?'HOST CONNECTION LOST':B.rehearsal?'REHEARSAL':snapshot.nowPlaying?(clock.running?(clock.estimated?'ON AIR · TIMED':'NOW PLAYING'):'PAUSED / CUED'):'AWAITING HOST');
  if(!fresh||!snapshot.nowPlaying)return;
  const settings=snapshot.lyrics||{}, speed=Number(settings.pace)||0;
  // Auto-fit: the host sends [[seconds, ratio01], ...] cues spread over the track (or timed by AI).
  const cues=settings.auto!==false&&Array.isArray(settings.cues)&&settings.cues.length>=2?settings.cues:null;
  if(!hasRealLyrics||(!cues&&speed<=0)){if(lyrics.scrollTop!==0)lyrics.scrollTop=0;return;}
  const maxScroll=lyrics.scrollHeight-lyrics.clientHeight;
  if(maxScroll<=0){if(lyrics.scrollTop!==0)lyrics.scrollTop=0;return;}
  const elapsed=Math.max(0,(clock.seconds||0)+(clock.running?(Date.now()-snapshot.issuedAt)/1000:0));
  const at=elapsed+(Number(settings.offset)||0);
  let target;
  if(cues){
    target=cueRatio(cues,at)*maxScroll;
  }else{
    // Manual pace is pixels per second at a 1280-wide stage, where lyric text is 16.14px. Scaling by
    // the rendered text size keeps the reading speed in any window; the scale is capped at 1.15 so
    // a large stage does not race ahead.
    if(!lyricFontPx)lyricFontPx=parseFloat(getComputedStyle(lyrics).fontSize)||16.14;
    const scale=Math.min(1.15,lyricFontPx/16.14);
    target=at*speed*scale;
  }
  target=Math.min(maxScroll,Math.max(0,target));
  if(Math.abs(lyrics.scrollTop-target)>=0.5)lyrics.scrollTop=target;
}
// Scroll ratio (0..1) at `at` seconds: linear between cues, held before the first and after the last.
function cueRatio(cues,at){
  const n=cues.length, clamp=v=>Math.min(1,Math.max(0,Number(v)||0));
  if(at<=cues[0][0])return clamp(cues[0][1]);
  for(let i=1;i<n;i++){
    const a=cues[i-1], b=cues[i];
    if(at<=b[0]){const span=b[0]-a[0];return clamp(span>0?a[1]+(b[1]-a[1])*(at-a[0])/span:b[1]);}
  }
  return clamp(cues[n-1][1]);
}
B.listen(render);setInterval(tick,200);
if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
