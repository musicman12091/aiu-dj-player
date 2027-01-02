/* AIU Discord Link Catcher: the rules, with no browser or Discord access in this file.
   Loaded as a content script on discord.com, in popup.html, and by node tests (tools/discord-catcher.test.mjs). */
(function (root) {
  'use strict';
  const DISCORD_HOST = /^(?:[a-z0-9-]+\.)*discord\.com$/i;
  const SNOWFLAKE = /^\d{15,22}$/;
  // One server text or voice channel: /channels/<guildId>/<channelId> with optional 3rd segment, query, or hash. DMs (@me) never match.
  const CHANNEL_PATH = /^\/channels\/(\d{15,22})\/(\d{15,22})(?:\/([^/?#]+))?\/?$/;
  // Matches chat-messages-<chanId>-<msgId>, chat-messages-<msgId>, and data-list-item-id="chat-messages___..." variants.
  const MSG_ATTR = /^chat-messages(?:___(?:chat-messages-)?|-)(?:(\d{15,22})-)?(\d{15,22})$/;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const YT_ID = /^[A-Za-z0-9_-]{11}$/;
  const SC_RESERVED = ['discover', 'stream', 'you', 'search', 'upload', 'settings'];
  const SC_LISTS = ['tracks', 'albums', 'likes', 'reposts', 'followers', 'following', 'popular-tracks', 'toptracks', 'comments'];
  const SC_SHARE = /^s-[A-Za-z0-9]{1,60}$/;
  const FORMAT_CHARS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
  const TEXT_URL = /(?:^|[\s<(\["'])https?:\/\/[^\s<>()"'\]]+/gi;
  const LEAD_DELIM = /^[\s<(\["']+/;
  const TRAIL_PUNCT = /[.,;:!?)>\]"']+$/;

  function isDiscordHost(hostname) {
    return DISCORD_HOST.test(String(hostname || ''));
  }

  function parseLoc(loc) {
    if (!loc) return null;
    if (typeof loc === 'string') {
      try { return new URL(loc); } catch (err) { return null; }
    }
    if (typeof loc === 'object') {
      if (loc.hostname !== undefined || loc.pathname !== undefined) {
        const rawPath = String(loc.pathname || '');
        const cut = rawPath.search(/[?#]/);
        return {
          protocol: loc.protocol ? String(loc.protocol) : 'https:',
          hostname: String(loc.hostname || ''),
          pathname: cut === -1 ? rawPath : rawPath.slice(0, cut),
          href: String(loc.href || '')
        };
      }
      if (typeof loc.href === 'string') {
        try { return new URL(loc.href); } catch (err) { return null; }
      }
    }
    return null;
  }

  function channelOf(loc) {
    const u = parseLoc(loc);
    if (!u || u.protocol !== 'https:' || !isDiscordHost(u.hostname)) return null;
    const m = CHANNEL_PATH.exec(u.pathname || '');
    return m ? { guild: m[1], channel: m[2], path: '/channels/' + m[1] + '/' + m[2] } : null;
  }

  function unarmableReason(loc) {
    const u = parseLoc(loc);
    if (!u || !u.hostname) return 'Browser or extension page cannot be armed';
    if (u.protocol !== 'https:') return 'Requires https:// on discord.com (got ' + u.protocol + ')';
    if (!isDiscordHost(u.hostname)) return 'Host "' + u.hostname + '" is not discord.com';
    const p = u.pathname || '/';
    if (/^\/channels\/@me(?:\/|$)/.test(p)) return 'Direct messages (/channels/@me) are never read';
    if (/^\/channels\//.test(p)) return 'Path "' + p + '" is not /channels/<serverId>/<channelId> (15-22 digit IDs)';
    return 'Path "' + p + '" is not a server channel (/channels/<serverId>/<channelId>)';
  }

  // Discord message rows carry chat-messages-<chanId>-<msgId>, chat-messages-<msgId>, or data-list-item-id="chat-messages___...".
  function snowflakeOf(elementId) {
    const m = MSG_ATTR.exec(String(elementId || '').trim());
    return m ? { channel: m[1] || null, id: m[2] } : null;
  }

  // Message ids are 64-bit and grow with time, so they are compared as BigInt, never as Number.
  function newer(a, b) {
    try { return BigInt(a) > BigInt(b); } catch (err) { return false; }
  }
  function maxSnowflake(ids) {
    let max = null;
    for (const id of ids || []) if (SNOWFLAKE.test(String(id)) && (max === null || newer(id, max))) max = String(id);
    return max;
  }
  // The id Discord would give a message created at this moment: the floor when a channel shows no messages.
  function snowflakeAt(ms) {
    return String((BigInt(Math.max(0, Math.round(ms) - 1420070400000)) << 22n));
  }

  // soundcloud.com/<artist>/<track>[/s-<token>] in one canonical form (tracking parameters dropped, the
  // secret token of a private share link kept as written). Sets, profiles and site pages are null.
  function soundcloudLink(u) {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || parts.length > 3) return null;
    if (SC_RESERVED.includes(parts[0].toLowerCase()) || parts[1].toLowerCase() === 'sets' || SC_LISTS.includes(parts[1].toLowerCase())) return null;
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{1,200}$/.test(parts[1])) return null;
    const secret = u.searchParams.get('secret_token') || '';
    const share = parts.length === 3 ? parts[2] : SC_SHARE.test(secret) ? secret : '';
    if (parts.length === 3 && !SC_SHARE.test(share)) return null;
    return 'https://soundcloud.com/' + parts[0].toLowerCase() + '/' + parts[1].toLowerCase() + (share ? '/' + share : '');
  }

  // A Suno song link, a YouTube video link or a SoundCloud track link in one canonical form; anything else is null.
  function musicLink(href) {
    let u;
    try { u = new URL(String(href || '')); } catch (err) { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const full = u.hostname.toLowerCase();
    if (full === 'soundcloud.com' || full === 'www.soundcloud.com' || full === 'm.soundcloud.com') return soundcloudLink(u);
    if (full === 'on.soundcloud.com' || full === 'soundcloud.app.goo.gl') {
      const m = u.pathname.match(/^\/([A-Za-z0-9_-]{4,40})\/?$/);
      return m ? 'https://' + full + '/' + m[1] : null;
    }
    const host = full.replace(/^(www|m|music|app)\./, '');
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

  function extractUrls(text) {
    const cleaned = String(text || '').replace(FORMAT_CHARS, '');
    const matches = cleaned.match(TEXT_URL) || [];
    return matches.map((raw) => raw.replace(LEAD_DELIM, '').replace(TRAIL_PUNCT, ''));
  }

  function musicLinksIn(msg) {
    if (!msg) return [];
    const out = [];
    const candidates = [...(Array.isArray(msg.links) ? msg.links : []), ...extractUrls(msg.text)];
    for (const raw of candidates) {
      const cleaned = String(raw || '').replace(FORMAT_CHARS, '').trim().replace(TRAIL_PUNCT, '');
      const url = musicLink(cleaned);
      if (url && !out.includes(url)) out.push(url);
    }
    return out;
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
        if (!msg || !SNOWFLAKE.test(String(msg.id))) return [];
        if (msg.channel && String(msg.channel) !== channel) return [];
        if (!newer(msg.id, armedMax)) return [];
        const out = [];
        for (const url of musicLinksIn(msg)) {
          if (seen.has(url)) continue;
          seen.add(url);
          out.push({
            url,
            submittedBy: cleanText(msg.author, 40) || 'Discord',
            blurb: cleanText(String(msg.text || '').replace(/<?https?:\/\/\S+>?/gi, ' '), 200),
            capturedAt: Number(msg.at) || Date.now()
          });
        }
        return out;
      }
    };
  }

  const api = {
    CHANNEL_PATH,
    isDiscordHost,
    channelOf,
    unarmableReason,
    snowflakeOf,
    newer,
    maxSnowflake,
    snowflakeAt,
    musicLink,
    extractUrls,
    musicLinksIn,
    cleanText,
    createCatcher
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AiuCatcherCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
