# AIU Discord Link Catcher

A small Chrome extension (Manifest V3, v6.1.0) for the host. While a listening party runs, it watches **one Discord server channel or voice-channel text chat drawer that you choose** and passes any **new** Suno, YouTube or SoundCloud link to the AIU host deck's Bot Inbox, with the poster's display name. You still approve or reject every link in the deck.

## What it does and does not do

- **Read-only.** It reads the message list your browser is already showing (both standard channel views and Voice Channel right-side text chat drawers outside `<main>`). It never reads your Discord token, never calls Discord's API, never posts, clicks or changes anything on Discord. The scripts that run on discord.com make no network requests at all.
- **Off until you press Arm.** It does nothing on any Discord page until you open the popup and press **Arm this channel**.
- **One server channel only.** Arming works on `discord.com/channels/<server>/<channel>` (and `*.discord.com`, including optional 3rd path segment, query, or hash). Direct messages (`/channels/@me`) never match. Changing channel disarms it. If a tab cannot be armed, the popup displays the actual URL and exact reason.
- **Works on already-open & SPA-routed tabs.** Content scripts match `https://discord.com/*` and `https://*.discord.com/*` (so opening `discord.com/app` and navigating via Discord's SPA works automatically), and opening the popup or pressing Arm auto-injects into pre-existing Discord and AIU Host Deck tabs via `chrome.scripting.executeScript` without needing to reload tabs.
- **New messages only.** At the moment you press Arm it notes the newest message Snowflake on screen and every link already visible. Only messages with Snowflakes strictly greater than that baseline count, each link once. Scrolling back through history captures nothing.
- **Suno song links, YouTube video links and SoundCloud track links only.** Captures `suno.com`, `suno.ai`, `youtube.com`, `youtu.be`, and `music.youtube.com` song/video links from either `<a href>` anchors or message text. **v6.1.0:** also `soundcloud.com/<artist>/<track>` (with `www.` / `m.`, and private `/s-<token>` share links), `on.soundcloud.com/<code>` and `soundcloud.app.goo.gl/<code>`; SoundCloud sets (`/<user>/sets/<slug>`), profiles and site pages (`/discover`, `/stream`, `/you`, `/search`, `/upload`, `/settings`) are ignored. Playlists, profiles and every other link are ignored.

## Where a captured link goes

1. **An open host deck tab** (`index.html`): the link appears in the Bot Inbox marked "Discord · this PC only". This is a message between two tabs of your own browser. Nothing is sent to the Worker and nothing is stored in Cloudflare.
2. **No deck tab open, and you saved a Worker host key in the popup:** the link is posted to the Worker's `POST /inbox/ingest`, and shows up in the deck's Bot Inbox the next time the deck is connected.
3. **No deck tab and no key:** up to 50 links are held until a deck tab opens. They are lost when the browser closes.

What is passed on: the link, the poster's display name (40 characters, BiDi/control sanitized), the message text without links (200 characters, BiDi/control sanitized), and the time.

## Install / Update

1. Chrome → `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → choose `tools/discord-link-catcher` (or `C:\Users\DerekSE\Desktop\AIU-Discord-Catcher`). If already installed, click the **Reload** (`⟳`) icon on the extension card.
2. Open the host deck in one tab and your Discord text or voice channel (with its right-side chat drawer open) in another tab, click the extension icon, and press **Arm this channel**. The icon shows **ON** for that tab.

## Tests

```sh
node --test tools/discord-catcher.test.mjs      # rules, voice-drawer parsing, and read-only audit
node tests/verify-discord-catcher.cjs           # real extension in Chromium (incl. voice drawer & pre-existing tab auto-inject)
```
