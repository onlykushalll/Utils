[CmdletBinding(SupportsShouldProcess = $true)]
param()

$ErrorActionPreference = "Stop"
$BaseDir = (Resolve-Path -LiteralPath $PSScriptRoot).Path.TrimEnd('\')
$WatchdogFile = (Resolve-Path -LiteralPath (Join-Path $BaseDir "watchdog.cjs")).Path
$ServerFile = (Resolve-Path -LiteralPath (Join-Path $BaseDir "mcpilot.cjs")).Path
$WatchdogVbs = (Resolve-Path -LiteralPath (Join-Path $BaseDir "StartWatchdog.vbs")).Path
$LauncherFile = (Resolve-Path -LiteralPath (Join-Path $BaseDir "StartMCPilot.ps1")).Path

function Test-CommandRunsFile([string]$CommandLine, [string]$FilePath) {
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return $false }
    $pattern = '(?i)(?:^|[\s"''])' + [regex]::Escape($FilePath) + '(?:[\s"'']|$)'
    return [regex]::IsMatch($CommandLine, $pattern)
}

$task = Get-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction SilentlyContinue
if ($task) {
    $expectedAction = $false
    foreach ($action in $task.Actions) {
        if (Test-CommandRunsFile ([string]$action.Arguments) $WatchdogVbs) { $expectedAction = $true }
    }
    if ($expectedAction -and [string]$task.State -eq "Running" -and $PSCmdlet.ShouldProcess("MCPilot_Watchdog scheduled task", "Stop current run")) {
        try { Stop-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction Stop } catch {}
        Start-Sleep -Milliseconds 700
    }
}

$CfLog = Join-Path $BaseDir "logs\cloudflared.log"
$managedFiles = @($WatchdogFile, $ServerFile, $WatchdogVbs, $LauncherFile)
$processes = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$candidates = @($processes | Where-Object {
    $commandLine = [string]$_.CommandLine
    foreach ($file in $managedFiles) {
        if (Test-CommandRunsFile $commandLine $file) { return $true }
    }
    if ($_.Name -ieq "cloudflared.exe" -and (Test-CommandRunsFile $commandLine $CfLog)) { return $true }
    return $false
})
$candidateIds = @($candidates | ForEach-Object { [int]$_.ProcessId })
$roots = @($candidates | Where-Object { [int]$_.ParentProcessId -notin $candidateIds })

if (-not $roots.Count) {
    Write-Output "MCPilot is already stopped."
    exit 0
}

if ($WhatIfPreference) {
    foreach ($root in $roots | Sort-Object ProcessId -Unique) {
        Write-Output "Would stop MCPilot process tree PID $($root.ProcessId)."
    }
    exit 0
}

$taskkill = Join-Path $env:SystemRoot "System32\taskkill.exe"
foreach ($root in $roots | Sort-Object ProcessId -Unique) {
    $target = "MCPilot process tree PID $($root.ProcessId)"
    if (-not $PSCmdlet.ShouldProcess($target, "Stop only this MCPilot process tree")) { continue }
    $prevErr = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & $taskkill /PID ([string]$root.ProcessId) /T /F 2>$null | Out-Null
    $killExit = $LASTEXITCODE
    $ErrorActionPreference = $prevErr
    if ($killExit -ne 0) {
        $stillRunning = Get-CimInstance Win32_Process -Filter "ProcessId=$($root.ProcessId)" -ErrorAction SilentlyContinue
        if ($stillRunning) {
            Write-Error "Windows denied stopping MCPilot process tree PID $($root.ProcessId). Run the stopper as administrator."
            exit 5
        }
    }
}

Start-Sleep -Milliseconds 500
$remaining = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
    (Test-CommandRunsFile ([string]$_.CommandLine) $WatchdogFile) -or
    (Test-CommandRunsFile ([string]$_.CommandLine) $ServerFile)
})
if ($remaining.Count) {
    Write-Error "MCPilot processes remain: $($remaining.ProcessId -join ', ')."
    exit 5
}
Write-Output "Stopped MCPilot and only the child processes owned by its watchdog. Unrelated Node and tunnel processes were left alone."
