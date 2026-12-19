[CmdletBinding()]
param(
    [switch]$OpenDashboard,
    [switch]$Foreground
)

$ErrorActionPreference = "Stop"
$BaseDir = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$WatchdogFile = Join-Path $BaseDir "watchdog.cjs"
$TokenFile = Join-Path $BaseDir ".mcpilot-token"
$ExpectedVersion = "4.0.0"
$McpPort = if ($env:MCPILOT_PORT -match '^\d{1,5}$' -and [int]$env:MCPILOT_PORT -in 1..65535) { [int]$env:MCPILOT_PORT } else { 7878 }
$WatchdogPort = if ($env:MCPILOT_WATCHDOG_PORT -match '^\d{1,5}$' -and [int]$env:MCPILOT_WATCHDOG_PORT -in 1..65535) { [int]$env:MCPILOT_WATCHDOG_PORT } else { 27878 }
$HealthUrl = "http://127.0.0.1:$McpPort/health"
$WatchdogUrl = "http://127.0.0.1:$WatchdogPort/status"
$DashboardUrl = "http://127.0.0.1:$McpPort/app"

if (-not (Test-Path -LiteralPath $TokenFile -PathType Leaf)) { throw "MCPilot key file is missing. Run setup; the launcher will not replace the key." }
if (-not (Test-Path -LiteralPath $WatchdogFile -PathType Leaf)) { throw "MCPilot watchdog is missing from $BaseDir." }
$NodePath = $null
$NodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $NodeCommand) { $NodeCommand = Get-Command node -ErrorAction SilentlyContinue }
if ($NodeCommand -and (Test-Path -LiteralPath $NodeCommand.Source -PathType Leaf)) {
    $NodePath = $NodeCommand.Source
} else {
    foreach ($cand in @(
        (Join-Path $env:ProgramFiles "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe")
    )) {
        if ($cand -and (Test-Path -LiteralPath $cand -PathType Leaf)) { $NodePath = $cand; break }
    }
}
if (-not $NodePath) { throw "Node.js is required. Install Node.js LTS, then run setup again." }

if ($Foreground) {
    & $NodePath $WatchdogFile
    exit $LASTEXITCODE
}

function Get-LocalJson([string]$Uri) {
    try { return Invoke-RestMethod -Uri $Uri -TimeoutSec 2 -ErrorAction Stop }
    catch { return $null }
}

function Open-DashboardIfRequested {
    if ($OpenDashboard) { Start-Process -FilePath $DashboardUrl }
}

$health = Get-LocalJson $HealthUrl
if ($health) {
    if ([string]$health.version -ne $ExpectedVersion) {
        throw "MCPilot v$($health.version) is already running. Double-click kill-mcpilot.vbs, wait a few seconds, then run StartMCPilot.vbs again to load v$ExpectedVersion."
    }
    Open-DashboardIfRequested
    return
}

$watchdog = Get-LocalJson $WatchdogUrl
if ($watchdog) {
    if ([string]$watchdog.version -ne $ExpectedVersion) {
        throw "MCPilot watchdog v$($watchdog.version) is already running. Double-click kill-mcpilot.vbs, then StartMCPilot.vbs to load v$ExpectedVersion."
    }
} else {
    $task = Get-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction SilentlyContinue
    if ($task) {
        if ([string]$task.State -ne "Running") { Start-ScheduledTask -TaskName "MCPilot_Watchdog" }
    } else {
        $argument = '"' + $WatchdogFile + '"'
        Start-Process -FilePath $NodePath -ArgumentList $argument -WorkingDirectory $BaseDir -WindowStyle Hidden
    }
}

if ($OpenDashboard) {
    $deadline = (Get-Date).AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 500
        $health = Get-LocalJson $HealthUrl
        if ($health) {
            if ([string]$health.version -ne $ExpectedVersion) {
                throw "MCPilot v$($health.version) answered on port $McpPort; stop that older process before opening the updated app."
            }
            Open-DashboardIfRequested
            return
        }
    } while ((Get-Date) -lt $deadline)
    throw "MCPilot did not become healthy within 20 seconds. Check logs\watchdog.log."
}
