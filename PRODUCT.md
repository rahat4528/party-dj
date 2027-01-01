# Product — Party DJ

## Platform

Web (mobile-first — runs on phones only via cloud hosting, or on local Wi-Fi with a laptop).

## Stack

Node.js 22+ + Express 5 + Socket.IO + vanilla HTML/CSS/JS (zero build step) + official YouTube Data API v3 + YouTube IFrame Player API + `qrcode` + `helmet`.

## Users

- **Party Host (`/host` — Music Phone or Laptop):** Unlocks `/host` with `HOST_PIN`, connects to a speaker, taps **Start Party** once, and lets the queue play automatically. Shows the visible 16:9 YouTube player, the song title, **one shared QR code**, and the next 5 songs.
- **Party Guests (`/join` — Phones):** Scan the shared QR code once (no app, login, nickname, or voting), type a song name, and tap **Add song**. Sound plays only on `/host`.

## How It Works

1. The server requires `HOST_PIN` (at least 4 characters) to start and `YOUTUBE_API_KEY` (official YouTube Data API v3) to search songs.
2. `/host` stays locked behind `HOST_PIN` and displays one static QR code pointing to `/join`.
3. A guest submits a song name via `POST /api/request`. The server searches YouTube (`type=video`, `videoEmbeddable=true`, `videoSyndicated=true`, `safeSearch=moderate`), verifies embeddability via oEmbed, skips live streams/too-long clips, rejects duplicates with `"Already in the queue"`, and stores verified backup matches from the same search server-side.
4. If nothing is playing (after **Start Party**), the new song starts immediately — even after the queue runs empty. Otherwise it joins the strict **FIFO** queue and never interrupts the current song.
5. If a video fails to play, the server automatically tries a verified backup from the same search before advancing to the next song.
6. The guest sees **`Added!`**, the song title, and its live position (`Playing now` / `#N in the queue` / `Already played`), while the input clears so they can add another song without rescanning.

## Fair-Play & Security Rules

- **One shared QR code** for the whole party (no rotating tokens or expiry).
- **30-second gap** between accepted requests per phone (failed requests do not start the timer).
- **Max 5 waiting songs** per phone (wait until one plays or is skipped before adding another; plus a per-IP anti-flood ceiling of 15 waiting songs so one script rotating IDs cannot flood the queue). Without accounts/logins, per-phone rules are best-effort friction limits.
- **Strict host authorization:** `HOST_PIN` (timing-safe compare + per-IP & global brute-force lockout) is required to open `/host`, skip, remove, clear, or reset. `/api/search` and `/api/qr.svg` require an unlocked host session.
- **No client-supplied backups:** Backup tracks are derived strictly server-side from YouTube Data API v3 search results and re-validated before queuing.
- **Explicit non-goals:** No voting, no nicknames, no user accounts, no audio/video ripping or downloading (official YouTube IFrame Player API only).

## Persistence & Hosting

- State persists atomically to `data/party-state.json` on local runs so refresh and server restart preserve the queue.
- On **Render Free** (`render.yaml`), Socket.IO is supported and `TRUST_PROXY=1` is enabled, but the filesystem is ephemeral: restarts or 15-minute idle spin-downs wipe `data/party-state.json`.
