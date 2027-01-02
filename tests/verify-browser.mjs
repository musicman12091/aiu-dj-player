#!/usr/bin/env node
// Seeded browser verification for the deck and submit.html (v4.3).
// Drives the box's local Google Chrome over the DevTools protocol on port 9343
// using Node's built-in WebSocket: no Playwright/Puppeteer install.
// All non-local network is intercepted: Suno embeds get a stub page, the Worker
// gets a mock, everything else gets an empty 204. Nothing reaches production:
// interception is enabled before the first navigation, and every outbound
// request the page starts is matched against what was intercepted (leak count).
// Run through tests/run-browser-verify.sh (server + 90s timeout + cleanup trap).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const argPort = process.argv.indexOf('--port');
const PORT = Number(argPort > -1 ? process.argv[argPort + 1] : 8765);
const ORIGIN = 'http://127.0.0.1:' + PORT;
const BASE = ORIGIN + '/aiu-dj-player/';
const DEBUG_PORT = 9343;
const CHROME = process.env.CHROME || 'google-chrome';
const T0 = Date.now();
const log = (...a) => console.log('[T+' + ((Date.now() - T0) / 1000).toFixed(1) + 's]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- results ----------
const results = [];
function check(group, name, pass, detail) {
  results.push({ group, name, pass: !!pass, detail: detail === undefined ? '' : detail });
  log((pass ? 'PASS ' : 'FAIL ') + group + ' · ' + name + (detail !== undefined ? ' · ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
}

// ---------- WCAG maths (shared with the in-page audit) ----------
function lum(rgb) {
  const c = rgb.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function ratio(a, b) { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// ---------- Chrome + CDP ----------
const profile = mkdtempSync(join(tmpdir(), 'djdeck-chrome-'));
const downloads = resolve(repo, 'scratch/downloads');
mkdirSync(downloads, { recursive: true });
for (const f of readdirSync(downloads)) rmSync(join(downloads, f), { force: true });
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--no-sandbox', '--mute-audio',
  '--disable-extensions', '--disable-component-extensions-with-background-pages',
  '--disable-features=site-per-process,IsolateOrigins,Translate,MediaRouter', '--disable-site-isolation-trials',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
  'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeErr = '';
chrome.stderr.on('data', (d) => { chromeErr += d; });

function shutdown(code) {
  try { chrome.kill('SIGKILL'); } catch (err) { /* ignore */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch (err) { /* ignore */ }
  process.exit(code);
}

async function wsUrl() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/version');
      const j = await r.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch (err) { /* not up yet */ }
    await sleep(100);
  }
  throw new Error('Chrome did not open port ' + DEBUG_PORT + ': ' + chromeErr.slice(0, 400));
}

class CDP {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.handlers = new Set(); }
  open() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(this.url);
      this.ws.onopen = () => res();
      this.ws.onerror = (e) => rej(new Error('ws error'));
      this.ws.onmessage = (e) => {
        const m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) p.rej(new Error(p.method + ': ' + m.error.message)); else p.res(m.result);
        } else for (const h of this.handlers) h(m);
      };
    });
  }
  send(method, params, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((res, rej) => this.pending.set(id, { res, rej, method }));
  }
  waitFor(pred, timeout, label) {
    return new Promise((res, rej) => {
      const h = (m) => { if (pred(m)) { this.handlers.delete(h); clearTimeout(t); res(m); } };
      const t = setTimeout(() => { this.handlers.delete(h); rej(new Error('timeout waiting for ' + (label || 'event'))); }, timeout || 10000);
      this.handlers.add(h);
    });
  }
}

let cdp, sid, hostTargetId;
const errors = [];          // console.error, uncaught exceptions, Log errors
const embedLoads = [];      // every Suno embed URL any frame requested
const workerCalls = [];     // mock Worker requests
const externalBlocked = []; // other third-party requests (answered 204)
const pausedIds = new Set(); // network ids of every request the interceptor answered or continued
const outbound = new Map();  // non-local http(s) requests the page started (Network domain)
let phase = 'boot';
// Mock Worker behaviour + the state a real Worker would hold.
const mockMode = { submit: 'ok', health: '3.4.1' };
const mockServer = { tracks: 0, inbox: 0, withdrawn: 0 };

const cors = [
  { name: 'Access-Control-Allow-Origin', value: '*' },
  { name: 'Access-Control-Allow-Headers', value: '*' },
  { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' }
];
const b64 = (s) => Buffer.from(s).toString('base64');

function mockWorker(url, method, postData) {
  const u = new URL(url);
  const J = (status, obj) => ({ status, body: JSON.stringify(obj) });
  if (method === 'OPTIONS') return { status: 204, body: '' };
  if (u.pathname === '/health') {
    const endpoints = ['/resolve?url=', '/stream?id=', '/queue', '/playlist', '/login', '/submit', '/unsubmit', '/inbox', '/account/reset'];
    return J(200, { ok: true, service: 'aiu-dj-worker', version: mockMode.health, endpoints: mockMode.health === '3.5.0' ? endpoints.concat(['/reset']) : endpoints });
  }
  if (u.pathname === '/queue' && method === 'GET') return J(200, { ok: true, data: null });
  if (u.pathname === '/queue') {
    let d = null;
    try { d = JSON.parse(postData || 'null'); } catch (err) { d = null; }
    if (d && d.data && Array.isArray(d.data.tracks)) mockServer.tracks = d.data.tracks.length;
    return J(200, { ok: true, updatedAt: Date.now() });
  }
  if (u.pathname === '/reset' && method === 'POST') {
    mockServer.tracks = 0; mockServer.inbox = 0; mockServer.withdrawn = 0;
    return J(200, { ok: true, updatedAt: Date.now(), inboxDeleted: 2, uploadsDeleted: 0 });
  }
  if (u.pathname === '/inbox' && method === 'GET') return J(200, { ok: true, items: [], withdrawn: [], marker: 0 });
  if (u.pathname === '/resolve' && method === 'GET') {
    const target = u.searchParams.get('url') || '';
    if (/hang|timeout/i.test(target)) {
      return { hang: true };
    }
    const um = target.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (um) {
      const id = um[0].toLowerCase();
      return J(200, {
        ok: true,
        songUuid: id,
        title: 'Resolved ' + id.slice(0, 8),
        artist: '@ResolvedArtist',
        durationSeconds: id.startsWith('88888888-') ? 1 : 185,
        coverUrl: 'https://cdn2.suno.ai/image_' + id + '.jpeg'
      });
    }
    if (/\/s\/([A-Za-z0-9_-]+)/.test(target)) {
      const code = target.match(/\/s\/([A-Za-z0-9_-]+)/)[1];
      if (code === 'ResolveFast1') {
        const id = '99999999-8888-4777-8666-555555555555';
        return J(200, {
          ok: true,
          songUuid: id,
          title: 'Short Resolved Track',
          artist: '@ShortArtist',
          durationSeconds: 142,
          coverUrl: 'https://cdn2.suno.ai/image_' + id + '.jpeg'
        });
      }
      return { status: 504, body: JSON.stringify({ ok: false, error: 'timeout' }) };
    }
    return J(400, { ok: false, error: 'not_a_song_link' });
  }
  if (u.pathname === '/playlist') {
    return J(200, { ok: true, submissionsOpen: true, inboxOpen: true, nowPlaying: null, upNext: [], recent: [], pendingCount: 0, pendingSongs: [], playedSongs: [] });
  }
  if (u.pathname === '/submit' && method === 'POST') {
    if (mockMode.submit === 'fail409') return J(409, { ok: false, error: 'already_in_queue', where: 'incoming', title: 'Mock Song' });
    if (mockMode.submit === 'fail500') return { status: 500, body: '<html>upstream exploded</html>' };
    if (mockMode.submit === 'failOdd') return J(400, { ok: false, error: 'weird_new_code' });
    return J(200, { ok: true, id: 'sub:mock1', songUuid: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', title: 'Mock Song', artist: '@Mock', durationSeconds: 120, name: 'Sam', owner: 'sam', newName: true });
  }
  return J(200, { ok: false, error: 'mock' });
}

async function onPaused(m) {
  const p = m.params;
  const url = p.request.url;
  const method = p.request.method;
  if (p.networkId) pausedIds.add(p.networkId);
  try {
    if (url.startsWith(ORIGIN) || !/^https?:/i.test(url)) {
      await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, m.sessionId);
    } else if (url.startsWith('https://www.youtube.com/oembed?')) {
      const title = url.includes('abcdefghijk') ? { title: 'oEmbed title' } : {};
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: cors, body: b64(JSON.stringify(title)) }, m.sessionId);
    } else if (/^https:\/\/suno\.com\/embed\//.test(url)) {
      embedLoads.push({ phase, url, at: Date.now() });
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: b64('<!doctype html><title>Suno embed stub</title><body style="margin:0;background:#111;color:#eee;font:12px sans-serif">stub embed</body>') }, m.sessionId);
    } else if (/^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\//.test(url)) {
      embedLoads.push({ phase, url, at: Date.now() });
      const ytStub = '<!doctype html><title>YouTube embed stub</title>' +
        '<body style="margin:0;background:#111;color:#eee;font:12px sans-serif">stub youtube' +
        '<script>' +
        'window.__ytCommands=[];' +
        'addEventListener("message",function(e){' +
        '  if(e.data==="aiu-get-commands"){parent.postMessage({type:"aiu-yt-commands",commands:window.__ytCommands.slice()},"*");return;}' +
        '  window.__ytCommands.push(typeof e.data==="string"?e.data:JSON.stringify(e.data));' +
        '  if(e.data==="aiu-test-ended"){parent.postMessage(JSON.stringify({event:"onStateChange",info:0}),"*");return;}' +
        '  var m=null;try{m=typeof e.data==="string"?JSON.parse(e.data):e.data;}catch(err){}' +
        '  if(m&&m.event==="listening"&&location.pathname.indexOf("ytdur000001")!==-1){' +
        '    parent.postMessage(JSON.stringify({event:"infoDelivery",info:{duration:2,currentTime:0.1,playerState:1}}),"*");' +
        '  }' +
        '});' +
        '</script></body>';
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: b64(ytStub) }, m.sessionId);
    } else if (/^https:\/\/(?:cdn2\.suno\.ai\/image_|i\.ytimg\.com\/vi\/)/.test(url)) {
      const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
        body: png1x1 }, m.sessionId);
    } else if (/workers\.dev/.test(url)) {
      workerCalls.push({ phase, method, url, headers: p.request.headers || {}, body: p.request.postData || null });
      const r = mockWorker(url, method, p.request.postData);
      if (r && r.hang) {
        // Hold open >8s so index.html's own 8s AbortController timeout aborts it cleanly (never hits network)
        setTimeout(() => {
          cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' }, m.sessionId).catch(() => {});
        }, 10000);
        return;
      }
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: r.status,
        responseHeaders: cors.concat([{ name: 'Content-Type', value: 'application/json' }]), body: b64(r.body) }, m.sessionId);
    } else {
      externalBlocked.push({ phase, method, url: url.slice(0, 120) });
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, responseHeaders: cors, body: '' }, m.sessionId);
    }
  } catch (err) { /* request went away (navigation) */ }
}

async function setupPage() {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  hostTargetId = targetId;
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  sid = sessionId;
  const s = (mth, prm) => cdp.send(mth, prm, sid);
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Log.enable');
  await s('Network.enable');
  await s('Network.setBypassServiceWorker', { bypass: true });
  await s('Network.setCacheDisabled', { cacheDisabled: true });
  await s('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  cdp.handlers.add((m) => {
    if (m.sessionId !== sid) return;
    if (m.method === 'Fetch.requestPaused') onPaused(m);
    else if (m.method === 'Network.requestWillBeSent') {
      const u = m.params.request.url;
      if (/^https?:/i.test(u) && !u.startsWith(ORIGIN)) outbound.set(m.params.requestId, { phase, method: m.params.request.method, url: u.slice(0, 120) });
    }
    else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) {
      errors.push({ phase, kind: 'console.' + m.params.type, text: m.params.args.map((a) => a.value !== undefined ? String(a.value) : a.description || '').join(' ').slice(0, 300) });
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push({ phase, kind: 'pageerror', text: ((d.exception && d.exception.description) || d.text || '').slice(0, 300) });
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      errors.push({ phase, kind: 'log.' + m.params.entry.source, text: (m.params.entry.text + ' ' + (m.params.entry.url || '')).slice(0, 300) });
    }
  });
}
const S = (mth, prm) => cdp.send(mth, prm, sid);

// Ask the stubbed YouTube frame to report ENDED. The frame may still be loading, so ping it
// until the deck reacts (or about two seconds pass).
async function ytFrameEnded(fromId) {
  for (let i = 0; i < 20; i++) {
    await evaluate('(() => { const f = document.getElementById("youtubeEmbedFrame"); if (f && f.contentWindow) f.contentWindow.postMessage("aiu-test-ended", "*"); return true; })()');
    await sleep(100);
    const st = await evaluate('({ np: (window.__aiuDeck.getState().nowPlaying || {}).id || null, ended: !!window.__aiuDeck.player.embedEnded })');
    if (fromId ? st.np !== fromId : st.ended) break;
  }
  await sleep(150);
}

async function evaluate(expr) {
  const r = await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) + ' :: ' + expr.slice(0, 120));
  return r.result.value;
}
async function navigate(url) {
  const loaded = cdp.waitFor((m) => m.sessionId === sid && m.method === 'Page.loadEventFired', 15000, 'load ' + url);
  await S('Page.navigate', { url });
  await loaded;
}
async function viewport(kind) {
  if (kind === 'mobile') {
    await S('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true });
    await S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } else {
    await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await S('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
}
// Real pointer input (fires pointerdown, so the deck sees a user gesture).
async function click(selector) {
  const box = await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()');
  if (!box || !box.w) throw new Error('not clickable: ' + selector);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await S('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
  await sleep(120);
}
async function until(expr, timeout) {
  const end = Date.now() + (timeout || 4000);
  while (Date.now() < end) {
    if (await evaluate(expr)) return true;
    await sleep(80);
  }
  return false;
}

// ---------- in-page probes ----------
const PROBES = String.raw`
window.__probe = {
  visible(el) {
    if (!el || !el.getClientRects().length) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    return true;
  },
  tagScan() {
    const re = /aiu|aui|ai:\s*underground/i;
    const hits = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (n.parentElement && this.visible(n.parentElement) && re.test(n.textContent)) hits.push('text: ' + n.textContent.trim().slice(0, 80));
    }
    for (const el of document.querySelectorAll('*')) {
      for (const a of ['title', 'aria-label', 'placeholder', 'alt', 'aria-description']) {
        const v = el.getAttribute(a);
        if (v && re.test(v)) hits.push(a + ': ' + v.slice(0, 80));
      }
      if ((el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) && re.test(el.value)) hits.push('value: ' + el.value);
    }
    if (re.test(document.title)) hits.push('title: ' + document.title);
    for (const m of document.querySelectorAll('meta[name], meta[property]')) {
      if (re.test(m.getAttribute('content') || '')) hits.push('meta ' + (m.getAttribute('name') || m.getAttribute('property')) + ': ' + m.getAttribute('content'));
    }
    return hits;
  },
  parse(c) {
    const m = /rgba?\(([^)]+)\)/.exec(c || '');
    if (!m) return [0, 0, 0, 0];
    const p = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  },
  over(top, under) { const a = top[3]; return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat([1]); },
  lum(rgb) {
    const c = rgb.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  },
  ratio(a, b) { const x = this.lum(a), y = this.lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); },
  bgOf(el) {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = this.parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let base = layers.length && layers[layers.length - 1][3] >= 1 ? layers.pop() : [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = this.over(layers[i], base);
    return base;
  },
  opacity(el) { let o = 1; for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; },
  contrast() {
    const out = { checked: 0, skippedDisabled: 0, min: 99, minAt: '', failures: [] };
    const seen = new Set();
    const consider = (el, fgCss, label) => {
      const bg = this.bgOf(el);
      let fg = this.parse(fgCss);
      fg = this.over(fg, bg);
      const op = this.opacity(el);
      if (op < 1) fg = this.over([fg[0], fg[1], fg[2], op], bg);
      const cs = getComputedStyle(el);
      const size = parseFloat(cs.fontSize);
      const bold = Number(cs.fontWeight) >= 700;
      const large = size >= 24 || (size >= 18.66 && bold);
      const need = large ? 3 : 4.5;
      const r = this.ratio(fg, bg);
      out.checked++;
      if (r < out.min) { out.min = r; out.minAt = label; }
      if (r < need) out.failures.push({ label, ratio: Math.round(r * 100) / 100, need, fg: fg.slice(0, 3).map(Math.round), bg: bg.slice(0, 3).map(Math.round) });
    };
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const el = n.parentElement;
      if (!el || !n.textContent.trim() || seen.has(el) || !this.visible(el)) continue;
      if (el.closest('script,style,noscript,option')) continue;
      seen.add(el);
      if (el.closest('button:disabled, [aria-disabled="true"]')) { out.skippedDisabled++; continue; }
      consider(el, getComputedStyle(el).color, el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + ' "' + n.textContent.trim().slice(0, 40) + '"');
    }
    for (const el of document.querySelectorAll('input[placeholder], textarea[placeholder]')) {
      if (!this.visible(el) || el.value) continue;
      consider(el, getComputedStyle(el, '::placeholder').color, 'placeholder#' + el.id);
    }
    out.min = Math.round(out.min * 100) / 100;
    return out;
  }
};
`;

const shotsDir = resolve(repo, 'scratch/shots');
mkdirSync(shotsDir, { recursive: true });
async function shot(name) {
  const r = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shotsDir, name + '.png'), Buffer.from(r.data, 'base64'));
}

async function installProbes() { await evaluate(PROBES + '; true'); }

// ---------- seed data ----------
const U = (n) => '1111111' + n + '-2222-4333-8444-55555555555' + n;
const T = (n, status, extra) => Object.assign({ id: 'trk_seed_' + n, songUuid: U(n), title: 'Seed Song ' + n, artist: '@Seed' + n, originalUrl: 'https://suno.com/song/' + U(n), status, titled: true, durationSeconds: 120, addedAt: Date.now() - 100000 + n }, extra || {});
function seedState() {
  const np = T(0, 'playing', { startedAt: Date.now() - 5000 });
  return {
    activeTab: 'queued',
    nowPlaying: { id: np.id, songUuid: np.songUuid, title: np.title, artist: np.artist, startedAt: np.startedAt, durationSeconds: 120 },
    preCue: null,
    submissionsOpen: true,
    tracks: [np, T(1, 'queued'), T(2, 'queued'), T(3, 'queued'), T(4, 'played', { startedAt: Date.now() - 900000 }), T(5, 'played', { startedAt: Date.now() - 800000 }), T(6, 'incoming'), T(7, 'failed')]
  };
}
const LEGACY = {
  aiu_a57_dj_spike_state_v1: JSON.stringify({ queue: [{ id: 'old1', url: 'https://suno.com/song/' + U(8) }], history: ['x'] }),
  aiu_suno_playback_deck: JSON.stringify({ playlist: [U(9)], played: [U(8)] }),
  aiu_guest_requests: JSON.stringify([{ id: 'req1', title: 'My request', at: Date.now() }]),
  aiu_submit_draft_v1: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ', title: 'draft', artist: '', note: '' })
};
const KEEP = { unrelated_app_key: 'keep-me', aiu_resolve_cache_v3: '{}', aiu_worker_url: 'https://aiu-dj-worker.musicman12091.workers.dev' };
const LIST_KEYS = ['aiu_a57_dj_deck_v2'].concat(Object.keys(LEGACY));

async function seed() {
  await navigate(BASE + '__seed');
  const data = Object.assign({}, LEGACY, KEEP, { aiu_a57_dj_deck_v2: JSON.stringify(seedState()) });
  await evaluate('(() => { localStorage.clear(); sessionStorage.clear(); const d = ' + JSON.stringify(data) + '; for (const k in d) localStorage.setItem(k, d[k]); return true; })()');
}
const stateExpr = '(() => { const s = window.__aiuDeck.getState(); return { tracks: s.tracks.length, np: s.nowPlaying && s.nowPlaying.id, cue: s.preCue && s.preCue.id, played: s.tracks.filter((t) => t.status === "played").map((t) => t.id), queued: s.tracks.filter((t) => t.status === "queued").map((t) => t.id), ended: !!window.__aiuDeck.player.embedEnded, endedReason: window.__aiuDeck.player.endedReason || null, src: document.getElementById("sunoEmbedFrame").getAttribute("src"), auto: window.__aiuDeck.autoNext() }; })()';
const keysExpr = '(() => { const o = {}; for (const k of ' + JSON.stringify(LIST_KEYS.concat(Object.keys(KEEP), ['aiu_auto_next_v2'])) + ') o[k] = localStorage.getItem(k); return o; })()';

// ---------- deck scenario ----------
async function deckScenario(vp) {
  const G = 'deck/' + vp;
  phase = G + '/load';
  await viewport(vp);
  await seed();
  const errBefore = errors.length;
  const embedsBefore = embedLoads.length;
  await navigate(BASE + 'index.html');
  await sleep(1200);
  await installProbes();

  // (d) no autoplay on load / refresh
  let st = await evaluate(stateExpr);
  const audios = await evaluate('[...document.querySelectorAll("audio")].map((a) => ({ paused: a.paused, loop: a.loop, autoplay: a.autoplay, src: a.getAttribute("src") }))');
  const frames = await evaluate('[...document.querySelectorAll("iframe")].map((f) => f.getAttribute("src"))');
  check(G, 'd1 no autoplay on load (iframes idle, no autoplay=1, audio paused, loop off)',
    frames.every((s) => s === 'about:blank' || !/autoplay=1/.test(s)) && embedLoads.slice(embedsBefore).every((e) => !/autoplay=1/.test(e.url)) && audios.every((a) => a.paused && !a.loop && !a.autoplay) && st.np === 'trk_seed_0',
    { frames, audios: audios.length, embedRequests: embedLoads.length - embedsBefore, nowPlaying: st.np, autoNext: st.auto });
  await navigate(BASE + 'index.html');
  await sleep(800);
  await installProbes();
  const framesAfterRefresh = await evaluate('[...document.querySelectorAll("iframe")].map((f) => f.getAttribute("src"))');
  check(G, 'd2 no autoplay after refresh', framesAfterRefresh.every((s) => !/autoplay=1/.test(s || '')) && embedLoads.slice(embedsBefore).every((e) => !/autoplay=1/.test(e.url)), framesAfterRefresh);
  check(G, 'd3 Auto-Next defaults OFF (Pause on End) and toggle is visible',
    (await evaluate('window.__aiuDeck.autoNext() === false && document.getElementById("btnAutoToggle").getAttribute("aria-pressed") === "false" && window.__probe.visible(document.getElementById("btnAutoToggle")) && localStorage.getItem("aiu_auto_next_v2") === null')));

  // (b) v5.0 broadcast header + (f) contrast on every tab
  const hdrCheck = await evaluate('(() => { const h1 = document.querySelector("header h1"); const sub = document.querySelector("header .deck-brand-sub"); const onAir = document.getElementById("onAirPill"); const pill = document.getElementById("btnCopyList"); return { h1: h1 && h1.textContent.trim(), sub: sub && sub.textContent.trim(), onAir: onAir && onAir.textContent.trim(), hasCopyList: !!pill }; })()');
  check(G, 'b Eclipse shows Afterparty + AI: Underground + deck status + Copy List',
    hdrCheck.h1 === 'Afterparty' && hdrCheck.sub === 'AI: Underground' && /^(Cued|Standby)$/.test(hdrCheck.onAir || '') && hdrCheck.hasCopyList, hdrCheck);
  const contrast = [];
  contrast.push(await evaluate('window.__probe.contrast()'));
  await evaluate('window.scrollTo(0, 0)');
  await shot('deck-' + vp + '-playlist');
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  for (const tab of ['#tabPlayed', '#tabFailed']) {
    await click(tab);
    contrast.push(await evaluate('window.__probe.contrast()'));
  }
  await evaluate('document.getElementById("historyDrawer").open = false; true');

  // (c) one unconfirmed Reset click keeps everything
  phase = G + '/reset-unconfirmed';
  const keysBefore = await evaluate(keysExpr);
  await click('#btnReset');
  const modalOpen = await evaluate('!document.getElementById("resetModal").classList.contains("hidden")');
  contrast.push(await evaluate('window.__probe.contrast()')); // modal open
  await shot('deck-' + vp + '-reset-dialog');
  st = await evaluate(stateExpr);
  const keysMid = await evaluate(keysExpr);
  check(G, 'c1 single Reset click only opens the confirm dialog; lists + legacy keys intact (stale v4 incoming dropped)',
    modalOpen && st.tracks === 7 && st.np === 'trk_seed_0' && LIST_KEYS.every((k) => keysMid[k] !== null && keysMid[k] === keysBefore[k]),
    { modalOpen, tracks: st.tracks, listKeysPresent: LIST_KEYS.filter((k) => keysMid[k] !== null).length + '/' + LIST_KEYS.length });
  await click('#btnResetCancel');
  await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  st = await evaluate(stateExpr);
  check(G, 'c2 Cancel closes the dialog without wiping', (await evaluate('document.getElementById("resetModal").classList.contains("hidden")')) && st.tracks === 7);

  // (d) Next works (real click), ended pauses by default
  phase = G + '/next';
  const e0 = embedLoads.length;
  await click('#btnAdvanceNext');
  await until('window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.id === "trk_seed_1"', 4000);
  st = await evaluate(stateExpr);
  check(G, 'd4 Next advances and requests playback (user gesture)',
    st.np === 'trk_seed_1' && /\/embed\/11111111-/.test(st.src) && /autoplay=1/.test(st.src) && st.played.includes('trk_seed_0') && st.cue === 'trk_seed_2',
    { np: st.np, src: st.src, cue: st.cue });

  // (d4a-d) early-cutoff hotfix: deferred Pre-cue frame, load re-anchor, End buffer, Pause = Hold
  const defer = await evaluate(`({ pre: document.getElementById('sunoPreCueFrame').getAttribute('src'), left: window.__aiuDeck.preCueDeferredUntil() - Date.now() })`);
  await until('window.__aiuDeck.player.embedLoadedAt > 0', 4000);
  const anchor = await evaluate(`(() => {
    const p = window.__aiuDeck.player, np = window.__aiuDeck.getState().nowPlaying, grace = window.__aiuDeck.embedGrace();
    const want = (from) => from + (np.durationSeconds + grace) * 1000 + (p.embedPauseMs || 0);
    const real = { loadedAt: p.embedLoadedAt, startedAt: np.startedAt, off: p.embedDeadline - want(Math.max(np.startedAt, p.embedLoadedAt)) };
    const at = Date.now() + 7000;
    const ok = window.__aiuDeck.testing.embedLoaded(at);
    const late = { ok, off: p.embedDeadline - want(at) };
    const again = window.__aiuDeck.testing.embedLoaded(at); // the same load moment twice adds nothing
    return { grace, dur: np.durationSeconds, real, late, againOff: p.embedDeadline - want(at), again };
  })()`);
  check(G, 'd4a Suno deadline counts from the frame load (load time is not subtracted); a later load moves it, a repeat does not',
    anchor.grace === 15 && anchor.real.loadedAt >= anchor.real.startedAt && Math.abs(anchor.real.off) <= 5 && anchor.late.ok === true && Math.abs(anchor.late.off) <= 5 && Math.abs(anchor.againOff) <= 5,
    anchor);
  const buffer = await evaluate(`(() => {
    const p = window.__aiuDeck.player, el = document.getElementById('v6EmbedGrace');
    const set = (v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
    const d0 = p.embedDeadline, shown = el.value;
    set('20'); const up = { by: p.embedDeadline - d0, grace: window.__aiuDeck.embedGrace(), key: localStorage.getItem('aiu_embed_grace_s_v1') };
    set('999'); const capped = { grace: window.__aiuDeck.embedGrace(), shown: el.value };
    set('15'); return { shown, up, capped, back: p.embedDeadline - d0, key: localStorage.getItem('aiu_embed_grace_s_v1'), inReset: window.__aiuDeck.resetKeys.includes('aiu_embed_grace_s_v1') };
  })()`);
  check(G, 'd4b End buffer (s) input: default 15, moves the running countdown, clamps to 0..60, saved under a key Reset keeps',
    buffer.shown === '15' && buffer.up.by === 5000 && buffer.up.grace === 20 && buffer.up.key === '20' && buffer.capped.grace === 60 && buffer.capped.shown === '60' && buffer.back === 0 && buffer.key === '15' && buffer.inReset === false,
    buffer);
  const holdSample = `(() => { const p = window.__aiuDeck.player, b = document.getElementById('btnPauseResume'); return { hold: !!p.embedHold, left: p.embedDeadline - Date.now(), paused: b.dataset.paused, label: b.textContent.trim(), holdBtn: document.getElementById('btnHold').textContent.trim(), running: null }; })()`;
  const h0 = await evaluate(holdSample);
  await click('#btnPauseResume');
  const h1 = await evaluate(holdSample);
  await sleep(1600);
  const h2 = await evaluate(holdSample);
  await click('#btnPauseResume');
  const h3 = await evaluate(holdSample);
  check(G, 'd4c Pause on a Suno song holds the end-of-song timer (button shows Resume, countdown frozen); Resume lets it run from where it was',
    !h0.hold && h0.paused !== '1' && h1.hold && h1.paused === '1' && h1.label === '▶ Resume' && h1.holdBtn === 'Resume' &&
    h2.hold && h2.left > h1.left - 700 && !h3.hold && h3.paused === '0' && h3.label === 'Ⅱ Pause' && h3.holdBtn === 'Hold' && Math.abs(h3.left - h1.left) <= 250,
    { h0, h1, h2, h3 });
  await until(`document.getElementById('sunoPreCueFrame').getAttribute('src') !== 'about:blank'`, 5000);
  const deferDone = await evaluate(`({ pre: document.getElementById('sunoPreCueFrame').getAttribute('src'), cue: window.__aiuDeck.getState().preCue.songUuid, left: window.__aiuDeck.preCueDeferredUntil() })`);
  check(G, 'd4d Pre-cue embed is blank for 4 s after the main Suno frame is mounted, then loads the next song',
    defer.pre === 'about:blank' && defer.left > 0 && defer.left <= 4000 && deferDone.pre === 'https://suno.com/embed/' + deferDone.cue && deferDone.left === 0,
    { defer, deferDone });
  const pauseExpired = await evaluate('window.__aiuDeck.testing.expireClock()');
  await sleep(1500);
  st = await evaluate(stateExpr);
  const autoplayAfterEnd = embedLoads.slice(e0).filter((e) => /autoplay=1/.test(e.url)).length;
  check(G, 'd5 track end with Auto-Next OFF pauses and stays stopped (no replay, no advance)',
    pauseExpired && st.np === 'trk_seed_1' && st.ended && st.endedReason === 'pause-on-end' && !/autoplay=1/.test(st.src) && /stopped=/.test(st.src) && st.cue === 'trk_seed_2' && autoplayAfterEnd === 1,
    { np: st.np, ended: st.ended, reason: st.endedReason, src: st.src, autoplayRequestsSinceNext: autoplayAfterEnd });

  // (d) Auto-Next ON advances, then stops at the end of the queue
  phase = G + '/auto-next';
  await click('#btnAutoToggle');
  const persisted = await evaluate('localStorage.getItem("aiu_auto_next_v2")');
  await click('#btnAdvanceNext');
  await until('window.__aiuDeck.getState().nowPlaying.id === "trk_seed_2"', 4000);
  st = await evaluate(stateExpr);
  const okStart = st.np === 'trk_seed_2' && st.cue === 'trk_seed_3' && st.auto && persisted === 'on';
  await evaluate('window.__aiuDeck.testing.expireClock()');
  await until('window.__aiuDeck.getState().nowPlaying.id === "trk_seed_3"', 4000);
  st = await evaluate(stateExpr);
  check(G, 'd6 Auto-Next ON (persisted) starts the next queued song when one ends',
    okStart && st.np === 'trk_seed_3' && /autoplay=1/.test(st.src) && /11111113-/.test(st.src) && !st.ended,
    { persisted, np: st.np, src: st.src, cue: st.cue });
  const e1 = embedLoads.length;
  await evaluate('window.__aiuDeck.testing.expireClock()');
  await sleep(2500);
  st = await evaluate(stateExpr);
  const after = embedLoads.slice(e1);
  check(G, 'd7 final track end stops: no wrap to track 1, no replay',
    st.np === 'trk_seed_3' && st.ended && st.endedReason === 'queue-end' && !/autoplay=1/.test(st.src) && after.every((e) => !/autoplay=1/.test(e.url) && !/11111111-/.test(e.url)) && st.queued.length === 0 && st.played.includes('trk_seed_1'),
    { np: st.np, reason: st.endedReason, src: st.src, framesLoadedAfterEnd: after.length, queued: st.queued.length });
  await navigate(BASE + 'index.html');
  await sleep(700);
  await installProbes();
  st = await evaluate(stateExpr);
  check(G, 'd8 reload keeps Auto-Next ON and still does not autoplay', st.auto === true && st.src === 'about:blank', { auto: st.auto, src: st.src });
  contrast.push(await evaluate('window.__probe.contrast()'));

  // (c) confirmed Reset wipes lists + legacy keys, keeps unrelated keys, survives reload
  phase = G + '/reset-confirmed';
  await click('#btnReset');
  await click('#btnResetConfirm');
  await sleep(300);
  st = await evaluate(stateExpr);
  let keys = await evaluate(keysExpr);
  const domCounts = await evaluate('["countQueued","countPlayed","countFailed"].map((id) => document.getElementById(id).textContent.trim())');
  const storedNow = keys.aiu_a57_dj_deck_v2 ? JSON.parse(keys.aiu_a57_dj_deck_v2) : null;
  check(G, 'c3 confirmed Reset clears memory, current + N-1 keys and the UI; stops playback',
    st.tracks === 0 && !st.np && !st.cue && st.src === 'about:blank' && Object.keys(LEGACY).every((k) => keys[k] === null) && (!storedNow || (storedNow.tracks.length === 0 && !storedNow.nowPlaying)) && domCounts.every((c) => c === '0'),
    { tracks: st.tracks, src: st.src, currentKey: keys.aiu_a57_dj_deck_v2 === null ? 'removed' : 'empty', legacyCleared: Object.keys(LEGACY).filter((k) => keys[k] === null).length + '/' + Object.keys(LEGACY).length, domCounts });
  check(G, 'c4 unrelated keys and settings untouched', Object.keys(KEEP).every((k) => keys[k] === KEEP[k]) && keys.aiu_auto_next_v2 === 'on', Object.keys(KEEP));
  contrast.push(await evaluate('window.__probe.contrast()'));
  await navigate(BASE + 'index.html');
  await sleep(1000);
  await installProbes();
  st = await evaluate(stateExpr);
  keys = await evaluate(keysExpr);
  check(G, 'c5 still empty after reload', st.tracks === 0 && !st.np && Object.keys(LEGACY).every((k) => keys[k] === null) && (await evaluate('document.getElementById("countPlayed").textContent.trim()')) === '0', { tracks: st.tracks, np: st.np });

  // (e) Local-only PC deck: 0 KV /queue, /inbox, /inbox/ack, /reset requests
  const kvCalls = workerCalls.filter((c) => /\/(queue|inbox|inbox\/ack|reset)(\?|$)/.test(c.url));
  check(G, 'e 0 KV queue/inbox/reset requests from index.html (local-only PC deck)', kvCalls.length === 0, { kvCalls: kvCalls.length });

  // (f) + (a)
  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f WCAG AA text contrast (4.5:1 normal, 3:1 large) across 4 tabs, dialog, playback, empty state',
    all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}

// ---------- Host file dropper + YouTube playback scenario (v4.3) ----------
async function hostDropperScenario(vp) {
  const G = 'host-dropper/' + vp;
  phase = G;
  await viewport(vp);
  await navigate(BASE + '__seed');
  // Deliberately NO host key (Read-only mode) to prove local drops and YouTube work without a host key.
  await evaluate('localStorage.clear(); sessionStorage.clear(); localStorage.setItem("aiu_worker_url", "https://aiu-dj-worker.musicman12091.workers.dev"); true');
  const errBefore = errors.length;
  await navigate(BASE + 'index.html');
  await sleep(800);
  await installProbes();
  const contrast = [];

  // Verify old submit-page redirect note is gone and new dropper + YouTube placeholder are present
  const ui = await evaluate('(() => { const inp = document.getElementById("inputSunoUrl"); const btn = document.getElementById("btnChooseAudio"); const cs = getComputedStyle(btn); return { ph: inp.placeholder, hasDrop: !!document.getElementById("hostDropZone"), multi: document.getElementById("inputHostAudioFiles").multiple, oldLink: !!document.getElementById("linkSubmitPage"), syncChip: document.getElementById("syncChip").textContent, btnBg: cs.backgroundColor, btnColor: cs.color, btnH: btn.getBoundingClientRect().height }; })()');
  const rgb = (c) => (c.match(/\d+/g) || []).slice(0, 3).map(Number);
  const btnRatio = ratio(rgb(ui.btnColor), rgb(ui.btnBg));
  check(G, 'h0 Suno card updated for Discord/Suno/YouTube + multi-file audio dropper; Local PC active (no Read-only); AA contrast',
    /YouTube/.test(ui.ph) && ui.hasDrop && ui.multi && !ui.oldLink && /Local PC/i.test(ui.syncChip) && ui.btnH >= 40 && btnRatio >= 4.5,
    { placeholder: ui.ph, syncChip: ui.syncChip, btnHeight: Math.round(ui.btnH) + 'px', btnContrast: btnRatio.toFixed(2) + ':1' });

  // (b) Select real .wav, .ogg, .mp3 files in Read-only mode -> added directly to Playlist
  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: '#inputHostAudioFiles' });
  await S('DOM.setFileInputFiles', {
    nodeId,
    files: [
      resolve(repo, 'scratch/fixtures/tone.wav'),
      resolve(repo, 'scratch/fixtures/tone.ogg'),
      resolve(repo, 'scratch/fixtures/tone.mp3')
    ]
  });
  await sleep(300);
  const afterFiles = await evaluate('(() => { const s = window.__aiuDeck.getState(); const q = s.tracks.filter((t) => t.status === "queued" && t.trackType === "file"); return { tab: s.activeTab, count: q.length, titles: q.map((t) => t.title), mimes: q.map((t) => t.fileMime), live: window.__aiuDeck.liveObjectUrls(), status: document.getElementById("hostDropStatus").textContent }; })()');
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'b1 selecting .wav/.ogg/.mp3 adds all 3 directly to always-visible Active Playlist',
    afterFiles.count === 3 && afterFiles.titles.join(',') === 'tone,tone,tone' && afterFiles.live === 3, afterFiles);

  // Also check empty-MIME + MIME-variant acceptance and invalid extension/MIME rejection (e)
  const valCases = await evaluate('(() => { const v = window.__aiuDeck.validateHostAudioFile; return { wav: v({ name: "a.wav", type: "audio/wav", size: 64 }).ok, xwav: v({ name: "b.wav", type: "audio/x-wav", size: 64 }).ok, ogg: v({ name: "c.ogg", type: "audio/ogg", size: 64 }).ok, mp3: v({ name: "d.mp3", type: "audio/mpeg", size: 64 }).ok, emptyMimeWav: v({ name: "e.wav", type: "", size: 64 }).ok, emptyMimeMp3: v({ name: "f.mp3", type: "", size: 64 }).ok, badTxt: !v({ name: "notes.txt", type: "text/plain", size: 64 }).ok, badFlac: !v({ name: "song.flac", type: "audio/flac", size: 64 }).ok, badMime: !v({ name: "fake.mp3", type: "video/mp4", size: 64 }).ok, emptySize: !v({ name: "zero.wav", type: "audio/wav", size: 0 }).ok }; })()');
  // Trigger real invalid file pick through #inputHostAudioFiles to verify UI rejection message
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/notes.txt'), resolve(repo, 'scratch/fixtures/tone.flac')] });
  await sleep(200);
  const rejUi = await evaluate('({ isErr: document.getElementById("hostDropStatus").classList.contains("is-error"), msg: document.getElementById("hostDropStatus").textContent, count: window.__aiuDeck.getState().tracks.length })');
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e invalid extensions (.txt, .flac) and bad MIME rejected cleanly with non-blocking message; empty MIME with valid ext accepted',
    Object.values(valCases).every(Boolean) && rejUi.isErr && /Unsupported file/.test(rejUi.msg) && rejUi.count === 3, Object.assign({}, valCases, rejUi));

  // (c) Paste all 4 YouTube URL formats + a Suno URL -> YouTube goes to Playlist, Suno goes to Pending
  const addLink = async (text, artist) => {
    await evaluate('(() => { document.getElementById("inputSunoUrl").value = ' + JSON.stringify(text) + '; document.getElementById("inputArtistName").value = ' + JSON.stringify(artist || '') + '; return true; })()');
    await click('#btnFetchAndSubmit');
    await sleep(200);
  };
  await addLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'Rick');
  await addLink('https://youtu.be/9bZkp7q19f0');
  await addLink('https://www.youtube.com/shorts/aqz-KE-bpKQ');
  await addLink('https://music.youtube.com/watch?v=kJQP7kiw5Fk');
  await addLink('https://suno.com/song/22222222-3333-4444-8555-666666666666', '@SunoTest');
  const afterLinks = await evaluate('(() => { const s = window.__aiuDeck.getState(); return { yt: s.tracks.filter((t) => t.trackType === "youtube" && t.status === "queued").map((t) => t.youtubeId + ":" + t.artist), suno: s.tracks.filter((t) => t.trackType === "suno" && t.status === "queued").map((t) => t.songUuid) }; })()');
  check(G, 'c all 4 YouTube URL variants + Suno URL add directly to Active Playlist in one step',
    afterLinks.yt.length === 4 && afterLinks.yt[0] === 'dQw4w9WgXcQ:Rick' && afterLinks.yt.some((x) => /^9bZkp7q19f0:/.test(x)) && afterLinks.yt.some((x) => /^aqz-KE-bpKQ:/.test(x)) && afterLinks.yt.some((x) => /^kJQP7kiw5Fk:/.test(x)) && afterLinks.suno.length === 1,
    afterLinks);

  // (b2 + d) Play local audio file -> loads into <audio> with loop === false, Suno & YouTube stopped/hidden
  const playByType = async (type) => {
    const ok = await evaluate('(() => { const s = window.__aiuDeck.getState(); const t = s.tracks.find((x) => x.status === "queued" && x.trackType === ' + JSON.stringify(type) + '); if (!t) return false; if (s.preCue && s.preCue.id === t.id) { document.getElementById("btnAdvanceNext").click(); return true; } const btn = document.querySelector("#queueListContainer [data-action=play-now][data-id=\\"" + t.id + "\\"]"); if (btn) { btn.click(); return true; } return false; })()');
    await sleep(350);
    return ok;
  };
  const stageExpr = '(() => { const a = document.getElementById("nativeAudioPlayer"); const yt = document.getElementById("youtubeEmbedFrame"); const ytW = document.getElementById("youtubeWrap"); const su = document.getElementById("sunoEmbedFrame"); const suW = document.getElementById("embedWrap"); return { mode: window.__aiuDeck.player.mode, audioSrc: a.getAttribute("src") || "", audioHidden: a.classList.contains("hidden"), audioLoop: a.loop, audioPaused: a.paused, ytSrc: yt.getAttribute("src") || "", ytHidden: ytW.classList.contains("hidden"), sunoSrc: su.getAttribute("src") || "", sunoHidden: suW.classList.contains("hidden"), extHidden: document.getElementById("npExternalLink").classList.contains("hidden"), extText: document.getElementById("npExternalLink").textContent.trim() }; })()';

  await playByType('file');
  const stFile = await evaluate(stageExpr);
  await shot('host-dropper-' + vp + '-audio');
  check(G, 'b2 local audio loads into <audio> with blob: src, loop === false; Suno & YouTube stopped and hidden',
    stFile.mode === 'native' && /^blob:/.test(stFile.audioSrc) && !stFile.audioHidden && stFile.audioLoop === false && stFile.ytSrc === 'about:blank' && stFile.ytHidden && stFile.sunoSrc === 'about:blank' && stFile.sunoHidden && stFile.extHidden,
    stFile);

  // (d1) Switch Local Audio -> YouTube: <audio> paused/cleared/hidden, YouTube active with enablejsapi=1&loop=0
  await playByType('youtube');
  const stYt = await evaluate(stageExpr);
  await shot('host-dropper-' + vp + '-youtube');
  check(G, 'd1 switch Local Audio → YouTube stops/hides <audio> and Suno; YouTube iframe loads with enablejsapi=1 & loop=0',
    stYt.mode === 'youtube' && stYt.audioSrc === '' && stYt.audioHidden && stYt.audioPaused && /^https:\/\/www\.youtube\.com\/embed\/[A-Za-z0-9_-]{11}\?/.test(stYt.ytSrc) && /enablejsapi=1/.test(stYt.ytSrc) && /loop=0/.test(stYt.ytSrc) && !stYt.ytHidden && stYt.sunoSrc === 'about:blank' && stYt.sunoHidden && !stYt.extHidden && stYt.extText === 'YouTube ↗',
    stYt);

  await click('#btnPauseResume');
  const paused = await evaluate('document.getElementById("btnPauseResume").dataset.paused === "1"');
  const pausedStage = await evaluate(stageExpr);
  check(G, 'YouTube Pause keeps the frame URL', paused && pausedStage.ytSrc === stYt.ytSrc, pausedStage);
  await click('#btnPauseResume');

  // Pause on End (Auto-Next OFF) on YouTube ended message -> pauses, does NOT advance
  const npBeforeYtEnd = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  await evaluate('(() => { window.postMessage(JSON.stringify({ event: "onStateChange", info: 0 }), location.origin); return true; })()');
  await sleep(150);
  const spoofed = await evaluate('({ np: window.__aiuDeck.getState().nowPlaying.id, ended: !!window.__aiuDeck.player.embedEnded, ytSrc: document.getElementById("youtubeEmbedFrame").getAttribute("src") })');
  check(G, 'd2a YouTube ENDED spoofed from the page itself (not the player frame) is ignored',
    spoofed.np === npBeforeYtEnd && !spoofed.ended && /autoplay=1/.test(spoofed.ytSrc), spoofed);
  await ytFrameEnded();
  const afterYtPause = await evaluate('({ np: window.__aiuDeck.getState().nowPlaying.id, ended: !!window.__aiuDeck.player.embedEnded, reason: window.__aiuDeck.player.endedReason, ytSrc: document.getElementById("youtubeEmbedFrame").getAttribute("src") })');
  check(G, 'd2 Auto-Next OFF: YouTube ENDED (info: 0) pauses without advancing or replaying',
    afterYtPause.np === npBeforeYtEnd && afterYtPause.ended && afterYtPause.reason === 'pause-on-end' && /autoplay=0/.test(afterYtPause.ytSrc), afterYtPause);

  // Auto-Next ON: YouTube ENDED advances to next track
  await click('#btnAutoToggle');
  await playByType('youtube');
  const npBeforeYtAuto = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  await ytFrameEnded(npBeforeYtAuto);
  const npAfterYtAuto = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  check(G, 'd3 Auto-Next ON: YouTube ENDED (info: 0) advances to the next queued track',
    !!npAfterYtAuto && npAfterYtAuto !== npBeforeYtAuto, { before: npBeforeYtAuto, after: npAfterYtAuto });

  // Switch YouTube -> Suno: YouTube & <audio> stopped/hidden, Suno active
  await playByType('suno');
  const stSuno = await evaluate(stageExpr);
  check(G, 'd4 switch YouTube → Suno stops/hides YouTube and <audio>; Suno iframe active',
    stSuno.mode === 'embed' && stSuno.ytSrc === 'about:blank' && stSuno.ytHidden && stSuno.audioSrc === '' && stSuno.audioHidden && /\/embed\/22222222-/.test(stSuno.sunoSrc) && !stSuno.sunoHidden,
    stSuno);

  // Switch Suno -> Local Audio: Suno stopped/hidden, <audio> active, and <audio> ended advances when Auto-Next ON
  await playByType('file');
  const stFile2 = await evaluate(stageExpr);
  const npBeforeAudioEnd = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  await evaluate('(() => { document.getElementById("nativeAudioPlayer").dispatchEvent(new Event("ended")); return true; })()');
  await sleep(350);
  const npAfterAudioEnd = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  check(G, 'd5 switch Suno → Local Audio stops/hides Suno; Auto-Next ON advances on <audio> ended',
    stFile2.mode === 'native' && stFile2.sunoSrc === 'about:blank' && stFile2.sunoHidden && !!npAfterAudioEnd && npAfterAudioEnd !== npBeforeAudioEnd,
    { sunoSrc: stFile2.sunoSrc, before: npBeforeAudioEnd, after: npAfterAudioEnd });

  // ObjectURL revocation on confirmed Reset
  const liveBeforeReset = await evaluate('window.__aiuDeck.liveObjectUrls()');
  await click('#btnReset');
  await click('#btnResetConfirm');
  await sleep(300);
  const liveAfterReset = await evaluate('window.__aiuDeck.liveObjectUrls()');
  check(G, 'f2 confirmed Reset revokes all local file ObjectURLs',
    liveBeforeReset >= 1 && liveAfterReset === 0, { before: liveBeforeReset, after: liveAfterReset });

  // Reload resilience: seed an expired local file track in localStorage and reload -> dropped gracefully, 0 errors
  await evaluate('(() => { localStorage.setItem("aiu_a57_dj_deck_v2", JSON.stringify({ activeTab: "queued", nowPlaying: { id: "trk_dead", songUuid: "file-dead", trackType: "file", title: "Gone" }, preCue: null, tracks: [{ id: "trk_dead", songUuid: "file-dead", trackType: "file", title: "Gone", artist: "Local Audio", status: "queued" }, { id: "trk_yt_keep", songUuid: "yt-dQw4w9WgXcQ", trackType: "youtube", youtubeId: "dQw4w9WgXcQ", title: "Kept YT", artist: "YouTube", status: "queued" }] })); return true; })()');
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();
  const afterReload = await evaluate('(() => { const s = window.__aiuDeck.getState(); return { np: s.nowPlaying, tracks: s.tracks.map((t) => t.id + ":" + t.trackType) }; })()');
  check(G, 'f3 reload drops expired local file tracks gracefully without crashing while keeping YouTube tracks',
    afterReload.np === null && afterReload.tracks.length === 1 && afterReload.tracks[0] === 'trk_yt_keep:youtube', afterReload);

  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f4 WCAG AA text contrast on host dropper + status/error states', all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}


// ---------- v5.0 Afterparty Host Deck scenario: Discord paste, 1:1 cover art, runtimes, null-safe swap ----------
async function v5AfterpartyScenario(vp) {
  const G = 'v5-afterparty/' + vp;
  phase = G;
  await viewport(vp);
  await navigate(BASE + '__seed');
  await evaluate('(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem("aiu_worker_url", "https://aiu-dj-worker.musicman12091.workers.dev"); localStorage.setItem("aiu_a57_dj_deck_v2", JSON.stringify({ activeTab: "incoming", nowPlaying: null, preCue: null, tracks: [{ id: "old_inc", songUuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", title: "Stale Pending", artist: "@Old", status: "incoming", durationSeconds: NaN }, { id: "old_blob", songUuid: "file-old_blob", trackType: "file", title: "Expired Blob", artist: "Local Audio", status: "queued" }] })); return true; })()');
  const errBefore = errors.length;
  const wcBefore = workerCalls.length;
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();

  const cleanUi = await evaluate('(() => { const html = document.body.innerHTML; return { hasPendingTab: !!document.getElementById("tabPending") || !!document.querySelector("[data-tab=incoming]"), hasCopyGuest: /Copy guest link/i.test(html) || !!document.getElementById("btnCopyGuestLink"), hasSubmitLink: /submit\\.html/i.test(html), hasReadOnly: /Read-only/i.test(document.getElementById("syncChip").textContent), syncChip: document.getElementById("syncChip").textContent.trim(), playlistVisible: window.__probe.visible(document.getElementById("queueListContainer")), migratedTracks: window.__aiuDeck.getState().tracks.length }; })()');
  check(G, 'b 0 Pending UI, 0 Copy guest link / submit.html, 0 Read-only lockouts, Active Playlist always visible, v4.x stale incoming & expired blob dropped',
    !cleanUi.hasPendingTab && !cleanUi.hasCopyGuest && !cleanUi.hasSubmitLink && !cleanUi.hasReadOnly && cleanUi.playlistVisible && cleanUi.migratedTracks === 0,
    cleanUi);

  const discordChat = [
    '[10:42 PM] @DJ_Mlord: yo check these bangers!! https://suno.com/song/33333333-4444-4555-8666-777777777777',
    '[10:42 PM] @Guest2: oops pasted twice https://suno.com/song/33333333-4444-4555-8666-777777777777 and also https://youtu.be/dQw4w9WgXcQ!',
    '[10:43 PM] @Guest3: slow link https://suno.com/s/hangTimeout99 (test timeout)'
  ].join('\n');
  await evaluate('document.getElementById("inputSunoUrl").value = ' + JSON.stringify(discordChat) + '; true');
  await click('#btnFetchAndSubmit');
  await until('window.__aiuDeck.getState().tracks.some((t) => t.status === "failed")', 10500);

  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: '#inputHostAudioFiles' });
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.mp3')] });
  await sleep(600);

  await evaluate('document.getElementById("inputSunoUrl").value = "https://suno.com/song/33333333-4444-4555-8666-777777777777"; true');
  await click('#btnFetchAndSubmit');
  await sleep(250);
  const dupStatus = await evaluate('document.getElementById("statusText").textContent');

  const afterPaste = await evaluate('(() => { const s = window.__aiuDeck.getState(); const covers = [...document.querySelectorAll(".cover-art")].filter(el => el.id !== "npCoverWrap" || s.nowPlaying).map((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); const img = el.querySelector("img"); return { w: Math.round(r.width), h: Math.round(r.height), shrink: cs.flexShrink, src: img ? img.getAttribute("src") : null, fit: img ? getComputedStyle(img).objectFit : "fallback" }; }); const runtimes = [document.getElementById("npRuntime").textContent.trim(), document.getElementById("preCueRuntime").textContent.trim(), ...[...document.querySelectorAll(".track-runtime")].map((e) => e.textContent.trim())]; return { queuedCount: s.tracks.filter((t) => t.status === "queued").length, failedCount: s.tracks.filter((t) => t.status === "failed").length, totalRuntime: document.getElementById("playlistTotalRuntime").textContent.trim(), runtimes, hasNaN: runtimes.some((r) => /NaN/i.test(r)) || /NaN/i.test(document.getElementById("playlistTotalRuntime").textContent), covers, shortCoverBad: covers.some((c) => c.src && /image_short-/i.test(c.src)), hasSunoCover: covers.some((c) => c.src && c.src.includes("cdn2.suno.ai/image_33333333-")), hasYtCover: covers.some((c) => c.src && c.src.includes("i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg")), allSquare: covers.length >= 3 && covers.every((c) => c.w > 0 && c.w === c.h && c.shrink === "0") }; })()');
  check(G, 'c noisy Discord paste (deduped) + .mp3 drop adds directly to Active Playlist; 1:1 cover art (no shortId image), M:SS & M:SS+ runtimes (0 NaN), /resolve timeout survived, duplicate warned',
    afterPaste.queuedCount === 3 && afterPaste.failedCount === 1 && !afterPaste.hasNaN && /\d+:\d{2}\+/.test(afterPaste.totalRuntime) &&
    afterPaste.allSquare && !afterPaste.shortCoverBad && afterPaste.hasSunoCover && afterPaste.hasYtCover && /Already/i.test(dupStatus),
    Object.assign({}, afterPaste, { dupStatus }));

  await evaluate('document.getElementById("inputSunoUrl").value = "https://suno.com/song/44444444-5555-4666-8777-888888888888"; true');
  await click('#btnFetchAndSubmit');
  await sleep(300);
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.mp3')] });
  await sleep(300);
  // Start playing the first local .mp3 right before d1/d2/d3 so it is actively playing (paused === false) during all 3 swaps
  await evaluate('(() => { const s = window.__aiuDeck.getState(); const mp3 = s.tracks.find((t) => t.status === "queued" && t.trackType === "file"); const btn = mp3 && [...document.querySelectorAll("#queueListContainer [data-action=play-now]")].find((b) => b.dataset.id === mp3.id); if (btn) btn.click(); window.__audioRefBefore = document.getElementById("nativeAudioPlayer"); return true; })()');
  await until('!document.getElementById("nativeAudioPlayer").paused', 1500);

  const d1 = await evaluate('(() => { const s = window.__aiuDeck.getState(); s.preCue = null; const yt = s.tracks.find((t) => t.status === "queued" && t.trackType === "youtube"); const ok = window.__aiuDeck.swapToUpNext(yt.id); const rem = window.AiuSlots.remainingPlaylist(s); const a = document.getElementById("nativeAudioPlayer"); return { ok, preCueId: s.preCue && s.preCue.id, preCueSource: s.preCue && s.preCue.source, hasNullInTracks: s.tracks.some((t) => !t) || rem.some((t) => !t), ytStillInPlaylist: rem.some((t) => t.id === yt.id), preCueFrameSrc: document.getElementById("sunoPreCueFrame").getAttribute("src"), sameAudioNode: a === window.__audioRefBefore, audioPaused: a.paused }; })()');
  check(G, 'd1 Swap to Up Next when preCue is null promotes YouTube without inserting null, keeps Suno Pre-cue iframe blank, preserves active audio DOM + playing state',
    d1.ok && d1.preCueSource === 'youtube' && !d1.hasNullInTracks && !d1.ytStillInPlaylist && d1.preCueFrameSrc === 'about:blank' && d1.sameAudioNode && !d1.audioPaused,
    d1);

  const d2 = await evaluate('(() => { const s = window.__aiuDeck.getState(); const oldCueId = s.preCue && s.preCue.id; const mp3 = window.AiuSlots.remainingPlaylist(s).find((t) => t.trackType === "file"); const btn = [...document.querySelectorAll("#queueListContainer [data-action=swap-up-next]")].find((b) => b.dataset.id === mp3.id); if (btn) btn.click(); const rem = window.AiuSlots.remainingPlaylist(s); const a = document.getElementById("nativeAudioPlayer"); return { newCueId: s.preCue && s.preCue.id, newCueSource: s.preCue && s.preCue.source, displacedAtZero: rem.length > 0 && rem[0].id === oldCueId, preCueFrameSrc: document.getElementById("sunoPreCueFrame").getAttribute("src"), sameAudioNode: a === window.__audioRefBefore, audioPaused: a.paused }; })()');
  check(G, 'd2 1-click Swap local .mp3 into populated Up Next moves displaced YouTube to playlist[0], keeps Suno Pre-cue iframe blank, zero playback interruption',
    d2.newCueSource === 'file' && d2.displacedAtZero && d2.preCueFrameSrc === 'about:blank' && d2.sameAudioNode && !d2.audioPaused,
    d2);

  const d3 = await evaluate('(() => { const s = window.__aiuDeck.getState(); const oldCueId = s.preCue && s.preCue.id; const suno = window.AiuSlots.remainingPlaylist(s).find((t) => t.trackType === "suno"); const btn = [...document.querySelectorAll("#queueListContainer [data-action=swap-up-next]")].find((b) => b.dataset.id === suno.id); if (btn) btn.click(); const rem = window.AiuSlots.remainingPlaylist(s); const a = document.getElementById("nativeAudioPlayer"); return { newCueSource: s.preCue && s.preCue.source, displacedAtZero: rem.length > 0 && rem[0].id === oldCueId, preCueFrameSrc: document.getElementById("sunoPreCueFrame").getAttribute("src"), sameAudioNode: a === window.__audioRefBefore, audioPaused: a.paused }; })()');
  check(G, 'd3 1-click Swap Suno UUID into Up Next loads Suno Pre-cue iframe with embed URL, displaces previous cue to #1, zero playback interruption',
    d3.newCueSource === 'suno' && d3.displacedAtZero && /^https:\/\/suno\.com\/embed\/[0-9a-f-]+$/.test(d3.preCueFrameSrc) && d3.sameAudioNode && !d3.audioPaused,
    d3);

  const kvV5 = workerCalls.slice(wcBefore).filter((c) => /\/(queue|inbox|inbox\/ack|reset)(\?|$)/.test(c.url));
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console/page errors and 0 KV queue/inbox/reset calls in v5AfterpartyScenario',
    mine.length === 0 && kvV5.length === 0,
    { errors: mine.slice(0, 5), kvCalls: kvV5.length });
}

// ---------- submit.html scenario ----------
async function submitScenario(vp) {
  const G = 'submit/' + vp;
  phase = G;
  await viewport(vp);
  await navigate(BASE + '__seed');
  await evaluate('localStorage.clear(); true');
  mockMode.submit = 'ok';
  const errBefore = errors.length;
  const posts = () => workerCalls.filter((c) => c.method === 'POST' && c.phase === G).length;
  await navigate(BASE + 'submit.html');
  await sleep(600);
  await installProbes();
  const contrast = [await evaluate('window.__probe.contrast()')];
  const hits = await evaluate('window.__probe.tagScan()');
  check(G, 'b no visible aiu/aui/"AI: Underground"', hits.length === 0, hits.length ? hits : 'title="' + (await evaluate('document.title')) + '"');

  // (b) nothing on the page leads back to the deck
  const routes = await evaluate('(() => { const here = new URL(".", location.href).href; const bad = []; for (const el of document.querySelectorAll("[href],[src],[action],[formaction],[data-href]")) { for (const a of ["href", "src", "action", "formaction", "data-href"]) { const v = el.getAttribute(a); if (v == null) continue; let u; try { u = new URL(v, location.href); } catch (e) { continue; } if (/index\\.html$/i.test(u.pathname) || u.href === here || u.href === location.origin + "/" || v === "./" || v === "/" || v === ".") bad.push(el.tagName + " " + a + "=" + v); } } return { bad, manifest: !!document.querySelector("link[rel=manifest]"), refresh: !!document.querySelector("meta[http-equiv=refresh i]"), anchors: document.querySelectorAll("a[href]").length, backLink: !!document.getElementById("linkBackToDeck") }; })()');
  check(G, 'e0 no route to index.html / ./ / deck (links, manifest, refresh, back link)',
    routes.bad.length === 0 && !routes.manifest && !routes.refresh && !routes.backLink, routes);

  // (c) no developer wording anywhere a guest can see or hear
  const jargonExpr = '(() => { const re = /json|payload|backend|endpoint|SUBMISSION_ENDPOINT/i; const hits = []; if (re.test(document.body.innerText)) hits.push("text: " + document.body.innerText.match(re)[0]); for (const el of document.querySelectorAll("*")) { for (const a of ["title", "aria-label", "placeholder", "alt", "aria-description", "value"]) { const v = el.getAttribute(a); if (v && re.test(v)) hits.push(a + ": " + v.slice(0, 60)); } } if (re.test(document.title)) hits.push("title"); return hits; })()';
  let jargon = await evaluate(jargonExpr);
  check(G, 'e1 no visible JSON / payload / backend / SUBMISSION_ENDPOINT (idle)', jargon.length === 0, jargon.length ? jargon : 'none');

  const state = '(() => { const i = document.getElementById("upLinkInfo"); const s = document.getElementById("upSend"); return { info: i.className, msg: i.textContent, send: !s.disabled }; })()';
  const setUrl = (u) => evaluate('(() => { const el = document.getElementById("upUrl"); el.value = ' + JSON.stringify(u) + '; el.dispatchEvent(new Event("input", { bubbles: true })); return ' + state + '; })()');
  const suno = ['https://suno.com/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'suno.com/s/AbCd1234', 'https://suno.com/embed/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'];
  const sOut = [];
  for (const u of suno) { const r = await setUrl(u); sOut.push(r.info === 'theme-ok' && r.send); }
  check(G, 'e2 Suno song links (3/3) enable Send to DJ', sOut.every(Boolean), sOut.filter(Boolean).length + '/' + sOut.length);
  // SoundCloud: one track (full, mobile, private share, short) enables Send; a set, a profile and site pages do not.
  const cloud = ['https://soundcloud.com/Forss/Flickermood?utm_source=clipboard&si=abc', 'm.soundcloud.com/forss/flickermood', 'https://soundcloud.com/some-artist/private-cut/s-AbC123xyZ', 'https://on.soundcloud.com/AbC12xyZ9', 'https://soundcloud.app.goo.gl/QwEr7'];
  const cOut = [];
  for (const u of cloud) { const r = await setUrl(u); cOut.push(r.info === 'theme-ok' && r.send && r.msg === 'SoundCloud track link ✓'); }
  const cloudLink = await evaluate('window.__guest.extractLink("https://soundcloud.com/Forss/Flickermood?utm_source=clipboard&si=abc")');
  check(G, 'e2b SoundCloud track / private / short links (5/5) enable Send to DJ; tracking parameters dropped from what is sent',
    cOut.every(Boolean) && cloudLink === 'https://soundcloud.com/forss/flickermood', { ok: cOut.filter(Boolean).length + '/' + cOut.length, sent: cloudLink });
  const cloudBad = ['https://soundcloud.com/forss/sets/soulhack', 'https://soundcloud.com/forss', 'https://soundcloud.com/discover', 'https://soundcloud.com/search?q=forss', 'https://soundcloud.com/you/likes', 'https://on.soundcloud.com/a/b'];
  const cbOut = [];
  for (const u of cloudBad) { const r = await setUrl(u); cbOut.push(r.info === 'theme-err' && !r.send && /SoundCloud/.test(r.msg) && !/json|payload|backend/i.test(r.msg)); }
  const setMsg = (await setUrl(cloudBad[0])).msg;
  const forcedSet = await evaluate('(async () => { const btn = document.getElementById("upSend"); btn.disabled = false; btn.click(); await new Promise((r) => setTimeout(r, 150)); return document.getElementById("upStatus").textContent; })()');
  check(G, 'e2c SoundCloud sets / profiles / site pages (6/6) rejected in plain words; a forced Send of a set sends nothing',
    cbOut.every(Boolean) && setMsg === 'That\'s a SoundCloud set. Open one track and share that.' && posts() === 0 && /SoundCloud set/.test(forcedSet),
    { ok: cbOut.filter(Boolean).length + '/' + cbOut.length, setMsg, forcedSet, posts: posts() });
  await evaluate('(() => { const s = document.getElementById("upStatus"); s.className = "hidden"; s.textContent = ""; return true; })()');
  const yt = ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ', 'https://m.youtube.com/shorts/dQw4w9WgXcQ', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=x'];
  const yOut = [];
  for (const u of yt) { const r = await setUrl(u); yOut.push(!r.send && r.msg === 'YouTube links coming soon — paste a Suno link for now.'); }
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e3 YouTube links (4/4) say "coming soon" and keep Send disabled (Worker is Suno-only)', yOut.every(Boolean), yOut.filter(Boolean).length + '/' + yOut.length);
  const invalid = ['https://evil.example/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'javascript:alert(1)', 'https://suno.com/playlist/abc', 'https://suno.com/song/not-a-uuid', 'ftp://example.com/x', 'https://suno.com.evil.example/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'];
  const iOut = [];
  for (const u of invalid) { const r = await setUrl(u); iOut.push(r.info === 'theme-err' && !r.send && !/json|payload|backend/i.test(r.msg)); }
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e4 rejects foreign / playlist / malformed links (6/6) in plain words', iOut.every(Boolean), iOut.filter(Boolean).length + '/' + iOut.length);
  await setUrl('');

  // Real files: local preview only, labelled "coming soon", never sendable
  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: '#upFile' });
  const pick = async (name) => {
    await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/' + name)] });
    await sleep(250);
    return evaluate('(() => { const a = document.getElementById("upPreview"); return { info: document.getElementById("upFileInfo").className, src: a.getAttribute("src") || "", paused: a.paused, loop: a.loop, live: window.__submitPage.liveObjectUrls, send: !document.getElementById("upSend").disabled, soon: document.getElementById("upFileNote").textContent.trim(), soonVisible: window.__probe.visible(document.getElementById("upFileNote")) }; })()');
  };
  const fileOut = {};
  let prevSrc = '';
  let revokedOnReplace = true;
  let soon = null;
  for (const f of ['tone.wav', 'tone.ogg', 'tone.mp3']) {
    if (!existsSync(resolve(repo, 'scratch/fixtures/' + f))) { fileOut[f] = 'fixture missing'; continue; }
    const r = await pick(f);
    soon = r;
    fileOut[f] = r.info !== 'theme-err' && /^blob:/.test(r.src) && r.paused && !r.loop && r.live === 1 && !r.send ? 'preview' : 'FAIL ' + JSON.stringify(r);
    if (prevSrc) {
      phase = G + '/probe-revoked-fetch';
      const gone = await evaluate('fetch(' + JSON.stringify(prevSrc) + ').then(() => false, () => true)');
      revokedOnReplace = revokedOnReplace && gone;
      await sleep(50);
      phase = G;
    }
    prevSrc = r.src;
  }
  const withLink = await setUrl(suno[0]);
  contrast.push(await evaluate('window.__probe.contrast()'));
  await evaluate('document.getElementById("submitForm").scrollIntoView({ block: "start" })');
  await shot('submit-' + vp + '-file-soon');
  check(G, 'e5 .wav/.ogg/.mp3 preview locally (no autoplay/loop); Send stays disabled, even with a Suno link added',
    Object.values(fileOut).every((v) => v === 'preview') && !withLink.send, Object.assign({}, fileOut, { sendWithLinkAndFile: withLink.send }));
  check(G, 'e6 file option labelled "Audio file uploads coming soon — paste a Suno link for now."',
    soon && soon.soonVisible && soon.soon === 'Audio file uploads coming soon — paste a Suno link for now.', soon && soon.soon);
  check(G, 'e7 previous preview URL revoked on replacement (1 live object URL max)', revokedOnReplace && prevSrc !== '', { revokedOnReplace });

  // Forced clicks on a disabled Send (file / YouTube) never reach the Worker
  const forced = await evaluate('(async () => { const btn = document.getElementById("upSend"); const out = {}; btn.disabled = false; btn.click(); await new Promise((r) => setTimeout(r, 150)); out.file = document.getElementById("upStatus").textContent; document.getElementById("upFile").value = ""; document.getElementById("upFile").dispatchEvent(new Event("change")); const u = document.getElementById("upUrl"); u.value = "https://youtu.be/dQw4w9WgXcQ"; u.dispatchEvent(new Event("input")); btn.disabled = false; btn.click(); await new Promise((r) => setTimeout(r, 150)); out.youtube = document.getElementById("upStatus").textContent; out.liveAfterRemove = window.__submitPage.liveObjectUrls; return out; })()');
  check(G, 'e8 forced Send with a file or a YouTube link sends nothing (0 POSTs, no 400/415) and explains plainly',
    posts() === 0 && /Audio file uploads coming soon/.test(forced.file) && /YouTube links coming soon/.test(forced.youtube) && forced.liveAfterRemove === 0, Object.assign({ posts: posts() }, forced));

  // Bad files and MIME / size guards
  const bad = {};
  for (const f of ['notes.txt', 'tone.flac']) { const r = await pick(f); bad[f] = r.info === 'theme-err' && r.src === '' && r.live === 0 && !r.send; }
  const mimeCases = await evaluate('(() => { const put = (name, type, size) => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(size === undefined ? 64 : size)], name, { type })); const el = document.getElementById("upFile"); el.files = dt.files; el.dispatchEvent(new Event("change", { bubbles: true })); const i = document.getElementById("upFileInfo"); return { ok: i.className !== "theme-err", msg: i.textContent }; };' +
    'const r = {}; r.wav = put("a.wav", "audio/wav").ok; r.xwav = put("b.wav", "audio/x-wav").ok; r.ogg = put("c.ogg", "audio/ogg").ok; r.mpeg = put("d.mp3", "audio/mpeg").ok;' +
    'r.rejectMp3AsVideo = !put("e.mp3", "video/mp4").ok; r.rejectWavNoMime = !put("f.wav", "").ok; r.rejectExeAsAudio = !put("g.exe", "audio/mpeg").ok; r.rejectEmpty = !put("i.mp3", "audio/mpeg", 0).ok;' +
    'const big = put("big.mp3", "audio/mpeg", 26 * 1024 * 1024); r.warnOver25MB = big.ok && /Large file/.test(big.msg);' +
    'const v = window.__submitPage.validateFile({ name: "huge.wav", type: "audio/wav", size: 250 * 1024 * 1024 }); r.rejectOver200MB = !v.ok && /limit/.test(v.error); return r; })()');
  check(G, 'e9 rejects .txt/.flac picks; MIME variants + mismatches + size guards', Object.values(bad).every(Boolean) && Object.values(mimeCases).every(Boolean), Object.assign({}, bad, mimeCases));
  jargon = await evaluate(jargonExpr);
  check(G, 'e10 no visible JSON / payload / backend after file + error states', jargon.length === 0, jargon.length ? jargon : 'none');

  // Clear empties the form and releases the preview
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.wav')] });
  await sleep(150);
  await setUrl(suno[0]);
  await click('#upClear');
  const cleared = await evaluate('({ url: document.getElementById("upUrl").value, file: document.getElementById("upFile").files.length, live: window.__submitPage.liveObjectUrls, send: !document.getElementById("upSend").disabled, draft: localStorage.getItem("aiu_submit_draft_v1") })');
  check(G, 'e11 Clear empties link, file and preview; Send disabled again', cleared.url === '' && cleared.file === 0 && cleared.live === 0 && !cleared.send && cleared.draft === null, cleared);

  // Button colours: explicit, never opacity-dimmed (pointer moved off so no hover state)
  await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await sleep(80);
  const styles = await evaluate('(() => { const s = document.getElementById("upSend"); const c = document.getElementById("upClear"); const pick = (el) => { const cs = getComputedStyle(el); return { bg: cs.backgroundColor, color: cs.color, border: cs.borderTopColor, opacity: cs.opacity }; }; const off = pick(s); s.disabled = false; const on = pick(s); s.disabled = true; let focus = ""; for (const sh of document.styleSheets) { try { for (const r of sh.cssRules) if (r.selectorText === ".btn-send:focus-visible") focus = r.style.outline; } catch (e) {} } return { on, off, clear: pick(c), focus }; })()');
  const rgb = (c) => (c.match(/\d+/g) || []).slice(0, 3).map(Number);
  const offRatio = ratio(rgb(styles.off.color), rgb(styles.off.bg));
  check(G, 'e12 Send #9E142B/#FFFFFF + accent #C5AAFF border/focus; disabled muted plum #D6CFE2 (opacity 1); Clear dark plum + #9984DC outline',
    styles.on.bg === 'rgb(158, 20, 43)' && styles.on.color === 'rgb(255, 255, 255)' && styles.on.border === 'rgb(197, 170, 255)' && styles.on.opacity === '1' &&
    styles.off.color === 'rgb(214, 207, 226)' && styles.off.opacity === '1' && offRatio >= 4.5 && /197, 170, 255|#c5aaff/i.test(styles.focus) &&
    styles.clear.border === 'rgb(153, 132, 220)' && styles.clear.bg === 'rgb(43, 30, 92)' && styles.clear.opacity === '1',
    Object.assign({ disabledContrast: offRatio.toFixed(2) + ':1' }, styles));

  // (d) mocked live send: POST {worker}/submit, JSON, no host key
  await evaluate('(() => { const n = document.getElementById("inName"); n.value = "Sam"; const p = document.getElementById("inPin"); p.value = "1234"; return true; })()');
  await setUrl(suno[0]);
  await evaluate('(() => { const n = document.getElementById("upNote"); n.value = "Listen for the bridge"; n.dispatchEvent(new Event("input")); return true; })()');
  const before = workerCalls.length;
  await click('#upSend');
  await until('document.getElementById("upStatus").textContent.indexOf("Sent!") === 0', 4000);
  const sent = workerCalls.slice(before).filter((c) => c.method === 'POST');
  const call = sent[0] || {};
  let body = null;
  try { body = JSON.parse(call.body || 'null'); } catch (err) { body = null; }
  const okView = await evaluate('({ status: document.getElementById("upStatus").className, title: document.getElementById("upStatus").querySelector("p") && document.getElementById("upStatus").querySelector("p").textContent, all: document.getElementById("upStatus").textContent, mine: document.getElementById("mineList").textContent, mineShown: !document.getElementById("mineBox").classList.contains("hidden"), url: document.getElementById("upUrl").value })');
  const hdr = call.headers || {};
  const ct = Object.keys(hdr).find((k) => k.toLowerCase() === 'content-type');
  const hk = Object.keys(hdr).find((k) => k.toLowerCase() === 'x-aiu-host-key');
  contrast.push(await evaluate('window.__probe.contrast()'));
  await shot('submit-' + vp + '-sent');
  check(G, 'e13 mocked send hits POST https://aiu-dj-worker.musicman12091.workers.dev/submit with JSON {url,name,pin,blurb}, no host key',
    sent.length === 1 && call.url === 'https://aiu-dj-worker.musicman12091.workers.dev/submit' && ct && /application\/json/.test(hdr[ct]) && !hk &&
    body && body.url === suno[0] && body.name === 'Sam' && body.pin === '1234' && body.blurb === 'Listen for the bridge' && Object.keys(body).length === 4,
    { posts: sent.length, url: call.url, contentType: ct && hdr[ct], hostKeyHeader: !!hk, body: body && Object.assign({}, body, { pin: body.pin ? '••••' : body.pin }) });
  check(G, 'e14 success shows "Sent! Your track is in the queue." and lists the song under Your requests',
    okView.title === 'Sent! Your track is in the queue.' && okView.status === 'theme-ok' && okView.mineShown && /Mock Song/.test(okView.mine) && okView.url === '', okView);

  // (d) mocked failures: plain words, no codes or developer terms
  const failView = async (mode) => {
    mockMode.submit = mode;
    phase = G + '/mock-failure';
    await setUrl(suno[1]);
    await sleep(80);
    await click('#upSend');
    await until('document.getElementById("upStatus").className === "theme-err"', 4000);
    return evaluate('({ status: document.getElementById("upStatus").className, text: document.getElementById("upStatus").textContent })');
  };
  const f409 = await failView('fail409');
  const f500 = await failView('fail500');
  const fOdd = await failView('failOdd');
  mockMode.submit = 'ok';
  phase = G;
  const plain = (v) => v.status === 'theme-err' && v.text.length > 10 && !/json|payload|backend|endpoint|\b[45]\d\d\b|\{|error|undefined|null/i.test(v.text);
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e15 mocked failures (409 duplicate, 500 non-JSON, unknown error) show plain error text',
    plain(f409) && /already waiting/.test(f409.text) && plain(f500) && plain(fOdd), { dup: f409.text, server: f500.text, unknown: fOdd.text });
  jargon = await evaluate(jargonExpr);
  check(G, 'e16 no visible JSON / payload / backend after send + failures', jargon.length === 0, jargon.length ? jargon : 'none');

  // Unload releases a preview URL
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.wav')] });
  await sleep(200);
  phase = G + '/probe-revoked-fetch';
  const unload = await evaluate('(async () => { const src = document.getElementById("upPreview").getAttribute("src"); window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })); const gone = await fetch(src).then(() => false, () => true); return { had: /^blob:/.test(src), live: window.__submitPage.liveObjectUrls, revoked: gone }; })()');
  await sleep(50);
  phase = G;
  check(G, 'e17 pagehide/unload revokes the preview object URL', unload.had && unload.live === 0 && unload.revoked, unload);

  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f WCAG AA text contrast across idle, coming-soon, error, file, sent and failure states', all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  // Expected, test-made noise listed separately: the test's own fetch() of a revoked blob: URL, and
  // Chrome's network log line for each deliberately failing mocked /submit (409, 500, 400).
  const probeOnly = errors.slice(errBefore).filter((e) => (/probe-revoked-fetch$/.test(e.phase) && /blob:/.test(e.text)) ||
    (/mock-failure$/.test(e.phase) && e.kind === 'log.network' && /status of (409|500|400) .*workers\.dev\/submit$/.test(e.text)));
  const mine = errors.slice(errBefore).filter((e) => probeOnly.indexOf(e) === -1);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0 (expected test-made lines: ' + probeOnly.length + ' = revoked-blob probes + 3 mocked-failure network logs)');
}


// ---------- v5.0 Studio + Chat-Share + Setlist/Suno Bridge ----------
async function v51KintsugiScenario(vp) {
  const G = 'v51-kintsugi/' + vp;
  phase = G;
  if (vp === 'mobile') {
    await S('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true });
  } else {
    await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  }
  const errBefore = errors.length;
  await navigate(BASE + 'index.html');
  await evaluate('localStorage.clear(); true');
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();

  // (1) Verify CSS texture loads (HTTP 200, relative ./assets/eclipse.webp), zero backdrop-filter, pointer-events:none on decorative SVGs
  const visualAudit = await evaluate(`(async () => {
    const bodyStyle = getComputedStyle(document.body);
    const hdrStyle = getComputedStyle(document.querySelector('header'));
    const bgImg = getComputedStyle(document.getElementById('iframePlaceholder')).backgroundImage || '';
    const texRes = await fetch('./assets/eclipse.webp');
    const svgs = [...document.querySelectorAll('svg.kintsugi-corner')];
    const svgBad = svgs.filter((s) => getComputedStyle(s).pointerEvents !== 'none' || s.getAttribute('aria-hidden') !== 'true');
    const copyIdleDisabled = document.getElementById('btnCopyChatLink').disabled;
    const swText = await (await fetch('./sw.js')).text();
    const badSub = (s) => s.includes('"/assets/') || s.includes("'/assets/") || s.includes('(/assets/'); const hasLeadingAssets = badSub(swText) || badSub(document.documentElement.innerHTML);
    return {
      bgHasEclipse: bgImg.includes('eclipse.webp'),
      texStatus: texRes.status,
      texType: texRes.headers.get('content-type') || '',
      hdrBackdrop: hdrStyle.backdropFilter || hdrStyle.webkitBackdropFilter || 'none',
      svgCount: svgs.length,
      svgBadCount: svgBad.length,
      copyIdleDisabled,
      swHasV18: swText.includes("const CACHE = 'aiu-deck-shell-v20';"),
      swHasTex: swText.includes('./assets/eclipse.webp'),
      hasLeadingAssets
    };
  })()`);
  check(G, 'v1 Eclipse backdrop 200 OK, zero backdrop-filter, pointer-events:none on all kintsugi SVGs, sw v20, 0 leading /assets/',
    visualAudit.bgHasEclipse && visualAudit.texStatus === 200 && visualAudit.hdrBackdrop === 'none' &&
    visualAudit.svgCount >= 12 && visualAudit.svgBadCount === 0 && visualAudit.copyIdleDisabled === true &&
    visualAudit.swHasV18 && visualAudit.swHasTex && !visualAudit.hasLeadingAssets, visualAudit);

  // (1b) v6.1.2 (cache v18 since the stage title tiers): the service worker controls the deck and serves a real navigation network-first (no stale cached shell).
  // This harness normally bypasses the service worker so its network mocks see every request. For this one
  // check the bypass is lifted: the deck is loaded through the worker, then an iframe navigation is made inside
  // its scope. workerStart > 0 means the worker's fetch handler answered the navigation. The deck entry in the
  // cache must match the file the server has right now. The bypass is restored straight after.
  await evaluate('Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 8000))]).then(() => true)');
  await S('Network.setBypassServiceWorker', { bypass: false });
  await navigate(BASE + 'index.html?swnav=1');
  await sleep(400);
  const swNav = await evaluate(`(async () => {
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 6000))]);
    for (let i = 0; i < 40 && !navigator.serviceWorker.controller; i++) await new Promise((r) => setTimeout(r, 100));
    const topNav = performance.getEntriesByType('navigation')[0];
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;left:-9999px;top:0;width:10px;height:10px;border:0';
    const loaded = new Promise((r) => { frame.onload = () => r(true); setTimeout(() => r(false), 6000); });
    frame.src = './__seed?navprobe=' + Date.now();
    document.body.appendChild(frame);
    const ok = await loaded;
    let workerStart = 0, title = '';
    try {
      const nav = frame.contentWindow.performance.getEntriesByType('navigation')[0];
      workerStart = nav ? nav.workerStart : 0;
      title = frame.contentDocument.title;
    } catch (e) { title = 'ERR ' + e.message; }
    frame.remove();
    const names = await caches.keys();
    const cache = await caches.open('aiu-deck-shell-v20');
    const liveText = await (await fetch('./index.html', { cache: 'no-store' })).text();
    let cachedText = '';
    for (let i = 0; i < 20; i++) {
      const cachedDeck = await cache.match('./index.html');
      cachedText = cachedDeck ? await cachedDeck.text() : '';
      if (cachedText === liveText) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const seedCached = !!(await cache.match('./__seed')) || (await cache.keys()).some((k) => k.url.indexOf('__seed') !== -1 || k.url.indexOf('swnav') !== -1);
    return {
      active: !!(reg && reg.active),
      controlled: !!navigator.serviceWorker.controller,
      deckViaWorker: !!topNav && topNav.workerStart > 0,
      deckBooted: !!window.__aiuDeck,
      frameLoaded: ok,
      frameTitle: title,
      viaWorker: workerStart > 0,
      shells: names.filter((n) => n.indexOf('aiu-deck-shell-') === 0),
      cachedDeckIsLive: cachedText.length > 1000 && cachedText === liveText,
      cachedDeckIsV15: cachedText.includes("dataset.partyPlaylistVersion = 'v15'"),
      seedCached
    };
  })()`);
  await S('Network.setBypassServiceWorker', { bypass: true });
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();
  check(G, 'v1b sw v20 active + controlling, deck and iframe navigations answered by the worker network-first, only the v20 shell cached and it matches the live deck',
    swNav.active && swNav.controlled && swNav.deckViaWorker && swNav.deckBooted && swNav.frameLoaded && swNav.frameTitle === 'seed' && swNav.viaWorker &&
    swNav.shells.length === 1 && swNav.shells[0] === 'aiu-deck-shell-v20' && swNav.cachedDeckIsLive && swNav.cachedDeckIsV15 && !swNav.seedCached, swNav);

  // (1c) v6.1.2: Unpublished Vault Shield toggle defaults ON, persists OFF/ON in aiu_suno_public_only_v1, deck is tagged v15.
  await click('[data-view="party"]');
  const shield = await evaluate(`(async () => {
    const b = document.getElementById('btnPublicOnlySuno');
    const snap = () => ({ pressed: b.getAttribute('aria-pressed'), state: b.dataset.state, text: b.textContent.trim(), stored: localStorage.getItem('aiu_suno_public_only_v1'), api: window.__aiuDeck.publicOnlySuno(), color: getComputedStyle(b).color, bg: getComputedStyle(b).backgroundColor });
    const initial = snap();
    b.click();
    const off = snap();
    b.click();
    const on = snap();
    const r = b.getBoundingClientRect();
    return {
      initial, off, on,
      visible: r.width > 40 && r.height >= 20,
      title: b.title,
      tagged: document.documentElement.dataset.partyPlaylistVersion,
      schema: window.__aiuDeck.sunoBridgeSchema,
      sendLabel: document.getElementById('btnSendSunoPlaylist').textContent.trim()
    };
  })()`);
  const shieldRgb = (c) => (c.match(/\d+/g) || []).slice(0, 3).map(Number);
  shield.contrastOn = Math.round(ratio(shieldRgb(shield.on.color), shieldRgb(shield.on.bg)) * 100) / 100;
  shield.contrastOff = Math.round(ratio(shieldRgb(shield.off.color), shieldRgb(shield.off.bg)) * 100) / 100;
  check(G, 'v1c Vault Shield #btnPublicOnlySuno default ON (no stored value), toggles + persists in aiu_suno_public_only_v1, >= 6.1:1 in both states, deck tagged v15',
    shield.contrastOn >= 6.1 && shield.contrastOff >= 6.1 &&
    shield.initial.pressed === 'true' && shield.initial.state === 'on' && shield.initial.text === 'Vault Shield: ON' && shield.initial.stored === null && shield.initial.api === true &&
    shield.off.pressed === 'false' && shield.off.text === 'Vault Shield: OFF' && shield.off.stored === 'off' && shield.off.api === false &&
    shield.on.pressed === 'true' && shield.on.text === 'Vault Shield: ON' && shield.on.stored === 'on' && shield.on.api === true &&
    shield.visible && /Unpublished Vault Shield is ON/.test(shield.title) && shield.tagged === 'v15' && shield.schema === 15 &&
    shield.sendLabel === 'Send to Suno Playlist', shield);

  // (2) Test SEND TO SUNO PLAYLIST empty guard when 0 played tracks
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  await click('[data-view=queue]');
  await click('#tabPlayed');
  await sleep(150);
  await click('[data-view=party]');
  await click('#btnSendSunoPlaylist');
  await sleep(150);
  const emptyGuardToast = await evaluate('document.getElementById("deckToast").textContent.trim()');
  check(G, 'v2 SEND TO SUNO PLAYLIST empty guard shows exact toast',
    emptyGuardToast === 'No played Suno tracks to export yet', { toast: emptyGuardToast });
  // EXPORT SETLIST disabled while played.length === 0 (fresh deck)
  const expEmpty = `(async () => {
    const b = document.getElementById('btnExportSetlist');
    const played = window.__aiuDeck.getState().tracks.filter((t) => t.status === 'played').length;
    b.dataset.lastCopied = '';
    b.click();
    await new Promise((r) => setTimeout(r, 60));
    return { played, disabled: b.disabled, lastCopied: b.dataset.lastCopied || '', text: b.textContent.trim(), cursor: getComputedStyle(b).cursor };
  })()`;
  const expIdle = await evaluate(expEmpty);
  check(G, 'e1 EXPORT SETLIST disabled when played.length === 0 and cannot export',
    expIdle.played === 0 && expIdle.disabled === true && expIdle.lastCopied === '' && expIdle.text !== 'COPIED ✓', expIdle);
  mkdirSync(resolve(repo, 'scratch/after-v51'), { recursive: true });
  await evaluate('document.getElementById("btnExportSetlist").scrollIntoView({ block: "center" }); true');
  await sleep(60);
  const expShot = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(repo, 'scratch/after-v51/after-' + vp + '-export-disabled.png'), Buffer.from(expShot.data, 'base64'));
  await evaluate('document.getElementById("historyDrawer").open = false; true');

  // (3) Seed Suno track + Local .mp3 track so we can test COPY CHAT LINK, PLAYED export/Suno bridge and player identity with live <audio>
  const sunoUuid = '33333333-4444-4555-8666-777777777777';
  await evaluate(`(() => {
    const inp = document.getElementById('inputSunoUrl');
    inp.value = 'https://suno.com/song/${sunoUuid}';
    document.getElementById('addLinkForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(700);
  const docNode = await S('DOM.getDocument', { depth: 1 });
  const fileInput = await S('DOM.querySelector', { nodeId: docNode.root.nodeId, selector: '#inputHostAudioFiles' });
  await S('DOM.setFileInputFiles', { nodeId: fileInput.nodeId, files: [resolve(repo, 'scratch/fixtures/tone.mp3')] });
  await sleep(600);

  // Play first track (Suno)
  await click('#btnAdvanceNext');
  // No fixed sleeps around the button: wait (<= 1500 ms each) until it is enabled, then until it shows the copy.
  await until('!document.getElementById("btnCopyChatLink").disabled', 1500);

  // Test COPY CHAT LINK on Suno track: enabled, sets data-last-copied, flashes COPIED ✓ in accent
  await click('#btnCopyChatLink');
  await until('document.getElementById("btnCopyChatLink").classList.contains("is-copied")', 1500);
  const copySuno = await evaluate(`(() => {
    const b = document.getElementById('btnCopyChatLink');
    return {
      disabled: b.disabled,
      text: b.textContent.trim(),
      isCopied: b.classList.contains('is-copied'),
      lastCopied: b.dataset.lastCopied || ''
    };
  })()`);
  check(G, 'v3 COPY CHAT LINK enabled on Suno track, sets data-last-copied, flashes COPIED ✓',
    !copySuno.disabled && copySuno.text === 'COPIED ✓' && copySuno.isCopied &&
    copySuno.lastCopied.startsWith('Now Playing: ') && copySuno.lastCopied.includes('https://suno.com/song/' + sunoUuid), copySuno);

  // Capture AFTER main deck screenshot (with Now Playing + Up Next + Obsidian/Kintsugi styling)
  mkdirSync(resolve(repo, 'scratch/after-v51'), { recursive: true });
  await evaluate('window.scrollTo(0, 0)');
  await sleep(150);
  const mainShot = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(repo, 'scratch/after-v51/after-' + vp + '.png'), Buffer.from(mainShot.data, 'base64'));

  // One track is playing but nothing is played yet: EXPORT SETLIST stays disabled
  const expPlaying = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e2 EXPORT SETLIST still disabled while a track plays but none is played',
    expPlaying.played !== 0 || expPlaying.disabled === true, expPlaying);

  // Advance to local .mp3 (moves Suno track into Played!)
  await click('#btnAdvanceNext');
  await sleep(500);
  const expAfterPlayed = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e3 EXPORT SETLIST enabled after a track has been played',
    expAfterPlayed.played >= 1 && expAfterPlayed.disabled === false, expAfterPlayed);
  await sleep(500);

  // Test COPY CHAT LINK on local .mp3 omits blob: URL
  await until('!document.getElementById("btnCopyChatLink").disabled', 1500);
  await click('#btnCopyChatLink');
  await until('(() => { const b = document.getElementById("btnCopyChatLink"); return b.classList.contains("is-copied") && (b.dataset.lastCopied || "") !== ' + JSON.stringify(copySuno.lastCopied) + '; })()', 1500);
  const copyLocal = await evaluate('document.getElementById("btnCopyChatLink").dataset.lastCopied || ""');
  check(G, 'v4 COPY CHAT LINK on local audio omits blob:/file: URL',
    copyLocal.startsWith('Now Playing: ') && !copyLocal.includes('blob:') && !copyLocal.includes(' | '), { lastCopied: copyLocal });

  // Reload keeps played history and the enabled state
  await navigate(BASE + 'index.html');
  await sleep(300);
  await installProbes();
  const expReload = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e4 EXPORT SETLIST stays enabled after reload with played history',
    expReload.played >= 1 && expReload.disabled === false, expReload);

  // Wait out the 1.5s Suno button cooldown from v2, then test Played Drawer: EXPORT SETLIST + SEND TO SUNO PLAYLIST sync fallback
  await sleep(1600);
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  await click('[data-view=queue]');
  await click('#tabPlayed');
  await sleep(150);
  const drawerContrast = await evaluate('window.__probe.contrast()');
  await click('[data-view=party]');
  await click('#btnExportSetlist');
  await sleep(150);
  const exportRes = await evaluate(`(() => {
    const b = document.getElementById('btnExportSetlist');
    return { text: b.textContent.trim(), isCopied: b.classList.contains('is-copied'), lastCopied: b.dataset.lastCopied || '' };
  })()`);
  check(G, 'v5 EXPORT SETLIST copies Discord setlist + flashes COPIED ✓',
    exportRes.text === 'COPIED ✓' && exportRes.isCopied && exportRes.lastCopied.includes(sunoUuid), exportRes);

  await click('[data-view=party]');
  await click('#btnSendSunoPlaylist');
  await sleep(150);
  const fallbackToast = await evaluate('document.getElementById("deckToast").textContent.trim()');
  check(G, 'v6 SEND TO SUNO PLAYLIST without extension shows sync fallback toast',
    fallbackToast === 'Local Suno Bridge extension not detected — setlist copied to clipboard', { toast: fallbackToast });
  await evaluate('document.getElementById("historyDrawer").open = false; true');

  // Exercise the same overflow, Esc and persistent-player checks in Studio.
  await evaluate('window.__playerRefs = [...document.querySelectorAll("iframe, audio")]; true');
  await click('#btnReset');
  const modalContrast = await evaluate('window.__probe.contrast()');
  const overflow = await evaluate('document.documentElement.scrollWidth - window.innerWidth');
  check(G, 'v7 Studio has no horizontal overflow', overflow <= 0, { overflow });
  await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  const intact = await evaluate('document.getElementById("resetModal").classList.contains("hidden") && window.__playerRefs.every(el => el === document.getElementById(el.id))');
  check(G, 'v8 Escape closes Reset and preserves all player nodes', intact, { intact });

  const mainContrast = await evaluate('window.__probe.contrast()');
  const allC = [mainContrast, drawerContrast, modalContrast].reduce(
    (a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }),
    { checked: 0, min: 99, minAt: '', failures: [] }
  );
  check(G, 'v9 WCAG AA >= 4.5:1 across kintsugi main, Played drawer, and Reset dialog',
    allC.failures.length === 0, { textNodesChecked: allC.checked, minRatio: allC.min, minAt: allC.minAt, failures: allC.failures.slice(0, 6) });

  // Clear played (tap twice) keeps partyPlaylist intact until #btnClearPartyPlaylist clears it; confirmed Reset + reload stays disabled
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  await click('[data-view=queue]');
  await click('#tabPlayed');
  await click('#btnClearPlayed');
  await click('#btnClearPlayed');
  await sleep(150);
  const keptAfterClearPlayed = await evaluate('({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, party: window.__aiuDeck.partyPlaylist().length, disabled: document.getElementById("btnExportSetlist").disabled })');
  await evaluate('document.getElementById("historyDrawer").open = false; true');
  await click('[data-view=party]');
  await click('#btnClearPartyPlaylist');
  await sleep(150);
  const expCleared = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, party: window.__aiuDeck.partyPlaylist().length, disabled: document.getElementById("btnClearPlayed") && document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e5 clearing Played keeps Party Playlist intact; New / Clear Playlist disables EXPORT SETLIST again',
    keptAfterClearPlayed.played === 0 && keptAfterClearPlayed.party >= 1 && keptAfterClearPlayed.disabled === false &&
    expCleared.played === 0 && expCleared.party === 0 && expCleared.disabled === true,
    { keptAfterClearPlayed, expCleared });
  await click('#btnReset');
  await click('#btnResetConfirm');
  await sleep(150);
  await navigate(BASE + 'index.html');
  await sleep(300);
  const expReset = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e6 EXPORT SETLIST disabled after confirmed Reset and reload',
    expReset.played === 0 && expReset.disabled === true, expReset);

  const beforeCards = workerCalls.length;
  const beforeEmbeds = embedLoads.length;
  await evaluate(`(() => {
    const field = document.getElementById('inputSunoUrl');
    field.value = 'First - @One\\nignore this\\nBad - Artist\\nSecond - @Two\\nThird - @Three';
    field.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    if (!window.__aiuDeck.autoNext()) document.getElementById('btnAutoToggle').click();
    window.__cardIds = window.__aiuDeck.getState().tracks.map(t => t.id);
    window.__refs = [...document.querySelectorAll('audio,iframe')];
    return true;
  })()`);
  const cards = await evaluate(`window.__cardIds.length === 3 && document.querySelectorAll('[data-link-id]').length === 3 &&
    document.getElementById('preCueArtist').textContent.includes('NEEDS LINK') &&
    document.getElementById('sunoPreCueFrame').getAttribute('src') === 'about:blank'`);
  check(G, 'multiline placeholders enter the queue and Up Next silently', cards, { cards });
  await click('#btnAdvanceNext');
  await until('document.getElementById("cardElapsed").textContent === "0:01"', 2500);
  const silent = await evaluate(`window.__aiuDeck.player.mode === 'placeholder' && window.__aiuDeck.player.embedDeadline === 0 &&
    window.__aiuDeck.getState().nowPlaying.id === window.__cardIds[0] && document.getElementById('btnMarkFailed').disabled &&
    document.getElementById('cardTitle').textContent === 'First' && document.getElementById('cardElapsed').textContent === '0:01'`);
  check(G, 'title card counts up with Auto-Next on, zero Worker or embed loads, Failed disabled',
    silent && workerCalls.length === beforeCards && embedLoads.length === beforeEmbeds, { silent });
  await evaluate(`(() => {
    const form = document.querySelector('#queueListContainer form');
    form.querySelector('input').value = 'https://youtu.be/abcdefghijk';
    form.requestSubmit();
    return true;
  })()`);
  await until('window.__aiuDeck.getState().tracks[2].title === "oEmbed title"', 2000);
  const linked = await evaluate(`window.__aiuDeck.getState().tracks[2].id === window.__cardIds[2] &&
    window.__aiuDeck.getState().tracks[2].trackType === 'youtube' && window.__aiuDeck.getState().tracks[2].title === 'oEmbed title'`);
  check(G, 'inline YouTube URL keeps row ID and position, resolves title', linked, { linked });
  await click('#btnAdvanceNext');
  await click('#btnAdvanceNext');
  const switched = await evaluate(`window.__aiuDeck.player.mode === 'youtube' && !window.__aiuDeck.player.embedTick &&
    document.getElementById('titleCard').classList.contains('hidden') && window.__refs.every(el => el === document.getElementById(el.id))`);
  check(G, 'manual Play Next tears down card timer without replacing any player', switched, { switched });
  await click('#btnReset');
  await click('#btnResetConfirm');
  const stopped = await evaluate(`window.__aiuDeck.player.mode === null && !window.__aiuDeck.player.embedTick &&
    window.__refs.every(el => el === document.getElementById(el.id) && (el.tagName !== 'IFRAME' || el.getAttribute('src') === 'about:blank'))`);
  check(G, 'Reset stops all players in place', stopped, { stopped });

  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors / 0 404s in v51KintsugiScenario', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}

// ---------- v6.0.1 Hotfix: 16:9 YouTube Host + Muted Stage Mirror & Hidden-Host Background Auto-Next ----------
async function v601HotfixScenario() {
  const G = 'v601-hotfix';
  phase = G;
  const errBefore = errors.length;
  await cdp.send('Target.activateTarget', { targetId: hostTargetId });
  await viewport('desktop');
  await navigate(BASE + '__seed');
  await evaluate('localStorage.clear(); sessionStorage.clear(); localStorage.setItem("aiu_worker_url", "https://aiu-dj-worker.musicman12091.workers.dev"); true');
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();

  // Open real second tab for stage.html in the same Chrome instance
  const { targetId: stageTargetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: stageSid } = await cdp.send('Target.attachToTarget', { targetId: stageTargetId, flatten: true });
  const stageHandler = (m) => {
    if (m.sessionId !== stageSid) return;
    if (m.method === 'Fetch.requestPaused') onPaused(m);
    else if (m.method === 'Network.requestWillBeSent') {
      const u = m.params.request.url;
      if (/^https?:/i.test(u) && !u.startsWith(ORIGIN)) outbound.set(m.params.requestId, { phase, method: m.params.request.method, url: u.slice(0, 120) });
    } else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) {
      errors.push({ phase, kind: 'stage.console.' + m.params.type, text: m.params.args.map((a) => a.value !== undefined ? String(a.value) : a.description || '').join(' ').slice(0, 300) });
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push({ phase, kind: 'stage.pageerror', text: ((d.exception && d.exception.description) || d.text || '').slice(0, 300) });
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      errors.push({ phase, kind: 'stage.log.' + m.params.entry.source, text: (m.params.entry.text + ' ' + (m.params.entry.url || '')).slice(0, 300) });
    }
  };
  cdp.handlers.add(stageHandler);
  const SS = (mth, prm) => cdp.send(mth, prm, stageSid);
  const evalStage = async (expr) => {
    const r = await SS('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('stage eval failed: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r.result.value;
  };
  const untilStage = async (expr, timeout) => {
    const end = Date.now() + (timeout || 5000);
    while (Date.now() < end) {
      if (await evalStage(expr)) return true;
      await sleep(80);
    }
    return false;
  };

  try {
    await SS('Page.enable');
    await SS('Runtime.enable');
    await SS('Log.enable');
    await SS('Network.enable');
    await SS('Network.setBypassServiceWorker', { bypass: true });
    await SS('Network.setCacheDisabled', { cacheDisabled: true });
    await SS('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await SS('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    const stageLoaded = cdp.waitFor((m) => m.sessionId === stageSid && m.method === 'Page.loadEventFired', 15000, 'load stage.html');
    await SS('Page.navigate', { url: BASE + 'stage.html' });
    await stageLoaded;
    await sleep(300);

    // Bring Host to front to interact via real pointer events
    await cdp.send('Target.activateTarget', { targetId: hostTargetId });
    await sleep(150);

    const idleCheck = await evaluate(`(() => {
      const btn = document.getElementById('btnStageVideoToggle');
      const cs = getComputedStyle(btn);
      const parseFn = window.__aiuDeck.parseStageVideoSetting;
      return {
        lsUnset: localStorage.getItem('aiu_stage_video') === null,
        stageVideoOn: window.__aiuDeck.stageVideo() === true,
        toggleText: btn.textContent.trim(),
        togglePressed: btn.getAttribute('aria-pressed'),
        toggleState: btn.dataset.state || '',
        toggleTitle: btn.getAttribute('title') || '',
        toggleBg: cs.backgroundColor,
        parseChecks: parseFn(null) === true && parseFn('') === true && parseFn('on') === true && parseFn('off') === false,
        keepAliveIdle: window.__aiuDeck.keepAlive()
      };
    })()`);
    const stageIdle = await evalStage(`({
      ytSrc: document.getElementById('stageYoutubeFrame').getAttribute('src'),
      ytHidden: document.getElementById('stageYoutubeWrap').hidden,
      artHidden: document.getElementById('stageArt').hidden
    })`);
    check(G, 'a0 Stage Video toggle defaults ON (crimson active) when aiu_stage_video is unset; idle Stage keeps #stageYoutubeFrame at about:blank and keep-alive idle',
      idleCheck.lsUnset && idleCheck.stageVideoOn && idleCheck.toggleText === 'Stage Video: ON' &&
      idleCheck.togglePressed === 'true' && idleCheck.toggleState === 'on' &&
      /Stage Video is ON/i.test(idleCheck.toggleTitle) && idleCheck.toggleBg === 'rgb(158, 20, 43)' &&
      idleCheck.parseChecks && !idleCheck.keepAliveIdle.active &&
      stageIdle.ytSrc === 'about:blank' && stageIdle.ytHidden && !stageIdle.artHidden,
      Object.assign({}, idleCheck, stageIdle));

    // Queue YT track + Suno track and start YT playback via real pointer click
    await evaluate(`(() => {
      document.getElementById('inputSunoUrl').value = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ\\nhttps://suno.com/song/77777777-7777-4777-8777-777777777777';
      return true;
    })()`);
    await click('#btnFetchAndSubmit');
    await sleep(300);
    await click('#btnAdvanceNext');
    await until('window.__aiuDeck.player.mode === "youtube"', 4000);
    await untilStage('document.getElementById("stageYoutubeFrame").getAttribute("src").includes("dQw4w9WgXcQ")', 4000);
    await sleep(300);

    const probeFrameExpr = (id) => `(() => {
      const f = document.getElementById(${JSON.stringify(id)});
      if (!f) return { found: false };
      f.scrollIntoView({ block: 'center' });
      const r = f.getBoundingClientRect();
      let op = 1;
      for (let e = f; e; e = e.parentElement) op *= Number(getComputedStyle(e).opacity);
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return {
        found: true,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
        aspect: Math.round((r.width / Math.max(1, r.height)) * 1000) / 1000,
        opacity: op,
        centerHitId: hit ? (hit.id || hit.tagName) : null,
        unobstructed: hit === f,
        src: f.getAttribute('src') || ''
      };
    })()`;

    const hostYtDesktop = await evaluate(probeFrameExpr('youtubeEmbedFrame'));
    const keepAlivePlay = await evaluate('window.__aiuDeck.keepAlive()');
    const stageYtActive = await evalStage(`(() => {
      const p = ${probeFrameExpr('stageYoutubeFrame')};
      p.artHidden = document.getElementById('stageArt').hidden;
      p.wrapHidden = document.getElementById('stageYoutubeWrap').hidden;
      p.status = document.getElementById('stageStatus').textContent.trim();
      return p;
    })()`);

    // Also verify mobile 412x915 Host 16:9 YouTube geometry, then restore desktop
    await viewport('mobile');
    await sleep(150);
    const hostYtMobile = await evaluate(probeFrameExpr('youtubeEmbedFrame'));
    await viewport('desktop');
    await sleep(150);

    check(G, 'a1 Host active yt-* renders unobstructed 16:9 #youtubeEmbedFrame (width>=280, height>=157, opacity 1, elementFromPoint===#youtubeEmbedFrame) on desktop & mobile + Web Audio keep-alive 0.00001 active',
      hostYtDesktop.unobstructed && hostYtDesktop.width >= 280 && hostYtDesktop.height >= 157 &&
      Math.abs(hostYtDesktop.aspect - 16 / 9) < 0.05 && hostYtDesktop.opacity === 1 &&
      hostYtMobile.unobstructed && hostYtMobile.width >= 280 && hostYtMobile.height >= 157 &&
      Math.abs(hostYtMobile.aspect - 16 / 9) < 0.05 && hostYtMobile.opacity === 1 &&
      keepAlivePlay.active && Math.abs(keepAlivePlay.gain - 0.00001) < 1e-8,
      { desktop: hostYtDesktop, mobile: hostYtMobile, keepAlive: keepAlivePlay });

    const stageParamsOk = /https:\/\/www\.youtube\.com\/embed\/dQw4w9WgXcQ\?autoplay=1&mute=1&controls=0&rel=0&playsinline=1&enablejsapi=1&start=\d+/.test(stageYtActive.src);
    check(G, 'a2 Stage mounts muted synced 16:9 #stageYoutubeFrame (autoplay=1&mute=1&controls=0&rel=0&playsinline=1&enablejsapi=1&start=<elapsed>) unobstructed with cover art hidden',
      stageParamsOk && stageYtActive.artHidden && !stageYtActive.wrapHidden &&
      stageYtActive.unobstructed && stageYtActive.width >= 280 && stageYtActive.height >= 157 &&
      Math.abs(stageYtActive.aspect - 16 / 9) < 0.05 && stageYtActive.opacity === 1,
      stageYtActive);

    // Pause on Host -> Host stays unobstructed 16:9 AND Stage receives pauseVideo postMessage
    const getStageYtCommands = () => evalStage(`new Promise((resolve) => {
      const f = document.getElementById('stageYoutubeFrame');
      if (!f || !f.contentWindow) { resolve([]); return; }
      const onMsg = (e) => {
        if (e.data && e.data.type === 'aiu-yt-commands') {
          removeEventListener('message', onMsg);
          resolve(e.data.commands || []);
        }
      };
      addEventListener('message', onMsg);
      f.contentWindow.postMessage('aiu-get-commands', '*');
      setTimeout(() => { removeEventListener('message', onMsg); resolve([]); }, 1200);
    })`);

    await click('#btnPauseResume');
    await untilStage('document.getElementById("stageStatus").textContent.trim() === "PAUSED / CUED"', 3000);
    await sleep(150);
    const hostYtPaused = await evaluate(probeFrameExpr('youtubeEmbedFrame'));
    const cmdsPaused = await getStageYtCommands();
    await click('#btnPauseResume');
    await untilStage('document.getElementById("stageStatus").textContent.trim() === "NOW PLAYING"', 3000);
    await sleep(150);
    const cmdsResumed = await getStageYtCommands();

    check(G, 'a3 Pause keeps Host 16:9 video unobstructed and sends pauseVideo to Stage #stageYoutubeFrame; Resume sends playVideo',
      hostYtPaused.unobstructed && hostYtPaused.width >= 280 && hostYtPaused.height >= 157 &&
      cmdsPaused.some((c) => c.includes('pauseVideo')) && cmdsResumed.some((c) => c.includes('playVideo')),
      { hostPausedUnobstructed: hostYtPaused.unobstructed, cmdsPaused, cmdsResumed });

    // v6.0.2 anti-jitter / zero-ghosting stability check across 5 consecutive 1s snapshot ticks while Stage Video is ON
    await evalStage(`(() => {
      const main = document.querySelector('.stage-main');
      const info = document.querySelector('.stage-info');
      const eyebrow = document.querySelector('.stage-info .eyebrow');
      const title = document.getElementById('stageTitle');
      const artist = document.getElementById('stageArtist');
      const lyr = document.getElementById('stageLyrics');
      const wrap = document.getElementById('stageYoutubeWrap');
      const frame = document.getElementById('stageYoutubeFrame');
      window.__v602Probe = {
        refs: {
          info, eyebrow, title, artist, lyr, wrap, frame,
          titleText: title && title.firstChild,
          artistText: artist && artist.firstChild,
          lyrText: lyr && lyr.firstChild
        },
        childListMutations: 0,
        charDataMutations: 0
      };
      const obs = new MutationObserver((list) => {
        for (const m of list) {
          if (m.type === 'childList') window.__v602Probe.childListMutations++;
          else if (m.type === 'characterData') window.__v602Probe.charDataMutations++;
        }
      });
      obs.observe(main, { childList: true, subtree: true, characterData: true });
      window.__v602Probe.obs = obs;
      return true;
    })()`);

    const tickSamples = [];
    let prevIssuedAt = await evalStage('(window.AiuBroadcast.read() || {}).issuedAt || 0');
    const stabilityDeadline = Date.now() + 9000;
    while (tickSamples.length < 5 && Date.now() < stabilityDeadline) {
      await sleep(120);
      const curIssuedAt = await evalStage('(window.AiuBroadcast.read() || {}).issuedAt || 0');
      if (curIssuedAt <= prevIssuedAt) continue;
      prevIssuedAt = curIssuedAt;
      await sleep(40);
      const sample = await evalStage(`(() => {
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left * 1000) / 1000, y: Math.round(r.top * 1000) / 1000, w: Math.round(r.width * 1000) / 1000, h: Math.round(r.height * 1000) / 1000 };
        };
        const p = window.__v602Probe;
        const info = document.querySelector('.stage-info');
        const eyebrows = [...document.querySelectorAll('.stage-main .eyebrow')];
        const titles = [...document.querySelectorAll('#stageTitle, .stage-info h1')];
        const uniqueTitles = [...new Set(titles)];
        const frame = document.getElementById('stageYoutubeFrame');
        const wrap = document.getElementById('stageYoutubeWrap');
        const csInfo = getComputedStyle(info);
        const fr = rect(frame);
        return {
          issuedAt: (window.AiuBroadcast.read() || {}).issuedAt || 0,
          nowPlayingHeadings: eyebrows.length,
          nowPlayingText: eyebrows.map((e) => e.textContent.trim().toUpperCase()),
          titleCount: uniqueTitles.length,
          infoColumns: document.querySelectorAll('.stage-info').length,
          ytWraps: document.querySelectorAll('#stageYoutubeWrap').length,
          ytFrames: document.querySelectorAll('#stageYoutubeFrame').length,
          wrapHidden: wrap.hidden,
          infoRect: rect(info),
          headingRect: rect(eyebrows[0]),
          titleRect: rect(uniqueTitles[0]),
          artistRect: rect(document.getElementById('stageArtist')),
          lyricsRect: rect(document.getElementById('stageLyrics')),
          frameRect: fr,
          frameAspect: Math.round((fr.w / Math.max(1, fr.h)) * 10000) / 10000,
          sameNodes: p.refs.info === info && p.refs.eyebrow === eyebrows[0] &&
            p.refs.title === uniqueTitles[0] && p.refs.titleText === uniqueTitles[0].firstChild &&
            p.refs.artistText === document.getElementById('stageArtist').firstChild &&
            p.refs.lyrText === document.getElementById('stageLyrics').firstChild &&
            p.refs.wrap === wrap && p.refs.frame === frame,
          childListMutations: p.childListMutations,
          charDataMutations: p.charDataMutations,
          contain: csInfo.contain,
          transitionDuration: csInfo.transitionDuration,
          transform: csInfo.transform
        };
      })()`);
      tickSamples.push(sample);
    }
    await evalStage('if (window.__v602Probe && window.__v602Probe.obs) window.__v602Probe.obs.disconnect(); true');

    const maxDrift = (arr) => arr.length ? Math.round((Math.max(...arr) - Math.min(...arr)) * 1000) / 1000 : 999;
    const driftSummary = {
      ticksCaptured: tickSamples.length,
      allOneHeading: tickSamples.every((s) => s.nowPlayingHeadings === 1 && s.nowPlayingText[0] === 'NOW PLAYING'),
      allOneTitle: tickSamples.every((s) => s.titleCount === 1 && s.infoColumns === 1 && s.ytWraps === 1 && s.ytFrames === 1 && !s.wrapHidden),
      infoDriftX: maxDrift(tickSamples.map((s) => s.infoRect.x)),
      infoDriftW: maxDrift(tickSamples.map((s) => s.infoRect.w)),
      headingDriftX: maxDrift(tickSamples.map((s) => s.headingRect.x)),
      titleDriftX: maxDrift(tickSamples.map((s) => s.titleRect.x)),
      artistDriftX: maxDrift(tickSamples.map((s) => s.artistRect.x)),
      lyricsDriftX: maxDrift(tickSamples.map((s) => s.lyricsRect.x)),
      frameDriftX: maxDrift(tickSamples.map((s) => s.frameRect.x)),
      frameDriftW: maxDrift(tickSamples.map((s) => s.frameRect.w)),
      frameDriftH: maxDrift(tickSamples.map((s) => s.frameRect.h)),
      strict16x9: tickSamples.every((s) => Math.abs(s.frameAspect - 16 / 9) < 0.01),
      nodesPreserved: tickSamples.every((s) => s.sameNodes && s.childListMutations === 0 && s.charDataMutations === 0),
      cssIsolated: tickSamples.length > 0 && /layout/.test(tickSamples[0].contain) && /style/.test(tickSamples[0].contain) &&
        tickSamples[0].transitionDuration === '0s' && tickSamples[0].transform === 'none'
    };
    check(G, 'a3b Stage Video ON stability across 5 consecutive 1s snapshot ticks: 1 NOW PLAYING heading, 1 title element, 0px horizontal drift, strict 16:9 frame, 0 DOM node rebuilds',
      driftSummary.ticksCaptured === 5 && driftSummary.allOneHeading && driftSummary.allOneTitle &&
      driftSummary.infoDriftX === 0 && driftSummary.infoDriftW === 0 &&
      driftSummary.headingDriftX === 0 && driftSummary.titleDriftX === 0 &&
      driftSummary.artistDriftX === 0 && driftSummary.lyricsDriftX === 0 &&
      driftSummary.frameDriftX === 0 && driftSummary.frameDriftW === 0 && driftSummary.frameDriftH === 0 &&
      driftSummary.strict16x9 && driftSummary.nodesPreserved && driftSummary.cssIsolated,
      driftSummary);

    // Toggle Stage Video OFF -> about:blank (and 0px horizontal shift on .stage-info + dark inactive button state); toggle ON -> re-mounts muted with start=<elapsed>; non-YT & Stop -> about:blank + keep-alive stopped
    const infoXBeforeToggle = tickSamples.length ? tickSamples[0].infoRect.x : -1;
    await click('#btnStageVideoToggle');
    await untilStage('document.getElementById("stageYoutubeFrame").getAttribute("src") === "about:blank"', 3000);
    const hostBtnOff = await evaluate(`(() => {
      const b = document.getElementById('btnStageVideoToggle');
      return { ls: localStorage.getItem('aiu_stage_video'), text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed'), state: b.dataset.state, bg: getComputedStyle(b).backgroundColor };
    })()`);
    const stageToggleOff = await evalStage('({ src: document.getElementById("stageYoutubeFrame").getAttribute("src"), wrapHidden: document.getElementById("stageYoutubeWrap").hidden, artHidden: document.getElementById("stageArt").hidden, infoX: Math.round(document.querySelector(".stage-info").getBoundingClientRect().left * 1000) / 1000 })');
    await click('#btnStageVideoToggle');
    await untilStage('document.getElementById("stageYoutubeFrame").getAttribute("src").includes("dQw4w9WgXcQ")', 3000);
    const hostBtnOn = await evaluate(`(() => {
      const b = document.getElementById('btnStageVideoToggle');
      return { ls: localStorage.getItem('aiu_stage_video'), text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed'), state: b.dataset.state, bg: getComputedStyle(b).backgroundColor };
    })()`);
    const stageToggleOnSrc = await evalStage('document.getElementById("stageYoutubeFrame").getAttribute("src")');
    const startMatch = /[?&]start=(\d+)/.exec(stageToggleOnSrc);
    const startElapsed = startMatch ? Number(startMatch[1]) : -1;

    await click('#btnAdvanceNext');
    await until('window.__aiuDeck.player.mode === "embed"', 4000);
    await untilStage('document.getElementById("stageYoutubeFrame").getAttribute("src") === "about:blank"', 3000);
    const stageOnSuno = await evalStage('document.getElementById("stageYoutubeFrame").getAttribute("src")');

    await click('#btnStopBroadcast');
    const afterStop = await evaluate('({ mode: window.__aiuDeck.player.mode, keepAlive: window.__aiuDeck.keepAlive() })');
    const stageOnStop = await evalStage('document.getElementById("stageYoutubeFrame").getAttribute("src")');

    check(G, 'a4 Stage #stageYoutubeFrame blanks to about:blank on toggle OFF (button dark/OFF, 0px stage-info column shift), non-YT, and Stop; re-mounts synced start=<elapsed> on toggle ON (crimson/ON); Stop halts Web Audio keep-alive',
      stageToggleOff.src === 'about:blank' && stageToggleOff.wrapHidden && !stageToggleOff.artHidden &&
      stageToggleOff.infoX === infoXBeforeToggle &&
      hostBtnOff.ls === 'off' && hostBtnOff.text === 'Stage Video: OFF' && hostBtnOff.pressed === 'false' && hostBtnOff.state === 'off' && hostBtnOff.bg === 'rgb(25, 17, 41)' &&
      hostBtnOn.ls === 'on' && hostBtnOn.text === 'Stage Video: ON' && hostBtnOn.pressed === 'true' && hostBtnOn.state === 'on' && hostBtnOn.bg === 'rgb(158, 20, 43)' &&
      startElapsed >= 1 && stageOnSuno === 'about:blank' && stageOnStop === 'about:blank' &&
      afterStop.mode === null && !afterStop.keepAlive.active,
      { stageToggleOff, infoXBeforeToggle, hostBtnOff, hostBtnOn, startElapsed, stageOnSuno, stageOnStop, keepAliveAfterStop: afterStop.keepAlive });

    // (b) Background Auto-Next + 0 Hold stall + 0 HOST CONNECTION LOST while index.html is hidden behind stage.html
    await click('#btnReset');
    await click('#btnResetConfirm');
    await sleep(200);
    await evaluate(`(() => {
      document.getElementById('inputSunoUrl').value = [
        'https://www.youtube.com/watch?v=ytdur000001',
        'https://suno.com/song/88888888-8888-4888-8888-888888888888',
        'https://suno.com/song/99999999-9999-4999-8999-999999999999'
      ].join('\\n');
      return true;
    })()`);
    await click('#btnFetchAndSubmit');
    await until('window.__aiuDeck.getState().tracks.length === 3 && window.__aiuDeck.getState().tracks[1].durationSeconds === 1', 4000);
    if (!(await evaluate('window.__aiuDeck.autoNext()'))) await click('#btnAutoToggle');

    // Start Track 1 (yt-ytdur000001) via real gesture, then immediately bring stage.html to front so index.html is hidden
    await click('#btnAdvanceNext');
    await until('window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.songUuid === "yt-ytdur000001"', 3000);

    // Focus stage.html tab -> index.html becomes hidden in real Chromium
    await cdp.send('Target.activateTarget', { targetId: stageTargetId });
    await sleep(200);
    const hostHiddenAtStart = await evaluate(`(() => {
      window.__rafWhileHidden = 0;
      requestAnimationFrame(() => { window.__rafWhileHidden++; });
      return { hidden: document.hidden, vis: document.visibilityState };
    })()`);

    const bgStart = Date.now();
    const statusSamples = [];
    let holdEverTrue = false;
    let sawTrack2At = 0;
    let sawTrack3At = 0;
    let capturedYtDuration = null;

    // Track 1 is a 2 s YouTube stub that never reports ENDED: wall clock at 2 s + 5 s grace.
    // Track 2 is a 1 s Suno song: 1 s + the 15 s end buffer, counted from its frame load.
    while (Date.now() - bgStart < 30000) {
      await sleep(250);
      const stSample = await evalStage('({ status: document.getElementById("stageStatus").textContent.trim(), title: document.getElementById("stageTitle").textContent.trim() })');
      statusSamples.push(stSample.status);
      const hSample = await evaluate(`(() => {
        const s = window.__aiuDeck.getState();
        const t1 = s.tracks.find((t) => t.songUuid === 'yt-ytdur000001');
        return {
          hidden: document.hidden,
          hold: !!window.__aiuDeck.player.embedHold,
          npUuid: s.nowPlaying ? s.nowPlaying.songUuid : null,
          t1Dur: t1 ? t1.durationSeconds : null,
          workerTicks: window.__aiuDeck.player.workerTicks || 0,
          rafWhileHidden: window.__rafWhileHidden || 0
        };
      })()`);
      if (hSample.hold) holdEverTrue = true;
      if (hSample.t1Dur) capturedYtDuration = hSample.t1Dur;
      if (!sawTrack2At && hSample.npUuid === '88888888-8888-4888-8888-888888888888') sawTrack2At = Date.now() - bgStart;
      if (!sawTrack3At && hSample.npUuid === '99999999-9999-4999-8999-999999999999') {
        sawTrack3At = Date.now() - bgStart;
        // Stay hidden at least >6s total so we exceed stage.js's 5000ms freshness window before finishing
        if (Date.now() - bgStart >= 6500) break;
      }
    }

    await untilStage('document.getElementById("stageTitle").textContent.includes("99999999")', 3000);
    const finalStageTitle = await evalStage('document.getElementById("stageTitle").textContent.trim()');
    const finalHost = await evaluate('({ hidden: document.hidden, vis: document.visibilityState, raf: window.__rafWhileHidden || 0, workerTicks: window.__aiuDeck.player.workerTicks || 0 })');
    const lostCount = statusSamples.filter((s) => s === 'HOST CONNECTION LOST').length;

    check(G, 'b1 YouTube infoDelivery info.duration captured into track.durationSeconds while index.html is hidden behind stage.html',
      hostHiddenAtStart.hidden === true && hostHiddenAtStart.vis === 'hidden' && capturedYtDuration === 2,
      { hostHiddenAtStart, capturedYtDuration, finalHost });

    check(G, 'b2 Hidden Host Auto-Next advances Track 1 (YT wall-clock) -> Track 2 (Suno) -> Track 3 on time with 0 Hold stall and 0 HOST CONNECTION LOST across >10s hidden window',
      sawTrack2At > 6000 && sawTrack2At < 10500 && sawTrack3At - sawTrack2At > 15000 && sawTrack3At - sawTrack2At < 19500 && sawTrack3At < 30000 &&
      !holdEverTrue && lostCount === 0 && /99999999/.test(finalStageTitle),
      { sawTrack2AtMs: sawTrack2At, sawTrack3AtMs: sawTrack3At, holdEverTrue, lostCount, samplesChecked: statusSamples.length, finalStageTitle, rafWhileHidden: finalHost.raf, workerTicks: finalHost.workerTicks });

    await cdp.send('Target.activateTarget', { targetId: hostTargetId });
    await click('#btnReset');
    await click('#btnResetConfirm');
    await sleep(150);
    const keepAliveAfterReset = await evaluate('window.__aiuDeck.keepAlive()');
    check(G, 'b3 Reset also stops Web Audio keep-alive', !keepAliveAfterReset.active, keepAliveAfterReset);
  } finally {
    cdp.handlers.delete(stageHandler);
    try { await cdp.send('Target.closeTarget', { targetId: stageTargetId }); } catch (e) {}
    await cdp.send('Target.activateTarget', { targetId: hostTargetId });
  }

  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors across 2-window Host + Stage run', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}

// ---------- palette matrix ----------
function paletteMatrix() {
  const surfaces = { '#07050D': 'surface-0', '#0D0915': 'surface-1', '#191129': 'surface-2' };
  const rows = [];
  for (const [bg, name] of Object.entries(surfaces)) {
    rows.push(['#F8F6FA body text on ' + name, ratio(hex('#F8F6FA'), hex(bg)), 7]);
    rows.push(['#D6CFE2 muted text on ' + name, ratio(hex('#D6CFE2'), hex(bg)), 4.5]);
    rows.push(['#C5AAFF accent on ' + name, ratio(hex('#C5AAFF'), hex(bg)), 4.5]);
    rows.push(['#CEBCFF link on ' + name, ratio(hex('#CEBCFF'), hex(bg)), 4.5]);
    rows.push(['#9984DC focus ring vs ' + name + ' (non-text)', ratio(hex('#9984DC'), hex(bg)), 3]);
  }
  rows.push(['#FFFFFF on crimson #9E142B', ratio(hex('#FFFFFF'), hex('#9E142B')), 4.5]);
  rows.push(['#FFFFFF on crimson hover #B11C38', ratio(hex('#FFFFFF'), hex('#B11C38')), 4.5]);
  rows.push(['#FFFFFF on indigo #2B1E5C', ratio(hex('#FFFFFF'), hex('#2B1E5C')), 4.5]);
  rows.push(['#FFFFFF on indigo hover #402B7B', ratio(hex('#FFFFFF'), hex('#402B7B')), 4.5]);
  rows.push(['#07050D on accent #C5AAFF', ratio(hex('#07050D'), hex('#C5AAFF')), 4.5]);
  rows.push(['#07050D on accent #A38ADA', ratio(hex('#07050D'), hex('#A38ADA')), 4.5]);
  rows.push(['accent #C5AAFF on surface-1 #0D0915 (runtime pill)', ratio(hex('#C5AAFF'), hex('#0D0915')), 4.5]);
  rows.push(['v5.0 #FFFFFF on blood crimson core #9E142B', ratio(hex('#FFFFFF'), hex('#9E142B')), 6.1]);
  rows.push(['v5.0 #FFFFFF on blood crimson top #B11C38', ratio(hex('#FFFFFF'), hex('#B11C38')), 6.1]);
  rows.push(['v5.0 #07050D on accent #9984DC', ratio(hex('#07050D'), hex('#9984DC')), 4.5]);
  rows.push(['v5.0 accent #E8DEFF on obsidian #07050D', ratio(hex('#E8DEFF'), hex('#07050D')), 4.5]);
  rows.push(['Indigo edge vs card', ratio(hex('#9984DC'), hex('#0D0915')), 3]);
  for (const [label, r, need] of rows) check('palette', label + ' = ' + r.toFixed(2) + ':1 (need ' + need + ')', r >= need);
}

// ---------- main ----------
// Default 90s; slower machines can raise it with VERIFY_TIMEOUT_S (run-browser-verify.sh passes it on).
const LIMIT_S = Number(process.env.VERIFY_TIMEOUT_S) > 0 ? Number(process.env.VERIFY_TIMEOUT_S) : 150;
const hardStop = setTimeout(() => { console.log('HARD STOP at ' + (LIMIT_S - 1) + 's'); shutdown(124); }, (LIMIT_S - 1) * 1000);
try {
  paletteMatrix();
  cdp = new CDP(await wsUrl());
  await cdp.open();
  await setupPage();
  log('chrome ready');
  for (const vp of ['desktop', 'mobile']) {
    await deckScenario(vp);
    await hostDropperScenario(vp);
    await v5AfterpartyScenario(vp);
    await v51KintsugiScenario(vp);
    await submitScenario(vp);
  }
  await v601HotfixScenario();
} catch (err) {
  check('harness', 'run completed', false, String(err && err.stack || err).slice(0, 600));
}
clearTimeout(hardStop);
await sleep(300);
const leaked = [...outbound.entries()].filter(([id]) => !pausedIds.has(id)).map(([, v]) => v);
check('network', '0 leaked outbound requests (' + outbound.size + ' non-local requests seen, all intercepted; ' + workerCalls.length + ' mocked Worker, ' + externalBlocked.length + ' blocked third-party)', leaked.length === 0, leaked.length ? leaked.slice(0, 8) : 'leaked=0');
const failed = results.filter((r) => !r.pass);
writeFileSync(resolve(repo, 'scratch/verify-results.json'), JSON.stringify({ at: new Date().toISOString(), results, errors, embedLoads, workerCalls: workerCalls.map((c) => Object.assign({}, c, { body: c.body && c.body.replace(/"pin":"\d{4}"/, '"pin":"••••"') })), externalBlocked, outbound: [...outbound.values()] }, null, 2));
log('SUMMARY ' + (results.length - failed.length) + '/' + results.length + ' passed; errors=' + errors.length + '; worker calls=' + workerCalls.length + ' (mocked); third-party=' + externalBlocked.length + ' (blocked)');
shutdown(failed.length ? 1 : 0);
