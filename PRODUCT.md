# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Node.js + Express + Socket.IO + vanilla HTML/CSS/JS (zero build step, easy to run locally). Confirmed by the user.

## Users

- **Party Host (Laptop / TV view):** Opens the host screen on a laptop (often connected to speakers or a TV in a living room, backyard, or house party), presses **Start Party** once to display a scannable QR code, and lets songs play automatically with optional host controls (play/pause, skip, remove, lock/pause queue, ban/unmute duplicate checks, choose LAN IP).
- **Party Guests (Phone view):** Friends on the same local Wi-Fi scan the QR code with their phone camera, enter no account or password, type a song name to search YouTube, pick a verified playable track to add to the shared queue, and upvote or downvote queued songs to reorder what plays next.

## Product Purpose

Turn a single laptop and everyone's phones into a frictionless, democratic party jukebox. Guests request and vote on YouTube tracks from their phones without crowding around the laptop, while the server verifies each song and keeps a live, vote-sorted queue playing continuously on the host device.

## Positioning

A zero-account, zero-build-step, local-Wi-Fi party jukebox that combines an instant QR join flow, server-side YouTube search with embeddability/duration/duplicate checks (YouTube Data API v3 when `YOUTUBE_API_KEY` is configured, with a no-key YouTube search fallback), real-time vote reordering, and continuous host playback via the official YouTube IFrame Player.

## Operating Context

- **Ambient light & viewing distance:** House party, BBQ, or dim living room; the laptop host screen is glanced at from across the room (needs strong legibility, large QR code, bold now-playing display, clear next-up stack).
- **Phone usage:** Used one-handed on mobile browsers (iOS Safari / Android Chrome) over local Wi-Fi with quick taps, immediate feedback, and no logins.
- **Network:** Same local Wi-Fi LAN. Multi-interface Windows/macOS/Linux machines often expose virtual adapters (e.g., VirtualBox `192.168.56.x`), so the host detects and ranks real Wi-Fi/LAN IPv4 addresses and lets the host switch URLs if needed.

## Capabilities and Constraints

- **Core 5-step flow (from the user's diagram):**
  1. Laptop shows QR code ("Press Start Party once")
  2. Friend scans with phone ("Types a song name")
  3. Server finds the song ("YouTube search and checks" — embeddable check, duration cap, live-stream filtering, duplicate-in-queue check, optional cooldown/rate limit)
  4. Shared queue ("Votes change the order" — real-time sync via Socket.IO; ties broken by earliest added)
  5. Laptop plays it ("Then starts the next song" — automatic advancement on video end or unplayable/embed-blocked error)
- **Dual YouTube search strategy:** Uses official YouTube Data API v3 when `YOUTUBE_API_KEY` is set in `.env` / environment; falls back automatically to a server-side no-key YouTube search (`yt-search` or `youtube-sr`, verified working on Node 24) and checks video embeddability/availability via YouTube oEmbed before queuing.
- **Host controls (optional, non-intrusive):** Play/pause, skip, remove track, move track to play next, clear queue, toggle queue open/paused, adjust max song duration, switch LAN join URL, copy join link, and fullscreen QR mode.
- **Guest identity (lightweight, no account):** Anonymous browser session token stored in `localStorage` so each friend gets one vote per track (toggle upvote/downvote), can see their own requests, and can optionally set a short display name/nickname (e.g., "Added by Maya") — inferred assumption for party usability.
- **Browser autoplay constraint:** Pressing **Start Party** once gives the browser the required user gesture so the YouTube IFrame Player can play audio/video and automatically advance to subsequent tracks.
- **Persistence & scope:** In-memory party state persisted lightly to a JSON file in `./data/` (or resettable via host "New Party") so an accidental server restart doesn't lose the queue; no external database required.
- **Explicit non-goals:** No user accounts, no cloud hosting requirement, no audio/video downloading or ripping (official YouTube IFrame Player only), no payment/monetization features.

## Brand Commitments

- Working product name: **BBQ Juke** (inferred from workspace folder `BBq 02`; easy to rename in one config/constant if the user prefers another name).
- Tone: Warm, clear, energetic yet effortless to scan in a dim room — plain labels, no jargon.

## Evidence on Hand

- User-provided 5-step architecture flowchart (uploaded image in conversation).
- Empty workspace initialized at `c:\porject 03\BBq 02` with Node.js v24.19.0 and npm 11.17.0.
- Detected local network interfaces on host machine: Wi-Fi `192.168.0.103`, Ethernet (VirtualBox Host-Only likely) `192.168.56.1`.
- No existing brand assets, custom fonts, or YouTube API key configured yet (app must work out of the box without a key).

## Product Principles

1. **One click to start, one scan to join:** Host taps Start Party once; guests scan the QR code and are searching within seconds with zero setup or logins.
2. **Verify before queuing:** Reject unembeddable videos, live streams, overly long tracks, and active duplicates on the server so the party playback never stalls.
3. **Always keep the music moving:** If a track fails to embed or errors during playback, automatically mark it skipped with a clear notice and start the next queued track.
4. **Live, fair ordering:** Votes immediately reorder the queue across all connected phones and the laptop, with deterministic tie-breaking by request time.
5. **Readable from the couch and usable with one thumb:** High-contrast, generous tap targets, clear now-playing and next-up states, and reliable real-time reconnection.

## Accessibility & Inclusion

- High contrast (≥ 4.5:1 for body text, ≥ 3:1 for large display text) suitable for both dim rooms and sunlit backyard screens.
- Full keyboard navigation and visible focus rings on the host screen; accessible labels and touch targets (≥ 44px) on the mobile guest UI.
- Respect `prefers-reduced-motion` while keeping queue reordering clear.
