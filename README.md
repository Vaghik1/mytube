# MyTube

A YouTube-style app for Google TV, using your own YouTube account.

- `web/` – the app itself (React + TypeScript), hosted on Vercel. Pushing to `main` redeploys it, and the TV picks up the change on the next launch.
- `web/api/auth/` – sign-in endpoints (Google "TV & limited input" device flow). Need `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in Vercel env vars.
- `android/` – a small Android TV app that opens the website full screen. GitHub Actions builds it on every change under `android/` and publishes `mytube.apk` as the latest release.

## Install on the TV
1. On the TV, install **Downloader** (by AFTVnews) from the Play Store.
2. Allow it to install unknown apps (Settings → Apps → Security & restrictions → Unknown sources → Downloader).
3. In Downloader, open `https://<your-site>.vercel.app/apk` and install.

## Customize
- `web/src/config.ts` – defaults: region, hide Shorts, blocked channels/keywords, feed mix, autoplay.
- `web/src/api.ts` – how each feed is built (YouTube Data API v3; 10,000 units/day; search costs 100).
- `web/src/styles.css` – look and feel. `web/src/tv.ts` – remote/D-pad behaviour.

## Remote controls in the player
OK = play/pause · ◀ ▶ = 10 s · ▼ = details, like, subscribe, save, up next · Back = leave.

## Phone as a remote, and Watch later
On the phone, **Play on TV** sends the video to the TV and opens a remote (pause, ±10 s, next).
**Queue on TV** adds a video to play after the current one. The TV icon in the phone's top bar
opens the remote any time. MyTube has to be open on the TV.

**Save** on any video puts it in **Watch later** (first tile in Library). It's one list, kept on
your MyTube server, so the TV and the phone show the same videos.

## Picks from ChatGPT and Claude
Both connect to the same MCP server, `https://<your-site>/api/mcp?key=<key>`.
ChatGPT uses `MYTUBE_API_KEY`. Claude gets its own key, which MyTube makes itself: on your phone,
open Settings, tap **Copy address for Claude**, and paste it into Claude's "Add custom connector".
Only the YouTube account that first opens that part of Settings sees the address (or the channel in
`MYTUBE_OWNER_CHANNEL`, if set). **New address** makes a fresh one and the old one stops working.
`MYTUBE_CLAUDE_KEY` in Vercel still works as an extra Claude key. Claude's picks and status show under its own name.
Each assistant sees its own earlier picks (and how they went) plus the other's, so they don't
send the same video twice. Settings shows each one on its own card: when it last sent picks and this week's picks, watched,
turned down and waiting. What they set (interests, favourite channels, hidden topics) shows as chips:
press one to remove it, then press it again to confirm. Once Claude is sending picks, its connection
part folds away behind **Manage connection**. Risky buttons (New address, Reset, Clear history, Sign out)
ask first, and on the TV the remote lands on Cancel.

## How picks are chosen
`docs/picking-playbook.md` is the method every assistant follows (it's sent with
`get_viewer_profile` as `how_to_pick`, so ChatGPT and Claude both use it). The `check_videos` tool
checks each candidate without any API key: YouTube oEmbed (exists and plays in MyTube), Return
YouTube Dislike (views, likes, estimated dislikes), SponsorBlock (sponsor and filler time, chapters)
and DeArrow (clickbait titles flagged by viewers). Picks that don't exist or can't play are refused.
After editing the playbook, copy it into `PICKING_PLAYBOOK` in `web/api/hub.ts` (a test checks).

## Ask Claude about what you're watching
The connector also has `get_now_playing` and `control_player`, for the TV and the phone. In Claude
(or ChatGPT) you can ask "who's that player?" or "what opening is this?" and it sees the video and the
minute you're at on whichever screen you're watching. Ask "put the best explainer of today's news on
the TV" and it finds one and plays it; it can also queue, pause, resume, skip and jump. Without "on
the TV" or "on my phone", it uses the screen you're watching on (the TV if neither is playing).
Each screen says what it's playing when the video, play/pause or position jumps change, and every
5 minutes while playing; the minute in between is worked out. The phone checks for Claude's
commands every 15 seconds while MyTube is open on it.

## Turn on the TV from Claude
On the TV, open Settings in MyTube and turn on **Let Claude turn on this TV**, then allow "Display over
other apps" so MyTube can open by itself. After that, "turn on the TV" in Claude uses `control_player`
with the action `wake`. Asking Claude to play something on the TV turns it on too, in one step. While the TV sleeps, `WakeService.java` keeps one
connection open to a random private topic on ntfy.sh; only the word "wake" is ever sent there. The stick
must keep its power and Wi-Fi in standby, and the TV itself turns on through HDMI-CEC. Turning the switch
off and on makes a new topic. `MYTUBE_WAKE_RELAY` and `MYTUBE_WAKE_TOKEN` in Vercel switch to another
ntfy server.

## Limits of the official API
YouTube does not give outside apps your personal recommendations, watch history or Watch Later
(MyTube's Watch later is its own list, not YouTube's).
"For you" is built from your own signals: your subscriptions, channels you watch and like, your
imported YouTube history, and ChatGPT's picks. It never uses regional Trending charts.

Note: `android/keystore/mytube.jks` signs the APK so updates install over the old version.
The repo is public, so move it to a GitHub secret if you ever publish this app for others.

## Tests
`cd web && npm test` runs the unit tests (Vitest, ~2 s). They cover:
- formatting, the watch-history profile and "For you" ranking
- YouTube API handling (batching, filters, region fallback, quota errors)
- sign-in token refresh and sign-out
- remote-control navigation and Back, phone vs TV detection
- the assistant hub: MCP tools, picks, live channels, sync, auth, storage, and the ChatGPT
  status in Settings (last picks, this week's results, a warning after 2 hours without picks)
- layout rules for TV, phone and tablet, computed with CSS precedence
  (e.g. the phone tab bar must stay full width after a tap)
- the main screens on TV and phone (player, Home with Live now, sign-in, settings)
- the phone as a remote (commands in order, quick checks while in use, queue, what's playing)
  and Watch later (save, remove, the shared list in Library)

Vercel runs them before every deploy (`npm run build`), so a failing test keeps the
current version live. GitHub Actions runs them on every push too.
