# MCPilot

MCPilot is a Windows-first MCP server with local tools, streaming file transfer, OAuth 2.1 authorization, and a lightweight browser control room. Build **4.3.0** exposes 99 tools over stdio and Streamable HTTP (supporting `?profile=core`, `?toolsets=`, `search_tools`, JSON-RPC batch arrays, and warm PowerShell pooling), including separate `terminal_powershell`, `terminal_cmd`, `terminal_execute_command`, and `desktop_launch_process` tools alongside `web_search` and `web_fetch`.

## Control room

Open `http://127.0.0.1:7878/app` on this machine. For another device on your private LAN, use `http://<MCPilot-PC-LAN-IP>:7878/app`. Both sign in automatically; the public tunnel requires the MCPilot key.

The control room has four main areas: **Home**, **Tools**, **PC2**, and **Activity**. A compact Settings menu contains security and configuration controls. It includes:

- Live server and watchdog status, plus the Cloudflare tunnel state
- Searchable 97-tool catalog with schema-based inputs and confirmation for actions that change the PC
- One PC2 workspace for remote calls, connection status, and verified file sending/receiving
- Recent activity and server logs
- Settings for browser origins, upload limits, request logging, and log rotation
- Subtle status and progress motion that respects reduced-motion preferences

Run `node mcpilot.cjs --self-check` to verify that all 99 registered tools have handlers and valid required-field schemas. Legacy tool names (`terminal_powershell_run`, `shell_execute`, `capture_web_screenshot`, `run_shell`, etc.) remain supported transparently as aliases. The catalog consolidates duplicate scrapers and keeps clean domain separation (`terminal_*`, `desktop_*`, `file_*`, `web_*`, `system_*`, `utils_*`, `admin_*`). `web_search` and `web_fetch` are built in, need no separate server process, and block private or reserved network targets. Background process output is capped at 256 KiB per process so a long-running command cannot grow MCPilot's memory without limit.

- **Optional Zero-UAC Elevation:** Run `Configure-Elevation.ps1` once from an Administrator PowerShell prompt if you want `MCPilot_Watchdog` to launch elevated (`RunLevel Highest`) without recurring UAC popups when `toggle_admin_mode` or `elevated: true` is used.
- **Anti-Autofill Security:** Both `/app` login and `/authorize` OAuth consent disable saved browser password prefill (`autocomplete="one-time-code"` with CSS dot masking) so the master key is never silently pre-populated into consent forms.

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

## Portable package

`MCPilot-Shareable.zip` is intended for a separate machine. `MCPilot-Shareable/SETUP.bat` creates a new per-machine key, restricts it to the current Windows account and SYSTEM, registers one limited-privilege logon task, and starts MCPilot without opening the UI. The ZIP excludes machine-specific keys, PC2 profiles, OAuth registrations, logs, and Cloudflare credentials. Configure tunnel credentials on the destination PC only if remote access is needed.

## Project files

- `mcpilot.cjs` — MCP server, tool registry, HTTP APIs, logging, and transfer handlers
- `mcpilot-oauth.cjs` — OAuth 2.1 registration, consent, PKCE, and token handling
- `watchdog.cjs` — local process supervisor and authenticated restart endpoint
- `dashboard/` — control room and OAuth consent screen
- `Build-ShareablePackage.ps1` — creates the portable ZIP while excluding local credentials and runtime state
- `logs/` — local server and watchdog logs
- `_archive/` — prior snapshots retained for recovery
