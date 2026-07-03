' ============================================================================
' MCPilot Stopper  (c) Z.ai Code
' ============================================================================
' Double-click to cleanly stop MCPilot + Ngrok.
' ============================================================================

Option Explicit

Dim shell
Set shell = CreateObject("WScript.Shell")

' Kill cloudflared and ngrok by image name
shell.Run "cmd /c taskkill /f /im cloudflared.exe 2>nul & taskkill /f /im ngrok.exe 2>nul", 0, True

' Kill node processes running mcpilot (use WMIC for surgical kill)
shell.Run "cmd /c wmic process where ""name='node.exe' and commandline like '%%mcpilot%%'"" call terminate 2>nul", 0, True

' Fallback: if wmic is deprecated on newer Windows, use PowerShell
shell.Run "powershell -NoProfile -Command ""Get-CimInstance Win32_Process -Filter \""name='node.exe'\"" | Where-Object { $_.CommandLine -like '*mcpilot*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }""", 0, True

Set shell = Nothing
