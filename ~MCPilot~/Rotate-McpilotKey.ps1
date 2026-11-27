# Rotate-McpilotKey.ps1 - new random MCPilot key, locked ACL, stack restart. Prints no secret; the new key goes to the clipboard.
param([string]$Dir = 'C:\Users\Default.L-HCG-9FVVGS3\OneDrive\Documents\Utils~\MCPilot')
$ErrorActionPreference = 'Stop'
$tokenFile = Join-Path $Dir '.mcpilot-token'
if (-not (Test-Path $tokenFile)) { throw "No $tokenFile - wrong -Dir?" }
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$new = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
[IO.File]::WriteAllText($tokenFile, $new, (New-Object Text.UTF8Encoding($false)))
$me = "$env:USERDOMAIN\$env:USERNAME"
icacls $tokenFile /inheritance:r /grant:r "${me}:(F)" "SYSTEM:(F)" | Out-Null
Set-Clipboard -Value $new
# OAuth tokens are signed with the key and every client config holds it: restart the whole stack
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'watchdog\.cjs|mcpilot\.cjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" | Where-Object { $_.CommandLine -match 'config\.yml' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName 'MCPilot_Watchdog'
"New key saved to $tokenFile (ACL: you + SYSTEM) and copied to the clipboard."
"Next: paste it on the consent page when you reconnect Claude; update Gemini/Codex/GLM/other client configs; rotate PC2 separately; delete the old key from Force_Shutdown_PC2.bat."
