# AIU Suno Playlist Bridge

Standalone Manifest V3 Chrome extension (`v6.1.2`, deck contract `v15`) that connects the AIU Host Deck's **Party Playlist Maker** (`index.html`) directly to an open, signed-in `https://suno.com` tab so `#btnSendSunoPlaylist`, Auto-Add on `Played`, and `Capture Stable Queue` create and update a **real playlist on your Suno account on the fly**.

## What v6.1.2 fixes

A stale cached Host Deck tab pushed about 200 old Played rows (unpublished works in progress included) into Suno, and a double-click made two playlists with 400 tracks. Five guards now stand in the way:

- **Unpublished Vault Shield (default ON).** Every clip is looked up with `GET /api/clip/<uuid>` before anything is created or added. That lookup works for your own clips and for guests' clips; the owner-only `/api/feed/` listing is never used. Lookups run 4 at a time and the answers are kept in the exact order the deck sent the clips. `is_trashed === true` is always dropped. Unless the deck sends `publicOnly: false`, anything that is not confirmed `is_public === true` is dropped too and reported as `skippedUnpublished`. The deck toggle is `#btnPublicOnlySuno` (**Vault Shield: ON/OFF**, stored in `aiu_suno_public_only_v1`). A clip whose lookup fails for a passing reason is reported as `skippedUnverified` and tried again on the next sync. If nothing is left to add, no empty playlist is created.
- **Pre-v15 dumps are dropped, and no deck tab is refused.** A page-sent sync call is forwarded only when it carries `schemaVersion: 15` and the page carries `document.documentElement.dataset.partyPlaylistVersion === 'v15'`. An older deck (the v12 build GitHub Pages can still be serving) is not blocked and shows no "reopen" toast. `content-deck.js` mounts a **LIVE SUNO PLAYLIST MAKER** bar inside `#activePlaylistSection` instead:
  - On first attach it records every existing Played row id from `aiu_a57_dj_deck_v2` as a baseline (kept in `aiu_suno_live_shim_v1`). Those rows are never sent.
  - A 2-second watcher appends only rows that turn Played afterwards to `aiu_party_playlist_v1` and syncs their Suno UUIDs. More than 4 new Played rows in one scan is treated as a bulk load of old history and ignored.
  - **Capture Stable Queue** snapshots `[nowPlaying, preCue, ...queue]` in order. **New / Clear** (two clicks within 5 seconds) empties the live playlist and forgets the auto-created Suno playlist. **Copy Suno Link** copies the playlist link.
  - `#btnSendSunoPlaylist` clicks and `AIU_EXPORT_SUNO_PLAYLIST` are intercepted in the capture phase, so only `aiu_party_playlist_v1` is sent (plus the Suno song playing right now when it is empty). The old deck's Played-history clip list is never forwarded.
  - On a v15 deck the bar is not mounted and the native Party Playlist Maker is used.

  The background worker still refuses untagged payloads on its own. The v15 deck, in turn, does not sync through a bridge older than v6.1.2.
- **One queue for every create and add.** `background.js` runs all playlist work through a single queue, so two requests cannot interleave. `playlistId`, `autoCreated`, `syncedByPlaylist` and `requestId` nonces are kept in `chrome.storage.local` and `chrome.storage.session`, so a worker that Chrome puts to sleep after 30 seconds picks the same playlist up again. A blank-target request reuses the playlist the bridge already auto-created for that dated title; a finished `requestId` is answered from the stored result with no API call.
- **Deleted playlist recovery.** If the auto-created playlist answers 404 or `is_trashed === true`, the bridge forgets it and recreates it from the whole Party Playlist. A playlist you pasted yourself is never recreated: you get a "not found" message instead. **New / Clear Playlist** (`#btnClearPartyPlaylist`), deck Reset and blanking the target field also make the bridge forget its playlist.
- **Paging, batches and a locked button.** Existing clips are read with `GET /api/playlist/<id>/?page=1..15` and de-duplicated. Clips are added 30 per call, in order. `#btnSendSunoPlaylist` is disabled and reads `Syncing X/Y...` until the sync finishes.

## Security & Privacy Guarantees

- **Zero stored tokens.** Runs playlist operations on demand inside your open `suno.com` tab (`chrome.scripting.executeScript` with `world: 'MAIN'`) using the tab's own live session (`window.Clerk.session.getToken()` or 2026 `__session` JWT cookie) and never stores, logs, or transmits tokens outside `suno.com`. The persisted state is written through a strict whitelist: playlist and clip ids, playlist names, booleans and timestamps only.
- **100% separate from `tools/discord-link-catcher`.** Installs as its own standalone extension and never accesses Discord.
- **Auto-injects into open Host Deck tabs.** Loading or reloading the extension automatically attaches `content-deck.js` to any already-open AIU Host Deck tab so `#btnSendSunoPlaylist` and live Auto-Sync light up immediately without reloading your deck tab.
- **Server + Deck deduplication.** Checks existing clips on the target Suno playlist before adding tracks so zero songs are ever double-added. Non-Suno (`yt-*` / local audio) tracks are cleanly skipped.

## Suno Endpoints (`world: 'MAIN'` on `suno.com`)

- **Hosts:** `https://studio-api.prod.suno.com` (primary) with same-origin `https://suno.com/a` fallback
- **Headers:** `Authorization: Bearer <ephemeral-jwt>`, `Browser-Token`, `Device-Id`, `Content-Type: application/json`
- **Create Playlist:** `POST /api/playlist/create/` (`{ "name": "<title>" }`)
- **Read Playlist Clips (dedup):** `GET /api/playlist/<playlist_id>/?page=1..15` (reads `name`, `is_trashed`, `num_total_results`, `playlist_clips[].clip.id`)
- **Clip Lookup (Vault Shield):** `GET /api/clip/<clip_id>` (reads `id`, `is_public`, `is_trashed`)
- **Add Tracks:** `POST /api/playlist/v2/<playlist_id>/tracks/add` (`{ "clip_ids": [...] }`, 30 per call), with V1 fallback `POST /api/playlist/update_clips/` (`{ "playlist_id": "<id>", "update_type": "add", "metadata": { "clip_ids": [...] } }`)

Create and `v2/tracks/add` were confirmed against the live site. The clip lookup and the `is_trashed` field on a playlist are exercised here only against a local stand-in for Suno's API, so treat the first live sync after this update as the real check: watch the deck's status line and the playlist on suno.com.

## Install / Update

1. Chrome → `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `C:\Users\DerekSE\Desktop\AIU-Suno-Bridge` (or `tools/suno-playlist-bridge`). After an update, press the extension's **reload** arrow on that page, then reload the Host Deck tab.
2. Keep one signed-in `https://suno.com` tab open alongside your AIU Host Deck tab.
3. In the Host Deck's **Party Playlist Maker**:
   - Leave **Target Suno Playlist** blank to auto-create a dated `AI: UNDERGROUND — Live Set (YYYY-MM-DD)` playlist on first sync, or paste an existing `https://suno.com/playlist/<uuid>` link.
   - Keep **Auto-Sync Suno: ON** to push newly added Suno tracks automatically on `Played` and `Capture Stable Queue`, or click **Send to Suno Playlist** anytime.
   - Keep **Vault Shield: ON** unless you mean to put unpublished songs on the playlist. Rows the shield refused are tagged **BLOCKED** in the Party Playlist.

## Tests

```sh
node --test tools/suno-bridge.test.mjs
node tests/verify-suno-bridge.cjs
```

The unit file runs `background.js` unmodified inside `node:vm` against a stand-in `chrome.*` API and Suno API, including throwing the worker away mid-sync to model the MV3 sleep. `verify-suno-bridge.cjs` loads the real extension in Chromium (Playwright) and stops its service worker through the browser.
