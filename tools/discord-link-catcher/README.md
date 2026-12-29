# AIU Discord Link Catcher

A small Chrome extension (Manifest V3) for the host. While a listening party runs, it watches **one Discord channel that you choose** and passes any **new** Suno or YouTube link to the AIU host deck's Bot Inbox, with the poster's display name. You still approve or reject every link in the deck.

## What it does and does not do

- **Read-only.** It reads the message list your browser is already showing. It never reads your Discord token, never calls Discord's API, never posts, clicks or changes anything on Discord. The scripts that run on discord.com make no network requests at all.
- **Off until you press Arm.** It does nothing on any Discord page until you open the popup and press **Arm this channel**.
- **One server channel only.** Arming works only on `discord.com/channels/<server>/<channel>`. Direct messages never match. Changing channel disarms it.
- **New messages only.** At the moment you press Arm it notes the newest message on screen and every link already visible. Only messages posted after that count, each link once. Scrolling back through history captures nothing.
- **Suno song links and YouTube video links only.** Playlists, profiles and every other link are ignored.

## Where a captured link goes

1. **An open host deck tab** (`index.html`): the link appears in the Bot Inbox marked "Discord · this PC only". This is a message between two tabs of your own browser. Nothing is sent to the Worker and nothing is stored in Cloudflare.
2. **No deck tab open, and you saved a Worker host key in the popup:** the link is posted to the Worker's `POST /inbox/ingest`, and shows up in the deck's Bot Inbox the next time the deck is connected.
3. **No deck tab and no key:** up to 50 links are held until a deck tab opens. They are lost when the browser closes.

What is passed on: the link, the poster's display name (40 characters), the message text without links (200 characters), and the time. Display names and message text from other people stay on your computer in case 1. In case 2 they are stored in your Worker's inbox for up to 3 days or until you approve or reject. They are never part of the public playlist.

## Install

1. Chrome → `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → choose this folder (`tools/discord-link-catcher`).
2. Reload any Discord tab that was already open.
3. Open the host deck in another tab, open the Discord channel, click the extension icon, press **Arm this channel**. The icon shows **ON** for that tab.

The deck is recognised at `https://musicman12091.github.io/aiu-dj-player/` and on `http://127.0.0.1` / `http://localhost` (any port). To use another address, add it to both lists in `manifest.json` and to `DECK_URLS` in `background.js`.

The optional host key is stored by Chrome on this computer only (`chrome.storage.local`). Use **Forget key** to remove it.

## Things to know

- **Not tested against live Discord.** The message markup it reads (`li#chat-messages-<channel>-<message>`, `#message-username-<id>`, `#message-content-<id>`) is Discord's web client as known when this was written. The automated test uses a stand-in page with that markup. If Discord changes its page, the extension captures nothing; it cannot capture the wrong thing. Do one real rehearsal before relying on it.
- **Discord's rules.** This does not automate your account, but Discord's terms are strict about modified clients and automation. A read-only extension is a grey area, and it is your account. A bot added to your server with permission is the officially supported way to read a channel.
- **Other people's messages.** It picks up names and text from people in the channel. Tell your listeners that links posted in the party channel go to the host's request list.
- It only sees messages while the Discord tab is open and showing that channel.

## Tests

```sh
node --test tools/discord-catcher.test.mjs      # the rules, and a scan that the code has no Discord API, token or write access
bash tests/run-browser-verify.sh                # includes tests/verify-discord-catcher.cjs: the real extension in Chromium
```
