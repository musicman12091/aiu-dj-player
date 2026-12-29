/* Relay only. A captured link goes to an open AIU host deck tab. If no deck tab is open and the
   optional Worker host key is set, it goes to the Worker's /inbox/ingest instead. Otherwise it is
   held (this browser session only) until a deck tab opens. No Discord access happens here. */
'use strict';
const DECK_URLS = ['https://musicman12091.github.io/aiu-dj-player/*', 'http://127.0.0.1/*', 'http://localhost/*'];
const MAX_HELD = 50;
// https, or plain http only for a Worker running on this computer (local development and tests).
const WORKER_URL = /^(?:https:\/\/[^\s/]+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)(?:\/|$)/;
const LINK = /^https:\/\/(?:suno\.com\/(?:song\/[0-9a-f-]{36}|s\/[A-Za-z0-9_-]{4,32})|www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11})$/;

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

async function toDeck(item) {
  const tabs = await chrome.tabs.query({ url: DECK_URLS });
  let delivered = 0;
  for (const tab of tabs) {
    try {
      const answer = await chrome.tabs.sendMessage(tab.id, { type: 'AIU_DELIVER', item });
      if (answer && answer.ok) delivered += 1;
    } catch (err) { /* that tab is not a deck */ }
  }
  return delivered > 0;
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

async function flushHeld() {
  const { held = [] } = await chrome.storage.session.get('held');
  if (!held.length) return;
  const still = [];
  for (const item of held) if (!(await toDeck(item))) still.push(item);
  await chrome.storage.session.set({ held: still });
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'AIU_CAPTURE') {
    relay(msg.item).then(respond, () => respond({ ok: false, via: 'error' }));
    return true;
  }
  if (msg.type === 'AIU_ARMED_STATE' && sender.tab) {
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.armed ? 'ON' : '' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#b51e40' }).catch(() => {});
  }
  if (msg.type === 'AIU_DECK_READY') flushHeld();
});
