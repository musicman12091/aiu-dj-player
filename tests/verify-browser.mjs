#!/usr/bin/env node
// Seeded browser verification for the deck and submit.html (v4.1).
// Drives the box's local Google Chrome over the DevTools protocol on port 9343
// using Node's built-in WebSocket: no Playwright/Puppeteer install.
// All non-local network is intercepted: Suno embeds get a stub page, the Worker
// gets a mock, everything else gets an empty 204. Nothing reaches production.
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

let cdp, sid;
const errors = [];          // console.error, uncaught exceptions, Log errors
const embedLoads = [];      // every Suno embed URL any frame requested
const workerCalls = [];     // mock Worker requests
const externalBlocked = []; // other third-party requests (answered 204)
let phase = 'boot';

const cors = [
  { name: 'Access-Control-Allow-Origin', value: '*' },
  { name: 'Access-Control-Allow-Headers', value: '*' },
  { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' }
];
const b64 = (s) => Buffer.from(s).toString('base64');

function mockWorker(url, method) {
  const u = new URL(url);
  if (method === 'OPTIONS') return { status: 204, body: '' };
  if (u.pathname === '/queue' && method === 'GET') return { status: 200, body: JSON.stringify({ ok: true, data: null }) };
  if (u.pathname === '/queue') return { status: 200, body: JSON.stringify({ ok: true, updatedAt: Date.now() }) };
  if (u.pathname === '/playlist') {
    return { status: 200, body: JSON.stringify({ ok: true, submissionsOpen: true, nowPlaying: null, queue: [], upNext: [], recent: [], pendingCount: 0 }) };
  }
  return { status: 200, body: JSON.stringify({ ok: false, error: 'mock' }) };
}

async function onPaused(m) {
  const p = m.params;
  const url = p.request.url;
  const method = p.request.method;
  try {
    if (url.startsWith(ORIGIN) || !/^https?:/i.test(url)) {
      await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, m.sessionId);
    } else if (/^https:\/\/suno\.com\/embed\//.test(url)) {
      embedLoads.push({ phase, url, at: Date.now() });
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: b64('<!doctype html><title>Suno embed stub</title><body style="margin:0;background:#111;color:#eee;font:12px sans-serif">stub embed</body>') }, m.sessionId);
    } else if (/workers\.dev/.test(url)) {
      workerCalls.push({ phase, method, url });
      const r = mockWorker(url, method);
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
const KEEP = { unrelated_app_key: 'keep-me', aiu_resolve_cache_v2: '{}', aiu_worker_url: 'https://aiu-dj-worker.musicman12091.workers.dev' };
const LIST_KEYS = ['aiu_a57_dj_deck_v2'].concat(Object.keys(LEGACY));

async function seed() {
  await navigate(BASE + '__seed');
  const data = Object.assign({}, LEGACY, KEEP, { aiu_a57_dj_deck_v2: JSON.stringify(seedState()) });
  await evaluate('localStorage.clear(); sessionStorage.clear(); const d = ' + JSON.stringify(data) + '; for (const k in d) localStorage.setItem(k, d[k]); true');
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

  // (b) visible tags + (f) contrast on every tab
  const hits = await evaluate('window.__probe.tagScan()');
  check(G, 'b no visible aiu/aui/"AI: Underground"', hits.length === 0, hits.length ? hits : 'title="' + (await evaluate('document.title')) + '"');
  const contrast = [];
  for (const tab of ['#tabPending', '#tabPlaylist', '#tabPlayed', '#tabFailed']) {
    await click(tab);
    contrast.push(await evaluate('window.__probe.contrast()'));
    if (tab === '#tabPlaylist') { await evaluate('window.scrollTo(0, 0)'); await shot('deck-' + vp + '-playlist'); }
  }

  // (c) one unconfirmed Reset click keeps everything
  phase = G + '/reset-unconfirmed';
  const keysBefore = await evaluate(keysExpr);
  await click('#btnReset');
  const modalOpen = await evaluate('!document.getElementById("resetModal").classList.contains("hidden")');
  contrast.push(await evaluate('window.__probe.contrast()')); // modal open
  await shot('deck-' + vp + '-reset-dialog');
  st = await evaluate(stateExpr);
  const keysMid = await evaluate(keysExpr);
  check(G, 'c1 single Reset click only opens the confirm dialog; lists + legacy keys intact',
    modalOpen && st.tracks === 8 && st.np === 'trk_seed_0' && LIST_KEYS.every((k) => keysMid[k] !== null && keysMid[k] === keysBefore[k]),
    { modalOpen, tracks: st.tracks, listKeysPresent: LIST_KEYS.filter((k) => keysMid[k] !== null).length + '/' + LIST_KEYS.length });
  await click('#btnResetCancel');
  await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  st = await evaluate(stateExpr);
  check(G, 'c2 Cancel closes the dialog without wiping', (await evaluate('document.getElementById("resetModal").classList.contains("hidden")')) && st.tracks === 8);

  // (d) Next works (real click), ended pauses by default
  phase = G + '/next';
  const e0 = embedLoads.length;
  await click('#btnAdvanceNext');
  await until('window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.id === "trk_seed_1"', 4000);
  st = await evaluate(stateExpr);
  check(G, 'd4 Next advances and requests playback (user gesture)',
    st.np === 'trk_seed_1' && /\/embed\/11111111-/.test(st.src) && /autoplay=1/.test(st.src) && st.played.includes('trk_seed_0') && st.cue === 'trk_seed_2',
    { np: st.np, src: st.src, cue: st.cue });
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
  const domCounts = await evaluate('["countIncoming","countQueued","countPlayed","countFailed"].map((id) => document.getElementById(id).textContent.trim())');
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

  // (f) + (a)
  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f WCAG AA text contrast (4.5:1 normal, 3:1 large) across 4 tabs, dialog, playback, empty state',
    all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}

// ---------- submit.html scenario ----------
async function submitScenario(vp) {
  const G = 'submit/' + vp;
  phase = G;
  await viewport(vp);
  await navigate(BASE + '__seed');
  await evaluate('localStorage.clear(); true');
  const errBefore = errors.length;
  const posts = () => workerCalls.filter((c) => c.method === 'POST' && c.phase === G).length;
  await navigate(BASE + 'submit.html');
  await sleep(600);
  await installProbes();
  const contrast = [await evaluate('window.__probe.contrast()')];
  const hits = await evaluate('window.__probe.tagScan()');
  check(G, 'b no visible aiu/aui/"AI: Underground"', hits.length === 0, hits.length ? hits : 'title="' + (await evaluate('document.title')) + '"');
  check(G, 'e0 back link to index.html', await evaluate('document.getElementById("linkBackToDeck").getAttribute("href") === "./index.html"'));

  const setUrl = (u) => evaluate('(() => { const el = document.getElementById("upUrl"); el.value = ' + JSON.stringify(u) + '; el.dispatchEvent(new Event("input", { bubbles: true })); const p = window.__submitPage.payload(); return { ok: !!p, kind: p && p.source.kind, url: p && p.source.url, status: document.getElementById("upStatus").className, msg: document.getElementById("upStatus").textContent, copy: !document.getElementById("upCopy").disabled, send: !document.getElementById("upSend").disabled }; })()');
  const valid = [
    ['https://suno.com/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'suno'],
    ['suno.com/s/AbCd1234', 'suno'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube'],
    ['https://youtu.be/dQw4w9WgXcQ', 'youtube'],
    ['https://m.youtube.com/shorts/dQw4w9WgXcQ', 'youtube'],
    ['https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=x', 'youtube']
  ];
  const vOut = [];
  for (const [u, kind] of valid) { const r = await setUrl(u); vOut.push(r.ok && r.kind === kind && r.status === 'theme-ok' && r.copy && !r.send); }
  check(G, 'e1 accepts valid Suno + YouTube links (6/6), Send stays disabled', vOut.every(Boolean), vOut.filter(Boolean).length + '/' + vOut.length);
  const invalid = ['https://evil.example/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'javascript:alert(1)', 'https://suno.com/playlist/abc', 'https://suno.com/song/not-a-uuid',
    'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/playlist?list=PL123', 'ftp://suno.com/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'https://suno.com.evil.example/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'];
  const iOut = [];
  for (const u of invalid) { const r = await setUrl(u); iOut.push(!r.ok && r.status === 'theme-err' && !r.copy && !r.send); }
  contrast.push(await evaluate('window.__probe.contrast()')); // error state visible
  check(G, 'e2 rejects invalid / foreign / playlist links (8/8)', iOut.every(Boolean), iOut.filter(Boolean).length + '/' + iOut.length);
  await setUrl('');

  // Real files through the file picker
  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: '#upFile' });
  const pick = async (name) => {
    await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/' + name)] });
    await sleep(250);
    return evaluate('(() => { const p = window.__submitPage.payload(); const a = document.getElementById("upPreview"); return { ok: !!p, mime: p && p.source.file.mimeType, ext: p && p.source.file.extension, status: document.getElementById("upStatus").className, src: a.getAttribute("src") || "", paused: a.paused, loop: a.loop, live: window.__submitPage.liveObjectUrls(), send: !document.getElementById("upSend").disabled }; })()');
  };
  const fileOut = {};
  let prevSrc = '';
  let revokedOnReplace = true;
  for (const f of ['tone.wav', 'tone.ogg', 'tone.mp3']) {
    if (!existsSync(resolve(repo, 'scratch/fixtures/' + f))) { fileOut[f] = 'fixture missing'; continue; }
    const r = await pick(f);
    fileOut[f] = r.ok && r.status !== 'theme-err' && /^blob:/.test(r.src) && r.paused && !r.loop && r.live === 1 && !r.send ? r.mime : 'FAIL ' + JSON.stringify(r);
    if (prevSrc) {
      phase = G + '/probe-revoked-fetch';
      const gone = await evaluate('fetch(' + JSON.stringify(prevSrc) + ').then(() => false, () => true)');
      revokedOnReplace = revokedOnReplace && gone;
      await sleep(50);
      phase = G;
    }
    prevSrc = r.src;
  }
  const meta = await until('(() => { const p = window.__submitPage.payload(); return p && p.source.file && p.source.file.durationSeconds > 0; })()', 3000);
  contrast.push(await evaluate('window.__probe.contrast()')); // file ready + preview
  await evaluate('document.getElementById("uploaderCard").scrollIntoView({ block: "start" })');
  await shot('submit-' + vp + '-file-ready');
  check(G, 'e3 accepts real .wav/.ogg/.mp3 files with local preview (no autoplay/loop)', Object.values(fileOut).every((v) => /^audio\//.test(v)), fileOut);
  check(G, 'e4 previous preview URL revoked on replacement (1 live object URL max)', revokedOnReplace && prevSrc !== '', { revokedOnReplace, durationRead: meta });

  // Download + copy the JSON payload
  for (const f of readdirSync(downloads)) rmSync(join(downloads, f), { force: true });
  await click('#upDownload');
  let dl = null;
  for (let i = 0; i < 30 && !dl; i++) { const f = readdirSync(downloads).filter((n) => n.endsWith('.json')); if (f.length) dl = f[0]; else await sleep(100); }
  let dlOk = false;
  if (dl) { try { const j = JSON.parse(readFileSync(join(downloads, dl), 'utf8')); dlOk = j.schema === 'dj-deck.submission/v1' && j.source.kind === 'file' && j.source.file.sizeBytes > 0; } catch (err) { dlOk = false; } }
  await click('#upCopy');
  const copyMsg = await evaluate('document.getElementById("upStatus").textContent');
  check(G, 'e5 JSON payload downloads (schema dj-deck.submission/v1) and Copy reports honestly', dlOk && /copied|Copy is blocked/.test(copyMsg), { download: dl, copy: copyMsg });

  // Invalid real files
  const bad = {};
  for (const f of ['notes.txt', 'tone.flac']) { const r = await pick(f); bad[f] = !r.ok && r.status === 'theme-err' && r.src === '' && r.live === 0; }
  check(G, 'e6 rejects .txt and .flac picks (and releases the old preview)', Object.values(bad).every(Boolean), bad);

  // MIME variants + size guards through the same change handler (DataTransfer)
  const mimeCases = await evaluate('(() => { const put = (name, type, size) => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(size === undefined ? 64 : size)], name, { type })); const el = document.getElementById("upFile"); el.files = dt.files; el.dispatchEvent(new Event("change", { bubbles: true })); const p = window.__submitPage.payload(); return { ok: !!p, status: document.getElementById("upStatus").className, msg: document.getElementById("upStatus").textContent }; };' +
    'const r = {}; r.wav = put("a.wav", "audio/wav").ok; r.xwav = put("b.wav", "audio/x-wav").ok; r.ogg = put("c.ogg", "audio/ogg").ok; r.mpeg = put("d.mp3", "audio/mpeg").ok;' +
    'r.rejectMp3AsVideo = !put("e.mp3", "video/mp4").ok; r.rejectWavNoMime = !put("f.wav", "").ok; r.rejectExeAsAudio = !put("g.exe", "audio/mpeg").ok; r.rejectOggAsMpeg = !put("h.ogg", "audio/mpeg").ok; r.rejectEmpty = !put("i.mp3", "audio/mpeg", 0).ok;' +
    'const big = put("big.mp3", "audio/mpeg", 26 * 1024 * 1024); r.warnOver25MB = big.ok && big.status === "theme-notice" && /Large file/.test(big.msg);' +
    'const v = window.__submitPage.validateFile({ name: "huge.wav", type: "audio/wav", size: 250 * 1024 * 1024 }); r.rejectOver200MB = !v.ok && /limit/.test(v.error); return r; })()');
  check(G, 'e7 MIME variants (audio/wav, audio/x-wav, audio/ogg, audio/mpeg) + mismatches + size warnings', Object.values(mimeCases).every(Boolean), mimeCases);
  contrast.push(await evaluate('window.__probe.contrast()')); // size warning visible

  // Honesty guard with SUBMISSION_ENDPOINT = ""
  const honesty = await evaluate('(async () => { const btn = document.getElementById("upSend"); const before = { disabled: btn.disabled, endpoint: window.__submitPage.endpoint(), notice: window.__probe.visible(document.getElementById("upEndpointNotice")), noticeText: document.getElementById("upEndpointNotice").textContent.trim() };' +
    'btn.disabled = false; btn.click(); await new Promise((r) => setTimeout(r, 200)); const msg = document.getElementById("upStatus").textContent; const body = document.body.innerText; return Object.assign(before, { forcedClickMsg: msg, fakeSuccess: /\\bSubmitted\\b|^Sent\\b|Sent\\. /m.test(body) }); })()');
  await sleep(200);
  check(G, 'e8 empty SUBMISSION_ENDPOINT: Send disabled, notice shown, forced click sends nothing and never claims success',
    honesty.endpoint === '' && honesty.disabled && honesty.notice && /Not sent/.test(honesty.forcedClickMsg) && !honesty.fakeSuccess && posts() === 0,
    { endpoint: honesty.endpoint, disabled: honesty.disabled, notice: honesty.noticeText, afterForcedClick: honesty.forcedClickMsg, postsSent: posts() });

  // Unload releases the preview URL
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.wav')] });
  await sleep(200);
  phase = G + '/probe-revoked-fetch';
  const unload = await evaluate('(async () => { const src = document.getElementById("upPreview").getAttribute("src"); window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })); const gone = await fetch(src).then(() => false, () => true); return { had: /^blob:/.test(src), live: window.__submitPage.liveObjectUrls(), revoked: gone }; })()');
  await sleep(50);
  phase = G;
  check(G, 'e9 pagehide/unload revokes the preview object URL', unload.had && unload.live === 0 && unload.revoked, unload);

  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f WCAG AA text contrast across idle, error, ready and warning states', all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  // The test's own fetch() of a revoked blob: URL must fail; Chrome logs that
  // failure. Those probe-only lines are listed separately, not counted as app errors.
  const probeOnly = errors.slice(errBefore).filter((e) => /probe-revoked-fetch$/.test(e.phase) && /blob:/.test(e.text));
  const mine = errors.slice(errBefore).filter((e) => probeOnly.indexOf(e) === -1);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0 (expected probe-only revoked-blob fetch failures: ' + probeOnly.length + ')');
}

// ---------- palette matrix ----------
function paletteMatrix() {
  const surfaces = { '#14060A': 'surface-0', '#240A12': 'surface-1', '#330E1A': 'surface-2' };
  const rows = [];
  for (const [bg, name] of Object.entries(surfaces)) {
    rows.push(['#F8F1E5 body text on ' + name, ratio(hex('#F8F1E5'), hex(bg)), 7]);
    rows.push(['#D4C2B8 muted text on ' + name, ratio(hex('#D4C2B8'), hex(bg)), 4.5]);
    rows.push(['#F5C451 gold on ' + name, ratio(hex('#F5C451'), hex(bg)), 4.5]);
    rows.push(['#93C5FD link on ' + name, ratio(hex('#93C5FD'), hex(bg)), 4.5]);
    rows.push(['#3B82F6 focus ring vs ' + name + ' (non-text)', ratio(hex('#3B82F6'), hex(bg)), 3]);
  }
  rows.push(['#FFFFFF on crimson #C81E3A', ratio(hex('#FFFFFF'), hex('#C81E3A')), 4.5]);
  rows.push(['#FFFFFF on crimson hover #A3182F', ratio(hex('#FFFFFF'), hex('#A3182F')), 4.5]);
  rows.push(['#FFFFFF on blue #2563EB', ratio(hex('#FFFFFF'), hex('#2563EB')), 4.5]);
  rows.push(['#FFFFFF on blue hover #1D4ED8', ratio(hex('#FFFFFF'), hex('#1D4ED8')), 4.5]);
  rows.push(['#14060A on gold #F5C451', ratio(hex('#14060A'), hex('#F5C451')), 4.5]);
  rows.push(['#14060A on gold #EAB308', ratio(hex('#14060A'), hex('#EAB308')), 4.5]);
  for (const [label, r, need] of rows) check('palette', label + ' = ' + r.toFixed(2) + ':1 (need ' + need + ')', r >= need);
}

// ---------- main ----------
const hardStop = setTimeout(() => { console.log('HARD STOP at 85s'); shutdown(124); }, 85000);
try {
  paletteMatrix();
  cdp = new CDP(await wsUrl());
  await cdp.open();
  await setupPage();
  log('chrome ready');
  for (const vp of ['desktop', 'mobile']) {
    await deckScenario(vp);
    await submitScenario(vp);
  }
} catch (err) {
  check('harness', 'run completed', false, String(err && err.stack || err).slice(0, 600));
}
clearTimeout(hardStop);
const failed = results.filter((r) => !r.pass);
writeFileSync(resolve(repo, 'scratch/verify-results.json'), JSON.stringify({ at: new Date().toISOString(), results, errors, embedLoads, workerCalls, externalBlocked }, null, 2));
log('SUMMARY ' + (results.length - failed.length) + '/' + results.length + ' passed; errors=' + errors.length + '; worker calls=' + workerCalls.length + ' (mocked); third-party=' + externalBlocked.length + ' (blocked)');
shutdown(failed.length ? 1 : 0);
