# MCPilot

MCPilot is a Windows-first MCP server with local tools, a native Rust Win32 accelerator (`bin/mcpilot-native.exe`), streaming file transfer, OAuth 2.1 authorization, and a lightweight browser control room. Build **4.4.0** exposes 104 tools over stdio and Streamable HTTP (supporting `?profile=core`, `?toolsets=`, `search_tools`, JSON-RPC batch arrays, `unlimited: true` uncapped reads, and warm PowerShell + Rust pooling), including separate `terminal_powershell`, `terminal_cmd`, `terminal_execute_command`, `terminal_run_code`, and `desktop_launch_process` tools alongside `web_search` and `web_fetch`.

## Control room

Open `http://127.0.0.1:7878/app` on this machine. For another device on your private LAN, use `http://<MCPilot-PC-LAN-IP>:7878/app`. Both sign in automatically; the public tunnel requires the MCPilot key.

The control room has four main areas: **Home**, **Tools**, **PC2**, and **Activity**. A compact Settings menu contains security and configuration controls. It includes:

- Live server and watchdog status, plus the Cloudflare tunnel state
- Searchable 104-tool catalog with schema-based inputs and confirmation for actions that change the PC
- One PC2 workspace for remote calls, connection status, and verified file sending/receiving
- Recent activity and server logs
- Settings for browser origins, upload limits, request logging, and log rotation
- Subtle status and progress motion that respects reduced-motion preferences

Run `node mcpilot.cjs --self-check` to verify that all 104 registered tools have handlers and valid required-field schemas. Legacy tool names (`terminal_powershell_run`, `shell_execute`, `capture_web_screenshot`, `run_shell`, etc.) remain supported transparently as aliases. The catalog consolidates duplicate scrapers and keeps clean domain separation (`terminal_*`, `desktop_*`, `file_*`, `web_*`, `system_*`, `utils_*`, `admin_*`). `web_search` and `web_fetch` are built in, need no separate server process, and block private or reserved network targets. Background process output is capped at 256 KiB per process so a long-running command cannot grow MCPilot's memory without limit.

- **Two-Tier Privilege Separation & Mandatory Admin Gate:** Run `scripts\Configure-Elevation.ps1` once from an Administrator PowerShell prompt so `MCPilot_Watchdog` runs with `RunLevel Highest` as a local privileged broker (`127.0.0.1:27878`), while `mcpilot.cjs` (`node.exe`) and `cloudflared.exe` are spawned de-elevated at Medium Integrity (`BUILTIN\Administrators` disabled) via `bin\mcpilot-native.exe --run-deelevated`. Normal tool calls run at zero-latency directly in MCPilot; all admin actions (`registry_*`, `service_*`, `scheduled_task_create`, `env_set`, `kill_port`, `kill_process`, and `elevated: true`) strictly require `toggle_admin_mode` with a 15-minute sliding idle auto-lock (`MCPILOT_ADMIN_IDLE_MS`).
- **Salted Admin Password Gate, Process & Command Protection:** When `.mcpilot-admin-hash` (salted `scrypt` hash) is present, enabling `toggle_admin_mode` requires the admin password guarded by progressive global and per-IP brute-force lockout. Core runtime/watchdog/native/tunnel PIDs and processes are protected against self/peer termination, and destructive/offensive commands (LSASS/credential dumps, security tampering, boot/hive destruction, token/key reads) are banned in `commandPolicy`. Both `/app` login, admin unlock, and `/authorize` OAuth consent disable browser password autofill (`autocomplete="one-time-code"` with CSS dot masking).
- **Zero-Throttle Valid Calls + Perimeter Rate Limits:** Valid authenticated `/mcp` and `/api/call` tool requests have zero per-call rate throttling, while authentication/OAuth/unauthenticated endpoints enforce strict Host header validation (`421`), sliding-window rate limits (`429 Retry-After`), IP lockouts (including loopback), SSRF guards, and self-file overwrite protection.

## Start and stop

- Double-click `..\StartMCPilot.vbs` to start MCPilot without elevation. It does not open a browser. Open `http://127.0.0.1:7878/app` when you want the control room. If an older version is still running, use `..\kill-mcpilot.vbs` first.
- One `MCPilot_Watchdog` Task Scheduler task starts the watchdog at sign-in and restarts it after a crash. The task runs as the current user with limited privileges.
- Double-click `..\kill-mcpilot.vbs` to stop MCPilot and the child processes started by its watchdog. It does not kill unrelated Node, Cloudflare, ngrok, or zrok processes.
- The watchdog reports status at `http://127.0.0.1:27878/status`; its restart endpoint accepts only a local request with the server key.
- The dashboard's restart control asks the watchdog to restart its own MCPilot child. An unrelated process occupying port 7878 is left untouched.

The dashboard is static HTML, CSS, and JavaScript served by the existing MCPilot process; it does not add a second server process. The UI starts only when opened in a browser. Its tab polls service status every 20 seconds and activity only while that area is open. Automatic sign-in is limited to same-origin loopback or private-LAN requests; public tunnel access remains key protected.

The existing key remains in `.mcpilot-token` on this machine. The launcher does not regenerate it. The file is excluded from portable packages and should remain protected by Windows file permissions. `MCPILOT_TOKEN` can be used for managed deployments; `MCPILOT_ALLOWED_ORIGINS`, `MCPILOT_MAX_UPLOAD_BYTES`, `MCPILOT_PORT`, and `MCPILOT_WATCHDOG_PORT` support deployment overrides.

## Transports and API

- Local MCP over stdio: `node mcpilot.cjs`
- Streamable HTTP MCP: `http://127.0.0.1:7878/mcp`
- Legacy SSE: `/sse` and `/message`
- Health: `/health` (minimal public response)
- Authenticated tools: `/api/tools`, `/api/call`
- Authenticated status and settings: `/api/status`, `/api/settings`
- Logs: `/api/logs`
- Streaming transfers: `/api/upload`, `/api/download`, `/api/file-info`
- PC2 proxy: `/api/peer`, `/api/peer/status`, `/api/peer/tools`, `/api/peer/call`, `/api/peer/transfer`
- Browser app: `/app`

### Connect an AI client

For Claude Desktop on this PC, merge the `mcpServers` object from `mcpilot_claude_config.json` into Claude Desktop's MCP configuration, then restart Claude Desktop. The snippet points to this installation and contains no key; MCPilot reads its protected local key file itself.

For a remote MCP client, add `https://mcp.kushalneedsmcp.online/mcp` as a **Streamable HTTP** server and complete the discovered OAuth flow. Use the MCPilot key only on MCPilot's consent screen. Clients that only support a protected bearer credential may use `Authorization: Bearer <MCPILOT_KEY>` in their secret store. Never put the key in a URL, shared config, or browser storage.

HTTP requests use `Authorization: Bearer <MCPILOT_KEY>`. Do not put credentials in URLs. OAuth clients use the authorization server metadata, dynamic client registration, Authorization Code + PKCE, explicit user consent, and scoped signed access tokens. The shared MCPilot key is never returned as an OAuth token.

## Security behavior

- HTTP tool dispatch and file routes require authentication and enforce read/write/admin scopes.
- Elevated command and process-control tools, generic `http_request`, and headless web screenshots require admin scope. Write operations do not retry automatically.
- Browser sign-in exchanges the entered key for an HttpOnly, SameSite session cookie. The page does not store the key.
- CORS accepts same-origin traffic and exact configured origins; wildcard credentialed CORS is disabled.
- Public health responses contain only service, version, and protocol.
- Uploads stage data and verify checksums before committing; existing destinations require an explicit overwrite confirmation.
- Remote file transfers require HTTPS except for loopback, and download credentials are never sent in a URL.
- PC2 credentials stay in the MCPilot server's protected per-user peer profile; the browser receives only the peer label and URL.
- Public web fetch tools reject private, local, and reserved network addresses, including redirect targets.
- Local configuration and OAuth client registrations are ignored by portable packaging.

## Portable package & cross-system installer

Visit `/download` on any running MCPilot instance (or tunnel URL) for smart OS-aware installation across **Windows (10/11, x64 & ARM64, Smart App Control safe)**, **macOS**, and **Linux**:

- **Zero-EXE / Smart App Control safe:** `MCPilot-Portable.zip` contains zero custom unsigned `.exe` binaries — installers run solely through trusted OS interpreters (`cmd.exe`, `powershell.exe`, `bash`) and official vendor-signed runtimes (`OpenJS.NodeJS.LTS`, `Cloudflare.cloudflared`).
- **One-line terminal deploy:** `irm https://<your-host>/install.ps1 | iex` (Windows) or `curl -fsSL https://<your-host>/install.sh | bash` (macOS / Linux) auto-installs dependencies, verifies SHA-256 checksums, provisions a Cloudflare Tunnel (`trycloudflare.com` quick HTTPS tunnel out of the box, Cloudflared Tunnel Token, or `cloudflared tunnel login`), runs `--self-check`, and starts MCPilot cleanly.

## License & authorship

Authored and maintained by **Kushal**.  
Copyright © 2026 Kushal. Released under the [MIT License](LICENSE).

## Project structure

- `mcpilot.cjs`, `mcpilot-runtime.cjs`, `mcpilot-oauth.cjs`, `watchdog.cjs` — slim CLI bootstrap, elastic PS/Rust execution runtime (`1 -> 5` auto-retiring worker pool, FIFO path/repo locks, `?profile=core|dev|web|desktop`), OAuth 2.1 handler, and self-healing process supervisor
- `src/` — modular server domains (`catalog.cjs`, `security.cjs`, `health.cjs`, `peer.cjs`, `web.cjs`, `http.cjs`, `shared.cjs`, and `tools/{files,system,utils,index}.cjs`)
- `native/` & `bin/mcpilot-native.exe` — zero-dependency Rust Win32 native worker (sub-millisecond window, app, clipboard, display, taskbar, input, screenshot, TCP `port_owners`, & process listing ops)
- `dashboard/` — control room UI and OAuth consent screen
- `scripts/` — `Build-ShareablePackage.ps1`, `Build-PC2-Package.ps1`, `Configure-Elevation.ps1`, `Harden-Windows.ps1`, `Rotate-McpilotKey.ps1`, `Restore-McpilotUndo.ps1`, `Smoke-AllTools.ps1`, `Force_Shutdown_PC2.bat`
- `packaging/` — portable & PC2 installer templates (`SETUP.bat`, `START.bat`, `STOP.bat`, `DEPLOY.bat`, `config.example.yml`, `mcpilot_claude_config.json`)
- `docs/` — [mcpilot-plugin.md](docs/mcpilot-plugin.md) & architecture notes
- `tests/` — contract, OAuth origin, v4.2, v4.3, and v4.4 red-team security + native test suites
- `logs/` — local server, watchdog, audit JSONL, and incident logs (gitignored)
- `_archive/` — legacy snapshots & patch archive
