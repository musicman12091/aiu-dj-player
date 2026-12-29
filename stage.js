'use strict';
const B = AiuBroadcast, $ = id => document.getElementById(id);
const art=$('stageArt'), lyrics=$('stageLyrics'), rail=$('stageNext');
let snapshot=null, lastLyrics='', lastQueue='', lastArt='', lastTrack='';
function image(src, target) { target.onerror=()=>{if(target.src.includes('/image_large_')){target.src=target.src.replace('/image_large_','/image_');return;}target.onerror=null;target.src='icons/icon-512.png'};target.src=src||'icons/icon-512.png'; }
function render(s) {
  if(snapshot && s.issuedAt < snapshot.issuedAt) return;
  snapshot=s;
  const t=s.nowPlaying, track=t?.id||'';
  $('stageTitle').textContent=t?.title||'No track loaded';
  $('stageArtist').textContent=t?.artist||'';
  const cover=B.cover(t); if (cover!==lastArt) {lastArt=cover;image(cover,art)}
  const words=s.lyrics?.text?.trim()||'Instrumental';
  if(words!==lastLyrics||track!==lastTrack){lyrics.textContent=words;lastLyrics=words;lastTrack=track;lyrics.scrollTop=0}
  const next=s.upNext.slice(0,5), signature=JSON.stringify(next);
  if(signature!==lastQueue){lastQueue=signature;rail.replaceChildren(); for(const row of next){const item=document.createElement('article'), img=document.createElement('img'), text=document.createElement('div'), title=document.createElement('b'), artist=document.createElement('small');img.alt='';image(B.cover(row),img);title.textContent=row.title;artist.textContent=row.artist||'Link pending';text.append(title,artist);item.append(img,text);rail.append(item)}if(!next.length){let p=document.createElement('p');p.className='stage-empty';p.textContent='No tracks queued';rail.append(p)}}
  tick();
}
function tick(){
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
