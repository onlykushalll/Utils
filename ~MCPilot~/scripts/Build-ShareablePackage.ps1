$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression

$Workspace = Split-Path -Parent $PSScriptRoot
$PackageRoot = Join-Path $Workspace "MCPilot-Shareable"
if (-not (Test-Path -LiteralPath $PackageRoot -PathType Container)) { New-Item -ItemType Directory -Path $PackageRoot -Force | Out-Null }
$PackageRoot = (Resolve-Path -LiteralPath $PackageRoot).Path
$ArchivePath = Join-Path $Workspace "MCPilot-Shareable.zip"
$BuildPath = Join-Path $Workspace ("MCPilot-Shareable." + [guid]::NewGuid().ToString("N") + ".building")
if ((Split-Path -Parent $ArchivePath) -ne $Workspace -or (Split-Path -Parent $BuildPath) -ne $Workspace) {
    throw "Package paths must remain inside the MCPilot project directory."
}

# Sync templates from packaging/, canonical runtime from root, docs, scripts, and native binary.
$PackagingDir = Join-Path $Workspace "packaging"
if (Test-Path -LiteralPath $PackagingDir -PathType Container) {
    Get-ChildItem -LiteralPath $PackagingDir -File | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $PackageRoot $_.Name) -Force
    }
}
$CanonicalFiles = @(
    "mcpilot.cjs", "mcpilot-oauth.cjs", "mcpilot-runtime.cjs", "watchdog.cjs", "StartMCPilot.ps1",
    "StopMCPilot.ps1", "StartWatchdog.vbs", "README.md", "SETUP.md"
)
foreach ($Name in $CanonicalFiles) {
    $Source = Join-Path $Workspace $Name
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { throw "Canonical package source is missing: $Name" }
    Copy-Item -LiteralPath $Source -Destination (Join-Path $PackageRoot $Name) -Force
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

$SrcSource = Join-Path $Workspace "src"
$SrcTarget = Join-Path $PackageRoot "src"
if (-not (Test-Path -LiteralPath $SrcSource -PathType Container)) { throw "Source directory is missing: src" }
if (Test-Path -LiteralPath $SrcTarget) { Remove-Item -LiteralPath $SrcTarget -Recurse -Force }
Copy-Item -LiteralPath $SrcSource -Destination $SrcTarget -Recurse -Force

$DashboardSource = Join-Path $Workspace "dashboard"
$DashboardTarget = Join-Path $PackageRoot "dashboard"
if (-not (Test-Path -LiteralPath $DashboardTarget)) { New-Item -ItemType Directory -Path $DashboardTarget -Force | Out-Null }
foreach ($Name in @("app.js", "app.css", "index.html", "authorize.html", "favicon.svg", "health.html", "health.css", "health.js")) {
    $Source = Join-Path $DashboardSource $Name
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { throw "Dashboard source is missing: $Name" }
}
foreach ($File in Get-ChildItem -LiteralPath $DashboardSource -File) {
    Copy-Item -LiteralPath $File.FullName -Destination (Join-Path $DashboardTarget $File.Name) -Force
}

# Remove a stale, accidentally nested duplicate dashboard from old package builds.
$StaleDashboard = Join-Path $DashboardTarget "dashboard"
if (Test-Path -LiteralPath $StaleDashboard) {
    $StaleDashboardFull = (Resolve-Path -LiteralPath $StaleDashboard).Path
    $PackagePrefix = $PackageRoot.TrimEnd('\') + '\'
    if (-not $StaleDashboardFull.StartsWith($PackagePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove a dashboard path outside the package directory."
    }
    Remove-Item -LiteralPath $StaleDashboardFull -Recurse -Force
}

$Stream = [IO.File]::Open($BuildPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$Archive = $null
$EntryCount = 0
try {
    $Archive = [IO.Compression.ZipArchive]::new($Stream, [IO.Compression.ZipArchiveMode]::Create, $false)
    foreach ($File in Get-ChildItem -LiteralPath $PackageRoot -Recurse -File) {
        $RelativePath = $File.FullName.Substring($PackageRoot.Length + 1).Replace('\', '/')
        $Name = $File.Name.ToLowerInvariant()
        if ($Name -in @(".mcpilot-token", ".mcpilot-admin-hash", ".mcpilot-config.json", ".mcpilot-policy.json", ".mcpilot-peer.json", "peer.json", "credentials.json", "config.yml", "mcpilot_claude_config.json") -or
            $Name.StartsWith(".mcpilot-oauth-clients.json") -or $Name.StartsWith(".mcpilot-admin-hash.") -or
            $RelativePath.StartsWith("logs/") -or $Name.EndsWith(".part") -or $Name.EndsWith(".log")) {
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
    foreach ($StaleBuild in Get-ChildItem -LiteralPath $Workspace -Filter "MCPilot-Shareable.*.building" -File) {
        if ((Split-Path -Parent $StaleBuild.FullName) -eq $Workspace -and $StaleBuild.Name -match '^MCPilot-Shareable\.[0-9a-f]{32}\.building$') {
            Remove-Item -LiteralPath $StaleBuild.FullName -Force
        }
    }
}
finally {
    if ($Archive) { $Archive.Dispose() }
    if ($Stream) { $Stream.Dispose() }
}

[pscustomobject]@{
    Archive = $ArchivePath
    Bytes = (Get-Item -LiteralPath $ArchivePath).Length
    Entries = $EntryCount
    MachineCredentialsIncluded = $false
} | Format-List
