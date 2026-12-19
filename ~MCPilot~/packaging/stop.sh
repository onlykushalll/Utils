#!/usr/bin/env bash
# Copyright (c) 2026 Kushal — Stop MCPilot supervisor (macOS & Linux)
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WD_PORT="${MCPILOT_WATCHDOG_PORT:-27878}"

if [ -f "${DIR}/.mcpilot-token" ] && command -v curl >/dev/null 2>&1; then
  TOKEN="$(tr -d '\r\n' < "${DIR}/.mcpilot-token")"
  curl -fsS -X POST -H "Authorization: Bearer ${TOKEN}" "http://127.0.0.1:${WD_PORT}/stop" >/dev/null 2>&1 || true
fi

if [ -f "${DIR}/logs/watchdog.pid" ]; then
  PID="$(tr -d '\r\n' < "${DIR}/logs/watchdog.pid")"
  [ -n "$PID" ] && kill "$PID" >/dev/null 2>&1 || true
  rm -f "${DIR}/logs/watchdog.pid"
fi
echo "[MCPilot] Stopped."
