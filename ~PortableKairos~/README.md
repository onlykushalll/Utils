# 🔮 Kairos — Portable Local AI Assistant & OS Controller

**Idea by Kushal**
*The Ultimate Offline Local Intelligence Engine on a Pendrive.*

---

## Table of Contents

1. [What is Kairos?](#what-is-kairos)
2. [How It Works (Architecture)](#how-it-works-architecture)
3. [Quick Start Guide](#quick-start-guide)
4. [Model Selection Guide](#model-selection-guide)
5. [PC Control via MCP (Windows MCP Server)](#pc-control-via-mcp-windows-mcp-server)
6. [Skill Boosters (Zero-RAM Upgrades)](#skill-boosters-zero-ram-upgrades)
7. [System Requirements](#system-requirements)
8. [Manual Configuration & Tweaks](#manual-configuration--tweaks)
9. [Offline Diagnostic Checklist](#offline-diagnostic-checklist)
10. [Privacy & Data Containment](#privacy--data-containment)
11. [Bug Review & Security Fixes](#bug-review--security-fixes)
12. [Folder Structure](#folder-structure)
13. [How to Download Models](#how-to-download-models)
14. [Windows 7 Compatibility](#windows-7-compatibility)
15. [Credits](#credits)

---

## What is Kairos?

Kairos is a **100% portable, offline local AI assistant** that runs entirely from a USB drive. It requires:

- **No system installations** — no Python, no Node.js, no dependencies installed on the host PC
- **No administrative rights** — runs as a standard user
- **No internet connection** — fully offline after initial model download
- **Zero host residue** — when you close it, nothing is left on the host PC

It uses [llama.cpp](https://github.com/ggerganov/llama.cpp) as the inference engine, bundled with all required DLLs, a portable Python 3.8 runtime, and a Node.js runtime — all on the USB drive. You plug it into any Windows PC, double-click one file, and you have a local AI chat with optional PC control capabilities.

---

## How It Works (Architecture)

```
┌─────────────────────────────────────────────────────────┐
│                    USB DRIVE (Kairos)                     │
│                                                           │
│  ┌─────────────┐  ┌──────────────┐  ┌────────────────┐  │
│  │ Launch-AI.bat│  │   engine/     │  │    models/     │  │
│  │ (launcher)   │  │               │  │                │  │
│  │              │  │ llama-server  │  │ .gguf files    │  │
│  │ - picks port │─→│ .exe + DLLs   │─→│ (Llama/Qwen)   │  │
│  │ - picks model│  │               │  │                │  │
│  │ - detects RAM│  │ python_embed/ │  │ qwen_template  │  │
│  │ - starts MCP │  │ (Python 3.8)  │  │ .jinja         │  │
│  │              │  │               │  └────────────────┘  │
│  │              │  │ sse_bridge.py │                      │
│  │              │  │ (MCP bridge)  │                      │
│  │              │  │               │                      │
│  │              │  │ node.exe      │                      │
│  │              │  │ mcpilot.cjs   │                      │
│  │              │  │ (77 tools)    │                      │
│  └─────────────┘  └──────────────┘                      │
│                                                           │
│  ┌─────────────┐                                         │
│  │   skills/    │  (prompt boosters — zero RAM cost)     │
│  └─────────────┘                                         │
└─────────────────────────────────────────────────────────┘
          │                                    │
          │ HTTP localhost:8080                 │ SSE localhost:8082
          ▼                                    ▼
┌──────────────────┐              ┌──────────────────────┐
│  Web Browser      │              │  MCP Bridge           │
│  (Chat UI)        │←─SSE──────  │  (sse_bridge.py)      │
│                   │              │                       │
│  User types:      │              │  Controls:            │
│  "open calc"      │──POST────→  │  - keyboard/mouse     │
│                   │              │  - file operations    │
│  AI responds      │←─response──  │  - window management  │
│  + tool call      │              │  - screenshots        │
│                   │              │  - app launch         │
└──────────────────┘              │  - clipboard          │
                                   │  - registry           │
                                   │  - services           │
                                   └──────────────────────┘
```

### The 3-Component System

1. **llama-server.exe** (in `engine/`) — The llama.cpp inference server. Loads the .gguf model into RAM, serves a web UI on `localhost:8080+`, and handles chat completions with tool-calling support.

2. **sse_bridge.py** (in `engine/`) — A Python SSE (Server-Sent Events) bridge that translates between the browser's MCP protocol and the Node.js-based MCPilot server. Runs on `localhost:8082`. Uses the bundled Python 3.8 embed (`python_embed/pythonw.exe`).

3. **mcpilot.cjs** (in `engine/`) — A Node.js MCP server with 77 tools for Windows control (keyboard, mouse, files, windows, clipboard, screenshots, registry, services, etc.). Runs via the bundled `node.exe`.

---

## Quick Start Guide

### Prerequisites

1. A USB drive (at least 4 GB free space)
2. A Windows PC (Windows 7+ with AVX-capable CPU; see [System Requirements](#system-requirements))
3. The .gguf model files downloaded (see [How to Download Models](#how-to-download-models))

### Steps

1. **Copy the entire `~PortableKairos~` folder** to the root of your USB drive.

2. **Download the model files** (see `models/README.md` for links) and place them in the `models/` folder.

3. **Plug the USB drive** into any Windows PC.

4. **Double-click `Launch-AI.bat`** in the root folder.

5. **Choose your model:**
   - Press `1` for **Llama 3.2 1B** (ultra-fast, ~640MB RAM)
   - Press `2` for **Qwen 2.5 Coder 1.5B** (smarter, with PC control, ~1.4GB RAM)

6. **Wait 30-90 seconds** for the model to load into RAM. A progress indicator shows in the console.

7. **Your browser opens automatically** to `http://127.0.0.1:8080` (or the next available port). Start chatting!

8. **To exit:** Press any key in the command window. Kairos unloads everything from RAM and cleans up. Safe to unplug.

---

## Model Selection Guide

| Model | RAM Usage | Speed | Intelligence | PC Control (MCP) | Best For |
|---|---|---|---|---|---|
| **Llama 3.2 1B** (Option 1) | ~640 MB | ⚡ Ultra-fast | Basic chat | ❌ No | Quick Q&A, 4GB RAM PCs, school PCs |
| **Qwen 2.5 Coder 1.5B** (Option 2) | ~1.4 GB | Fast | Smart (coding, tools) | ✅ Yes | PC control, coding, file ops, automation |

### Which should I choose?

- **School PC with 4GB RAM?** → Option 1 (Llama 3.2 1B). It fits in 640MB and leaves room for the OS.
- **Want to control the PC (open apps, type, screenshot)?** → Option 2 (Qwen 2.5 Coder). The MCP bridge only runs with this model.
- **Just want to chat fast?** → Option 1. It's significantly faster.

---

## PC Control via MCP (Windows MCP Server)

When you choose **Option 2 (Qwen 2.5 Coder)**, the background **Windows MCP Server** automatically launches alongside the AI. This gives Qwen full control over your keyboard, mouse, windows, and apps.

### Setup (one-time, in the browser)

1. Click the **Settings icon** (gear cog in the top-right corner of the chat page).
2. Navigate to the **MCP / Integrations** section.
3. Click **Add MCP Server** and fill in:
   - **Name:** `Jarvis` (or anything you like)
   - **Type:** `SSE`
   - **Server URL:** `http://127.0.0.1:8082/sse`
4. Click **Save/Connect**.

### Example Commands

Once connected, type natural language commands in the chat:

- *"Open Notepad"*
- *"Take a screenshot of the main screen"*
- *"Move the mouse to coordinates 500, 500"*
- *"Type 'Hello World' in the active window"*
- *"List all running processes"*
- *"Copy the clipboard to a file"*

### Available MCP Tools (77 total)

The bundled MCPilot server provides:
- **File operations:** read, write, list, move, copy, delete
- **Process management:** start, stop, read output
- **System info:** OS, CPU, RAM, network, battery, display
- **App & window control:** launch, focus, close, minimize, maximize
- **Keyboard & mouse:** type, click, drag, scroll
- **Clipboard:** get/set
- **Screenshots:** full screen or specific window
- **UI automation:** find, click, read UI elements (UIA)
- **Registry:** get/set/delete
- **Windows services:** list/start/stop
- **And more**

---

## Skill Boosters (Zero-RAM Upgrades)

Kairos includes prompt-based "skill boosters" in the `skills/` folder. These are **system prompts** you paste into the chat UI's System Prompt box. They cost **0 MB extra RAM** — they work entirely within the model's existing context window.

### Available Skills

| Skill | File | Effect |
|---|---|---|
| 🧠 Logical Reasoning Booster | `skills/reasoning_boost.md` | Forces step-by-step Chain-of-Thought reasoning, improving math, logic, and analysis on small models |
| 💻 Advanced Coding Wizard | `skills/code_wizard.md` | Enforces production-quality code with no placeholders, strict error handling, and complete implementations |

### How to Use a Skill

1. Start Kairos (`Launch-AI.bat`)
2. Open the skill file (e.g., `skills/reasoning_boost.md`) in any text editor
3. Copy the system prompt from the markdown code block
4. Paste it into the browser's **System Prompt** text box (in Settings)
5. Click **Save/Apply**
6. Chat with your upgraded model!

---

## System Requirements

### Minimum (Option 1: Llama 3.2 1B)

| Requirement | Minimum | Recommended |
|---|---|---|
| **OS** | Windows 7* (see note) | Windows 10/11 |
| **RAM** | 2 GB free (4 GB total) | 4 GB free |
| **CPU** | Dual-core with AVX | Quad-core with AVX2 |
| **USB** | USB 2.0 (slow) | USB 3.0 (10x faster model loading) |
| **Disk** | 2 GB free on USB | 4 GB free |
| **Internet** | Not required | Not required |

### Recommended (Option 2: Qwen 2.5 Coder + MCP)

| Requirement | Minimum | Recommended |
|---|---|---|
| **OS** | Windows 8.1* | Windows 10/11 |
| **RAM** | 3 GB free (6 GB total) | 8 GB total |
| **CPU** | Quad-core with AVX2 | 8-core with AVX2 |
| **USB** | USB 3.0 | USB 3.0+ |
| **Disk** | 3 GB free on USB | 4 GB free |

### CPU Compatibility

The llama.cpp engine includes CPU-specific DLLs for optimal performance:
- `ggml-cpu-sse42.dll` — oldest supported (SSE4.2, ~2010+ CPUs)
- `ggml-cpu-haswell.dll` — AVX2 (Intel 4th gen+)
- `ggml-cpu-zen4.dll` — AMD Zen 4
- `ggml-cpu-alderlake.dll` — Intel 12th gen+
- And more (sandybridge, ivybridge, cannonlake, icelake, etc.)

If your CPU is very old (pre-2010, no SSE4.2), the engine will fail to start. The launcher detects this and shows a helpful error message.

---

## Manual Configuration & Tweaks

Right-click `Launch-AI.bat` → **Edit** to access these settings.

### 1. Lowering Context Size (Save RAM on 4GB systems)

Find the line:
```bat
llama-server.exe -m "%MODEL_PATH%" -c 16384 ...
```

Change the `-c` parameter:
| Value | RAM Saved | MCP Tool Calling | Notes |
|---|---|---|---|
| `-c 16384` (default) | 0 | ✅ Full | Large context, fits all 7.1K MCP tools |
| `-c 8192` | ~250 MB | ✅ Full | **Recommended for 4GB RAM** |
| `-c 4096` | ~500 MB | ❌ Disabled | Ultra-low RAM, chat only |
| `-c 2048` | ~750 MB | ❌ Disabled | Minimum viable context |

### 2. Changing Network Ports

- **AI Web Port:** The launcher auto-searches ports `8080`–`8090`. To change the range, edit the `:find_port` section.
- **MCP Bridge Port:** Edit `PORT = 8082` in `engine/sse_bridge.py`. Then update the Server URL in your browser's MCP settings to match (e.g., `http://127.0.0.1:8099/sse`).

### 3. CPU Thread Management

Find `-t %THREADS%` in the launcher. The script auto-detects CPU cores and uses `(cores - 1)`, capped at 4. To override:
- `-t 2` — limit to 2 threads (for weak/dual-core CPUs)
- `-t 1` — single-threaded (minimum CPU usage)

### 4. GPU Acceleration

By default, GPU is disabled (`-ngl 0`) for maximum compatibility. If you have a dedicated GPU and want faster inference:
- Change `-ngl 0` to `-ngl 99` to offload all layers to GPU
- Requires CUDA or Vulkan build of llama.cpp (not included — the bundled build is CPU-only for portability)

---

## Offline Diagnostic Checklist

### "Failed to start/load model within 90 seconds"
- **Cause:** Slow USB 2.0 port.
- **Fix:** Use a blue USB 3.0 port (or one on the back of the PC case) for 10x faster loading.

### "Connection failed during initialize / Error POSTing to endpoint"
- **Cause:** Lingering background processes from a previous crash occupying the port.
- **Fix:** Close the terminal and run `Launch-AI.bat` again. It auto-kills leftover processes at startup. Or manually end `llama-server.exe` and `pythonw.exe` in Task Manager.

### "Qwen is responding, but not executing tool actions"
- **Cause:** MCP toggle off, or wrong URL.
- **Fix:** Ensure MCP Server URL is `http://127.0.0.1:8082/sse` and the toggle is ON (green/black).

### "CRITICAL ERROR: CPU or DLL Compatibility Failure (exit code -1073741511)"
- **Cause:** llama-server requires Windows 8+ APIs (CreateFile2). Running on Windows 7.
- **Fix:** See [Windows 7 Compatibility](#windows-7-compatibility) below.

### "CRITICAL ERROR: Missing DLL error (exit code -1073741515)"
- **Cause:** MSVC redistributable DLLs missing.
- **Fix:** Ensure all DLLs in `engine/` are present (vcruntime140.dll, msvcp140.dll, ucrtbase.dll, etc.). Re-copy the engine folder.

---

## Privacy & Data Containment

- ✅ **Complete Offline Functionality:** Unplug the ethernet cable or disconnect WiFi — Kairos continues at full speed.
- ✅ **Zero Host Residue:** All chats, history, prompts, and temp files stay on the USB drive. When you close the window, the model and MCP servers are completely unloaded from RAM. Zero files are left on the host PC.
- ✅ **Localhost-Only:** The AI server (`127.0.0.1:8080`) and MCP bridge (`127.0.0.1:8082`) bind to localhost only. No remote access is possible.
- ✅ **No Telemetry:** No usage data, analytics, or phone-home calls. Nothing leaves the USB drive.

---

## Bug Review & Security Fixes

This release includes the following bug fixes from the original version:

### Fix 1: EXE_PATH undefined (CRITICAL)

**Bug:** `sse_bridge.py` referenced `EXE_PATH` in its `__main__` block, but this variable was never defined (leftover from an older version that used `Sbroenne.WindowsMcp.exe`). This caused `NameError: name 'EXE_PATH' is not defined` on every startup.

**Fix:** Replaced with `MCPILOT_PATH` check (verifies `mcpilot.cjs` exists) and `local_node` check (verifies `node.exe` exists).

### Fix 2: CORS vulnerability (CRITICAL SECURITY)

**Bug:** The SSE bridge set `Access-Control-Allow-Origin: *` (wildcard), which allowed ANY website to connect to the local MCP bridge and control the PC. A malicious website visited in the browser could silently send MCP commands (open apps, type keystrokes, read files, take screenshots).

**Fix:** Restricted CORS to localhost origins only (`http://127.0.0.1*`, `http://localhost*`, `http://[::1]*`). Non-localhost origins receive no CORS headers and are rejected by the browser.

### Fix 3: wmic deprecation (COMPATIBILITY)

**Bug:** `Launch-AI.bat` used `wmic computersystem get totalphysicalmemory` for RAM detection. `wmic` is deprecated on Windows 11 and removed in recent builds, causing RAM detection to fail silently (defaulting to 8GB).

**Fix:** Added PowerShell fallback using `Get-CimInstance` (Win 8+) and `Get-WmiObject` (Win 7) when wmic is unavailable.

---

## Folder Structure

```
~PortableKairos~/
├── README.md                      ← This file
├── Launch-AI.bat                  ← Main launcher (double-click to start)
├── index.html                     ← Chat UI (served by llama-server)
├── payload.json                   ← Sample API payload
├── test_tools.json                ← Sample tool-calling test
├── .gitignore                     ← Excludes *.gguf, *.log, __pycache__
│
├── engine/                        ← Inference engine + runtimes
│   ├── llama-server.exe           ← Main AI server (llama.cpp)
│   ├── llama-cli.exe              ← CLI interface
│   ├── llama-*.exe                ← Other llama.cpp tools
│   ├── *.dll                      ← Runtime DLLs (MSVC, ggml, CUDA stubs)
│   ├── sse_bridge.py              ← MCP SSE bridge (Python 3.8)
│   ├── mcpilot.cjs                ← MCP server (77 tools, Node.js)
│   ├── node.exe                   ← Portable Node.js runtime
│   │
│   ├── python_embed/              ← Portable Python 3.8 runtime
│   │   ├── python.exe
│   │   ├── pythonw.exe            ← Windowless Python (for SSE bridge)
│   │   ├── python38.dll
│   │   ├── python38.zip           ← Standard library
│   │   ├── *.pyd                  ← Built-in modules
│   │   └── *.dll                  ← Python runtime DLLs
│   │
│   └── (CPU-specific ggml DLLs)   ← SSE4.2, AVX, AVX2, Zen4, etc.
│
├── models/                        ← AI model files (download separately)
│   ├── README.md                  ← Download instructions
│   ├── qwen_template.jinja        ← Qwen chat template (included)
│   ├── Llama-3.2-1B-*.gguf        ← DOWNLOAD (~800MB) — gitignored
│   └── qwen2.5-coder-*.gguf       ← DOWNLOAD (~900MB) — gitignored
│
└── skills/                        ← Zero-RAM prompt boosters
    ├── README.md                  ← How to use skills
    ├── reasoning_boost.md         ← Chain-of-Thought reasoning booster
    ├── code_wizard.md             ← Coding quality booster
    └── Skills-Dashboard.html      ← Skills overview page
```

---

## How to Download Models

The .gguf model files are too large for GitHub (each is ~1 GB). See `models/README.md` for direct download links from HuggingFace.

**Quick links:**
1. **Llama 3.2 1B:** https://huggingface.co/lmstudio-community/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf
2. **Qwen 2.5 Coder 1.5B:** https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf

Place the downloaded `.gguf` files in the `models/` folder. The file names must match exactly what `Launch-AI.bat` expects.

---

## Windows 7 Compatibility

### The Problem

`llama-server.exe` (the inference engine) uses the Windows API function `CreateFile2`, which was introduced in **Windows 8**. On Windows 7, this function does not exist, and the executable fails with exit code `-1073741511` ("Missing Entry Point").

### The Solution

**Option A: Use VxKex (recommended)**

[VxKex](https://github.com/vxiiduu/VxKex) is a free compatibility layer that backports Windows 8/10/11 APIs to Windows 7.

1. Download and install VxKex on the Windows 7 PC (one-time setup)
2. Right-click `engine/llama-server.exe` → Properties → VxKex tab
3. Enable VxKex for this executable
4. Run `Launch-AI.bat` normally

**Option B: Use an older llama.cpp build**

If you can find a llama.cpp build compiled against the Windows 7 SDK (pre-2024), it will use `CreateFileW` instead of `CreateFile2`. However, this is not included in this package.

### What DOES work on Windows 7

- ✅ `Launch-AI.bat` — pure batch, works on all Windows versions
- ✅ `python_embed/` — Python 3.8 supports Windows 7
- ✅ `sse_bridge.py` — uses only Python 3.8 compatible APIs
- ✅ `node.exe` — Node.js 18+ requires Windows 8.1, but the bundled version may work on Win7 SP1
- ❌ `llama-server.exe` — requires Windows 8+ (use VxKex)

---

## Credits

- **Concept & Design:** Kushal
- **Inference Engine:** [llama.cpp](https://github.com/ggerganov/llama.cpp) by Georgi Gerganov
- **MCP Server:** MCPilot v3.1 (77 tools, pure Node.js)
- **SSE Bridge:** Custom Python bridge using stdlib only
- **Models:** [Llama 3.2](https://llama.com) by Meta, [Qwen 2.5 Coder](https://qwenlm.github.io) by Alibaba
- **Bug Review & Fixes:** Z.ai Research (EXE_PATH crash fix, CORS vulnerability fix, wmic compatibility fix)

---

*Kairos v1.0 · Bug-fixed release · 2026-07-03*
*Engineered with precision for Kushal. Powered by Antigravity AI.*
