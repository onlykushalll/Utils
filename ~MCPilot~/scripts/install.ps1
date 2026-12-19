# Copyright (c) 2026 Kushal - MCPilot Windows Zero-SAC One-Line Installer (Windows 10 & 11)
param(
    [string]$ServerUrl = "__MCPILOT_ORIGIN__",
    [string]$InstallDir = $(if ($env:MCPILOT_DIR) { $env:MCPILOT_DIR } else { Join-Path $env:LOCALAPPDATA "MCPilot" }),
    [string]$TunnelMode = $(if ($env:MCPILOT_TUNNEL_MODE) { $env:MCPILOT_TUNNEL_MODE } else { "Auto" }),
    [string]$TunnelToken = $(if ($env:MCPILOT_TUNNEL_TOKEN) { $env:MCPILOT_TUNNEL_TOKEN } else { "" }),
    [string]$TunnelHostname = $(if ($env:MCPILOT_TUNNEL_HOST) { $env:MCPILOT_TUNNEL_HOST } else { "" }),
    [string]$ClaimCode = "__MCPILOT_CLAIM__",
    [switch]$NonInteractive,
    [switch]$HardenPower
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 12288 } catch {}

if ($ClaimCode -like "*MCPILOT_CLAIM*") { $ClaimCode = "" }
if (-not $ClaimCode -and $env:MCPILOT_CLAIM) {
    $ClaimCode = [string]$env:MCPILOT_CLAIM
}
# Scrub claim secret from environment before spawning child setup processes
if (Test-Path Env:\MCPILOT_CLAIM) { Remove-Item Env:\MCPILOT_CLAIM -ErrorAction SilentlyContinue }
if (-not $NonInteractive -and $env:MCPILOT_NONINTERACTIVE -eq "1") { $NonInteractive = $true }
if (-not $HardenPower -and $env:MCPILOT_HARDEN_POWER -eq "1") { $HardenPower = $true }

if (-not $ServerUrl -or $ServerUrl -like "*MCPILOT_ORIGIN*") {
    throw "ServerUrl is required (example: https://your-host)."
}
$ServerUrl = $ServerUrl.TrimEnd("/")

function Set-PrivateFileAcl([string]$PathToLock) {
    try {
        $sid = "*" + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        & icacls.exe $PathToLock /inheritance:r /grant:r "${sid}:(F)" "*S-1-5-18:(F)" | Out-Null
    } catch {}
}

Write-Host "================================================================" -ForegroundColor Cyan
Write-Host "  MCPilot Smart Installer  |  Copyright (c) 2026 Kushal" -ForegroundColor Cyan
Write-Host "================================================================" -ForegroundColor Cyan
Write-Host "[MCPilot] Source     : $ServerUrl"
Write-Host "[MCPilot] InstallDir : $InstallDir"

$info = Invoke-RestMethod -Uri "$ServerUrl/download/info.json" -UseBasicParsing
$pkg = $info.files | Where-Object { $_.name -eq "MCPilot-Portable.zip" } | Select-Object -First 1
if (-not $pkg) { $pkg = $info.files | Select-Object -First 1 }
if (-not $pkg) { throw "Download metadata did not advertise a portable package." }

$dlUrl = if ($pkg.url -match "^https?://") { $pkg.url } else { "$ServerUrl$($pkg.url)" }
$tmpZip = Join-Path $env:TEMP ("MCPilot-Portable-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".zip")
$stageDir = Join-Path $env:TEMP ("MCPilot-Stage-" + [guid]::NewGuid().ToString("N").Substring(0, 8))

try {
    Write-Host "[MCPilot] Downloading $($pkg.name) ($([math]::Round($pkg.bytes / 1024, 1)) KB)..." -ForegroundColor Yellow
    Invoke-WebRequest -Uri $dlUrl -OutFile $tmpZip -UseBasicParsing
    if ($pkg.sha256) {
        $actual = (Get-FileHash -LiteralPath $tmpZip -Algorithm SHA256).Hash.ToLowerInvariant()
        $expected = ([string]$pkg.sha256).Trim().ToLowerInvariant()
        if ($actual -ne $expected) {
            throw "SHA-256 verification failed! Expected $expected, got $actual."
        }
        Write-Host "[MCPilot] SHA-256 verified ($($actual.Substring(0, 12))...)" -ForegroundColor Green
    }

    Expand-Archive -LiteralPath $tmpZip -DestinationPath $stageDir -Force
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

    $preserve = @(".mcpilot-token", ".mcpilot-admin-hash", ".mcpilot-config.json", ".mcpilot-policy.json", ".mcpilot-oauth-clients.json", ".mcpilot-peer.json", ".mcpilot-tunnel-token", ".mcpilot-tunnel-host", ".mcpilot-tunnel-mode", "config.yml", "credentials.json")
    Get-ChildItem -LiteralPath $stageDir -Force | ForEach-Object {
        $dest = Join-Path $InstallDir $_.Name
        if ($preserve -contains $_.Name -and (Test-Path -LiteralPath $dest)) { return }
        if ($_.PSIsContainer) {
            if ($_.Name -eq "logs" -and (Test-Path -LiteralPath $dest)) { return }
            if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force -ErrorAction SilentlyContinue }
            Copy-Item -LiteralPath $_.FullName -Destination $dest -Recurse -Force
        } else {
            Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
        }
    }
    Get-ChildItem -LiteralPath $InstallDir -Recurse -Force -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
} finally {
    Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
}

if ($ClaimCode) {
    $trimmedCode = $ClaimCode.Trim()
    $ClaimCode = ""
    Write-Host "[MCPilot] Claiming one-time PC2 parity configuration from host..." -ForegroundColor Yellow
    $claimBody = (@{ code = $trimmedCode } | ConvertTo-Json -Compress)
    $trimmedCode = ""
    $claimResp = Invoke-RestMethod -Method Post -Uri "$ServerUrl/api/provision/claim" -ContentType "application/json" -Body $claimBody -UseBasicParsing
    if (-not $claimResp -or -not $claimResp.ok) {
        throw "Could not claim PC2 provisioning package."
    }
    $utf8NoBom = New-Object Text.UTF8Encoding($false)
    if ($claimResp.appConfig -and -not (Test-Path -LiteralPath (Join-Path $InstallDir ".mcpilot-config.json"))) {
        $cfgPath = Join-Path $InstallDir ".mcpilot-config.json"
        [IO.File]::WriteAllText($cfgPath, ($claimResp.appConfig | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)
        Set-PrivateFileAcl $cfgPath
    }
    if ($claimResp.adminHash -and -not (Test-Path -LiteralPath (Join-Path $InstallDir ".mcpilot-admin-hash"))) {
        $hashPath = Join-Path $InstallDir ".mcpilot-admin-hash"
        [IO.File]::WriteAllText($hashPath, ($claimResp.adminHash | ConvertTo-Json -Depth 4) + "`n", $utf8NoBom)
        Set-PrivateFileAcl $hashPath
    }
    if ($claimResp.tunnelCredentials) {
        $credPath = Join-Path $InstallDir "credentials.json"
        $credText = if ($claimResp.tunnelCredentials -is [string]) { $claimResp.tunnelCredentials } else { ($claimResp.tunnelCredentials | ConvertTo-Json -Depth 6 -Compress) }
        [IO.File]::WriteAllText($credPath, $credText.TrimEnd() + "`n", $utf8NoBom)
        Set-PrivateFileAcl $credPath
    }
    if ($claimResp.tunnelConfigYaml) {
        $ymlPath = Join-Path $InstallDir "config.yml"
        [IO.File]::WriteAllText($ymlPath, [string]$claimResp.tunnelConfigYaml, $utf8NoBom)
        Set-PrivateFileAcl $ymlPath
        $TunnelMode = "Config"
        if ($claimResp.tunnelHost) { $TunnelHostname = [string]$claimResp.tunnelHost }
    }
    if ($claimResp.hardenPower -eq $true) { $HardenPower = $true }
    $NonInteractive = $true
    Write-Host "[MCPilot] Claimed parity config ($(if ($claimResp.tunnelHost) { $claimResp.tunnelHost } else { 'local profile' })). A fresh unique .mcpilot-token will still be minted for this PC." -ForegroundColor Green
}

# Launch SetupMCPilot.ps1 in a child PowerShell process with -ExecutionPolicy Bypass
# so stock Windows 10 systems defaulting to ExecutionPolicy=Restricted never block local scripts.
$setupPs1 = Join-Path $InstallDir "SetupMCPilot.ps1"
$setupArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $setupPs1, "-TunnelMode", $TunnelMode)
if ($TunnelToken) { $setupArgs += @("-TunnelToken", $TunnelToken) }
if ($TunnelHostname) { $setupArgs += @("-TunnelHostname", $TunnelHostname) }
if ($NonInteractive) { $setupArgs += "-NonInteractive" }
if ($HardenPower) { $setupArgs += "-HardenPower" }

$psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
if (-not (Test-Path -LiteralPath $psExe)) { $psExe = "powershell.exe" }
& $psExe @setupArgs
if ($LASTEXITCODE -ne 0) {
    throw "MCPilot setup exited with code $LASTEXITCODE."
}
