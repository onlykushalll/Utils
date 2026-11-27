$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression

$Workspace = $PSScriptRoot
$PackageRoot = (Resolve-Path -LiteralPath (Join-Path $Workspace "MCPilot-Shareable")).Path
$ArchivePath = Join-Path $Workspace "MCPilot-Shareable.zip"
$BuildPath = Join-Path $Workspace ("MCPilot-Shareable." + [guid]::NewGuid().ToString("N") + ".building")
if ((Split-Path -Parent $ArchivePath) -ne $Workspace -or (Split-Path -Parent $BuildPath) -ne $Workspace) {
    throw "Package paths must remain inside the MCPilot project directory."
}

# Keep the portable package in sync with the reviewed canonical source.
$CanonicalFiles = @(
    "mcpilot.cjs", "mcpilot-oauth.cjs", "mcpilot-runtime.cjs", "watchdog.cjs", "StartMCPilot.ps1",
    "StopMCPilot.ps1", "StartWatchdog.vbs", "Configure-Elevation.ps1", "README.md", "SETUP.md",
    "mcpilot-plugin.md"
)
foreach ($Name in $CanonicalFiles) {
    $Source = Join-Path $Workspace $Name
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { throw "Canonical package source is missing: $Name" }
    Copy-Item -LiteralPath $Source -Destination (Join-Path $PackageRoot $Name) -Force
}

$DashboardSource = Join-Path $Workspace "dashboard"
$DashboardTarget = Join-Path $PackageRoot "dashboard"
foreach ($Name in @("app.js", "app.css", "index.html", "authorize.html", "favicon.svg")) {
    $Source = Join-Path $DashboardSource $Name
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { throw "Dashboard source is missing: $Name" }
    Copy-Item -LiteralPath $Source -Destination (Join-Path $DashboardTarget $Name) -Force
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
        if ($Name -in @(".mcpilot-token", ".mcpilot-config.json", ".mcpilot-peer.json", "peer.json", "credentials.json", "config.yml", "mcpilot_claude_config.json") -or
            $Name.StartsWith(".mcpilot-oauth-clients.json") -or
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
