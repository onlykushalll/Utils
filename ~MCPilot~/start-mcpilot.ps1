# start-mcpilot.ps1
$ErrorActionPreference = "Continue"

$baseDir = "C:\Users\Default.L-HCG-9FVVGS3\OneDrive\Documents\Utils~\MCPilot"
$logDir = "$baseDir\logs"
if (!(Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force
}

$cfExe = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
$token = "mcpilot-secret-2024"
$env:MCPILOT_TOKEN = $token

Write-Host "1. Killing old node + cloudflared + zrok processes..."
try {
    Get-Process | Where-Object { $_.ProcessName -like "*cloudflared*" -or $_.ProcessName -like "*ngrok*" -or $_.ProcessName -like "*zrok*" } | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { $_.CommandLine -like "*mcpilot*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch {
    Write-Host "Process termination warning: $_"
}
Start-Sleep -Seconds 2

Write-Host "2. Starting MCPilot..."
try {
    Remove-Item "$logDir\mcpilot.log" -ErrorAction SilentlyContinue
    Remove-Item "$logDir\mcpilot.err" -ErrorAction SilentlyContinue
    Start-Process -FilePath "node" -ArgumentList "$baseDir\mcpilot.cjs --http --port 7878" -WindowStyle Hidden -RedirectStandardOutput "$logDir\mcpilot.log" -RedirectStandardError "$logDir\mcpilot.err"
    Write-Host "MCPilot started in background."
} catch {
    Write-Host "Failed to start MCPilot: $_"
}
Start-Sleep -Seconds 3

Write-Host "3. Starting Cloudflare Tunnel..."
try {
    Remove-Item "$logDir\cloudflared.log" -ErrorAction SilentlyContinue
    Start-Process -FilePath $cfExe -ArgumentList "tunnel run mcp-tunnel" -WindowStyle Hidden -RedirectStandardOutput "$logDir\cloudflared.log" -RedirectStandardError "$logDir\cloudflared.log"
    Write-Host "Cloudflare tunnel started in background."
} catch {
    Write-Host "Failed to start Cloudflare tunnel: $_"
}
