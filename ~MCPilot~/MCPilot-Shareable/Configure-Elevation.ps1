<#
.SYNOPSIS
Opt-in one-time Windows Task Scheduler privilege configuration for MCPilot.
Run this script explicitly in an elevated (Administrator) PowerShell prompt if you want
MCPilot_Watchdog (and only the local MCPilot stack, optionally splitting cloudflared)
to run with Highest Privileges so ADMIN_MODE executes without repeated desktop UAC prompts.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$Disable
)

$ErrorActionPreference = "Stop"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    throw "This script must be run by you from an elevated (Run as Administrator) PowerShell prompt. MCPilot will never bypass UAC silently."
}

$taskName = "MCPilot_Watchdog"
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) {
    throw "Scheduled task '$taskName' was not found. Start/install MCPilot first."
}

$targetLevel = if ($Disable) { "Limited" } else { "Highest" }
$principal = New-ScheduledTaskPrincipal -UserId $task.Principal.UserId -LogonType $task.Principal.LogonType -RunLevel $targetLevel

if ($PSCmdlet.ShouldProcess($taskName, "Set RunLevel=$targetLevel")) {
    Set-ScheduledTask -TaskName $taskName -Principal $principal | Out-Null
    Write-Output "Updated '$taskName' Principal RunLevel to '$targetLevel'."
    Write-Output "Restart MCPilot cleanly using StopMCPilot.ps1 then Start-ScheduledTask -TaskName '$taskName' to apply."
}
