'use strict';

const yts = require('yt-search');
const {
  sanitizeQuery,
  extractYouTubeVideoId,
  parseIsoDurationToSeconds,
  checkTrackEligibility,
} = require('./validators');

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const OEMBED_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 120;

class YouTubeServiceError extends Error {
  constructor(message, code, status = 502) {
    super(message);
    this.name = 'YouTubeServiceError';
    this.code = code;
    this.status = status;
  }
}

class YouTubeService {
  constructor(options = {}) {
    this.apiKey = (options.apiKey !== undefined ? options.apiKey : process.env.YOUTUBE_API_KEY || '').trim();
    this.fetchImpl = options.fetchImpl || global.fetch;
    this.fallbackSearchImpl =
      options.fallbackSearchImpl || ((query) => yts({ query, pageStart: 1, pageEnd: 1 }));
    this.fallbackLookupImpl =
      options.fallbackLookupImpl || ((videoId) => yts({ videoId }));
    this.searchCache = new Map();
    this.videoCache = new Map();
    this.oembedCache = new Map();
    this.apiCooldownUntil = 0;
    this.lastApiNotice = null;
    this.allowFallbackWhenKeySet = options.allowFallbackWhenKeySet !== false;
  }

  getSearchMode() {
    if (this.apiKey && Date.now() >= this.apiCooldownUntil) {
      return 'youtube-api';
    }
    return this.apiKey && !this.allowFallbackWhenKeySet ? 'youtube-api-unavailable' : 'yt-search';
  }

  getApiNotice() {
    if (this.apiKey && Date.now() < this.apiCooldownUntil && this.lastApiNotice) {
      return this.lastApiNotice;
    }
    return null;
  }

  _setBounded(map, key, value) {
    if (map.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, { value, at: Date.now() });
  }

  _getFresh(map, key, ttlMs) {
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > ttlMs) {
      map.delete(key);
      return null;
    }
    return entry.value;
  }

  async _fetchJson(url, timeoutMs = 5000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  _classifyApiError(status, bodyText = '') {
    const lower = String(bodyText || '').toLowerCase();
    if (status === 400 || lower.includes('api_key_invalid') || lower.includes('keyinvalid')) {
      return new YouTubeServiceError(
        'YouTube API key looks invalid — check YOUTUBE_API_KEY in .env.',
        'invalid_api_key',
        502
      );
    }
    if (
      status === 429 ||
      lower.includes('quotaexceeded') ||
      lower.includes('dailylimitexceeded') ||
      lower.includes('ratelimitexceeded')
    ) {
      return new YouTubeServiceError(
        'YouTube search limit reached for today — the queue keeps playing.',
        'quota_exceeded',
        429
      );
    }
    if (status === 403) {
      return new YouTubeServiceError(
        'YouTube API access was denied — check API key restrictions or quota.',
        'api_forbidden',
        502
      );
    }
    return new YouTubeServiceError(
      'YouTube search is unavailable right now — the queue keeps playing.',
      'api_error',
      502
    );
  }

  async verifyEmbeddable(videoId) {
    const cached = this._getFresh(this.oembedCache, videoId, OEMBED_CACHE_TTL_MS);
    if (cached) return cached;

    try {
      const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(
        `https://www.youtube.com/watch?v=${videoId}`
      )}&format=json`;
      const res = await this._fetchJson(endpoint, 4000);
      if (res.ok) {
        const data = await res.json();
        const result = {
          embeddable: true,
          oembedTitle: data.title || null,
          oembedAuthor: data.author_name || null,
        };
        this._setBounded(this.oembedCache, videoId, result);
        return result;
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        const result = {
          embeddable: false,
          reason:
            res.status === 404
              ? 'Video is deleted or unavailable.'
              : 'Embedding is disabled by the uploader.',
        };
        this._setBounded(this.oembedCache, videoId, result);
        return result;
      }
      return { embeddable: true, transient: true };
    } catch {
      return { embeddable: true, transient: true };
    }
  }

  async _searchWithDataApi(query) {
    const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
    searchUrl.searchParams.set('part', 'snippet');
    searchUrl.searchParams.set('type', 'video');
    searchUrl.searchParams.set('videoEmbeddable', 'true');
    searchUrl.searchParams.set('videoSyndicated', 'true');
    searchUrl.searchParams.set('safeSearch', 'moderate');
    searchUrl.searchParams.set('maxResults', '10');
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('key', this.apiKey);

    let searchRes;
    try {
      searchRes = await this._fetchJson(searchUrl.toString(), 6000);
    } catch {
      throw new YouTubeServiceError(
        'No internet connection to YouTube right now — the queue keeps playing.',
        'network_error',
        503
      );
    }

    if (!searchRes.ok) {
      const bodyText = await searchRes.text().catch(() => '');
      const err = this._classifyApiError(searchRes.status, bodyText);
      if (
        err.code === 'invalid_api_key' ||
        err.code === 'quota_exceeded' ||
        err.code === 'api_forbidden'
      ) {
        this.apiCooldownUntil = Date.now() + 10 * 60 * 1000;
        this.lastApiNotice = err.message;
      }
      throw err;
    }

    this.lastApiNotice = null;
    const searchJson = await searchRes.json();
    const ids = (searchJson.items || [])
      .map((item) => item?.id?.videoId)
      .filter(Boolean);
    if (ids.length === 0) return [];

    return this._hydrateWithDataApi(ids);
  }

  async _hydrateWithDataApi(videoIds) {
    const videosUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    videosUrl.searchParams.set('part', 'snippet,contentDetails,status');
    videosUrl.searchParams.set('id', videoIds.join(','));
    videosUrl.searchParams.set('key', this.apiKey);

    let res;
    try {
      res = await this._fetchJson(videosUrl.toString(), 6000);
    } catch {
      throw new YouTubeServiceError(
        'No internet connection to YouTube right now — the queue keeps playing.',
        'network_error',
        503
      );
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw this._classifyApiError(res.status, bodyText);
    }
    const json = await res.json();
    return (json.items || []).map((item) => {
      const thumb =
        item.snippet?.thumbnails?.medium?.url ||
        item.snippet?.thumbnails?.high?.url ||
        item.snippet?.thumbnails?.default?.url ||
        `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`;
      return {
        videoId: item.id,
        title: item.snippet?.title || 'Untitled Track',
        author: item.snippet?.channelTitle || 'YouTube',
        durationSec: parseIsoDurationToSeconds(item.contentDetails?.duration),
        thumbnail: thumb,
        isLive:
          item.snippet?.liveBroadcastContent === 'live' ||
          item.snippet?.liveBroadcastContent === 'upcoming',
        embeddable:
          item.status?.embeddable !== false &&
          item.status?.privacyStatus === 'public',
        source: 'youtube-api',
      };
    });
  }

  async _searchWithFallback(query) {
    let res;
    try {
      res = await this.fallbackSearchImpl(query);
    } catch {
      throw new YouTubeServiceError(
        'YouTube search could not connect right now — the queue keeps playing.',
        'network_error',
        503
      );
    }
    const videos = Array.isArray(res?.videos) ? res.videos : [];
    return videos.slice(0, 12).map((v) => ({
      videoId: v.videoId,
      title: v.title || 'Untitled Track',
      author: (v.author && v.author.name) || 'YouTube',
      durationSec: Math.round(Number(v.seconds) || 0),
      thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      isLive: Boolean(v.live) || (v.duration && v.duration.timestamp === 'LIVE') || Number(v.seconds) === 0,
      embeddable: true,
      source: 'yt-search',
    }));
  }

  async _lookupSingleFallback(videoId) {
    const v = await this.fallbackLookupImpl(videoId);
    if (!v || !v.videoId) return null;
    return {
      videoId: v.videoId,
      title: v.title || 'Untitled Track',
      author: (v.author && v.author.name) || 'YouTube',
      durationSec: Math.round(Number(v.seconds) || 0),
      thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      isLive: Boolean(v.live) || Number(v.seconds) === 0,
      embeddable: true,
      source: 'yt-search',
    };
  }

  async search(rawQuery, queueState, settings) {
    const query = sanitizeQuery(rawQuery);
    if (!query || query.length < 2) {
      return { query, source: this.getSearchMode(), apiNotice: this.getApiNotice(), results: [] };
    }

    const directId = extractYouTubeVideoId(query);
    if (directId) {
      const video = await this.getVerifiedVideo(directId);
      if (!video) {
        return { query, source: this.getSearchMode(), apiNotice: this.getApiNotice(), results: [] };
      }
      const check = checkTrackEligibility(video, queueState, settings);
      return {
        query,
        source: video.source,
        apiNotice: this.getApiNotice(),
        results: [{ ...video, ...check }],
      };
    }

    const activeMode = this.getSearchMode();
    const cacheKey = `${activeMode}::${query.toLowerCase()}`;
    let rawResults = this._getFresh(this.searchCache, cacheKey, SEARCH_CACHE_TTL_MS);
    let source = activeMode;

    if (!rawResults) {
      if (activeMode === 'youtube-api') {
        try {
          rawResults = await this._searchWithDataApi(query);
          source = 'youtube-api';
        } catch (err) {
          if (!this.allowFallbackWhenKeySet) {
            throw err;
          }
          console.warn('[youtubeService] Data API unavailable, falling back to yt-search:', err.message);
          try {
            rawResults = await this._searchWithFallback(query);
            source = 'yt-search';
          } catch {
            // Surface the original friendly YouTube API error when fallback also cannot reach YouTube
            throw err;
          }
        }
      } else if (activeMode === 'youtube-api-unavailable') {
        throw new YouTubeServiceError(
          this.lastApiNotice || 'YouTube search is temporarily unavailable — the queue keeps playing.',
          'api_unavailable',
          503
        );
      } else {
        rawResults = await this._searchWithFallback(query);
        source = 'yt-search';
      }

      this._setBounded(this.searchCache, cacheKey, rawResults);
      for (const item of rawResults) {
        if (item && item.videoId) {
          this._setBounded(this.videoCache, item.videoId, item);
        }
      }
    }

    const results = rawResults.slice(0, 10).map((video) => {
      const check = checkTrackEligibility(video, queueState, settings);
      return {
        ...video,
        allowed: check.allowed,
        status: check.status,
        reason: check.reason,
      };
    });

    return { query, source, apiNotice: this.getApiNotice(), results };
  }

  async getVerifiedVideo(videoId) {
    let video = this._getFresh(this.videoCache, videoId, OEMBED_CACHE_TTL_MS);

    if (!video && this.getSearchMode() === 'youtube-api') {
      try {
        const items = await this._hydrateWithDataApi([videoId]);
        video = items[0] || null;
      } catch (err) {
        console.warn('[youtubeService] Data API lookup failed, using fallback:', err.message);
      }
    }

    if (!video && this.allowFallbackWhenKeySet) {
      try {
        video = await this._lookupSingleFallback(videoId);
      } catch {
        video = null;
      }
    }

    if (video) {
      this._setBounded(this.videoCache, videoId, video);
    }

    const oembed = await this.verifyEmbeddable(videoId);

    if (!video) {
      if (!oembed.embeddable) return null;
      return {
        videoId,
        title: oembed.oembedTitle || 'YouTube Track',
        author: oembed.oembedAuthor || 'YouTube',
        durationSec: 0,
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        isLive: false,
        embeddable: true,
        source: 'oembed',
      };
    }

    if (!oembed.embeddable) {
      video = { ...video, embeddable: false };
    }

    return video;
  }
}

module.exports = { YouTubeService, YouTubeServiceError };
