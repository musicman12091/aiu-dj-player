// Rules of the Discord link catcher (tools/discord-link-catcher/core.js) and its read-only guarantees.
// Run: node --test tools/discord-catcher.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Core = require('./discord-link-catcher/core.js');
const dir = new URL('./discord-link-catcher/', import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), 'utf8');

const G = '111111111111111111', CH = '222222222222222222', OTHER = '333333333333333333';
const VOICE_CH = '9833219561414721567'; // 19-digit voice channel snowflake ending ...33219561414721567
const UUID = '11111111-1111-4111-8111-111111111111';

test('arming matches server text and voice channels across discord.com and *.discord.com with 15-22 digit snowflakes and optional 3rd segment/query/hash', () => {
  const at = (hostname, pathname) => Core.channelOf({ hostname, pathname });
  assert.deepEqual(at('discord.com', '/channels/' + G + '/' + CH), { guild: G, channel: CH, path: '/channels/' + G + '/' + CH });
  assert.equal(at('discord.com', '/channels/' + G + '/' + CH + '/').channel, CH);
  assert.equal(at('discord.com', '/channels/' + G + '/' + VOICE_CH).channel, VOICE_CH);
  // subdomains, optional 3rd segment, query, hash, and 15..22-digit snowflakes
  assert.deepEqual(at('ptb.discord.com', '/channels/' + G + '/' + CH), { guild: G, channel: CH, path: '/channels/' + G + '/' + CH });
  assert.deepEqual(at('canary.discord.com', '/channels/' + G + '/' + VOICE_CH + '/' + OTHER), { guild: G, channel: VOICE_CH, path: '/channels/' + G + '/' + VOICE_CH });
  assert.deepEqual(
    Core.channelOf('https://discord.com/channels/123456789012345/1234567890123456789012/threads?voice=1#drawer'),
    { guild: '123456789012345', channel: '1234567890123456789012', path: '/channels/123456789012345/1234567890123456789012' }
  );
  for (const bad of [
    ['discord.com', '/channels/@me/' + CH],
    ['discord.com', '/channels/@me'],
    ['discord.com', '/channels/' + G],
    ['discord.com', '/channels/' + G + '/@home'],
    ['discord.com', '/channels/' + G + '/' + CH + '/sub/extra'],
    ['discord.com', '/channels/12345678901234/' + CH], // 14 digits: too short
    ['discord.com', '/channels/' + G + '/12345678901234567890123'], // 23 digits: too long
    ['discord.com', '/app'],
    ['discord.com', '/channels/abc/def'],
    ['discord.com.evil.test', '/channels/' + G + '/' + CH],
    ['notdiscord.com', '/channels/' + G + '/' + CH],
    ['evil.test', '/channels/' + G + '/' + CH]
  ]) assert.equal(at(bad[0], bad[1]), null, bad[0] + bad[1]);
  assert.equal(Core.channelOf('http://discord.com/channels/' + G + '/' + CH), null, 'plain http rejected');
  assert.match(Core.unarmableReason('https://discord.com/channels/@me/' + CH), /Direct messages/);
  assert.match(Core.unarmableReason('https://discord.com/app'), /not a server channel/);
  assert.match(Core.unarmableReason('https://example.com/foo'), /not discord\.com/);
});

test('message ids parse both id and data-list-item-id forms and compare as 64-bit numbers', () => {
  assert.deepEqual(Core.snowflakeOf('chat-messages-' + CH + '-1234567890123456789'), { channel: CH, id: '1234567890123456789' });
  assert.deepEqual(Core.snowflakeOf('chat-messages-1234567890123456789'), { channel: null, id: '1234567890123456789' });
  assert.deepEqual(Core.snowflakeOf('chat-messages___chat-messages-' + VOICE_CH + '-1234567890123456789'), { channel: VOICE_CH, id: '1234567890123456789' });
  assert.deepEqual(Core.snowflakeOf('chat-messages___chat-messages-1234567890123456789'), { channel: null, id: '1234567890123456789' });
  assert.deepEqual(Core.snowflakeOf('chat-messages___' + VOICE_CH + '-1234567890123456789'), { channel: VOICE_CH, id: '1234567890123456789' });
  assert.deepEqual(Core.snowflakeOf('chat-messages___1234567890123456789'), { channel: null, id: '1234567890123456789' });
  assert.equal(Core.snowflakeOf('message-content-1234567890123456789'), null);
  assert.equal(Core.snowflakeOf('chat-messages-12345678901234'), null);
  // these two differ only past the precision of a JavaScript Number
  assert.equal(Number('1234567890123456789') === Number('1234567890123456790'), true);
  assert.equal(Core.newer('1234567890123456790', '1234567890123456789'), true);
  assert.equal(Core.newer('1234567890123456789', '1234567890123456789'), false);
  assert.equal(Core.newer('999999999999999999', '1000000000000000000'), false, 'not a string comparison');
  assert.equal(Core.maxSnowflake(['999999999999999999', '1000000000000000001', 'junk', '1000000000000000000']), '1000000000000000001');
  assert.equal(Core.maxSnowflake([]), null);
  assert.equal(Core.newer(Core.snowflakeAt(Date.UTC(2026, 0, 1)), Core.snowflakeAt(Date.UTC(2025, 0, 1))), true);
});

test('only Suno song links and YouTube video links pass, in one canonical form, from anchors or message text', () => {
  const ok = {
    ['https://suno.com/song/' + UUID.toUpperCase() + '?sh=abc']: 'https://suno.com/song/' + UUID,
    ['https://www.suno.com/embed/' + UUID]: 'https://suno.com/song/' + UUID,
    ['https://app.suno.ai/song/' + UUID + '/']: 'https://suno.com/song/' + UUID,
    'https://suno.ai/s/AbC123xyz': 'https://suno.com/s/AbC123xyz',
    'https://suno.com/s/AbC123xyz': 'https://suno.com/s/AbC123xyz',
    'https://youtu.be/dQw4w9WgXcQ?si=track': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&t=4': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtube.com/watch?v=dQw4w9WgXcQ': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://m.youtube.com/shorts/dQw4w9WgXcQ': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  };
  for (const [href, want] of Object.entries(ok)) assert.equal(Core.musicLink(href), want, href);
  for (const bad of ['https://suno.com/playlist/' + UUID, 'https://suno.com/@someone', 'https://suno.com/song/not-a-uuid', 'https://cdn1.suno.ai/' + UUID + '.mp3',
    'https://www.youtube.com/playlist?list=PL1', 'https://www.youtube.com/channel/UCx', 'https://www.youtube.com/watch?v=short', 'https://discord.com/channels/1/2',
    'https://suno.com.evil.test/song/' + UUID, 'https://evil.test/?u=https://suno.com/song/' + UUID, 'javascript:alert(1)', 'not a url', '']) {
    assert.equal(Core.musicLink(bad), null, bad);
  }
  // Plain-text URL extraction (angle-bracketed, parenthesized, BiDi chars, trailing punctuation, evil redirect ignored)
  assert.deepEqual(
    Core.musicLinksIn({
      links: [],
      text: 'Spin <https://suno.ai/song/' + UUID + '> and (https://music.youtube.com/watch?v=dQw4w9WgXcQ\u200B)! ignore https://evil.test/?u=https://suno.com/s/AbC123xyz'
    }),
    ['https://suno.com/song/' + UUID, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ']
  );
});

test('v6.1.0: SoundCloud track and short links pass in one canonical form; sets, profiles and site pages are ignored', () => {
  const ok = {
    'https://soundcloud.com/Forss/Flickermood?utm_source=clipboard&utm_medium=text&si=abc': 'https://soundcloud.com/forss/flickermood',
    'https://www.soundcloud.com/forss/flickermood/': 'https://soundcloud.com/forss/flickermood',
    'http://m.soundcloud.com/forss/flickermood?si=x': 'https://soundcloud.com/forss/flickermood',
    'https://soundcloud.com/some-artist/Private_Cut/s-AbC123xyZ?si=1': 'https://soundcloud.com/some-artist/private_cut/s-AbC123xyZ',
    'https://soundcloud.com/a/b?secret_token=s-QwErTy': 'https://soundcloud.com/a/b/s-QwErTy',
    'https://on.soundcloud.com/AbC12xyZ9': 'https://on.soundcloud.com/AbC12xyZ9',
    'https://on.soundcloud.com/AbC12xyZ9?si=1': 'https://on.soundcloud.com/AbC12xyZ9',
    'https://soundcloud.app.goo.gl/QwEr7': 'https://soundcloud.app.goo.gl/QwEr7'
  };
  for (const [href, want] of Object.entries(ok)) assert.equal(Core.musicLink(href), want, href);
  for (const bad of ['https://soundcloud.com/forss/sets/soulhack', 'https://soundcloud.com/forss/sets/soulhack/s-Tok3n', 'https://soundcloud.com/discover', 'https://soundcloud.com/discover/sets/charts',
    'https://soundcloud.com/stream', 'https://soundcloud.com/you/likes', 'https://soundcloud.com/search?q=forss', 'https://soundcloud.com/search/sounds?q=x', 'https://soundcloud.com/upload',
    'https://soundcloud.com/settings/account', 'https://soundcloud.com/forss', 'https://soundcloud.com/forss/tracks', 'https://soundcloud.com/forss/flickermood/comments', 'https://soundcloud.com/',
    'https://on.soundcloud.com/', 'https://on.soundcloud.com/a/b', 'https://w.soundcloud.com/player/?url=https://soundcloud.com/a/b', 'https://api.soundcloud.com/tracks/1',
    'https://soundcloud.com.evil.test/a/b', 'https://evil.test/?u=https://soundcloud.com/a/b']) {
    assert.equal(Core.musicLink(bad), null, bad);
  }
  assert.deepEqual(
    Core.musicLinksIn({ links: ['https://soundcloud.com/forss/flickermood?si=anchor'], text: 'same one https://m.soundcloud.com/Forss/Flickermood, a short <https://on.soundcloud.com/AbC12xyZ9> and a set https://soundcloud.com/forss/sets/soulhack' }),
    ['https://soundcloud.com/forss/flickermood', 'https://on.soundcloud.com/AbC12xyZ9']
  );
  const c = Core.createCatcher({ channel: CH, maxId: '1000000000000000100', seenLinks: [] });
  const got = c.offer({ id: '1000000000000000200', channel: CH, links: [], author: 'Cloud', text: 'new one https://soundcloud.com/forss/flickermood?si=1 enjoy', at: 1700000000000 });
  assert.deepEqual(got, [{ url: 'https://soundcloud.com/forss/flickermood', submittedBy: 'Cloud', blurb: 'new one enjoy', capturedAt: 1700000000000 }]);
  // The relay's own filter (background.js) lets exactly these canonical forms through.
  const LINK = new RegExp(readFileSync(new URL('./discord-link-catcher/background.js', import.meta.url), 'utf8').match(/const LINK = \/(.+)\/;/)[1]);
  for (const want of Object.values(ok)) assert.ok(LINK.test(want), want);
  for (const bad of ['https://soundcloud.com/forss/sets/soulhack', 'https://soundcloud.com/forss', 'https://soundcloud.com/Forss/Flickermood', 'https://evil.test/soundcloud.com/a/b']) assert.ok(!LINK.test(bad), bad);
  assert.equal(JSON.parse(readFileSync(new URL('./discord-link-catcher/manifest.json', import.meta.url), 'utf8')).version, '6.1.0');
});

test('captures only messages newer than the Arm line, in the armed channel, each link once (anchors + plain text)', () => {
  const song = (n) => 'https://suno.com/song/' + UUID.slice(0, 35) + n;
  const c = Core.createCatcher({ channel: CH, maxId: '1000000000000000100', seenLinks: [song(9)] });
  const offer = (id, links, extra) => c.offer(Object.assign({ id, channel: CH, links, author: ' Alice\u202E ', text: 'new one! ' + (links[0] || '') + '  enjoy', at: 1700000000000 }, extra || {}));
  assert.deepEqual(offer('1000000000000000050', [song(1)]), [], 'older message scrolled into view');
  assert.deepEqual(offer('1000000000000000100', [song(1)]), [], 'the newest message at Arm time itself');
  assert.deepEqual(offer('1000000000000000101', [song(1)], { channel: OTHER }), [], 'another channel');
  assert.deepEqual(offer('1000000000000000101', [song(9)]), [], 'a link that was already on screen at Arm time');
  assert.deepEqual(offer('1000000000000000102', ['https://example.com/x', 'https://suno.com/playlist/' + UUID]), [], 'nothing playable');
  assert.deepEqual(offer('1000000000000000103', [song(1), song(1), 'https://youtu.be/dQw4w9WgXcQ']), [
    { url: song(1), submittedBy: 'Alice', blurb: 'new one! enjoy', capturedAt: 1700000000000 },
    { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', submittedBy: 'Alice', blurb: 'new one! enjoy', capturedAt: 1700000000000 }
  ]);
  assert.deepEqual(offer('1000000000000000104', [song(1)]), [], 'same link again from someone else');
  assert.deepEqual(offer('1000000000000000103', [song(1), song(2)]).map((x) => x.url), [song(2)], 'an edit that adds a link to a new message');
  // Plain-text message in a voice-channel side-chat row with null channel id and no <a> tags
  assert.deepEqual(
    c.offer({ id: '1000000000000000107', channel: null, links: [], author: 'DJ\u2066Vibe\u2069', text: 'drop <https://music.youtube.com/watch?v=abcdefghijk>!', at: 1700000000500 }),
    [{ url: 'https://www.youtube.com/watch?v=abcdefghijk', submittedBy: 'DJ Vibe', blurb: 'drop', capturedAt: 1700000000500 }]
  );
  assert.deepEqual(c.offer({ id: 'junk', links: [song(3)] }), []);
  assert.equal(c.offer({ id: '1000000000000000105', channel: CH, links: [song(3)], author: '', text: 'x'.repeat(500) })[0].submittedBy, 'Discord');
  assert.equal(c.offer({ id: '1000000000000000106', channel: CH, links: [song(4)], author: 'B', text: 'y'.repeat(500) })[0].blurb.length, 200);
});

test('the extension is read-only: no Discord token, API, storage or write access anywhere in its code', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.js'));
  assert.deepEqual(files.sort(), ['background.js', 'content-deck.js', 'content-discord.js', 'core.js', 'popup.js']);
  const discordSide = read('core.js') + read('content-discord.js');
  // the scripts that run on discord.com make no network calls and touch no page storage or cookies
  assert.doesNotMatch(discordSide, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|localStorage|sessionStorage|indexedDB|document\.cookie|webpackChunk|\.click\s*\(|dispatchEvent|\.submit\s*\(|innerHTML|execCommand/);
  const code = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); // comments may say what is never done
  for (const f of files) {
    assert.doesNotMatch(code(f), /discord\.com\/api|discordapp\.com|authorization|\btoken\b/i, f + ' has no Discord API or token access');
  }
  // the only network call in the whole extension is the optional Worker intake, with the host's own key
  const all = files.map(read).join('\n');
  assert.equal((all.match(/\bfetch\s*\(/g) || []).length, 1);
  assert.match(read('background.js'), /'\/inbox\/ingest'/);
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage', 'tabs', 'activeTab', 'scripting']);
  assert.ok(manifest.host_permissions.includes('https://discord.com/*') && manifest.host_permissions.includes('https://*.discord.com/*'));
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://discord.com/*', 'https://*.discord.com/*']);
  assert.ok(!JSON.stringify(manifest).includes('webRequest') && !JSON.stringify(manifest).includes('cookies') && !JSON.stringify(manifest).includes('<all_urls>'));
  // auto-inject support for pre-existing Discord and Host Deck tabs
  assert.match(read('popup.js'), /chrome\.scripting\.executeScript/);
  assert.match(read('background.js'), /chrome\.scripting\.executeScript/);
  // the deck side posts to its own origin only, and the deck accepts only that
  assert.match(read('content-deck.js'), /window\.postMessage\(\{\s*type: 'AIU_DISCORD_CAPTURE'[\s\S]*\}, location\.origin\)/);
  const deck = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(deck, /if \(e\.source !== window \|\| e\.origin !== location\.origin\) return;\s*const d = e\.data;\s*if \(!d \|\| typeof d !== 'object' \|\| d\.type !== 'AIU_DISCORD_CAPTURE'\) return;/);
});
