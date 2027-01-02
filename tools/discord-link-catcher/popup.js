'use strict';
const $ = (id) => document.getElementById(id);
const Core = globalThis.AiuCatcherCore;
// ?tab=<id> lets an automated test point the popup at a specific tab; normally it is the tab you are on.
const forced = Number(new URLSearchParams(location.search).get('tab')) || null;
const injecting = new Map();

async function targetTab() {
  if (forced) {
    try { return await chrome.tabs.get(forced); } catch (err) { return { id: forced, url: '' }; }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) return tab;
  const [last] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return last || null;
}

function tabUrlOf(tab) {
  return tab && (tab.url || tab.pendingUrl) ? String(tab.url || tab.pendingUrl) : '';
}

function isDiscordUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && Core.isDiscordHost(u.hostname);
  } catch (err) {
    return false;
  }
}

function injectDiscord(tabId) {
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return Promise.reject(new Error('chrome.scripting unavailable'));
  }
  if (injecting.has(tabId)) return injecting.get(tabId);
  const job = chrome.scripting.executeScript({
    target: { tabId },
    files: ['core.js', 'content-discord.js']
  }).finally(() => injecting.delete(tabId));
  injecting.set(tabId, job);
  return job;
}

async function ask(type) {
  const tab = await targetTab();
  if (!tab || !tab.id) return { page: 'none', url: '', channel: null, reason: 'No active browser tab found' };
  const url = tabUrlOf(tab);
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type });
    if (res) return Object.assign({ url }, res, { url: res.url || url });
  } catch (err) {
    if (isDiscordUrl(url)) {
      try {
        await injectDiscord(tab.id);
        const res = await chrome.tabs.sendMessage(tab.id, { type });
        if (res) return Object.assign({ url }, res, { url: res.url || url });
      } catch (injectErr) {
        const parsed = Core.channelOf(url);
        return {
          page: 'discord_error',
          url,
          channel: null,
          reason: (parsed ? 'Could not attach content script: ' : Core.unarmableReason(url) + ' · ') +
            String((injectErr && injectErr.message) || err.message || 'tab not ready')
        };
      }
    }
  }
  if (isDiscordUrl(url)) {
    return {
      page: 'discord',
      url,
      channel: null,
      reason: Core.channelOf(url) ? 'Discord tab is still loading — try again in a moment' : Core.unarmableReason(url)
    };
  }
  return {
    page: 'other',
    url,
    channel: null,
    reason: Core.unarmableReason(url)
  };
}

function show(s) {
  const onChannel = !!(s && s.channel);
  $('arm').disabled = !onChannel || !!(s.armed && s.armedPath === s.channel);
  $('disarm').disabled = !(s && s.armed);
  const shownUrl = s && s.url ? s.url : '(no URL)';
  if (s && s.armed) {
    $('state').textContent = 'ARMED · ' + s.captured + ' link(s) passed on';
    $('hint').textContent = 'Watching ' + s.armedPath + '. Only messages posted after you pressed Arm count. Leaving the channel disarms.';
  } else if (onChannel) {
    $('state').textContent = 'Ready · not armed';
    $('hint').textContent = 'Channel ' + s.channel + ' ready. Arm to pass new Suno, YouTube and SoundCloud links from this channel (including voice-channel side chat) to your host deck.';
  } else if (s && s.page === 'discord') {
    $('state').textContent = 'Not a server channel';
    $('hint').textContent = shownUrl + ' — ' + (s.reason || 'Arming works only on discord.com/channels/<server>/<channel>.');
  } else if (s && s.page === 'discord_error') {
    $('state').textContent = 'Discord tab not ready';
    $('hint').textContent = shownUrl + ' — ' + (s.reason || 'Could not attach to this Discord tab.');
  } else {
    $('state').textContent = 'Not on Discord';
    $('hint').textContent = shownUrl + ' — ' + ((s && s.reason) || 'Not on discord.com') + '. Open discord.com/channels/<server>/<channel> in this tab, then press Arm.';
  }
}

async function refresh() {
  show(await ask('AIU_STATUS'));
  const { stats = {}, held = [] } = await chrome.storage.session.get(['stats', 'held']);
  $('stats').textContent = 'This session: ' + (stats.deck || 0) + ' to deck · ' + (stats.worker || 0) + ' to Worker · ' + held.length + ' waiting for a deck tab';
}

$('arm').onclick = async () => {
  try { chrome.runtime.sendMessage({ type: 'AIU_ENSURE_DECK' }).catch(() => {}); } catch (err) { /* ignore */ }
  show(await ask('AIU_ARM'));
  refresh();
};
$('disarm').onclick = async () => { show(await ask('AIU_DISARM')); refresh(); };
$('save').onclick = async () => {
  const workerUrl = $('workerUrl').value.trim().replace(/\/+$/, '');
  const hostKey = $('hostKey').value.trim();
  if (workerUrl && !/^(?:https:\/\/[^\s/]+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)(?:\/|$)/.test(workerUrl)) { $('saved').textContent = 'Worker URL must start with https://'; return; }
  await chrome.storage.local.set(hostKey ? { workerUrl, hostKey } : { workerUrl });
  $('hostKey').value = '';
  $('saved').textContent = hostKey ? 'Saved on this computer only.' : 'URL saved. No key stored.';
};
$('forget').onclick = async () => { await chrome.storage.local.remove('hostKey'); $('saved').textContent = 'Key removed.'; };

chrome.storage.local.get(['workerUrl', 'hostKey']).then((v) => {
  $('workerUrl').value = v.workerUrl || '';
  if (v.hostKey) $('saved').textContent = 'A host key is stored on this computer.';
});
refresh();
setInterval(refresh, 1500);
