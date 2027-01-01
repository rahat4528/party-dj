'use strict';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const GUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function sanitizeText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function sanitizeQuery(value) {
  return sanitizeText(value, 140).replace(/\s+/g, ' ');
}

function isValidVideoId(videoId) {
  return typeof videoId === 'string' && VIDEO_ID_RE.test(videoId);
}

function isValidGuestId(guestId) {
  return typeof guestId === 'string' && GUEST_ID_RE.test(guestId);
}

/**
 * Extracts an 11-character YouTube video ID from common YouTube URL formats,
 * or returns null if the input is a normal search phrase.
 */
function extractYouTubeVideoId(input) {
  const trimmed = sanitizeText(input, 300);
  if (!trimmed) return null;

  if (VIDEO_ID_RE.test(trimmed)) return trimmed;

  try {
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const u = new URL(candidate);
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();

    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      return isValidVideoId(id) ? id : null;
    }

    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const vParam = u.searchParams.get('v');
      if (isValidVideoId(vParam)) return vParam;

      const pathMatch = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
      if (pathMatch && isValidVideoId(pathMatch[1])) return pathMatch[1];
    }
  } catch {
    return null;
  }

  return null;
}

function parseIsoDurationToSeconds(iso) {
  if (typeof iso !== 'string') return 0;
  const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  const hours = Number(m[1] || 0);
  const mins = Number(m[2] || 0);
  const secs = Number(m[3] || 0);
  return hours * 3600 + mins * 60 + secs;
}

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Checks whether a candidate YouTube track may enter the shared queue.
 */
function checkTrackEligibility(video, state, settings) {
  if (!video || !isValidVideoId(video.videoId)) {
    return { allowed: false, status: 'invalid', reason: 'Invalid YouTube video ID.' };
  }

  if (state.blockedVideoIds && state.blockedVideoIds.includes(video.videoId)) {
    return { allowed: false, status: 'unplayable', reason: 'This video failed to play earlier.' };
  }

  if (video.embeddable === false) {
    return { allowed: false, status: 'unplayable', reason: 'Uploader disabled playback outside YouTube.' };
  }

  if (video.isLive) {
    return { allowed: false, status: 'live_stream', reason: 'Live streams cannot be queued.' };
  }

  if (video.durationSec > 0 && video.durationSec < 15) {
    return { allowed: false, status: 'too_short', reason: 'Clip is shorter than 15 seconds.' };
  }

  if (settings.maxDurationSec > 0 && video.durationSec > settings.maxDurationSec) {
    return {
      allowed: false,
      status: 'too_long',
      reason: `Longer than the ${formatDuration(settings.maxDurationSec)} song limit.`,
    };
  }

  if (state.nowPlaying && state.nowPlaying.videoId === video.videoId) {
    return { allowed: false, status: 'now_playing', reason: 'Already in the queue' };
  }

  if (Array.isArray(state.queue) && state.queue.some((item) => item.videoId === video.videoId)) {
    return { allowed: false, status: 'already_queued', reason: 'Already in the queue' };
  }

  if (settings.blockRecentCount > 0 && Array.isArray(state.history)) {
    const recent = state.history.slice(0, settings.blockRecentCount);
    if (recent.some((item) => item.videoId === video.videoId && item.outcome === 'played')) {
      return {
        allowed: false,
        status: 'recently_played',
        reason: `Already played in the last ${settings.blockRecentCount} songs.`,
      };
    }
  }

  return { allowed: true, status: 'ready', reason: null };
}

module.exports = {
  sanitizeText,
  sanitizeQuery,
  isValidVideoId,
  isValidGuestId,
  extractYouTubeVideoId,
  parseIsoDurationToSeconds,
  formatDuration,
  checkTrackEligibility,
};
