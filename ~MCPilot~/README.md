# MCPilot v3.1 — Local MCP Server for Windows

> **The bridge between any AI agent (cloud or local) and your Windows PC.** 77 tools. Zero dependencies. Auth-protected. Cloudflare-tunneled.

---

## What is MCPilot?

MCPilot is a local MCP (Model Context Protocol) server that runs on your Windows PC and exposes **77 tools** — file operations, process management, system info, git, archive, app control, window management, keyboard/mouse, clipboard, screenshots, UI automation, registry, services, scheduled tasks, installed apps, audio, display, network, and more.

It listens on `localhost:7878` and is exposed to the internet via a Cloudflare Tunnel at **`https://kushalneedsmcp.online`**. Any AI agent (Claude, GPT, Gemini, GLM, Cursor, Codex, or your own scripts) can call it via HTTPS with a Bearer token.

---

## Specs

| Spec | Value |
|---|---|
| **Version** | 3.1.0 |
| **Tools** | 77 (file, process, git, archive, system, browser, UIA, registry, services, network, etc.) |
| **Speed** | ~314,000 chars/sec |
| **RAM** | ~130 MB total |
| **Auth** | Bearer token `mcpilot-secret-2024` |
| **Tunnel URL** | `https://kushalneedsmcp.online` (permanent, Cloudflare Tunnel) |
| **Local port** | `localhost:7878` |
| **Dependencies** | Zero — pure Node.js + PowerShell |
| **Node.js** | v18+ required |

---

## Quick Start

### Start everything (one click)

**Double-click:** `StartMCPilot.vbs` (in the parent `Utils~` folder)

This script:
1. Sets `MCPILOT_TOKEN=mcpilot-secret-2024` in the environment
2. Starts MCPilot on port 7878 (headless, no window)
3. Starts `cloudflared` tunnel, registering it to `https://kushalneedsmcp.online`
4. Both processes run in the background

### Verify it's up

Open in any browser:
```
https://kushalneedsmcp.online/health
```
Should return:
```json
{"status":"ok","service":"mcpilot","version":"3.1.0","tools":77}
```

### Stop everything (one click)

**Double-click:** `kill-mcpilot.vbs` (in the parent `Utils~` folder)

This kills both `node.exe` (MCPilot) and `cloudflared.exe` (the tunnel).

### Manual stop (command line)

```powershell
taskkill /f /im node.exe
taskkill /f /im cloudflared.exe
```

---

## Folder Contents

```
~MCPilot~/
├── README.md                  ← This file (elaborate guide)
├── SETUP.md                   ← Complete setup & integration guide (775 lines)
├── mcpilot.cjs                ← The MCPilot server (pure Node.js, 746 lines)
├── start-mcpilot.ps1          ← PowerShell launcher (alternative to VBS)
├── StartMCPilot.vbs           ← One-click launcher (headless, no window)
├── kill-mcpilot.vbs           ← One-click stop (kills node + cloudflared)
└── _archive/                  ← Historical versions for reference
    ├── mcpilot-bundled.js
    ├── mcpilot-v1.cjs
    ├── mcpilot-v2.cjs
    ├── mcpilot-v3.0-backup.cjs
    ├── mcpilot-v3.cjs
    ├── start-mcpilot-v2.vbs
    └── start-mcpilot.vbs
```

> **Note:** `logs/` is gitignored (runtime logs are not source code). If you clone this repo and run MCPilot, the `logs/` folder will be auto-created on first run.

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
[ YOUR WINDOWS PC ]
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

---

## The API

### Endpoint

```
POST https://kushalneedsmcp.online/api/call
```

### Required headers

```
Authorization: Bearer mcpilot-secret-2024
Content-Type: application/json
User-Agent: <must look like a real browser — see warning below>
```

### Body format

```json
{
  "tool": "<tool-name>",
  "args": { "<arg-key>": "<arg-value>", ... }
}
```

### Response format

```json
{
  "ok": true,
  "content": "<tool output as string>",
  "isError": false
}
```

### Health check (no auth)

```
GET https://kushalneedsmcp.online/health
```
Returns: `{"status":"ok","service":"mcpilot","version":"3.1.0","tools":77}`

---

## 🚨 CRITICAL: Never Use bash/curl Directly

> **Violating this rule will corrupt MCPilot's session and break the bridge until restart.**

Cloudflare (which fronts `kushalneedsmcp.online`) inspects every request's `User-Agent`. Default `curl` and Python `urllib` user-agents trigger bot detection → **HTTP 403 "error code: 1010"** → corrupts MCPilot's session → **ALL** subsequent calls fail with `broken session: 403 Forbidden` until MCPilot is restarted.

### Safe ways to call MCPilot

#### Option A (Recommended): `agent-browser` eval

A real headless browser sends real browser headers — Cloudflare cannot distinguish it from a human user.

```bash
agent-browser open "https://kushalneedsmcp.online/health"
agent-browser eval 'fetch("https://kushalneedsmcp.online/api/call", {
  method: "POST",
  headers: {"Authorization": "Bearer mcpilot-secret-2024", "Content-Type": "application/json"},
  body: JSON.stringify({tool: "ping", args: {}})
}).then(r => r.text())'
agent-browser get text body
```

#### Option B: Node.js `fetch` (Node 18+)

Node's built-in `fetch` (undici) sends a user-agent Cloudflare accepts.

```javascript
const resp = await fetch("https://kushalneedsmcp.online/api/call", {
  method: "POST",
  headers: {"Authorization": "Bearer mcpilot-secret-2024", "Content-Type": "application/json"},
  body: JSON.stringify({tool: "ping", args: {}})
});
console.log(await resp.json());
```

#### Option C: Python `requests` + browser headers

```python
import requests
resp = requests.post(
    "https://kushalneedsmcp.online/api/call",
    headers={
        "Authorization": "Bearer mcpilot-secret-2024",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    },
    json={"tool": "ping", "args": {}}
)
print(resp.json())
```

### ❌ NEVER do these

```bash
# Forbidden — triggers 403 cascade
curl -X POST https://kushalneedsmcp.online/api/call -H "Authorization: Bearer mcpilot-secret-2024" -d '{"tool":"ping","args":{}}'

# Forbidden — Python urllib without browser headers
urllib.request.urlopen(req)  # User-Agent: Python-urllib/3.10 → 403

# Forbidden — wget
wget --post-data='...' https://kushalneedsmcp.online/api/call
```

### If you accidentally broke the session

1. On your PC, double-click `kill-mcpilot.vbs`
2. Wait 5 seconds
3. Double-click `StartMCPilot.vbs`
4. Wait 10 seconds
5. Verify: `https://kushalneedsmcp.online/health` returns `{"status":"ok",...}`

---

## Tool Reference (77 tools)

### File Operations (8)
| Tool | Args | Description |
|---|---|---|
| `read_file` | `path`, `offset?`, `length?` | Read a file (with optional line range) |
| `read_files` | `paths[]`, `maxLines?` | Batch-read multiple files |
| `write_file` | `path`, `content`, `mode?` ("append") | Write or append to a file |
| `create_directory` | `path` | Create a directory (recursive) |
| `list_directory` | `path`, `depth?` | List directory contents |
| `move_file` | `source`, `destination` | Move/rename a file or directory |
| `copy_file` | `source`, `destination` | Copy a file |
| `delete_file` | `path`, `recursive?` | Delete a file or directory |

### Process Management (3)
| Tool | Args | Description |
|---|---|---|
| `start_process` | `command`, `cwd?` | Start a process (returns PID + initial output) |
| `read_process_output` | `pid` | Read accumulated stdout/stderr of a running process |
| `list_processes` | — | List all running processes with PIDs |

### Archive (2)
| Tool | Args | Description |
|---|---|---|
| `zip_create` | `source`, `destination` | Create a zip archive |
| `zip_extract` | `source`, `destination` | Extract a zip archive |

### Utility (4)
| Tool | Args | Description |
|---|---|---|
| `http_request` | `url`, `method?`, `headers?`, `body?`, `timeout_ms?` | Make an HTTP request from your PC |
| `download_file` | `url`, `destination`, `timeout_ms?` | Download a file to your PC |
| `ping` | — | Health check — returns `pong <timestamp>` |
| `count_lines` | `path` | Count lines of code in a file or directory |

### System Info (10)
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

### App & Window Control (5)
| Tool | Args | Description |
|---|---|---|
| `app_control` | `action` (launch/list/focus/close), `path?`, `title?` | Launch, focus, or close apps |
| `window_management` | `action` (list/focus/minimize/maximize/close), `title?` | Manage windows |
| `taskbar_control` | `action` (show/hide) | Show or hide the taskbar |
| `desktop_icons` | — | List desktop icons |
| `shell_execute` | `command`, `elevated?` | Run shell commands with elevation support |

### Input Automation (5)
| Tool | Args | Description |
|---|---|---|
| `keyboard` | `action` (type/press/hold/release), `text?`, `key?`, `modifiers?` | Type text or press keys |
| `mouse` | `action` (click/move/drag/scroll/dblclick), `x?`, `y?`, `button?` | Mouse control |
| `clipboard_get` | — | Read system clipboard |
| `clipboard_set` | `text` | Write system clipboard |
| `screenshot_capture` | `windowTitle?` | Full screen or specific window screenshot |

### UI Automation (4)
| Tool | Args | Description |
|---|---|---|
| `ui_tree` | `windowTitle` | Read UI element tree of a window (UIA) |
| `ui_find` | `windowTitle`, `name?`, `type?` | Find UI elements by name/type |
| `ui_click` | `windowTitle`, `name?`, `type?` | Click a UI element |
| `ui_read` | `windowTitle`, `name?`, `type?` | Read text from UI elements |

### Windows-Specific (10)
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
Git operations are accessed via `start_process`:
```json
{"tool":"start_process","args":{"command":"git clone https://github.com/user/repo.git","cwd":"C:\\path"}}
{"tool":"start_process","args":{"command":"git add -A","cwd":"C:\\path\\to\\repo"}}
{"tool":"start_process","args":{"command":"git commit -m \"message\"","cwd":"C:\\path\\to\\repo"}}
{"tool":"start_process","args":{"command":"git push","cwd":"C:\\path\\to\\repo"}}
```

For complex commit messages with quotes, write a `.ps1` script first, then execute it — this avoids all cmd.exe quoting issues.

---

## Example Tool Calls

### Ping
```json
{"tool":"ping","args":{}}
```
Response: `{"ok":true,"content":"pong 2026-07-03T17:00:00.000Z","isError":false}`

### Read a file
```json
{"tool":"read_file","args":{"path":"C:\\Users\\you\\test.txt"}}
```

### List directory
```json
{"tool":"list_directory","args":{"path":"C:\\Users\\you\\Downloads","depth":2}}
```

### Write a file
```json
{"tool":"write_file","args":{"path":"C:\\Users\\you\\hello.txt","content":"Hello world"}}
```
To append: add `"mode":"append"`.

### Start a long-running process + read output
```json
{"tool":"start_process","args":{"command":"git clone https://github.com/user/repo.git","cwd":"C:\\Users\\you"}}
```
→ Returns PID. Then poll:
```json
{"tool":"read_process_output","args":{"pid":12345}}
```

### Run a PowerShell script (avoids quoting issues)
1. Write the script:
```json
{"tool":"write_file","args":{"path":"C:\\Users\\you\\myscript.ps1","content":"Get-Process | Select-Object -First 5 | Format-Table"}}
```
2. Execute:
```json
{"tool":"start_process","args":{"command":"powershell -ExecutionPolicy Bypass -File C:\\Users\\you\\myscript.ps1","cwd":"C:\\Users\\you"}}
```

---

## Installation (on a new PC)

1. **Install Node.js v18+** from https://nodejs.org
2. **Install cloudflared** from https://github.com/cloudflare/cloudflared/releases
3. **Clone this repo** (or copy the `~MCPilot~` folder)
4. **Set up the Cloudflare Tunnel** (one-time):
   ```powershell
   cloudflared.exe tunnel login
   cloudflared.exe tunnel create mcpilot
   cloudflared.exe tunnel route dns mcpilot kushalneedsmcp.online
   ```
5. **Create config.yml** at `C:\Users\<you>\.cloudflared\config.yml`:
   ```yaml
   tunnel: <tunnel-uuid>
   credentials-file: C:\Users\<you>\.cloudflared\<tunnel-uuid>.json
   ingress:
     - hostname: kushalneedsmcp.online
       service: http://localhost:7878
     - service: http_status:404
   ```
6. **Create `StartMCPilot.vbs`** in the parent folder (see `_archive/start-mcpilot.vbs` for reference)
7. **Double-click `StartMCPilot.vbs`** to start
8. **Verify:** `https://kushalneedsmcp.online/health`

See `SETUP.md` for the complete step-by-step guide with troubleshooting.

---

## Troubleshooting

| Issue | Cause | Fix |
|---|---|---|
| `502 Bad Gateway` / `Error 1033` | Tunnel up but MCPilot down (or vice versa) | Run `kill-mcpilot.vbs`, wait 5s, run `StartMCPilot.vbs` |
| `broken session: 403 Forbidden` | Someone used curl/urllib directly → session corrupted | Restart MCPilot (kill + start) |
| `403 error code: 1010` | Cloudflare bot detection (non-browser User-Agent) | Use agent-browser, Node fetch, or Python requests + browser headers |
| Health works but tool calls 403 | Missing/wrong Authorization header | Add `Authorization: Bearer mcpilot-secret-2024` |
| `git push` auth fails | GitHub needs PAT, not password | Create token at github.com/settings/tokens with `repo` scope |
| PowerShell quoting errors | cmd.exe doesn't handle embedded quotes | Write a `.ps1` file, execute with `powershell -File` |
| Long process output empty | Process still running | Wait, then call `read_process_output` with PID |
| Tool not found | Wrong tool name | Check the 77-tool reference above (case-sensitive) |

---

## Security Model

- **Auth token:** `mcpilot-secret-2024` is the only protection. If it leaks, change it in `StartMCPilot.vbs` and restart.
- **Network exposure:** `kushalneedsmcp.online` is public. `/health` is open; `/api/call` requires auth. Cloudflare provides DDoS + bot detection.
- **MCPilot runs as your Windows user** — it can do anything you can do from PowerShell. Do not run as Administrator unless necessary.
- **Logs:** Written to `logs/mcpilot.log` and `logs/cloudflared.log`. Review periodically. (Logs are gitignored.)

---

## Version History

| Version | Date | Changes |
|---|---|---|
| **v3.1.0** | 2026-06-27 | 77 tools. Cloudflare Tunnel. Pure Node.js + PowerShell. Removed zrok/ngrok. |
| **v3.0.0** | 2026-06-15 | Added Windows tools (UIA, app control, keyboard/mouse, registry, services) from Windows-MCP, WinWright, Gemini's mcp_windows.py. |
| **v2.0.0** | 2026-05-01 | 37 tools. File ops, process, git, archive, utility. zrok tunnel. |
| **v1.0.0** | 2026-04-15 | Initial release. 12 tools. ngrok tunnel. |

---

## License

Personal use. No warranty. Use at your own risk.

---

## Links

- **Tunnel URL:** https://kushalneedsmcp.online
- **Health check:** https://kushalneedsmcp.online/health
- **API endpoint:** https://kushalneedsmcp.online/api/call
- **Full setup guide:** See `SETUP.md` in this folder
- **Historical versions:** See `_archive/` in this folder

---

*MCPilot v3.1 · Updated 2026-07-03 · Maintained by Kushal*
