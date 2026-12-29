/* Runs on the AIU host deck page. Hands a captured link to the deck with window.postMessage,
   which the deck accepts only from its own window and origin. Nothing else is read or changed. */
(() => {
  'use strict';
  const isDeck = () => !!document.getElementById('v6InboxList');
  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (!msg || msg.type !== 'AIU_DELIVER' || !isDeck()) return;
    const item = msg.item || {};
    window.postMessage({
      type: 'AIU_DISCORD_CAPTURE',
      url: String(item.url || ''),
      submittedBy: String(item.submittedBy || ''),
      blurb: String(item.blurb || ''),
      capturedAt: Number(item.capturedAt) || Date.now()
    }, location.origin);
    respond({ ok: true });
  });
  if (isDeck()) {
    try { chrome.runtime.sendMessage({ type: 'AIU_DECK_READY' }).catch(() => {}); } catch (err) { /* ignore */ }
  }
})();
