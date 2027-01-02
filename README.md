# Needle Drop

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20me-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/riothefirst)

A multiplayer music timeline party game in the browser. Everyone hears the same song, and the player whose turn it is drops it into the right spot on their timeline of years. Think they got it wrong? Bet a steal on another spot to **steal** it. The first to fill their timeline wins.

No app to install and no cards to scan: the songs play right in the page, and phones join with a 4-letter room code, an invite link or a QR code.

Two ways to play:

- **Phones only**: one phone hosts a room, everyone else joins, and the music plays on every phone.
- **TV mode**: a laptop or TV is the stage. It shows the join QR, plays the music and shows everyone's timelines; phones become remotes.

And one to play alone: the **Daily challenge**, the same 10 Bullseye songs for everyone each day, with one leaderboard.

Self-hosted on the homeserver at **https://needledrop.omersher.com**. Open to everyone, no sign-in.

---

## Contents

- [How it works](#how-it-works)
- [Features](#features)
- [Requirements](#requirements)
- [Local development](#local-development)
- [Playing](#playing)
- [Deploy to the homeserver](#deploy-to-the-homeserver)
- [Self-host it yourself](#self-host-it-yourself)
- [Configuration](#configuration)
- [Songs](#songs)
- [Project structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [Notes](#notes)

---

## How it works

```
 TV / laptop (optional)                         Phones (any browser)
 ┌────────────────────────────┐                ┌───────────────────────┐
 │ ?tv: join QR, turntable,   │                │ ?room=CODE            │
 │ everyone's timelines,      │                │ your timeline, drop   │
 │ plays the 30s preview ◄────┼── audio ── Apple iTunes CDN   / steal / react
 └──────────┬─────────────────┘                └──────────┬────────────┘
            │ WebSocket                                   │ WebSocket
            ▼                                             ▼
 ┌──────────────────────────────────────────────────────────────────────┐
 │ Needle Drop server (Node, one container, no database)                │
 │  rooms in memory: players, turns, steals, scores, reactions          │
 │  picks songs from songs.json → iTunes Search API for preview + cover │
 │  /qr → SVG QR code for the invite link                               │
 └──────────────────────────────────────────────────────────────────────┘
```

- **Audio never touches the server.** For each song the server asks Apple's public [iTunes Search API](https://performance-partners.apple.com/search-api) for a 30-second preview clip and the album cover, and the browser streams the clip straight from Apple. No API key. iTunes allows only about 20 lookups a minute, so every song's clip and cover are looked up ahead of time into [`previews.json`](previews.json) (`node scripts/bake-previews.mjs`, about 45 minutes; run it again after adding songs). A song missing from that file is looked up live, and live results are kept while the server runs.
- **The server is the referee.** It holds every room in memory, deals the cards, hides the year until a drop is resolved, and broadcasts the state to every phone and TV over websockets.
- **The whole front end is one file**, [`index.html`](index.html): no build step, no framework.

## Features

- **Two game modes**, picked by the host in Settings (Bullseye is the default):
  - **Timeline:** take turns dropping each song into your own timeline, with steals.
  - **Bullseye:** everyone hears the song and swipes a year ruler at the same time. Spot on is 20 points, then close still scores: 1 off 15, 2 off 13, 3 off 11, 4 off 9, 5 off 7, 6 off 5, then 4, 3, 2, down to 1 point at 10 off (11+ scores nothing). A game is a set number of songs (10 by default, 5 to 30); after the last one the most points wins, and a tie shares the win. A big "Song 3 of 10" card opens each song, and a pill above the standings keeps the count with a bar per song. Before the last song everyone gets a short gold "Last song" card, and the pill turns gold. The reveal happens on the ruler you guessed on: everyone's pins drop onto their years, then the ruler turns to the real year and the needle grows up to the big number. Guesses whose year is off screen wait as chips at the ruler's edge ("← 1968"). There's no separate round summary: the ruler stays up, each player's points slide into the standings below, and the rows re-sort by place. The drumroll plays for the last song, naming everyone who can still finish first, and that song's ruler shows before the winner screen. When the year shows, your phone plays a sound that matches your points colour: a fanfare for a bullseye, a happy jingle for green (1 to 3 off), a soft two-note chime for yellow (4 to 6 off), and a sad "wah-wah" for anything further (7 or more off, or a missed double down). The points use the same colours, and so do the daily challenge marks.
- **Daily challenge:** a card on the menu. The start screen (name, icon) lists the rules before you begin. Everyone gets the same 10 songs that day and plays them alone, Bullseye style: pick the year, 20 seconds a song, a double down on any song, the same points as a party game. Then a leaderboard of everyone who played today (top 20, plus your own row), with a strip of colored marks for each player's 10 guesses, your 10 songs with your guess next to the real year (each with **Spotify** and **Apple Music** buttons to hear it in full: a Spotify search, and the exact Apple Music track by its iTunes id), and a **Share my score** button that sends a challenge with the link: "I scored 186 points in today's Needle Drop daily challenge 🎧 Can you beat me?". A new set starts at midnight Israel time.
- **Bullseye celebration:** guess the exact year and a dart hits a dartboard on your screen, to a standing ovation (made in the browser, no sound files) while the song turns down.
- **Missed dart (daily challenge only):** lose a double down and a dart flies too, but it clips the rim and falls, with a red "Missed!". Any other guess that isn't spot on gets no dart. After a double down the dart lands first, hit or miss, and then the year shows. Red in the daily always means zero points: the score box, the leaderboard strip and your song list.
- **Always the latest version:** a tab left open since before a deploy refreshes itself, but only from the main menu, so it never interrupts a game.
  - **Straight in.** The card goes to the name and icon screen, or back to your song if you left halfway. The leaderboard only shows once you've finished.
  - **One try a day.** Once you start, it counts: leaving or refreshing carries on where you were, with the clock still running, and coming back after you finish shows the leaderboard. A try is tied to the phone (its device id; there are no accounts), and one home address may start at most 3 a day.
  - **The server keeps the answers.** It sends one song at a time, only the preview, and times each guess itself; the year comes back only with your guess. A song whose time runs out scores nothing (the double down isn't spent).
  - **Personal best and streak:** the menu card and the start screen show your best score and how many days in a row you've finished; the results add "New personal best!" with confetti when you beat it. There are no accounts: it's per browser, worked out from the saved days by device id, and old days are scored again with today's points. The id is kept in the page's storage and in a 400-day cookie (`nd_id`), so Safari's weekly clean-up doesn't wipe your record.
  - **Clean names.** The leaderboard is public, so names with slurs or crude words are turned away (also when spelled with digits or spaces; ordinary names like Dickens or Nazir pass). To take a name off by hand: `docker exec needledrop node hide.js "Name"` (no name lists what's hidden; the list is `daily/hidden.json` under DATA_DIR). Everyone else stops seeing that player; they still see their own row.
  - **Saving.** Guesses are written to disk in batches every 2 seconds, so a busy day doesn't rewrite the file on every tap; a normal stop or deploy writes out what's waiting.
  - **The crowd on the ruler:** after each song, blue bars on the reveal ruler show how everyone who played it earlier today guessed. No names, just how many picked each year.
  - **Ties** go to whoever locked in faster overall.
  - **Today's songs** are picked from the whole Mix when the first player asks: each has a working preview, one song per artist, and nothing that was ever in a daily before (only once every song has had its turn do the oldest ones come back). They're saved straight away, so a restart or deploy mid-day keeps the same challenge.
- **Changed your mind?** In the lobby, tap your own dancer or name tag (the one with the pencil) to pick a different name or icon. The same rules as joining apply: the name and the icon must be free in that room. A refresh after that keeps the new name.
- **No frozen buttons:** Create room, Join room and Open the TV lobby show a spinner while the server answers. If it doesn't answer within 15 seconds, the button comes back with a message to try again.
- **Ready up:** in the lobby every player taps Ready, a big green button right under the room code that glows until they do. The host is always ready: they see who the room is waiting for, and Start game lights up once everyone is.
- **Nudge:** the host can tap the dancer of someone who isn't ready. Their phone buzzes, and for a few seconds their Ready button grows, flashes, shakes and says who's waiting (no pop-up). Once every 4 seconds per player.
- **TV podium:** at the end of a game the TV reveals 3rd, then 2nd, then the winner, Kahoot style.
- **Final results stay put:** the winner screen shows the result as it was when the game ended. Someone who leaves stays in it, marked *left*, so nobody else moves up a place.
- **Play again:** under the result, a row of faces shows who wants another round (a tick on everyone who's in). Guests tap **Play again** (tap again to take it back). The host's button reads *Waiting for…* until everyone still in the room is in, then turns into **Start new game**.
- **Link previews:** sharing the site or an invite link shows a picture and a one-line description (Open Graph tags, image `og.jpg`).
- **Phones as controllers:** host a room, share the link, and play together with live updates.
- **TV mode:** open the game on a TV or laptop and it becomes the stage. It shows a QR code to join, plays the music and shows everyone's timelines. The TV is the host screen: you pick the game and rules on it before its lobby opens, and change them there (gear) between games; phones can't.
- **Hints:** stuck on a song? The Hint button tells you its name and artist (never the year), only on your own phone. If half the time is gone and you haven't answered, the button pops to remind you it's there. 3 each per game by default; the host sets it, from 0 (off) up to one for every song. Not in the daily challenge.
- **Double down (Bullseye):** on any song you like by default (the host can set fewer per game, down to 0; never more than the game has songs), bet on your guess before locking it in. Spot on scores 30 (instead of 20); anything else scores 0 instead of its usual points (no points are ever taken away). Everyone sees who doubled down.
- **Stealing:** when it's someone else's turn, bet a steal on a different spot. If they're wrong and you're right, the card is yours and you get the steal back; a missed steal is gone. Three right in a row on your own turns earns an extra steal.
- **Pick the music:** the host picks the songs from the lobby's Settings (gear) button. **Mix** turns on every list (Global, Israeli and Rock). From there, tapping a list plays just that one, more lists can be tapped on or off, and once all three are on it's Mix again.
- **Turn summary:** after every drop, a card shows the song and year and who won it: nailed it, missed, or stolen (and whose steals missed), with the standings underneath. Whoever overtakes someone slides up past them.
- **TV mirrors the active phone:** while a player picks a spot, the TV shows the same gap and scrolls their timeline along with their phone.
- **A dance floor in the lobby:** everyone who joins dances with their name under the how-to-play (on the TV, along the bottom). Phones that joined a TV room show just their own dancer. On the main menu, tap a dancer and someone new takes their spot.
- **Fair draws:** you're never dealt a song from a year that's already on your timeline, so a drop is never a tie.
- **Rules you can tweak:** behind the gear button, the host sets the song list, the cards needed to win, the steals per player, the time to place and the steal timer.
- **Smooth song changes and a volume slider:** the old song fades out before the next one starts; on a computer there's a volume slider under the record.
- **Cast from your phone:** host on your phone, AirPlay-mirror it to the TV and turn the phone sideways: it switches to the wide two-column layout, and you keep playing from it.
- **Your name and icon stay:** the game remembers the name and icon you last picked, also in a new tab or days later. The menu fades in each time you land on it.
- **Mute one phone:** sitting next to each other? Tap the speaker button at the top of the game to silence just your phone; it's remembered on that phone.
- **Turntable with scratching:** tap the record to play or pause, and drag it to scratch like a DJ, forwards or backwards. The record on the main menu works too: touch it and it plays a random song from the lists (just the clip and cover, from `/api/jam`) to scratch; a finger shows how until you've tried it once.
- **Version in the corner:** the menu and lobby show the version and build commit at the bottom left.
- **Pixel-art musician avatars**, live reactions that fly across every screen (on the end screen too), a whose-turn popup and a winner celebration with a vote for another round.
- **Fits the screen:** on a phone the record, your timeline and everyone else's fit on one screen; on a desktop browser it spreads out into two big columns.
- **Reconnects by itself:** a heartbeat keeps sockets alive, and a phone that sleeps or switches Wi-Fi rejoins its seat as soon as it wakes. A player who stays offline for 20 seconds is removed when the round ends (never mid-turn), and everyone sees a short notice. If the host drops, the next player becomes host.

## Requirements

- Node **22+** for development.
- Internet access from the server (iTunes lookups) and from the browsers (the clips stream from Apple).
- **HTTPS** for the full experience. Over plain `http://` on your Wi-Fi the game works, but the share sheet and "copy invite link" fall back to a copy-this-link box, and scratching the record is disabled.

## Local development

```bash
npm install
npm start          # http://localhost:3000
npm test           # starts a server on a spare port and plays a full game with simulated players (needs internet)
```

The server also prints its LAN address (e.g. `http://192.168.1.20:3000`) for phones on the same Wi-Fi.

## Playing

1. **Host**: open the site and tap **Host a game**. For TV mode, open it on the TV/laptop and pick **TV mode**; it shows the room code and a QR code.
2. **Join**: everyone scans the QR, opens the invite link (`/?room=CODE`), or types the 4-letter code. Pick a name and an avatar.
3. **Rules** (host, from the gear button in the lobby; Timeline takes 2 to 4 players, Bullseye 2 to 8): songs (Mix, or any of Global, Israeli and Rock); hints per player (0 up to the number of songs, default 3); for Bullseye, songs per game (5 to 30, default 10), the time to guess and double downs per player (0 up to the number of songs; default: one for every song); for Timeline, cards to win (3 to 20, default 10), steals per player (0 to 10, default 3; 0 turns stealing off), the time to place (10 to 60 seconds, default 30, the length of the song preview) and the steal timer (5 to 60 seconds, default 15).
4. **Start**: a 3, 2, 1 countdown plays on every screen, and everyone gets one card with its year showing, to anchor their timeline. It doesn't count as a point: only cards you win count toward the win.
5. **Each turn** (a random player goes first): a song plays on every phone (in TV mode, on the TV). On iPhones the first tap anywhere turns the sound on. The active player drops it into their timeline, before, between or after the years they already have. A spot they picked but didn't lock in is locked in for them when time runs out; with no spot picked the turn is a miss.
6. **Steal window**: everyone else can bet a steal on a different spot (one stealer per spot), or pass to save it and speed the round up. The first stealer with the right spot takes the card and keeps the steal. Three right in a row on your own turns earns another steal.
7. **Reveal**: a turn summary shows the song, its year and who got the card. If nobody did, it's discarded. After a few seconds the next player's turn starts by itself.
8. Timeline: first to the target wins (or the most cards if the deck runs out). Bullseye: the most points after the last song wins. Everyone votes **in** for another round, and the host starts it once they all are.

Late arrivals can join in the lobby, or while the winner screen is up: they wait in the lobby (out of the last game's standings) and play the next game. Joining in the middle of a game says "Game already started". An invite link to a room that has closed says so and brings back the box for typing a code. If the host leaves, the room closes; in TV mode the TV owns the room, so the next phone becomes host instead.

## Deploy to the homeserver

Pushing to `main` runs GitHub Actions (tests, Docker build) and publishes **`ghcr.io/omer182/needledrop:latest`** (also tagged `sha-<commit>`). The image is public, so the server pulls it without credentials.

It runs as a service in the **`sites`** stack, routed by Traefik through the Cloudflare tunnel. The service is [`docker-compose.prod.yml`](docker-compose.prod.yml):

- Traefik labels route `needledrop.omersher.com` to container port `3000` on the `sites` network (websockets pass through as-is).
- `sso.host` + `sso.access: public` make Terraform create the DNS record and add the host to the public Access bypass, so party guests join from their own phones with no login.
- No secrets. Rooms live in memory; the daily challenge keeps each day (its songs and everyone's results) in a small JSON file under `/data`, which is mounted from `/hosted-apps/needledrop` so the leaderboard survives deploys and is in the nightly backups. The container runs as `node` (uid 1000), so that folder must be writable by uid 1000. Without a writable `/data` the menu simply has no daily card.

### First deploy

On the homeserver, following the homeserver repo's "Add a new app" recipe:

1. Create the data folder, owned by uid 1000: `docker run --rm -v /hosted-apps:/h alpine sh -c 'mkdir -p /h/needledrop && chown 1000:1000 /h/needledrop'`.
2. Fetch the live `sites` stack file into `~/src/homeserver/restack/out/sites.yml`, paste the `needledrop` service in, and push it: `./portainer.py update sites out/sites.yml`.
3. Check the container is healthy and Traefik serves it:
   `docker run --rm --network proxy curlimages/curl:8.11.1 -s -o /dev/null -w '%{http_code}\n' -H 'Host: needledrop.omersher.com' http://traefik/`
4. `hs plan` (expect `add dns_record.host["needledrop.omersher.com"]`), then `hs sync`.
5. `hs export` to refresh the git mirror.

### Update

Push to `main`, wait for the green Actions run, then on the homeserver:

```bash
docker pull ghcr.io/omer182/needledrop:latest
cd ~/src/homeserver/restack && ./portainer.py update sites out/sites.yml
```

Portainer deploys with `pullImage: false`, so pull first. Games in progress end on redeploy; daily challenge tries carry on (they're on disk).

## Self-host it yourself

```bash
docker compose up -d --build      # game on port 3000
```

Change the left side of `"3000:3000"` in [`docker-compose.yml`](docker-compose.yml) for another port. To use the prebuilt image instead, take [`docker-compose.prod.yml`](docker-compose.prod.yml) and either adapt the hostname, network and labels to your Traefik, or drop them and add `ports: ["3000:3000"]`.

Put it behind HTTPS (see [Requirements](#requirements)). Any reverse proxy works as long as it passes websocket upgrades:

- **Caddy** handles certificates and websockets automatically:

  ```
  needledrop.example.com {
      reverse_proxy localhost:3000
  }
  ```

- **Cloudflare Tunnel** gives you a public HTTPS address without opening ports: `cloudflared tunnel --url http://localhost:3000` for a temporary address, or a [named tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) on your own domain.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port the server listens on |
| `WIN` | `10` | Default cards needed to win (the host can change it in the lobby) |
| `SONGS` | `10` | Bullseye: default songs in a game (the host can change it, 5 to 30) |
| `DOUBLE_DOWNS` | every song | Bullseye: default double downs per player (the host can change it; never more than the songs in a game). The daily challenge always has one for every song |
| `HINTS` | `3` | Default hints per player (the host can change it; never more than the songs in a game) |
| `LAST_CALL` | `2400` | Bullseye: ms the "Last song" card shows before the last song starts |
| `MODE` | Bullseye | `timeline` makes Timeline the default for rooms created without settings (the tests use it) |
| `COUNTDOWN` | `4000` | Milliseconds of the 3-2-1 countdown before a game's first song |
| `REVEAL` | `4000` | Milliseconds the turn summary stays up before the next song starts by itself |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where the daily challenge keeps its days (`daily/YYYY-MM-DD.json`). Not writable: no daily challenge |
| `STATS_URL` | unset | Where to send anonymous game counts for the homeserver stats page (`http://hs-stats:8081/event`): rooms opened, joins with the icon picked, games started (list, phone or TV), each Bullseye round's song and how far off the guesses were, and emojis. No names, no addresses. Unset: nothing is sent |
| `DAILY_PER_IP` | `3` | Daily challenge: tries one address may start per day |
| `DAILY_EARLY_MS` | `800` | Daily challenge: a lock in this soon after a song starts is ignored as a stray tap |
| `KICK_AFTER` | `20000` | Milliseconds a player may stay offline before they're removed from the room (only while someone else is still connected) |

Rooms live in memory, so restarting the server ends any games in progress (the daily challenge is on disk and carries on). Rooms nobody has been connected to for 30 minutes are cleared.

## Songs

Three lists, picked in the lobby (**Mix** deals from all of them):

- [`songs.json`](songs.json): 1222 international hits, the ones people still play most. The first 575: the 100 most-played songs of each decade from the 1970s on and the 20 most-played of the 1950s and 60s, minus the ones play-testers didn't recognize (mostly 70s); "most-played" means the track's popularity rank on Deezer, among each year's Billboard Year-End Hot 100 top 40 plus a hand-picked set of classics. Another 647, from the 1950s to the 2020s, were added in December 2026: well-known songs ranked by Deezer popularity, then picked one by one by hand. Each one is `["Artist", "Title", Year, iTunesTrackId]`, pinned to the original track; the classics have no track id and are found by searching for the artist and title. The year is the original release, also for songs that charted years later.
- [`songs-rock.json`](songs-rock.json): 102 rock hits, about 5 each from 20 bands (blink-182, Linkin Park, Metallica, Nirvana, Red Hot Chili Peppers, Foo Fighters and more): each band's most-played songs on Deezer, from different years where possible, as `["Artist", "Title", Year, iTunesTrackId]`. Metal songs picked by hand are in here too. They're part of Mix, and can be added to Global; a song in two lists picked together is dealt once.
- [`songs-he.json`](songs-he.json): 147 famous Israeli songs (many from the annual Hebrew hit parade, plus old-school Mizrahi, Ethnix, Tuna, Ravid Plotnik, Static & Ben El and other hits from the 80s to today), each one `["אמן", "שם השיר", Year, iTunesTrackId]` (plus `"US"` when the track is only in the US store). The Israeli store returns artist names in English and often ranks a later compilation first, so each song is pinned to the original recording's track id and fetched with the iTunes Lookup API.

To add an Israeli song: search `https://itunes.apple.com/search?country=IL&entity=song&term=<artist> <title>`, pick the original studio recording (its `releaseDate` year should match the real release), and add its `trackId`.

Songs without an iTunes preview are skipped. The years come from the song lists, not iTunes, because iTunes often lists the date of a re-release or compilation.

## Project structure

```
server.js       HTTP + WebSocket server: rooms, turns, steals, scoring, reactions, heartbeat, /qr
daily.js        the daily challenge: today's songs, tries, timing, leaderboard (/api/daily, saved under DATA_DIR)
rules.js        the rules on their own: what the host may set, what a guess scores (unit tests: rules.test.js)
names.js        the daily leaderboard's name filter and hidden names
hide.js         hide a name from the daily leaderboard (run inside the container)
previews.json   every song's clip and cover, looked up ahead of time
scripts/bake-previews.mjs  fills previews.json from iTunes
index.html      the whole client: lobby, phone, desktop and TV views, turntable, avatars, turn summary
fonts/          Inter and Unbounded (variable woff2, OFL), served from here instead of Google Fonts
songs.json      international songs
songs-rock.json rock songs
og.jpg          the picture in link previews
songs-he.json   Israeli songs, pinned to iTunes track ids
test.js         end-to-end games with simulated players over real sockets, and a full daily challenge
Dockerfile      node:24-alpine, runs as `node`, with a healthcheck
docker-compose.yml        local build on port 3000
docker-compose.prod.yml   the homeserver service (sites stack, Traefik labels)
.github/workflows/        test + publish image to ghcr; daily dependency bumps
```

## Troubleshooting

| Problem | Fix |
|---|---|
| Phones can't join (local) | Use the LAN address the server prints, same Wi-Fi, firewall allows Node, no Wi-Fi client isolation |
| No "share" button / can't scratch the record | You're on plain `http://`; put it behind HTTPS |
| Players keep dropping or the game freezes behind a proxy | The proxy isn't passing websocket upgrades |
| No sound on an iPhone | Tap anywhere once (iPhones need a tap before a page can play sound); check the volume, not the silent switch |
| A song is skipped | iTunes had no preview for it. If iTunes can't be reached the server retries before giving up |
| `needledrop.omersher.com` gives a Traefik 404 | The container is unhealthy or still starting, or the labels are wrong |
| The hostname doesn't resolve | No DNS record yet: `hs plan` / `hs sync`, then wait 1 to 2 minutes |

## Notes

The musician avatars are hand-drawn pixel-art fan tributes. This project is not affiliated with Apple or with any artist or label. Song previews are streamed from Apple and are not part of this repository.

## License

[MIT](LICENSE)

## Credits

Drumroll sound: "Drum roll 3 s" (ID 2406) from [BigSoundBank](https://bigsoundbank.com), royalty free.
