# Needle Drop

A multiplayer music party game that runs in the browser. Everyone hears the same song and takes turns dropping it into the right spot on their timeline of years. Steal songs when your friends get it wrong. The first to fill their timeline wins.

No app to install and no cards to scan: the songs play right in the page, and phones join with a 4-letter room code, an invite link or a QR code.

## Features

- **Phones as controllers:** host a room, share the link, and play together over websockets with live updates.
- **TV mode:** open the game on a TV or laptop and it becomes the stage. It shows a QR code to join, plays the music and shows everyone's timelines. Phones become remotes.
- **Stealing:** when it's someone else's turn, spend a coin to bet on a different spot. If they're wrong and you're right, the card is yours.
- **Rules you can tweak:** the host sets the cards needed to win, the steals per player and the steal timer.
- **Turntable with scratching:** tap the record to play or pause, and drag it to scratch like a DJ, forwards or backwards.
- **Pixel-art musician avatars**, live reactions that fly across every screen, a whose-turn popup and a winner celebration with a vote for another round.
- **Reconnects by itself:** a heartbeat keeps sockets alive, and a phone that sleeps or switches wifi rejoins its seat.

## Run it

Requires Node.js 22 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000. Phones on the same wifi can use the address the server prints, such as `http://192.168.1.20:3000`.

## Self-host with Docker

```bash
docker compose up -d --build
```

The game is then on port 3000 of that machine. Change the left side of `"3000:3000"` in `docker-compose.yml` to use a different port.

### HTTPS (recommended)

Browsers only allow some features on secure pages. Over plain `http://` on your wifi the game still works, but:

- the phone share sheet and copying the invite link fall back to a "copy this link" box;
- scratching the record is disabled (normal play still works).

To get everything, put the game behind HTTPS. Two easy options:

- **Caddy** handles certificates and websockets automatically:

  ```
  needledrop.example.com {
      reverse_proxy localhost:3000
  }
  ```

- **Cloudflare Tunnel** gives you a public HTTPS address without opening ports on your router:

  ```bash
  cloudflared tunnel --url http://localhost:3000
  ```

  That command makes a temporary random address. For a permanent one, set up a [named tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) on your own domain.

If you use another reverse proxy, make sure it passes websocket upgrades through.

### Prebuilt image

Every push to `main` runs the tests and publishes `ghcr.io/omer182/needledrop:latest` (also tagged `sha-<commit>`). [`docker-compose.prod.yml`](docker-compose.prod.yml) is the service as it runs on my home server behind Traefik; change the hostname, network and labels to fit yours, or drop the labels and add `ports: ["3000:3000"]`.

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port the server listens on |
| `WIN` | `10` | Default cards needed to win (the host can change it in the lobby) |

Rooms live in memory, so restarting the server ends any games in progress.

## Songs

The song list is [`songs.json`](songs.json): about 200 hits from 1957 to 2024, each one `["Artist", "Title", Year]`. Add your own lines to grow the pool.

When a song comes up, the server looks it up on Apple's public [iTunes Search API](https://performance-partners.apple.com/search-api) to get a 30-second preview clip and the album cover. It needs no API key, and each result is cached while the server runs. Songs without a preview are skipped. The years come from `songs.json` rather than iTunes, because iTunes often lists the date of a re-release or compilation.

## Tests

```bash
npm test
```

This starts a server on a spare port and plays through a game with simulated players. It needs internet access to reach iTunes.

## Notes

The musician avatars are hand-drawn pixel-art fan tributes. This project is not affiliated with Apple or with any artist or label. Song previews are streamed from Apple and are not part of this repository.

## License

[MIT](LICENSE)
