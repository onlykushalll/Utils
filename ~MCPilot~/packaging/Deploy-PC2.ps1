# ============================================================================
# Deploy-PC2.ps1 — Automated MCPilot v4.0.0 Deployment & Upgrade for PC 2
# ============================================================================
[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$SkipBrowser
)

$ErrorActionPreference = "Stop"
$ScriptDir = (Resolve-Path -LiteralPath $PSScriptRoot).Path

Write-Host "================================================================" -ForegroundColor Cyan
Write-Host "       MCPilot v4.0.0 — Automated Deployment for PC 2           " -ForegroundColor Cyan
Write-Host "================================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Determine Target Desktop Folder
$DesktopPath = [Environment]::GetFolderPath("Desktop")
if (-not (Test-Path -LiteralPath $DesktopPath)) {
    if (Test-Path "$env:USERPROFILE\OneDrive\Desktop") { $DesktopPath = "$env:USERPROFILE\OneDrive\Desktop" }
    elseif (Test-Path "$env:USERPROFILE\Desktop") { $DesktopPath = "$env:USERPROFILE\Desktop" }
    else { $DesktopPath = Join-Path $env:USERPROFILE "Desktop" }
}
$TargetDir = Join-Path $DesktopPath "MCPilot"
Write-Host "[1/7] Target Directory: $TargetDir" -ForegroundColor Yellow

# 2. Stop any running legacy MCPilot, Watchdog, or Cloudflared processes
Write-Host "[2/7] Stopping running legacy processes..." -ForegroundColor Yellow
$task = Get-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction SilentlyContinue
if ($task -and $task.State -eq "Running") {
    try { Stop-ScheduledTask -TaskName "MCPilot_Watchdog" -ErrorAction SilentlyContinue } catch {}
}

# Stop Node processes running mcpilot or watchdog
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -match 'mcpilot\.cjs|watchdog\.cjs'
} | ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}

# Stop cloudflared processes running PC2 tunnel or from MCPilot
Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -match '6868da3e' -or $_.CommandLine -match 'config\.yml' -or $_.ExecutablePath -like "*MCPilot*"
} | ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}
Start-Sleep -Milliseconds 1200

# 3. Synchronize to Target Directory if running externally
if ($ScriptDir -ne $TargetDir) {
    Write-Host "[3/7] Installing files from package into $TargetDir..." -ForegroundColor Yellow
    if (-not (Test-Path -LiteralPath $TargetDir)) {
        New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
    }
    
    $ExcludeList = @("*.log", "*.tmp", "*.building", "*.part")
    Get-ChildItem -LiteralPath $ScriptDir -Exclude $ExcludeList | ForEach-Object {
        $Dest = Join-Path $TargetDir $_.Name
        if ($_.PSIsContainer) {
            Copy-Item -LiteralPath $_.FullName -Destination $Dest -Recurse -Force
        } else {
            Copy-Item -LiteralPath $_.FullName -Destination $Dest -Force
        }
    }
} else {
    Write-Host "[3/7] Operating directly in $TargetDir..." -ForegroundColor Yellow
}

# 4. Smart Archive & Cleanup of Old Garbage
Write-Host "[4/7] Cleaning legacy residue and archiving old logs..." -ForegroundColor Yellow
$ArchiveDir = Join-Path $TargetDir ("_archive\pre_v4_cleanup_" + (Get-Date -Format "yyyyMMdd_HHmmss"))

$GarbageFilters = @(
    "kill-mcpilot.vbs", "test_*.js", "audit_*.js", "compare_*.js",
    "pre_*", "*.building", "*.part", "*.old"
)
$FoundGarbage = @()
foreach ($g in $GarbageFilters) {
    $FoundGarbage += @(Get-ChildItem -LiteralPath $TargetDir -Filter $g -File -ErrorAction SilentlyContinue)
}
if (Test-Path (Join-Path $TargetDir "logs")) {
    $OldLogs = Get-ChildItem -LiteralPath (Join-Path $TargetDir "logs") -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 1MB }
    $FoundGarbage += @($OldLogs)
}

if ($FoundGarbage.Count -gt 0) {
    New-Item -ItemType Directory -Path $ArchiveDir -Force | Out-Null
    foreach ($item in $FoundGarbage) {
        try { Move-Item -LiteralPath $item.FullName -Destination $ArchiveDir -Force } catch {}
    }
    Write-Host "      Archived $($FoundGarbage.Count) legacy items to $ArchiveDir" -ForegroundColor DarkGray
}

# 5. Ensure Credentials & Security Permissions
Write-Host "[5/7] Verifying credentials, token, and NTFS ACLs..." -ForegroundColor Yellow
$TokenFile = Join-Path $TargetDir ".mcpilot-token"
if (-not (Test-Path -LiteralPath $TokenFile)) {
    $TokenBytes = New-Object byte[] 32
    $Random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $Random.GetBytes($TokenBytes) } finally { $Random.Dispose() }
    $Token = [Convert]::ToBase64String($TokenBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    [IO.File]::WriteAllText($TokenFile, $Token, [Text.Encoding]::ASCII)
}

$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$UserGrant = "*{0}:(F)" -f $Identity.User.Value
& icacls.exe $TokenFile /inheritance:r /grant:r $UserGrant "*S-1-5-18:(F)" | Out-Null

$ConfigFile = Join-Path $TargetDir "config.yml"
$CredFile = Join-Path $TargetDir "credentials.json"
$CfExe = Join-Path $TargetDir "cloudflared.exe"

if (-not (Test-Path -LiteralPath $ConfigFile)) {
    throw "config.yml is missing in $TargetDir."
}
if (-not (Test-Path -LiteralPath $CredFile)) {
    throw "credentials.json is missing in $TargetDir."
}
if (-not (Test-Path -LiteralPath $CfExe)) {
    $SysCf = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
    if (Test-Path $SysCf) {
        Copy-Item $SysCf $CfExe -Force
    } else {
        throw "cloudflared.exe is missing in $TargetDir."
    }
}

# 6. Configure Scheduled Task & Clean Legacy Startup
Write-Host "[6/7] Configuring Windows Task Scheduler task 'MCPilot_Watchdog'..." -ForegroundColor Yellow
$Startup = [Environment]::GetFolderPath("Startup")
$ShortcutShell = New-Object -ComObject WScript.Shell
foreach ($ShortcutName in @("MCPilot_AutoStart.lnk", "StartMCPilot.lnk", "AutoStartMCPilot.lnk")) {
    $ShortcutPath = Join-Path $Startup $ShortcutName
    if (Test-Path -LiteralPath $ShortcutPath -PathType Leaf) {
        try { Remove-Item -LiteralPath $ShortcutPath -Force } catch {}
    }
}
$ShortcutShell = $null

$TaskName = "MCPilot_Watchdog"
$CurrentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$WatchdogVbs = Join-Path $TargetDir "StartWatchdog.vbs"
$Wscript = Join-Path $env:WINDIR "System32\wscript.exe"

$Action = New-ScheduledTaskAction -Execute $Wscript -Argument ('"' + $WatchdogVbs + '"') -WorkingDirectory $TargetDir
$Trigger = New-ScheduledTaskTrigger -AtLogon -User $CurrentUser
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Description "Runs the MCPilot watchdog at sign-in and restarts it if it exits." -Force | Out-Null
try { Unregister-ScheduledTask -TaskName "MCPilot_AutoStart" -Confirm:$false -ErrorAction SilentlyContinue } catch {}

# 7. Start Daemon & Verify Live Health
Write-Host "[7/7] Starting MCPilot v4.0.0 daemon and Cloudflare tunnel..." -ForegroundColor Yellow
Start-ScheduledTask -TaskName $TaskName

$Deadline = (Get-Date).AddSeconds(20)
$Healthy = $false
$HealthPayload = $null

do {
    Start-Sleep -Milliseconds 600
    try {
        $HealthPayload = Invoke-RestMethod -Uri "http://127.0.0.1:7878/health" -TimeoutSec 2 -ErrorAction Stop
        if ($HealthPayload -and $HealthPayload.version -eq "4.0.0") {
            $Healthy = $true
            break
        }
    } catch {}
} while ((Get-Date) -lt $Deadline)

if (-not $Healthy) {
    Write-Warning "MCPilot port 7878 did not report v4.0.0 within 20 seconds. Check logs\watchdog.log and logs\mcpilot.log."
} else {
    Write-Host ""
    Write-Host "================================================================" -ForegroundColor Green
    Write-Host "       MCPilot v4.0.0 Successfully Deployed on PC 2!            " -ForegroundColor Green
    Write-Host "================================================================" -ForegroundColor Green
    Write-Host "  * Version        : $($HealthPayload.version)" -ForegroundColor Green
    Write-Host "  * Service        : $($HealthPayload.service)" -ForegroundColor Green
    Write-Host "  * Directory      : $TargetDir" -ForegroundColor Green
    Write-Host "  * Local App      : http://127.0.0.1:7878/app" -ForegroundColor Green
    Write-Host "  * Public Tunnel  : https://pc2.kushalneedsmcp.online" -ForegroundColor Green
    Write-Host "  * Watchdog Task  : MCPilot_Watchdog (Active, Logon-supervised)" -ForegroundColor Green
    Write-Host "================================================================" -ForegroundColor Green
    Write-Host ""
    if (-not $SkipBrowser) {
        try { Start-Process "http://127.0.0.1:7878/app" } catch {}
    }
}
