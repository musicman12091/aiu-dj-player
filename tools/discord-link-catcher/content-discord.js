/* Runs on discord.com/* and *.discord.com/*. Does nothing until the popup's Arm button is pressed.
   It only reads the message list your browser is already showing (including voice-channel side-chat
   drawers outside <main>). It never reads your credentials, never calls Discord's network endpoints,
   and never sends or changes anything on Discord. */
(() => {
  'use strict';
  try {
    if (typeof globalThis.__aiuDiscordCatcherAlive === 'function' && globalThis.__aiuDiscordCatcherAlive()) return;
    if (typeof globalThis.__aiuDiscordCatcherCleanup === 'function') globalThis.__aiuDiscordCatcherCleanup();
  } catch (err) { /* stale isolated world after extension reload */ }
  globalThis.__aiuDiscordCatcherAlive = () => {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (err) { return false; }
  };

  const Core = globalThis.AiuCatcherCore;
  const ROW = '[id^="chat-messages-"], [data-list-item-id^="chat-messages"]';
  const CONTENT_SEL = '[id^="message-content-"], [class*="messageContent"]';
  const ACCESSORY_SEL = '[id^="message-accessories-"], [class*="accessories"]';
  const AUTHOR_SEL = '[id^="message-username-"], h3 [class*="username"], [class*="headerText"] [class*="username"], [class*="username_"], [class*="username-"]';
  let armed = null;

  function rowSnowflake(el) {
    if (!el || el.nodeType !== 1) return null;
    const byId = Core.snowflakeOf(el.id);
    const byAttr = Core.snowflakeOf(el.getAttribute('data-list-item-id'));
    if (!byId && !byAttr) return null;
    return {
      id: (byId && byId.id) || (byAttr && byAttr.id),
      channel: (byId && byId.channel) || (byAttr && byAttr.channel) || null
    };
  }

  function normalizeRow(el) {
    if (!el || el.nodeType !== 1) return null;
    let cur = el.matches && el.matches(ROW) ? el : (el.closest ? el.closest(ROW) : null);
    if (!cur || !rowSnowflake(cur)) return null;
    while (cur.parentElement) {
      const outer = cur.parentElement.closest(ROW);
      if (!outer || !rowSnowflake(outer)) break;
      cur = outer;
    }
    return cur;
  }

  function allRows() {
    const root = document.documentElement || document.body;
    if (!root) return [];
    const unique = new Set();
    for (const el of root.querySelectorAll(ROW)) {
      const norm = normalizeRow(el);
      if (norm) unique.add(norm);
    }
    return [...unique];
  }

  // What one message row shows: its id, the links in its anchors or text and embeds, and who wrote it.
  function readMessage(rawEl) {
    const row = normalizeRow(rawEl);
    if (!row) return null;
    const sf = rowSnowflake(row);
    if (!sf) return null;
    if (!sf.channel) {
      const inner = row.querySelector(ROW);
      const innerSf = inner ? rowSnowflake(inner) : null;
      if (innerSf && innerSf.id === sf.id && innerSf.channel) sf.channel = innerSf.channel;
    }
    const content = row.querySelector(CONTENT_SEL);
    const accessories = row.querySelector(ACCESSORY_SEL);
    const areas = [content, accessories].filter(Boolean);
    const anchors = areas.length ? areas.flatMap((el) => [...el.querySelectorAll('a[href]')]) : [...row.querySelectorAll('a[href]')];
    // Discord shows the name once per run of messages by the same person: look upward across sibling rows for it.
    let author = '';
    const startStep = row.parentElement && row.parentElement.tagName === 'LI' && !rowSnowflake(row.parentElement) ? row.parentElement : row;
    for (let step = startStep, hops = 0; step && hops < 60 && !author; step = step.previousElementSibling, hops++) {
      const name = step.querySelector && step.querySelector(AUTHOR_SEL);
      if (name && name.textContent) author = name.textContent;
    }
    const text = content ? (content.textContent || '') : '';
    const extraUrls = [
      ...(accessories ? Core.extractUrls(accessories.textContent || '') : []),
      ...(!content ? Core.extractUrls((accessories || row).textContent || '') : [])
    ];
    return {
      id: sf.id,
      channel: sf.channel,
      links: [...anchors.map((a) => a.href), ...extraUrls],
      author,
      text
    };
  }

  function tell(message) {
    try { chrome.runtime.sendMessage(message).catch(() => {}); } catch (err) { /* extension reloaded */ }
  }

  function status() {
    const onDiscord = Core.isDiscordHost(location.hostname);
    const here = Core.channelOf(location);
    return {
      page: onDiscord ? 'discord' : 'other',
      url: location.href,
      channel: here ? here.path : null,
      reason: here ? null : Core.unarmableReason(location),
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
  globalThis.__aiuDiscordCatcherCleanup = () => disarm('reload');

  function arm() {
    const here = Core.channelOf(location);
    if (!here) return Object.assign(status(), { ok: false, error: 'not_a_channel' });
    const root = document.documentElement || document.body;
    if (!root) return Object.assign(status(), { ok: false, error: 'no_document_root' });
    disarm('rearm');
    const visible = allRows().map(readMessage).filter((m) => m && (!m.channel || m.channel === here.channel));
    // Everything on screen right now is "old": the newest visible message id is the line, and
    // links already visible are remembered so they are never relayed.
    const maxId = Core.maxSnowflake(visible.map((m) => m.id)) || Core.snowflakeAt(Date.now() - 5000);
    const seen = new Set();
    for (const m of visible) for (const url of Core.musicLinksIn(m)) seen.add(url);
    const catcher = Core.createCatcher({ channel: here.channel, maxId, seenLinks: seen });
    const pending = new Set();
    const state = { path: here.path, catcher, count: 0, since: Date.now(), timer: null, observer: null, watch: null };

    const flush = () => {
      state.timer = null;
      if (armed !== state) return;
      const now = Core.channelOf(location);
      if (!now || now.path !== state.path) { disarm('left_channel'); return; }
      for (const el of pending) {
        if (!el.isConnected) continue;
        const msg = readMessage(el);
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
        const el = r.target && r.target.nodeType === 1 ? r.target : (r.target ? r.target.parentElement : null);
        const row = normalizeRow(el);
        if (row) pending.add(row);
        if (r.addedNodes) {
          for (const n of r.addedNodes) {
            if (n.nodeType !== 1) continue;
            const direct = normalizeRow(n);
            if (direct) pending.add(direct);
            if (n.querySelectorAll) {
              for (const inner of n.querySelectorAll(ROW)) {
                const norm = normalizeRow(inner);
                if (norm) pending.add(norm);
              }
            }
          }
        }
      }
      if (pending.size && !state.timer) state.timer = setTimeout(flush, 300);
    });
    state.observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['id', 'data-list-item-id', 'href']
    });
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
