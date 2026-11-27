$ErrorActionPreference = "Stop"
$BaseDir = $PSScriptRoot
$TokenFile = Join-Path $BaseDir ".mcpilot-token"

if (-not (Test-Path -LiteralPath $TokenFile -PathType Leaf)) {
    $Bytes = New-Object byte[] 32
    $Generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $Generator.GetBytes($Bytes) } finally { $Generator.Dispose() }
    $Token = [Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    [IO.File]::WriteAllText($TokenFile, $Token, [Text.Encoding]::ASCII)
}

$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$UserGrant = "*{0}:(F)" -f $Identity.User.Value
& icacls.exe $TokenFile /inheritance:r /grant:r $UserGrant "*S-1-5-18:(F)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not restrict access to the local key file." }

$Startup = [Environment]::GetFolderPath("Startup")
$ProjectDir = Split-Path -Parent $BaseDir
$LegacyScripts = @(
    (Join-Path $ProjectDir "AutoStartMCPilot.vbs"),
    (Join-Path $ProjectDir "StartWatchdog.vbs"),
    (Join-Path (Split-Path -Parent $ProjectDir) "StartMCPilot.vbs")
) | ForEach-Object { [IO.Path]::GetFullPath($_) }
$ShortcutShell = New-Object -ComObject WScript.Shell
foreach ($ShortcutName in @("MCPilot_AutoStart.lnk", "StartMCPilot.lnk")) {
    $ShortcutPath = Join-Path $Startup $ShortcutName
    if ((Split-Path -Parent $ShortcutPath) -eq $Startup -and (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) {
        $Shortcut = $ShortcutShell.CreateShortcut($ShortcutPath)
        $Arguments = [string]$Shortcut.Arguments
        $IsMCPilotShortcut = @($LegacyScripts | Where-Object { $Arguments.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0
        if ($IsMCPilotShortcut -and [IO.Path]::GetFileName($Shortcut.TargetPath) -match '^(?i:wscript|powershell)(\.exe)?$') {
            Remove-Item -LiteralPath $ShortcutPath -Force
        }
    }
}
$ShortcutShell = $null

$TaskName = "MCPilot_Watchdog"
$CurrentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$WatchdogVbs = Join-Path $BaseDir "StartWatchdog.vbs"
$Wscript = Join-Path $env:WINDIR "System32\wscript.exe"
$Action = New-ScheduledTaskAction -Execute $Wscript -Argument ('"' + $WatchdogVbs + '"') -WorkingDirectory $BaseDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Description "Runs the MCPilot watchdog at sign-in and restarts it if it exits." -Force | Out-Null
try { Unregister-ScheduledTask -TaskName "MCPilot_AutoStart" -Confirm:$false -ErrorAction SilentlyContinue } catch {}
Start-ScheduledTask -TaskName $TaskName

Write-Output "MCPilot is starting. One limited-privilege logon task now supervises the watchdog. The local key remains unchanged and is not printed."
