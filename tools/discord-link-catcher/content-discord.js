/* Runs on discord.com/channels/*. Does nothing until the popup's Arm button is pressed.
   It only reads the message list your browser is already showing. It never reads your Discord
   token, never calls Discord's API, never sends or changes anything on Discord. */
(() => {
  'use strict';
  const Core = globalThis.AiuCatcherCore;
  const ROW = 'li[id^="chat-messages-"]';
  let armed = null;

  // What one message row shows: its id, the links in its text and embeds, who wrote it.
  function readMessage(li) {
    const sf = Core.snowflakeOf(li.id);
    if (!sf) return null;
    const content = li.querySelector('[id^="message-content-"]');
    const accessories = li.querySelector('[id^="message-accessories-"]');
    const areas = [content, accessories].filter(Boolean);
    const anchors = areas.length ? areas.flatMap((el) => [...el.querySelectorAll('a[href]')]) : [...li.querySelectorAll('a[href]')];
    // Discord shows the name once per run of messages by the same person: look upward for it.
    let author = '';
    for (let row = li, hops = 0; row && hops < 60 && !author; row = row.previousElementSibling, hops++) {
      const name = row.querySelector && row.querySelector('[id^="message-username-"]');
      if (name) author = name.textContent || '';
    }
    return { id: sf.id, channel: sf.channel, links: anchors.map((a) => a.href), author, text: content ? content.textContent || '' : '' };
  }

  function tell(message) {
    try { chrome.runtime.sendMessage(message).catch(() => {}); } catch (err) { /* extension reloaded */ }
  }

  function status() {
    const here = Core.channelOf(location);
    return {
      page: 'discord',
      channel: here ? here.path : null,
      armed: !!armed,
      armedPath: armed ? armed.path : null,
      captured: armed ? armed.count : 0,
      since: armed ? armed.since : null
    };
  }

  function disarm(reason) {
    if (!armed) return;
    armed.observer.disconnect();
    clearInterval(armed.watch);
    clearTimeout(armed.timer);
    armed = null;
    tell({ type: 'AIU_ARMED_STATE', armed: false, reason: reason || 'manual' });
  }

  function arm() {
    const here = Core.channelOf(location);
    if (!here) return Object.assign(status(), { ok: false, error: 'not_a_channel' });
    disarm('rearm');
    const visible = [...document.querySelectorAll(ROW)].map(readMessage).filter((m) => m && (!m.channel || m.channel === here.channel));
    // Everything on screen right now is "old": the newest visible message id is the line, and
    // links already visible are remembered so they are never relayed.
    const maxId = Core.maxSnowflake(visible.map((m) => m.id)) || Core.snowflakeAt(Date.now() - 5000);
    const seen = new Set();
    for (const m of visible) for (const href of m.links) { const url = Core.musicLink(href); if (url) seen.add(url); }
    const catcher = Core.createCatcher({ channel: here.channel, maxId, seenLinks: seen });
    const pending = new Set();
    const state = { path: here.path, catcher, count: 0, since: Date.now(), timer: null, observer: null, watch: null };

    const flush = () => {
      state.timer = null;
      if (armed !== state) return;
      const now = Core.channelOf(location);
      if (!now || now.path !== state.path) { disarm('left_channel'); return; }
      for (const li of pending) {
        if (!li.isConnected) continue;
        const msg = readMessage(li);
        if (!msg) continue;
        msg.at = Date.now();
        for (const item of catcher.offer(msg)) {
          state.count += 1;
          tell({ type: 'AIU_CAPTURE', item });
        }
      }
      pending.clear();
    };
    state.observer = new MutationObserver((records) => {
      for (const r of records) {
        const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        const row = el && el.closest ? el.closest(ROW) : null;
        if (row) pending.add(row);
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.matches(ROW)) pending.add(n);
          else for (const inner of n.querySelectorAll(ROW)) pending.add(inner);
        }
      }
      if (pending.size && !state.timer) state.timer = setTimeout(flush, 300);
    });
    state.observer.observe(document.body, { childList: true, subtree: true });
    // Discord changes channel without loading a new page: leaving the armed channel disarms.
    state.watch = setInterval(() => {
      const now = Core.channelOf(location);
      if (armed === state && (!now || now.path !== state.path)) disarm('left_channel');
    }, 1000);
    armed = state;
    tell({ type: 'AIU_ARMED_STATE', armed: true });
    return Object.assign(status(), { ok: true });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'AIU_STATUS') respond(status());
    else if (msg.type === 'AIU_ARM') respond(arm());
    else if (msg.type === 'AIU_DISARM') { disarm('manual'); respond(Object.assign(status(), { ok: true })); }
  });
})();
