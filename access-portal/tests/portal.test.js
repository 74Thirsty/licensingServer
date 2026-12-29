import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(base) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${base}/healthz`, { headers: { 'x-forwarded-proto': 'https' } });
      if (res.ok) return;
    } catch {
      /* not ready */
    }
    await new Promise((r) => setTimeout(r, 75));
  }
  throw new Error('portal_not_ready');
}

function writeProducts(dir, products) {
  const file = path.join(dir, 'products.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, products }, null, 2));
  return file;
}

async function startPortal(env = {}, products = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-test-'));
  const port = await freePort();
  const productsFile = products ? writeProducts(dir, products) : path.join(ROOT, 'config', 'products.json');
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORTAL_HOST: '127.0.0.1',
      PORTAL_PORT: String(port),
      PORTAL_DATA_DIR: dir,
      PORTAL_PRODUCTS_FILE: productsFile,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(base);
  } catch (error) {
    child.kill('SIGTERM');
    throw new Error(`${error.message}: ${stderr}`);
  }
  return {
    base,
    dir,
    port,
    child,
    productsFile,
    stop: () => {
      child.kill('SIGTERM');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function issueTokenCli(dir, { subject, grants, label = '', ttlDays = 30 }) {
  const result = spawnSync(process.execPath, [
    'scripts/issue-token.js',
    '--subject', subject,
    '--grants', grants.join(','),
    '--label', label,
    '--ttl-days', String(ttlDays),
  ], {
    cwd: ROOT,
    env: { ...process.env, PORTAL_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `issue failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function runCli(dir, script, args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    env: { ...process.env, PORTAL_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${script} failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function getCookies(res) {
  const out = {};
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const cookie of list) {
    const pair = cookie.split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) out[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
  }
  return out;
}

function cookieHeader(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
}

async function getLoginCsrf(base) {
  const res = await fetch(`${base}/login`, { redirect: 'manual' });
  const cookies = getCookies(res);
  const csrf = cookies.stg_portal_csrf;
  assert.ok(csrf, 'login page must set a CSRF cookie');
  const html = await res.text();
  assert.match(html, new RegExp(`name="_csrf" value="${csrf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  return { csrf, cookie: `stg_portal_csrf=${encodeURIComponent(csrf)}` };
}

async function login(base, token, extraCookies = '') {
  const { csrf, cookie } = await getLoginCsrf(base);
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: extraCookies ? `${cookie}; ${extraCookies}` : cookie,
    },
    body: new URLSearchParams({ token, _csrf: csrf, next: '/portal' }),
  });
  const cookies = getCookies(res);
  return { res, cookies, cookie: cookieHeader(cookies) };
}

function extractHidden(html, name) {
  const re = new RegExp(`name="${name}" value="([^"]+)"`);
  const match = html.match(re);
  return match ? match[1] : null;
}

function fixtureProducts(upstreamBase) {
  return [
    {
      id: 'alpha',
      name: 'Alpha Product',
      description: 'Customer product',
      access: 'customer',
      status: 'operational',
      destination: `${upstreamBase}/base`,
      proxy: true,
    },
    {
      id: 'beta',
      name: 'Beta Admin',
      description: 'Admin product',
      access: 'admin',
      status: 'operational',
      destination: upstreamBase,
      proxy: true,
    },
    {
      id: 'gamma',
      name: 'Gamma Internal',
      description: 'Internal product',
      access: 'internal',
      status: 'operational',
      destination: null,
      proxy: false,
    },
    {
      id: 'public-app',
      name: 'Public App',
      description: 'Public product',
      access: 'public',
      status: 'operational',
      destination: upstreamBase,
      proxy: true,
    },
  ];
}

async function startUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      upstream: true,
      url: req.url,
      cookie: req.headers.cookie || null,
      authorization: req.headers.authorization || null,
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    seen,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('valid token authenticates, sets secure session cookie, and opens dashboard without exposing token', async (t) => {
  const upstream = await startUpstream();
  const portal = await startPortal({}, fixtureProducts(upstream.base));
  t.after(async () => { portal.stop(); await upstream.stop(); });

  const issued = issueTokenCli(portal.dir, {
    subject: 'alice',
    grants: ['alpha:customer', 'beta:admin'],
    label: 'alice-owner',
  });
  assert.ok(issued.token.startsWith('stg.'));
  assert.equal(issued.token.split('.').length, 3);

  // Invalid token is rejected.
  const bad = await login(portal.base, 'stg.tok_deadbeef.invalidsecretvalue1234567890');
  assert.equal(bad.res.status, 303);
  assert.match(bad.res.headers.get('location'), /error=invalid/);

  // Valid token succeeds.
  const ok = await login(portal.base, issued.token);
  assert.equal(ok.res.status, 303);
  assert.equal(ok.res.headers.get('location'), '/portal');
  assert.ok(ok.cookies.stg_portal_session, 'session cookie must be set');
  const setCookies = ok.res.headers.getSetCookie();
  const sessionSetCookie = setCookies.find((c) => c.startsWith('stg_portal_session='));
  assert.match(sessionSetCookie, /HttpOnly/i);
  assert.match(sessionSetCookie, /SameSite=Strict/i);

  const portalRes = await fetch(`${portal.base}/portal`, { headers: { cookie: ok.cookie } });
  assert.equal(portalRes.status, 200);
  const html = await portalRes.text();
  assert.match(html, /Product dashboard/);
  assert.match(html, /signed in as <strong>alice<\/strong>/i);
  assert.match(html, /Alpha Product/);
  assert.ok(!html.includes(issued.token), 'access token must never appear in HTML');
  assert.ok(!html.includes('secretHash'), 'token hash must never appear in HTML');
  assert.equal(portalRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(portalRes.headers.get('x-frame-options'), 'DENY');
  assert.match(portalRes.headers.get('content-security-policy'), /default-src 'none'/);

  // Public home page never exposes the token.
  const home = await fetch(`${portal.base}/`);
  const homeHtml = await home.text();
  assert.ok(!homeHtml.includes(issued.token));

  // Token plaintext is not stored on disk. Only the hash is stored.
  const stateRaw = fs.readFileSync(path.join(portal.dir, 'portal-state.json'), 'utf8');
  assert.ok(!stateRaw.includes(issued.token), 'token plaintext must not be stored');
  const state = JSON.parse(stateRaw);
  assert.equal(state.tokens[issued.tokenId].secretHash.length, 64);
  assert.ok(state.authEvents.some((e) => e.type === 'login_success'));
  assert.ok(state.authEvents.some((e) => e.type === 'login_failure'));
  assert.ok(!stateRaw.includes('invalidsecretvalue1234567890'));

  // Session fixation: a supplied session id is discarded and a new one is issued.
  const preExisting = 'fixed_session_id_should_not_survive';
  const fixed = await login(portal.base, issued.token, `stg_portal_session=${preExisting}`);
  assert.equal(fixed.res.status, 303);
  assert.notEqual(fixed.cookies.stg_portal_session, preExisting);
  const fixedState = JSON.parse(fs.readFileSync(path.join(portal.dir, 'portal-state.json'), 'utf8'));
  assert.equal(fixedState.sessions[preExisting], undefined);
});

test('expired, revoked, and rotated tokens are rejected and sessions terminate', async (t) => {
  const upstream = await startUpstream();
  const portal = await startPortal({}, fixtureProducts(upstream.base));
  t.after(async () => { portal.stop(); await upstream.stop(); });

  // Expired token: issue then move expiry into the past.
  const expired = issueTokenCli(portal.dir, { subject: 'exp', grants: ['alpha:customer'] });
  const stateFile = path.join(portal.dir, 'portal-state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.tokens[expired.tokenId].expiresAt = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  const expiredLogin = await login(portal.base, expired.token);
  assert.match(expiredLogin.res.headers.get('location'), /error=invalid/);

  // Revoked token and revocation of its live session.
  const revocable = issueTokenCli(portal.dir, { subject: 'rev', grants: ['alpha:customer'] });
  const live = await login(portal.base, revocable.token);
  assert.equal(live.res.status, 303);
  assert.equal((await fetch(`${portal.base}/portal`, { headers: { cookie: live.cookie } })).status, 200);
  const revoked = runCli(portal.dir, 'scripts/revoke-token.js', [revocable.tokenId]);
  assert.equal(revoked.revoked, true);
  assert.ok(revoked.sessionsRemoved >= 1);
  const afterRevoke = await fetch(`${portal.base}/portal`, { redirect: 'manual', headers: { cookie: live.cookie } });
  assert.equal(afterRevoke.status, 302);
  const revokedLogin = await login(portal.base, revocable.token);
  assert.match(revokedLogin.res.headers.get('location'), /error=invalid/);

  // Rotation: old token invalid, old session terminated, new token works.
  const rotatable = issueTokenCli(portal.dir, { subject: 'rot', grants: ['alpha:customer'] });
  const oldLogin = await login(portal.base, rotatable.token);
  assert.equal(oldLogin.res.status, 303);
  const rotated = runCli(portal.dir, 'scripts/rotate-token.js', [rotatable.tokenId, '--ttl-days', '30']);
  assert.ok(rotated.token && rotated.token !== rotatable.token);
  assert.equal(rotated.rotatedFrom, rotatable.tokenId);
  assert.ok(rotated.sessionsRemoved >= 1);
  const oldAfterRotate = await fetch(`${portal.base}/portal`, { redirect: 'manual', headers: { cookie: oldLogin.cookie } });
  assert.equal(oldAfterRotate.status, 302);
  const oldTokenLogin = await login(portal.base, rotatable.token);
  assert.match(oldTokenLogin.res.headers.get('location'), /error=invalid/);
  const newTokenLogin = await login(portal.base, rotated.token);
  assert.equal(newTokenLogin.res.status, 303);
  assert.equal(newTokenLogin.res.headers.get('location'), '/portal');
});

test('direct URL access cannot bypass authentication', async (t) => {
  const upstream = await startUpstream();
  const portal = await startPortal({}, fixtureProducts(upstream.base));
  t.after(async () => { portal.stop(); await upstream.stop(); });
  issueTokenCli(portal.dir, { subject: 'alice', grants: ['alpha:customer'] });

  const portalRes = await fetch(`${portal.base}/portal`, { redirect: 'manual' });
  assert.equal(portalRes.status, 302);
  assert.equal(portalRes.headers.get('location'), '/login?next=%2Fportal');

  const appHtml = await fetch(`${portal.base}/app/alpha`, {
    redirect: 'manual',
    headers: { accept: 'text/html' },
  });
  assert.equal(appHtml.status, 302);
  assert.match(appHtml.headers.get('location'), /^\/login\?next=/);

  const appApi = await fetch(`${portal.base}/app/alpha`, {
    redirect: 'manual',
    headers: { accept: 'application/json' },
  });
  assert.equal(appApi.status, 401);

  const forged = await fetch(`${portal.base}/portal`, {
    redirect: 'manual',
    headers: { cookie: 'stg_portal_session=forged_session_value' },
  });
  assert.equal(forged.status, 302);
});

test('product-level authorization is enforced at the server boundary', async (t) => {
  const upstream = await startUpstream();
  const portal = await startPortal({}, fixtureProducts(upstream.base));
  t.after(async () => { portal.stop(); await upstream.stop(); });

  const customer = issueTokenCli(portal.dir, { subject: 'customer1', grants: ['alpha:customer'] });
  const adminOnlyBeta = issueTokenCli(portal.dir, { subject: 'beta-admin', grants: ['beta:admin'] });
  const internal = issueTokenCli(portal.dir, { subject: 'ops', grants: ['gamma:internal'] });

  const cLogin = await login(portal.base, customer.token);
  // Authorized product works through the proxy.
  const alpha = await fetch(`${portal.base}/app/alpha`, { headers: { cookie: cLogin.cookie, authorization: 'Bearer upstream-secret' } });
  assert.equal(alpha.status, 200);
  const alphaBody = await alpha.json();
  assert.equal(alphaBody.upstream, true);
  assert.equal(alphaBody.url, '/base');
  // Upstream receives the caller's own Authorization header, but never the portal cookie.
  assert.equal(alphaBody.authorization, 'Bearer upstream-secret');
  assert.equal(alphaBody.cookie, null);

  // Unauthorized admin product is denied.
  const betaDenied = await fetch(`${portal.base}/app/beta`, { headers: { cookie: cLogin.cookie } });
  assert.equal(betaDenied.status, 403);
  const betaDeniedHtml = await (await fetch(`${portal.base}/app/beta`, { headers: { cookie: cLogin.cookie, accept: 'text/html' } })).text();
  assert.match(betaDeniedHtml, /Product access denied/);

  // Admin grant on one product does not grant another product.
  const bLogin = await login(portal.base, adminOnlyBeta.token);
  assert.equal((await fetch(`${portal.base}/app/beta`, { headers: { cookie: bLogin.cookie } })).status, 200);
  assert.equal((await fetch(`${portal.base}/app/alpha`, { headers: { cookie: bLogin.cookie } })).status, 403);

  // Internal grant reaches an internal product, but destination is not configured.
  const iLogin = await login(portal.base, internal.token);
  const gamma = await fetch(`${portal.base}/app/gamma`, { headers: { cookie: iLogin.cookie } });
  assert.equal(gamma.status, 503);

  // Public product is accessible without authentication.
  const publicRes = await fetch(`${portal.base}/app/public-app`);
  assert.equal(publicRes.status, 200);

  // Path traversal in proxied path is rejected.
  const traversal = await fetch(`${portal.base}/app/alpha/%2e%2e/secret`, { headers: { cookie: cLogin.cookie } });
  assert.ok([400, 404].includes(traversal.status), `traversal status was ${traversal.status}`);
  assert.ok(!upstream.seen.some((entry) => entry.url.includes('secret')), 'traversal must not reach upstream');

  // Unauthorized product destination is not present in dashboard HTML.
  const dash = await (await fetch(`${portal.base}/portal`, { headers: { cookie: cLogin.cookie } })).text();
  assert.ok(!dash.includes(upstream.base), 'dashboard must not reveal destination of unauthorized product');
  assert.match(dash, /Restricted/);
});

test('session expiry and logout terminate access', async (t) => {
  const upstream = await startUpstream();
  const portal = await startPortal({ PORTAL_SESSION_TTL_SECONDS: '1' }, fixtureProducts(upstream.base));
  t.after(async () => { portal.stop(); await upstream.stop(); });
  const issued = issueTokenCli(portal.dir, { subject: 'short', grants: ['alpha:customer'] });

  const loginRes = await login(portal.base, issued.token);
  assert.equal(loginRes.res.status, 303);
  assert.equal((await fetch(`${portal.base}/portal`, { headers: { cookie: loginRes.cookie } })).status, 200);
  await new Promise((r) => setTimeout(r, 1200));
  const afterExpiry = await fetch(`${portal.base}/portal`, { redirect: 'manual', headers: { cookie: loginRes.cookie } });
  assert.equal(afterExpiry.status, 302);
  assert.equal(afterExpiry.headers.get('location'), '/login?next=%2Fportal');
});

test('logout requires CSRF token and clears the session', async (t) => {
  const upstream = await startUpstream();
  const portal = await startPortal({}, fixtureProducts(upstream.base));
  t.after(async () => { portal.stop(); await upstream.stop(); });
  const issued = issueTokenCli(portal.dir, { subject: 'logout-user', grants: ['alpha:customer'] });
  const loginRes = await login(portal.base, issued.token);
  const dash = await (await fetch(`${portal.base}/portal`, { headers: { cookie: loginRes.cookie } })).text();
  const csrf = extractHidden(dash, '_csrf');
  assert.ok(csrf);

  // Missing CSRF is rejected and session stays alive.
  const badLogout = await fetch(`${portal.base}/logout`, {
    method: 'POST',
    headers: { cookie: loginRes.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({}),
  });
  assert.equal(badLogout.status, 403);
  assert.equal((await fetch(`${portal.base}/portal`, { headers: { cookie: loginRes.cookie } })).status, 200);

  const goodLogout = await fetch(`${portal.base}/logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: loginRes.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf }),
  });
  assert.equal(goodLogout.status, 303);
  assert.equal(goodLogout.headers.get('location'), '/login');
  const clearCookie = goodLogout.headers.getSetCookie().find((c) => c.startsWith('stg_portal_session='));
  assert.match(clearCookie, /Max-Age=0/);
  const afterLogout = await fetch(`${portal.base}/portal`, { redirect: 'manual', headers: { cookie: loginRes.cookie } });
  assert.equal(afterLogout.status, 302);
});

test('CSRF protection rejects login POST without a valid form token', async (t) => {
  const portal = await startPortal({}, fixtureProducts('http://127.0.0.1:1'));
  t.after(() => portal.stop());
  const issued = issueTokenCli(portal.dir, { subject: 'csrf', grants: ['alpha:customer'] });
  const res = await fetch(`${portal.base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: issued.token, _csrf: 'wrong-token' }),
  });
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /error=csrf/);
  const state = JSON.parse(fs.readFileSync(path.join(portal.dir, 'portal-state.json'), 'utf8'));
  assert.equal(Object.keys(state.sessions).length, 0);
  assert.ok(state.authEvents.some((e) => e.type === 'csrf_rejected'));
});

test('rate limiting and brute-force lockout blocks repeated failures', async (t) => {
  const portal = await startPortal({
    PORTAL_AUTH_MAX_FAILURES: '2',
    PORTAL_AUTH_LOCKOUT_SECONDS: '60',
    PORTAL_AUTH_MAX_REQUESTS: '100',
  }, fixtureProducts('http://127.0.0.1:1'));
  t.after(() => portal.stop());
  const issued = issueTokenCli(portal.dir, { subject: 'lock', grants: ['alpha:customer'] });

  const first = await login(portal.base, 'stg.tok_aaaaaaaa.badsecretvalue1234567890123456');
  assert.equal(first.res.status, 303);
  const second = await login(portal.base, 'stg.tok_aaaaaaaa.badsecretvalue1234567890123456');
  assert.equal(second.res.status, 303);
  // Third attempt (even with a valid token) is locked.
  const third = await login(portal.base, issued.token);
  assert.equal(third.res.status, 303);
  assert.match(third.res.headers.get('location'), /error=rate/);

  const state = JSON.parse(fs.readFileSync(path.join(portal.dir, 'portal-state.json'), 'utf8'));
  assert.ok(state.authEvents.some((e) => e.type === 'rate_limited'));
});

test('HTTPS enforcement and secure cookie flags behind a trusted proxy', async (t) => {
  const portal = await startPortal({
    PORTAL_REQUIRE_HTTPS: 'true',
    PORTAL_TRUST_PROXY: 'true',
  }, fixtureProducts('http://127.0.0.1:1'));
  t.after(() => portal.stop());
  const issued = issueTokenCli(portal.dir, { subject: 'https', grants: ['alpha:customer'] });

  const plain = await fetch(`${portal.base}/`, { redirect: 'manual' });
  assert.equal(plain.status, 308);
  assert.match(plain.headers.get('location'), /^https:\/\//);

  const plainPost = await fetch(`${portal.base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(plainPost.status, 403);
  assert.equal((await plainPost.json()).error, 'https_required');

  const secureHome = await fetch(`${portal.base}/`, { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(secureHome.status, 200);
  assert.match(secureHome.headers.get('strict-transport-security'), /max-age=/);

  const loginPage = await fetch(`${portal.base}/login`, { headers: { 'x-forwarded-proto': 'https' } });
  const csrfCookie = getCookies(loginPage).stg_portal_csrf;
  const loginRes = await fetch(`${portal.base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'x-forwarded-proto': 'https',
      'content-type': 'application/x-www-form-urlencoded',
      cookie: `stg_portal_csrf=${csrfCookie}`,
    },
    body: new URLSearchParams({ token: issued.token, _csrf: csrfCookie }),
  });
  assert.equal(loginRes.status, 303);
  const sessionSetCookie = loginRes.headers.getSetCookie().find((c) => c.startsWith('stg_portal_session='));
  assert.match(sessionSetCookie, /Secure/);
  assert.match(sessionSetCookie, /HttpOnly/);
  assert.match(sessionSetCookie, /SameSite=Strict/);
});

test('service-to-service session introspection is key protected', async (t) => {
  const upstream = await startUpstream();
  const portal = await startPortal({ PORTAL_SERVICE_KEY: 'service-test-key-1234567890' }, fixtureProducts(upstream.base));
  t.after(async () => { portal.stop(); await upstream.stop(); });
  const issued = issueTokenCli(portal.dir, { subject: 'svc-user', grants: ['alpha:customer'] });
  const loginRes = await login(portal.base, issued.token);
  const sessionId = loginRes.cookies.stg_portal_session;

  const denied = await fetch(`${portal.base}/api/introspect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-portal-service-key': 'wrong-key' },
    body: JSON.stringify({ sessionId }),
  });
  assert.equal(denied.status, 401);

  const ok = await fetch(`${portal.base}/api/introspect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-portal-service-key': 'service-test-key-1234567890' },
    body: JSON.stringify({ sessionId }),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.subject, 'svc-user');
  assert.deepEqual(body.grants, ['alpha:customer']);
  assert.equal(body.sessionId, undefined);

  const invalid = await fetch(`${portal.base}/api/introspect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-portal-service-key': 'service-test-key-1234567890' },
    body: JSON.stringify({ sessionId: 'not-a-session' }),
  });
  assert.deepEqual(await invalid.json(), { authenticated: false });
});
