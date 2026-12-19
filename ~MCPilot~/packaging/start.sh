#!/usr/bin/env bash
# Copyright (c) 2026 Kushal — Start MCPilot background supervisor (macOS & Linux)
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${MCPILOT_PORT:-7878}"
WD_PORT="${MCPILOT_WATCHDOG_PORT:-27878}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  echo "[MCPilot] Already healthy at http://127.0.0.1:${PORT}/app"
  exit 0
fi

mkdir -p "${DIR}/logs"
nohup node "${DIR}/watchdog.cjs" >> "${DIR}/logs/watchdog.boot.log" 2>&1 < /dev/null &
echo "$!" > "${DIR}/logs/watchdog.pid"

for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "[MCPilot] Control Room ready: http://127.0.0.1:${PORT}/app"
    break
  fi
  sleep 0.5
done

if [ -f "${DIR}/.mcpilot-tunnel-quick" ] || [ -f "${DIR}/.mcpilot-tunnel-token" ]; then
  for _ in $(seq 1 24); do
    if [ -f "${DIR}/logs/active-url.txt" ]; then
      URL="$(tr -d '\r\n' < "${DIR}/logs/active-url.txt")"
      if [ -n "$URL" ]; then
        echo "[MCPilot] Public Tunnel: ${URL}"
        break
      fi
    fi
    sleep 0.5
  done
fi
echo "[MCPilot] Token stored securely at: ${DIR}/.mcpilot-token"
