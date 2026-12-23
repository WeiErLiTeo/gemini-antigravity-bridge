#!/usr/bin/env bash
# Example launcher: start local MCP server + Cloudflare Tunnel + sync origin to Pages KV.
set -euo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
PORT="${PORT:-7676}"
PAGES_URL="${PAGES_URL:-https://your-mcp-proxy.pages.dev}"
ADMIN_SECRET="${ADMIN_SECRET:?Set ADMIN_SECRET before running}"
STATE_DIR="${HOME}/.local/share/devspace"
LOG_DIR="${STATE_DIR}/logs"

mkdir -p "$LOG_DIR"

echo "== Starting cloudflared quick tunnel =="
nohup cloudflared tunnel --url "http://127.0.0.1:${PORT}" --protocol http2 --no-autoupdate \
  > "${LOG_DIR}/tunnel.log" 2>&1 < /dev/null &
echo $! > "${STATE_DIR}/tunnel.pid"

TUNNEL=""
for _ in $(seq 1 30); do
  TUNNEL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "${LOG_DIR}/tunnel.log" | head -n 1 || true)"
  [ -n "$TUNNEL" ] && break
  sleep 1
done
[ -n "$TUNNEL" ] || { echo "ERROR: Failed to obtain tunnel URL" >&2; exit 1; }

echo "== Starting MCP server on 127.0.0.1:${PORT} =="
cd "$APP_DIR"
nohup node dist/cli.js serve > "${LOG_DIR}/server.log" 2>&1 < /dev/null &
echo $! > "${STATE_DIR}/server.pid"

for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1 && break
  sleep 0.5
done

echo "== Syncing tunnel origin to Cloudflare Pages KV =="
curl -fsS -X POST "${PAGES_URL%/}/__set_origin" \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  -H "Content-Type: application/json" \
  -d "{\"origin\":\"${TUNNEL}\"}"

echo ""
echo "MCP Ready: ${PAGES_URL%/}/mcp"
