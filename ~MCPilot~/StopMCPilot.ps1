[CmdletBinding(SupportsShouldProcess = $true)]
param()

$ErrorActionPreference = "Stop"
$BaseDir = (Resolve-Path -LiteralPath $PSScriptRoot).Path.TrimEnd('\')
$WatchdogFile = (Resolve-Path -LiteralPath (Join-Path $BaseDir "watchdog.cjs")).Path
$ServerFile = (Resolve-Path -LiteralPath (Join-Path $BaseDir "mcpilot.cjs")).Path
$WatchdogVbs = (Resolve-Path -LiteralPath (Join-Path $BaseDir "StartWatchdog.vbs")).Path
$LauncherFile = (Resolve-Path -LiteralPath (Join-Path $BaseDir "StartMCPilot.ps1")).Path
$NativeExe = Join-Path $BaseDir "bin\mcpilot-native.exe"
$CfLog = Join-Path $BaseDir "logs\cloudflared.log"
$CfConfig = Join-Path $BaseDir "config.yml"
$TokenFile = Join-Path $BaseDir ".mcpilot-token"
$WatchdogPort = if ($env:MCPILOT_WATCHDOG_PORT -match '^\d{1,5}$' -and [int]$env:MCPILOT_WATCHDOG_PORT -in 1..65535) { [int]$env:MCPILOT_WATCHDOG_PORT } else { 27878 }

function Test-CommandRunsFile([string]$CommandLine, [string]$FilePath) {
    if ([string]::IsNullOrWhiteSpace($CommandLine) -or [string]::IsNullOrWhiteSpace($FilePath)) { return $false }
    $pattern = '(?i)(?:^|[\s"''])' + [regex]::Escape($FilePath) + '(?:[\s"'']|$)'
    return [regex]::IsMatch($CommandLine, $pattern)
}

function Get-ScopedMCPilotProcesses {
    $managedFiles = @($WatchdogFile, $ServerFile, $WatchdogVbs, $LauncherFile)
    $processes = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    return @($processes | Where-Object {
        $procId = [int]$_.ProcessId
        if ($procId -le 0 -or $procId -eq $PID) { return $false }
        $commandLine = [string]$_.CommandLine
        $exePath = [string]$_.ExecutablePath
        foreach ($file in $managedFiles) {
            if (Test-CommandRunsFile $commandLine $file) { return $true }
        }
        if ($_.Name -ieq "mcpilot-native.exe" -and (($exePath -ieq $NativeExe) -or (Test-CommandRunsFile $commandLine $NativeExe))) {
            return $true
        }
        if ($_.Name -ieq "cloudflared.exe" -and ((Test-CommandRunsFile $commandLine $CfLog) -or (Test-CommandRunsFile $commandLine $CfConfig))) {
            return $true
        }
        return $false
    })
}

# 1. Request graceful Watchdog shutdown first so it stops its managed server & tunnel trees cleanly
if (-not $WhatIfPreference -and (Test-Path -LiteralPath $TokenFile -PathType Leaf)) {
    if ($PSCmdlet.ShouldProcess("MCPilot watchdog HTTP control", "Request graceful /stop")) {
        try {
            $tok = (Get-Content -LiteralPath $TokenFile -Raw -ErrorAction Stop).Trim()
            if ($tok) {
                Invoke-RestMethod -Uri "http://127.0.0.1:$WatchdogPort/stop" -Method Post -Headers @{ Authorization = "Bearer $tok" } -TimeoutSec 2 -ErrorAction SilentlyContinue | Out-Null
                Start-Sleep -Milliseconds 900
            }
        } catch {}
    }
}

# 2. Stop scheduled task and wait for Task Scheduler engine to release launcher
$task = Get-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction SilentlyContinue
if ($task) {
    $expectedAction = $false
    foreach ($action in $task.Actions) {
        if (Test-CommandRunsFile ([string]$action.Arguments) $WatchdogVbs) { $expectedAction = $true }
    }
    if ($expectedAction -and [string]$task.State -eq "Running" -and $PSCmdlet.ShouldProcess("MCPilot_Watchdog scheduled task", "Stop current run")) {
        try { Stop-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction Stop } catch {}
        for ($i = 0; $i -lt 12; $i++) {
            Start-Sleep -Milliseconds 250
            $tNow = Get-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction SilentlyContinue
            if (-not $tNow -or [string]$tNow.State -ne "Running") { break }
        }
    }
}

$candidates = @(Get-ScopedMCPilotProcesses)
if (-not $candidates.Count) {
    Write-Output "MCPilot is already stopped."
    exit 0
}

if ($WhatIfPreference) {
    $candidateIds = @($candidates | ForEach-Object { [int]$_.ProcessId })
    $roots = @($candidates | Where-Object { [int]$_.ParentProcessId -notin $candidateIds })
    $toShow = if ($roots.Count) { $roots } else { $candidates }
    foreach ($root in $toShow | Sort-Object ProcessId -Unique) {
        Write-Output "Would stop MCPilot process tree PID $($root.ProcessId)."
    }
    exit 0
}

# 3. Scoped multi-pass teardown: terminate roots first, then any orphan children that survived parent exit
$taskkill = Join-Path $env:SystemRoot "System32\taskkill.exe"
for ($pass = 0; $pass -lt 4; $pass++) {
    $candidates = @(Get-ScopedMCPilotProcesses)
    if (-not $candidates.Count) { break }
    $candidateIds = @($candidates | ForEach-Object { [int]$_.ProcessId })
    $targets = if ($pass -eq 0) {
        $roots = @($candidates | Where-Object { [int]$_.ParentProcessId -notin $candidateIds })
        if ($roots.Count) { $roots } else { $candidates }
    } else {
        $candidates
    }
    foreach ($proc in $targets | Sort-Object ProcessId -Unique) {
        $target = "MCPilot process tree PID $($proc.ProcessId) ($($proc.Name))"
        if (-not $PSCmdlet.ShouldProcess($target, "Stop only this MCPilot process tree")) { continue }
        $prevErr = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & $taskkill /PID ([string]$proc.ProcessId) /T /F 2>$null | Out-Null
        $killExit = $LASTEXITCODE
        $ErrorActionPreference = $prevErr
        if ($killExit -ne 0) {
            $stillRunning = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ProcessId)" -ErrorAction SilentlyContinue
            if ($stillRunning -and $pass -ge 2) {
                try {
                    Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction Stop
                } catch {
                    Write-Error "Windows denied stopping MCPilot process tree PID $($proc.ProcessId). Run the stopper as administrator."
                    exit 5
                }
            }
        }
    }
    Start-Sleep -Milliseconds 350
}

$remaining = @(Get-ScopedMCPilotProcesses)
if ($remaining.Count) {
    Write-Error "MCPilot processes remain: $(($remaining | ForEach-Object { "$($_.ProcessId) ($($_.Name))" }) -join ', ')."
    exit 5
}
Write-Output "Stopped MCPilot and only the child processes owned by its watchdog. Unrelated Node and tunnel processes were left alone."
