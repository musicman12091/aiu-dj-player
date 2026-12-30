# AIU Suno Playlist Bridge

Standalone Manifest V3 Chrome extension (`v6.1.1`) that connects the AIU Host Deck's **Party Playlist Maker** (`index.html`) directly to an open, signed-in `https://suno.com` tab so `#btnSendSunoPlaylist`, Auto-Add on `Played`, and `Capture Stable Queue` create and update a **real playlist on your Suno account on the fly**.

## Security & Privacy Guarantees

- **Zero stored tokens.** Runs playlist operations on demand inside your open `suno.com` tab (`chrome.scripting.executeScript` with `world: 'MAIN'`) using the tab's own live session (`window.Clerk.session.getToken()` or 2026 `__session` JWT cookie) and never stores, logs, or transmits tokens outside `suno.com`.
- **100% separate from `tools/discord-link-catcher`.** Installs as its own standalone extension and never accesses Discord.
- **Auto-injects into open Host Deck tabs.** Loading or reloading the extension automatically attaches `content-deck.js` to any already-open AIU Host Deck tab so `#btnSendSunoPlaylist` and live Auto-Sync light up immediately without reloading your deck tab.
- **Server + Deck deduplication.** Checks existing clips on the target Suno playlist (`GET /api/playlist/<uuid>/?page=1`) before adding tracks so zero songs are ever double-added. Non-Suno (`yt-*` / local audio) tracks are cleanly skipped.

## Verified 2026 Suno Endpoints (`world: 'MAIN'` on `suno.com`)

- **Hosts:** `https://studio-api.prod.suno.com` (primary) with same-origin `https://suno.com/a` fallback
- **Headers:** `Authorization: Bearer <ephemeral-jwt>`, `Browser-Token`, `Device-Id`, `Content-Type: application/json`
- **Create Playlist:** `POST /api/playlist/create/` (`{ "name": "<title>" }`)
- **Read Playlist Clips (dedup):** `GET /api/playlist/<playlist_id>/?page=1`
- **Add Tracks:** `POST /api/playlist/v2/<playlist_id>/tracks/add` (`{ "clip_ids": [...] }`), with V1 fallback `POST /api/playlist/update_clips/` (`{ "playlist_id": "<id>", "update_type": "add", "metadata": { "clip_ids": [...] } }`)

## Install / Update

1. Chrome → `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `C:\Users\DerekSE\Desktop\AIU-Suno-Bridge` (or `tools/suno-playlist-bridge`).
2. Keep one signed-in `https://suno.com` tab open alongside your AIU Host Deck tab.
3. In the Host Deck's **Party Playlist Maker**:
   - Leave **Target Suno Playlist** blank to auto-create a dated `AI: UNDERGROUND — Live Set (YYYY-MM-DD)` playlist on first sync, or paste an existing `https://suno.com/playlist/<uuid>` link.
   - Keep **Auto-Sync Suno: ON** to push newly added Suno tracks automatically on `Played` and `Capture Stable Queue`, or click **Send to Suno Playlist** anytime.

## Tests

```sh
node --test tools/suno-bridge.test.mjs
node tests/verify-suno-bridge.cjs
```
