# Party DJ

Friends scan a QR code on your laptop, type a song name on their phone, and it plays automatically on your laptop speakers. No app, login, nicknames, or voting.

**Free & open source** under the [MIT License](LICENSE).

## Run online (phones only, no laptop)

You can host Party DJ online for free on **Render** (supports Socket.IO / WebSockets, no credit card required):

1. Go to [https://render.com/](https://render.com/), sign in with GitHub, and click **New → Blueprint** (or **New → Web Service**).
2. Select your `party-dj` repository (Render reads [`render.yaml`](render.yaml) automatically).
3. In Render's **Environment Variables** dashboard (never in GitHub!), fill in:
   - `YOUTUBE_API_KEY` — your own YouTube Data API v3 key (or leave blank to test with `yt-search`)
   - `HOST_PIN` — your own numeric PIN (required to open `/host` and for Skip/Remove/Clear/Reset)
   - `PUBLIC_URL` — optional (Render sets `RENDER_EXTERNAL_URL` automatically; set `PUBLIC_URL` to your `https://your-app.onrender.com` if you use a custom domain)
4. Click **Deploy**, wait for it to go **Live**, and open `https://your-app.onrender.com/host` on your **music phone** (connected to a speaker).
5. Enter `HOST_PIN`, tap **Start Party** once, and let guests scan the QR code from **Wi-Fi or mobile data**.

> **Free-tier limits on Render (important):**
> - **0.1 CPU, 512 MB RAM, 750 free hours/month.**
> - **15-minute idle spin-down:** If nobody sends HTTP or WebSocket traffic for 15 minutes, Render puts the server to sleep (it wakes back up in ~30–60 seconds on the next visit). While `/host` stays open, Socket.IO heartbeats keep it awake.
> - **Ephemeral disk:** Render Free wipes local files (`data/party-state.json` and `data/qr-tokens.json`) whenever the server restarts, redeploys, or spins down. That means **a server restart on Render Free resets the queue** unless you later connect a persistent external database (like Redis or Postgres).

## Quick start (Windows, local Wi-Fi)

1. Install **Node.js (LTS)** from [https://nodejs.org/](https://nodejs.org/).
2. Download or clone this repository.
3. Double-click **`Start Party DJ.bat`** — it installs dependencies, creates `.env` if needed, starts the server, and opens **`http://localhost:3000/host`**.
4. Click **Start Party** once on your laptop, then let friends on the same Wi-Fi scan the QR code.

*(Using macOS or Linux? Run `npm install`, copy `.env.example` to `.env`, then run `npm start` and open `http://localhost:3000/host`.)*

## What the app does

1. **Laptop host screen (`/host`)** shows a large YouTube video player, the current song title, the next 5 songs, and a QR code that rotates every **60 seconds**.
2. **Phone page (`/join`)** gives each guest one song box and one **Add song** button.
3. The server searches YouTube (never exposing your API key), picks the first relevant embeddable video, and saves backup matches from the same search.
4. If nothing is playing (after you click **Start Party** once), the song starts immediately — even after the queue runs empty. Otherwise it joins the queue and never interrupts the current song.
5. Songs play in strict **first-in, first-out** order. If a video fails to play, the server tries a backup match from the same search, then moves to the next song automatically.
6. **Fair-play rules:**
   - One song per phone per QR code (tokens expire after 5 minutes; failed requests do not use up a turn)
   - Maximum 3 waiting songs per phone
   - Duplicate songs show `"Already in the queue"`
   - Only the host, using `HOST_PIN`, can skip, remove, clear the queue, or reset the party

The queue and used QR tokens are saved in `data/party-state.json` and `data/qr-tokens.json` so a refresh or server restart keeps your queue.

## What to install

- **Node.js (LTS version):** download from [https://nodejs.org/](https://nodejs.org/)
- **A modern browser** on the laptop (Chrome, Edge, Firefox, or Safari)
- **Git** *(optional, only needed if you want to clone or update this repository)*

Check that Node.js is installed:

```bash
node -v
npm -v
```

## Setup & how to get a YouTube API key

1. Download or clone this project, then open a terminal inside the project folder.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Create your local settings file by copying `.env.example` to `.env`:
   - **Windows PowerShell:**
     ```powershell
     Copy-Item .env.example .env
     ```
   - **macOS / Linux:**
     ```bash
     cp .env.example .env
     ```
4. *(Recommended)* Get your own **YouTube Data API v3** key:
   - Each user needs their own YouTube API key — do not share or publish yours.
   - Using this app with YouTube means you must follow the [YouTube Terms of Service](https://www.youtube.com/t/terms) and the [YouTube API Services Terms of Service](https://developers.google.com/youtube/terms/api-services-terms-of-service).
   1. Open [Google Cloud Console](https://console.cloud.google.com/) and sign in.
   2. Create a new project (for example, `Party DJ`).
   3. Go to **APIs & Services → Library**, search for **YouTube Data API v3**, and click **Enable**.
   4. Go to **APIs & Services → Credentials → Create Credentials → API key**.
   5. *(Recommended)* Click the new key, restrict it under **API restrictions** to **YouTube Data API v3**, and save.
   - If you leave `YOUTUBE_API_KEY` blank, the app automatically falls back to `yt-search` so you can still test without an API key.
5. Open `.env` in a text editor and fill in your values:
   - `YOUTUBE_API_KEY=` — paste your YouTube Data API v3 key (stays strictly on your laptop server)
   - `HOST_PIN=` — pick your own numeric PIN (for example, 4–6 digits) to protect **Skip**, **Remove**, **Clear all**, and **Reset party**
   - `PORT=` — leave blank to use `3000`
   - `PUBLIC_URL=` — leave blank on home Wi-Fi so Party DJ auto-detects your laptop's local IP address (only set this if using a tunnel or custom domain)

> **Security note:** Never share or commit your `.env` file. It is already listed in `.gitignore`.

## How to start and use Party DJ

### Windows (easiest)
1. Double-click **`Start Party DJ.bat`**.
2. Wait a couple of seconds — it installs packages if needed, creates `.env` if missing, starts the server, and opens **`http://localhost:3000/host`** in your browser.
3. Click **Start Party** once on the laptop (this unlocks browser sound autoplay).
4. Make sure friends are on the **same Wi-Fi network** as your laptop and have them scan the QR code on `/host` with their phone camera.
5. Click the **Host** button on `/host` for pause/play, volume, **Skip song**, **Remove**, **Clear all**, **Reset party**, pause/open requests, and Wi-Fi link settings.

### Terminal (Windows, macOS, or Linux)
```bash
npm start
```
Then open `http://localhost:3000/host` on your laptop and click **Start Party** once.

To stop the server, press `Ctrl + C` in the terminal window (or close the `Start Party DJ.bat` window).

## Run automated tests

The test suite uses mock YouTube results, so it spends **0** API quota:

```bash
npm test
```

## Project structure

```text
party-dj/
├── server.js               # Express + Socket.IO server, API routes, PIN & token guards
├── lib/
│   ├── network.js          # Local Wi-Fi IP detection (prefers real LAN over virtual adapters)
│   ├── queueStore.js       # FIFO queue, backup fallback, atomic JSON persistence
│   ├── tokenManager.js     # Rotating 60s QR tokens with 5-minute expiry
│   ├── validators.js       # Input sanitization, YouTube URL parsing, eligibility checks
│   └── youtubeService.js   # Server-only YouTube Data API v3 search, caching, yt-search fallback
├── public/
│   ├── host.html           # Laptop host screen (/host)
│   ├── guest.html          # Lightweight phone page (/join)
│   ├── css/                # Tokens, shared styles, host & guest layouts
│   └── js/                 # Host player, phone request flow, shared UI helpers
├── test/
│   ├── core.test.js
│   └── integration-mock.test.js
├── Start Party DJ.bat      # Double-click Windows launcher
├── .env.example            # Safe template for .env
├── .gitignore
├── package.json
└── README.md
```

## Common problems and fixes

| Problem | Fix |
| --- | --- |
| **QR code won't open on phones** | Make sure the phone and laptop are on the **same Wi-Fi** (not guest Wi-Fi with client isolation). Open **Host → Settings → Phone link** and choose your Wi-Fi IP (not VirtualBox `192.168.56.1` or WSL `172.x`). On Windows, allow Node.js through **Windows Firewall** on port `3000` (Private networks). |
| **Browser shows "This site can't be reached"** | Make sure `Start Party DJ.bat` or `npm start` is still running, and open `http://localhost:3000/host`. |
| **No sound or video stays paused** | Click **Start Party** on `/host` once. After a browser refresh, click **Tap to play** if the browser blocks autoplay. Also check the laptop volume and the **Mute** button inside the **Host** menu. |
| **A video won't play / is skipped** | Some videos block embedding outside YouTube. Party DJ automatically tries a backup result from the same search, or skips to the next song so the queue keeps moving. |
| **"Search isn't working" / search limit reached** | Your daily YouTube API quota may be used up or `YOUTUBE_API_KEY` may be invalid/restricted. Queued songs keep playing normally. Double-check `.env` and your Google Cloud Console quota/restrictions. |
| **Error: `Cannot find module '...'`** | Run `npm install` inside the project folder and restart the server. |
| **Port 3000 is already in use** | Close any older Party DJ window, or set `PORT=3001` in `.env` and restart. |
| **Guest sees "Scan the new QR code to add another"** | Each QR code allows one song per phone. Wait for the countdown on `/host` to refresh the QR code, then scan the new one. |
| **Forgot `HOST_PIN`** | Open your local `.env` file on the laptop to view or change `HOST_PIN`, then restart the server. |

## Important notes & YouTube terms

- Each person who runs Party DJ must create and use their **own** YouTube Data API v3 key in their own `.env` file.
- Party DJ plays videos using the official YouTube IFrame Player API and does **not** download or rip audio/video. Anyone running it must follow the [YouTube Terms of Service](https://www.youtube.com/t/terms) and [YouTube API Services Terms of Service](https://developers.google.com/youtube/terms/api-services-terms-of-service).

## License

This project is free and open source under the [MIT License](LICENSE). Anyone can use, copy, modify, and share it as long as the copyright and license notice remain included.
