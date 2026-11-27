MCPILOT QUICK START

1. Extract this folder to a permanent location.
2. Run SETUP.bat once. Setup creates a protected key and one limited-privilege logon task.
3. Open http://127.0.0.1:7878/app when you want the control room. A private-LAN device can use http://<MCPilot-PC-LAN-IP>:7878/app.
4. Run START.bat to start MCPilot in the background without opening a browser; open http://127.0.0.1:7878/app when you want the control room. Run STOP.bat to stop MCPilot only.

The watchdog checks MCPilot every 15 seconds and restarts only its own child processes. The browser app uses the existing server and adds no separate server process.

The ZIP excludes keys, PC2 profiles, OAuth registrations, logs, and tunnel credentials. Remote dashboard access requires the MCPilot key. Configure Cloudflare credentials only if this machine needs a tunnel.
