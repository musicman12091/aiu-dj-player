/* AIU Discord Link Catcher: the rules, with no browser or Discord access in this file.
   Loaded as a content script on discord.com and by node tests (tools/discord-catcher.test.mjs). */
(function (root) {
  'use strict';
  // Exactly one server channel: discord.com/channels/<server id>/<channel id>. DMs (@me) never match.
  const CHANNEL_PATH = /^\/channels\/(\d{15,25})\/(\d{15,25})\/?$/;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const YT_ID = /^[A-Za-z0-9_-]{11}$/;

  function channelOf(loc) {
    if (!loc || loc.hostname !== 'discord.com') return null;
    const m = CHANNEL_PATH.exec(loc.pathname || '');
    return m ? { guild: m[1], channel: m[2], path: '/channels/' + m[1] + '/' + m[2] } : null;
  }

  // Discord message rows are <li id="chat-messages-<channel id>-<message id>">.
  function snowflakeOf(elementId) {
    const m = /^chat-messages-(?:(\d{15,25})-)?(\d{15,25})$/.exec(String(elementId || ''));
    return m ? { channel: m[1] || null, id: m[2] } : null;
  }

  // Message ids are 64-bit and grow with time, so they are compared as BigInt, never as Number.
  function newer(a, b) {
    try { return BigInt(a) > BigInt(b); } catch (err) { return false; }
  }
  function maxSnowflake(ids) {
    let max = null;
    for (const id of ids || []) if (/^\d{15,25}$/.test(String(id)) && (max === null || newer(id, max))) max = String(id);
    return max;
  }
  // The id Discord would give a message created at this moment: the floor when a channel shows no messages.
  function snowflakeAt(ms) {
    return String((BigInt(Math.max(0, Math.round(ms) - 1420070400000)) << 22n));
  }

  // A Suno song link or a YouTube video link in one canonical form; anything else is null.
  function musicLink(href) {
    let u;
    try { u = new URL(String(href || '')); } catch (err) { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase().replace(/^(www|m|music|app)\./, '');
    if (host === 'suno.com' || host === 'suno.ai') {
      let m = u.pathname.match(/^\/(?:song|embed)\/([0-9a-f-]{36})\/?$/i);
      if (m && UUID.test(m[1])) return 'https://suno.com/song/' + m[1].toLowerCase();
      m = u.pathname.match(/^\/s\/([A-Za-z0-9_-]{4,32})\/?$/);
      return m ? 'https://suno.com/s/' + m[1] : null;
    }
    let id = null;
    if (host === 'youtu.be') id = u.pathname.split('/')[1];
    else if (host === 'youtube.com') {
      const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/);
      id = m ? m[1] : u.pathname === '/watch' ? u.searchParams.get('v') : null;
    }
    return id && YT_ID.test(id) ? 'https://www.youtube.com/watch?v=' + id : null;
  }

  function cleanText(s, max) {
    const flat = Array.from(String(s || '')).map((ch) => {
      const c = ch.codePointAt(0);
      return c < 32 || c === 127 || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) ? ' ' : ch;
    }).join('').replace(/\s+/g, ' ').trim();
    return Array.from(flat).slice(0, max).join('').trim();
  }

  // One armed channel. offer() takes a message as read from the page and returns what to relay:
  // only messages newer than the newest one visible at Arm time, only in the armed channel, and
  // each link once (links already on screen at Arm time count as seen).
  function createCatcher(opts) {
    const channel = String(opts.channel);
    const armedMax = String(opts.maxId);
    const seen = new Set(opts.seenLinks || []);
    return {
      channel,
      armedMax,
      seenCount: () => seen.size,
      offer(msg) {
        if (!msg || !/^\d{15,25}$/.test(String(msg.id))) return [];
        if (msg.channel && String(msg.channel) !== channel) return [];
        if (!newer(msg.id, armedMax)) return [];
        const out = [];
        for (const href of msg.links || []) {
          const url = musicLink(href);
          if (!url || seen.has(url)) continue;
          seen.add(url);
          out.push({
            url,
            submittedBy: cleanText(msg.author, 40) || 'Discord',
            blurb: cleanText(String(msg.text || '').replace(/https?:\/\/\S+/g, ' '), 200),
            capturedAt: Number(msg.at) || Date.now()
          });
        }
        return out;
      }
    };
  }

  const api = { CHANNEL_PATH, channelOf, snowflakeOf, newer, maxSnowflake, snowflakeAt, musicLink, cleanText, createCatcher };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AiuCatcherCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
