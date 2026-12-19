# Setup and operations

## Existing MCPilot machine

The MCPilot key has already been migrated to `.mcpilot-token` without changing its value. Keep this file on the existing machine and do not include it in a ZIP or source control. The launcher will stop with an error if the file is missing; it will not silently replace the key.

1. Confirm Node.js is installed (`node --version`).
2. Double-click `..\StartMCPilot.vbs`; it starts MCPilot without elevation and leaves the browser closed. Open the dashboard manually when needed.
3. Open `http://127.0.0.1:7878/app`. Loopback browser requests sign in automatically unless `MCPILOT_REQUIRE_KEY_LOCALLY=1` is set; private LAN and public tunnel access always require the MCPilot key (and enabling Admin Mode requires the `.mcpilot-admin-hash` password when configured).
4. Use **Home**, **Tools**, **PC2**, and **Activity** for everyday tasks. Open the compact Settings menu for browser origins, upload size, request logging, and log rotation.
5. Use **PC2** to configure the other machine once, call its tools, and send or receive files. The peer key is held by MCPilot in a protected per-user file; it is never returned to the browser.

The watchdog is bound to `127.0.0.1:27878`. One limited-privilege `MCPilot_Watchdog` logon task starts it and asks Task Scheduler to retry if it exits. The watchdog supervises its own MCPilot and configured tunnel children; if another process already owns port 7878, it does not terminate that process. Use `..\kill-mcpilot.vbs` to stop MCPilot and only the watchdog's own process tree.

## Install on another machine (Windows, macOS, Linux — Smart App Control safe)

Copyright © 2026 **Kushal** · MIT License.

1. Open `/download` on a running MCPilot server (or extract `MCPilot-Portable.zip` / `MCPilot-Shareable.zip` to a permanent local folder).
2. **One-line terminal install (recommended — bypasses browser Mark-of-the-Web & Windows Smart App Control blocks):**
   - **Windows PowerShell:** `irm https://<your-host>/install.ps1 | iex`
   - **macOS / Linux:** `curl -fsSL https://<your-host>/install.sh | bash`
   Or from an extracted ZIP: double-click `SETUP.cmd` / `SETUP.bat` on Windows (runs `Unblock-File` first) or run `./setup.sh` on macOS/Linux.
3. Setup installs official signed runtimes (**Node.js LTS** and **Cloudflare `cloudflared`**) matching your OS and CPU architecture (`x64` / `ARM64`), creates a per-machine key with strict user-only permissions, configures Cloudflare Tunnel (**Quick HTTPS URL** `*.trycloudflare.com` by default, Tunnel Token, or `cloudflared tunnel login`), registers startup supervision, and runs `node mcpilot.cjs --self-check` plus a live `/health` probe.
4. Open `http://127.0.0.1:7878/app` (or the printed public `https://*.trycloudflare.com` URL). Starting MCPilot never leaks existing credentials: portable packages exclude this machine's keys, OAuth clients, logs, and Cloudflare credentials.

## MCP connections

Local Claude Desktop or another stdio client can launch `node mcpilot.cjs` from the project directory. The server reads the key from `.mcpilot-token`; stdio is intended for local clients.

Remote clients should use the server's OAuth authorization metadata at `/.well-known/oauth-authorization-server`. MCPilot supports dynamic client registration, exact redirect URI matching, Authorization Code + PKCE (S256), an explicit consent screen, and scoped access tokens. The client should request only the scopes it needs. For direct HTTP integrations, send `Authorization: Bearer <MCPILOT_KEY>`; never send the key as a query parameter.

## Settings and environment variables

The Settings screen persists non-secret values to `.mcpilot-config.json` and applies them immediately. It supports exact CORS origins, a 1 MiB–20 GiB upload limit, request logging, and a 1–50 MiB log rotation threshold. The file is excluded from the portable ZIP.

Environment variables override these settings where applicable:

- `MCPILOT_TOKEN` — server key source
- `MCPILOT_ALLOWED_ORIGINS` — comma-separated exact origins to add
- `MCPILOT_MAX_UPLOAD_BYTES` — upload limit in bytes
- `MCPILOT_PORT` — server port for the watchdog
- `MCPILOT_WATCHDOG_PORT` — local watchdog control/status port
- `MCPILOT_TRUSTED_PROXIES` — explicitly trusted proxy IP addresses

## Operational endpoints

- `GET /health` — minimal public service health
- `GET /api/status` — authenticated service/watchdog/tunnel status
- `GET /api/tools` and `POST /api/call` — authenticated tool catalog and runner
- `GET /api/logs` — authenticated recent server log lines
- `GET|POST /api/settings` — administrator-only configuration
- `GET|PUT|DELETE /api/peer` and `POST /api/peer/call`, `/api/peer/transfer` — server-side PC2 configuration and proxy operations
- `POST /api/upload`, `GET /api/download`, `GET /api/file-info` — scoped transfer operations
- `GET /app` — browser control room
- `GET http://127.0.0.1:27878/status` — local watchdog telemetry

## Troubleshooting

- **Key file missing:** restore the existing `.mcpilot-token` from your protected local backup. The existing-machine launcher intentionally does not mint a replacement.
- **Port 7878 conflict:** identify the process occupying the port and decide whether to stop it yourself. MCPilot will not kill an unknown listener.
- **Watchdog unavailable:** run `StartMCPilot.ps1` from the project folder and check `logs/watchdog.log`.
- **Tunnel not configured:** verify the tunnel UUID, credential-file path, and `cloudflared.exe` on this machine. The watchdog does not kill or adopt arbitrary Cloudflare processes.
- **Upload fails:** check the configured upload limit and available disk space; the destination is only replaced after final checksum verification.
