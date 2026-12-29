import crypto from 'node:crypto';
import { config } from './config.js';
import { appendAuthEvent } from './store.js';

export const ACCESS_LEVELS = ['public', 'customer', 'internal', 'admin', 'service'];
const ACCESS_RANK = { public: 0, customer: 1, internal: 2, admin: 3, service: 3 };

const TOKEN_PREFIX = 'stg';
const SAFE_ID = /^[a-zA-Z0-9_-]+$/;

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  try {
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function normalizeGrants(grants) {
  if (!Array.isArray(grants)) throw new Error('grants must be an array');
  const clean = [];
  for (const grant of grants) {
    if (typeof grant !== 'string') throw new Error('grant must be a string');
    const idx = grant.lastIndexOf(':');
    if (idx <= 0) throw new Error(`invalid grant: ${grant}`);
    const productId = grant.slice(0, idx);
    const level = grant.slice(idx + 1);
    if (productId !== '*' && !SAFE_ID.test(productId)) throw new Error(`invalid grant product: ${productId}`);
    if (!ACCESS_LEVELS.includes(level)) throw new Error(`invalid grant level: ${level}`);
    if (level === 'public') continue;
    clean.push(`${productId}:${level}`);
  }
  return [...new Set(clean)];
}

export function hasGrant(grants, product) {
  if (!product) return false;
  if (product.access === 'public') return true;
  if (!Array.isArray(grants)) return false;
  const needed = ACCESS_RANK[product.access];
  if (needed === undefined) return false;
  for (const grant of grants) {
    const idx = grant.lastIndexOf(':');
    if (idx <= 0) continue;
    const productId = grant.slice(0, idx);
    const level = grant.slice(idx + 1);
    if (productId !== product.id && productId !== '*') continue;
    if (product.access === 'service' && level !== 'service') continue;
    if ((ACCESS_RANK[level] ?? -1) >= needed) return true;
  }
  return false;
}

/** Issue a token record. Returns { record, token }. The caller must show token once and never persist it. */
export function issueToken({ subject, label = '', grants = [], ttlDays = 30 }, now = Date.now()) {
  if (!subject || typeof subject !== 'string' || !/^[a-zA-Z0-9_.@-]{1,120}$/.test(subject)) {
    throw new Error('subject is required (letters, digits, . _ @ -)');
  }
  const normalized = normalizeGrants(grants);
  const tokenId = `tok_${crypto.randomBytes(8).toString('hex')}`;
  const secret = randomToken(32);
  const token = `${TOKEN_PREFIX}.${tokenId}.${secret}`;
  const createdAt = new Date(now).toISOString();
  const expiresAt = ttlDays > 0
    ? new Date(now + ttlDays * 86400 * 1000).toISOString()
    : null;
  const record = {
    id: tokenId,
    subject,
    label: String(label || ''),
    grants: normalized,
    secretHash: sha256(secret),
    createdAt,
    expiresAt,
    revokedAt: null,
    rotatedFrom: null,
  };
  return { record, token };
}

export function parseToken(token) {
  if (typeof token !== 'string' || token.length > 512) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
  const [, tokenId, secret] = parts;
  if (!SAFE_ID.test(tokenId) || !secret || secret.length < 20) return null;
  return { tokenId, secret };
}

export function verifyAccessToken(state, token, now = Date.now()) {
  const parsed = parseToken(token);
  if (!parsed) return { ok: false, reason: 'invalid_token' };
  const record = state.tokens[parsed.tokenId];
  if (!record) return { ok: false, reason: 'invalid_token', tokenId: parsed.tokenId };
  if (!safeEqual(sha256(parsed.secret), record.secretHash)) {
    return { ok: false, reason: 'invalid_token', tokenId: parsed.tokenId };
  }
  if (record.revokedAt) return { ok: false, reason: 'revoked', tokenId: record.id };
  if (record.expiresAt && Date.parse(record.expiresAt) <= now) {
    return { ok: false, reason: 'expired', tokenId: record.id };
  }
  return { ok: true, record };
}

export function tokenIsActive(record, now = Date.now()) {
  if (!record) return false;
  if (record.revokedAt) return false;
  if (record.expiresAt && Date.parse(record.expiresAt) <= now) return false;
  return true;
}

/* ---------- Sessions ---------- */

export function createSession(state, { tokenId, subject, grants, ip, userAgent }, now = Date.now()) {
  const id = randomToken(32);
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + config.sessionTtlSeconds * 1000).toISOString();
  const session = {
    id,
    tokenId,
    subject,
    grants: [...grants],
    csrfToken: randomToken(24),
    createdAt,
    expiresAt,
    lastSeenAt: createdAt,
    ip: ip || null,
    userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 200) : null,
  };
  state.sessions[id] = session;
  return session;
}

export function resolveSession(state, sessionId, now = Date.now()) {
  if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId)) return null;
  const session = state.sessions[sessionId];
  if (!session) return null;
  if (Date.parse(session.expiresAt) <= now) {
    delete state.sessions[sessionId];
    return { expired: true, session };
  }
  if (config.sessionIdleSeconds > 0) {
    if (now - Date.parse(session.lastSeenAt) > config.sessionIdleSeconds * 1000) {
      delete state.sessions[sessionId];
      return { expired: true, session };
    }
  }
  // Token revocation or expiry terminates every session issued from that token.
  const token = state.tokens[session.tokenId];
  if (!tokenIsActive(token, now)) {
    delete state.sessions[sessionId];
    return { expired: true, session };
  }
  return { expired: false, session };
}

export function destroySession(state, sessionId) {
  if (typeof sessionId !== 'string') return;
  delete state.sessions[sessionId];
}

export function destroySessionsForToken(state, tokenId, exceptSessionId = null) {
  let removed = 0;
  for (const [id, session] of Object.entries(state.sessions)) {
    if (session.tokenId === tokenId && id !== exceptSessionId) {
      delete state.sessions[id];
      removed += 1;
    }
  }
  return removed;
}

export function cleanupExpiredSessions(state, now = Date.now()) {
  for (const [id, session] of Object.entries(state.sessions)) {
    if (Date.parse(session.expiresAt) <= now) delete state.sessions[id];
  }
}

export function revokeToken(state, tokenId, now = Date.now()) {
  const record = state.tokens[tokenId];
  if (!record) return null;
  record.revokedAt = new Date(now).toISOString();
  const sessionsRemoved = destroySessionsForToken(state, tokenId);
  return { record, sessionsRemoved };
}

export function rotateToken(state, tokenId, options = {}, now = Date.now()) {
  const oldRecord = state.tokens[tokenId];
  if (!oldRecord) return null;
  if (oldRecord.revokedAt) {
    throw new Error('Cannot rotate a revoked token');
  }
  const { record: newRecord, token } = issueToken(
    {
      subject: oldRecord.subject,
      label: options.label ?? oldRecord.label,
      grants: options.grants ?? oldRecord.grants,
      ttlDays: options.ttlDays ?? 30,
    },
    now,
  );
  newRecord.rotatedFrom = oldRecord.id;
  oldRecord.revokedAt = new Date(now).toISOString();
  oldRecord.rotatedTo = newRecord.id;
  state.tokens[newRecord.id] = newRecord;
  const sessionsRemoved = destroySessionsForToken(state, tokenId);
  return { oldRecord, newRecord, token, sessionsRemoved };
}

/* ---------- Rate limiting and brute-force protection ---------- */

function prune(list, windowMs, now) {
  const cutoff = now - windowMs;
  let idx = 0;
  while (idx < list.length && list[idx] < cutoff) idx += 1;
  return idx > 0 ? list.slice(idx) : list;
}

export function checkRequestRate(state, key, now = Date.now()) {
  const windowMs = config.requestWindowSeconds * 1000;
  if (!state.rateLimits) state.rateLimits = {};
  const entries = prune(state.rateLimits[key] || [], windowMs, now);
  entries.push(now);
  state.rateLimits[key] = entries;
  return entries.length <= config.maxRequests;
}

export function checkLockout(state, key, now = Date.now()) {
  const lock = state.lockouts?.[key];
  if (lock && lock.until > now) {
    return { locked: true, retryAfterSeconds: Math.ceil((lock.until - now) / 1000) };
  }
  return { locked: false };
}

export function registerFailure(state, keys, now = Date.now()) {
  if (!state.failures) state.failures = {};
  if (!state.lockouts) state.lockouts = {};
  const windowMs = config.failureWindowSeconds * 1000;
  let lockedUntil = null;
  for (const key of keys) {
    const entries = prune(state.failures[key] || [], windowMs, now);
    entries.push(now);
    state.failures[key] = entries;
    if (entries.length >= config.maxFailures) {
      state.lockouts[key] = {
        until: now + config.lockoutSeconds * 1000,
        count: (state.lockouts[key]?.count || 0) + 1,
      };
      state.failures[key] = [];
      lockedUntil = state.lockouts[key].until;
    }
  }
  return { lockedUntil };
}

export function clearFailures(state, keys) {
  if (!state.failures) return;
  for (const key of keys) delete state.failures[key];
}

export function recordEvent(state, event) {
  appendAuthEvent(state, event);
}
