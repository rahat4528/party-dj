# Design System — BBQ Juke

Visual identity: **Festival Setlist & Wristband** (Operate mode, code-led).

## Color Roles

Defined in [tokens.css](file:///c:/porject%2003/BBq%2002/public/css/tokens.css):

- **Stage Cloth (Host Shell & Mobile Header)**
  - `--stage-deep`: `#101531` — outer canvas and video surround
  - `--stage-navy`: `#18204A` — top header, transport deck, strong paper dividers
  - `--stage-surface`: `#222C61` — secondary controls on dark ground
  - `--stage-border`: `#334284` — hairline structural rules on dark ground
  - `--stage-ink`: `#F6F2E9` — primary ink on stage surfaces
  - `--stage-ink-muted`: `#C7D0EB` — secondary metadata on stage surfaces

- **Taped Setlist Paper (Host Queue Rail & Mobile Body)**
  - `--paper-bg`: `#F6F2E9` — queue surface and mobile ground
  - `--paper-surface`: `#FFFFFF` — QR code card, search result rows, inputs
  - `--paper-band`: `#ECE6D9` — tabs, footers, neutral metadata chips
  - `--paper-rule`: `#CCC6B7` — 1px horizontal row dividers
  - `--paper-ink`: `#121737` — primary ink on paper
  - `--paper-ink-muted`: `#434D70` — secondary metadata on paper

- **Wristband State Accents** (mapped strictly to playback and voting state)
  - Marigold (`--band-gold: #F5B700`, ink `#121737`) — Start Party CTA, #1 Up Next, pinned track, elapsed progress bar
  - Teal (`--band-teal: #20B2AA`, badge ink `#062422`, text on paper `#0B6963`, tint `#DFF4F2`) — Party Live status, verified track badge, net positive vote detent, active upvote
  - Coral (`--band-coral: #F04E37`, solid button `#C93420` with `#FFFFFF` ink, text on paper `#AD2817`, tint `#FCE8E4`) — Queue paused, negative vote detent, active downvote, blocked/unplayable errors, destructive actions
  - Neutral (`--band-neutral: #BDB6A7`) — zero-vote detent

## Typography

- **Display & UI:** `Archivo` (500, 600, 700, 800) with tight display tracking (`-0.025em`)
- **Tabular Data & Codes:** `Red Hat Mono` (500, 600, 700) with `font-variant-numeric: tabular-nums` for durations, vote tallies, rank numbers, party codes, and LAN join URLs
- **Minimum label size:** `12px` for chips, captions, and footer rules; `14px–16px` for body and interactive controls (`16px` on inputs to prevent iOS Safari zoom)

## Signature Mechanics

1. **Status Detent Gutter Rail:** Every queued track carries a dedicated `6px` vertical bar column (not a card border) colored marigold (`#1` / pinned), teal (net positive), neutral (`0`), or coral (net negative).
2. **Smooth Vote Reordering:** Existing `<li>` nodes are moved via `Element.prototype.moveBefore()` (with `append()` fallback) inside `startViewTransition()`, keeping focus and avoiding list recreation. A single visually hidden `role="status"` element announces queue changes once.
3. **Native Top-Layer UI:** Modals use native `<dialog>` (`showModal()`, `closedby="any"` with click-outside fallback, `overscroll-behavior: contain`, `autofocus` on Cancel in destructive prompts). Toasts use `popover="manual"` inside a named `role="region"` with `ariaNotify()` / live-region fallback and pause auto-dismiss while focused or hovered.
4. **IME-Safe Search:** Single-line search inputs guard custom `Enter` submission with `event.isComposing || event.keyCode === 229` alongside an explicit submit button.

## Assets

- QR codes are generated dynamically server-side as crisp inline SVG via `qrcode` (`/api/qr.svg`).
- UI icons are uniform inline SVG strokes (`viewBox="0 0 24 24"`, `stroke-width="2.2"`, round caps/joins) created by [common.js](file:///c:/porject%2003/BBq%2002/public/js/common.js).
- Track thumbnails come directly from YouTube (`i.ytimg.com`). No custom raster artwork ships in this repo.
