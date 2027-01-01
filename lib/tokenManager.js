'use strict';

const crypto = require('crypto');

const DEFAULT_ROTATE_MS = 60 * 1000; // new QR token every 60 seconds
const DEFAULT_TTL_MS = 5 * 60 * 1000; // each token expires 5 minutes after first appearing

class TokenManager {
  constructor(options = {}) {
    this.rotateMs = Number.isFinite(options.rotateMs) ? options.rotateMs : DEFAULT_ROTATE_MS;
    this.ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.tokens = new Map(); // token -> { token, issuedAt, rotateAt, expiresAt, usedBy: Set<string> }
    this.currentToken = null;
    this.rotate();
  }

  _mint() {
    return crypto.randomBytes(12).toString('base64url');
  }

  prune() {
    const now = this.nowFn();
    for (const [tok, entry] of this.tokens.entries()) {
      if (now >= entry.expiresAt) {
        this.tokens.delete(tok);
      }
    }
  }

  rotate() {
    this.prune();
    const now = this.nowFn();
    let token = this._mint();
    while (this.tokens.has(token)) {
      token = this._mint();
    }
    const entry = {
      token,
      issuedAt: now,
      rotateAt: now + this.rotateMs,
      expiresAt: now + this.ttlMs,
      usedBy: new Set(),
    };
    this.tokens.set(token, entry);
    this.currentToken = token;
    return {
      token: entry.token,
      issuedAt: entry.issuedAt,
      rotateAt: entry.rotateAt,
      expiresAt: entry.expiresAt,
      rotated: true,
    };
  }

  getCurrent() {
    this.prune();
    const now = this.nowFn();
    const current = this.currentToken ? this.tokens.get(this.currentToken) : null;
    if (!current || now >= current.rotateAt || now >= current.expiresAt) {
      return this.rotate();
    }
    return {
      token: current.token,
      issuedAt: current.issuedAt,
      rotateAt: current.rotateAt,
      expiresAt: current.expiresAt,
      rotated: false,
    };
  }

  /**
   * Checks whether `token` is valid for `guestId`.
   * Returns { valid, used, reason: 'ok' | 'used' | 'missing' | 'expired', expiresAt? }
   */
  check(token, guestId) {
    this.prune();
    if (typeof token !== 'string' || !token.trim()) {
      return { valid: false, used: false, reason: 'missing' };
    }
    const clean = token.trim();
    const entry = this.tokens.get(clean);
    if (!entry || this.nowFn() >= entry.expiresAt) {
      return { valid: false, used: false, reason: 'expired' };
    }
    if (guestId && entry.usedBy.has(guestId)) {
      return { valid: true, used: true, reason: 'used', expiresAt: entry.expiresAt };
    }
    return { valid: true, used: false, reason: 'ok', expiresAt: entry.expiresAt };
  }

  markUsed(token, guestId) {
    if (!token || !guestId) return false;
    this.prune();
    const entry = this.tokens.get(String(token).trim());
    if (!entry || this.nowFn() >= entry.expiresAt) return false;
    entry.usedBy.add(guestId);
    return true;
  }

  reset() {
    this.tokens.clear();
    this.currentToken = null;
    return this.rotate();
  }

  exportState() {
    this.prune();
    return {
      currentToken: this.currentToken,
      entries: Array.from(this.tokens.values()).map((entry) => ({
        token: entry.token,
        issuedAt: entry.issuedAt,
        rotateAt: entry.rotateAt,
        expiresAt: entry.expiresAt,
        usedBy: Array.from(entry.usedBy),
      })),
    };
  }

  importState(data) {
    if (!data || !Array.isArray(data.entries)) return;
    const now = this.nowFn();
    this.tokens.clear();
    for (const raw of data.entries) {
      if (!raw || typeof raw.token !== 'string' || now >= Number(raw.expiresAt || 0)) continue;
      this.tokens.set(raw.token, {
        token: raw.token,
        issuedAt: Number(raw.issuedAt) || now,
        rotateAt: Number(raw.rotateAt) || now + this.rotateMs,
        expiresAt: Number(raw.expiresAt),
        usedBy: new Set(Array.isArray(raw.usedBy) ? raw.usedBy.filter((x) => typeof x === 'string') : []),
      });
    }
    if (data.currentToken && this.tokens.has(data.currentToken)) {
      this.currentToken = data.currentToken;
    } else {
      this.rotate();
    }
  }
}

module.exports = { TokenManager, DEFAULT_ROTATE_MS, DEFAULT_TTL_MS };
