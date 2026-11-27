# Restore-McpilotUndo.ps1 - list or restore files from the MCPilot undo vault (snapshots taken before write/edit/delete/overwrite).
#   .\Restore-McpilotUndo.ps1                    newest 30 snapshots
#   .\Restore-McpilotUndo.ps1 -Match report      only originals whose path contains "report"
#   .\Restore-McpilotUndo.ps1 -Id <id>           put that snapshot back at its original path (the current file is kept as *.before-restore-<time>)
param([string]$Id, [string]$Match, [int]$Last = 30, [string]$Vault = (Join-Path $(if ($env:MCPILOT_HOME) { $env:MCPILOT_HOME } else { $env:LOCALAPPDATA }) 'MCPilot\undo'))
$ErrorActionPreference = 'Stop'
$items = @(Get-ChildItem $Vault -Recurse -Filter *.json -ErrorAction SilentlyContinue | ForEach-Object {
  try { $m = Get-Content $_.FullName -Raw | ConvertFrom-Json; $m | Add-Member -NotePropertyName copy -NotePropertyValue $_.FullName.Substring(0, $_.FullName.Length - 5) -PassThru } catch {}
} | Sort-Object at -Descending)
if ($Match) { $items = @($items | Where-Object { $_.original -like "*$Match*" }) }
if (-not $Id) { $items | Select-Object -First $Last | Select-Object id, at, reason, size, original | Format-Table -AutoSize | Out-String -Width 220; return }
$m = $items | Where-Object { $_.id -eq $Id } | Select-Object -First 1
if (-not $m) { throw "No snapshot with id $Id" }
if (Test-Path $m.original) { $bak = "$($m.original).before-restore-$(Get-Date -Format yyyyMMddHHmmss)"; Copy-Item $m.original $bak; "current file kept as $bak" }
New-Item -ItemType Directory -Force (Split-Path $m.original) | Out-Null
Copy-Item $m.copy $m.original -Force
"restored $($m.original) from snapshot $Id ($($m.at))"
