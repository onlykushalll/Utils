# MCPilot v3.1 — Complete Setup & Integration Guide

> **The bridge between any AI agent (cloud or local) and your Windows PC.** 77 tools. Zero dependencies. Auth-protected. Cloudflare-tunneled.

---

## Table of Contents

1. [What is MCPilot?](#what-is-mcpilot)
2. [Architecture — The 4-Hop Bridge](#architecture--the-4-hop-bridge)
3. [Daily Usage (Start / Stop)](#daily-usage-start--stop)
4. [How to Call MCPilot from Any AI Agent](#how-to-call-mcpilot-from-any-ai-agent)
5. [The Critical Rule: NEVER Use bash/curl Directly](#the-critical-rule-never-use-bashcurl-directly)
6. [Tool Reference (77 tools)](#tool-reference-77-tools)
7. [Integration Patterns](#integration-patterns)
8. [Tunnel Setup (One-Time)](#tunnel-setup-one-time)
9. [Folder Layout](#folder-layout)
10. [Troubleshooting](#troubleshooting)
11. [Security Model](#security-model)
12. [Version History](#version-history)

---

## What is MCPilot?

MCPilot is a local MCP (Model Context Protocol) server that runs on your Windows PC and exposes **77 tools** — file operations, process management, system info, git, archive, app control, window management, keyboard/mouse, clipboard, screenshots, UI automation, registry, services, scheduled tasks, installed apps, audio, display, network, and more.

It listens on `localhost:7878` and is exposed to the internet via a Cloudflare Tunnel at **`https://kushalneedsmcp.online`**. Any AI agent (Claude, GPT, Gemini, GLM, Cursor, Codex, or your own scripts) can call it via HTTPS with a Bearer token.

**Specs:**
- **Tools:** 77 (file, process, git, archive, system, browser, UIA, registry, services, network, etc.)
- **Speed:** ~314,000 chars/sec
- **RAM:** ~130 MB total
- **Auth:** Bearer token `mcpilot-secret-2024`
- **URL:** `https://kushalneedsmcp.online` (permanent, Cloudflare Tunnel)
- **Version:** 3.1.0

---

## Architecture — The 4-Hop Bridge

```
[ AI AGENT (cloud or local) ]
             │
             │  1. HTTPS POST to https://kushalneedsmcp.online/api/call
             │     Headers:
             │       Authorization: Bearer mcpilot-secret-2024
             │       Content-Type: application/json
             │       User-Agent: <must look like a real browser>
             │     Body: {"tool":"<name>","args":{...}}
             ▼
[ CLOUDFLARE TUNNEL (kushalneedsmcp.online) ]
             │
             │  2. Forwards the request to your PC's localhost:7878
             │     (cloudflared process on your PC maintains the tunnel)
             ▼
[ MCPILOT (runs on YOUR PC, Node.js, port 7878) ]
             │
             │  3. Auth check (Bearer token)
             │  4. Tool dispatch — executes the requested tool
             ▼
[ YOUR WINDOWS PC (KUSHALPC) ]
    ├── File operations (read/write/list/move/copy/delete)
    ├── Process management (start/stop/read output)
    ├── Git operations (clone/add/commit/push/pull)
    ├── Archive tools (zip_extract)
    ├── System info (OS, CPU, RAM, network, battery, display)
    ├── App & window control (launch, focus, close, minimize, maximize)
    ├── Keyboard & mouse (type, click, drag, scroll)
    ├── Clipboard (get/set)
    ├── Screenshots (full screen or specific window)
    ├── UI automation (UIA — find, click, read UI elements)
    ├── Registry operations (get/set/delete)
    ├── Windows services (list/start/stop)
    ├── Scheduled tasks (list/create)
    ├── Installed apps, audio control, WiFi, Bluetooth, and more
```

### Key components

1. **cloudflared (the tunnel):** Runs on your PC, maintains a permanent HTTPS tunnel from `kushalneedsmcp.online` to `localhost:7878`. Configured via `StartMCPilot.vbs`. The tunnel URL is reserved permanently — it never changes.

2. **MCPilot (the server):** A pure Node.js script (`mcpilot.cjs`) that listens on port 7878, authenticates requests via Bearer token, and dispatches tool calls. Zero external dependencies — uses only Node.js built-ins + PowerShell for Windows-specific operations.

3. **The auth token:** `mcpilot-secret-2024`. Set as the `MCPILOT_TOKEN` environment variable before launching Node. Required on every `/api/call` request as `Authorization: Bearer mcpilot-secret-2024`.

---

## Daily Usage (Start / Stop)

### Start everything (one click)

**Double-click:** `Utils~\StartMCPilot.vbs`

This script:
1. Sets `MCPILOT_TOKEN=mcpilot-secret-2024` in the environment
2. Starts MCPilot on port 7878 (headless, no window)
3. Starts `cloudflared` tunnel, registering it to `kushalneedsmcp.online`
4. Both processes run in the background

**Verify it's up** (in any browser):
```
https://kushalneedsmcp.online/health
```
Should return:
```json
{"status":"ok","service":"mcpilot","version":"3.1.0","tools":77}
```

### Stop everything (one click)

**Double-click:** `Utils~\kill-mcpilot.vbs`

This kills both `node.exe` (MCPilot) and `cloudflared.exe` (the tunnel).

### Manual stop (command line)

```powershell
taskkill /f /im node.exe
taskkill /f /im cloudflared.exe
```

---

## How to Call MCPilot from Any AI Agent

### The API

**Endpoint:** `POST https://kushalneedsmcp.online/api/call`

**Required headers:**
```
Authorization: Bearer mcpilot-secret-2024
Content-Type: application/json
User-Agent: <must look like a real browser — see warning below>
```

**Body format:**
```json
{
  "tool": "<tool-name>",
  "args": { "<arg-key>": "<arg-value>", ... }
}
```

**Response format:**
```json
{
  "ok": true,
  "content": "<tool output as string>",
  "isError": false
}
```
Or on error:
```json
{
  "ok": false,
  "error": "<error message>",
  "isError": true
}
```

### Example: ping

**Request:**
```http
POST /api/call HTTP/1.1
Host: kushalneedsmcp.online
Authorization: Bearer mcpilot-secret-2024
Content-Type: application/json

{"tool":"ping","args":{}}
```

**Response:**
```json
{"ok":true,"content":"pong 2026-07-03T17:00:00.000Z","isError":false}
```

### Example: read a file

**Request body:**
```json
{"tool":"read_file","args":{"path":"C:\\Users\\Default.L-HCG-9FVVGS3\\test.txt"}}
```

### Example: list directory

**Request body:**
```json
{"tool":"list_directory","args":{"path":"C:\\Users\\Default.L-HCG-9FVVGS3\\Downloads","depth":2}}
```

### Example: write a file

**Request body:**
```json
{"tool":"write_file","args":{"path":"C:\\Users\\Default.L-HCG-9FVVGS3\\hello.txt","content":"Hello world"}}
```
To append instead of overwrite, add `"mode":"append"`:
```json
{"tool":"write_file","args":{"path":"C:\\...\\log.txt","content":"new line\n","mode":"append"}}
```

### Example: start a long-running process and read its output

**Step 1 — start:**
```json
{"tool":"start_process","args":{"command":"git clone https://github.com/user/repo.git","cwd":"C:\\Users\\Default.L-HCG-9FVVGS3"}}
```
**Response:** `{"ok":true,"content":"PID 12345\nOutput:\n...","isError":false}`

**Step 2 — poll output (using the PID from step 1):**
```json
{"tool":"read_process_output","args":{"pid":12345}}
```

### Example: run a PowerShell script

Write a `.ps1` file, then execute it — this avoids all cmd.exe quoting issues:

**Step 1 — write the script:**
```json
{"tool":"write_file","args":{"path":"C:\\Users\\Default.L-HCG-9FVVGS3\\myscript.ps1","content":"Get-Process | Select-Object -First 5 | Format-Table"}}
```

**Step 2 — execute:**
```json
{"tool":"start_process","args":{"command":"powershell -ExecutionPolicy Bypass -File C:\\Users\\Default.L-HCG-9FVVGS3\\myscript.ps1","cwd":"C:\\Users\\Default.L-HCG-9FVVGS3"}}
```

---

## The Critical Rule: NEVER Use bash/curl Directly

> ⚠️ **This is the single most important rule in this guide. Violating it will corrupt MCPilot's session and break the bridge.**

### The problem

Cloudflare (which fronts `kushalneedsmcp.online`) inspects every request's `User-Agent` header. Default `curl` and Python `urllib` user-agents look like:
```
curl/7.81.0
Python-urllib/3.10
```

Cloudflare's bot detection flags these as automated traffic and returns **HTTP 403 "error code: 1010"** with a Cloudflare challenge page. This is bad in two compounding ways:

1. **The first 403 corrupts MCPilot's session state.** MCPilot's session tracker remembers the failed request.
2. **All subsequent requests — even valid ones — return `broken session: 403 Forbidden`.** The session stays corrupted until MCPilot is restarted.

So one stray `curl` call doesn't just fail that one request — it breaks the entire bridge until you restart MCPilot.

### The fix — three safe ways to call MCPilot

#### Option A (Recommended): Use a real headless browser via `agent-browser`

If your AI agent has access to the `agent-browser` CLI (Vercel Labs), this is the safest method. A real browser engine sends real browser headers and executes JavaScript in a real browser context — Cloudflare cannot distinguish it from a human user.

```bash
# Set up agent-browser (one-time)
npm install -g agent-browser
agent-browser install

# Open the MCPilot URL in the browser (establishes browser context)
agent-browser open "https://kushalneedsmcp.online/health"

# Make a tool call via JavaScript eval
agent-browser eval 'fetch("https://kushalneedsmcp.online/api/call", {
  method: "POST",
  headers: {
    "Authorization": "Bearer mcpilot-secret-2024",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({tool: "ping", args: {}})
}).then(r => r.text()).then(t => document.title = t)'

# Read the result
agent-browser get text body
```

**Why this works:** The `fetch()` runs inside a real Chromium context. Cloudflare sees a real browser user-agent, real browser TLS fingerprint, real browser headers. No 403, no session corruption.

**For complex payloads** (large args, multi-line strings), write the JS expression to a temp file and read it into eval:

```bash
cat > /tmp/call.js << 'EOF'
(async () => {
  const r = await fetch("https://kushalneedsmcp.online/api/call", {
    method: "POST",
    headers: {
      "Authorization": "Bearer mcpilot-secret-2024",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({tool: "write_file", args: {path: "C:\\\\tmp\\\\test.txt", content: "hello"}})
  });
  return await r.text();
})()
EOF
agent-browser eval "$(cat /tmp/call.js)"
```

#### Option B: Use a Node.js script with `fetch` (Node 18+)

Node.js's built-in `fetch` (undici under the hood) sends a `User-Agent` that Cloudflare accepts. Run from any environment with Node 18+:

```javascript
// call-mcpilot.js
const resp = await fetch("https://kushalneedsmcp.online/api/call", {
  method: "POST",
  headers: {
    "Authorization": "Bearer mcpilot-secret-2024",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({tool: "ping", args: {}})
});
const data = await resp.json();
console.log(data);
```

Run with: `node call-mcpilot.js`

**Note:** If you still hit 403s with Node fetch, add a browser user-agent explicitly:
```javascript
headers: {
  "Authorization": "Bearer mcpilot-secret-2024",
  "Content-Type": "application/json",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
}
```

#### Option C: Use a Python script with `requests` and explicit browser headers

If you must use Python, use the `requests` library (not `urllib`) and set a real browser user-agent:

```python
# call_mcpilot.py
import requests

resp = requests.post(
    "https://kushalneedsmcp.online/api/call",
    headers={
        "Authorization": "Bearer mcpilot-secret-2024",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "ngrok-skip-browser-warning": "true",  # legacy, harmless
    },
    json={"tool": "ping", "args": {}}
)
print(resp.json())
```

#### What NEVER to do

❌ **Never run this in a shell:**
```bash
curl -X POST https://kushalneedsmcp.online/api/call \
  -H "Authorization: Bearer mcpilot-secret-2024" \
  -d '{"tool":"ping","args":{}}'
```
→ Cloudflare 403, session corrupted, bridge broken.

❌ **Never use Python `urllib` without browser headers:**
```python
import urllib.request
urllib.request.urlopen(req)  # User-Agent: Python-urllib/3.10 → 403
```

❌ **Never use `wget`:**
```bash
wget --post-data='...' https://kushalneedsmcp.online/api/call
```
→ Same 403 cascade.

### If you accidentally broke the session

If MCPilot returns `broken session: 403 Forbidden` on every call:

1. On your PC, double-click `Utils~\kill-mcpilot.vbs`
2. Wait 5 seconds
3. Double-click `Utils~\StartMCPilot.vbs`
4. Wait 10 seconds for the tunnel to register
5. Verify: open `https://kushalneedsmcp.online/health` in a browser — should return `{"status":"ok",...}`

---

## Tool Reference (77 tools)

### File Operations (8 tools)

| Tool | Args | Description |
|---|---|---|
| `read_file` | `path`, `offset?`, `length?` | Read a file (with optional line range) |
| `read_files` | `paths[]`, `maxLines?` | Batch-read multiple files |
| `write_file` | `path`, `content`, `mode?` ("append") | Write or append to a file |
| `create_directory` | `path` | Create a directory (recursive) |
| `list_directory` | `path`, `depth?` | List directory contents (default depth 1) |
| `move_file` | `source`, `destination` | Move/rename a file or directory |
| `copy_file` | `source`, `destination` | Copy a file |
| `delete_file` | `path`, `recursive?` | Delete a file or directory |

### Process Management (3 tools)

| Tool | Args | Description |
|---|---|---|
| `start_process` | `command`, `cwd?` | Start a process (returns PID + initial output) |
| `read_process_output` | `pid` | Read accumulated stdout/stderr of a running process |
| `list_processes` | — | List all running processes with PIDs |

### Archive (2 tools)

| Tool | Args | Description |
|---|---|---|
| `zip_create` | `source`, `destination` | Create a zip archive |
| `zip_extract` | `source`, `destination` | Extract a zip archive |

### Utility (4 tools)

| Tool | Args | Description |
|---|---|---|
| `http_request` | `url`, `method?`, `headers?`, `body?`, `timeout_ms?` | Make an HTTP request from your PC |
| `download_file` | `url`, `destination`, `timeout_ms?` | Download a file to your PC |
| `ping` | — | Health check — returns `pong <timestamp>` |
| `count_lines` | `path` | Count lines of code in a file or directory |

### System Info (10 tools)

| Tool | Args | Description |
|---|---|---|
| `system_info` | — | OS, CPU, RAM, uptime, user, homedir |
| `network_info` | — | Network interfaces and addresses |
| `network_connections` | — | Active network connections |
| `wifi_list` | — | Available WiFi networks |
| `bluetooth_list` | — | Paired Bluetooth devices |
| `battery_info` | — | Battery status |
| `display_info` | — | Monitor info and resolution |
| `process_detailed` | — | Process list with CPU/RAM |
| `installed_apps` | — | List installed programs |
| `env_get` | `name?` | Get environment variable(s) |

### App & Window Control (5 tools)

| Tool | Args | Description |
|---|---|---|
| `app_control` | `action` (launch/list/focus/close), `path?`, `title?` | Launch, focus, or close apps |
| `window_management` | `action` (list/focus/minimize/maximize/close), `title?` | Manage windows |
| `taskbar_control` | `action` (show/hide) | Show or hide the taskbar |
| `desktop_icons` | — | List desktop icons |
| `shell_execute` | `command`, `elevated?` | Run shell commands with elevation support |

### Input Automation (5 tools)

| Tool | Args | Description |
|---|---|---|
| `keyboard` | `action` (type/press/hold/release), `text?`, `key?`, `modifiers?` | Type text or press keys |
| `mouse` | `action` (click/move/drag/scroll/dblclick), `x?`, `y?`, `button?` | Mouse control |
| `clipboard_get` | — | Read system clipboard |
| `clipboard_set` | `text` | Write system clipboard |
| `screenshot_capture` | `windowTitle?` | Full screen or specific window screenshot |

### UI Automation (4 tools)

| Tool | Args | Description |
|---|---|---|
| `ui_tree` | `windowTitle` | Read UI element tree of a window (UIA) |
| `ui_find` | `windowTitle`, `name?`, `type?` | Find UI elements by name/type |
| `ui_click` | `windowTitle`, `name?`, `type?` | Click a UI element |
| `ui_read` | `windowTitle`, `name?`, `type?` | Read text from UI elements |

### Windows-Specific (10 tools)

| Tool | Args | Description |
|---|---|---|
| `registry_get` | `path`, `name` | Read registry value |
| `registry_set` | `path`, `name`, `value`, `type?` | Write registry value |
| `registry_delete` | `path`, `name?` | Delete registry value or key |
| `service_list` | — | List Windows services |
| `service_start` | `name` | Start a Windows service |
| `service_stop` | `name` | Stop a Windows service |
| `scheduled_task_list` | — | List scheduled tasks |
| `scheduled_task_create` | `name`, `command`, `trigger?` | Create a scheduled task |
| `audio_control` | `action` (mute/unmute/set/get) | Volume control |
| `env_set` | `name`, `value` | Set environment variable |

### Git Operations

Git operations are accessed via `start_process` with git commands:
```json
{"tool":"start_process","args":{"command":"git clone https://github.com/user/repo.git","cwd":"C:\\path"}}
{"tool":"start_process","args":{"command":"git add -A","cwd":"C:\\path\\to\\repo"}}
{"tool":"start_process","args":{"command":"git commit -m \"message\"","cwd":"C:\\path\\to\\repo"}}
{"tool":"start_process","args":{"command":"git push","cwd":"C:\\path\\to\\repo"}}
```

For complex commit messages with quotes, write a `.ps1` script first (see "Example: run a PowerShell script" above) to avoid quoting issues.

---

## Integration Patterns

### Pattern 1: AI agent with `agent-browser` access (BEST)

If your AI agent (Claude Code, Cursor, Codex, GLM Code, etc.) has the `agent-browser` skill installed:

1. AI opens `https://kushalneedsmcp.online/health` in the headless browser
2. AI runs all MCPilot calls via `agent-browser eval 'fetch(...).then(r=>r.text())'`
3. AI reads results via `agent-browser get text body`

**Pros:** Zero 403 risk. Cloudflare sees a real browser. Works for any tool call, any payload size.

**Cons:** Requires agent-browser installed in the AI's sandbox. Slight overhead per call (~1-2s for browser eval).

### Pattern 2: Next.js proxy route

If you have a Next.js (or any Node.js) app running locally:

1. Create an API route (e.g., `/api/mcpilot`) that proxies requests to MCPilot
2. The route uses Node's `fetch` (which Cloudflare accepts)
3. AI agents call your local route, which forwards to MCPilot

```typescript
// app/api/mcpilot/route.ts
export async function POST(req: Request) {
  const body = await req.json();
  const resp = await fetch("https://kushalneedsmcp.online/api/call", {
    method: "POST",
    headers: {
      "Authorization": "Bearer mcpilot-secret-2024",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });
  return Response.json(await resp.json());
}
```

**Pros:** Centralizes auth. Can add logging, rate limiting, retries.

**Cons:** Requires a running Next.js app. Adds a hop.

### Pattern 3: Direct Node.js script

For one-off scripts or CI:

```javascript
// mcpilot-call.js
const resp = await fetch("https://kushalneedsmcp.online/api/call", {
  method: "POST",
  headers: {
    "Authorization": "Bearer mcpilot-secret-2024",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({tool: "ping", args: {}})
});
console.log(await resp.json());
```

Run with `node mcpilot-call.js`. Works because Node's `fetch` sends an undici user-agent that Cloudflare accepts.

### Pattern 4: Python with `requests` + browser headers

For Python-based agents:

```python
import requests
resp = requests.post(
    "https://kushalneedsmcp.online/api/call",
    headers={
        "Authorization": "Bearer mcpilot-secret-2024",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36..."
    },
    json={"tool": "ping", "args": {}}
)
print(resp.json())
```

**⚠️ Never use `urllib.request.urlopen` without explicit browser headers — it will trigger Cloudflare 403.**

### Pattern 5: Browser extension or browser-based tool

Any browser-based automation (Puppeteer, Playwright, Selenium, browser extension) can call MCPilot directly — the browser sends real browser headers automatically.

---

## Tunnel Setup (One-Time)

> The tunnel is already set up and running. This section is for reference only, or if you need to set it up on a new PC.

### Step 1: Install cloudflared

Download `cloudflared.exe` from https://github.com/cloudflare/cloudflared/releases and place it in `C:\Users\<you>\cloudflared\cloudflared.exe`.

### Step 2: Authenticate

```powershell
C:\Users\<you>\cloudflared\cloudflared.exe tunnel login
```
This opens a browser to authenticate with your Cloudflare account. Select the domain you want to use (e.g., `kushalneedsmcp.online`).

### Step 3: Create a tunnel

```powershell
C:\Users\<you>\cloudflared\cloudflared.exe tunnel create mcpilot
```
This creates a tunnel named `mcpilot` and writes a credentials JSON file to `C:\Users\<you>\.cloudflared\<tunnel-uuid>.json`.

### Step 4: Configure DNS

```powershell
C:\Users\<you>\cloudflared\cloudflared.exe tunnel route dns mcpilot kushalneedsmcp.online
```
This creates a CNAME record `kushalneedsmcp.online` → `<tunnel-uuid>.cfargotunnel.com`.

### Step 5: Create the config file

Create `C:\Users\<you>\.cloudflared\config.yml`:
```yaml
tunnel: <tunnel-uuid>
credentials-file: C:\Users\<you>\.cloudflared\<tunnel-uuid>.json

ingress:
  - hostname: kushalneedsmcp.online
    service: http://localhost:7878
  - service: http_status:404
```

### Step 6: Start the tunnel

The `StartMCPilot.vbs` script starts cloudflared automatically with:
```powershell
C:\Users\<you>\cloudflared\cloudflared.exe tunnel run mcpilot
```

To test manually:
```powershell
C:\Users\<you>\cloudflared\cloudflared.exe tunnel run mcpilot
```
Then verify `https://kushalneedsmcp.online/health` returns the MCPilot health JSON.

---

## Folder Layout

```
C:\Users\Default.L-HCG-9FVVGS3\OneDrive\Documents\Utils~\
├── StartMCPilot.vbs                (★ MCPilot launcher — headless)
├── kill-mcpilot.vbs                (★ Stop MCPilot + cloudflared)
└── MCPilot\
    ├── mcpilot.cjs                 (★ The MCPilot server — pure Node.js)
    ├── README.md                   (Quick reference)
    ├── SETUP.md                    (★ This file — complete guide)
    └── logs\                       (auto-created)
        ├── mcpilot.log
        └── cloudflared.log
```

---

## Troubleshooting

### `502 Bad Gateway` or `Error 1033: Cloudflare Tunnel error`

**Cause:** The cloudflared tunnel is up but MCPilot (port 7878) is not running, OR vice versa.

**Fix:**
1. Double-click `kill-mcpilot.vbs`
2. Wait 5 seconds
3. Double-click `StartMCPilot.vbs`
4. Wait 10 seconds
5. Verify: `https://kushalneedsmcp.online/health` should return `{"status":"ok",...}`

### `broken session: 403 Forbidden` on every call

**Cause:** Someone made a direct `curl`/`urllib` call without browser headers, which corrupted MCPilot's session state.

**Fix:** Restart MCPilot (kill + start). See above.

**Prevention:** Never use `curl` or `urllib` to call MCPilot. Use `agent-browser`, Node.js `fetch`, or Python `requests` with browser headers. See [The Critical Rule](#the-critical-rule-never-use-bashcurl-directly).

### `403 Forbidden` with `error code: 1010`

**Cause:** Cloudflare bot detection. Your HTTP client sent a non-browser user-agent.

**Fix:** Use one of the safe methods in [The Critical Rule](#the-critical-rule-never-use-bashcurl-directly). If you must use a non-browser client, add a real browser user-agent header.

### Health check works but tool calls fail with 403

**Cause:** The `/health` endpoint doesn't require auth, but `/api/call` does. Your `Authorization` header is missing or wrong.

**Fix:** Ensure every `/api/call` request includes:
```
Authorization: Bearer mcpilot-secret-2024
```

### `git push` fails with authentication error

**Cause:** GitHub requires a Personal Access Token (PAT) instead of your account password.

**Fix:**
1. Go to https://github.com/settings/tokens
2. Generate a new token (classic) with `repo` scope
3. When git prompts for password, paste the PAT (not your GitHub password)
4. Windows Git Credential Manager will cache it for future pushes

Alternatively, use GitHub CLI:
```powershell
gh auth login
```

### PowerShell quoting errors in `start_process`

**Cause:** cmd.exe doesn't handle embedded double quotes well.

**Fix:** Write a `.ps1` script to a file, then execute it with `powershell -ExecutionPolicy Bypass -File <path>`. This avoids all quoting issues. See [Example: run a PowerShell script](#example-run-a-powershell-script).

### Long-running process output is empty

**Cause:** `start_process` returns immediately with the PID. The process may still be running.

**Fix:** Wait a few seconds, then call `read_process_output` with the PID:
```json
{"tool":"read_process_output","args":{"pid":12345}}
```

### Tool not found error

**Cause:** You called a tool name that doesn't exist.

**Fix:** Check the [Tool Reference](#tool-reference-77-tools) above. All 77 tools are listed. Tool names are case-sensitive.

---

## Security Model

### Auth token

The `mcpilot-secret-2024` token is the only thing protecting your PC from anyone on the internet. If someone guesses it, they have full access to:
- Read/write/delete any file you can access
- Start/stop any process
- Run arbitrary PowerShell
- Control keyboard, mouse, clipboard
- Read/write the registry
- Manage Windows services

**Treat the token like a password.** If it leaks:
1. Change it in `StartMCPilot.vbs` (set `MCPILOT_TOKEN` to a new value)
2. Restart MCPilot
3. Update all clients with the new token

### Network exposure

`kushalneedsmcp.online` is publicly accessible. Anyone can hit `/health` (no auth). Only `/api/call` requires the Bearer token. Cloudflare provides DDoS protection and bot detection as a first line of defense.

### What MCPilot can do

MCPilot runs as your Windows user. It can do anything you can do from a PowerShell prompt. Do not run it as Administrator unless absolutely necessary.

### Logs

MCPilot logs to `MCPilot\logs\mcpilot.log`. Cloudflared logs to `MCPilot\logs\cloudflared.log`. Review these periodically for unexpected activity.

---

## Version History

- **v3.1.0** (2026-06-27): 77 tools. Cloudflare Tunnel integration. Pure Node.js + PowerShell. Removed zrok/ngrok dependency.
- **v3.0.0** (2026-06-15): Added Windows-specific tools (UIA, app control, keyboard/mouse, registry, services, etc.) from Windows-MCP, WinWright, and Gemini's mcp_windows.py.
- **v2.0.0** (2026-05-01): 37 tools. File ops, process, git, archive, utility. zrok tunnel.
- **v1.0.0** (2026-04-15): Initial release. 12 tools. ngrok tunnel.

---

*MCPilot v3.1 · Updated 2026-07-03 · Maintained by Kushal*
