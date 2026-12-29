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
const UUID = '11111111-1111-4111-8111-111111111111';

test('arming is possible only on one exact server channel of discord.com', () => {
  const at = (hostname, pathname) => Core.channelOf({ hostname, pathname });
  assert.deepEqual(at('discord.com', '/channels/' + G + '/' + CH), { guild: G, channel: CH, path: '/channels/' + G + '/' + CH });
  assert.equal(at('discord.com', '/channels/' + G + '/' + CH + '/').channel, CH);
  for (const [host, path] of [
    ['discord.com', '/channels/@me/' + CH], ['discord.com', '/channels/@me'], ['discord.com', '/channels/' + G],
    ['discord.com', '/channels/' + G + '/' + CH + '/' + OTHER], ['discord.com', '/app'], ['discord.com', '/channels/abc/def'],
    ['ptb.discord.com', '/channels/' + G + '/' + CH], ['discord.com.evil.test', '/channels/' + G + '/' + CH], ['evil.test', '/channels/' + G + '/' + CH]
  ]) assert.equal(at(host, path), null, host + path);
});

test('message ids are compared as 64-bit numbers', () => {
  assert.deepEqual(Core.snowflakeOf('chat-messages-' + CH + '-1234567890123456789'), { channel: CH, id: '1234567890123456789' });
  assert.equal(Core.snowflakeOf('chat-messages-1234567890123456789').id, '1234567890123456789');
  assert.equal(Core.snowflakeOf('message-content-1234567890123456789'), null);
  // these two differ only past the precision of a JavaScript Number
  assert.equal(Number('1234567890123456789') === Number('1234567890123456790'), true);
  assert.equal(Core.newer('1234567890123456790', '1234567890123456789'), true);
  assert.equal(Core.newer('1234567890123456789', '1234567890123456789'), false);
  assert.equal(Core.newer('999999999999999999', '1000000000000000000'), false, 'not a string comparison');
  assert.equal(Core.maxSnowflake(['999999999999999999', '1000000000000000001', 'junk', '1000000000000000000']), '1000000000000000001');
  assert.equal(Core.maxSnowflake([]), null);
  assert.equal(Core.newer(Core.snowflakeAt(Date.UTC(2026, 0, 1)), Core.snowflakeAt(Date.UTC(2025, 0, 1))), true);
});

test('only Suno song links and YouTube video links pass, in one canonical form', () => {
  const ok = {
    ['https://suno.com/song/' + UUID.toUpperCase() + '?sh=abc']: 'https://suno.com/song/' + UUID,
    ['https://www.suno.com/embed/' + UUID]: 'https://suno.com/song/' + UUID,
    ['https://app.suno.ai/song/' + UUID + '/']: 'https://suno.com/song/' + UUID,
    'https://suno.com/s/AbC123xyz': 'https://suno.com/s/AbC123xyz',
    'https://youtu.be/dQw4w9WgXcQ?si=track': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&t=4': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://m.youtube.com/shorts/dQw4w9WgXcQ': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  };
  for (const [href, want] of Object.entries(ok)) assert.equal(Core.musicLink(href), want, href);
  for (const bad of ['https://suno.com/playlist/' + UUID, 'https://suno.com/@someone', 'https://suno.com/song/not-a-uuid', 'https://cdn1.suno.ai/' + UUID + '.mp3',
    'https://www.youtube.com/playlist?list=PL1', 'https://www.youtube.com/channel/UCx', 'https://www.youtube.com/watch?v=short', 'https://discord.com/channels/1/2',
    'https://suno.com.evil.test/song/' + UUID, 'https://evil.test/?u=https://suno.com/song/' + UUID, 'javascript:alert(1)', 'not a url', '']) {
    assert.equal(Core.musicLink(bad), null, bad);
  }
});

test('captures only messages newer than the Arm line, in the armed channel, each link once', () => {
  const song = (n) => 'https://suno.com/song/' + UUID.slice(0, 35) + n;
  const c = Core.createCatcher({ channel: CH, maxId: '1000000000000000100', seenLinks: [song(9)] });
  const offer = (id, links, extra) => c.offer(Object.assign({ id, channel: CH, links, author: ' Alice\u202E ', text: 'new one! ' + links[0] + '  enjoy', at: 1700000000000 }, extra || {}));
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
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.ok(!manifest.host_permissions.some((h) => /discord/.test(h)), 'no host permission on Discord beyond the content script match');
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://discord.com/channels/*']);
  assert.ok(!JSON.stringify(manifest).includes('webRequest') && !JSON.stringify(manifest).includes('cookies') && !JSON.stringify(manifest).includes('<all_urls>'));
  // the deck side posts to its own origin only, and the deck accepts only that
  assert.match(read('content-deck.js'), /window\.postMessage\(\{\s*type: 'AIU_DISCORD_CAPTURE'[\s\S]*\}, location\.origin\)/);
  const deck = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(deck, /if \(e\.source !== window \|\| e\.origin !== location\.origin\) return;\s*const d = e\.data;\s*if \(!d \|\| typeof d !== 'object' \|\| d\.type !== 'AIU_DISCORD_CAPTURE'\) return;/);
});
