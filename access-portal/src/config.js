import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(__dirname, '..');

function loadEnvFile(filepath) {
  if (!fs.existsSync(filepath)) return;
  const lines = fs.readFileSync(filepath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sep = trimmed.indexOf('=');
    if (sep === -1) continue;
    const key = trimmed.slice(0, sep).trim();
    if (!key || process.env[key] !== undefined) continue;
    let value = trimmed.slice(sep + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(path.join(process.cwd(), '.env'));
loadEnvFile(path.join(ROOT, '.env'));

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function boolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

export const config = {
  host: process.env.PORTAL_HOST || '127.0.0.1',
  port: intEnv('PORTAL_PORT', 4300),
  dataDir: path.resolve(process.env.PORTAL_DATA_DIR || path.join(ROOT, 'data')),
  productsFile: path.resolve(
    process.env.PORTAL_PRODUCTS_FILE || path.join(ROOT, 'config', 'products.json'),
  ),
  publicDir: path.join(ROOT, 'public'),
  sessionTtlSeconds: intEnv('PORTAL_SESSION_TTL_SECONDS', 3600),
  sessionIdleSeconds: intEnv('PORTAL_SESSION_IDLE_SECONDS', 0),
  requireHttps: boolEnv('PORTAL_REQUIRE_HTTPS', false),
  trustProxy: boolEnv('PORTAL_TRUST_PROXY', false),
  cookieDomain: process.env.PORTAL_COOKIE_DOMAIN || null,
  cookieName: 'stg_portal_session',
  csrfCookieName: 'stg_portal_csrf',
  serviceKey: process.env.PORTAL_SERVICE_KEY || null,
  maxFailures: intEnv('PORTAL_AUTH_MAX_FAILURES', 5),
  failureWindowSeconds: intEnv('PORTAL_AUTH_FAILURE_WINDOW_SECONDS', 300),
  lockoutSeconds: intEnv('PORTAL_AUTH_LOCKOUT_SECONDS', 900),
  maxRequests: intEnv('PORTAL_AUTH_MAX_REQUESTS', 30),
  requestWindowSeconds: intEnv('PORTAL_AUTH_REQUEST_WINDOW_SECONDS', 60),
};
