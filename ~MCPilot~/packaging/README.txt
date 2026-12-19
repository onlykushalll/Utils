MCPILOT QUICK START — Authored & Maintained by Kushal (Copyright © 2026)

Windows (10/11, x64 & ARM64 — Smart App Control Safe):
1. Extract this ZIP to a permanent local folder (no admin rights required).
2. Double-click SETUP.cmd (or SETUP.bat). It unblocks ZIP file marks automatically,
   installs official signed Node.js LTS & Cloudflare cloudflared if missing,
   creates a protected per-machine .mcpilot-token, lets you enable an instant
   Cloudflare Quick HTTPS Tunnel (*.trycloudflare.com) or Tunnel Token,
   runs --self-check, and launches MCPilot cleanly.
3. Open http://127.0.0.1:7878/app or the printed public tunnel URL.
4. Use START.cmd / STOP.cmd to start or stop only MCPilot.

macOS & Linux:
1. Extract this ZIP and run: chmod +x setup.sh && ./setup.sh
2. Use ./start.sh and ./stop.sh to manage the background supervisor.

Zero custom unsigned .exe binaries or machine secrets are included in this ZIP.
