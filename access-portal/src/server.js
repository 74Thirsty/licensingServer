import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { loadState, saveState, prepareStore } from './store.js';
import { findProduct, loadProducts } from './products.js';
import {
  checkLockout,
  checkRequestRate,
  cleanupExpiredSessions,
  clearFailures,
  createSession,
  destroySession,
  destroySessionsForToken,
  hasGrant,
  parseToken,
  randomToken,
  recordEvent,
  registerFailure,
  resolveSession,
  safeEqual,
  verifyAccessToken,
} from './auth.js';
import {
  renderHome,
  renderLogin,
  renderMessage,
  renderPortal,
  escapeHtml,
} from './render.js';

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src https://api.coingecko.com; frame-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cache-Control': 'no-store',
};

function isSecure(req) {
  if (req.socket.encrypted) return true;
  if (!config.trustProxy) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https';
}

function clientIp(req) {
  if (config.trustProxy) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || 'unknown';
}

function baseHeaders(req) {
  const headers = { ...SECURITY_HEADERS };
  if (isSecure(req) || config.requireHttps) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    let value = part.slice(idx + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep raw */
    }
    if (name && out[name] === undefined) out[name] = value;
  }
  return out;
}

function serializeCookie(req, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${options.path || '/'}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${options.sameSite || 'Strict'}`);
  if (config.requireHttps || isSecure(req)) parts.push('Secure');
  if (config.cookieDomain && options.domain !== false) parts.push(`Domain=${config.cookieDomain}`);
  return parts.join('; ');
}

function sendHtml(req, res, status, html, extraHeaders = {}) {
  const headers = {
    ...baseHeaders(req),
    'Content-Type': 'text/html; charset=utf-8',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(html);
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  const headers = {
    ...baseHeaders(req),
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

function redirect(req, res, status, location, extraHeaders = {}) {
  const headers = { ...baseHeaders(req), Location: location, ...extraHeaders };
  res.writeHead(status, headers);
  res.end();
}

function readBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function parseBody(req) {
  const text = await readBody(req);
  if (!text) return {};
  const contentType = String(req.headers['content-type'] || '');
  if (contentType.includes('application/json')) {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }
  const params = new URLSearchParams(text);
  const out = {};
  for (const [key, value] of params.entries()) out[key] = value;
  return out;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function safeNext(value) {
  if (typeof value !== 'string') return '/portal';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/portal';
  if (value.includes('\r') || value.includes('\n')) return '/portal';
  return value;
}

function wantsHtml(req) {
  return String(req.headers.accept || '').includes('text/html');
}

function logEvent(state, event) {
  recordEvent(state, event);
}

function verifySessionCsrf(req, body, session) {
  if (!originAllowed(req)) return false;
  return safeEqual(String(body._csrf || ''), session.csrfToken);
}

/* ---------- Proxy to a registered product destination ---------- */

function proxyToProduct(req, res, product, subpath, search) {
  let dest;
  try {
    dest = new URL(product.destination);
  } catch {
    return sendJson(req, res, 502, { error: 'invalid_destination' });
  }
  if (dest.protocol !== 'http:' && dest.protocol !== 'https:') {
    return sendJson(req, res, 502, { error: 'invalid_destination' });
  }
  let decoded = '';
  try {
    decoded = subpath ? decodeURIComponent(subpath) : '';
  } catch {
    return sendJson(req, res, 400, { error: 'bad_path' });
  }
  if (decoded.split('/').includes('..')) {
    return sendJson(req, res, 400, { error: 'bad_path' });
  }
  const basePath = dest.pathname.replace(/\/+$/, '');
  const joined = product.subpathProxy
    ? (subpath ? `/${subpath}` : (product.entryPath || '/'))
    : (subpath ? `${basePath}/${subpath}` : basePath || '/');
  const target = new URL(dest.origin);
  target.pathname = joined;
  target.search = search;
  const rewritePrefix = product.subpathProxy ? `/app/${encodeURIComponent(product.id)}` : null;

  const headers = { ...req.headers };
  delete headers.host;
  delete headers.cookie;
  delete headers.connection;
  delete headers['content-length'];
  if (rewritePrefix) delete headers['accept-encoding'];
  headers.host = target.host;
  const remote = req.socket.remoteAddress || '';
  headers['x-forwarded-for'] = req.headers['x-forwarded-for']
    ? `${req.headers['x-forwarded-for']}, ${remote}`
    : remote;
  headers['x-forwarded-proto'] = isSecure(req) ? 'https' : 'http';
  headers['x-forwarded-host'] = req.headers.host || '';
  if (product.proxyAuthorizationEnv) {
    const upstreamToken = String(process.env[product.proxyAuthorizationEnv] || '').trim();
    if (upstreamToken) headers.authorization = `Bearer ${upstreamToken}`;
  }

  const client = target.protocol === 'https:' ? https : http;
  const upstream = client.request(
    target,
    { method: req.method, headers },
    (upRes) => {
      const outHeaders = { ...upRes.headers };
      for (const hop of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer']) {
        delete outHeaders[hop];
      }
      outHeaders['x-content-type-options'] = 'nosniff';
      outHeaders['referrer-policy'] = 'same-origin';
      if (!outHeaders['cache-control']) outHeaders['cache-control'] = 'no-store';

      const contentType = String(outHeaders['content-type'] || '').toLowerCase();
      const rewriteBody = Boolean(rewritePrefix) && !outHeaders['content-encoding'] &&
        (contentType.includes('text/html') || contentType.includes('text/css') || contentType.includes('javascript'));

      if (rewritePrefix) {
        const originBase = dest.origin;
        if (typeof outHeaders.location === 'string') {
          let loc = outHeaders.location;
          if (loc.startsWith(originBase)) loc = loc.slice(originBase.length) || '/';
          if (loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith(`${rewritePrefix}/`)) {
            outHeaders.location = `${rewritePrefix}${loc}`;
          }
        }
        if (outHeaders['set-cookie']) {
          const cookies = Array.isArray(outHeaders['set-cookie']) ? outHeaders['set-cookie'] : [outHeaders['set-cookie']];
          outHeaders['set-cookie'] = cookies.map((c) => c.replace(/Path=\/(?!\/)/i, `Path=${rewritePrefix}/`));
        }
      }

      if (!rewriteBody) {
        res.writeHead(upRes.statusCode || 502, outHeaders);
        upRes.pipe(res);
        return;
      }

      const chunks = [];
      let size = 0;
      upRes.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          upstream.destroy();
          if (!res.headersSent) sendJson(req, res, 502, { error: 'upstream_response_too_large' });
          return;
        }
        chunks.push(chunk);
      });
      upRes.on('error', () => {
        if (!res.headersSent) sendJson(req, res, 502, { error: 'upstream_error' });
        else res.end();
      });
      upRes.on('end', () => {
        let text = Buffer.concat(chunks).toString('utf8');
        const p = rewritePrefix;
        if (contentType.includes('text/html')) {
          text = text.replace(/var docroot = '';/g, `var docroot = '${p}';`);
          text = text.replace(/(\s(?:href|src|action)\s*=\s*)(["'])\/(?!\/)/gi, `$1$2${p}/`);
          text = text.replace(/(["'`])\/(v1\/|healthz)/g, `$1${p}/$2`);
        } else if (contentType.includes('text/css')) {
          text = text.replace(/url\(\s*(["']?)\/(?!\/)/g, `url($1${p}/`);
        }
        const body = Buffer.from(text, 'utf8');
        outHeaders['content-length'] = String(body.length);
        res.writeHead(upRes.statusCode || 502, outHeaders);
        res.end(body);
      });
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) sendJson(req, res, 502, { error: 'upstream_unavailable' });
    else res.end();
  });
  upstream.setTimeout(15000, () => {
    upstream.destroy();
    if (!res.headersSent) sendJson(req, res, 504, { error: 'upstream_timeout' });
    else res.end();
  });
  req.pipe(upstream);
}

/* ---------- Request handler ---------- */

async function handleRequest(req, res) {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', 'http://portal.local');
  const pathname = url.pathname;

  // HTTPS enforcement (behind TLS proxy when PORTAL_TRUST_PROXY=true).
  if (config.requireHttps && !isSecure(req)) {
    if (method === 'GET' || method === 'HEAD') {
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
      redirect(req, res, 308, `https://${host}${pathname}${url.search}`);
      return;
    }
    sendJson(req, res, 403, { error: 'https_required' });
    return;
  }

  const state = loadState();
  let dirty = false;
  const cookies = parseCookies(req);
  const rawSessionId = cookies[config.cookieName];
  const resolved = rawSessionId ? resolveSession(state, rawSessionId) : null;
  const session = resolved && !resolved.expired ? resolved.session : null;
  if (resolved && resolved.expired) {
    dirty = true;
    logEvent(state, {
      type: 'session_expired',
      subject: resolved.session?.subject || null,
      tokenId: resolved.session?.tokenId || null,
      ip: clientIp(req),
    });
  }
  if (session) {
    session.lastSeenAt = new Date().toISOString();
    dirty = true;
  }

  if (method === 'GET' && pathname === '/healthz') {
    sendJson(req, res, 200, { ok: true });
    return;
  }

  if (method === 'GET' && pathname === '/styles.css') {
    const css = fs.readFileSync(path.join(config.publicDir, 'styles.css'));
    res.writeHead(200, {
      ...baseHeaders(req),
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(css);
    return;
  }

  if (method === 'GET' && (pathname === '/ticker-crypto.html' || pathname === '/ticker-stocks.html')) {
    const html = fs.readFileSync(path.join(config.publicDir, path.basename(pathname)));
    res.writeHead(200, {
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; connect-src https://api.coingecko.com https://finnhub.io; frame-ancestors 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Cache-Control': 'no-store',
      'Content-Type': 'text/html; charset=utf-8',
    });
    res.end(html);
    return;
  }

  if (method === 'GET' && pathname === '/') {
    sendHtml(req, res, 200, renderHome({ products: loadProducts(), authenticated: Boolean(session) }));
    if (dirty) saveState(state);
    return;
  }

  if (method === 'GET' && pathname === '/login') {
    if (session) {
      if (dirty) saveState(state);
      redirect(req, res, 302, '/portal');
      return;
    }
    let csrfToken = cookies[config.csrfCookieName];
    const headers = {};
    if (!csrfToken || csrfToken.length < 20) {
      csrfToken = randomToken(24);
      headers['Set-Cookie'] = serializeCookie(req, config.csrfCookieName, csrfToken, {
        maxAge: 1800,
        sameSite: 'Lax',
      });
    }
    sendHtml(req, res, 200, renderLogin({
      csrfToken,
      error: url.searchParams.get('error') || '',
      next: safeNext(url.searchParams.get('next') || ''),
    }), headers);
    if (dirty) saveState(state);
    return;
  }

  if (method === 'POST' && pathname === '/login') {
    let body;
    try {
      body = await parseBody(req);
    } catch (error) {
      sendJson(req, res, error.status || 400, { error: 'bad_request' });
      return;
    }
    const isJson = String(req.headers['content-type'] || '').includes('application/json');
    const ip = clientIp(req);
    const csrfToken = cookies[config.csrfCookieName];
    const formCsrf = String(body._csrf || '');
    const originOk = originAllowed(req);
    const tokensEqual = Boolean(csrfToken) && safeEqual(formCsrf, csrfToken);
    const csrfOk = originOk && tokensEqual;
    if (!csrfOk) {
      logEvent(state, {
        type: 'csrf_rejected',
        route: 'login',
        ip,
        originOk,
        hasCookie: Boolean(csrfToken),
        hasFormToken: Boolean(formCsrf),
        tokensEqual,
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : null,
        host: typeof req.headers.host === 'string' ? req.headers.host : null,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 160),
      });
      console.error('csrf_rejected', JSON.stringify({ originOk, hasCookie: Boolean(csrfToken), hasFormToken: Boolean(formCsrf), tokensEqual, origin: req.headers.origin || null, host: req.headers.host || null }));
      saveState(state);
      if (isJson) sendJson(req, res, 403, { ok: false, error: 'csrf_failed' });
      else redirect(req, res, 303, '/login?error=csrf');
      return;
    }

    const requestKey = `req:ip:${ip}`;
    if (!checkRequestRate(state, requestKey)) {
      logEvent(state, { type: 'rate_limited', route: 'login', ip, reason: 'request_limit' });
      saveState(state);
      if (isJson) sendJson(req, res, 429, { ok: false, error: 'rate_limited' }, { 'Retry-After': String(config.requestWindowSeconds) });
      else redirect(req, res, 303, '/login?error=rate');
      return;
    }

    const rawToken =
      typeof body.token === 'string' && body.token.trim()
        ? body.token.trim()
        : String(process.env.PORTAL_TOKEN || '').trim();
    const parsed = parseToken(rawToken);
    const lockKeys = [`auth:ip:${ip}`];
    if (parsed) lockKeys.push(`auth:tok:${parsed.tokenId}`);
    for (const key of lockKeys) {
      const lock = checkLockout(state, key);
      if (lock.locked) {
        logEvent(state, {
          type: 'rate_limited',
          route: 'login',
          ip,
          reason: 'locked',
          retryAfterSeconds: lock.retryAfterSeconds,
        });
        saveState(state);
        if (isJson) {
          sendJson(req, res, 423, { ok: false, error: 'temporarily_locked', retryAfterSeconds: lock.retryAfterSeconds }, { 'Retry-After': String(lock.retryAfterSeconds) });
        } else {
          redirect(req, res, 303, '/login?error=rate');
        }
        return;
      }
    }

    const result = verifyAccessToken(state, rawToken);
    if (!result.ok) {
      const failureKeys = [`auth:ip:${ip}`];
      if (result.tokenId) failureKeys.push(`auth:tok:${result.tokenId}`);
      const { lockedUntil } = registerFailure(state, failureKeys);
      logEvent(state, {
        type: 'login_failure',
        ip,
        tokenId: result.tokenId || null,
        reason: result.reason,
        locked: Boolean(lockedUntil),
      });
      saveState(state);
      if (isJson) sendJson(req, res, 401, { ok: false, error: 'invalid_access_token' });
      else redirect(req, res, 303, `/login?error=invalid&next=${encodeURIComponent(safeNext(body.next))}`);
      return;
    }

    clearFailures(state, [`auth:ip:${ip}`, `auth:tok:${result.record.id}`]);
    // Session fixation protection: discard any session supplied by the client.
    if (rawSessionId) destroySession(state, rawSessionId);
    cleanupExpiredSessions(state);
    const newSession = createSession(state, {
      tokenId: result.record.id,
      subject: result.record.subject,
      grants: result.record.grants,
      ip,
      userAgent: req.headers['user-agent'],
    });
    logEvent(state, {
      type: 'login_success',
      ip,
      tokenId: result.record.id,
      subject: result.record.subject,
    });
    saveState(state);

    const sessionCookie = serializeCookie(req, config.cookieName, newSession.id, {
      maxAge: config.sessionTtlSeconds,
      sameSite: 'Strict',
    });
    const freshCsrf = randomToken(24);
    const csrfCookie = serializeCookie(req, config.csrfCookieName, freshCsrf, {
      maxAge: 1800,
      sameSite: 'Lax',
    });
    const destination = safeNext(body.next);
    const extra = { 'Set-Cookie': [sessionCookie, csrfCookie] };
    if (isJson) sendJson(req, res, 200, { ok: true, subject: newSession.subject, expiresAt: newSession.expiresAt, redirect: destination }, extra);
    else redirect(req, res, 303, destination, extra);
    return;
  }

  if (method === 'POST' && pathname === '/logout') {
    let body = {};
    try {
      body = await parseBody(req);
    } catch {
      body = {};
    }
    if (!session) {
      redirect(req, res, 303, '/login');
      return;
    }
    if (!verifySessionCsrf(req, body, session)) {
      logEvent(state, { type: 'csrf_rejected', route: 'logout', ip: clientIp(req), subject: session.subject });
      saveState(state);
      sendHtml(req, res, 403, renderMessage({
        title: 'Forbidden',
        heading: 'Request rejected',
        message: 'The security token for this form is missing or invalid.',
        status: 'bad',
      }));
      return;
    }
    destroySession(state, session.id);
    logEvent(state, { type: 'logout', ip: clientIp(req), subject: session.subject, tokenId: session.tokenId });
    saveState(state);
    const clearSession = serializeCookie(req, config.cookieName, '', { maxAge: 0, sameSite: 'Strict' });
    redirect(req, res, 303, '/login', { 'Set-Cookie': clearSession });
    return;
  }

  if (method === 'POST' && pathname === '/account/revoke-sessions') {
    let body = {};
    try {
      body = await parseBody(req);
    } catch {
      body = {};
    }
    if (!session) {
      redirect(req, res, 303, '/login');
      return;
    }
    if (!verifySessionCsrf(req, body, session)) {
      logEvent(state, { type: 'csrf_rejected', route: 'revoke-sessions', ip: clientIp(req), subject: session.subject });
      saveState(state);
      sendHtml(req, res, 403, renderMessage({
        title: 'Forbidden',
        heading: 'Request rejected',
        message: 'The security token for this form is missing or invalid.',
        status: 'bad',
      }));
      return;
    }
    const removed = destroySessionsForToken(state, session.tokenId, session.id);
    logEvent(state, {
      type: 'sessions_revoked',
      ip: clientIp(req),
      subject: session.subject,
      tokenId: session.tokenId,
      removed,
    });
    saveState(state);
    redirect(req, res, 303, '/portal?notice=sessions');
    return;
  }

  if (method === 'GET' && pathname === '/portal') {
    if (!session) {
      if (dirty) saveState(state);
      redirect(req, res, 302, '/login?next=%2Fportal');
      return;
    }
    const entries = loadProducts().map((product) => ({
      product,
      authorized: hasGrant(session.grants, product),
    }));
    const notice = url.searchParams.get('notice') || '';
    sendHtml(req, res, 200, renderPortal({
      session,
      entries,
      csrfToken: session.csrfToken,
      notice,
    }));
    saveState(state);
    return;
  }

  if (pathname === '/app' || pathname.startsWith('/app/')) {
    const rest = pathname.slice(5).replace(/^\/+/, '');
    const slash = rest.indexOf('/');
    const productId = slash === -1 ? rest : rest.slice(0, slash);
    const subpath = slash === -1 ? '' : rest.slice(slash + 1);
    const product = findProduct(productId);
    if (!product) {
      sendJson(req, res, 404, { error: 'product_not_found' });
      if (dirty) saveState(state);
      return;
    }
    if (product.access !== 'public') {
      if (!session) {
        if (method === 'GET' && wantsHtml(req)) {
          const next = encodeURIComponent(`${pathname}${url.search}`);
          redirect(req, res, 302, `/login?next=${next}`);
        } else {
          sendJson(req, res, 401, { error: 'unauthorized' });
        }
        if (dirty) saveState(state);
        return;
      }
      if (!hasGrant(session.grants, product)) {
        logEvent(state, {
          type: 'unauthorized_product_access',
          ip: clientIp(req),
          subject: session.subject,
          tokenId: session.tokenId,
          productId: product.id,
          requiredAccess: product.access,
        });
        saveState(state);
        if (wantsHtml(req) && method === 'GET') {
          sendHtml(req, res, 403, renderMessage({
            title: 'Forbidden',
            heading: 'Product access denied',
            message: `Your access token does not include ${product.access} access for ${product.name}.`,
            status: 'bad',
          }));
        } else {
          sendJson(req, res, 403, { error: 'forbidden' });
        }
        return;
      }
    }
    if (!product.destination) {
      sendHtml(req, res, 503, renderMessage({
        title: 'Unavailable',
        heading: `${product.name} is not configured`,
        message: 'This product has no destination configured. An owner decision is required before access can be enabled.',
        status: 'warn',
      }));
      if (dirty) saveState(state);
      return;
    }
    if (product.proxy) {
      if (dirty) saveState(state);
      proxyToProduct(req, res, product, subpath, url.search);
      return;
    }
    redirect(req, res, 302, product.destination);
    if (dirty) saveState(state);
    return;
  }

  if (method === 'POST' && pathname === '/api/introspect') {
    if (!config.serviceKey) {
      sendJson(req, res, 404, { error: 'not_found' });
      return;
    }
    const supplied = req.headers['x-portal-service-key'];
    if (!safeEqual(typeof supplied === 'string' ? supplied : '', config.serviceKey)) {
      sendJson(req, res, 401, { error: 'unauthorized' });
      return;
    }
    let body;
    try {
      body = await parseBody(req);
    } catch {
      sendJson(req, res, 400, { error: 'bad_request' });
      return;
    }
    const result = resolveSession(state, body.sessionId);
    if (dirty) saveState(state);
    if (!result || result.expired) {
      sendJson(req, res, 200, { authenticated: false });
      return;
    }
    sendJson(req, res, 200, {
      authenticated: true,
      subject: result.session.subject,
      grants: result.session.grants,
      expiresAt: result.session.expiresAt,
    });
    return;
  }

  sendJson(req, res, 404, { error: 'not_found' });
  if (dirty) saveState(state);
}

try {
  prepareStore();
  loadProducts();
} catch (error) {
  console.error(`Access portal failed to start: ${error.message}`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    console.error(`Request error: ${error.message}`);
    if (res.headersSent) {
      res.end();
      return;
    }
    try {
      sendJson(req, res, error.status || 500, { error: error.status === 413 ? 'payload_too_large' : 'internal_error' });
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
});

server.listen(config.port, config.host, () => {
  console.log(`Stratagem Access Portal listening on http://${config.host}:${config.port}`);
});
