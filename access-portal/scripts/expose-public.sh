#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

touch .env
if grep -q '^PORTAL_HOST=' .env; then
  sed -i 's/^PORTAL_HOST=.*/PORTAL_HOST=0.0.0.0/' .env
else
  printf '\nPORTAL_HOST=0.0.0.0\n' >> .env
fi

systemctl restart stratagem-access-portal

PORT="${PORTAL_PORT:-$(grep '^PORTAL_PORT=' .env 2>/dev/null | cut -d= -f2- || true)}"
PORT="${PORT:-4300}"
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo "Portal is up: http://${IP}:${PORT}/login"
