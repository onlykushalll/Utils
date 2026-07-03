# 🔮 Kairos (Local AI Assistant & OS Controller)

**Idea by Kushal**  
*The Ultimate Offline Local Intelligence Engine on a Pendrive.*

---

## 🚀 Quick Start Guide (No Setup Required)

**Kairos** is engineered to be **100% plug-and-play**. It requires **no system installations, no configurations, and no administrative rights**. It runs flawlessly even on restricted school PCs!

### 1. Plug in the USB Drive
Insert the pendrive into any USB port on the Windows PC.

### 2. Double-click the Launcher
Open the drive directory and double-click **`Launch-AI.bat`**. 
* A command terminal will open, allowing you to choose your model:
  * **Option 1:** `Llama 3.2 1B` (Ultra-fast, lowest RAM usage: ~640MB)
  * **Option 2:** `Qwen 2.5 Coder 1.5B` (Smartest low-RAM model with PC control / MCP support: ~1.4GB)
* The engine will instantly load the chosen model into the host computer's RAM.

### 3. Start Chatting
Your default web browser (Edge, Chrome, or Firefox) will automatically pop open to your private local chat terminal at:
👉 **`http://127.0.0.1:8080`** (or another dynamically allocated port listed in the console)

---

## ⚡ Wield Full Control Over Your PC (Zero-Setup Windows MCP)

When you choose **Option 2 (Qwen 2.5 Coder)**, the background **Windows MCP Server** automatically launches alongside the AI!

To give Qwen instant, full control over your keyboard, mouse, windows, and apps:
1. Click the **Settings icon** (the gear cog in the top-right corner of the chat page).
2. Navigate to the **MCP / Integrations** section.
3. Click **Add MCP Server** and fill in these exact details:
   * **Name:** `Jarvis` (or anything you like)
   * **Type:** `SSE`
   * **Server URL:** `http://127.0.0.1:8082/sse`
4. Click **Save/Connect**.

🎉 **You're all set!** You can now type natural commands in the chat to control the computer:
* *"Open Notepad"*
* *"Take a screenshot of the main screen"*
* *"Move the mouse to coordinates 500, 500"*

---

## 🛠️ Manual Configuration & Tweak Guide (For School PCs)

If a school PC has very low RAM (e.g. only 4GB), or if you run into port conflicts, you can easily tweak the settings inside **`Launch-AI.bat`** (Right-click -> Edit).

### 1. Lowering Context Size (To save RAM on 4GB systems)
By default, the context window is set to `16384` (16K) to fit the large MCP tool schemas. If the host PC is lagging or running out of RAM, you can lower it manually:
* Open `Launch-AI.bat` and locate this line:
  `... llama-server.exe -m "%MODEL_PATH%" -c 16384 ...`
* Change the `-c 16384` parameter:
  * `-c 8192` (8K context) -> **Recommended low-RAM setting for MCP**. Saves ~250MB RAM while fully fitting the 7.1K tools schema.
  * `-c 4096` or `-c 2048` -> **Ultra-low RAM** (Note: MCP tool calling will be disabled due to space limits, but normal chat will work at lighting speed with ~600MB total RAM).

### 2. Changing the Network Ports (If ports 8080 or 8082 are blocked)
* **AI Web Port:** The batch file automatically searches for open ports between `8080` and `8090` for the chat UI.
* **MCP Bridge Port:** The Python SSE bridge runs on port **`8082`**. If a school firewall blocks this port:
  1. Open `engine\sse_bridge.py` and change the line `PORT = 8082` to a different number (e.g., `8099`).
  2. In your browser's MCP configuration settings, update the Server URL to match the new port (e.g. `http://127.0.0.1:8099/sse`).

### 3. CPU Thread Management
If the school PC has a very weak processor (e.g. 2 cores) or gets extremely hot, you can throttle the processor threads:
* Look for `-t %THREADS%` in the launcher.
* You can change it to `-t 2` or `-t 1` to prevent CPU throttling.

---

## 🔍 Offline Diagnostic Checklist (What to do if something fails)

1. **"Failed to start/load model within 90 seconds"**
   * **Cause:** The USB port you plugged into is a slow USB 2.0 port.
   * **Fix:** Plug the pendrive into a blue USB port (USB 3.0) or one on the back of the PC case for 10x faster speeds.

2. **"Connection failed during initialize / Error POSTing to endpoint"**
   * **Cause:** Lingering background tasks from a previous crash are occupying the network port.
   * **Fix:** Close the terminal window and run `Launch-AI.bat` again. It will automatically run a force-kill sequence at startup to release all ports. Alternatively, open Task Manager and end task on `llama-server.exe` and `Sbroenne.WindowsMcp.exe`.

3. **"Qwen is responding, but not executing tool actions"**
   * **Cause:** The MCP toggle button in settings was turned off, or the URL entered is incorrect.
   * **Fix:** Double-check that your MCP Server URL in settings is set exactly to `http://127.0.0.1:8082/sse` and the switch is turned ON (green/black).

---

## 🔒 100% Privacy & Data Containment

* **Complete Offline Functionality:** Kairos operates completely offline. You can unplug the host PC's ethernet cable or disconnect from Wi-Fi, and the AI will continue functioning at full speed.
* **Zero Host Residue:** All chats, history, prompts, and temporary computations are isolated within the USB drive. When you close the batch window, the model and MCP servers are completely unloaded from RAM and zero files are left behind on the host PC!

---

*Engineered with precision for Kushal. Powered by Antigravity AI.*
