# aiu-dj-worker

The Cloudflare Worker behind the DJ Deck (worker 3.8.1). One file (`src/index.js`), no dependencies, free plan. Live address: `https://aiu-dj-worker.musicman12091.workers.dev`.

| Endpoint | What it does |
|---|---|
| `GET /resolve?url=<suno link>` | Follows `suno.com/s/…` redirects, refuses cover-image links, and returns `{ ok, songUuid, title, artist, originalUrl, embedUrl, audioUrl, audioUrlSource, streamProxyUrl, coverUrl, durationSeconds, lyrics }`. `lyrics` (3.6.0) is the song's lyric text when the page carries it next to this song's own id, cleaned and cut to 30,000 characters, else `null`. It is for the host deck's stage only: `POST /queue` drops any `lyrics` field, so lyrics never reach the public queue. `audioUrl` is scraped from `suno.com/embed/<id>` (JSON `audio_url` / `media_urls`, or `og:audio`). Titles are decoded (`&#xE9;` → é). Only Suno addresses are accepted, so it can't be used as an open proxy. |
| `GET /resolve?url=https://suno.com/playlist/<id>` | **3.6.0.** Expands a public Suno playlist: `{ ok, kind: "playlist", playlistId, title, originalUrl, source, total, truncated, tracks: [{ songUuid, originalUrl, title, artist, coverUrl, durationSeconds, lyrics }] }`, at most 75 songs, in playlist order. Reads `studio-api.prod.suno.com/api/playlist/<id>/?page=N` first; if that is refused it falls back to the playlist page and returns song ids only (`source: "html"`, other fields `null`). `playlist_not_found` (404) / `upstream_blocked` (502) when neither works. Remembered for 5 minutes. `/submit` and `/inbox/ingest` still refuse playlists. |
| `GET /resolve?url=<soundcloud link>` | **3.8.0.** Accepts `soundcloud.com` (also `www.` / `m.`), `on.soundcloud.com/<code>` and `soundcloud.app.goo.gl/<code>`. Short links are followed hop by hop (only those two short hosts are ever fetched) to `https://soundcloud.com/<artist>/<track>[/s-<token>]`; tracking parameters are dropped. Returns `{ ok, provider: "soundcloud", songUuid: "sc-<artist>/<track>", canonicalUrl, title, artist, coverUrl }` with the last three read from `soundcloud.com/oembed` (`null` when oEmbed will not describe the track). `400` JSON for a redirect that leaves SoundCloud (`not_soundcloud`), a set (`playlist`) or a profile / site page (`not_a_song_link`). `POST /submit` and `POST /inbox/ingest` take the same SoundCloud track and short links (stored with `trackType: "soundcloud"` and `originalUrl`), and `POST /unsubmit` accepts the `sc-…` ID; a set is refused with `400` `playlist`. |
| `GET /stream?id=<song id>` | Off unless `STREAM_ENABLED` is `true`. While off it returns `stream_disabled` immediately and does not contact `cdn1.suno.ai`. When on, it relays a clear audio file (the scraped URL when it is a real container, then `cdn1` / `cdn2`) with `Access-Control-Allow-Origin: *` and byte ranges. |
| `GET /queue` | The saved queue (anyone can read). **3.6.0:** answered with `Cache-Control: public, max-age=10`, so with `[cache] enabled = true` in `wrangler.toml` Cloudflare serves listeners from its edge for 10 seconds without running the Worker. The Worker also keeps its own 10-second copy, so even uncached requests cost at most one KV read per 10 seconds per running instance. A publish is visible to new listeners within about 10 seconds. |
| `POST /queue` | Saves the queue (up to 500 songs, 1 MB). Needs header `X-AIU-Host-Key`. |
| `GET /playlist` | Slim public view for the guest page: now playing, up next, recently played, how many are waiting, open/paused. `inboxOpen` stays true while a session queue is active so Playlist and Recently Played still show when new requests are paused. Notes on songs still waiting for approval aren't included. |
| `POST /submit` | Guest request `{ url, name, pin, blurb }`. Needs a valid name + PIN (a new name is claimed). Looks the song up, refuses duplicates and anything while paused, allows one request per address every 15 seconds, and stores it for the deck (kept up to 3 days). |
| `GET /inbox` | Waiting guest requests, plus `withdrawn` (songs guests took back). Needs `X-AIU-Host-Key`. `?since=<marker>` answers instantly when nothing new has arrived. |
| `POST /login` | `{ name, pin }` checks a guest's name + 4-digit PIN. The first PIN used with a name claims it. PINs are stored as salted SHA-256 hashes. 5 wrong in a row lock the name for 15 minutes (`locked`, `retryAfter`); otherwise `wrong_pin` with `triesLeft`. |
| `POST /unsubmit` | `{ name, pin, songUuid, subId }` takes back the guest's own song while it's waiting or in the playlist. Refuses `not_yours`, `already_playing`, `already_played`. The deck removes it at its next inbox check; `/playlist` hides it straight away. |
| `POST /inbox/ack` | `{ ids, withdrawn }` removes requests the deck has taken in and take-backs it has applied. **3.7.0:** `remoteIds` also removes remote commands the PC master has run. Needs `X-AIU-Host-Key`. |
| `POST /remote/state` | **3.7.0 mobile remote.** The PC master deck saves the mirror a phone remote shows: `{ masterHostId, nowPlaying, preCue, clock, tracks, inbox, toggles, hygieneTossed, lyricOffset }`. Stored under `remote:state` for 6 hours, at most 128 KB, with `issuedAt` set by the Worker. Only plain fields are kept: lyrics, nested data and anything named like a key or token are dropped, and a body that contains the host key is refused. Needs `X-AIU-Host-Key`. |
| `GET /remote/state[?since=<issuedAt>]` | **3.7.0.** `{ ok, state, issuedAt, now }`, or `{ ok, skipped: true, issuedAt, now }` when nothing is newer than `since`. Needs `X-AIU-Host-Key`. |
| `POST /remote/cmd` | **3.7.0.** A phone tap: `{ cmdId, action, payload }` with `action` one of `transport`, `play_now`, `swap_up_next`, `move_track`, `remove_track`, `add_links`, `inbox_action`, `toggle_setting`, `lyric_offset`. Kept for 5 minutes under `rcmd:<time>:<random>`; bumps `remote:cmd_mark`. `GET /inbox?rcmdSince=<marker>` returns waiting commands as `remoteCmds` + `remoteCmdMarker`. Needs `X-AIU-Host-Key`. |
| `POST /remote/ack` | **3.7.0.** `{ ids }` removes remote commands the PC master has run (same as `remoteIds` on `/inbox/ack`). Needs `X-AIU-Host-Key`. |
| `POST /inbox/ingest` | **3.6.0.** The host's own intake (used by `tools/discord-link-catcher`). `{ items: [{ url, submittedBy, blurb, capturedAt }] }` (or one such object), up to 20 per call, with `X-AIU-Host-Key`. Takes Suno song links and YouTube links (`songUuid: "yt-<11-character id>"`, title and channel from YouTube oEmbed). No name/PIN, no cooldown, and it works while guest requests are paused. Answers `{ ok, accepted: [{ id, songUuid, title, artist }], rejected: [{ url, error }] }`; a song already waiting, queued or playing is `already_in_queue`. Records use the same `sub:` ids (30 characters) and inbox as guest requests, with `source: "ingest"` and no `owner`. Costs one KV list per call. |
| `POST /account/reset` | `{ name }` forgets a guest's PIN so their next one claims the name again. Needs `X-AIU-Host-Key`. |
| `GET /health` | Status check. |
| `POST /reset` | **Draft 3.5.0, not deployed.** `{ "confirm": "reset-all" }` with `X-AIU-Host-Key`. Empties the saved queue and the guest inbox + take-back list; keeps guest names/PINs and the pause switch. |
| `POST /upload` | **Draft 3.5.0, not deployed, off unless `UPLOADS_ENABLED` is `true`.** Multipart `name`, `pin`, `blurb`, `file` (.wav/.ogg/.mp3, matching MIME, ≤ 20 MB). Stored 3 days; not added to `/inbox` (the deck can't play files yet). `GET /uploads` (host key) lists them and `GET /audio?id=` returns one. |

## Settings

| Name | Type | Value |
|---|---|---|
| `AIU_QUEUE_KV` | KV namespace binding | namespace `AIU_QUEUE_KV` (id `d1e4316a4a454f0da817d7cc5efc64a4`) |
| `AIU_HOST_KEY` | **Secret** | A long random string you make up. The deck needs the same value to save the queue. Never commit it. |
| `STREAM_ENABLED` | Variable (optional) | `false` (default). `true` turns audio relaying back on. The deck also skips `/stream` and `cdn1.suno.ai` unless its own `STREAM_ENABLED` constant is `true`. |
| `SUBMIT_GAP_SECONDS` | Variable (optional) | Seconds between guest requests from one address. Default `15`. |
| `UPLOADS_ENABLED` | Variable (optional, draft 3.5.0) | `false` (default). Leave off until the deck can play uploaded files. |

## Deploy option A: Cloudflare dashboard (no tools needed)

1. dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker** → name it `aiu-dj-worker` → **Deploy**.
2. **Edit code** → delete everything → paste all of `src/index.js` → **Deploy**.
3. Worker → **Settings** → **Bindings** → **Add** → **KV namespace** → variable name `AIU_QUEUE_KV`, namespace `AIU_QUEUE_KV` → **Deploy**.
4. **Settings** → **Variables and Secrets** → **Add** → type **Secret**, name `AIU_HOST_KEY`, value = your host key → **Deploy**.
5. Copy the Worker's `https://aiu-dj-worker.<subdomain>.workers.dev` address from its overview page. Opening `<that address>/health` should show `"queueBound":true,"writesProtected":true`.

## Deploy option B: wrangler

```
cd worker
npx wrangler deploy
npx wrangler secret put AIU_HOST_KEY
```

## Free-plan limits that matter

- **KV: 1,000 saves a day**, resetting at 00:00 UTC (6 pm Regina). The deck batches edits, and each guest request costs one or two, so a party with a few dozen requests uses roughly a quarter to a third. Deletes and listings have their own 1,000-a-day allowances. The deck only lists the inbox when something new arrived, plus once every 5 minutes. Reads are 100,000 a day.
- **Requests: 100,000 a day.** Each song uses a lookup plus a few audio requests, so this isn't the limit for a party.
- Lookups are remembered in the Worker's memory for up to 6 hours, which spares Suno repeat requests.

## Testing locally

`TEST_SUNO_ORIGIN`, `TEST_SUNO_API_ORIGIN`, `TEST_YT_ORIGIN` and `TEST_CDN_ORIGINS` point the Worker at local mocks of Suno and YouTube for automated tests. Never set them in production.

`node --test tools/worker-phase2.test.mjs` covers lyrics, playlist expansion, the cacheable queue read and `/inbox/ingest` with fixture pages. The song-page fixture follows the live suno.com layout as checked in December 2026: the clip JSON sits once-escaped in a flight stream, the lyrics are `metadata.prompt` of the clip with the song's own id, and lyrics longer than about a thousand characters are a `$<row>` pointer to a text row (`<row>:T<hex byte length>,<text>`). The playlist API shape (`playlist_clips[].clip`) was confirmed against three real public playlists on the same date. If Suno changes either, `lyrics` and `tracks` come back empty rather than wrong.
