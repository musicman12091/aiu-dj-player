// Unit & static security tests for tools/suno-playlist-bridge (v6.1.1).
// Run: node --test tools/suno-bridge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Core = require('./suno-playlist-bridge/core.js');
const dir = new URL('./suno-playlist-bridge/', import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), 'utf8');

const PL = '55555555-5555-4555-8555-555555555555';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

test('parsePlaylistId accepts bare UUIDs and suno.com/playlist/<uuid> links and rejects song/YouTube/malformed inputs', () => {
  assert.equal(Core.parsePlaylistId(PL.toUpperCase()), PL);
  assert.equal(Core.parsePlaylistId('  https://suno.com/playlist/' + PL.toUpperCase() + '?sh=abc#top '), PL);
  assert.equal(Core.parsePlaylistId('https://www.suno.com/playlist/' + PL + '/'), PL);
  assert.equal(Core.parsePlaylistId('suno.com/playlist/' + PL), PL);
  assert.equal(Core.parsePlaylistId('https://app.suno.ai/playlist/' + PL), PL);

  for (const bad of [
    '',
    '   ',
    'https://suno.com/song/' + A,
    'https://suno.com/embed/' + A,
    'https://suno.com/s/AbCd1234',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://suno.com.evil.test/playlist/' + PL,
    'javascript:alert(1)',
    'not-a-uuid'
  ]) {
    assert.equal(Core.parsePlaylistId(bad), null, 'must reject: ' + bad);
  }
  assert.equal(Core.playlistUrl(PL), 'https://suno.com/playlist/' + PL);
});

test('normalizeClipIds keeps only valid 36-char lowercase Suno UUIDs in exact order, skipping yt-*, file-*, short-*, and duplicates', () => {
  assert.deepEqual(
    Core.normalizeClipIds([
      A.toUpperCase(),
      'yt-dQw4w9WgXcQ',
      'file-trk_123',
      'short-AbCd1234',
      'placeholder-1',
      B,
      A,
      null,
      ''
    ]),
    [A, B]
  );
});

test('makeBrowserToken and cleanDeviceId match verified 2026 Suno header formats', () => {
  const raw = Core.makeBrowserToken(1798660000000);
  const outer = JSON.parse(raw);
  assert.equal(typeof outer.token, 'string');
  const inner = JSON.parse(Buffer.from(outer.token, 'base64').toString('utf8'));
  assert.deepEqual(inner, { timestamp: 1798660000000 });

  assert.equal(Core.cleanDeviceId('"%22dev-abc-123%22"'), 'dev-abc-123');
  assert.equal(Core.cleanDeviceId('"a1b2c3d4-e5f6"'), 'a1b2c3d4-e5f6');
  assert.equal(Core.cleanDeviceId('bad;drop=1'), 'baddrop1');
});

test('tab URL matchers identify interactive suno.com tabs and AIU Host Deck tabs while excluding embeds and API subdomains', () => {
  assert.equal(Core.isSunoTabUrl('https://suno.com/'), true);
  assert.equal(Core.isSunoTabUrl('https://suno.com/create'), true);
  assert.equal(Core.isSunoTabUrl('https://www.suno.com/playlist/' + PL), true);
  assert.equal(Core.isSunoTabUrl('https://suno.com/embed/' + A), false, 'embed iframe is not a user app tab');
  assert.equal(Core.isSunoTabUrl('https://studio-api.prod.suno.com/api/playlist/me'), false);
  assert.equal(Core.isSunoTabUrl('https://auth.suno.com/v1/client'), false);
  assert.equal(Core.isSunoTabUrl('http://suno.com/'), false);

  assert.equal(Core.isDeckTabUrl('https://musicman12091.github.io/aiu-dj-player/'), true);
  assert.equal(Core.isDeckTabUrl('https://musicman12091.github.io/aiu-zur-visualizer/'), false);
  assert.equal(Core.isDeckTabUrl('http://127.0.0.1:8766/aiu-dj-player/'), true);
  assert.equal(Core.isDeckTabUrl('http://localhost:8765/'), true);
});

test('extension manifest, MAIN-world execution, zero stored tokens, and zero Discord coupling', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(files, ['background.js', 'content-deck.js', 'core.js', 'popup.js']);

  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage', 'tabs', 'activeTab', 'scripting']);
  for (const hp of [
    'https://suno.com/*',
    'https://*.suno.com/*',
    'https://musicman12091.github.io/*',
    'http://127.0.0.1/*',
    'http://localhost/*'
  ]) {
    assert.ok(manifest.host_permissions.includes(hp), 'missing host_permission: ' + hp);
  }
  assert.ok(!JSON.stringify(manifest).includes('discord.com'), 'must stay 100% separate from discord-link-catcher');
  assert.ok(!JSON.stringify(manifest).includes('<all_urls>'));

  const bg = read('background.js');
  assert.match(bg, /world:\s*'MAIN'/);
  assert.match(bg, /window\.Clerk\.session\.getToken\(\)/);
  assert.match(bg, /https:\/\/studio-api\.prod\.suno\.com/);
  assert.match(bg, /\/api\/playlist\/create\//);
  assert.match(bg, /\/api\/playlist\/v2\/'\s*\+\s*playlistId\s*\+\s*'\/tracks\/add/);
  assert.match(bg, /\/api\/playlist\/update_clips\//);

  // Zero stored tokens: chrome.storage only saves session stats/lastSync metadata, never token/jwt/cookie
  assert.doesNotMatch(bg, /chrome\.storage\.(?:local|sync)\.set/);
  assert.match(bg, /token\s*=\s*null;/);
  for (const f of files) {
    assert.doesNotMatch(read(f), /discord\.com|AIU_DISCORD_CAPTURE/);
  }
});
