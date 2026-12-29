/* Local browser integration: intercept all provider traffic. No live queue writes or copyrighted audio. */
const {chromium}=require('playwright'), assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME||'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
 try {
 const base='http://127.0.0.1:8766/aiu-dj-player/', ctx=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:'block'});
 const errors=[];ctx.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222',c='33333333-3333-4333-8333-333333333333';
 let saved=null,acks=[],withdrawn=[],inbox=[{id:'sub:test',songUuid:c,title:'Guest track',artist:'Guest',owner:'guest',submittedBy:'Guest'}];
 await ctx.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url());if(u.hostname==='127.0.0.1')return route.continue();
  if(u.hostname.endsWith('workers.dev')){
   let data={ok:true}; const id=u.searchParams.get('url')?.split('/').pop();
   if(u.pathname==='/resolve')data=u.searchParams.get('url')?.includes('/playlist/')?{ok:false,error:'playlist'}:{ok:true,songUuid:id,title:'Track '+id?.slice(0,4),artist:'Artist',durationSeconds:90};
   if(u.pathname==='/queue'&&req.method()==='POST'){saved=req.postDataJSON().data;data={ok:true,updatedAt:1}}
   if(u.pathname==='/queue'&&req.method()==='GET')data={ok:true,data:saved,updatedAt:1};
   if(u.pathname==='/inbox')data={ok:true,items:inbox,withdrawn};
   if(u.pathname==='/inbox/ack'){const ids=req.postDataJSON().ids;acks.push(...ids);inbox=inbox.filter(i=>!ids.includes(i.id));}
   if(u.pathname==='/playlist')data={ok:true,updatedAt:1,nowPlaying:saved?.nowPlaying,upNext:saved?.tracks.filter(t=>t.status==='queued')||[],recent:saved?.tracks.filter(t=>t.status==='played')||[]};
   return route.fulfill({status:200,json:data,headers:{'access-control-allow-origin':'*','access-control-allow-headers':'*'}});
  }
  if(u.hostname.includes('youtube.com'))return route.fulfill({contentType:'text/html',body:'<script>window.commands=[];addEventListener("message",e=>{commands.push(e.data)})</script>'});
  return route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><p>Provider fixture (test only)</p>'});
 });
 const p=await ctx.newPage();await p.goto(base);await p.waitForFunction(()=>!!window.__aiuDeck);const state=()=>p.evaluate(()=>window.__aiuDeck.getState());
 await p.locator('#inputSunoUrl').fill('Pending title - @Artist\nhttps://suno.com/song/'+a+'\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ\nhttps://suno.com/song/'+b);
 await p.locator('#btnFetchAndSubmit').click();await p.waitForFunction(()=>window.__aiuDeck.getState().tracks.length===4);
 const st=await state();assert.equal(st.preCue.songUuid,a);assert.equal(st.tracks[0].trackType,'placeholder');
 const ph=p.locator('.playlist-row').filter({hasText:'Pending title'}).first();const input=ph.getByRole('textbox',{name:/Track URL/});await input.fill('https://suno.com/song/44444444-4444-4444-8444-444444444444');await input.press('Tab');
 await p.waitForFunction(()=>window.__aiuDeck.getState().tracks[0].trackType==='suno');
 await p.locator('#inputSunoUrl').fill('https://suno.com/playlist/55555555-5555-4555-8555-555555555555');await p.locator('#btnFetchAndSubmit').click();await p.waitForFunction(()=>!document.querySelector('#btnFetchAndSubmit').disabled);assert.match(await p.locator('#inputSunoUrl').inputValue(),/playlist/);
 await p.locator('#btnAdvanceNext').click();await p.waitForFunction(()=>document.querySelector('#sunoEmbedFrame').src.includes('11111111'));
 const popup=ctx.waitForEvent('page');await p.locator('#v6OpenStage').click();const stage=await popup;await stage.waitForLoadState();await stage.waitForFunction(()=>document.querySelector('#stageTitle').textContent!=='No track loaded');assert.equal(await stage.locator('button,input,textarea,audio,iframe').count(),0);
 await p.locator('#v6Title').fill('Live title override');await p.locator('#v6Lyrics').fill('Line one\nLine two\nLine three');await p.locator('#v6Apply').click();await stage.waitForFunction(()=>document.querySelector('#stageTitle').textContent==='Live title override');assert.match(await stage.locator('#stageLyrics').textContent(),/Line two/);
 await p.locator('#v6Key').fill('test-host-key');await p.locator('#v6Connect').click();await p.waitForFunction(()=>document.querySelector('#v6InboxList').textContent.includes('Guest track'));
 await p.locator('#v6InboxList').getByRole('button',{name:'Play Next'}).click();await p.waitForFunction(()=>window.__aiuDeck.getState().preCue.songUuid==='33333333-3333-4333-8333-333333333333');await p.waitForFunction(()=>document.querySelector('#v6InboxList').textContent.includes('No pending'));assert.deepEqual(acks,['sub:test']);assert.ok(saved.tracks.some(t=>t.owner==='guest'));assert.ok(!JSON.stringify(saved).includes('Line one'));assert.ok(!JSON.stringify(saved).includes('test-host-key'));
 const listener=await ctx.newPage();await listener.goto(base+'playlist.html');await listener.waitForFunction(()=>document.querySelector('#publicNow').textContent.includes('Live title override'));assert.ok(await listener.getByRole('link',{name:'Open in Suno'}).count());
 const yt=p.locator('.playlist-row').filter({hasText:'YouTube'}).first();await yt.getByRole('button',{name:'Play Now'}).click();await p.waitForFunction(()=>document.querySelector('#youtubeEmbedFrame').src.includes('enablejsapi=1'));assert.equal(await p.locator('#sunoEmbedFrame').getAttribute('src'),'about:blank');
 await p.locator('#btnPauseResume').click();await p.frameLocator('#youtubeEmbedFrame').locator('html').waitFor();const frame=p.frames().find(f=>f.url().includes('youtube.com/embed/'));await frame.waitForFunction(()=>window.commands?.some(x=>x.includes('pauseVideo')));
 await p.locator('#btnStopBroadcast').click();await p.waitForFunction(()=>document.querySelector('#youtubeEmbedFrame').getAttribute('src')==='about:blank');
 await stage.waitForFunction(()=>document.querySelector('#stageTitle').textContent==='No track loaded');
 assert.deepEqual(errors,[]);
 await p.screenshot({path:'/tmp/aiu-host-v6.png',fullPage:true});await stage.setViewportSize({width:1280,height:720});await stage.screenshot({path:'/tmp/aiu-stage-v6.png'});
 console.log('PASS: placeholders, Worker rejection retention, Suno mount, stage sync, private lyrics, inbox publish-before-ack, public setlist, YouTube pause/stop, no page errors');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
