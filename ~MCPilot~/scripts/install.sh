#!/usr/bin/env bash
# Copyright (c) 2026 Kushal — MCPilot Cross-System Installer (macOS & Linux)
set -euo pipefail

ORIGIN="${MCPILOT_ORIGIN:-__MCPILOT_ORIGIN__}"
INSTALL_DIR="${MCPILOT_DIR:-$HOME/MCPilot}"

case "$ORIGIN" in
  ""|*MCPILOT_ORIGIN*)
    echo "[MCPilot] Error: MCPILOT_ORIGIN not set." >&2
    exit 1
    ;;
esac

echo "================================================================"
echo "  MCPilot Smart Installer  |  Copyright (c) 2026 Kushal"
echo "================================================================"
echo "[MCPilot] Source     : $ORIGIN"
echo "[MCPilot] InstallDir : $INSTALL_DIR"

TMP_ZIP="$(mktemp /tmp/mcpilot-portable.XXXXXX.zip)"
STAGE_DIR="$(mktemp -d /tmp/mcpilot-stage.XXXXXX)"
cleanup() { rm -rf "$TMP_ZIP" "$STAGE_DIR"; }
trap cleanup EXIT

curl -fsSL "${ORIGIN}/download/MCPilot-Portable.zip" -o "$TMP_ZIP"

INFO_JSON="$(curl -fsSL "${ORIGIN}/download/info.json")"
EXPECTED_SHA="$(printf '%s' "$INFO_JSON" | grep -oE '"sha256"[[:space:]]*:[[:space:]]*"[a-f0-9]{64}"' | head -n1 | sed -E 's/.*"([a-f0-9]{64})".*/\1/' || true)"
if [ -n "$EXPECTED_SHA" ]; then
  ACTUAL_SHA=""
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA="$(sha256sum "$TMP_ZIP" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL_SHA="$(shasum -a 256 "$TMP_ZIP" | awk '{print $1}')"
  fi
  if [ -n "$ACTUAL_SHA" ] && [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    echo "[MCPilot] SHA-256 verification failed! Expected $EXPECTED_SHA, got $ACTUAL_SHA" >&2
    exit 1
  fi
  echo "[MCPilot] SHA-256 verified (${EXPECTED_SHA:0:12}...)"
fi

if command -v unzip >/dev/null 2>&1; then
  unzip -oq "$TMP_ZIP" -d "$STAGE_DIR"
elif command -v python3 >/dev/null 2>&1; then
  python3 -m zipfile -e "$TMP_ZIP" "$STAGE_DIR"
else
  echo "[MCPilot] Either unzip or python3 is required to extract MCPilot-Portable.zip." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
for item in "$STAGE_DIR"/*; do
  name="$(basename "$item")"
  case "$name" in
    .mcpilot-token|.mcpilot-admin-hash|.mcpilot-config.json|.mcpilot-policy.json|.mcpilot-oauth-clients.json|.mcpilot-peer.json|.mcpilot-tunnel-token|.mcpilot-tunnel-host|config.yml|credentials.json)
      [ -e "$INSTALL_DIR/$name" ] && continue
      ;;
    logs)
      [ -d "$INSTALL_DIR/logs" ] && continue
      ;;
  esac
  cp -R "$item" "$INSTALL_DIR/"
done

exec bash "$INSTALL_DIR/setup.sh"
