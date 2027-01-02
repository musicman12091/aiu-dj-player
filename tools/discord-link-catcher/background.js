/* Relay only. A captured link goes to an open AIU host deck tab (auto-injecting content-deck.js
   into pre-existing deck tabs when needed). If no deck tab is open and the optional Worker host key
   is set, it goes to the Worker's /inbox/ingest instead. Otherwise it is held (this browser session
   only) until a deck tab opens. No Discord access happens here. */
'use strict';
const DECK_URLS = ['https://musicman12091.github.io/aiu-dj-player/*', 'http://127.0.0.1/*', 'http://localhost/*'];
const MAX_HELD = 50;
// https, or plain http only for a Worker running on this computer (local development and tests).
const WORKER_URL = /^(?:https:\/\/[^\s/]+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)(?:\/|$)/;
const LINK = /^https:\/\/(?:suno\.com\/(?:song\/[0-9a-f-]{36}|s\/[A-Za-z0-9_-]{4,32})|www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}|soundcloud\.com\/[a-z0-9_-]{1,120}\/[a-z0-9_-]{1,200}(?:\/s-[A-Za-z0-9]{1,60})?|(?:on\.soundcloud\.com|soundcloud\.app\.goo\.gl)\/[A-Za-z0-9_-]{4,40})$/;

function clean(item) {
  if (!item || typeof item.url !== 'string' || !LINK.test(item.url)) return null;
  return {
    url: item.url,
    submittedBy: String(item.submittedBy || '').slice(0, 40),
    blurb: String(item.blurb || '').slice(0, 200),
    capturedAt: Number(item.capturedAt) || Date.now()
  };
}

async function bump(key) {
  const { stats = {} } = await chrome.storage.session.get('stats');
  stats[key] = (stats[key] || 0) + 1;
  await chrome.storage.session.set({ stats });
}

async function injectDeck(tabId) {
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return false;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content-deck.js'] });
    return true;
  } catch (err) {
    return false;
  }
}

async function toDeck(item) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: DECK_URLS }); } catch (err) { return false; }
  let delivered = 0;
  for (const tab of tabs) {
    if (!tab || !tab.id) continue;
    try {
      const answer = await chrome.tabs.sendMessage(tab.id, { type: 'AIU_DELIVER', item });
      if (answer && answer.ok) delivered += 1;
    } catch (err) {
      if (await injectDeck(tab.id)) {
        try {
          const answer = await chrome.tabs.sendMessage(tab.id, { type: 'AIU_DELIVER', item });
          if (answer && answer.ok) delivered += 1;
        } catch (err2) { /* that tab is not a deck */ }
      }
    }
  }
  return delivered > 0;
}

async function ensureDeckTabs() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: DECK_URLS }); } catch (err) { return 0; }
  let ready = 0;
  for (const tab of tabs) {
    if (!tab || !tab.id) continue;
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { type: 'AIU_DECK_PING' });
      if (pong && pong.deck) ready += 1;
    } catch (err) {
      if (await injectDeck(tab.id)) {
        try {
          const pong = await chrome.tabs.sendMessage(tab.id, { type: 'AIU_DECK_PING' });
          if (pong && pong.deck) ready += 1;
        } catch (err2) { /* not a deck tab */ }
      }
    }
  }
  if (ready > 0) await flushHeld();
  return ready;
}

async function toWorker(item) {
  const { workerUrl, hostKey } = await chrome.storage.local.get(['workerUrl', 'hostKey']);
  if (!hostKey || !WORKER_URL.test(workerUrl || '')) return false;
  try {
    const res = await fetch(workerUrl.replace(/\/+$/, '') + '/inbox/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AIU-Host-Key': hostKey },
      body: JSON.stringify({ items: [item] })
    });
    return res.ok;
  } catch (err) {
    return false;
  }
}

async function relay(raw) {
  const item = clean(raw);
  if (!item) return { ok: false, via: 'rejected' };
  await bump('captured');
  if (await toDeck(item)) { await bump('deck'); return { ok: true, via: 'deck' }; }
  if (await toWorker(item)) { await bump('worker'); return { ok: true, via: 'worker' }; }
  const { held = [] } = await chrome.storage.session.get('held');
  held.push(item);
  await chrome.storage.session.set({ held: held.slice(-MAX_HELD) });
  await bump('held');
  return { ok: false, via: 'held' };
}

let flushing = null;
function flushHeld() {
  if (flushing) return flushing;
  flushing = (async () => {
    const { held = [] } = await chrome.storage.session.get('held');
    if (!held.length) return;
    const still = [];
    for (const item of held) {
      if (await toDeck(item)) await bump('deck');
      else still.push(item);
    }
    await chrome.storage.session.set({ held: still });
  })().finally(() => { flushing = null; });
  return flushing;
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'AIU_CAPTURE') {
    relay(msg.item).then(respond, () => respond({ ok: false, via: 'error' }));
    return true;
  }
  if (msg.type === 'AIU_ARMED_STATE') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId) {
      chrome.action.setBadgeText({ tabId, text: msg.armed ? 'ON' : '' }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#b51e40' }).catch(() => {});
    }
    if (msg.armed) ensureDeckTabs();
  }
  if (msg.type === 'AIU_ENSURE_DECK') {
    ensureDeckTabs().then((ready) => respond({ ok: true, ready }), () => respond({ ok: false, ready: 0 }));
    return true;
  }
  if (msg.type === 'AIU_DECK_READY') flushHeld();
});
