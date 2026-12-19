#!/usr/bin/env bash
# Copyright (c) 2026 Kushal — MCPilot Cross-Platform Setup (macOS & Linux)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TUNNEL_MODE="${MCPILOT_TUNNEL_MODE:-quick}"
TUNNEL_TOKEN="${MCPILOT_TUNNEL_TOKEN:-}"
PORT="${MCPILOT_PORT:-7878}"
START_NOW="${MCPILOT_START:-1}"
INSTALL_DEPS="${MCPILOT_INSTALL_DEPS:-1}"

log() { printf '[MCPilot] %s\n' "$*"; }
warn() { printf '[MCPilot][warn] %s\n' "$*" >&2; }

OS="$(uname -s)"
ARCH="$(uname -m)"
log "Detected system: ${OS} (${ARCH}) in ${DIR}"

have_cmd() { command -v "$1" >/dev/null 2>&1; }

ensure_node() {
  if have_cmd node; then
    local major
    major="$(node -p "parseInt(process.versions.node.split('.')[0], 10)" 2>/dev/null || echo 0)"
    if [ "$major" -ge 18 ]; then
      log "Node.js $(node -v) already available."
      return 0
    fi
  fi
  [ "$INSTALL_DEPS" = "1" ] || { warn "Node.js 18+ required."; exit 1; }
  log "Installing Node.js LTS..."
  if [ "$OS" = "Darwin" ]; then
    if have_cmd brew; then
      brew install node@22 || brew install node
      brew link --overwrite node@22 >/dev/null 2>&1 || true
    else
      warn "Homebrew not found. Install Node.js LTS from https://nodejs.org or install Homebrew first."
      exit 1
    fi
  elif have_cmd apt-get; then
    sudo apt-get update -y && sudo apt-get install -y ca-certificates curl gnupg nodejs npm || true
  elif have_cmd dnf; then
    sudo dnf install -y nodejs
  elif have_cmd pacman; then
    sudo pacman -Sy --noconfirm nodejs npm
  elif have_cmd apk; then
    sudo apk add --no-cache nodejs npm
  else
    warn "No supported package manager found for automatic Node.js install. Please install Node.js 18+."
    exit 1
  fi
  have_cmd node || { warn "Node.js installation failed."; exit 1; }
}

ensure_cloudflared() {
  if [ "$TUNNEL_MODE" = "local" ] || [ "$TUNNEL_MODE" = "none" ]; then
    return 0
  fi
  if have_cmd cloudflared; then
    log "cloudflared $(cloudflared --version 2>/dev/null | head -n1) already available."
    return 0
  fi
  [ "$INSTALL_DEPS" = "1" ] || { warn "cloudflared not found; tunnel will stay disabled until installed."; return 0; }
  log "Installing official Cloudflare cloudflared (${OS}/${ARCH})..."
  if [ "$OS" = "Darwin" ]; then
    if have_cmd brew; then
      brew install cloudflared && return 0
    fi
  fi
  local bin_dir="$HOME/.local/bin"
  mkdir -p "$bin_dir"
  local cf_url=""
  if [ "$OS" = "Linux" ]; then
    case "$ARCH" in
      x86_64|amd64) cf_url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" ;;
      aarch64|arm64) cf_url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64" ;;
      armv7l|armhf) cf_url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-armhf" ;;
    esac
  elif [ "$OS" = "Darwin" ]; then
    case "$ARCH" in
      x86_64|amd64) cf_url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-amd64.tgz" ;;
      arm64|aarch64) cf_url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-arm64.tgz" ;;
    esac
  fi
  if [ -n "$cf_url" ]; then
    if [[ "$cf_url" == *.tgz ]]; then
      curl -fsSL "$cf_url" | tar -xz -C "$bin_dir"
    else
      curl -fsSL "$cf_url" -o "$bin_dir/cloudflared"
    fi
    chmod +x "$bin_dir/cloudflared"
    export PATH="$bin_dir:$PATH"
    log "Installed cloudflared to $bin_dir/cloudflared"
  else
    warn "Unsupported arch ${OS}/${ARCH} for automatic cloudflared binary; install manually if needed."
  fi
}

ensure_node
ensure_cloudflared

TOKEN_FILE="${DIR}/.mcpilot-token"
if [ ! -f "$TOKEN_FILE" ]; then
  umask 077
  node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))' > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  log "Generated per-machine key at .mcpilot-token (chmod 600; not printed for safety)."
else
  chmod 600 "$TOKEN_FILE" || true
  log "Preserving existing .mcpilot-token."
fi

rm -f "${DIR}/.mcpilot-tunnel-quick" "${DIR}/.mcpilot-tunnel-off"
if [ -n "$TUNNEL_TOKEN" ]; then
  umask 077
  printf '%s' "$TUNNEL_TOKEN" > "${DIR}/.mcpilot-tunnel-token"
  chmod 600 "${DIR}/.mcpilot-tunnel-token"
  log "Configured Cloudflare named tunnel token (.mcpilot-tunnel-token)."
elif [ "$TUNNEL_MODE" = "login" ]; then
  cloudflared tunnel login
  log "Completed Cloudflare browser login; configure ~/.cloudflared/config.yml if routing a custom hostname."
elif [ "$TUNNEL_MODE" = "local" ] || [ "$TUNNEL_MODE" = "none" ]; then
  : > "${DIR}/.mcpilot-tunnel-off"
  log "Configured local-only mode (.mcpilot-tunnel-off)."
else
  : > "${DIR}/.mcpilot-tunnel-quick"
  log "Enabled zero-account Cloudflare Quick HTTPS Tunnel (trycloudflare.com)."
fi

chmod +x "${DIR}/setup.sh" "${DIR}/start.sh" "${DIR}/stop.sh" 2>/dev/null || true

log "Running MCPilot self-check..."
node "${DIR}/mcpilot.cjs" --self-check

if [ "$OS" = "Darwin" ] && [ -d "$HOME/Library/LaunchAgents" ]; then
  PLIST="$HOME/Library/LaunchAgents/dev.kushal.mcpilot.plist"
  cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.kushal.mcpilot</string>
  <key>ProgramArguments</key><array><string>$(command -v node)</string><string>${DIR}/watchdog.cjs</string></array>
  <key>WorkingDirectory</key><string>${DIR}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
PLISTEOF
  log "Registered LaunchAgent: ${PLIST}"
elif [ "$OS" = "Linux" ] && have_cmd systemctl && [ -d "$HOME/.config/systemd/user" ] || [ "$OS" = "Linux" ]; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/mcpilot.service" <<UNITEOF
[Unit]
Description=MCPilot Watchdog & Tunnel Supervisor (Kushal)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${DIR}
ExecStart=$(command -v node) ${DIR}/watchdog.cjs
Restart=always
RestartSec=5
Environment=MCPILOT_PORT=${PORT}

[Install]
WantedBy=default.target
UNITEOF
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  systemctl --user enable mcpilot.service >/dev/null 2>&1 || true
  log "Registered user systemd unit: ~/.config/systemd/user/mcpilot.service"
fi

if [ "$START_NOW" = "1" ]; then
  MCPILOT_PORT="$PORT" bash "${DIR}/start.sh"
fi
