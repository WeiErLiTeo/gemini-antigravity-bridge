#!/usr/bin/env bash
# Example launcher: start local MCP server + Cloudflare Tunnel (Named or Quick, HTTP/2) + sync origin to Pages KV.
set -euo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
PORT="${PORT:-7676}"
PAGES_URL="${PAGES_URL:-https://your-mcp-proxy.pages.dev}"
ADMIN_SECRET="${ADMIN_SECRET:?Set ADMIN_SECRET before running}"
STATE_DIR="${HOME}/.local/share/devspace"
LOG_DIR="${STATE_DIR}/logs"

mkdir -p "$LOG_DIR"

TUNNEL=""
if [ -n "${CF_TUNNEL_TOKEN:-}" ] && [ -n "${CF_TUNNEL_DOMAIN:-}" ]; then
  TUNNEL="https://${CF_TUNNEL_DOMAIN#https://}"
  TUNNEL="${TUNNEL%/}"
  echo "== Starting cloudflared Named Tunnel (HTTP/2, multi-connection) =="
  nohup cloudflared tunnel --protocol http2 --edge-ip-version 4 --retries 8 --no-autoupdate \
    --logfile "${LOG_DIR}/tunnel.log" --loglevel info \
    run --token "${CF_TUNNEL_TOKEN}" \
    > /dev/null 2>&1 < /dev/null &
  echo $! > "${STATE_DIR}/tunnel.pid"
  for _ in $(seq 1 25); do
    grep -q "Registered tunnel connection" "${LOG_DIR}/tunnel.log" 2>/dev/null && break
    sleep 1
  done
else
  echo "== Starting cloudflared Quick Tunnel (HTTP/2) =="
  nohup cloudflared tunnel --url "http://127.0.0.1:${PORT}" --protocol http2 --edge-ip-version 4 --retries 8 --no-autoupdate \
    --logfile "${LOG_DIR}/tunnel.log" --loglevel info \
    > /dev/null 2>&1 < /dev/null &
  echo $! > "${STATE_DIR}/tunnel.pid"
  for _ in $(seq 1 30); do
    TUNNEL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "${LOG_DIR}/tunnel.log" | head -n 1 || true)"
    [ -n "$TUNNEL" ] && break
    sleep 1
  done
fi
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
echo "MCP Ready: ${PAGES_URL%/}/mcp (origin: ${TUNNEL})"
