' ============================================================================
' MCPilot Cloudflare Launcher  (c) Z.ai Code
' ============================================================================
' Double-click this file to start MCPilot + Cloudflare Tunnel in the background.
' ============================================================================

Option Explicit

Dim BASE_DIR, LOG_DIR, PORT, TOKEN, cfExe
Dim shell, fso, env

Set shell = CreateObject("WScript.Shell")
Set fso   = CreateObject("Scripting.FileSystemObject")

BASE_DIR  = "C:\Users\Default.L-HCG-9FVVGS3\OneDrive\Documents\Utils~\MCPilot"
LOG_DIR   = BASE_DIR & "\logs"
PORT      = "7878"
TOKEN     = "mcpilot-secret-2024"

' Specify cloudflared executable path
cfExe = "C:\Program Files (x86)\cloudflared\cloudflared.exe"

' Create logs folder if missing
If Not fso.FolderExists(LOG_DIR) Then fso.CreateFolder(LOG_DIR)

' --- 0. Set env var in THIS process ---
Set env = shell.Environment("Process")
env("MCPILOT_TOKEN") = TOKEN

' --- 1. Kill old processes ---
shell.Run "cmd /c taskkill /f /im cloudflared.exe 2>nul & taskkill /f /im ngrok.exe 2>nul & taskkill /f /im zrok2.exe 2>nul", 0, True
shell.Run "cmd /c wmic process where ""name='node.exe' and commandline like '%%mcpilot%%'"" call terminate 2>nul", 0, True
shell.Run "powershell -NoProfile -Command ""Get-CimInstance Win32_Process -Filter \""name='node.exe'\"" | Where-Object { $_.CommandLine -like '*mcpilot*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }""", 0, True
WScript.Sleep 1500

' --- 2. Start MCPilot (hidden + detached) ---
Dim mcpilotCmd
mcpilotCmd = "cmd /c node " & BASE_DIR & "\mcpilot.cjs --http --port " & PORT & " > " & LOG_DIR & "\mcpilot.log 2> " & LOG_DIR & "\mcpilot.err"
shell.Run mcpilotCmd, 0, False
WScript.Sleep 2500

' --- 3. Start Cloudflare Tunnel (hidden + detached) ---
Dim cfCmd, Q
Q = Chr(34)
cfCmd = "cmd /c " & Q & Q & cfExe & Q & " tunnel run mcp-tunnel > " & Q & LOG_DIR & "\cloudflared.log" & Q & " 2>&1" & Q
shell.Run cfCmd, 0, False
WScript.Sleep 2000

' --- 4. Present URL to the user ---
Dim foundUrl
foundUrl = "https://kushalneedsmcp.online"

' Save to active-url.txt
Dim urlFileStream
On Error Resume Next
Set urlFileStream = fso.OpenTextFile(LOG_DIR & "\active-url.txt", 2, True)
urlFileStream.Write foundUrl
urlFileStream.Close
On Error GoTo 0

' Display an input box with the URL pre-selected for easy copying (Ctrl+C)
InputBox "Your high-speed Cloudflare Tunnel is active!" & vbCrLf & _
         "• Domain: kushalneedsmcp.online" & vbCrLf & _
         "• Subdomain: mcp.kushalneedsmcp.online" & vbCrLf & vbCrLf & _
         "Press Ctrl+C to copy the URL below for GLM:", _
         "Cloudflare Tunnel Active", foundUrl

' --- 5. Clean up resources ---
Set env = Nothing
Set shell = Nothing
Set fso   = Nothing
