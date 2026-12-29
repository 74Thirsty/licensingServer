import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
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

async function startPortal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-ticker-test-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORTAL_HOST: '127.0.0.1',
      PORTAL_PORT: String(port),
      PORTAL_DATA_DIR: dir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) break;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 75));
  }
  return { base, child, stop: () => { child.kill('SIGTERM'); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('portal serves the p5 crypto and stock ticker documents', async (t) => {
  const portal = await startPortal();
  t.after(portal.stop);

  const crypto = await fetch(`${portal.base}/ticker-crypto.html`);
  assert.equal(crypto.status, 200);
  const cryptoHtml = await crypto.text();
  assert.match(cryptoHtml, /p5@1\.9\.0/);
  assert.match(cryptoHtml, /api\.coingecko\.com/);
  assert.match(cryptoHtml, /AVAX/);
  assert.match(crypto.headers.get('content-security-policy'), /cdn\.jsdelivr\.net/);
  assert.match(crypto.headers.get('content-security-policy'), /api\.coingecko\.com/);

  const stocks = await fetch(`${portal.base}/ticker-stocks.html`);
  assert.equal(stocks.status, 200);
  const stocksHtml = await stocks.text();
  assert.match(stocksHtml, /finnhub\.io/);
  assert.match(stocksHtml, /NVDA/);
  assert.match(stocks.headers.get('content-security-policy'), /finnhub\.io/);
});

test('login page uses the single-file UI: inline style, embedded tickers, working form', async (t) => {
  const portal = await startPortal();
  t.after(portal.stop);

  const login = await fetch(`${portal.base}/login`);
  const html = await login.text();
  assert.ok(/<iframe[^>]+srcdoc="[^"]*Crypto Ticker/.test(html), 'crypto ticker embedded inline from the UI file');
  assert.ok(/<iframe[^>]+srcdoc="[^"]*Stocks Ticker/.test(html), 'stocks ticker embedded inline from the UI file');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(html), 'no external stylesheet may be linked');
  assert.ok(!/<script[^>]+src=/.test(html), 'no external scripts may be loaded');
  assert.match(html, /<style>/, 'inline style block from the UI file');
  assert.match(html, /href="data:image\/webp;base64,/, 'favicon from the UI file is kept');
  assert.match(html, /<form method="post" action="\/login"/, 'login form submits to /login');
  assert.ok(!/onsubmit=/.test(html), 'form is not disabled');
  assert.ok(!/<input[^>]+readonly/.test(html), 'credentials inputs are editable');
  assert.match(html, /name="_csrf" value="/, 'CSRF token is injected into the form');

  const csp = login.headers.get('content-security-policy');
  assert.match(csp, /style-src 'unsafe-inline'/, 'inline style allowed');
  assert.match(csp, /script-src 'unsafe-inline'/, 'inline ticker scripts allowed');
  assert.match(csp, /connect-src [^;]*api\.coingecko\.com/, 'ticker market fetch allowed');
  assert.match(csp, /frame-src 'self'/);
  assert.equal((await fetch(`${portal.base}/market`)).status, 404);
  assert.equal((await fetch(`${portal.base}/market.js`)).status, 404);
});

test('home page uses the same single-file UI shell', async (t) => {
  const portal = await startPortal();
  t.after(portal.stop);

  const res = await fetch(`${portal.base}/`);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(html), 'no external stylesheet may be linked');
  assert.match(html, /<style>/, 'inline style block from the UI file');
  assert.match(html, /href="data:image\/webp;base64,/, 'favicon from the UI file is kept');
  assert.ok(/<iframe[^>]+srcdoc="[^"]*Crypto Ticker/.test(html), 'crypto ticker embedded inline');
});
