# Copyright (c) 2026 Kushal — Build clean zero-EXE cross-system MCPilot-Portable.zip & sync MCPilot-Shareable
[CmdletBinding()]
param(
    [switch]$IncludeLegacyRootZip
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Workspace = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$PackageRoot = Join-Path $Workspace "MCPilot-Shareable"
$DistDir = Join-Path $Workspace "dist"
$ArchivePath = Join-Path $DistDir "MCPilot-Portable.zip"
$ShaPath = "$ArchivePath.sha256"
$ManifestPath = Join-Path $DistDir "manifest.json"
$BuildDir = Join-Path $DistDir ("stage-" + [guid]::NewGuid().ToString("N"))
$BuildZip = Join-Path $DistDir ("MCPilot-Portable." + [guid]::NewGuid().ToString("N") + ".building")

New-Item -ItemType Directory -Force -Path $PackageRoot | Out-Null
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

# Sync clean shared code into MCPilot-Shareable (for local PC2 packaging workflows) without overwriting PC2 credentials
$SharedFiles = @(
    "mcpilot.cjs",
    "mcpilot-runtime.cjs",
    "mcpilot-oauth.cjs",
    "watchdog.cjs",
    "StartMCPilot.ps1",
    "StopMCPilot.ps1",
    "StartWatchdog.vbs",
    "UpdateMCPilot.ps1",
    "README.md",
    "SETUP.md",
    "LICENSE"
)

foreach ($Name in $SharedFiles) {
    $Src = Join-Path $Workspace $Name
    if (-not (Test-Path -LiteralPath $Src -PathType Leaf)) { throw "Required file is missing: $Src" }
    Copy-Item -LiteralPath $Src -Destination (Join-Path $PackageRoot $Name) -Force
}

$PackagingFiles = Get-ChildItem -LiteralPath (Join-Path $Workspace "packaging") -File -ErrorAction SilentlyContinue
foreach ($Pf in $PackagingFiles) {
    Copy-Item -LiteralPath $Pf.FullName -Destination (Join-Path $PackageRoot $Pf.Name) -Force
}

foreach ($DirName in @("src", "dashboard")) {
    $SrcDir = Join-Path $Workspace $DirName
    if (-not (Test-Path -LiteralPath $SrcDir -PathType Container)) { throw "Required directory is missing: $SrcDir" }
    $DestDir = Join-Path $PackageRoot $DirName
    if (Test-Path -LiteralPath $DestDir) { Remove-Item -LiteralPath $DestDir -Recurse -Force }
    Copy-Item -LiteralPath $SrcDir -Destination $DestDir -Recurse -Force
}

# Build clean zero-EXE cross-platform portable ZIP in isolated staging directory
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

try {
    New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null

    foreach ($Name in $SharedFiles) {
        Copy-Item -LiteralPath (Join-Path $Workspace $Name) -Destination (Join-Path $BuildDir $Name) -Force
    }

    # Include portable installers/launchers (Windows cmd/ps1 + macOS/Linux bash), NEVER machine secrets or .exe binaries
    $PortablePkgFiles = @(
        "SETUP.cmd",
        "SETUP.bat",
        "START.cmd",
        "START.bat",
        "STOP.cmd",
        "STOP.bat",
        "SetupMCPilot.ps1",
        "setup.sh",
        "start.sh",
        "stop.sh",
        "config.example.yml",
        "README.txt"
    )
    foreach ($Name in $PortablePkgFiles) {
        $Src = Join-Path (Join-Path $Workspace "packaging") $Name
        if (-not (Test-Path -LiteralPath $Src -PathType Leaf)) { throw "Required packaging file missing: $Src" }
        Copy-Item -LiteralPath $Src -Destination (Join-Path $BuildDir $Name) -Force
    }

    foreach ($DirName in @("src", "dashboard")) {
        Copy-Item -LiteralPath (Join-Path $Workspace $DirName) -Destination (Join-Path $BuildDir $DirName) -Recurse -Force
    }

    if (Test-Path -LiteralPath (Join-Path $Workspace "scripts\Harden-Windows.ps1") -PathType Leaf) {
        Copy-Item -LiteralPath (Join-Path $Workspace "scripts\Harden-Windows.ps1") -Destination (Join-Path $BuildDir "Harden-Windows.ps1") -Force
    }
    if (Test-Path -LiteralPath (Join-Path $PackageRoot "Configure-Elevation.ps1") -PathType Leaf) {
        Copy-Item -LiteralPath (Join-Path $PackageRoot "Configure-Elevation.ps1") -Destination (Join-Path $BuildDir "Configure-Elevation.ps1") -Force
    }

    New-Item -ItemType Directory -Force -Path (Join-Path $BuildDir "docs") | Out-Null
    Copy-Item -LiteralPath (Join-Path $Workspace "docs\mcpilot-plugin.md") -Destination (Join-Path $BuildDir "docs\mcpilot-plugin.md") -Force

    # Sanity-check required dashboard assets and verify zero secret / exe leakage
    foreach ($ReqAsset in @("app.js", "app.css", "index.html", "authorize.html", "authorize.js", "download.html", "download.css", "download.js", "pc2.html", "pc2.js", "favicon.svg", "health.html", "health.css", "health.js")) {
        $AssetPath = Join-Path (Join-Path $BuildDir "dashboard") $ReqAsset
        if (-not (Test-Path -LiteralPath $AssetPath -PathType Leaf)) {
            throw "Required dashboard asset missing: $AssetPath"
        }
    }

    $Archive = [System.IO.Compression.ZipFile]::Open($BuildZip, [System.IO.Compression.ZipArchiveMode]::Create)
    $AddedCount = 0
    try {
        $Files = Get-ChildItem -LiteralPath $BuildDir -Recurse -File | Sort-Object FullName
        foreach ($File in $Files) {
            $Name = $File.Name
            $RelativePath = $File.FullName.Substring($BuildDir.Length + 1).Replace('\', '/')
            if ($Name.EndsWith(".exe") -or $Name.StartsWith(".mcpilot-") -or $Name -in @("credentials.json", "config.yml", "peer.json", "mcpilot_claude_config.json")) {
                throw "Security guard blocked forbidden file from portable archive: $RelativePath"
            }
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($Archive, $File.FullName, $RelativePath, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
            $AddedCount++
        }
    } finally {
        $Archive.Dispose()
    }

    # Verify archive integrity and exclusion policy
    $CheckZip = [System.IO.Compression.ZipFile]::OpenRead($BuildZip)
    try {
        $EntryNames = @($CheckZip.Entries | ForEach-Object { $_.FullName })
    } finally {
        $CheckZip.Dispose()
    }

    $Forbidden = @($EntryNames | Where-Object {
        $Leaf = Split-Path -Leaf $_
        $Leaf.EndsWith(".exe") -or $Leaf.StartsWith(".mcpilot-") -or $Leaf -in @("credentials.json", "config.yml", "peer.json", "mcpilot_claude_config.json") -or $_.StartsWith("logs/")
    })
    if ($Forbidden.Count -gt 0) {
        throw "Forbidden entries detected in portable ZIP: $($Forbidden -join ', ')"
    }

    if (Test-Path -LiteralPath $ArchivePath) { Remove-Item -LiteralPath $ArchivePath -Force }
    Move-Item -LiteralPath $BuildZip -Destination $ArchivePath -Force

    if ($IncludeLegacyRootZip) {
        Copy-Item -LiteralPath $ArchivePath -Destination (Join-Path $Workspace "MCPilot-Shareable.zip") -Force
    }

    $Hash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $Size = (Get-Item -LiteralPath $ArchivePath).Length
    [IO.File]::WriteAllText($ShaPath, "$Hash  MCPilot-Portable.zip`n", (New-Object Text.UTF8Encoding($false)))

    $Manifest = [ordered]@{
        name        = "MCPilot"
        version     = "4.0.0"
        build       = "4.4.0"
        author      = "Kushal"
        license     = "MIT"
        copyright   = "Copyright (c) 2026 Kushal"
        builtAt     = (Get-Date).ToUniversalTime().ToString("o")
        sacSafe     = $true
        zeroExe     = $true
        entryCount  = $AddedCount
        files       = @(
            [ordered]@{
                name   = "MCPilot-Portable.zip"
                bytes  = $Size
                sha256 = $Hash
                url    = "/download/MCPilot-Portable.zip"
            }
        )
    }
    [IO.File]::WriteAllText($ManifestPath, ($Manifest | ConvertTo-Json -Depth 6) + "`n", (New-Object Text.UTF8Encoding($false)))

    Write-Output "Built $($ArchivePath): $Size bytes ($AddedCount entries), SHA256=$Hash, zero .exe binaries, zero secrets."
} finally {
    Remove-Item -LiteralPath $BuildDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $BuildZip -Force -ErrorAction SilentlyContinue
}
