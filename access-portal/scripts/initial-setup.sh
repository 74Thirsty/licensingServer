#!/usr/bin/env bash
set -euo pipefail

# Interactive first-run setup for the Stratagem Access Portal.
# This script writes configuration and may issue one token when no active token
# exists. It never starts, stops, or restarts a service.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT_DIR/.env"
DEFAULT_DATA_DIR="$ROOT_DIR/data"
CHECK_ONLY=false
cd "$ROOT_DIR"

if [[ "${1:-}" == "--check-only" ]]; then
  CHECK_ONLY=true
elif [[ "${1:-}" != "" ]]; then
  echo "Usage: $0 [--check-only]" >&2
  exit 2
fi

die() {
  echo "Setup stopped: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"
}

env_value() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 0
  awk -F= -v key="$key" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$ENV_FILE"
}

upsert_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
  awk -F= -v key="$key" -v value="$value" '
    BEGIN { replaced = 0 }
    $1 == key {
      if (!replaced) { print key "=" value; replaced = 1 }
      next
    }
    { print }
    END { if (!replaced) print key "=" value }
  ' "$ENV_FILE" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

ask() {
  local prompt="$1" default="${2:-}" answer
  if [[ -n "$default" ]]; then
    read -r -p "$prompt [$default]: " answer
    printf '%s' "${answer:-$default}"
  else
    read -r -p "$prompt: " answer
    printf '%s' "$answer"
  fi
}

require_command node
[[ -f "$ROOT_DIR/package.json" ]] || die "Not an Access Portal checkout: $ROOT_DIR"
[[ "$(node -p "process.versions.node.split('.')[0]")" -ge 20 ]] || die "Node.js 20 or newer is required"

if [[ ! -f "$ENV_FILE" ]]; then
  if $CHECK_ONLY; then
    echo "Configuration file is missing: $ENV_FILE"
    exit 1
  fi
  touch "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

if $CHECK_ONLY; then
  export PORTAL_DATA_DIR="${PORTAL_DATA_DIR:-$(env_value PORTAL_DATA_DIR)}"
  export PORTAL_DATA_DIR="${PORTAL_DATA_DIR:-$DEFAULT_DATA_DIR}"
  echo "Access Portal setup check"
  echo "  root:      $ROOT_DIR"
  echo "  data dir:  $PORTAL_DATA_DIR"
  echo "  state file: $PORTAL_DATA_DIR/portal-state.json"
  [[ -d "$PORTAL_DATA_DIR" ]] || { echo "  status:    missing data directory"; exit 1; }
  [[ -f "$PORTAL_DATA_DIR/portal-state.json" ]] || { echo "  status:    missing state file"; exit 1; }
  PORTAL_DATA_DIR="$PORTAL_DATA_DIR" node "$ROOT_DIR/scripts/list-tokens.js"
  echo "  status:    configuration and token inventory readable"
  exit 0
fi

echo "Stratagem Access Portal — initial setup"
echo "This wizard edits only $ENV_FILE and creates no service processes."
echo

if [[ -f "$ENV_FILE" && -s "$ENV_FILE" ]]; then
  backup="$ENV_FILE.bak.$(date -u +%Y%m%dT%H%M%SZ)"
  cp -p "$ENV_FILE" "$backup"
  echo "Created reversible configuration backup: $backup"
fi

data_dir="$(ask 'Persistent state directory' "$(env_value PORTAL_DATA_DIR || true)")"
data_dir="${data_dir:-$DEFAULT_DATA_DIR}"
if [[ "$data_dir" != /* ]]; then data_dir="$ROOT_DIR/$data_dir"; fi
mkdir -p "$data_dir"
chmod 700 "$data_dir"
upsert_env PORTAL_DATA_DIR "$data_dir"
export PORTAL_DATA_DIR="$data_dir"

host="$(ask 'Bind host' "$(env_value PORTAL_HOST || true)")"
upsert_env PORTAL_HOST "${host:-127.0.0.1}"

port="$(ask 'Bind port' "$(env_value PORTAL_PORT || true)")"
[[ "$port" =~ ^[0-9]+$ ]] && ((port > 0 && port < 65536)) || die "Port must be between 1 and 65535"
upsert_env PORTAL_PORT "$port"

trust_proxy="$(ask 'Trust reverse-proxy headers? (true/false)' "$(env_value PORTAL_TRUST_PROXY || true)")"
[[ "$trust_proxy" == true || "$trust_proxy" == false ]] || die "PORTAL_TRUST_PROXY must be true or false"
upsert_env PORTAL_TRUST_PROXY "$trust_proxy"

require_https="$(ask 'Require HTTPS? (true/false)' "$(env_value PORTAL_REQUIRE_HTTPS || true)")"
[[ "$require_https" == true || "$require_https" == false ]] || die "PORTAL_REQUIRE_HTTPS must be true or false"
upsert_env PORTAL_REQUIRE_HTTPS "$require_https"

echo
echo "Registered product destinations are optional. Leave blank to preserve the current value."
for pair in \
  "PORTAL_URL_SHOPSAAVY|ShopSaavy" \
  "PORTAL_URL_TECHSITE_CONTROL|tech-site control" \
  "PORTAL_URL_N8N|n8n" \
  "PORTAL_URL_STRATAGEM_TRADER|Stratagem Trader" \
  "PORTAL_URL_HPCC|HPCC" \
  "PORTAL_URL_STRATAGEM_SWARM_BRIDGE|Swarm Bridge"; do
  key="${pair%%|*}"
  label="${pair#*|}"
  current="$(env_value "$key" || true)"
  answer="$(ask "$label URL" "$current")"
  [[ -n "$answer" ]] && upsert_env "$key" "$answer"
done

echo
echo "Current access-token inventory:"
PORTAL_DATA_DIR="$data_dir" node "$ROOT_DIR/scripts/list-tokens.js"

active_count="$(PORTAL_DATA_DIR="$data_dir" node --input-type=module - <<'NODE'
import { loadState } from './src/store.js';
const now = Date.now();
const state = loadState();
const active = Object.values(state.tokens || {}).filter((token) =>
  !token.revokedAt && (!token.expiresAt || Date.parse(token.expiresAt) > now),
);
console.log(active.length);
NODE
)"

if [[ "$active_count" == 0 ]]; then
  echo
  echo "No active access token exists. One owner token can be issued now."
  subject="$(ask 'Owner subject' 'owner')"
  grants="$(ask 'Owner grants' 'licensing-server:admin')"
  label="$(ask 'Token label' 'owner portal access')"
  echo
  PORTAL_DATA_DIR="$data_dir" node "$ROOT_DIR/scripts/issue-token.js" \
    --subject "$subject" --grants "$grants" --label "$label" --ttl-days 30
else
  echo "An active token already exists; no duplicate token was issued."
fi

echo
echo "Setup complete. No service was started or restarted."
echo "Next: start the existing service through its approved deployment mechanism, then verify /healthz and /login."
