# Universal Licensing Server Setup

## Stack
- Node.js 20+
- HTTP API served by `src/server.js`
- JSON state backend (`data.json` by default)

## What secret is actually required?
- There is no OpenAI/Anthropic/third-party API key in this repo.
- The only required secret for admin operations is `ADMIN_TOKEN`.
- `ADMIN_TOKEN` gates `/v1/admin/*` and the `/admin` browser UI.
- `DEVICE_SALT` is also required in practice because device fingerprints are salted before hashing.

## Environment
```bash
export ADMIN_TOKEN=$(openssl rand -hex 32)
export DEVICE_SALT=$(openssl rand -hex 32)
export PORT=4000
```

## Install + Run
```bash
npm install
npm start
```

If you used `./scripts/setup.sh`, it created `.env` and the server now auto-loads it on boot. You do not need `source .env` first anymore.

## Setup script behavior
```bash
./scripts/setup.sh
```

What it does:
- installs dependencies
- creates `.env` if missing
- optionally runs a temporary smoke test

What it does not do:
- it does not keep the backend running after the script exits unless you pass `--start`
- it does not pre-create a product/license because those are runtime records in `data.json`

If you want the script to finish by starting the backend:

```bash
./scripts/setup.sh --start
```

## Bootstrapping
1. Create product (`POST /v1/admin/products`).
2. Create license (`POST /v1/admin/licenses`).
3. Activate device (`POST /v1/activate`).
4. Validate on launch (`POST /v1/validate`).
5. Optional: issue offline token (`POST /v1/offline-token`).

## cURL examples
```bash
curl -X POST http://localhost:4000/v1/admin/products \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"DesktopPro","policy_defaults":{"max_devices":3,"offline_grace_days":14,"check_in_interval_hours":12,"features":{"tier":"pro"}}}'
```

```bash
curl -X POST http://localhost:4000/v1/admin/licenses \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"product_id":"<PRODUCT_ID>","type":"subscription","expires_at":"2031-01-01T00:00:00.000Z","metadata":{"features":{"tier":"pro"}},"customer":{"email":"dev@example.com"}}'
```

```bash
curl -X POST http://localhost:4000/v1/activate -H 'content-type: application/json' \
  -d '{"product_id":"<PRODUCT_ID>","license_key":"<LICENSE_KEY>","device_fingerprint":"install-id-abc"}'
```

```bash
curl -X POST http://localhost:4000/v1/validate -H 'content-type: application/json' \
  -d '{"product_id":"<PRODUCT_ID>","license_key":"<LICENSE_KEY>","device_fingerprint":"install-id-abc","app_version":"2.4.0"}'
```

## Production notes
- Put the API behind TLS-only ingress.
- Replace bearer admin auth with OIDC or mTLS if you need operator identity and revocation.
- Move persisted state to Postgres and centralized rate-limit counters/lockouts to Redis.
- Rotate per-product Ed25519 keys with public-key overlap during migration windows.
- Export and archive `/v1/admin/export/audit.csv` regularly.

## Run persistently with systemd (Linux VPS)

The repository includes `deploy/licensing-server.service` for the deployment path `/opt/licensing-server`. systemd keeps the Node process running after the SSH session closes and starts it automatically at boot.

This service uses the existing `.env` loaded by `src/env.js` from the working directory. It does not generate or modify `.env`, tokens, signing keys, or `data.json`. Do not run `scripts/setup.sh` as part of this procedure.

Before installation, confirm that the deployment path contains `src/server.js`, `node_modules`, and the existing `.env`; confirm Node is available at `/usr/bin/node` or another directory in the service PATH; and check whether port 4000 is already occupied. If the server is already running, do not start a second instance.

On the VPS, from the deployed repository directory:

```bash
cd /opt/licensing-server
test -f src/server.js && test -f .env && test -d node_modules
command -v node
ss -ltnp 'sport = :4000'
```

If `/etc/systemd/system/licensing-server.service` already exists, inspect and preserve it rather than overwriting it. If it does not exist and port 4000 is not already occupied, install and start the unit:

```bash
install -m 0644 deploy/licensing-server.service /etc/systemd/system/licensing-server.service
systemctl daemon-reload
systemctl enable --now licensing-server
systemctl is-active licensing-server
systemctl is-enabled licensing-server
curl -fsS http://127.0.0.1:4000/healthz
```

The final health check should return `{"ok":true}`. These commands do not reboot the VPS. If Node is not found in the service PATH, update only the unit's `ExecStart` to the actual absolute Node executable path before enabling the service.
