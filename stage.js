'use strict';
const B = AiuBroadcast, $ = id => document.getElementById(id);
const art=$('stageArt'), ytWrap=$('stageYoutubeWrap'), ytFrame=$('stageYoutubeFrame'), stageMain=document.querySelector('.stage-main'), lyrics=$('stageLyrics'), rail=$('stageNext');
const YT_RE = /^yt-([a-z0-9_-]{11})$/i;
let snapshot=null, lastLyrics='', lastQueue='', lastArt='', lastTrack='', stageYtKey='', stageYtPaused=false, stageYtLastElapsed=0;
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
  if (ytWrap) ytWrap.hidden = true;
  if (art) art.hidden = false;
  if (stageMain) stageMain.classList.remove('has-video');
}
function syncStageYt(s) {
  const t = s.nowPlaying, clock = s.clock || {};
  const m = t && typeof t.songUuid === 'string' ? YT_RE.exec(t.songUuid) : null;
  const wantVideo = !!(m && s.stageVideo !== false && !clock.idle);
  if (!wantVideo) {
    unmountStageYt();
    return;
  }
  const vid = m[1], key = (t.id || vid) + ':' + vid;
  const elapsed = Math.max(0, (Number(clock.seconds) || 0) + (clock.running ? Math.max(0, Date.now() - s.issuedAt) / 1000 : 0));
  if (art) art.hidden = true;
  if (ytWrap) ytWrap.hidden = false;
  if (stageMain) stageMain.classList.add('has-video');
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
  snapshot=s;
  const t=s.nowPlaying, track=t?.id||'';
  $('stageTitle').textContent=t?.title||'No track loaded';
  $('stageArtist').textContent=t?.artist||'';
  const cover=B.cover(t); if (cover!==lastArt) {lastArt=cover;image(cover,art)}
  syncStageYt(s);
  const words=s.lyrics?.text?.trim()||'Instrumental';
  if(words!==lastLyrics||track!==lastTrack){lyrics.textContent=words;lastLyrics=words;lastTrack=track;lyrics.scrollTop=0}
  const next=s.upNext.slice(0,5), signature=JSON.stringify(next);
  if(signature!==lastQueue){lastQueue=signature;rail.replaceChildren(); for(const row of next){const item=document.createElement('article'), img=document.createElement('img'), text=document.createElement('div'), title=document.createElement('b'), artist=document.createElement('small');img.alt='';image(B.cover(row),img);title.textContent=row.title;artist.textContent=row.artist||'Link pending';text.append(title,artist);item.append(img,text);rail.append(item)}if(!next.length){let p=document.createElement('p');p.className='stage-empty';p.textContent='No tracks queued';rail.append(p)}}
  tick();
}
function tick(){
  if(snapshot && Date.now()-snapshot.issuedAt>=2500){
    const latest=B.read();
    if(latest && latest.version===6 && Array.isArray(latest.upNext) && latest.issuedAt>snapshot.issuedAt){render(latest);return;}
  }
  if(!snapshot)return;
  const clock=snapshot.clock||{}, fresh=Date.now()-snapshot.issuedAt<5000;
  $('stageStatus').textContent=!fresh?'HOST CONNECTION LOST':snapshot.nowPlaying?(clock.running?(clock.estimated?'ON AIR · TIMED':'NOW PLAYING'):'PAUSED / CUED'):'AWAITING HOST';
  if(!fresh||!snapshot.nowPlaying)return;
  const elapsed=Math.max(0,(clock.seconds||0)+(clock.running?(Date.now()-snapshot.issuedAt)/1000:0));
  const settings=snapshot.lyrics||{}, speed=Number(settings.pace)||0;
  // Pace is pixels per second at a 1280-wide stage, where lyric text is 16.14px. Scaling by the
  // rendered text size keeps the same reading speed in any window, including the portrait layout.
  const scale=(parseFloat(getComputedStyle(lyrics).fontSize)||16.14)/16.14;
  lyrics.scrollTop=Math.max(0,(elapsed+(Number(settings.offset)||0))*speed*scale);
}
B.listen(render);setInterval(tick,200);
if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
