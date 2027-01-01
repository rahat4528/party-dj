'use strict';

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

const { detectLanInterfaces, isLoopbackAddress, isValidHttpUrl } = require('./lib/network');
const { QueueStore } = require('./lib/queueStore');
const { YouTubeService } = require('./lib/youtubeService');
const {
  sanitizeQuery,
  isValidVideoId,
  isValidGuestId,
  checkTrackEligibility,
} = require('./lib/validators');

const MAX_QUERY_LEN = 140;

const HOST_COOKIE_NAME = 'party_dj_host';

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createPartyDjServer(options = {}) {
  const PORT = options.port !== undefined
    ? Number(options.port)
    : Math.max(1, Math.min(65535, Number(process.env.PORT) || 3000));
  const HOST_KEY =
    (options.hostKey !== undefined ? options.hostKey : process.env.HOST_KEY || '').trim() ||
    crypto.randomBytes(16).toString('hex');
  const HOST_PIN = String(
    options.hostPin !== undefined ? options.hostPin : process.env.HOST_PIN || ''
  ).trim();
  if (!HOST_PIN) {
    throw new Error(
      'HOST_PIN is required. Set HOST_PIN in your .env file (or hosting environment variables) before starting Party DJ.'
    );
  }
  if (HOST_PIN.length < 4) {
    throw new Error(
      'HOST_PIN must be at least 4 characters long. Update HOST_PIN in your .env file (or hosting environment variables).'
    );
  }
  const trustProxyEnv = String(
    options.trustProxy !== undefined ? options.trustProxy : process.env.TRUST_PROXY || ''
  ).trim().toLowerCase();
  const TRUST_PROXY = trustProxyEnv === '1' || trustProxyEnv === 'true';
  const PUBLIC_URL_ENV =
    (options.publicUrl !== undefined
      ? options.publicUrl
      : process.env.PUBLIC_URL || process.env.PUBLIC_JOIN_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  const statePersistPath =
    options.statePersistPath !== undefined
      ? options.statePersistPath
      : path.join(__dirname, 'data', 'party-state.json');

  const app = express();
  if (TRUST_PROXY) {
    app.set('trust proxy', 1);
  }
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: false },
    maxHttpBufferSize: 1e5,
  });

  const store = options.store || new QueueStore({ persistPath: statePersistPath });
  const youtube = options.youtube || new YouTubeService();

  let lanInterfaces = detectLanInterfaces(PORT || 3000);
  let selectedJoinBaseUrl =
    PUBLIC_URL_ENV && isValidHttpUrl(PUBLIC_URL_ENV)
      ? PUBLIC_URL_ENV.replace(/\/+$/, '')
      : lanInterfaces[0].url;

  const connectedSockets = new Map(); // socketId -> { guestId, role }
  let activeHostSocketId = null;

  let playbackState = {
    videoId: null,
    state: 'idle',
    currentTime: 0,
    duration: 0,
    muted: false,
    updatedAt: Date.now(),
  };

  function getBaseJoinUrl() {
    return `${selectedJoinBaseUrl.replace(/\/+$/, '')}/join`;
  }

  function getHostJoinPayload() {
    const baseJoin = getBaseJoinUrl();
    return {
      joinUrl: baseJoin,
      joinDisplayUrl: baseJoin,
    };
  }

  function getUniqueGuestCount() {
    const ids = new Set();
    for (const info of connectedSockets.values()) {
      if (info.role === 'guest' && info.guestId) ids.add(info.guestId);
    }
    return ids.size;
  }

  function buildSnapshot({ guestId = null, isHost = false } = {}) {
    const hostQr = isHost ? getHostJoinPayload() : null;
    const base = store.toPublicSnapshot({
      guestId,
      connectedGuests: getUniqueGuestCount(),
      searchMode: youtube.getSearchMode(),
      joinUrl: isHost ? hostQr.joinUrl : '',
      interfaces: isHost ? lanInterfaces : [],
    });
    if (isHost) {
      base.joinDisplayUrl = hostQr.joinDisplayUrl;
      base.apiNotice = youtube.getApiNotice();
    }
    return base;
  }

  function broadcastState(excludeSocketId = null) {
    for (const [socketId, info] of connectedSockets.entries()) {
      if (excludeSocketId && socketId === excludeSocketId) continue;
      io.to(socketId).emit(
        'state:update',
        buildSnapshot({
          guestId: info.guestId,
          isHost: info.role === 'host',
        })
      );
    }
  }

  function emitHostRoles() {
    for (const [socketId, info] of connectedSockets.entries()) {
      if (info.role === 'host') {
        io.to(socketId).emit('host:role', { active: socketId === activeHostSocketId });
      }
    }
  }

  function emitToast(message, tone = 'info') {
    io.emit('toast:event', {
      id: crypto.randomUUID().slice(0, 8),
      message,
      tone,
      at: Date.now(),
    });
  }

  function getClientIp(req) {
    if (TRUST_PROXY && req.ip) return String(req.ip);
    return String(req.socket?.remoteAddress || req.ip || 'local');
  }

  function isHttpsRequest(req) {
    if (req.secure) return true;
    if (!TRUST_PROXY) return false;
    const proto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
    return proto === 'https';
  }

  function setHostCookie(req, res) {
    const parts = [
      `${HOST_COOKIE_NAME}=${encodeURIComponent(HOST_KEY)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=604800',
    ];
    if (isHttpsRequest(req)) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearHostCookie(req, res) {
    const parts = [
      `${HOST_COOKIE_NAME}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ];
    if (isHttpsRequest(req)) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function maybeAdoptPublicOrigin(req) {
    if (PUBLIC_URL_ENV || !TRUST_PROXY) return;
    const rawHost = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    if (!rawHost) return;
    const hostOnly = rawHost.replace(/:\d+$/, '').toLowerCase();
    if (hostOnly === 'localhost' || hostOnly === '127.0.0.1' || hostOnly === '[::1]') return;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostOnly)) return;
    const proto = isHttpsRequest(req) ? 'https' : 'http';
    const candidate = `${proto}://${rawHost}`;
    if (isValidHttpUrl(candidate)) {
      selectedJoinBaseUrl = candidate.replace(/\/+$/, '');
    }
  }

  function isAuthorizedHostRequest(req) {
    const headerToken = req.get('x-host-token') || '';
    if (headerToken && timingSafeEqualStr(headerToken, HOST_KEY)) return true;
    const queryToken = typeof req.query?.hostKey === 'string' ? req.query.hostKey : '';
    if (queryToken && timingSafeEqualStr(queryToken, HOST_KEY)) return true;
    const cookies = parseCookies(req.headers?.cookie);
    if (cookies[HOST_COOKIE_NAME] && timingSafeEqualStr(cookies[HOST_COOKIE_NAME], HOST_KEY)) return true;
    return false;
  }

  function requireHost(req, res, next) {
    if (!isAuthorizedHostRequest(req)) {
      return res.status(403).json({ ok: false, error: 'Host control required.' });
    }
    return next();
  }

  const pinFailMap = new Map();
  let globalPinFailCount = 0;
  let globalPinResetAt = 0;
  function checkPinRateLimit(ip) {
    const now = Date.now();
    if (globalPinResetAt > now && globalPinFailCount >= 15) {
      const waitSec = Math.ceil((globalPinResetAt - now) / 1000);
      return { ok: false, error: `Too many wrong PIN attempts. Wait ${waitSec}s.` };
    }
    const rec = pinFailMap.get(ip);
    if (!rec || now >= rec.resetAt) return { ok: true };
    if (rec.count >= 6) {
      const waitSec = Math.ceil((rec.resetAt - now) / 1000);
      return { ok: false, error: `Too many wrong PIN attempts. Wait ${waitSec}s.` };
    }
    return { ok: true };
  }
  function recordPinFailure(ip) {
    const now = Date.now();
    if (now >= globalPinResetAt) {
      globalPinFailCount = 1;
      globalPinResetAt = now + 60_000;
    } else {
      globalPinFailCount += 1;
    }
    if (pinFailMap.size > 200) {
      for (const [k, v] of pinFailMap.entries()) {
        if (now >= v.resetAt) pinFailMap.delete(k);
      }
    }
    const rec = pinFailMap.get(ip);
    if (!rec || now >= rec.resetAt) {
      pinFailMap.set(ip, { count: 1, resetAt: now + 60_000 });
    } else {
      rec.count += 1;
    }
  }
  function safePinMatches(candidate) {
    if (typeof candidate !== 'string') return false;
    return timingSafeEqualStr(candidate.trim(), HOST_PIN);
  }
  function requireHostPin(req, res, next) {
    const ip = getClientIp(req);
    const rl = checkPinRateLimit(ip);
    if (!rl.ok) {
      return res.status(429).json({ ok: false, code: 'pin_locked', error: rl.error });
    }
    const provided = req.get('x-host-pin') || (typeof req.body?.pin === 'string' ? req.body.pin : '');
    if (!String(provided).trim()) {
      return res.status(403).json({ ok: false, code: 'pin_required', error: 'Enter HOST_PIN to do that.' });
    }
    if (!safePinMatches(String(provided))) {
      recordPinFailure(ip);
      return res.status(403).json({ ok: false, code: 'invalid_pin', error: 'Wrong HOST_PIN. Try again.' });
    }
    pinFailMap.delete(ip);
    globalPinFailCount = 0;
    return next();
  }

  function validateRawQuery(raw) {
    if (typeof raw !== 'string') return { ok: false, error: 'Type a song name first.' };
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, error: 'Type a song name first.' };
    if (trimmed.length > MAX_QUERY_LEN) {
      return { ok: false, error: `Song name is too long (max ${MAX_QUERY_LEN} characters).` };
    }
    const cleaned = sanitizeQuery(trimmed);
    if (cleaned.length < 2) return { ok: false, error: 'Type at least 2 characters.' };
    return { ok: true, query: cleaned };
  }

  app.use(
    helmet({
      hsts: false,
      crossOriginOpenerPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://www.youtube.com', 'https://s.ytimg.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'https://i.ytimg.com', 'https://*.ytimg.com', 'https://*.ggpht.com'],
          frameSrc: ["'self'", 'https://www.youtube.com', 'https://www.youtube-nocookie.com'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          mediaSrc: ["'self'", 'https:'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
    })
  );

  app.use(express.json({ limit: '64kb' }));

  app.use('/host.html', (_req, res) => res.redirect(302, '/host'));

  app.use(
    express.static(path.join(__dirname, 'public'), {
      index: false,
      fallthrough: true,
      etag: true,
    })
  );

  app.get('/', (req, res) => {
    if (isAuthorizedHostRequest(req)) {
      maybeAdoptPublicOrigin(req);
      return res.sendFile(path.join(__dirname, 'public', 'host.html'));
    }
    return res.redirect(302, '/join');
  });

  app.get('/host', (req, res) => {
    if (isAuthorizedHostRequest(req)) {
      maybeAdoptPublicOrigin(req);
      return res.sendFile(path.join(__dirname, 'public', 'host.html'));
    }
    return res.sendFile(path.join(__dirname, 'public', 'host-login.html'));
  });

  app.get('/join', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'guest.html'));
  });

  app.get('/robots.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send('User-agent: *\nDisallow: /\n');
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'party-dj', searchMode: youtube.getSearchMode() });
  });

  app.post('/api/host/unlock', requireHostPin, (req, res) => {
    maybeAdoptPublicOrigin(req);
    setHostCookie(req, res);
    lanInterfaces = detectLanInterfaces(server.address()?.port || PORT || 3000);
    return res.json({
      ok: true,
      hostToken: HOST_KEY,
      interfaces: lanInterfaces,
      ...getHostJoinPayload(),
    });
  });

  app.post('/api/host/logout', (req, res) => {
    clearHostCookie(req, res);
    return res.json({ ok: true });
  });

  app.get('/api/host/session', (req, res) => {
    if (!isAuthorizedHostRequest(req)) {
      return res.status(403).json({ ok: false, code: 'pin_required', error: 'Enter HOST_PIN to open the host screen.' });
    }
    maybeAdoptPublicOrigin(req);
    lanInterfaces = detectLanInterfaces(server.address()?.port || PORT || 3000);
    return res.json({
      ok: true,
      hostToken: HOST_KEY,
      interfaces: lanInterfaces,
      ...getHostJoinPayload(),
    });
  });

  app.get('/api/state', (req, res) => {
    const isHost = isAuthorizedHostRequest(req);
    const rawGuestId = req.get('x-guest-id') || req.query.guestId || '';
    const guestId = isHost ? 'host' : isValidGuestId(rawGuestId) ? rawGuestId : null;
    res.json({
      ...buildSnapshot({ guestId, isHost }),
      playback: playbackState,
    });
  });

  app.get('/api/qr.svg', async (req, res) => {
    if (!isAuthorizedHostRequest(req)) {
      return res.status(403).json({ ok: false, error: 'Host screen only.' });
    }
    maybeAdoptPublicOrigin(req);
    try {
      const qr = getHostJoinPayload();
      const svg = await QRCode.toString(qr.joinUrl, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#0A142D', light: '#FFFFFF' },
      });
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(svg);
    } catch (err) {
      console.error('[qr] Failed to generate QR:', err.message);
      res.status(500).json({ ok: false, error: 'Could not generate QR code.' });
    }
  });

  const searchRateMap = new Map();
  const requestIdempotencyMap = new Map(); // `${guestId}:${requestId}` -> { status, body, at }
  const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
  function getIdempotentReply(guestId, requestId) {
    if (!requestId || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) {
      return null;
    }
    const key = `${guestId}:${requestId}`;
    const entry = requestIdempotencyMap.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > IDEMPOTENCY_TTL_MS) {
      requestIdempotencyMap.delete(key);
      return null;
    }
    return entry;
  }
  function saveIdempotentReply(guestId, requestId, status, body) {
    if (!requestId || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) {
      return;
    }
    const now = Date.now();
    if (requestIdempotencyMap.size > 500) {
      for (const [k, v] of requestIdempotencyMap.entries()) {
        if (now - v.at > IDEMPOTENCY_TTL_MS) requestIdempotencyMap.delete(k);
      }
    }
    requestIdempotencyMap.set(`${guestId}:${requestId}`, { status, body, at: now });
  }
  function allowSearch(key) {
    const now = Date.now();
    if (searchRateMap.size > 500) {
      for (const [k, ts] of searchRateMap.entries()) {
        if (now - ts >= 5000) searchRateMap.delete(k);
      }
    }
    const lastAt = searchRateMap.get(key) || 0;
    if (now - lastAt < 350) return false;
    searchRateMap.set(key, now);
    return true;
  }

  // Anti-abuse burst guard per IP for guest /api/request (allows several friends on one Wi-Fi
  // to send together while stopping a single script rotating guestId from burning API quota)
  const ipSearchWindowMap = new Map();
  const IP_BURST_WINDOW_MS = 30_000;
  const IP_BURST_MAX = 8;
  function checkIpBurst(ip) {
    const now = Date.now();
    if (ipSearchWindowMap.size > 500) {
      for (const [k, list] of ipSearchWindowMap.entries()) {
        const fresh = list.filter((ts) => now - ts < IP_BURST_WINDOW_MS);
        if (fresh.length === 0) ipSearchWindowMap.delete(k);
        else ipSearchWindowMap.set(k, fresh);
      }
    }
    const recent = (ipSearchWindowMap.get(ip) || []).filter((ts) => now - ts < IP_BURST_WINDOW_MS);
    if (recent.length >= IP_BURST_MAX) {
      const waitSec = Math.max(1, Math.ceil((IP_BURST_WINDOW_MS - (now - recent[0])) / 1000));
      return { ok: false, error: `Too many requests from this network. Please wait ${waitSec}s.` };
    }
    return { ok: true };
  }
  function recordIpSearch(ip) {
    const now = Date.now();
    const recent = (ipSearchWindowMap.get(ip) || []).filter((ts) => now - ts < IP_BURST_WINDOW_MS);
    recent.push(now);
    ipSearchWindowMap.set(ip, recent);
  }

  app.get('/api/search', requireHost, async (req, res) => {
    const rawQ = typeof req.query.q === 'string' ? req.query.q : '';
    const v = validateRawQuery(rawQ);
    if (!v.ok) {
      return res.status(rawQ.trim().length > MAX_QUERY_LEN ? 400 : 200).json(
        rawQ.trim().length > MAX_QUERY_LEN
          ? { ok: false, error: v.error }
          : { query: '', source: youtube.getSearchMode(), results: [] }
      );
    }
    if (!allowSearch(getClientIp(req))) {
      return res.status(429).json({ ok: false, error: 'Searching too quickly — wait a moment.' });
    }
    try {
      const data = await youtube.search(v.query, store.getEligibilityState(), store.state.settings);
      return res.json(data);
    } catch (err) {
      console.error('[search] Error:', err.message);
      return res.status(err.status || 502).json({
        ok: false,
        code: err.code || 'search_error',
        error: err.message || 'YouTube search could not reach the server right now. The queue keeps playing.',
      });
    }
  });

  app.post('/api/request', async (req, res) => {
    const isHost = isAuthorizedHostRequest(req);
    const { query: rawQuery, guestId, requestId } = req.body || {};

    const validGuestId = isHost ? 'host' : isValidGuestId(guestId) ? guestId : null;
    if (!validGuestId) {
      return res.status(400).json({ ok: false, error: 'Missing phone session. Reload the page and try again.' });
    }

    // If a phone retries the same requestId after a dropped response,
    // return the original success WITHOUT adding the song twice or hitting the 30s cooldown.
    const replayed = getIdempotentReply(validGuestId, requestId);
    if (replayed) {
      return res.status(replayed.status).json({
        ...replayed.body,
        replayed: true,
        state: buildSnapshot({ guestId: validGuestId, isHost }),
      });
    }

    const v = validateRawQuery(rawQuery);
    if (!v.ok) {
      return res.status(400).json({ ok: false, code: 'bad_query', error: v.error });
    }
    const clientIp = isHost ? null : getClientIp(req);

    // Pre-check cooldown, per-phone limit, per-IP waiting ceiling, AND per-IP burst cap
    // BEFORE calling the YouTube Data API so blocked requests never burn search quota.
    if (!isHost) {
      const preLimit = store.checkRequestLimits({ guestId: validGuestId, clientIp, bypassLimits: false });
      if (!preLimit.ok) {
        return res.status(preLimit.status || 429).json(preLimit);
      }
      const burst = checkIpBurst(clientIp);
      if (!burst.ok) {
        return res.status(429).json({ ok: false, code: 'ip_cooldown', error: burst.error });
      }
    }
    if (!allowSearch(isHost ? 'host' : `${clientIp}:${validGuestId}`)) {
      return res.status(429).json({ ok: false, error: 'Please wait a moment before searching again.' });
    }
    if (!isHost && clientIp) {
      recordIpSearch(clientIp);
    }

    try {
      const searchData = await youtube.search(v.query, store.getEligibilityState(), store.state.settings);
      const rawList = Array.isArray(searchData.results) ? searchData.results : [];

      if (rawList.length === 0) {
        return res.status(404).json({
          ok: false,
          code: 'no_results',
          error: "Couldn't find that song. Try adding the singer's name.",
        });
      }

      // Check eligibility sequentially: skip blocked/live/too-long clips,
      // and if the FIRST non-blocked relevant match is already queued/playing,
      // return "Already in the queue" instead of picking a random cover/remix.
      let chosen = null;
      const backupPool = [];
      for (const candidate of rawList) {
        const check = checkTrackEligibility(candidate, store.getEligibilityState(), store.state.settings);
        if (!check.allowed) {
          if (!chosen && (check.status === 'already_queued' || check.status === 'now_playing')) {
            return res.status(409).json({
              ok: false,
              code: check.status,
              error: 'Already in the queue',
              title: candidate.title,
            });
          }
          continue;
        }

        if (!chosen) {
          const oembed = await youtube.verifyEmbeddable(candidate.videoId);
          if (!oembed.embeddable) continue;
          chosen = candidate;
        } else {
          backupPool.push(candidate);
          if (backupPool.length >= 5) break;
        }
      }

      if (!chosen) {
        return res.status(422).json({
          ok: false,
          code: 'unplayable',
          error: "No playable version found. Try adding the singer's name.",
        });
      }

      // Synchronous FIFO enqueue (atomic in one event-loop turn)
      const result = store.addTrack(chosen, {
        guestId: validGuestId,
        clientIp,
        backups: backupPool,
        bypassLimits: isHost,
      });

      if (!result.ok) {
        return res.status(result.status || 400).json(result);
      }

      broadcastState();
      emitToast(
        result.startedImmediately
          ? `Playing now: ${result.track.title}`
          : `Added #${result.position}: ${result.track.title}`,
        'add'
      );

      const replyBody = {
        ok: true,
        cooldownMs: isHost ? 0 : store.state.settings.requestCooldownMs,
        track: result.track,
        position: result.position,
        startedImmediately: result.startedImmediately,
      };
      saveIdempotentReply(validGuestId, requestId, 201, replyBody);

      return res.status(201).json({
        ...replyBody,
        state: buildSnapshot({ guestId: validGuestId, isHost }),
      });
    } catch (err) {
      console.error('[request] Error:', err.message);
      return res.status(err.status || 502).json({
        ok: false,
        code: err.code || 'search_error',
        error: err.message || 'YouTube search is unavailable right now — the queue keeps playing.',
      });
    }
  });

  app.post('/api/queue', requireHost, async (req, res) => {
    const { videoId, requestId } = req.body || {};
    if (!isValidVideoId(videoId)) {
      return res.status(400).json({ ok: false, error: 'Invalid YouTube video ID.' });
    }

    const isHost = true;
    const validGuestId = 'host';

    const replayed = getIdempotentReply(validGuestId, requestId);
    if (replayed) {
      return res.status(replayed.status).json({
        ...replayed.body,
        replayed: true,
        state: buildSnapshot({ guestId: validGuestId, isHost }),
      });
    }

    try {
      const video = await youtube.getVerifiedVideo(videoId);
      if (!video) {
        return res.status(422).json({
          ok: false,
          code: 'unplayable',
          error: 'Could not verify this video right now (check YOUTUBE_API_KEY and embed settings).',
        });
      }

      // Never trust client-supplied backup tracks — backups are derived only server-side in /api/request
      const result = store.addTrack(video, {
        guestId: validGuestId,
        clientIp: null,
        backups: [],
        bypassLimits: true,
      });

      if (!result.ok) {
        return res.status(result.status || 400).json(result);
      }

      broadcastState();
      emitToast(
        result.startedImmediately
          ? `Playing now: ${result.track.title}`
          : `Added #${result.position}: ${result.track.title}`,
        'add'
      );

      const replyBody = {
        ok: true,
        cooldownMs: isHost ? 0 : store.state.settings.requestCooldownMs,
        track: result.track,
        position: result.position,
        startedImmediately: result.startedImmediately,
      };
      saveIdempotentReply(validGuestId, requestId, 201, replyBody);

      return res.status(201).json({
        ...replyBody,
        state: buildSnapshot({ guestId: validGuestId, isHost }),
      });
    } catch (err) {
      console.error('[queue:add] Error:', err.message);
      return res.status(500).json({ ok: false, error: 'Could not verify and add that song right now.' });
    }
  });

  app.post('/api/host/network', requireHost, (req, res) => {
    const { url } = req.body || {};
    lanInterfaces = detectLanInterfaces(server.address()?.port || PORT || 3000);
    if (typeof url !== 'string' || !isValidHttpUrl(url)) {
      return res.status(400).json({ ok: false, error: 'Enter a valid http:// or https:// URL.' });
    }
    selectedJoinBaseUrl = url.trim().replace(/\/+$/, '');
    broadcastState();
    return res.json({ ok: true, ...getHostJoinPayload(), interfaces: lanInterfaces });
  });

  app.post('/api/host/start', requireHost, (_req, res) => {
    const nowPlaying = store.startParty();
    broadcastState();
    return res.json({ ok: true, nowPlaying, state: buildSnapshot({ isHost: true }) });
  });

  app.post('/api/host/verify-pin', requireHost, requireHostPin, (_req, res) => {
    return res.json({ ok: true });
  });

  app.post('/api/host/skip', requireHost, requireHostPin, (_req, res) => {
    const resAdv = store.advanceTrack({ outcome: 'skipped', reason: 'Skipped by host' });
    playbackState = {
      videoId: resAdv.nowPlaying?.videoId || null,
      state: 'idle',
      currentTime: 0,
      duration: 0,
      muted: playbackState.muted,
      updatedAt: Date.now(),
    };
    broadcastState();
    if (resAdv.skipped) emitToast(`Skipped ${resAdv.skipped.title}`, 'info');
    return res.json({ ok: true, ...resAdv, state: buildSnapshot({ isHost: true }) });
  });

  app.post('/api/host/next', requireHost, (req, res) => {
    const { outcome, reason, blockCurrent, videoId } = req.body || {};
    const safeOutcome = ['played', 'skipped', 'unplayable'].includes(outcome) ? outcome : 'played';
    const resAdv = store.advanceTrack({
      outcome: safeOutcome,
      reason: typeof reason === 'string' ? reason : '',
      blockCurrent: Boolean(blockCurrent),
      expectedVideoId: isValidVideoId(videoId) ? videoId : null,
    });

    if (resAdv.changed) {
      playbackState = {
        videoId: resAdv.nowPlaying?.videoId || null,
        state: 'idle',
        currentTime: 0,
        duration: 0,
        muted: playbackState.muted,
        updatedAt: Date.now(),
      };
      broadcastState();
      if (resAdv.usedBackup && resAdv.nowPlaying) {
        emitToast(`First video failed — playing backup: ${resAdv.nowPlaying.title}`, 'warn');
      } else if (safeOutcome === 'unplayable' && resAdv.skipped) {
        emitToast(`Skipped unplayable track (${resAdv.skipped.title})`, 'warn');
      }
    }
    return res.json({ ok: true, ...resAdv, state: buildSnapshot({ isHost: true }) });
  });

  app.delete('/api/host/queue/:id', requireHost, requireHostPin, (req, res) => {
    const result = store.removeTrack(String(req.params.id || ''));
    if (!result.ok) return res.status(404).json(result);
    broadcastState();
    return res.json(result);
  });

  app.post('/api/host/clear', requireHost, requireHostPin, (_req, res) => {
    const result = store.clearQueue();
    broadcastState();
    emitToast('Host cleared the queue', 'info');
    return res.json(result);
  });

  app.post('/api/host/settings', requireHost, (req, res) => {
    const settings = store.updateSettings(req.body || {});
    broadcastState();
    return res.json({ ok: true, settings });
  });

  app.post('/api/host/new-party', requireHost, requireHostPin, (_req, res) => {
    store.newParty();
    playbackState = { videoId: null, state: 'idle', currentTime: 0, duration: 0, muted: false, updatedAt: Date.now() };
    broadcastState();
    emitToast('Started a fresh party queue', 'info');
    return res.json({ ok: true, state: buildSnapshot({ isHost: true }) });
  });

  io.on('connection', (socket) => {
    const auth = socket.handshake.auth || {};
    const isHost = auth.role === 'host' && timingSafeEqualStr(String(auth.hostToken || ''), HOST_KEY);
    const guestId = isHost ? 'host' : isValidGuestId(auth.guestId) ? auth.guestId : `anon_${socket.id.slice(0, 10)}`;

    connectedSockets.set(socket.id, {
      guestId,
      role: isHost ? 'host' : 'guest',
    });

    if (isHost && !activeHostSocketId) {
      activeHostSocketId = socket.id;
    }

    socket.emit('state:update', buildSnapshot({ guestId, isHost }));
    socket.emit('playback:state', playbackState);
    if (isHost) {
      emitHostRoles();
    }
    // Avoid sending a duplicate state:update to the newly joined socket
    broadcastState(socket.id);

    socket.on('host:claim-player', () => {
      if (!isHost) return;
      activeHostSocketId = socket.id;
      emitHostRoles();
    });

    socket.on('host:playback', (payload) => {
      if (!isHost || socket.id !== activeHostSocketId || !payload || typeof payload !== 'object') return;
      playbackState = {
        videoId: typeof payload.videoId === 'string' ? payload.videoId : null,
        state: ['idle', 'playing', 'paused', 'buffering', 'ended'].includes(payload.state)
          ? payload.state
          : 'idle',
        currentTime: Math.max(0, Number(payload.currentTime) || 0),
        duration: Math.max(0, Number(payload.duration) || 0),
        muted: Boolean(payload.muted),
        updatedAt: Date.now(),
      };
      socket.broadcast.emit('playback:state', playbackState);
    });

    socket.on('disconnect', () => {
      connectedSockets.delete(socket.id);
      if (socket.id === activeHostSocketId) {
        activeHostSocketId = null;
        for (const [sid, info] of connectedSockets.entries()) {
          if (info.role === 'host') {
            activeHostSocketId = sid;
            break;
          }
        }
        emitHostRoles();
      }
      broadcastState();
    });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint not found.' });
  });

  // Clean JSON error handler — never expose Express HTML stack traces
  app.use((err, req, res, next) => {
    if (!err) return next();
    if (res.headersSent) return next(err);
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'Request is too large.' });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ ok: false, error: 'Invalid JSON request.' });
    }
    console.error('[server] Request error:', err.message);
    return res.status(500).json({ ok: false, error: 'Something went wrong.' });
  });

  function start(listenPort = PORT) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        const activePort = typeof addr === 'object' && addr ? addr.port : listenPort;
        if (!PUBLIC_URL_ENV) {
          lanInterfaces = detectLanInterfaces(activePort);
          selectedJoinBaseUrl = lanInterfaces[0].url;
        }
        resolve({ port: activePort, lanInterfaces, joinBaseUrl: getBaseJoinUrl() });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(listenPort, '0.0.0.0');
    });
  }

  function close() {
    store.saveNow();
    return new Promise((resolve) => {
      io.close(() => {
        server.close(() => resolve());
      });
    });
  }

  return { app, server, io, store, youtube, start, close, HOST_KEY, HOST_PIN };
}

if (require.main === module) {
  let instance;
  try {
    instance = createPartyDjServer();
  } catch (err) {
    console.error('');
    console.error('  Could not start Party DJ:');
    console.error(`  ${err.message}`);
    console.error('');
    process.exit(1);
  }
  process.on('unhandledRejection', (err) => {
    console.error('[server] Unhandled promise rejection:', err);
  });
  process.on('SIGINT', async () => {
    await instance.close();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await instance.close();
    process.exit(0);
  });
  instance.start().then(({ port, lanInterfaces, joinBaseUrl }) => {
    console.log('');
    console.log('  Party DJ server is running');
    console.log(`  Laptop host screen : http://localhost:${port}`);
    console.log(`  Friends QR link    : ${joinBaseUrl} (one shared QR code)`);
    console.log(`  YouTube search mode: ${instance.youtube.getSearchMode()}`);
    if (!instance.youtube.apiKey) {
      console.warn('  WARNING: YOUTUBE_API_KEY is blank. Add your YouTube Data API v3 key in .env to enable song search.');
    }
    if (/^(1234|123456|0000|000000|(\d)\2+)$/.test(instance.HOST_PIN)) {
      console.warn('  WARNING: HOST_PIN looks easy to guess. Choose a less common PIN in .env before a real party.');
    }
    if (lanInterfaces.length > 1) {
      console.log('  Detected LAN IPs   :', lanInterfaces.map((i) => `${i.name}=${i.ip}`).join(', '));
    }
    console.log('');
  }).catch((err) => {
    console.error('');
    if (err && err.code === 'EADDRINUSE') {
      console.error('  Party DJ could not start because that port is already in use.');
      console.error('  It may already be running — close the other window or change PORT in .env.');
    } else {
      console.error(`  Could not start Party DJ: ${err.message}`);
    }
    console.error('');
    process.exit(1);
  });
}

module.exports = { createPartyDjServer };
