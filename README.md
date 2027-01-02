# AI: Underground — DJ Deck

**Live deck:** https://musicman12091.github.io/aiu-dj-player/

A single-page DJ deck for running live Suno listening parties from a phone or a desktop window (built for a Samsung Galaxy A57 and a Chrome window shared in Discord).

Current version: **v5.0**

**Guest request page:** https://musicman12091.github.io/aiu-dj-player/submit.html (needs the Worker)

## Two ways it runs

| | Without a Worker (default) | With the `aiu-dj-worker` Cloudflare Worker |
|---|---|---|
| Song lookups | Free public services (Microlink, allorigins, corsproxy.io): roughly 12–25 short links a day | Your Worker, which follows `suno.com/s/…` links itself: no daily lookup cap worth worrying about |
| Playback | Suno's embedded player. Auto-next waits for a tap when the length is unknown | Suno's embedded player, loaded straight into the iframe. Auto-next counts down `durationSeconds` from `/resolve`. Direct `/stream` and `cdn1.suno.ai` probes stay off (`STREAM_ENABLED` is false). The deck does not warn that a direct file could not play |
| Install | Add to Home Screen / install as an app. `manifest.json` opens the deck; the shortcut opens guest requests | Same manifest and service worker. The worker API and Suno embeds are not cached |
| Queue storage | This browser only | This browser only |
| Guest requests | Not available | Guests can submit through `submit.html`. This local deck does not poll for requests |

The WebGL/canvas visualizer is gone. Queue, Pre-cue, and auto-next behavior are unchanged by that removal.

## Connecting the Worker

Deploy the Worker first: see [`worker/README.md`](worker/README.md). Then open this link once on the phone that runs the party, with your two values filled in:

```
https://musicman12091.github.io/aiu-dj-player/#worker=https://aiu-dj-worker.musicman12091.workers.dev&key=<your host key>
```

The deck and the guest page already use that Worker address when `#worker=` is missing. The deck saves a `#key=` on the phone and immediately wipes it from the address bar.

## What it does

- **Now Playing**
  - **Suno player:** `#sunoEmbedFrame` loads `suno.com/embed/<id>` as soon as the song starts. That is normal playback. `cdn1.suno.ai/<id>.mp3` is locked (CloudFront 403 MissingKey) and the page file is a scrambled `.m4a` that only Suno's player can decode, so the deck does not try `/stream` or the CDN unless `STREAM_ENABLED` is turned on in both the deck and the Worker.
  - **Pre-cue (Next):** the slot in front of the song that is playing. The next Playlist song is moved here and pre-loaded in a hidden Suno embed (no autoplay, so it stays silent). The deck shows that title the whole time something is playing.
  - **Auto-next countdown:** the deck owns switching: archive Now Playing to Played, promote Pre-cue, refill Pre-cue, navigate the Suno iframe, and request autoplay. Its clock estimates the end from `durationSeconds` plus a 6-second load allowance; it cannot read Suno's internal `ended`, pause, or seek events. Missing length now triggers up to four bounded lookup attempts and an explicit **Retry length** control, instead of a permanent stopped clock. Length arriving through queue sync also arms the current clock against this device's start time. Hold and Auto-next OFF preserve remaining time across delayed callbacks. Resume/reload starts a fresh clock. A slow short-link lookup cannot queue a second stale advance or override Hold.
  - **Embed autoplay:** after a host gesture, the deck navigates each new embed with `?autoplay=1` and delegates the autoplay permission. This requests playback; it cannot confirm that Suno started sound or bypass a browser refusal. If the browser blocks playback, use the Suno play control. Tests distinguish requesting autoplay from verified audible playback.
  - **Playback status:** an expandable panel reports this device's clock/queue blocker and lets the host copy a diagnostic snapshot without the host key. The queue and Play Next are local to this browser.
  - **Auto-next On/Off** switch, remembered on the phone.
  - After a reload, a **▶ Resume** button brings back the last song. Nothing starts playing by itself.
- **Add to Playlist** accepts Suno and YouTube links, Discord pastes and local audio. Enter submits the text box. Shift+Enter adds a line.
- **Playlist Maker** accepts one `Title - @Artist` per line. Use Link on a NEEDS LINK row or in Up Next to attach a song without changing the order. An unlinked title plays silently with a count-up clock until you press Play Next.
- **Copy List** copies Up Next followed by the remaining queue in order. Played and Failed stay in the history drawer.
- **Safety**
  - ✕ and Clear show a 5-second **Undo** bar.
  - ↻ Reload and ⚠ Failed need a second tap within 3 seconds.
  - Next looks a short link up *before* switching. If it's dead, the current song keeps playing.

## Install the deck

`index.html` and `submit.html` are one installable app (`display: standalone`).

- Both pages link `manifest.json`, set `theme-color` to `#090b10`, and set the Apple web-app metas (`apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style`, `apple-mobile-web-app-title`).
- `sw.js` precaches the app shell (both HTML pages, `deck-slots.js`, the manifest, and the PNG icons) and falls back to that cache when this origin is offline. It does not intercept `aiu-dj-worker.musicman12091.workers.dev` or Suno. Cloudflare Pages serves `manifest.json` and `sw.js` from the repo root (`_headers` sets the manifest type and keeps the service worker uncached).
- Icons are PNG files in `icons/` (192 and 512, plus a maskable 512 and the Submit shortcut). Chrome does not treat the data-URI SVG from the ticket as an installable icon, so the manifest points at these files. The artwork matches that SVG: green **AIU** on `#10b981`, and a sky **+** for guest requests.

**Playback timing:** auto-next still uses a deck-owned estimate. Use Hold when pausing inside Suno; the parent page cannot read that internal pause event.

## Guest request page (`submit.html`)

A separate page for party guests. Share it with the deck's **🔗 Copy guest link** button (Pending tab).

One screen, top to bottom on a phone. On a wide window the request form sits beside the playlist.

- **Name + 4-digit PIN.** The first person to use a name claims it with their PIN. The phone remembers both, so guests only enter them once. **Switch** signs out. Guests can also just fill them in and submit; that signs them in.
- **Send a song to the DJ:** a Suno song link, an optional note about the song (up to 280 characters), then **Send to DJ**. The Worker looks the song up straight away, so it reaches you with title, artist and length. YouTube links and audio files are labelled "coming soon" and can't be sent yet (see *Guest submissions* below). A chosen .wav/.ogg/.mp3 file can still be previewed on the guest's own phone.
- **Guest-only page:** no link, manifest or redirect leads from `submit.html` to the deck, and no developer wording is shown.
- **Your requests:** a live status for each (sent → waiting for approval → in the playlist #n → playing now → played) and an **Unsubmit** button until it starts playing. Unsubmit needs a second tap within 3 seconds.
- **Playlist:** Now playing (with who requested it and their note), then every approved song with album art, title, artist, length and who requested it, in its own scrolling box. The counter at the top right shows how many approved songs there are and their total running time ("6 songs · 23 min"; a + means some lengths are unknown). Guests can't reorder anything. Their own songs show **Unsubmit**.
- **Recently played** underneath. Everything refreshes every 30 seconds.
- **PIN safety:** PINs are stored scrambled (salted hash), so nobody can read them back. Five wrong PINs in a row lock that name for 15 minutes, and one phone gets 20 wrong PINs or new names per 10 minutes.
- **Forgotten PIN:** tap **🔑 Reset PIN** on the deck's Pending tab and type their name. Their next PIN claims the name again.
- **Refused with a plain message:** playlist links, cover-image links, non-Suno links, a song already playing / queued / waiting, a second request from the same person within 15 seconds, and anything while requests are paused.
- **On the deck:** songs a guest unsubmits disappear from Pending or Playlist at the next inbox check (within about 20 seconds), with a status line saying who took back what. Requests appear in **Pending** marked REQUEST, with "🙋 requested by …" and the note. The Pending tab lights up and the status line names the requester. Nothing plays until you approve it. Who requested a song stays with it into Now Playing, Played and the shoutout copy list.
- **Guest requests: OPEN / PAUSED** (Pending tab) closes the inbox within seconds. Only a device with the host key can change it.
- Unapproved requests the deck never picked up are deleted by Cloudflare after 3 days.

## Local queue

The Local PC chip shows that the host deck stores its queue in this browser. The deck only contacts the Worker for Suno metadata. Reset clears local playback and list history.

## Where data lives

- On the phone: browser local storage (queue, history, remembered lookups, Worker address, host key, and Auto-next). Different browsers, including an app's built-in browser, keep separate copies. An installed PWA keeps that same storage for its origin.

## Audio and Suno's terms

Songs play in Suno's own embedded player. The deck does not download, store, or re-upload audio files. `/resolve` is used for the title, art, and length. Relaying a file through the Worker is off: `STREAM_ENABLED` defaults to `false` in `worker/wrangler.toml` and in the deck. Set both to `true` only if a clear file stream works again. Suno's terms may still not allow relaying.

## Files

| File | Purpose |
|---|---|
| `index.html` | The deck: markup, inline compiled CSS, and script. No build step is needed to run it. |
| `audio-reactivity.js` | Unused by the deck after the visualizer was removed. Kept so `tools/audio-reactivity.test.mjs` still runs. |
| `deck-slots.js` | Now Playing / Pre-cue / Playlist rules, shared with `tools/deck-slots.test.mjs`. |
| `submit.html` | The guest request page. Same single-file setup. |
| `manifest.json` | Installable PWA manifest for the deck (the guest page does not link it). |
| `sw.js` | App-shell service worker (cache `aiu-deck-shell-v3`, relative `./` paths). Worker / API requests are network-only and never cached. |
| `submit-uploader.js` | Guest form helpers: link checks, local file preview (object URLs always released), when **Send to DJ** can be pressed. |
| `icons/` | PNG icons used by the manifest and Apple touch icon. |
| `tools/build-css.mjs` | Optional. Regenerates the inline Tailwind CSS (v3.4.17) in both pages after you add or change classes: `node tools/build-css.mjs` |
| `worker/src/index.js` | The Cloudflare Worker (`/resolve`, `/stream`, `/queue`, `/playlist`, `/submit`, `/inbox`; draft 3.5.0 adds `/reset` and an off-by-default `/upload`). One file, no dependencies. Live is still 3.4.1 until it is deployed. |
| `worker/wrangler.toml` | Worker settings for `wrangler deploy` (KV binding included; the host key is a secret and is never committed). |

## Version history

| Version | Ticket | Change |
|---|---|---|
| v1.0 | AIU-GH-001 | Spike: persistent Suno embed + A/B/C rehearsal queue |
| v1.1 | AIU-GH-002 | Short-link resolver |
| v2.0 | AIU-GH-003 | Decluttered mobile deck: Pending / Playlist / Failed |
| v2.1–v2.3 | AIU-GH-003a | Resolve before play, keep full-link IDs, redirect decoding, no cover-image IDs |
| v2.4 | Audit Option C | Inline CSS, Played history, undo and tap-twice safety, 44 px targets, pinch zoom, priority lookup lane, stricter link parsing, duplicate check, cleaned lookup storage |
| v3.0 | Worker + auto-play | Cloudflare Worker lookups, direct streaming with hands-free auto-advance, Suno-embed fallback with length-based countdown, live Web Audio visualizer, KV queue sync with host key, Resume after reload, Media Session |
| v3.1 | Guest requests | `submit.html` guest page (Submit / Playlist tabs), Worker inbox with cooldown, duplicate and open/closed checks, requests in Pending with requester + note, requester credited in Now Playing / Played / copy list, open/paused switch, copy guest link, 20-second cap on save delay |
| v3.4 | THADEUS-001/002/003 | Resolve returns the audio URL scraped from the Suno embed (or og:audio). If `/stream` fails, the deck plays that URL — or `cdn1.suno.ai/<id>.mp3` — in `#nativeAudioPlayer` without `crossorigin`, then Suno's embed. Deck and guest page default to `https://aiu-dj-worker.musicman12091.workers.dev`. Guest playlist and recently played stay visible while requests are paused; a live session keeps the inbox open. Five-scene 60fps visualizer with a scene pill and a beat engine when the analyser is silent. |
| v3.5 | THADEUS-004 | Suno's embed is the player. The deck skips `/stream` and `cdn1.suno.ai` (`STREAM_ENABLED` defaults to false on the deck and the Worker) and no longer shows "Direct stream unavailable". Auto-next still counts down `durationSeconds` from `/resolve`, and the five-scene visualizer still runs on every song. |
| v3.6 | THADEUS-005 | Auto-next archives the song that just finished (even if its row was still queued) and loads the next distinct Playlist song. After one click on the deck, later embeds use Suno's `?autoplay=1`. The deck and the guest page use a two-column layout on a wide window; phones stay a single column. |
| v3.7 | THADEUS-006 | The embed countdown advances by itself. The end time stays tied to when the song started, a repeat of the current song is not treated as next while another song is queued, and the clock keeps trying (animation frame, a short worker tick, and when the tab wakes) instead of clearing itself before the next song has loaded. |
| v3.8 | THADEUS-007 | Three slots: Now Playing, Pre-cue, Playlist. Auto-next and Play Next swap the pre-cued song in and refill Pre-cue from Playlist. A hidden Suno embed pre-loads the next song without autoplay. Queue sync cannot store the audible song as Pre-cue. |

| v3.9 | THADEUS playback + visualizer repair | Real tab-audio visualizer; resilient estimated auto-next clock, bounded metadata recovery, sync recovery, pause/restart handling, transition guards, and per-device playback diagnostics. Removes procedural beat fallbacks. |
| v4.0 | THADEUS-009 | Removes the WebGL/canvas visualizer. Suno embed stays the player (`STREAM_ENABLED` false, no direct-stream warning). Host deck and guest page install as a standalone PWA. Pre-cue, auto-next, and Play Next stay. |
| v4.1 | ALPHA overhaul | Visible AIU/AUI/"AI: Underground" tags removed (slug, storage keys and Worker header unchanged). Crimson / maroon / blue / gold WCAG AA theme shared through `theme.css`. Header **Reset** opens a confirm dialog; only "Yes, reset" stops playback and clears current + N-1 list, queue, submission and history keys. No autoplay on load or refresh. **Auto-Next** toggle defaults OFF (Pause on End) under the new key `aiu_auto_next_v2`; when ON it stops after the last queued song instead of wrapping. `submit.html` gains a standalone uploader for Suno/YouTube links and .wav/.ogg/.mp3 files with local preview, JSON copy/download and a `SUBMISSION_ENDPOINT` honesty guard. Service-worker cache `aiu-deck-shell-v2`. |
| v4.2 | Guest submit, live Worker | `submit.html` locked to guests: no back link, no manifest link, no JSON copy/download or developer wording. **Send to DJ** posts to the live Worker's `POST /submit` (Suno links). YouTube links and audio files say "coming soon" and can't be sent. Solid crimson **Send to DJ** with a gold border and focus ring; disabled state is muted maroon with #D4C2B8 text (no opacity); **Clear** is dark maroon with a blue outline. Deck **Reset** with a host key now also clears the shared queue and reports what was cleared (uses `POST /reset` when the Worker lists it, otherwise saves the empty queue). Service-worker cache `aiu-deck-shell-v3`; Worker / API requests network-only. Worker draft 3.5.0 (`/reset`, `/upload`) in the repo, not deployed. |
| v4.3 | Host audio dropper + YouTube | Inline `.wav`/`.ogg`/`.mp3` drag-and-drop / multi-file picker and YouTube link support (`youtube.com/watch`, `youtu.be/`, `shorts/`, `music.youtube.com`) inside the host Suno card on `index.html` (works even in Read-only mode). Unified mutually-exclusive playback across HTML5 `<audio>`, YouTube iframe (`enablejsapi=1`, `loop=0`, `YT.PlayerState.ENDED`), and Suno embed, with ObjectURL revocation on Remove/Reset/unload and graceful reload handling. Service-worker cache `aiu-deck-shell-v4`. |

## Repair verification

`node --test tools/audio-reactivity.test.mjs tools/deck-slots.test.mjs tools/deck-shell.test.mjs tools/worker-resolve-cache.test.mjs` covers the unused audio-feature module, queue slots, the visualizer-free PWA shell, and duration-cache recovery. `tools/verify-visualizer.mjs` runs the shell checks. `tools/verify-auto-next.mjs` still uses puppeteer-core and a locally installed Chromium/Chrome (set `PUPPETEER_RESOLVE_FROM` and `CHROME` as needed). Serve the deck locally for the auto-next test. Browser tests use mocked Suno navigation, never production queue writes. They do not confirm real Suno playback.

Worker 3.4.1 retries cached title-only metadata after 15 seconds; complete duration metadata retains the six-hour cache. This allows subsequent deck length retries to recover instead of repeatedly receiving an incomplete cached result.

## Guest submissions (Send to DJ)

**Send to DJ** on `submit.html` uses the live Worker, `https://aiu-dj-worker.musicman12091.workers.dev` (worker 3.4.1):

- `POST /submit`, `Content-Type: application/json`, no host key: `{ "url": "<suno link>", "name": "<guest name>", "pin": "<4 digits>", "blurb": "<note, optional, max 280>" }` (body max 4000 bytes).
- Success: `{ ok: true, id: "sub:…", songUuid, title, artist, durationSeconds, name, owner, newName }`. The page shows **"Sent! Your track is in the queue."**, adds the song to *Your requests* and clears the form. The song waits in the deck's Pending tab for approval.
- Failures are shown in plain words: duplicate (409 `already_in_queue`), paused (403 `submissions_closed`), wrong or locked PIN (401 / 429), too soon (429 `slow_down`, one request per 15 s per address), Suno not found, or the Worker not answering.

What the live Worker accepts today:

| Input | Status | On the page |
|---|---|---|
| Suno song link (`suno.com/song/<uuid>`, `/embed/<uuid>`, `/s/<code>`) | Live | **Send to DJ** enabled |
| YouTube link | Not accepted by the Worker (`not_suno`) | "YouTube links coming soon — paste a Suno link for now." Send stays disabled. |
| .wav / .ogg / .mp3 file | No upload route on the live Worker | Local preview only. "Audio file uploads coming soon — paste a Suno link for now." Send stays disabled. |

`submit-uploader.js` keeps these switches in `LIVE = { suno: true, youtube: false, file: false }`. Turn one on only after the Worker accepts it **and** the deck can play it.

**Draft (not deployed): worker 3.5.0** in `worker/src/index.js`, tested offline in `tools/worker-reset-upload.test.mjs`:

- `POST /reset` (header `X-AIU-Host-Key`, body `{ "confirm": "reset-all" }`) empties the saved queue *and* the guest inbox and take-back list, keeping guest names/PINs and the pause switch. Listed in `/health` `endpoints`.
- `POST /upload` (multipart: `name`, `pin`, `blurb`, `file`), off unless the Worker variable `UPLOADS_ENABLED` is `"true"`. Checks .wav/.ogg/.mp3 extension + MIME and a 20 MB cap (KV values cap at 25 MiB), stores the file for 3 days, and lists it at `GET /uploads` (host key); `GET /audio?id=` serves it back. Uploads stay out of `/inbox` because the deck only plays Suno embeds; it needs a file player and an "uploads" lane before this is switched on, and larger files would need R2 instead of KV.

### Reset and the shared queue

The deck's **Reset → Yes, reset** always clears this device. With a host key it then clears the shared queue and says which happened:

- Worker lists `/reset` (draft 3.5.0): `POST /reset` clears queue, Pending, Playlist, Pre-cue, Now Playing, Played, Failed, waiting guest requests and take-backs on the server.
- Worker 3.4.1 (live today): saves the empty queue with `POST /queue`. That clears Pending, Playlist, Pre-cue, Now Playing, Played and Failed on the server and in `/playlist`, but not guest requests still waiting in the inbox (the deck can still pull those in), and the status line says so.
- No host key, wrong key or offline: the status line says only this device was cleared (offline retries when the connection is back).

## Verification (v4.2)

```
node --test tools/*.test.mjs
bash tests/run-browser-verify.sh
```

Network interception is switched on before the first page load. Every non-local request is answered by the mock (Worker), a stub (Suno embeds) or an empty 204, and the run counts any request that got past it (must be 0). It checks that `submit.html` has no route to the deck and no developer wording, that **Send to DJ** posts the right JSON to `/submit` (mocked success and failures), that YouTube and files can't be sent, the button colours, and both deck Reset paths (`/reset` and the empty `/queue`).

The browser run serves the repo locally, drives the box's Google Chrome over DevTools on port 9343 (no Playwright install), seeds queue, history and N-1 keys, and checks desktop and 412x915: console/page errors, visible tags, Reset, autoplay, Next, Pause on End, Auto-Next, the uploader and WCAG contrast. Suno embeds are stubbed and the Worker is mocked. Logs, screenshots and results go to `scratch/` (git-ignored). `node tools/build-theme.mjs` regenerates `theme.css` after Tailwind colour classes change.

## AIU Broadcast Suite v6.0

This suite sits on top of the Studio v5.0 deck on `main` (e1850d6) and keeps its theme, title cards, multi-line paste box and playback engine as they are. It is not a mock or a new player. Run a static web server from the checkout (not a file:// URL), then open `index.html`. Only one host deck should be active per origin.

- **Host:** add Suno song/short links, YouTube track URLs, local WAV/OGG/MP3 files or `Title - @Artist` title cards through the deck's own paste box. Title cards behave exactly as on `main`: they can be pre-cued and shown as a silent card, and get a link through the deck's Link editor. Linked rows also get inline title/artist/URL editors and a drag handle. Play Next uses the existing pre-cue/transport engine. Stop unloads the active player. Use the Suno embed's own controls for Suno pause/resume and the deck's Hold control to pause its estimated timing clock.
- **Player frames:** YouTube Pause/Resume is a `postMessage` to the frame and never reloads it. The frames go to `about:blank` only on Stop, on switching source, and on Reset. When a YouTube track ends, the frame is re-mounted paused (`autoplay=0`), as on `main`. ENDED messages are accepted only from the player frame itself.
- **Stage:** Open Viewer Stage launches `stage.html` in a separate 16:9 window. Capture that window for the audience; host controls remain in the host window. The stage is video-only, so configure Discord/OBS to capture audio from the host playback device as well. Use a 1280×720 or 1920×1080 window for capture. On a phone held upright the stage fills the screen with a stacked, readable layout instead of a letterboxed strip. BroadcastChannel(`aiu_broadcast_v6`) and same-origin localStorage (`aiu_broadcast_v6:snapshot`) deliver the read-only stage snapshot and heartbeat. No third-party audio is loaded in stage. If the host stops updating for five seconds, the stage shows connection loss.
- **Lyrics:** the Worker's `/resolve` now returns a song's lyrics when Suno's page carries them, and the deck shows them on the stage with nothing typed. A row that never went through a fresh lookup (playlist import, inbox item, cached title) asks once when it is cued or playing. To use your own text, edit the Lyrics box and press Apply: that sets `hostLyricsOverride` on the track and automatic lyrics never replace it (Reset clears it with the track). The stage preserves line breaks and shows Instrumental when empty. Scroll speed (pixels per second at 1280 width, scaled to the rendered text size) and timing offset (seconds) are adjustable. Native audio uses currentTime; YouTube uses iframe API time/state; Suno has no exposed playback clock, so it uses the existing estimated clock and Hold control. Lyrics stay on the host PC and the stage window: they are never published. An iframe load or autoplay request is not proof of audible playback.
- **Live playlist:** enter the Worker host key and select Connect & publish. The deck goes live only after the Worker accepts a publish with that key; a rejected key is not stored and nothing starts polling. Later edits publish after a six-second debounce. Copy Live Playlist Link opens `playlist.html` on the same deployed static site. Each listener makes one `GET /queue` every 15 seconds. That answer is cacheable for 10 seconds (`Cache-Control: public, max-age=10` plus `[cache]` in `worker/wrangler.toml`), so a crowd of listeners is served from Cloudflare's edge rather than one stored read each; expect a publish to reach listeners within about 25 seconds. Each listener builds Now Playing, Up Next and the full Played list from it; a hidden tab does not poll. A guest take-back therefore disappears from the public list once the host deck has applied it (within one inbox poll). The saved queue holds 500 tracks; active rows are kept ahead of history. The host key, lyrics, submission blurbs and local file names are not published: a local file appears as "Local audio" unless the host types a title for it.
- **Bot inbox:** after connecting, the deck polls the authenticated `/inbox` every 20 seconds with `?since=<marker>`, so the Worker skips its KV listing when nothing new has arrived; every 15th poll and the Refresh button do a full check. Approve appends to the set, Play Next arms the pre-cue, Reject acknowledges without adding, and Auto-Approve defaults off. Acceptance publishes the queue before acknowledging the submission. Guest take-backs are applied. Three things feed it: guest requests (`/submit`, Suno only), the host-key intake `POST /inbox/ingest` (Suno and YouTube, no cooldown), and **Discord captures** from `tools/discord-link-catcher`, which arrive as a `window.postMessage({ type: "AIU_DISCORD_CAPTURE", url, submittedBy, blurb, capturedAt })` that the deck accepts only from its own window and origin. Captures are marked "Discord · this PC only", work without connecting, are kept in `localStorage` (`aiu_discord_captures_v1`) until approved or rejected, and write nothing to the Worker.
- **Public Suno playlists:** paste a `suno.com/playlist/<uuid>` link. The Worker expands it (up to 75 songs) and the deck builds every row from that one answer, with title, artist, cover, length and lyrics, so there is no extra lookup per song. Songs already in the set are skipped. A playlist that cannot be read (private, removed, or Suno refusing the Worker) stays in the paste box with the reason.
- **Safety:** no fake waveform, no generated audio, no alternative Suno audio path, no canvas or WebGL, no backdrop blur, and no remote writes without Connect & publish. The service worker (`aiu-deck-shell-v10`) only deletes older `aiu-deck-shell-` caches and treats Worker/API URLs as network-only. Host reset does not call the destructive Worker `/reset`; while connected it publishes the empty setlist. It does not erase guest identities or other cache namespaces.

### Verification

```sh
node --test
node tools/verify-visualizer.mjs
bash tests/run-browser-verify.sh          # VERIFY_TIMEOUT_S=240 on a slow machine
```

`run-browser-verify.sh` runs three things: the deck/guest Chrome suite, `tests/verify-broadcast-v6.cjs` and `tests/verify-discord-catcher.cjs`. The last two need Playwright with its bundled Chromium; without it the script prints SKIPPED and exits non-zero instead of passing silently. They drive the pages against this repo's own `worker/src/index.js` over an in-memory KV, with Suno pages, Suno's playlist API, YouTube and Discord replaced by local fixtures. The broadcast check covers ingest, title cards, playlist import, auto-lyrics and manual override on the stage at 1280×720 and 412×915, Discord capture into the Bot Inbox, the rejected-key path, YouTube and Suno intake, publish-before-ack, quiet inbox polling, the single cacheable playlist request, YouTube pause/end/stop, Reset and page errors. The catcher check loads the real extension and covers arming, new-messages-only capture, channel change, held links and the host-key fallback.

Last run of the v6.0 branch: 68 Node tests, 14 visualizer checks, 190 Chrome checks, 14 broadcast groups and 9 catcher groups pass. No live Worker, Suno, YouTube or Discord traffic was used, so three things are unconfirmed until a real rehearsal: that Suno's song pages and playlist API still have the shape the Worker reads (lyrics or playlist tracks come back empty if not), that Cloudflare's edge cache is active for `GET /queue` after deploy (look for `Cf-Cache-Status: HIT`), and that Discord's page still uses the message markup the extension reads. Headless checks also do not certify GPU performance, audio routing or live provider playback.

## Mobile remote (Worker 3.7.0)

The PC deck stays the master: it is the only tab that plays audio and the only one that saves or publishes the queue. A phone can control it through the Worker.

- **On the phone:** open the deck with `?remote=1` (or open it normally and use Share → **Remote Mode**, two taps), then enter the same Worker host key. The page shows `REMOTE | PC MASTER` and nothing else from the deck.
- **Strict zero audio on the phone:** no Suno or YouTube frame, no audio element, no Web Audio. It never writes the deck's saved state or the Party Playlist and never posts to `/queue`. It keeps only its pairing (Worker address and host key).
- **What it mirrors:** Now Playing with a clock that ticks on the phone, Up Next, the queue, the Bot Inbox (Discord captures that exist only on the PC included), the toggles and the lyric offset. It reads `GET /remote/state?since=` every 2 seconds while the page is visible.
- **What it can do:** Play next, Pause / Resume, Stop, Play now, Up next, move, remove, add links, approve / play next / reject an inbox row, flip a toggle, and nudge the lyric offset by -2s / +2s or back to 0s. Each tap is one `POST /remote/cmd`.
- **On the PC:** while connected, the deck checks `GET /inbox?since=&rcmdSince=` every 2.5 seconds, runs each command once (the last 200 command ids are remembered across reloads), acknowledges it, and saves its mirror with `POST /remote/state` only when something changed, at most once per 1.5 seconds. A playing song on its own causes no writes.
- **Every `/remote/*` route needs `X-AIU-Host-Key`** (401 otherwise). Nothing from the remote bus appears in `GET /queue` or `/playlist`.
- **Needs Worker 3.7.0 deployed.** Against an older Worker the deck keeps working as before and the phone says the Worker has no remote bus yet.

Checked by `tools/worker-remote.test.mjs` and the two-window remote section of `tests/verify-broadcast-v6.cjs` (PC at 1280x720, phone at 412x915). `AIU_REMOTE_ONLY=1` runs that section alone.

## Hotfix v6.1.2: Suno playlist sync guards

What went wrong: a Host Deck tab still running an old cached build sent about 200 old Played rows (unpublished works in progress included) to the Suno Bridge, and a double-click made two playlists with 400 tracks. The bridge extension lives in [`tools/suno-playlist-bridge`](tools/suno-playlist-bridge/README.md); the fixes span the deck, the bridge and the service worker.

1. **Unpublished Vault Shield** (default ON). New toggle `#btnPublicOnlySuno` (**Vault Shield: ON/OFF**, stored in `aiu_suno_public_only_v1`). Before anything is created or added, the bridge looks every clip up with `GET /api/clip/<uuid>`, which works for the host's own clips and for guests' clips (the owner-only `/api/feed/` listing is not used), 4 at a time, keeping the exact input order. Trashed clips are always dropped. With the shield ON, anything not confirmed public is dropped and reported; rows the shield refused are tagged **BLOCKED** in the Party Playlist.
2. **Pre-v15 dumps blocked, page loads network-first.** The deck tags every sync call with `schemaVersion: 15` and sets `dataset.partyPlaylistVersion = 'v15'` on `<html>`. The bridge refuses any call without both and shows a "close and reopen the deck" toast. The service worker is `aiu-deck-shell-v15`: it removes only older `aiu-deck-shell-*` caches, and a page navigation (`request.mode === 'navigate'`) goes to the network first and is revalidated past the browser's HTTP cache, with the cached shell as the offline fallback.
3. **One queue, sleep-safe state, deleted-playlist recovery.** All create and add work runs through one queue in the bridge's `background.js`. `playlistId`, `autoCreated`, `syncedByPlaylist` and `requestId` nonces are kept in `chrome.storage.local` and `chrome.storage.session`, so a worker that Chrome stops after 30 idle seconds resumes the same playlist. Existing clips are read over `?page=1..15`. If the auto-created playlist is gone (404) or in the trash, it is forgotten and recreated; **New / Clear Playlist** forgets it too. Clips go up 30 per call, in order, and `#btnSendSunoPlaylist` is locked and reads `Syncing X/Y...` meanwhile.
4. **Copy buttons write in the click.** Every Copy button now issues its clipboard write synchronously inside the click handler; the old promise-based helper with a late `execCommand` fallback is gone.

After updating: reload the bridge on `chrome://extensions` (it is loaded from `Desktop\AIU-Suno-Bridge`), then reload the Host Deck tab. A deck paired with a bridge older than v6.1.2 shows **Bridge: Update Needed** and sends nothing.

### Verification on Windows

```powershell
node --test
node tools/verify-visualizer.mjs
node tests/static-server.mjs 8765          # in a second terminal, leave running
node tests/verify-browser.mjs --port 8765  # needs CHROME=<path to chrome.exe>
node tests/verify-broadcast-v6.cjs         # needs Playwright (NODE_PATH) and PORT=8765
node tests/verify-suno-bridge.cjs          # same
```

Last run (v6.1.2): 89 Node tests, 18 shell checks, 204 Chrome checks at 1280×720 and 412×915 (0 console or page errors, lowest text contrast 6.4:1), 18 broadcast groups and 11 Suno Bridge groups pass. The bridge checks cover: unpublished blocked and guest-public allowed in order, the pre-v15 block, 404 recovery, a stopped MV3 worker resuming the same playlist, and a double-click ending in one playlist with each clip once.

Not confirmed by these runs: they use a local stand-in for Suno's API. Playlist create and `v2/tracks/add` were seen working on the live site before this hotfix; the clip lookup (`GET /api/clip/<uuid>` returning `is_public` and `is_trashed`) and a playlist's `is_trashed` field have not been exercised against live suno.com. If Suno's answer has a different shape, the shield fails closed: nothing is added and the deck says how many clips were blocked or could not be verified.
