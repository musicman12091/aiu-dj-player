'use strict';
const $ = (id) => document.getElementById(id);
// ?tab=<id> lets an automated test point the popup at a specific tab; normally it is the tab you are on.
const forced = Number(new URLSearchParams(location.search).get('tab')) || null;

async function targetTab() {
  if (forced) return forced;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? tab.id : null;
}
async function ask(type) {
  const id = await targetTab();
  if (!id) return null;
  try { return await chrome.tabs.sendMessage(id, { type }); } catch (err) { return null; }
}

function show(s) {
  const onChannel = !!(s && s.channel);
  $('arm').disabled = !onChannel || (s.armed && s.armedPath === s.channel);
  $('disarm').disabled = !(s && s.armed);
  if (!s) {
    $('state').textContent = 'Not on Discord';
    $('hint').textContent = 'Open one server channel on discord.com in this tab (reload it once after installing), then press Arm.';
  } else if (s.armed) {
    $('state').textContent = 'ARMED · ' + s.captured + ' link(s) passed on';
    $('hint').textContent = 'Watching ' + s.armedPath + '. Only messages posted after you pressed Arm count. Leaving the channel disarms.';
  } else if (onChannel) {
    $('state').textContent = 'Ready · not armed';
    $('hint').textContent = 'Arm to pass new Suno and YouTube links from this channel to your host deck. Messages already on screen are ignored.';
  } else {
    $('state').textContent = 'Not a server channel';
    $('hint').textContent = 'Arming works only on discord.com/channels/<server>/<channel>. Direct messages are never read.';
  }
}

async function refresh() {
  show(await ask('AIU_STATUS'));
  const { stats = {}, held = [] } = await chrome.storage.session.get(['stats', 'held']);
  $('stats').textContent = 'This session: ' + (stats.deck || 0) + ' to deck · ' + (stats.worker || 0) + ' to Worker · ' + held.length + ' waiting for a deck tab';
}

$('arm').onclick = async () => { show(await ask('AIU_ARM')); refresh(); };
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
