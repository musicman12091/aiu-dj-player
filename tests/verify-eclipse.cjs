// Serve the repo with tests/static-server.mjs. No upstream traffic or credentials.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = 'http://127.0.0.1:' + (process.env.PORT || 8766) + '/aiu-dj-player/';
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ['--no-sandbox', '--disable-gpu'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    ctx.setDefaultTimeout(5000);
    const requests = [], errors = [];
    ctx.on('page', p => p.on('pageerror', error => errors.push(error.message)));
    await ctx.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(base)) return route.continue();
      requests.push(url);
      return route.abort();
    });
    const live = await ctx.newPage();
    for (const query of ['?set=rehearsal','?rehearsal=0','?rehearsal=true','?rehearsal=1&rehearsal=0','']) {
      await live.goto(base + query);
      assert.deepEqual(await live.evaluate(() => [
        AiuBroadcast.CHANNEL, !!window.Rehearsal, __aiuDeck.getState().tracks.length,
        document.querySelector('#v6Connect').disabled, document.querySelector('#v6LiveStatus').textContent.includes('disabled')
      ]), ['aiu_broadcast_v6',false,0,false,false]);
    }
    console.log('PASS default and alternate URLs use the production deck');
    await live.locator('#inputSunoUrl').fill('Alpha - @a\nBravo - @b\nCharlie - @c\nDelta - @d\nEcho - @e');
    await live.locator('#btnFetchAndSubmit').click();
    const rows = live.locator('#queueListContainer .playlist-row');
    for (const width of [1440,390,320]) {
      await live.setViewportSize({width, height:850});
      await live.evaluate(() => document.fonts.ready);
      assert.equal(await live.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'page fits '+width);
      for (const row of await rows.all()) {
        for (const action of ['swap-up-next','play-now','remove']) {
          const button = row.locator('[data-action='+action+']');
          assert.ok(await button.isVisible(), action+' visible at '+width);
          const box = await button.boundingBox();
          assert.ok(box.x >= 0 && box.x+box.width <= width+1, action+' fits '+width);
        }
      }
    }
    const press = (title, action) => rows.filter({hasText:title}).locator('[data-action='+action+']').click();
    await press('Delta','swap-up-next');
    assert.equal(await live.evaluate(() => __aiuDeck.getState().preCue.title),'Delta');
    await press('Charlie','play-now');
    assert.equal(await live.evaluate(() => __aiuDeck.getState().nowPlaying.title),'Charlie');
    await press('Echo','remove');
    assert.equal(await rows.filter({hasText:'Echo'}).count(),0);
    console.log('PASS one-click Up Next, Play Now and Remove, desktop and phone layouts');
    await live.setViewportSize({width:1440,height:900});
    const openStage = async (page, query) => {
      const popup = page.waitForEvent('popup');
      await page.locator('#v6OpenStage').click();
      const stage = await popup;
      await stage.waitForURL(base+'stage.html'+query);
      await stage.setViewportSize({width:1280,height:720});
      return stage;
    };
    const stage = await openStage(live,'');
    const checkStage = async (page, title) => {
      await page.waitForFunction(want => document.getElementById('stageTitle').textContent===want,title,{polling:100});
      const [first, width, duration] = await page.locator('.stage-main').evaluate(el => {
        const style = getComputedStyle(el);
        return [parseFloat(style.gridTemplateColumns), el.getBoundingClientRect().width, style.transitionDuration];
      });
      assert.ok(Math.abs(first - .48*width)<1);
      assert.equal(duration,'0s');
      return first;
    };
    const mediaWidth = await checkStage(stage,'Charlie');
    const persistent = page => page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([k])=>!k.startsWith('aiu_broadcast_v6'))));
    const before = await persistent(live);
    const practice = await ctx.newPage();
    await practice.goto(base+'?rehearsal=1');
    assert.deepEqual(await practice.evaluate(() => {
      const s = __aiuDeck.getState();
      return [AiuBroadcast.CHANNEL,s.tracks.length,s.tracks.every(t=>t.songUuid.startsWith('placeholder-')),s.nowPlaying?.title,document.querySelector('#v6Connect').disabled];
    }),['aiu_broadcast_v6_rehearsal',7,true,'Nine Eyes',true]);
    assert.match(await practice.locator('#v6LiveStatus').textContent(),/public publishing disabled/);
    assert.ok(await practice.evaluate(async () => {
      try { await AiuBroadcast.request(AiuBroadcast.DEFAULT_WORKER,'/queue','fixture',{}); }
      catch (err) { return /cannot publish/.test(err.message); }
    }));
    const rehearsalStage = await openStage(practice,'?rehearsal=1');
    assert.equal(await checkStage(rehearsalStage,'Nine Eyes'),mediaWidth);
    await practice.locator('#btnAdvanceNext').click();
    assert.equal(await checkStage(rehearsalStage,'Recollection'),mediaWidth);
    await rehearsalStage.waitForFunction(()=>document.querySelector('#stageArt').src.includes('/rehearsal/cover1.webp'),null,{polling:100});
    assert.equal(await checkStage(stage,'Charlie'),mediaWidth);
    assert.deepEqual(await persistent(live),before);
    await practice.goto(base);
    assert.equal(await practice.evaluate(()=>!!window.Rehearsal),false);
    assert.equal(await practice.locator('#v6Connect').isEnabled(),true);
    assert.equal(await practice.evaluate(()=>__aiuDeck.getState().tracks.some(t=>t.title==='Nine Eyes')),false);
    assert.deepEqual(errors,[]);
    assert.deepEqual(requests,[]);
    console.log('PASS seven silent cards, no publishing, isolated live and rehearsal stages, 48% with and without artwork');
  } finally { await browser.close(); }
})().catch(err => {console.error(err); process.exitCode=1;});
