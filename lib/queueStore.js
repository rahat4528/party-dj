'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeText, isValidVideoId, checkTrackEligibility } = require('./validators');

const SETTINGS_VERSION = 2;

const DEFAULT_SETTINGS = {
  settingsVersion: SETTINGS_VERSION,
  partyName: 'Party DJ',
  maxDurationSec: 480, // 8 minutes
  maxQueuePerGuest: 5, // max 5 waiting per phone
  maxQueuePerIp: 15, // anti-flood ceiling per IP (allows multiple friends on one Wi-Fi NAT)
  requestCooldownMs: 30_000, // 30-second gap between requests per phone
  blockRecentCount: 0,
  queuePaused: false,
};

function sanitizeBackupList(backups, primaryVideoId, maxDurationSec = 480) {
  if (!Array.isArray(backups)) return [];
  const seen = new Set([primaryVideoId]);
  const out = [];
  for (const b of backups) {
    if (!b || !isValidVideoId(b.videoId) || seen.has(b.videoId)) continue;
    if (b.isLive || b.embeddable === false) continue;
    const dur = Math.max(0, Math.round(Number(b.durationSec) || 0));
    if (dur > 0 && dur < 15) continue;
    if (maxDurationSec > 0 && dur > maxDurationSec) continue;
    seen.add(b.videoId);
    out.push({
      videoId: b.videoId,
      title: sanitizeText(b.title, 160) || 'Untitled Track',
      author: sanitizeText(b.author, 100) || 'YouTube',
      durationSec: dur,
      // Always rebuild thumbnail URL from validated videoId — never trust external URLs
      thumbnail: `https://i.ytimg.com/vi/${b.videoId}/hqdefault.jpg`,
      source: 'youtube-api',
    });
    if (out.length >= 5) break;
  }
  return out;
}

class QueueStore {
  constructor(options = {}) {
    this.persistPath = options.persistPath || null;
    this.saveTimer = null;
    this.guestLastRequestAt = new Map();
    this.partyCode = this._generatePartyCode();
    this.seq = 0;

    this.state = this._createInitialState();
    this._load();
  }

  _generatePartyCode() {
    return crypto.randomBytes(3).toString('hex').toUpperCase();
  }

  _createInitialState() {
    return {
      partyCode: this.partyCode || this._generatePartyCode(),
      partyStarted: false,
      startedAt: null,
      nowPlaying: null,
      queue: [],
      history: [],
      blockedVideoIds: [],
      settings: { ...DEFAULT_SETTINGS },
      activity: [],
      revision: 1,
    };
  }

  _load() {
    if (!this.persistPath) return;
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      const rawSettings = raw.settings || {};
      const loadedVersion = Number(rawSettings.settingsVersion) || 1;
      const loadedSettings = { ...DEFAULT_SETTINGS, ...rawSettings };
      let migratedSettings = false;

      // One-time upgrade from pre-v2 saved state files: promote untouched old defaults
      // without overriding intentional custom host settings.
      if (loadedVersion < SETTINGS_VERSION) {
        if (loadedSettings.maxQueuePerGuest === 3) {
          loadedSettings.maxQueuePerGuest = DEFAULT_SETTINGS.maxQueuePerGuest;
          migratedSettings = true;
        }
        if (loadedSettings.maxQueuePerIp === 12) {
          loadedSettings.maxQueuePerIp = DEFAULT_SETTINGS.maxQueuePerIp;
          migratedSettings = true;
        }
        if (loadedSettings.requestCooldownMs === 0) {
          loadedSettings.requestCooldownMs = DEFAULT_SETTINGS.requestCooldownMs;
          migratedSettings = true;
        }
        loadedSettings.settingsVersion = SETTINGS_VERSION;
        if (migratedSettings) {
          console.log(
            '[queueStore] Upgraded saved settings to v2 defaults (max 5 waiting/phone, 15/network, 30s cooldown).'
          );
        }
      }

      const isUnverifiedLegacyTrack = (t) =>
        !t ||
        !isValidVideoId(t.videoId) ||
        t.isLive === true ||
        t.verifiedSource === 'oembed' ||
        !(Number(t.durationSec) > 0);

      let loadedQueue = Array.isArray(raw.queue) ? raw.queue : [];
      let loadedNowPlaying = raw.nowPlaying || null;
      let droppedUnverified = 0;

      if (loadedVersion < SETTINGS_VERSION) {
        if (loadedNowPlaying && isUnverifiedLegacyTrack(loadedNowPlaying)) {
          loadedNowPlaying = null;
          droppedUnverified += 1;
        }
        const beforeLen = loadedQueue.length;
        loadedQueue = loadedQueue.filter((t) => !isUnverifiedLegacyTrack(t));
        droppedUnverified += beforeLen - loadedQueue.length;
        if (droppedUnverified > 0) {
          console.warn(
            `[queueStore] Removed ${droppedUnverified} unverified legacy track(s) (missing duration/live check) on upgrade.`
          );
        }
      }

      this.state = {
        ...this._createInitialState(),
        ...raw,
        // Require a fresh Start Party user gesture on reload so autoplay unlocks reliably
        partyStarted: false,
        nowPlaying: loadedNowPlaying,
        settings: loadedSettings,
        queue: loadedQueue,
        history: Array.isArray(raw.history) ? raw.history.slice(0, 60) : [],
        blockedVideoIds: Array.isArray(raw.blockedVideoIds) ? raw.blockedVideoIds.slice(0, 100) : [],
        activity: Array.isArray(raw.activity) ? raw.activity.slice(0, 30) : [],
      };
      this.partyCode = this.state.partyCode;
      this.seq = this.state.queue.reduce((max, t) => Math.max(max, Number(t.addedSeq) || 0), 0);
      if (migratedSettings || droppedUnverified > 0) {
        this.saveNow();
      }
    } catch (err) {
      console.warn('[queueStore] Could not load persisted state, starting fresh:', err.message);
    }
  }

  _scheduleSave() {
    if (!this.persistPath) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 200);
  }

  saveNow() {
    if (!this.persistPath) return;
    try {
      const dir = path.dirname(this.persistPath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.persistPath);
    } catch (err) {
      console.warn('[queueStore] Could not save state:', err.message);
    }
  }

  _pushActivity(type, message) {
    this.state.activity.unshift({
      id: crypto.randomUUID().slice(0, 8),
      type,
      message: sanitizeText(message, 160),
      at: Date.now(),
    });
    if (this.state.activity.length > 25) {
      this.state.activity.length = 25;
    }
  }

  _bump() {
    this.state.revision += 1;
    if (this.persistPath) {
      this.saveNow();
    }
  }

  startParty() {
    this.state.partyStarted = true;
    if (!this.state.startedAt) {
      this.state.startedAt = Date.now();
    }
    if (!this.state.nowPlaying && this.state.queue.length > 0) {
      this._promoteNextToNowPlaying('started');
    } else {
      this._pushActivity('party', 'Party playback started');
      this._bump();
    }
    return this.state.nowPlaying;
  }

  /**
   * Pre-check fair-play limits BEFORE calling the YouTube Data API so blocked
   * requests never burn search quota.
   */
  checkRequestLimits({ guestId, clientIp = null, bypassLimits = false } = {}) {
    if (this.state.settings.queuePaused && !bypassLimits) {
      return { ok: false, status: 423, code: 'queue_paused', error: 'The host has paused new song requests.' };
    }
    if (bypassLimits) return { ok: true };

    const gid = guestId || 'host';
    const ipKey = typeof clientIp === 'string' && clientIp.trim() ? clientIp.trim() : null;

    if (this.state.settings.requestCooldownMs > 0) {
      const now = Date.now();
      const last = this.guestLastRequestAt.get(gid) || 0;
      const waitMs = this.state.settings.requestCooldownMs - (now - last);
      if (waitMs > 0) {
        const waitSec = Math.ceil(waitMs / 1000);
        return {
          ok: false,
          status: 429,
          code: 'cooldown',
          error: `Please wait ${waitSec}s before adding another song.`,
        };
      }
    }

    const activeByGuest = this.state.queue.filter((item) => item.addedByGuestId === gid).length;
    if (this.state.settings.maxQueuePerGuest > 0 && activeByGuest >= this.state.settings.maxQueuePerGuest) {
      return {
        ok: false,
        status: 429,
        code: 'guest_limit',
        error: `You already have ${activeByGuest} songs waiting. Wait until one plays or is skipped before adding another.`,
      };
    }

    if (ipKey && this.state.settings.maxQueuePerIp > 0) {
      const activeByIp = this.state.queue.filter((item) => item.addedByIp === ipKey).length;
      if (activeByIp >= this.state.settings.maxQueuePerIp) {
        return {
          ok: false,
          status: 429,
          code: 'ip_limit',
          error: 'Too many songs waiting from this network right now.',
        };
      }
    }

    return { ok: true };
  }

  /**
   * Synchronous FIFO enqueue (runs in one event-loop turn so concurrent requests
   * are strictly serialized: none lost, no two songs start together).
   */
  addTrack(video, { guestId, clientIp = null, backups = [], bypassLimits = false } = {}) {
    const limitCheck = this.checkRequestLimits({ guestId, clientIp, bypassLimits });
    if (!limitCheck.ok) return limitCheck;

    const gid = guestId || 'host';
    const ipKey = typeof clientIp === 'string' && clientIp.trim() ? clientIp.trim() : null;

    const eligibility = checkTrackEligibility(video, this.state, this.state.settings);
    if (!eligibility.allowed) {
      const msg =
        eligibility.status === 'already_queued' || eligibility.status === 'now_playing'
          ? 'Already in the queue'
          : eligibility.reason;
      return { ok: false, status: 409, code: eligibility.status, error: msg };
    }

    const entry = {
      id: crypto.randomUUID().slice(0, 10),
      videoId: video.videoId,
      title: sanitizeText(video.title, 160) || 'Untitled Track',
      author: sanitizeText(video.author, 100) || 'YouTube',
      durationSec: Math.max(0, Math.round(Number(video.durationSec) || 0)),
      thumbnail: `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
      addedByGuestId: gid,
      addedByIp: ipKey,
      addedAt: Date.now(),
      addedSeq: (this.seq += 1),
      backups: sanitizeBackupList(backups, video.videoId, this.state.settings.maxDurationSec),
      verifiedSource: video.source || 'youtube-api',
    };

    if (!bypassLimits) {
      this.guestLastRequestAt.set(gid, Date.now());
    }

    // If nothing is currently playing and Start Party was pressed, start immediately.
    if (!this.state.nowPlaying && this.state.partyStarted) {
      this.state.nowPlaying = { ...entry, startedAt: Date.now() };
      this._pushActivity('play', `Now playing: ${entry.title}`);
      this._bump();
      return { ok: true, track: entry, position: 0, startedImmediately: true };
    }

    this.state.queue.push(entry);
    const position = this.state.queue.length;
    this._pushActivity('add', `Added #${position}: ${entry.title}`);
    this._bump();
    return { ok: true, track: entry, position, startedImmediately: false };
  }

  _promoteNextToNowPlaying(activityPrefix) {
    const next = this.state.queue.shift() || null;
    if (next) {
      this.state.nowPlaying = { ...next, startedAt: Date.now() };
      this._pushActivity('play', `Now playing: ${next.title} (${activityPrefix})`);
    } else {
      this.state.nowPlaying = null;
      this._pushActivity('idle', 'Queue is empty — waiting for the next song');
    }
    this._bump();
    return this.state.nowPlaying;
  }

  /**
   * Advances playback after song end, host skip, or unplayable error.
   * When outcome === 'unplayable', automatically tries the next backup candidate
   * from the SAME search before moving to the next queued song.
   */
  advanceTrack({ outcome = 'played', reason = '', blockCurrent = false, expectedVideoId = null } = {}) {
    const current = this.state.nowPlaying;
    if (expectedVideoId && (!current || current.videoId !== expectedVideoId)) {
      return { changed: false, usedBackup: false, nowPlaying: current, skipped: null };
    }

    if (current && blockCurrent && !this.state.blockedVideoIds.includes(current.videoId)) {
      this.state.blockedVideoIds.unshift(current.videoId);
      if (this.state.blockedVideoIds.length > 100) {
        this.state.blockedVideoIds.length = 100;
      }
    }

    // If the video failed to play, try the next unblocked backup result from the SAME search first
    if (current && outcome === 'unplayable' && Array.isArray(current.backups) && current.backups.length > 0) {
      const remaining = [...current.backups];
      while (remaining.length > 0) {
        const candidate = remaining.shift();
        const blocked = this.state.blockedVideoIds.includes(candidate.videoId);
        const alreadyQueued = this.state.queue.some((q) => q.videoId === candidate.videoId);
        if (blocked || alreadyQueued) continue;

        this._recordHistory(current, 'fallback', reason || 'Tried next search match');
        this.state.nowPlaying = {
          ...current,
          videoId: candidate.videoId,
          title: candidate.title,
          author: candidate.author,
          durationSec: candidate.durationSec,
          thumbnail: candidate.thumbnail,
          verifiedSource: candidate.source || current.verifiedSource,
          backups: remaining,
          startedAt: Date.now(),
        };
        this._pushActivity('play', `Trying backup match: ${candidate.title}`);
        this._bump();
        return {
          changed: true,
          usedBackup: true,
          nowPlaying: this.state.nowPlaying,
          skipped: current,
        };
      }
    }

    if (current) {
      this._recordHistory(current, outcome, reason);
    }

    const next = this._promoteNextToNowPlaying(
      outcome === 'unplayable' ? 'skipped unplayable track' : outcome === 'skipped' ? 'skipped by host' : 'next in queue'
    );
    return { changed: true, usedBackup: false, nowPlaying: next, skipped: current };
  }

  _recordHistory(track, outcome, reason) {
    this.state.history.unshift({
      id: track.id,
      videoId: track.videoId,
      title: track.title,
      author: track.author,
      durationSec: track.durationSec,
      thumbnail: track.thumbnail,
      outcome,
      reason: sanitizeText(reason, 120),
      finishedAt: Date.now(),
    });
    if (this.state.history.length > 60) {
      this.state.history.length = 60;
    }
  }

  removeTrack(trackId) {
    const idx = this.state.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return { ok: false, error: 'Song not found in queue.' };
    const [removed] = this.state.queue.splice(idx, 1);
    this._pushActivity('remove', `Host removed ${removed.title}`);
    this._bump();
    return { ok: true, removed };
  }

  clearQueue() {
    const count = this.state.queue.length;
    this.state.queue = [];
    this._pushActivity('clear', `Host cleared ${count} queued song${count === 1 ? '' : 's'}`);
    this._bump();
    return { ok: true, cleared: count };
  }

  updateSettings(patch = {}) {
    if (typeof patch.partyName === 'string') {
      const name = sanitizeText(patch.partyName, 40);
      if (name) this.state.settings.partyName = name;
    }
    if (patch.maxDurationSec !== undefined) {
      const val = Math.round(Number(patch.maxDurationSec));
      if (Number.isFinite(val) && (val === 0 || (val >= 60 && val <= 1800))) {
        this.state.settings.maxDurationSec = val;
      }
    }
    if (patch.maxQueuePerGuest !== undefined) {
      const val = Math.round(Number(patch.maxQueuePerGuest));
      if (Number.isFinite(val) && val >= 0 && val <= 30) {
        this.state.settings.maxQueuePerGuest = val;
      }
    }
    if (patch.requestCooldownMs !== undefined) {
      const val = Math.round(Number(patch.requestCooldownMs));
      if (Number.isFinite(val) && val >= 0 && val <= 120000) {
        this.state.settings.requestCooldownMs = val;
      }
    }
    if (patch.blockRecentCount !== undefined) {
      const val = Math.round(Number(patch.blockRecentCount));
      if (Number.isFinite(val) && val >= 0 && val <= 30) {
        this.state.settings.blockRecentCount = val;
      }
    }
    if (typeof patch.queuePaused === 'boolean') {
      this.state.settings.queuePaused = patch.queuePaused;
      this._pushActivity('settings', patch.queuePaused ? 'Host paused new requests' : 'Requests are open again');
    }
    this._bump();
    return this.state.settings;
  }

  newParty() {
    this.partyCode = this._generatePartyCode();
    this.guestLastRequestAt.clear();
    const keepName = this.state.settings.partyName;
    const keepMaxDur = this.state.settings.maxDurationSec;
    const keepCooldown = this.state.settings.requestCooldownMs;
    const keepPerGuest = this.state.settings.maxQueuePerGuest;
    const keepPerIp = this.state.settings.maxQueuePerIp;
    const keepPaused = this.state.settings.queuePaused;
    this.state = this._createInitialState();
    this.state.settings.partyName = keepName;
    this.state.settings.maxDurationSec = keepMaxDur;
    this.state.settings.requestCooldownMs = keepCooldown;
    this.state.settings.maxQueuePerGuest = keepPerGuest;
    this.state.settings.maxQueuePerIp = keepPerIp;
    this.state.settings.queuePaused = keepPaused;
    this._pushActivity('party', 'Started a fresh party queue');
    this._bump();
    return this.state;
  }

  getEligibilityState() {
    return this.state;
  }

  /**
   * Clean public snapshot: NO voting fields, NO nicknames, NO leaked guest IDs.
   */
  toPublicSnapshot({ guestId = null, connectedGuests = 0, searchMode = 'youtube-api', joinUrl = '', interfaces = [] } = {}) {
    const sanitizeTrack = (t, index) => ({
      id: t.id,
      position: index + 1,
      videoId: t.videoId,
      title: t.title,
      author: t.author,
      durationSec: t.durationSec,
      thumbnail: t.thumbnail,
      addedAt: t.addedAt,
      isMine: Boolean(guestId && t.addedByGuestId === guestId),
      backupCount: Array.isArray(t.backups) ? t.backups.length : 0,
      verifiedSource: t.verifiedSource,
    });

    const totalQueuedSec = this.state.queue.reduce((sum, t) => sum + (t.durationSec || 0), 0);

    return {
      partyCode: this.state.partyCode,
      partyStarted: this.state.partyStarted,
      revision: this.state.revision,
      connectedGuests,
      searchMode,
      joinUrl,
      interfaces,
      totalQueuedSec,
      settings: { ...this.state.settings },
      nowPlaying: this.state.nowPlaying
        ? {
            id: this.state.nowPlaying.id,
            videoId: this.state.nowPlaying.videoId,
            title: this.state.nowPlaying.title,
            author: this.state.nowPlaying.author,
            durationSec: this.state.nowPlaying.durationSec,
            thumbnail: this.state.nowPlaying.thumbnail,
            isMine: Boolean(guestId && this.state.nowPlaying.addedByGuestId === guestId),
            backupCount: Array.isArray(this.state.nowPlaying.backups) ? this.state.nowPlaying.backups.length : 0,
            startedAt: this.state.nowPlaying.startedAt,
          }
        : null,
      queue: this.state.queue.map(sanitizeTrack),
      history: this.state.history.slice(0, 25),
      activity: this.state.activity.slice(0, 12),
    };
  }
}

module.exports = { QueueStore, DEFAULT_SETTINGS };
