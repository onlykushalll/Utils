# Copyright (c) 2026 Kushal — Safe atomic MCPilot self-updater with pre-flight verification & auto-rollback
[CmdletBinding()]
param(
    [string]$TargetDir = "",
    [string]$ZipPath,
    [string]$PackageUrl,
    [string]$ExpectedSha256,
    [switch]$Detached,
    [switch]$NoRestart,
    [string]$SelfDeleteRunnerPath
)

$ErrorActionPreference = "Stop"

function Resolve-NodeExe([string]$HintDir) {
    $cands = @(
        (Join-Path $env:ProgramFiles "nodejs\node.exe"),
        "C:\Program Files\nodejs\node.exe",
        (Join-Path $env:LOCALAPPDATA "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe")
    )
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) { return $cmd.Source }
    foreach ($c in $cands) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
    }
    throw "Node.js executable not found."
}

if (-not $TargetDir) {
    $TargetDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
}
$ResolvedTarget = (Resolve-Path -LiteralPath $TargetDir).Path.TrimEnd('\')
if (-not (Test-Path -LiteralPath (Join-Path $ResolvedTarget "mcpilot.cjs") -PathType Leaf)) {
    throw "Target directory does not appear to contain MCPilot: $ResolvedTarget"
}

if ($Detached) {
    if ($ZipPath -and -not (Test-Path -LiteralPath $ZipPath -PathType Leaf)) {
        throw "Update package ZIP not found: $ZipPath"
    }
    $LogDir = Join-Path $ResolvedTarget "logs"
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    $runnerPath = Join-Path $env:TEMP ("mcpilot-updater-" + [guid]::NewGuid().ToString("N") + ".ps1")
    $srcScript = if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath -PathType Leaf)) { $PSCommandPath } else { Join-Path $ResolvedTarget "UpdateMCPilot.ps1" }
    Copy-Item -LiteralPath $srcScript -Destination $runnerPath -Force
    $argList = @("-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", $runnerPath, "-TargetDir", $ResolvedTarget, "-SelfDeleteRunnerPath", $runnerPath)
    if ($ZipPath) { $argList += @("-ZipPath", (Resolve-Path -LiteralPath $ZipPath).Path) }
    if ($PackageUrl) { $argList += @("-PackageUrl", $PackageUrl) }
    if ($ExpectedSha256) { $argList += @("-ExpectedSha256", $ExpectedSha256) }
    if ($NoRestart) { $argList += "-NoRestart" }
    $proc = Start-Process -FilePath (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe") -ArgumentList $argList -WindowStyle Hidden -RedirectStandardOutput (Join-Path $LogDir "update-runner.out.log") -RedirectStandardError (Join-Path $LogDir "update-runner.err.log") -PassThru
    [ordered]@{
        ok = $true
        detached = $true
        updaterPid = $proc.Id
        targetDir = $ResolvedTarget
    } | ConvertTo-Json -Compress
    exit 0
}

$WorkRoot = Join-Path $env:TEMP ("mcpilot-upd-" + [guid]::NewGuid().ToString("N"))
$StageDir = Join-Path $WorkRoot "stage"
$BackupDir = Join-Path $WorkRoot "backup"
$LocalZip = Join-Path $WorkRoot "package.zip"
$NodeExe = Resolve-NodeExe $ResolvedTarget
$McpPort = if ($env:MCPILOT_PORT -match '^\d{1,5}$' -and [int]$env:MCPILOT_PORT -in 1..65535) { [int]$env:MCPILOT_PORT } else { 7878 }
$WdPort = if ($env:MCPILOT_WATCHDOG_PORT -match '^\d{1,5}$' -and [int]$env:MCPILOT_WATCHDOG_PORT -in 1..65535) { [int]$env:MCPILOT_WATCHDOG_PORT } else { 27878 }
$LogFile = Join-Path $ResolvedTarget "logs\update.log"

function Write-UpdLog([string]$Msg) {
    $line = "[{0}] {1}" -f (Get-Date).ToUniversalTime().ToString("o"), $Msg
    try {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogFile) | Out-Null
        Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
    } catch {}
}

$PreservedNames = @(
    ".mcpilot-token", ".mcpilot-config.json", ".mcpilot-admin.json", ".mcpilot-admin-hash", ".mcpilot-oauth.json",
    ".mcpilot-oauth-clients.json", ".mcpilot-shortcuts.json", ".mcpilot-peer.json",
    ".mcpilot-tunnel-token", ".mcpilot-tunnel-host", ".mcpilot-tunnel-quick",
    ".mcpilot-tunnel-off", ".mcpilot-tunnel-mode",
    "config.yml", "credentials.json", "peer.json", "mcpilot_claude_config.json"
)
$BackupItems = @(
    "mcpilot.cjs", "mcpilot-runtime.cjs", "mcpilot-oauth.cjs", "watchdog.cjs",
    "StartMCPilot.ps1", "StopMCPilot.ps1", "StartWatchdog.vbs", "UpdateMCPilot.ps1",
    "src", "dashboard", "docs"
)

try {
    New-Item -ItemType Directory -Force -Path $WorkRoot, $StageDir, $BackupDir | Out-Null
    Write-UpdLog "Starting atomic update in $ResolvedTarget"

    if ($ZipPath) {
        if (-not (Test-Path -LiteralPath $ZipPath -PathType Leaf)) { throw "ZipPath not found: $ZipPath" }
        Copy-Item -LiteralPath $ZipPath -Destination $LocalZip -Force
    } elseif ($PackageUrl) {
        $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
        if ($curl) {
            & $curl.Source -fsSL --max-time 90 -o $LocalZip $PackageUrl
            if ($LASTEXITCODE -ne 0) { throw "Failed to download package from $PackageUrl (curl exit $LASTEXITCODE)" }
        } else {
            Invoke-WebRequest -Uri $PackageUrl -OutFile $LocalZip -TimeoutSec 90 -UseBasicParsing
        }
    } else {
        throw "Provide either -ZipPath or -PackageUrl."
    }

    if ($ExpectedSha256) {
        $actualSha = (Get-FileHash -LiteralPath $LocalZip -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $ExpectedSha256.Trim().ToLowerInvariant()) {
            throw "SHA-256 verification failed: expected $ExpectedSha256, got $actualSha"
        }
    }

    Expand-Archive -LiteralPath $LocalZip -DestinationPath $StageDir -Force

    # Strip any accidental forbidden files from stage before checking or copying
    foreach ($pname in $PreservedNames) {
        $cand = Join-Path $StageDir $pname
        if (Test-Path -LiteralPath $cand) { Remove-Item -LiteralPath $cand -Recurse -Force -ErrorAction SilentlyContinue }
    }
    if (Test-Path -LiteralPath (Join-Path $StageDir "logs")) {
        Remove-Item -LiteralPath (Join-Path $StageDir "logs") -Recurse -Force -ErrorAction SilentlyContinue
    }

    # Pre-flight verify staged runtime BEFORE stopping or modifying live installation
    $stageMcp = Join-Path $StageDir "mcpilot.cjs"
    $stageWd = Join-Path $StageDir "watchdog.cjs"
    if (-not (Test-Path -LiteralPath $stageMcp -PathType Leaf)) { throw "Staged archive is missing mcpilot.cjs" }
    $prevEnvTok = $env:MCPILOT_TOKEN
    $hadEnvTok = Test-Path Env:MCPILOT_TOKEN
    try {
        if (-not $prevEnvTok) { $env:MCPILOT_TOKEN = "self-check-stage-" + [guid]::NewGuid().ToString("N") }
        $preCheckRaw = & $NodeExe $stageMcp --self-check
        if ($LASTEXITCODE -ne 0) { throw "Staged --self-check failed before install: $preCheckRaw" }
    } finally {
        if ($hadEnvTok) { $env:MCPILOT_TOKEN = $prevEnvTok } else { Remove-Item Env:MCPILOT_TOKEN -ErrorAction SilentlyContinue }
    }
    if (Test-Path -LiteralPath $stageWd -PathType Leaf) {
        $wdCheckRaw = & $NodeExe --check $stageWd 2>&1
        if ($LASTEXITCODE -ne 0) { throw "Staged watchdog.cjs syntax check failed: $wdCheckRaw" }
    }

    # Copy staged StopMCPilot.ps1 first so latest teardown logic runs
    $stageStop = Join-Path $StageDir "StopMCPilot.ps1"
    $targetStop = Join-Path $ResolvedTarget "StopMCPilot.ps1"
    if (Test-Path -LiteralPath $stageStop -PathType Leaf) {
        Copy-Item -LiteralPath $stageStop -Destination $targetStop -Force
    }
    if (Test-Path -LiteralPath $targetStop -PathType Leaf) {
        & (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe") -NoProfile -ExecutionPolicy Bypass -File $targetStop | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "StopMCPilot.ps1 failed to cleanly stop running MCPilot processes (exit $LASTEXITCODE)." }
    }

    # Backup current runtime before committing staged files
    foreach ($item in $BackupItems) {
        $src = Join-Path $ResolvedTarget $item
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $BackupDir $item) -Recurse -Force
        }
    }

    $applied = $false
    try {
        foreach ($entry in (Get-ChildItem -LiteralPath $StageDir -Force)) {
            if ($entry.Name -in $PreservedNames -or $entry.Name -in @("logs", "node_modules")) { continue }
            $dest = Join-Path $ResolvedTarget $entry.Name
            if ($entry.PSIsContainer -and $entry.Name -in @("src", "dashboard") -and (Test-Path -LiteralPath $dest)) {
                Remove-Item -LiteralPath $dest -Recurse -Force
            }
            Copy-Item -LiteralPath $entry.FullName -Destination $dest -Recurse -Force
        }

        $postCheckRaw = & $NodeExe (Join-Path $ResolvedTarget "mcpilot.cjs") --self-check 2>&1
        if ($LASTEXITCODE -ne 0) { throw "Post-copy --self-check failed: $postCheckRaw" }
        $postCheck = ($postCheckRaw | Out-String) | ConvertFrom-Json
        if ($postCheck.status -ne "ok") { throw "Post-copy self-check returned non-ok status." }
        if (Test-Path -LiteralPath (Join-Path $ResolvedTarget "watchdog.cjs")) {
            $wdPost = & $NodeExe --check (Join-Path $ResolvedTarget "watchdog.cjs") 2>&1
            if ($LASTEXITCODE -ne 0) { throw "Post-copy watchdog syntax check failed: $wdPost" }
        }
        $applied = $true
        Write-UpdLog "Verified updated files ($($postCheck.registeredTools) tools)."
    } finally {
        if (-not $applied) {
            Write-UpdLog "Rolling back to pre-update backup..."
            foreach ($item in $BackupItems) {
                $bak = Join-Path $BackupDir $item
                $dst = Join-Path $ResolvedTarget $item
                if (Test-Path -LiteralPath $bak) {
                    if ((Get-Item -LiteralPath $bak).PSIsContainer -and (Test-Path -LiteralPath $dst)) {
                        Remove-Item -LiteralPath $dst -Recurse -Force -ErrorAction SilentlyContinue
                    }
                    Copy-Item -LiteralPath $bak -Destination $dst -Recurse -Force -ErrorAction SilentlyContinue
                }
            }
        }
    }

    $healthOk = $false
    $wdOk = $false
    if (-not $NoRestart) {
        $task = Get-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction SilentlyContinue
        if ($task) {
            Start-ScheduledTask -TaskName "MCPilot_Watchdog"
        } else {
            $vbs = Join-Path $ResolvedTarget "StartWatchdog.vbs"
            $wscript = Join-Path $env:SystemRoot "System32\wscript.exe"
            if ((Test-Path -LiteralPath $vbs -PathType Leaf) -and (Test-Path -LiteralPath $wscript -PathType Leaf)) {
                Start-Process -FilePath $wscript -ArgumentList "`"$vbs`"" -WorkingDirectory $ResolvedTarget -WindowStyle Hidden
            } else {
                Start-Process -FilePath $NodeExe -ArgumentList "`"$(Join-Path $ResolvedTarget 'watchdog.cjs')`"" -WorkingDirectory $ResolvedTarget -WindowStyle Hidden
            }
        }
        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 500
            try {
                $h = Invoke-RestMethod -Uri "http://127.0.0.1:$McpPort/health?live=1" -TimeoutSec 2 -ErrorAction Stop
                if ($h.status -eq "ok") { $healthOk = $true }
            } catch {}
            try {
                $w = Invoke-RestMethod -Uri "http://127.0.0.1:$WdPort/status" -TimeoutSec 2 -ErrorAction Stop
                if ($w.status -eq "healthy") { $wdOk = $true }
            } catch {}
            if ($healthOk -and $wdOk) { break }
        }
    }

    Write-UpdLog "Update finished: applied=$applied healthOk=$healthOk wdOk=$wdOk"
    [ordered]@{
        ok = $true
        targetDir = $ResolvedTarget
        restarted = (-not $NoRestart)
        healthOk = $healthOk
        watchdogOk = $wdOk
    } | ConvertTo-Json -Compress
} catch {
    Write-UpdLog "Update ERROR: $($_.Exception.Message)"
    throw
} finally {
    Remove-Item -LiteralPath $WorkRoot -Recurse -Force -ErrorAction SilentlyContinue
    if ($SelfDeleteRunnerPath -and (Test-Path -LiteralPath $SelfDeleteRunnerPath -PathType Leaf)) {
        Remove-Item -LiteralPath $SelfDeleteRunnerPath -Force -ErrorAction SilentlyContinue
    }
}
