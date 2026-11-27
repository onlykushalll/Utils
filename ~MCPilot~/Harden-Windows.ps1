# Harden-Windows.ps1 - run once as the MCPilot user. Locks secret files and keeps the laptop awake on AC (Modern Standby kills the tunnel).
param([string]$Dir = 'C:\Users\Default.L-HCG-9FVVGS3\OneDrive\Documents\Utils~\MCPilot')
$me = "$env:USERDOMAIN\$env:USERNAME"
$secrets = @('.mcpilot-token', '.mcpilot-oauth-clients.json', 'MCPilot-Shareable\.mcpilot-token', 'MCPilot-Shareable\credentials.json', 'MCPilot-Shareable\config.yml') | ForEach-Object { Join-Path $Dir $_ }
$secrets += @(Get-ChildItem (Join-Path $env:USERPROFILE '.cloudflared') -Filter *.json -ErrorAction SilentlyContinue | ForEach-Object FullName)
foreach ($f in $secrets) { if (Test-Path $f) { icacls $f /inheritance:r /grant:r "${me}:(F)" "SYSTEM:(F)" | Out-Null; "locked  $f" } }
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change monitor-timeout-ac 10
powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 0
powercfg /setacvalueindex SCHEME_CURRENT 19cbb8fa-5279-450e-9fac-8a3d5fedd0c1 12bbebe6-58d6-4636-95bb-3217ef867c1a 0
powercfg /setactive SCHEME_CURRENT
'done: secrets locked, no sleep on AC, Wi-Fi at max performance on AC'
