import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import vm from 'node:vm';
const require=createRequire(import.meta.url), B=require('../broadcast-v6.js'), Slots=require('../deck-slots.js');
const a={id:'a',songUuid:'11111111-1111-4111-8111-111111111111',status:'playing',title:'First',artist:'Artist',lyrics:'private host override'};
const b={id:'b',songUuid:'yt-abcdefghijk',trackType:'youtube',status:'queued',title:'Second',artist:'B'};
const c={id:'c',songUuid:'placeholder-c',trackType:'placeholder',status:'queued',title:'Pending',artist:'C'};
const d={id:'d',songUuid:'22222222-2222-4222-8222-222222222222',status:'queued',title:'Guest',owner:'guest',subId:'sub:123',blurb:'private request'};
const state=()=>({nowPlaying:{...a},preCue:{...d},tracks:[{...a},{...c},{...b},{...d}],submissionsOpen:true});
test('stage snapshot prioritizes the armed cue, shows placeholders and never contains private request data',()=>{
 const st=state(),result=B.snapshot(st,{seconds:3,running:true},{text:a.lyrics,pace:20,offset:0});
 assert.equal(result.version,6);assert.deepEqual(result.upNext.map(t=>t.id),['d','c','b']);assert.equal(result.nowPlaying.title,'First');
 assert.ok(!JSON.stringify(result).includes('private request'));assert.ok(!JSON.stringify(result).includes('sub:123'));assert.equal(result.lyrics.text,a.lyrics);
});
test('public queue preserves owner linkage for withdrawal but never exports host lyrics, private blurb or credentials',()=>{
 const st=state(),out=B.workerPayload(st);assert.equal(out.data.deckVersion,'6.0');assert.equal(out.data.tracks.find(t=>t.id==='d').owner,'guest');assert.equal(out.data.tracks.find(t=>t.id==='d').subId,'sub:123');
 assert.doesNotMatch(JSON.stringify(out),/private host override|private request|hostKey/);
});
test('title cards follow the deck rules (cue-able, silent) and never get a link or cover on stage or in public',()=>{
 const st={tracks:[{...c},{...b}],nowPlaying:null,preCue:null,submissionsOpen:true};Slots.seal(st);
 assert.equal(st.preCue.id,'c');assert.deepEqual(Slots.remainingPlaylist(st).map(t=>t.id),['b']);
 const snap=B.snapshot(st,{seconds:0,running:false},{text:'',pace:20,offset:0});
 assert.deepEqual(snap.upNext.map(t=>[t.id,t.originalUrl,t.coverUrl]),[['c','',''],['b','https://www.youtube.com/watch?v=abcdefghijk','https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg']]);
 const pub=B.workerPayload(st).data;assert.equal(pub.preCue.originalUrl,'');assert.equal(pub.tracks.find(t=>t.id==='c').title,'Pending');
});
test('a local file is published as "Local audio" unless the host typed a title',()=>{
 const file={id:'f',songUuid:'file-f',trackType:'file',status:'queued',title:'my private demo FINAL v3.wav',artist:'Local Audio',fileName:'my private demo FINAL v3.wav'};
 const named={...file,id:'g',songUuid:'file-g',title:'Opening Theme',hostOverride:true};
 const st={tracks:[{...file,status:'playing'},named],nowPlaying:{...file},preCue:{...named},submissionsOpen:true};
 const out=B.workerPayload(st),raw=JSON.stringify(out);
 assert.doesNotMatch(raw,/private demo|\.wav|fileName|blob:/);assert.equal(out.data.nowPlaying.title,'Local audio');assert.equal(out.data.tracks[0].title,'Local audio');
 assert.equal(out.data.tracks[1].title,'Opening Theme');assert.equal(out.data.preCue.title,'Opening Theme');
 assert.equal(B.snapshot(st,{},{}).nowPlaying.title,file.title,'the local stage window still shows the real title');
});
test('listener view is built from one /queue body: now playing, pre-cue first, full played list newest first',()=>{
 const st=state();st.tracks.push(...Array.from({length:25},(_,i)=>({...a,id:'p'+i,status:'played',startedAt:i})));
 const view=B.publicView(JSON.parse(JSON.stringify(B.workerPayload(st).data)));
 assert.equal(view.nowPlaying.id,'a');assert.deepEqual(view.upNext.map(t=>t.id),['d','c','b']);
 assert.equal(view.played.length,25);assert.deepEqual(view.played.slice(0,2).map(t=>t.id),['p24','p23']);
 for(const empty of [null,undefined,{},{tracks:'x'},{tracks:[null,{id:1}],nowPlaying:{}}]){const v=B.publicView(empty);assert.equal(v.nowPlaying,null);assert.deepEqual(v.upNext,[]);assert.deepEqual(v.played,[]);}
 const js=readFileSync(new URL('../playlist.js',import.meta.url),'utf8');assert.equal(js.match(/B\.request\(/g).length,1);assert.match(js,/B\.request\(B\.workerBase\(\), '\/queue', '', undefined, true\)/);
 assert.match(readFileSync(new URL('../broadcast-v6.js',import.meta.url),'utf8'),/cache:shared&&body===undefined&&!key\?'default':'no-store'/,'only the keyless public poll may be served from cache');assert.match(js,/document\.hidden/);
});
test('host deck carries no stage-overlay remnants and the v6 stylesheet does not restyle the deck theme',()=>{
 const f=n=>readFileSync(new URL('../'+n,import.meta.url),'utf8');
 assert.doesNotMatch(f('index.html'),/btnStageOverlay|stageOverlayBar|setStageOverlay|btnExitOverlay|btnToggleRail|stage-overlay/);
 const css=f('broadcast.css');assert.doesNotMatch(css,/backdrop-filter|kintsugi|hw-btn|deck-brand|deck-header\{|deck-obsidian/);
 for(const page of ['stage.html','playlist.html'])assert.match(f(page),/<body class="broadcast-page/);
 assert.doesNotMatch(f('index.html'),/<body class="[^"]*broadcast-page/);
});
test('public direct links are allowlisted and not created for placeholders or local files',()=>{
 assert.equal(B.songLink(a),'https://suno.com/song/'+a.songUuid);assert.equal(B.songLink(b),'https://www.youtube.com/watch?v=abcdefghijk');assert.equal(B.songLink(c),'');assert.equal(B.songLink({songUuid:'file-a'}),'');assert.equal(B.url('javascript:alert(1)'),'');assert.equal(B.url('https://user:pass@example.com/a'),'');
});
test('publishing cap preserves active tracks before history',()=>{
 const st=state();st.tracks.unshift(...Array.from({length:600},(_,i)=>({...a,id:'old'+i,status:'played',startedAt:i})));const tracks=B.workerPayload(st).data.tracks;assert.equal(tracks.length,500);assert.deepEqual(tracks.slice(0,4).map(t=>t.id),['a','c','b','d']);
});
test('stage 16:9 view has no host controls or audio elements, mounts muted #stageYoutubeFrame idle at about:blank, and service worker assets are complete',()=>{
 const f=n=>readFileSync(new URL('../'+n,import.meta.url),'utf8');const html=f('stage.html');assert.doesNotMatch(html,/<(?:button|input|textarea|audio|form)\b/i);assert.match(html,/id="stageYoutubeWrap"[^>]*hidden/);assert.match(html,/id="stageYoutubeFrame"[^>]*src="about:blank"/);assert.match(f('stage.js'),/autoplay=1&mute=1&controls=0&rel=0&playsinline=1&enablejsapi=1&start=/);assert.match(f('broadcast.css'),/177\.7778vh/);assert.match(f('broadcast-v6.js'),/aiu_broadcast_v6/);
 for(const file of ['stage.html','playlist.html','broadcast.css','broadcast-v6.js','stage.js','playlist.js'])assert.ok(f('sw.js').includes("'./"+file+"'"));
 for(const page of ['index.html','stage.html','playlist.html']){for(const m of f(page).matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)){if(m[1].trim())new vm.Script(m[1]);}}
 for(const file of ['broadcast-v6.js','stage.js','playlist.js','sw.js'])new vm.Script(f(file));
});
test('stage snapshot carries stageVideo flag (default true) and startTicker runs 500ms ticks cleanly',async()=>{
 const st=state();
 assert.equal(B.snapshot(st,{seconds:1,running:true},{text:'',pace:20,offset:0}).stageVideo,true);
 assert.equal(B.snapshot(st,{seconds:1,running:true},{text:'',pace:20,offset:0},{stageVideo:false}).stageVideo,false);
 let ticks=0;
 const t=B.startTicker(()=>{ticks++;},50);
 await new Promise(r=>setTimeout(r,140));
 t.stop();
 assert.ok(ticks>=1,'ticker fired at least once');
});
test('SW activation evicts only prior AIU shell caches, never unrelated origin caches',async()=>{
 const handlers={},deleted=[];const code=readFileSync(new URL('../sw.js',import.meta.url),'utf8'); const keys=['aiu-deck-shell-v7','aiu-deck-shell-v8','aiu-deck-shell-v6-broadcast-1','aiu-deck-shell-v9','aiu-deck-shell-v10','aiu-deck-shell-v11','aiu-deck-shell-v12','aiu-deck-shell-v13','aiu-deck-shell-v14','aiu-deck-shell-v15','aiu-deck-shell-v16','aiu-deck-shell-v17','aiu-deck-shell-v18','aiu-deck-shell-v19','aiu-deck-shell-v20','unrelated-app','aiu-audio-data'];
 const context={self:{location:{origin:'https://example.test'},addEventListener:(event,fn)=>handlers[event]=fn,clients:{claim:()=>Promise.resolve()}},caches:{keys:async()=>keys,delete:async key=>deleted.push(key)},URL,Promise};vm.runInNewContext(code,context);
 let wait;handlers.activate({waitUntil:p=>wait=p});await wait;assert.deepEqual(deleted,['aiu-deck-shell-v7','aiu-deck-shell-v8','aiu-deck-shell-v6-broadcast-1','aiu-deck-shell-v9','aiu-deck-shell-v10','aiu-deck-shell-v11','aiu-deck-shell-v12','aiu-deck-shell-v13','aiu-deck-shell-v14','aiu-deck-shell-v15', 'aiu-deck-shell-v16', 'aiu-deck-shell-v17', 'aiu-deck-shell-v18', 'aiu-deck-shell-v19']);
});
test('v6.0.2: stage.css locks fixed column tracks + contain:layout style + zero transitions on stage-info, and stage.js preserves unchanged text DOM nodes',()=>{
 const css=readFileSync(new URL('../broadcast.css',import.meta.url),'utf8');
 const js=readFileSync(new URL('../stage.js',import.meta.url),'utf8');
 assert.doesNotMatch(css,/\.stage-main[^{]*\{[^}]*grid-template-columns:35%/,'35%/48% stage-main column shift removed');
 assert.match(css,/\.stage-main,\.stage-main\.has-video\{[^}]*grid-template-columns:48% minmax\(0,1fr\)/);
 assert.match(css,/\.stage-info\{[^}]*contain:layout style[^}]*transition:none[^}]*transform:none/);
 assert.match(css,/\.stage-info \*\{transition:none!important;animation:none!important;transform:none!important\}/);
 assert.match(js,/function setText\(el, val\)/);
 assert.match(js,/el\.firstChild\.nodeValue === str/);
});
test('stage text colours read from broadcast.css exceed 7:1 on their backgrounds',()=>{
 const css=readFileSync(new URL('../broadcast.css',import.meta.url),'utf8');
 const lum=h=>{const vals=h.match(/../g).map(x=>parseInt(x,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return vals[0]*.2126+vals[1]*.7152+vals[2]*.0722;};
 const ratio=(x,y)=>{const p=lum(x),q=lum(y);return (Math.max(p,q)+.05)/(Math.min(p,q)+.05);};
 const v=name=>css.match(new RegExp('--b-'+name+':#([0-9a-f]{6})'))[1];
 const rule=sel=>css.match(new RegExp('^'+sel.replace(/[.]/g,'\\.')+'\\{([^}]*)\\}','m'))[1];
 const hex=(decl,prop)=>decl.match(new RegExp('(?:^|;)'+prop+':#([0-9a-f]{6})'))[1];
 const canvas=hex(rule('.stage-canvas'),'background');
 assert.ok(ratio(v('fg'),canvas)>=7,'title on stage');
 assert.ok(ratio(hex(rule('.stage-lyrics'),'color'),canvas)>=7,'lyrics on stage');
 assert.ok(ratio(hex(rule('.stage-info .artist'),'color'),canvas)>=7,'artist on stage');
 assert.ok(ratio(v('fg'),v('panel'))>=7,'rail cards');assert.ok(ratio(v('muted'),v('panel'))>=7,'rail secondary text');
});
