// Presentation layer for the 5d6f65c deck. All media elements stay in place.
(() => {
  const id = name => document.getElementById(name);
  const paths = {
    time:'M2 12a10 10 0 1 0 20 0 10 10 0 0 0-20 0M12 6v6l4 2',
    next:'M5 5l10 7-10 7zM18 5v14',
    stop:'M5 5h14v14H5z',
    link:'M9 15l6-6M8 9l-3 3a5 5 0 0 0 7 7l3-3M9 8l3-3a5 5 0 1 1 7 7l-3 3',
    reload:'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
    flag:'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0',
    dots:'M5 12h.1M12 12h.1M19 12h.1',
    mic:'M8 6a4 4 0 1 1 8 0v6a4 4 0 1 1-8 0zM4 11a8 8 0 1 0 16 0M12 19v3',
    queue:'M3 5h18M3 11h10M3 17h8M16 13l6 4-6 4z',
    inbox:'M6 4h12l4 10v6H2v-6zM2 14h6l2 3h4l2-3h6',
    party:'M3 5h10M3 11h7M3 17h5M17 17V4l5 2M17 17a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
    editor:'M4 4h16v16H4zM8 8h8M8 12h8M8 16h4',
    share:'M16 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0M16 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0M2 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0M8 11l8-4M8 13l8 4',
    stage:'M2 4h20v13H2zM12 17v4M7 21h10',
    deck:'M2 12h3l2-7 4 14 3-17 3 16 2-6h3',
    add:'M12 5v14M5 12h14',
    disc:'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0M5.5 12A6.5 6.5 0 0 1 12 5.5M18.5 12a6.5 6.5 0 0 1-6.5 6.5',
    upload:'M12 16V3M6 9l6-6 6 6M3 15v5h18v-5'
  };
  const icon = name => '<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="'+paths[name]+'"/></svg>';
  const player = id('nowPlayingSection'), desk = id('activePlaylistSection').parentElement;
  const header = document.querySelector('.deck-header-row');
  id('onAirPill').textContent='Standby';
  header.querySelector('.deck-brand-sub').textContent = 'AI: Underground';
  header.querySelector('.deck-brand-title').textContent = 'Afterparty';
  id('onAirPill').nextElementSibling.classList.add('release');
  id('onAirPill').nextElementSibling.textContent='v6.1.3';
  id('v6OpenStage').insertAdjacentHTML('afterbegin',icon('stage'));
  // Share > Remote Mode switches this tab to the zero-audio phone remote (?remote=1).
  id('btnRemoteMode').insertAdjacentHTML('afterbegin',icon('share'));
  if(document.documentElement.classList.contains('remote-mode'))document.title='Remote | PC Master';
  const strip=document.createElement('footer');
  strip.className='studio-status';
  strip.append(header.nextElementSibling,id('syncChip'),header.querySelector('.release'),id('btnReset'));
  document.body.append(strip);
  id('v6OpenStage').insertAdjacentHTML('beforebegin','<time class="tod" id="wallClock" aria-label="Local time"></time>');
  id('statusText').parentElement.classList.add('notices');
  player.insertAdjacentHTML('afterbegin','<div class="console-label">'+icon('deck')+'Program'+
    '<button type="button" id="goQueue">Queue</button></div>');
  player.querySelector('.console-label').append(id('onAirPill'));
  id('npCoverWrap').parentElement.parentElement.classList.add('song-info');
  id('iframePlaceholder').insertAdjacentHTML('afterbegin','<div class="lockup"><span>AI: UNDERGROUND</span><b>Afterparty</b></div>');
  id('embedWrap').after(player.querySelector('.transport'));
  player.querySelector('details').before(id('v6CueWrap'));
  const add = id('addTrackSection');
  add.insertAdjacentHTML('afterbegin','<div class="console-label">'+icon('add')+'Add tracks<small>Enter to add · Shift + Enter for a new line</small></div>');
  document.querySelector('.host-drop-hint').textContent='WAV  /  OGG  /  MP3';
  player.parentElement.append(add);
  desk.append(id('v6Side'));
  const panels = [...id('v6Side').querySelectorAll('section')];
  const tabs = [
    ['queue','Queue',id('activePlaylistSection')],
    ['party','Party playlist',id('partyPlaylistSection')],
    ['editor','Stage editor',panels[0]],
    ['inbox','Bot inbox',panels[2]],
    ['share','Share',panels[1]]
  ];
  const nav = document.createElement('nav');
  nav.className='work-nav';
  nav.setAttribute('aria-label','Host tools');
  header.insertBefore(nav,header.querySelector('.deck-header-actions'));
  id('activePlaylistSection').querySelector('h2').textContent='Active playlist';
  id('countQueued').parentElement.append(id('btnCopyList'));
  id('queueLabel').innerHTML=icon('time')+'Remaining';
  const btnIcon=(key,name,text)=>{const b=id(key);b.innerHTML=icon(name)+text;b.title=b.getAttribute('aria-label')||text;};
  btnIcon('btnAdvanceNext','next','Play next');
  btnIcon('btnStopBroadcast','stop','Stop');
  btnIcon('btnReloadCurrent','reload','');
  btnIcon('btnMarkFailed','flag','Failed');
  id('btnFetchAndSubmit').innerHTML=icon('add')+'Add tracks';
  id('inputSunoUrl').placeholder='Paste Suno, YouTube, Discord or Title - @Artist';
  id('btnChooseAudio').innerHTML=icon('upload')+'Choose audio';
  id('btnChooseAudio').title='Select or drop WAV, OGG or MP3 files';
  id('inputArtistName').placeholder='Optional @requester or note';
  id('addLinkForm').append(id('hostDropZone'));
  id('preCueSlot').insertAdjacentHTML('beforeend','<button type="button" id="openLink">'+icon('link')+'Add link</button>');
  id('openLink').onclick=()=>{
    const open=id('cueLink').classList.toggle('show-link');
    if(open)id('cueLink').querySelector('input')?.focus();
  };
  id('historyDrawer').querySelector('summary').lastElementChild.textContent='History ⌄';
  const hero=id('iframePlaceholder');
  hero.insertAdjacentHTML('afterbegin','<div class="picture-label"><i></i>Now playing</div>');
  id('titleCard').querySelector('p').textContent='Title card';
  id('btnCopyChatLink').insertAdjacentHTML('afterbegin',icon('link'));
  const clockFormat=new Intl.DateTimeFormat('en-GB',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  for (const [key,label,...sections] of tabs) {
    const button = document.createElement('button');
    button.type='button';
    button.innerHTML=icon(key)+'<span>'+label+'</span>';
    button.dataset.view=key;
    for (const panel of sections) {
      if(!panel.id) panel.id='view-'+key;
    }
    button.setAttribute('aria-controls',sections.map(el=>el.id).join(' '));
    button.onclick=()=>{
      select(key);
      if(innerWidth<960)desk.scrollIntoView({block:'start'});
    };
    nav.append(button);
  }
  function select(key){
    tabs.forEach(([name,,...sections],index)=>{
      nav.children[index].setAttribute('aria-pressed',String(name===key));
      sections.forEach(p=>p.classList.toggle('offscreen-tool',name!==key));
    });
    id('v6Side').classList.toggle('offscreen-tool',key==='queue'||key==='party');
  }
  select('queue');
  id('goQueue').onclick=()=>{select('queue');desk.scrollIntoView({block:'start'})};
  nav.insertAdjacentHTML('beforeend','<button id="goPlayer" type="button">'+icon('deck')+'Deck</button>');
  id('goPlayer').onclick=()=>window.scrollTo(0,0);
  function sync(){
    id('wallClock').textContent=clockFormat.format(new Date());
    const s=window.AiuBroadcast.read();
    const card=!id('titleCard').classList.contains('hidden');
    const phase=card?'Title card':!s?.nowPlaying?'Standby':s.clock?.running?'Playing':s.clock?.idle?'Cued':'Paused';
    const pill=id('onAirPill');
    if(pill.dataset.phase!==phase){
      pill.dataset.phase=phase;
      pill.textContent=phase;
      pill.setAttribute('aria-label','Deck status '+phase);
    }
    player.classList.toggle('idle',!card&&!window.__aiuDeck.getState().nowPlaying);
    id('cardTitle').classList.toggle('long-title',id('cardTitle').textContent.length>11);
    player.classList.toggle('has-card',card);
    const n=id('v6InboxList').querySelectorAll('.v6-inbox-row').length;
    const inbox=nav.querySelector('[data-view="inbox"]');
    if(n)inbox.dataset.count=n;else delete inbox.dataset.count;
  }
  // Keep editing available without permanently exposing every row's extra fields.
  function fold(container){
    for(const fields of container.querySelectorAll('.v6-inline')){
      if(fields.closest('details'))continue;
      const details=document.createElement('details');
      details.className='edit-row';
      details.innerHTML='<summary>Edit track</summary>';
      fields.before(details);
      details.append(fields);
    }
  }
  for(const el of [id('queueListContainer'),id('v6CueEdit')]){
    new MutationObserver(()=>fold(el)).observe(el,{childList:true});
    fold(el);
  }
  if (window.AiuBroadcast.rehearsal) {
    header.querySelector('.deck-brand-title').textContent = 'Rehearsal';
    id('view-share').querySelector('p.eyebrow').textContent = 'This set is temporary. Open the deck without ?rehearsal=1 to use your live queue.';
  }
  const queue=id('queueListContainer');
  const expanded=new Set();
  function shorten(){
    const state=window.__aiuDeck.getState();
    const tracks=new Map(state.tracks.map(t=>[t.id,t]));
    function artwork(el,track){
      const file=window.Rehearsal?.cover(track);
      el.style.backgroundImage=file?'url('+file+')':'';
      el.classList.toggle('sleeve',!!file);
    }
    artwork(id('preCueCoverWrap'),state.preCue);
    id('openLink').hidden=id('cueLink').classList.contains('hidden');
    for(const row of queue.querySelectorAll('.playlist-row:not(.compact)')){
      row.classList.add('compact');
      const track=tracks.get(row.dataset.trackId);
      const drag=row.querySelector('.v6-drag');
      if(!drag)continue;
      drag.textContent='⠿';
      drag.title='Drag to reorder';
      const info=drag.nextElementSibling;
      info.classList.add('row-info');
      artwork(info.querySelector('.cover-art'),track);
      const actions=row.querySelector('[data-action=remove]').parentElement;
      actions.classList.add('row-actions');
      actions.querySelector('[data-action=remove]').textContent='Remove';
      const form=row.querySelector('form');
      const upfront=document.createElement('div');
      upfront.className='row-tools';
      const link=document.createElement('button');
      link.type='button';
      link.className='row-link';
      link.innerHTML=form?icon('link')+'Add link':'Edit';
      const setOpen=(open,focus)=>{
        row.classList.toggle('show-tools',open);
        if(open)expanded.add(track.id);else expanded.delete(track.id);
        link.setAttribute('aria-expanded',String(open));
        const editor=row.querySelector('details.edit-row');
        if(editor)editor.open=open;
        if(open&&focus)row.querySelector('input')?.focus();
      };
      link.onclick=()=>setOpen(!row.classList.contains('show-tools'),true);
      upfront.append(link);
      info.after(upfront);
      setOpen(expanded.has(track.id)||!!form?.querySelector('input')?.value||row.contains(document.activeElement),false);
    }
  }
  new MutationObserver(shorten).observe(queue,{childList:true});
  window.addEventListener('DOMContentLoaded',()=>{
    new MutationObserver(sync).observe(id('titleCard'),{attributes:true,attributeFilter:['class']});
    window.Rehearsal?.start();
    shorten();sync();setInterval(sync,1000);
  });
})();
