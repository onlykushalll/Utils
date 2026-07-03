# 🛡️ ASRD — Antigravity Silent Retry Daemon

> A lightweight background Python daemon that auto-clicks the **"Retry"** button when the Antigravity (Cursor IDE) agent crashes with `"Agent terminated due to error"`. Runs as a completely independent OS process — when the agent dies, this daemon keeps running and recovers it instantly.

---

## Table of Contents

1. [What is ASRD?](#what-is-asrd)
2. [How It Works](#how-it-works)
3. [Quick Start](#quick-start)
4. [File Reference](#file-reference)
5. [Configuration](#configuration)
6. [How the Detection Works](#how-the-detection-works)
7. [System Requirements](#system-requirements)
8. [Troubleshooting](#troubleshooting)
9. [Privacy & Security](#privacy--security)
10. [For AI Agents](#for-ai-agents)
11. [Technical Details](#technical-details)
12. [Credits](#credits)

---

## What is ASRD?

ASRD (Antigravity Silent Retry Daemon) is a **zero-dependency Python background process** that watches the Antigravity IDE window for crash dialogs and automatically clicks the "Retry" button the moment it appears.

When you're running long agentic coding sessions in Antigravity (Cursor IDE), the agent sometimes crashes with `"Agent terminated due to error"`. A blue "Retry" button appears in the bottom-right corner of the window. ASRD detects this button via screen pixel color analysis and clicks it in **under 30 milliseconds** — faster than you can blink.

The result: **unattended overnight coding sessions that survive crashes.** You wake up to finished work, not a crashed agent waiting for a click.

---

## How It Works

```
┌─────────────────────────────────────────────────────────┐
│                   YOUR WINDOWS PC                        │
│                                                          │
│  ┌─────────────────────┐    ┌─────────────────────────┐ │
│  │  Antigravity IDE     │    │  ASRD Daemon            │ │
│  │  (Cursor-based)      │    │  (pythonw.exe, hidden)  │ │
│  │                      │    │                         │ │
│  │  Agent running...    │    │  Polls every 30ms:      │ │
│  │  Agent running...    │    │  1. Is Antigravity      │ │
│  │  Agent CRASHES!      │    │     the foreground      │ │
│  │  ┌──────────────┐   │    │     window?              │ │
│  │  │ Agent         │   │    │  2. Capture bottom-right │ │
│  │  │ terminated    │   │    │     screen region        │ │
│  │  │ due to error  │   │    │  3. Scan for blue pixels │ │
│  │  │               │   │    │     (Retry button color) │ │
│  │  │  [ Retry ] ←───────────── 4. Click! (30ms)       │ │
│  │  └──────────────┘   │    │  5. Restore cursor       │ │
│  │                      │    │  6. Log the event        │ │
│  │  Agent resumes...    │    │  7. Repeat               │ │
│  └─────────────────────┘    └─────────────────────────┘ │
│                                          │               │
│                              ┌───────────┴───────────┐   │
│                              │  asrd.log             │   │
│                              │  (auto-rotated at     │   │
│                              │   500 lines → 300)    │   │
│                              └───────────────────────┘   │
└──────────────────────────────────────────────────────────┘
```

### Key characteristics

- **Silent:** Runs via `pythonw.exe` (no console window). Completely invisible.
- **Fast:** 30ms polling interval when no Retry button is detected. Clicks within 1 frame of the button appearing.
- **Precise:** Only clicks when Antigravity is the **foreground** window. Won't interfere with other apps.
- **Smart:** Uses blue pixel clustering + dimension analysis to distinguish the Retry button from other blue UI elements.
- **Safe:** Saves and restores the cursor position after each click. You won't notice the click happened.
- **Self-healing:** Lock file ensures only one instance runs. Auto-cleans on exit.

---

## Quick Start

### Prerequisites

- **Python 3.7+** with **Pillow** (`pip install Pillow`)
- **Windows** (uses Win32 API via ctypes)
- **Antigravity IDE** installed

### Start the daemon

**Option A: PowerShell launcher (recommended)**
```powershell
powershell -ExecutionPolicy Bypass -File "start_asrd.ps1"
```

**Option B: Direct Python**
```powershell
pythonw.exe asrd.py
```

The daemon starts silently in the background. No window, no output. It's now watching.

### Verify it's running

```powershell
# Check if the lock file exists (present = running)
Test-Path "asrd.lock"

# Check the log
Get-Content "asrd.log" -Tail 5
```

### Stop the daemon

```powershell
# Method 1: Stop all pythonw processes
Stop-Process -Name "pythonw" -Force

# Method 2: Find the PID from the lock file and stop it
$pid = Get-Content "asrd.lock"
Stop-Process -Id $pid -Force
```

---

## File Reference

| File | Purpose | In repo? |
|---|---|---|
| `asrd.py` | The daemon script (213 lines, pure Python + ctypes) | ✅ Yes |
| `start_asrd.ps1` | Silent launcher (runs via `pythonw.exe`, no console) | ✅ Yes |
| `README.md` | This documentation file | ✅ Yes |
| `.gitignore` | Excludes runtime artifacts from git | ✅ Yes |
| `asrd.lock` | PID lock file (present = daemon running) | ❌ Gitignored |
| `asrd.log` | Event log with timestamps (auto-rotated) | ❌ Gitignored |

---

## Configuration

ASRD has **no configuration file**. All settings are hardcoded in `asrd.py` and tuned for optimal performance. To change behavior, edit the source.

### Tunable parameters

| Parameter | Location | Default | Description |
|---|---|---|---|
| Polling interval (no hit) | `main()` loop | `0.03s` (30ms) | How fast to scan when no Retry button is found |
| Cooldown after click | `main()` loop | `0.3s` (300ms) | Wait after clicking before resuming scan |
| Search region X start | `main()` | `40% of window width` | Left boundary of the scan area |
| Search region Y start | `main()` | `window height - 250px` | Top boundary (avoids chat input area) |
| Search region Y end | `main()` | `window height - 100px` | Bottom boundary (avoids Send button) |
| Blue pixel threshold | `is_blue_pixel()` | `b > 140, r < 120, b > r + 30` | What counts as "Retry button blue" |
| Button width range | cluster check | `25-75px` | Expected Retry button width |
| Button height range | cluster check | `15-45px` | Expected Retry button height |
| Pixel density threshold | cluster check | `>= 0.5` | Minimum fill ratio to confirm a button |
| Log rotation cap | `log_event()` | `500 lines → keep 300` | Max log size before rotation |
| Scan step size | pixel loop | `3px` | Skip every 3 pixels for speed (9x faster than 1px) |

---

## How the Detection Works

ASRD doesn't use OCR or template matching — it's pure pixel color analysis, which is **100x faster** and **zero-dependency**.

### Step-by-step

1. **Find the Antigravity window** — Enumerate all visible windows via Win32 `EnumWindows`. Find the one with class name `Chrome_WidgetWin_1` whose process image name contains `antigravity.exe`.

2. **Check foreground status** — Only proceed if Antigravity is the foreground window (the active, visible window). This prevents clicking when you're in another app.

3. **Define the search region** — The bottom-right area of the Antigravity window, excluding the chat input area and Send button (bottom 100px). This is where the Retry button appears on crash.

4. **Capture the screen region** — Use `PIL.ImageGrab.grab()` to grab a screenshot of just the search region (not the full screen — much faster).

5. **Scan for blue pixels** — Iterate every 3rd pixel (step=3 for 9x speedup). A pixel is "blue" if: `b > 140 AND r < 120 AND b > r + 30`. This matches the Retry button's blue color while excluding most other UI elements.

6. **Cluster blue pixels** — Group nearby blue pixels into clusters using a simple spatial clustering algorithm. Merge overlapping/adjacent clusters.

7. **Check cluster dimensions** — For each cluster, check if its width (25-75px) and height (15-45px) match the expected Retry button size. The width must be strictly larger than the height (buttons are wider than tall).

8. **Check pixel density** — Verify the cluster is at least 50% filled with blue pixels (not just a few stray pixels). This prevents false positives from anti-aliased edges of other UI elements.

9. **Click!** — If a valid Retry button is found:
   - Save the current cursor position
   - Move cursor to the center of the detected button
   - Simulate mouse down + mouse up (left click)
   - Restore the cursor to its original position
   - Log the event with timestamp and coordinates

---

## System Requirements

| Requirement | Minimum | Notes |
|---|---|---|
| **OS** | Windows 7+ | Uses Win32 API (ctypes) |
| **Python** | 3.7+ | Uses `from __future__` annotations style |
| **Pillow** | Any version | `pip install Pillow` — only for `ImageGrab` |
| **Antigravity** | Any version | The IDE being monitored |
| **CPU** | Negligible | ~0.5% CPU when polling, 0% when idle |
| **RAM** | ~15 MB | Python process footprint |

### Installing Pillow

```powershell
pip install Pillow
```

If you have multiple Python versions:
```powershell
python -m pip install Pillow
```

---

## Troubleshooting

### "ASRD isn't clicking the Retry button"

1. **Is Antigravity the foreground window?** ASRD only works when Antigravity is the active window. Click on the Antigravity window to bring it to focus.

2. **Is the daemon running?** Check: `Test-Path "asrd.lock"`. If False, start it with `start_asrd.ps1`.

3. **Check the log:** `Get-Content "asrd.log" -Tail 10`. If you see recent "Retry clicked" entries, it IS working.

4. **Is the Retry button the right color?** ASRD looks for blue pixels (`b > 140, r < 120`). If Antigravity updated their UI and the Retry button is now a different color, you'll need to update `is_blue_pixel()` in `asrd.py`.

### "ASRD is clicking the wrong thing"

The detection is tuned for a specific button size (25-75px wide, 15-45px tall). If Antigravity's UI changed, adjust the dimension checks in the cluster validation section of `asrd.py`.

### "Multiple instances are running"

The lock file (`asrd.lock`) prevents this. If it's not working:
```powershell
Stop-Process -Name "pythonw" -Force
Remove-Item "asrd.lock" -Force
# Now restart
powershell -ExecutionPolicy Bypass -File "start_asrd.ps1"
```

### "The daemon crashed"

Check the log for `FATAL:` entries:
```powershell
Select-String -Path "asrd.log" -Pattern "FATAL:"
```

The daemon catches all exceptions and logs them with full tracebacks. It should not crash under normal conditions.

---

## Privacy & Security

- ✅ **No network access** — ASRD makes zero network calls. It only captures screen pixels and simulates mouse clicks.
- ✅ **No data collection** — The log file only contains timestamps and click coordinates. No screenshots, no text content, no personal data.
- ✅ **No elevated permissions** — Runs as a standard user. No admin rights needed.
- ✅ **No external dependencies** — Only uses Python stdlib + Pillow (for screen capture).
- ✅ **Source code is auditable** — 213 lines of Python. Read it yourself.

---

## For AI Agents

> **MANDATORY:** Before starting ANY long-running task, check if `asrd.lock` exists. If not, launch the daemon.

```powershell
# Check if ASRD is running
if (-not (Test-Path "asrd.lock")) {
    powershell -ExecutionPolicy Bypass -File "start_asrd.ps1"
    Start-Sleep -Seconds 2
}
```

This ensures the daemon is active before any agentic coding session begins.

---

## Technical Details

### Why ctypes instead of pyautogui?

`pyautogui` is a heavy dependency (requires Pillow + mouseinfo + pygetwindow + pymsgbox + PyTweening). ASRD uses only `ctypes` (Python stdlib) for all Win32 API calls — `EnumWindows`, `GetWindowRect`, `SetCursorPos`, `mouse_event`, `OpenDesktopW`, `SetThreadDesktop`. This makes ASRD **zero-dependency** except for Pillow's `ImageGrab`.

### Why not OCR?

OCR (Tesseract, EasyOCR) would be more robust but:
- Adds 100+ MB of dependencies
- Runs at 1-5 FPS (too slow — the Retry button should be clicked within 1 frame)
- Requires the button text to be in English

Pixel color analysis runs at **30+ FPS** and is language-agnostic (it detects the blue color, not the text).

### Why the desktop switching?

`OpenDesktopW("Default")` + `SetThreadDesktop()` ensures the daemon can see and interact with the main user desktop even if it was launched from a different desktop context (e.g., from a service or scheduled task). This is a common issue with Windows desktop isolation.

### Lock file mechanism

The lock file (`asrd.lock`) contains the PID of the running daemon. On startup:
1. If the lock file exists, try to remove it.
2. If removal fails (permission denied), another instance is running → `sys.exit(0)`.
3. If removal succeeds, write our PID to the lock file.
4. On exit (normal or crash), remove the lock file.

This ensures exactly one instance runs at a time.

### Log rotation

The log is capped at 500 lines. When it exceeds 500, the oldest 200 lines are removed, keeping the most recent 300. This prevents the log from growing unbounded during long sessions.

---

## Credits

- **Concept & Implementation:** Kushal
- **Inspiration:** The frustration of waking up to a crashed agent that stopped working 6 hours ago
- **Powered by:** Python ctypes + PIL ImageGrab + Win32 API

---

*ASRD v1.0 · 2026-07-03 · Engineered for Kushal*
