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
const { TokenManager, DEFAULT_ROTATE_MS, DEFAULT_TTL_MS } = require('./lib/tokenManager');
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
  const PUBLIC_URL_ENV =
    (options.publicUrl !== undefined
      ? options.publicUrl
      : process.env.PUBLIC_URL || process.env.PUBLIC_JOIN_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  const statePersistPath =
    options.statePersistPath !== undefined
      ? options.statePersistPath
      : path.join(__dirname, 'data', 'party-state.json');
  const tokenPersistPath =
    options.tokenPersistPath !== undefined
      ? options.tokenPersistPath
      : path.join(__dirname, 'data', 'qr-tokens.json');

  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: false },
    maxHttpBufferSize: 1e5,
  });

  const store = options.store || new QueueStore({ persistPath: statePersistPath });
  const tokens =
    options.tokens ||
    new TokenManager({
      rotateMs: options.tokenRotateMs || DEFAULT_ROTATE_MS,
      ttlMs: options.tokenTtlMs || DEFAULT_TTL_MS,
    });
  const youtube = options.youtube || new YouTubeService();

  if (tokenPersistPath && !options.tokens) {
    try {
      if (fs.existsSync(tokenPersistPath)) {
        tokens.importState(JSON.parse(fs.readFileSync(tokenPersistPath, 'utf8')));
      }
    } catch (err) {
      console.warn('[tokens] Could not restore tokens:', err.message);
    }
  }

  let tokenSaveTimer = null;
  function saveTokensNow() {
    if (!tokenPersistPath) return;
    try {
      fs.mkdirSync(path.dirname(tokenPersistPath), { recursive: true });
      const tmp = `${tokenPersistPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(tokens.exportState()), 'utf8');
      fs.renameSync(tmp, tokenPersistPath);
    } catch (err) {
      console.warn('[tokens] Could not save tokens:', err.message);
    }
  }
  function scheduleTokenSave() {
    if (!tokenPersistPath) return;
    if (tokenSaveTimer) clearTimeout(tokenSaveTimer);
    tokenSaveTimer = setTimeout(saveTokensNow, 150);
  }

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
    const cur = tokens.getCurrent();
    if (cur.rotated) saveTokensNow();
    const baseJoin = getBaseJoinUrl();
    return {
      joinUrl: `${baseJoin}?t=${encodeURIComponent(cur.token)}`,
      joinDisplayUrl: baseJoin,
      qrRotateAt: cur.rotateAt,
      qrExpiresAt: cur.expiresAt,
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
      // Never leak active QR tokens to non-host clients
      joinUrl: isHost ? hostQr.joinUrl : '',
      interfaces: isHost ? lanInterfaces : [],
    });
    if (isHost) {
      base.joinDisplayUrl = hostQr.joinDisplayUrl;
      base.qrRotateAt = hostQr.qrRotateAt;
      base.qrExpiresAt = hostQr.qrExpiresAt;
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

  function emitHostQr() {
    const payload = getHostJoinPayload();
    for (const [socketId, info] of connectedSockets.entries()) {
      if (info.role === 'host') {
        io.to(socketId).emit('host:qr', payload);
      }
    }
  }

  const qrRotateInterval = setInterval(() => {
    const prev = tokens.currentToken;
    const cur = tokens.getCurrent();
    if (cur.rotated || cur.token !== prev) {
      saveTokensNow();
      emitHostQr();
    }
  }, 1000);
  if (typeof qrRotateInterval.unref === 'function') qrRotateInterval.unref();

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

  function isHttpsRequest(req) {
    if (req.secure) return true;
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
    if (PUBLIC_URL_ENV) return;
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
  function checkPinRateLimit(ip) {
    const now = Date.now();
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
    const a = Buffer.from(candidate.trim(), 'utf8');
    const b = Buffer.from(HOST_PIN, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
  function requireHostPin(req, res, next) {
    const ip = req.ip || 'local';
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
    return next();
  }

  function tokenErrorMessage(reason) {
    if (reason === 'used') return 'Scan the new QR code to add another';
    if (reason === 'expired') return 'This QR code expired. Scan the new QR code on the host screen.';
    return 'Scan the QR code on the host screen to add a song.';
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

  app.get('/api/token-status', (req, res) => {
    const rawToken = typeof req.query.t === 'string' ? req.query.t : '';
    const rawGuestId = req.get('x-guest-id') || req.query.guestId || '';
    const guestId = isValidGuestId(rawGuestId) ? rawGuestId : null;
    const status = tokens.check(rawToken, guestId);
    return res.json({
      ...status,
      message: status.valid && !status.used ? null : tokenErrorMessage(status.reason),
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

  app.get('/api/search', async (req, res) => {
    const rawQ = typeof req.query.q === 'string' ? req.query.q : '';
    const v = validateRawQuery(rawQ);
    if (!v.ok) {
      return res.status(rawQ.trim().length > MAX_QUERY_LEN ? 400 : 200).json(
        rawQ.trim().length > MAX_QUERY_LEN
          ? { ok: false, error: v.error }
          : { query: '', source: youtube.getSearchMode(), results: [] }
      );
    }
    if (!allowSearch(req.get('x-guest-id') || req.ip || 'anon')) {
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
    const { query: rawQuery, guestId, token: rawToken, requestId } = req.body || {};

    const validGuestId = isHost ? 'host' : isValidGuestId(guestId) ? guestId : null;
    if (!validGuestId) {
      return res.status(400).json({ ok: false, error: 'Missing phone session. Reload the page and try again.' });
    }

    // If a phone retries the same requestId after a dropped Wi-Fi response,
    // return the original success WITHOUT adding the song twice or failing on the used token.
    const replayed = getIdempotentReply(validGuestId, requestId);
    if (replayed) {
      return res.status(replayed.status).json({
        ...replayed.body,
        replayed: true,
        state: buildSnapshot({ guestId: validGuestId, isHost }),
      });
    }

    const cleanToken = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!isHost) {
      const tokCheck = tokens.check(cleanToken, validGuestId);
      if (!tokCheck.valid) {
        return res.status(403).json({
          ok: false,
          code: tokCheck.reason === 'missing' ? 'token_missing' : 'token_expired',
          locked: true,
          error: tokenErrorMessage(tokCheck.reason),
        });
      }
      if (tokCheck.used) {
        return res.status(403).json({
          ok: false,
          code: 'token_used',
          locked: true,
          error: tokenErrorMessage('used'),
        });
      }
    }

    const v = validateRawQuery(rawQuery);
    if (!v.ok) {
      return res.status(400).json({ ok: false, code: 'bad_query', error: v.error });
    }
    if (!allowSearch(validGuestId)) {
      return res.status(429).json({ ok: false, error: 'Please wait a moment before searching again.' });
    }
    if (!isHost && store.state.settings.queuePaused) {
      return res.status(423).json({ ok: false, code: 'queue_paused', error: 'The host has paused new song requests.' });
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

      // Synchronous critical section: re-check token, enqueue atomically, consume token ONLY on success
      if (!isHost) {
        const recheck = tokens.check(cleanToken, validGuestId);
        if (!recheck.valid) {
          return res.status(403).json({
            ok: false,
            code: recheck.reason === 'missing' ? 'token_missing' : 'token_expired',
            locked: true,
            error: tokenErrorMessage(recheck.reason),
          });
        }
        if (recheck.used) {
          return res.status(403).json({
            ok: false,
            code: 'token_used',
            locked: true,
            error: tokenErrorMessage('used'),
          });
        }
      }

      const result = store.addTrack(chosen, {
        guestId: validGuestId,
        backups: backupPool,
        bypassLimits: isHost,
      });

      if (!result.ok) {
        return res.status(result.status || 400).json(result);
      }

      if (!isHost) {
        tokens.markUsed(cleanToken, validGuestId);
        saveTokensNow();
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
        locked: !isHost,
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

  app.post('/api/queue', async (req, res) => {
    const { videoId, guestId, backups, token: rawToken, requestId } = req.body || {};
    if (!isValidVideoId(videoId)) {
      return res.status(400).json({ ok: false, error: 'Invalid YouTube video ID.' });
    }

    const isHost = isAuthorizedHostRequest(req);
    const validGuestId = isHost ? 'host' : isValidGuestId(guestId) ? guestId : null;
    if (!validGuestId) {
      return res.status(400).json({ ok: false, error: 'Missing phone session. Reload the page and try again.' });
    }

    const replayed = getIdempotentReply(validGuestId, requestId);
    if (replayed) {
      return res.status(replayed.status).json({
        ...replayed.body,
        replayed: true,
        state: buildSnapshot({ guestId: validGuestId, isHost }),
      });
    }

    const cleanToken = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!isHost) {
      const tokCheck = tokens.check(cleanToken, validGuestId);
      if (!tokCheck.valid) {
        return res.status(403).json({
          ok: false,
          code: tokCheck.reason === 'missing' ? 'token_missing' : 'token_expired',
          locked: true,
          error: tokenErrorMessage(tokCheck.reason),
        });
      }
      if (tokCheck.used) {
        return res.status(403).json({
          ok: false,
          code: 'token_used',
          locked: true,
          error: tokenErrorMessage('used'),
        });
      }
    }

    try {
      const video = await youtube.getVerifiedVideo(videoId);
      if (!video) {
        return res.status(422).json({
          ok: false,
          code: 'unplayable',
          error: 'This video is unavailable or cannot be embedded.',
        });
      }

      if (!isHost) {
        const recheck = tokens.check(cleanToken, validGuestId);
        if (!recheck.valid || recheck.used) {
          return res.status(403).json({
            ok: false,
            code: recheck.used ? 'token_used' : 'token_expired',
            locked: true,
            error: tokenErrorMessage(recheck.used ? 'used' : recheck.reason),
          });
        }
      }

      const result = store.addTrack(video, {
        guestId: validGuestId,
        backups: Array.isArray(backups) ? backups : [],
        bypassLimits: isHost,
      });

      if (!result.ok) {
        return res.status(result.status || 400).json(result);
      }

      if (!isHost) {
        tokens.markUsed(cleanToken, validGuestId);
        saveTokensNow();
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
        locked: !isHost,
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
    emitHostQr();
    broadcastState();
    return res.json({ ok: true, ...getHostJoinPayload(), interfaces: lanInterfaces });
  });

  app.post('/api/host/rotate-qr', requireHost, (_req, res) => {
    tokens.rotate();
    saveTokensNow();
    const payload = getHostJoinPayload();
    emitHostQr();
    return res.json({ ok: true, ...payload });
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
    tokens.reset();
    saveTokensNow();
    playbackState = { videoId: null, state: 'idle', currentTime: 0, duration: 0, muted: false, updatedAt: Date.now() };
    emitHostQr();
    broadcastState();
    emitToast('Started a fresh party queue', 'info');
    return res.json({ ok: true, state: buildSnapshot({ isHost: true }) });
  });

  io.on('connection', (socket) => {
    const auth = socket.handshake.auth || {};
    const isHost = auth.role === 'host' && auth.hostToken === HOST_KEY;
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
      socket.emit('host:qr', getHostJoinPayload());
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

  function start(listenPort = PORT) {
    return new Promise((resolve) => {
      server.listen(listenPort, '0.0.0.0', () => {
        const addr = server.address();
        const activePort = typeof addr === 'object' && addr ? addr.port : listenPort;
        if (!PUBLIC_URL_ENV) {
          lanInterfaces = detectLanInterfaces(activePort);
          selectedJoinBaseUrl = lanInterfaces[0].url;
        }
        resolve({ port: activePort, lanInterfaces, joinBaseUrl: getBaseJoinUrl() });
      });
    });
  }

  function close() {
    clearInterval(qrRotateInterval);
    clearTimeout(tokenSaveTimer);
    store.saveNow();
    saveTokensNow();
    return new Promise((resolve) => {
      io.close(() => {
        server.close(() => resolve());
      });
    });
  }

  return { app, server, io, store, tokens, youtube, start, close, HOST_KEY, HOST_PIN };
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
    console.log(`  Friends QR base URL: ${joinBaseUrl} (rotating 60s tokens)`);
    console.log(`  YouTube search mode: ${instance.youtube.getSearchMode()}`);
    if (!instance.youtube.apiKey) {
      console.warn('  WARNING: YOUTUBE_API_KEY is blank. Add your YouTube Data API v3 key in .env to enable song search.');
    }
    if (lanInterfaces.length > 1) {
      console.log('  Detected LAN IPs   :', lanInterfaces.map((i) => `${i.name}=${i.ip}`).join(', '));
    }
    console.log('');
  });
}

module.exports = { createPartyDjServer };
