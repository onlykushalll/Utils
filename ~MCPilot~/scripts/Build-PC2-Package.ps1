$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression

$Workspace = Split-Path -Parent $PSScriptRoot
$PackageRoot = Join-Path $Workspace "MCPilot-Shareable"
if (-not (Test-Path -LiteralPath $PackageRoot -PathType Container)) { New-Item -ItemType Directory -Path $PackageRoot -Force | Out-Null }
$PackageRoot = (Resolve-Path -LiteralPath $PackageRoot).Path
$ArchivePath = Join-Path $Workspace "MCPilot-PC2.zip"
$BuildPath = Join-Path $Workspace ("MCPilot-PC2." + [guid]::NewGuid().ToString("N") + ".building")

Write-Host "Syncing canonical files into package..." -ForegroundColor Cyan

$PackagingDir = Join-Path $Workspace "packaging"
if (Test-Path -LiteralPath $PackagingDir -PathType Container) {
    Get-ChildItem -LiteralPath $PackagingDir -File | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $PackageRoot $_.Name) -Force
    }
}

# 1. Sync canonical files from workspace to package
$CanonicalFiles = @(
    "mcpilot.cjs", "mcpilot-oauth.cjs", "mcpilot-runtime.cjs", "watchdog.cjs", "StartMCPilot.ps1",
    "StopMCPilot.ps1", "StartWatchdog.vbs", "README.md", "SETUP.md"
)
foreach ($Name in $CanonicalFiles) {
    $Source = Join-Path $Workspace $Name
    if (Test-Path -LiteralPath $Source -PathType Leaf) {
        Copy-Item -LiteralPath $Source -Destination (Join-Path $PackageRoot $Name) -Force
    }
}
if (Test-Path -LiteralPath (Join-Path $Workspace "scripts\Configure-Elevation.ps1")) {
    Copy-Item -LiteralPath (Join-Path $Workspace "scripts\Configure-Elevation.ps1") -Destination (Join-Path $PackageRoot "Configure-Elevation.ps1") -Force
}
if (Test-Path -LiteralPath (Join-Path $Workspace "docs\mcpilot-plugin.md")) {
    Copy-Item -LiteralPath (Join-Path $Workspace "docs\mcpilot-plugin.md") -Destination (Join-Path $PackageRoot "mcpilot-plugin.md") -Force
}
$NativeExe = Join-Path $Workspace "bin\mcpilot-native.exe"
if (Test-Path -LiteralPath $NativeExe -PathType Leaf) {
    $BinTarget = Join-Path $PackageRoot "bin"
    if (-not (Test-Path -LiteralPath $BinTarget)) { New-Item -ItemType Directory -Path $BinTarget -Force | Out-Null }
    Copy-Item -LiteralPath $NativeExe -Destination (Join-Path $BinTarget "mcpilot-native.exe") -Force
}

# 2. Sync modular runtime (src/) and dashboard files
$SrcSource = Join-Path $Workspace "src"
$SrcTarget = Join-Path $PackageRoot "src"
if (Test-Path -LiteralPath $SrcSource -PathType Container) {
    if (Test-Path -LiteralPath $SrcTarget) { Remove-Item -LiteralPath $SrcTarget -Recurse -Force }
    Copy-Item -LiteralPath $SrcSource -Destination $SrcTarget -Recurse -Force
}

$DashboardSource = Join-Path $Workspace "dashboard"
$DashboardTarget = Join-Path $PackageRoot "dashboard"
if (-not (Test-Path -LiteralPath $DashboardTarget)) { New-Item -ItemType Directory -Path $DashboardTarget -Force | Out-Null }
foreach ($File in Get-ChildItem -LiteralPath $DashboardSource -File) {
    Copy-Item -LiteralPath $File.FullName -Destination (Join-Path $DashboardTarget $File.Name) -Force
}

# 3. Require the PC 2 tunnel files. The per-machine MCP key is generated on PC 2
# by Deploy-PC2.ps1 and must never be embedded in a transfer archive.
$ConfigDest = Join-Path $PackageRoot ".mcpilot-config.json"
if (-not (Test-Path -LiteralPath $ConfigDest)) {
    $RootConfig = Join-Path $Workspace ".mcpilot-config.json"
    if (Test-Path -LiteralPath $RootConfig) { Copy-Item -LiteralPath $RootConfig -Destination $ConfigDest -Force }
}

# 4. Clean any stale builds
foreach ($Stale in Get-ChildItem -LiteralPath $Workspace -Filter "MCPilot-PC2.*.building" -File) {
    Remove-Item -LiteralPath $Stale.FullName -Force
}

# 5. Pack everything into MCPilot-PC2.zip
Write-Host "Creating MCPilot-PC2.zip..." -ForegroundColor Cyan
$Stream = [IO.File]::Open($BuildPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$Archive = $null
$EntryCount = 0

try {
    $Archive = [IO.Compression.ZipArchive]::new($Stream, [IO.Compression.ZipArchiveMode]::Create, $false)
    foreach ($File in Get-ChildItem -LiteralPath $PackageRoot -Recurse -File) {
        $RelativePath = $File.FullName.Substring($PackageRoot.Length + 1).Replace('\', '/')
        $Name = $File.Name.ToLowerInvariant()
        
        # Exclude machine-local auth/config state. The PC 2 tunnel config and
        # credentials are intentionally retained in this PC 2-specific bundle.
        if ($Name -in @(".mcpilot-token", ".mcpilot-admin-hash", ".mcpilot-config.json", ".mcpilot-policy.json", ".mcpilot-peer.json", "peer.json", "mcpilot_claude_config.json") -or
            $Name.StartsWith(".mcpilot-oauth-clients.json") -or $Name.StartsWith(".mcpilot-admin-hash.") -or
            $RelativePath.StartsWith("logs/") -or $Name.EndsWith(".part") -or $Name.EndsWith(".log") -or $Name.EndsWith(".tmp")) {
            continue
        }
        
        $Entry = $Archive.CreateEntry($RelativePath, [IO.Compression.CompressionLevel]::Optimal)
        $InputStream = $File.OpenRead()
        $OutputStream = $Entry.Open()
        try { $InputStream.CopyTo($OutputStream) }
        finally { $OutputStream.Dispose(); $InputStream.Dispose() }
        $EntryCount += 1
    }
    $Archive.Dispose()
    $Archive = $null
    $Stream.Dispose()
    $Stream = $null
    Move-Item -LiteralPath $BuildPath -Destination $ArchivePath -Force
}
finally {
    if ($Archive) { $Archive.Dispose() }
    if ($Stream) { $Stream.Dispose() }
}

$ZipInfo = Get-Item -LiteralPath $ArchivePath
[pscustomobject]@{
    Archive = $ArchivePath
    SizeMB = [math]::Round($ZipInfo.Length / 1MB, 2)
    Entries = $EntryCount
    Target = "PC 2 (DESKTOP-2JGOPL9)"
} | Format-List
