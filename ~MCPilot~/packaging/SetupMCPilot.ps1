# Copyright (c) 2026 Kushal — MCPilot Automated Windows 10/11 Setup & Cloudflare Tunnel Deployer
param(
    [ValidateSet("Auto", "Config", "Quick", "Token", "Login", "Local")]
    [string]$TunnelMode = "Auto",
    [string]$TunnelToken = "",
    [string]$TunnelHostname = "",
    [int]$Port = 7878,
    [switch]$NonInteractive,
    [switch]$SkipStart,
    [switch]$HardenPower
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 12288 } catch {}

$BaseDir = (Resolve-Path -LiteralPath $PSScriptRoot).Path.TrimEnd("\")
$Utf8NoBom = New-Object Text.UTF8Encoding($false)

if (-not $NonInteractive -and $env:MCPILOT_NONINTERACTIVE -eq "1") { $NonInteractive = $true }
if (-not $HardenPower -and (($env:MCPILOT_HARDEN_POWER -eq "1") -or (Test-Path -LiteralPath (Join-Path $BaseDir ".mcpilot-harden-power")))) { $HardenPower = $true }
if ($BaseDir -like "*OneDrive*") {
    Write-Warning "[MCPilot] Running inside a OneDrive folder can overwrite .mcpilot-token across PCs. Prefer a local folder like %LOCALAPPDATA%\MCPilot."
}
if ($TunnelMode -eq "Auto" -and $env:MCPILOT_TUNNEL_MODE) { $TunnelMode = $env:MCPILOT_TUNNEL_MODE }
if (-not $TunnelToken -and $env:MCPILOT_TUNNEL_TOKEN) { $TunnelToken = $env:MCPILOT_TUNNEL_TOKEN }
if (-not $TunnelHostname -and $env:MCPILOT_TUNNEL_HOST) { $TunnelHostname = $env:MCPILOT_TUNNEL_HOST }
if ($Port -eq 7878 -and $env:MCPILOT_PORT) { $Port = [int]$env:MCPILOT_PORT }

# Strip Mark-of-the-Web from ZIP extracts so Windows 10/11 PowerShell & Smart App Control stay smooth
Get-ChildItem -LiteralPath $BaseDir -Recurse -Force -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue

function Test-IsAdmin {
    try {
        return ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Get-OsProfile {
    $archRaw = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $archRaw = $env:PROCESSOR_ARCHITEW6432 }
    $arch = if (-not [Environment]::Is64BitOperatingSystem) {
        "x86"
    } elseif ($archRaw -match "ARM64|AARCH64") {
        "arm64"
    } else {
        "x64"
    }
    $build = 0
    try { $build = [int][Environment]::OSVersion.Version.Build } catch {}
    return @{
        Arch       = $arch
        Build      = $build
        IsWin11    = ($build -ge 22000)
        IsWin10Arm = ($arch -eq "arm64" -and $build -gt 0 -and $build -lt 22000)
        IsAdmin    = (Test-IsAdmin)
    }
}

$OsProfile = Get-OsProfile

function Refresh-ProcessPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $cfLocal = Join-Path $env:LOCALAPPDATA "cloudflared"
    $nodeGlobal = Join-Path $env:ProgramFiles "nodejs"
    $nodeLocal = Join-Path $env:LOCALAPPDATA "nodejs"
    $nodeProg = Join-Path $env:LOCALAPPDATA "Programs\nodejs"
    $rgLocal = Join-Path $env:LOCALAPPDATA "ripgrep"
    $wgLinks = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links"
    $parts = @($machinePath, $userPath, $cfLocal, $nodeGlobal, $nodeLocal, $nodeProg, $rgLocal, $wgLinks) | Where-Object { $_ }
    $env:Path = ($parts -join ";")
}

function Add-ToUserPath([string]$Dir) {
    if (-not $Dir) { return }
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $existing = @()
    if ($userPath) { $existing = @($userPath.Split(";") | Where-Object { $_ -and $_.Trim() }) }
    $norm = $Dir.TrimEnd("\")
    if (-not ($existing | Where-Object { $_.TrimEnd("\") -ieq $norm })) {
        $nextPath = (@($existing + @($Dir)) -join ";")
        [Environment]::SetEnvironmentVariable("Path", $nextPath, "User")
    }
    Refresh-ProcessPath
}

function Protect-PathAcl([string]$TargetPath, [switch]$IsDirectory) {
    if (-not $TargetPath -or -not (Test-Path -LiteralPath $TargetPath)) { return }
    $sid = "*" + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $sysSid = "*S-1-5-18"
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        if ($IsDirectory) {
            & icacls.exe $TargetPath /inheritance:r /grant:r "${sid}:(OI)(CI)F" "${sysSid}:(OI)(CI)F" 2>$null | Out-Null
        } else {
            & icacls.exe $TargetPath /inheritance:r /grant:r "${sid}:(F)" "${sysSid}:(F)" 2>$null | Out-Null
        }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Invoke-WingetSafe([string]$PackageId) {
    $wg = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $wg -or -not $wg.Source) { return $false }
    # Ignore empty Store App Execution Alias stubs on stock Windows 10
    try {
        if ((Get-Item -LiteralPath $wg.Source -ErrorAction SilentlyContinue).Length -eq 0) { return $false }
    } catch {}
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $wg.Source --version *>$null
        if ($LASTEXITCODE -ne 0) { return $false }
        & $wg.Source install --id $PackageId -e --silent --accept-package-agreements --accept-source-agreements *>$null
        $ok = ($LASTEXITCODE -eq 0)
        Refresh-ProcessPath
        return $ok
    } catch {
        return $false
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Test-NodeBinary([string]$Candidate) {
    if (-not $Candidate -or -not (Test-Path -LiteralPath $Candidate -PathType Leaf)) { return $false }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $ver = & $Candidate -p "parseInt(process.versions.node.split('.')[0], 10)" 2>$null
        return ($LASTEXITCODE -eq 0 -and ([int]$ver -ge 18))
    } catch {
        return $false
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Find-NodeExe {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and (Test-NodeBinary $cmd.Source)) { return $cmd.Source }
    foreach ($p in @(
        (Join-Path $env:ProgramFiles "nodejs\node.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "nodejs\node.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
    )) {
        if (Test-NodeBinary $p) { return $p }
    }
    return $null
}

function Get-OfficialNodeChecksum([string]$VersionTag, [string]$Filename) {
    try {
        $sums = Invoke-RestMethod -Uri "https://nodejs.org/dist/$VersionTag/SHASUMS256.txt" -UseBasicParsing
        foreach ($line in ($sums -split "`r?`n")) {
            if ($line -match ("^([a-fA-F0-9]{64})\s+\*?" + [regex]::Escape($Filename) + "$")) {
                return $Matches[1].ToLowerInvariant()
            }
        }
    } catch {}
    return $null
}

function Ensure-NodeJs {
    $existing = Find-NodeExe
    if ($existing) {
        Write-Host "[MCPilot] Node.js $(& $existing -v) detected." -ForegroundColor Green
        return $existing
    }
    Write-Host "[MCPilot] Installing official Node.js LTS (signed/verified from OpenJS Foundation)..." -ForegroundColor Yellow
    if (Invoke-WingetSafe "OpenJS.NodeJS.LTS") {
        $found = Find-NodeExe
        if ($found) {
            Write-Host "[MCPilot] Node.js $(& $found -v) installed via winget." -ForegroundColor Green
            return $found
        }
    }

    $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -UseBasicParsing
    $lts = $index | Where-Object { $_.lts } | Select-Object -First 1
    if (-not $lts) { throw "Could not resolve Node.js LTS download metadata." }
    $arch = $OsProfile.Arch

    # Elevated Windows hosts can install the official signed MSI; non-admin Windows 10/11 hosts use
    # the official SHASUMS256-verified Node.js portable ZIP under %LOCALAPPDATA%\nodejs (zero UAC/1603 issues).
    $installedViaMsi = $false
    if ($OsProfile.IsAdmin) {
        $msiName = "node-$($lts.version)-win-$arch.msi"
        $msiUrl = "https://nodejs.org/dist/$($lts.version)/$msiName"
        $tmpMsi = Join-Path $env:TEMP "mcpilot-$msiName"
        try {
            Invoke-WebRequest -Uri $msiUrl -OutFile $tmpMsi -UseBasicParsing
            $expectedSha = Get-OfficialNodeChecksum $lts.version $msiName
            if ($expectedSha) {
                $actualSha = (Get-FileHash -LiteralPath $tmpMsi -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($actualSha -ne $expectedSha) { throw "Node.js MSI SHA-256 mismatch ($actualSha vs $expectedSha)." }
            }
            $proc = Start-Process msiexec.exe -ArgumentList @("/i", "`"$tmpMsi`"", "/qn", "/norestart") -Wait -PassThru
            if ($proc.ExitCode -in @(0, 3010)) {
                Refresh-ProcessPath
                $installedViaMsi = [bool](Find-NodeExe)
            }
        } catch {} finally {
            Remove-Item -LiteralPath $tmpMsi -Force -ErrorAction SilentlyContinue
        }
    }

    if (-not $installedViaMsi) {
        $zipName = "node-$($lts.version)-win-$arch.zip"
        $zipUrl = "https://nodejs.org/dist/$($lts.version)/$zipName"
        $tmpZip = Join-Path $env:TEMP ("mcpilot-" + $zipName)
        $stage = Join-Path $env:TEMP ("mcpilot-node-stage-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        $destRoot = Join-Path $env:LOCALAPPDATA "nodejs"
        try {
            Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -UseBasicParsing
            $expectedSha = Get-OfficialNodeChecksum $lts.version $zipName
            if (-not $expectedSha) { throw "Could not verify official Node.js SHASUMS256.txt for $zipName." }
            $actualSha = (Get-FileHash -LiteralPath $tmpZip -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actualSha -ne $expectedSha) { throw "Node.js ZIP SHA-256 mismatch ($actualSha vs $expectedSha)." }

            Expand-Archive -LiteralPath $tmpZip -DestinationPath $stage -Force
            $inner = Get-ChildItem -LiteralPath $stage -Directory | Select-Object -First 1
            if (-not $inner) { throw "Unexpected Node.js archive layout." }
            if (Test-Path -LiteralPath $destRoot) { Remove-Item -LiteralPath $destRoot -Recurse -Force -ErrorAction SilentlyContinue }
            New-Item -ItemType Directory -Force -Path $destRoot | Out-Null
            Get-ChildItem -LiteralPath $inner.FullName -Force | ForEach-Object {
                Move-Item -LiteralPath $_.FullName -Destination (Join-Path $destRoot $_.Name) -Force
            }
            Get-ChildItem -LiteralPath $destRoot -Recurse -Force -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
            Add-ToUserPath $destRoot
        } finally {
            Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    $final = Find-NodeExe
    if (-not $final) { throw "Node.js 18+ installation completed but node.exe could not be verified." }
    Write-Host "[MCPilot] Node.js $(& $final -v) ready ($final)." -ForegroundColor Green
    return $final
}

function Find-CloudflaredExe {
    $cmd = Get-Command cloudflared.exe -ErrorAction SilentlyContinue
    if ($cmd -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) { return $cmd.Source }
    foreach ($p in @(
        (Join-Path $BaseDir "cloudflared.exe"),
        (Join-Path $env:ProgramFiles "cloudflared\cloudflared.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "cloudflared\cloudflared.exe"),
        (Join-Path $env:LOCALAPPDATA "cloudflared\cloudflared.exe")
    )) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { return $p }
    }
    return $null
}

function Ensure-Cloudflared {
    $existing = Find-CloudflaredExe
    if ($existing) {
        Write-Host "[MCPilot] cloudflared detected: $existing" -ForegroundColor Green
        return $existing
    }
    Write-Host "[MCPilot] Installing official Cloudflare cloudflared..." -ForegroundColor Yellow
    if (Invoke-WingetSafe "Cloudflare.cloudflared") {
        $found = Find-CloudflaredExe
        if ($found) {
            Write-Host "[MCPilot] cloudflared installed via winget." -ForegroundColor Green
            return $found
        }
    }
    $cfDir = Join-Path $env:LOCALAPPDATA "cloudflared"
    New-Item -ItemType Directory -Force -Path $cfDir | Out-Null
    $cfDest = Join-Path $cfDir "cloudflared.exe"
    $cfBin = if ($OsProfile.Arch -eq "x86" -or $OsProfile.IsWin10Arm) { "cloudflared-windows-386.exe" } else { "cloudflared-windows-amd64.exe" }
    $dlUrl = "https://github.com/cloudflare/cloudflared/releases/latest/download/$cfBin"
    Invoke-WebRequest -Uri $dlUrl -OutFile $cfDest -UseBasicParsing
    Unblock-File -LiteralPath $cfDest -ErrorAction SilentlyContinue
    Add-ToUserPath $cfDir
    Write-Host "[MCPilot] cloudflared installed to $cfDest" -ForegroundColor Green
    return $cfDest
}

function Ensure-RipgrepOptional {
    $rgCandidates = @(
        (Join-Path $env:LOCALAPPDATA "ripgrep\rg.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\rg.exe"),
        (Join-Path $env:USERPROFILE ".kimi-code\bin\rg.exe"),
        (Join-Path $env:USERPROFILE ".cargo\bin\rg.exe"),
        (Join-Path $env:ProgramFiles "Ripgrep\rg.exe")
    )
    foreach ($p in $rgCandidates) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            Add-ToUserPath (Split-Path -Parent $p)
            return
        }
    }
    if (Get-Command rg.exe -ErrorAction SilentlyContinue) { return }
    [void](Invoke-WingetSafe "BurntSushi.ripgrep.MSVC")
    foreach ($p in $rgCandidates) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            Add-ToUserPath (Split-Path -Parent $p)
            return
        }
    }
    if (Get-Command rg.exe -ErrorAction SilentlyContinue) { return }

    # Portable SHA-256 verified fallback (handles elevated Admin sessions where winget blocks user-scope packages)
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("mcpilot-rg-" + [guid]::NewGuid().ToString("N"))
    try {
        New-Item -ItemType Directory -Force -Path $tmp | Out-Null
        $rel = Invoke-RestMethod "https://api.github.com/repos/BurntSushi/ripgrep/releases/latest" -Headers @{ "User-Agent" = "MCPilot" } -TimeoutSec 15
        $target = if ($OsProfile.Arch -eq "x86" -or $OsProfile.IsWin10Arm) { "i686-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
        $zipAsset = $rel.assets | Where-Object { $_.name -match ("^ripgrep-.*-" + [regex]::Escape($target) + "\.zip$") } | Select-Object -First 1
        if (-not $zipAsset) { return }
        $shaAsset = $rel.assets | Where-Object { $_.name -eq ($zipAsset.name + ".sha256") } | Select-Object -First 1
        $zipPath = Join-Path $tmp $zipAsset.name
        $curlBin = Get-Command curl.exe -ErrorAction SilentlyContinue
        if ($curlBin) {
            & $curlBin.Source -fsSL --max-time 45 -o $zipPath $zipAsset.browser_download_url
            if ($LASTEXITCODE -ne 0) { throw "ripgrep download failed (curl $LASTEXITCODE)" }
        } else {
            Invoke-WebRequest -Uri $zipAsset.browser_download_url -OutFile $zipPath -UseBasicParsing -TimeoutSec 45
        }
        $expected = $null
        if ($shaAsset) {
            $shaText = if ($curlBin) {
                $shaPath = Join-Path $tmp ($shaAsset.name)
                & $curlBin.Source -fsSL --max-time 20 -o $shaPath $shaAsset.browser_download_url
                if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $shaPath)) { [IO.File]::ReadAllText($shaPath) } else { "" }
            } else {
                (Invoke-RestMethod $shaAsset.browser_download_url -TimeoutSec 15).ToString()
            }
            if ($shaText -match "([a-fA-F0-9]{64})") { $expected = $Matches[1].ToUpperInvariant() }
        } elseif ($zipAsset.digest -match "^sha256:([a-fA-F0-9]{64})$") {
            $expected = $Matches[1].ToUpperInvariant()
        }
        if ($expected) {
            $actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToUpperInvariant()
            if ($expected -ne $actual) { throw "ripgrep SHA256 mismatch" }
        }
        $exDir = Join-Path $tmp "extract"
        Expand-Archive -LiteralPath $zipPath -DestinationPath $exDir -Force
        $rgBin = Get-ChildItem -LiteralPath $exDir -Filter "rg.exe" -Recurse | Select-Object -First 1
        if ($rgBin) {
            $destDir = Join-Path $env:LOCALAPPDATA "ripgrep"
            New-Item -ItemType Directory -Force -Path $destDir | Out-Null
            $destExe = Join-Path $destDir "rg.exe"
            Copy-Item -LiteralPath $rgBin.FullName -Destination $destExe -Force
            Unblock-File -LiteralPath $destExe -ErrorAction SilentlyContinue
            Add-ToUserPath $destDir
            Write-Host "[MCPilot] Installed ripgrep to $destExe" -ForegroundColor Green
        }
    } catch {} finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$NodeExe = Ensure-NodeJs
Ensure-RipgrepOptional

# Create per-machine secret key with strict SID-based ACL if absent
$TokenFile = Join-Path $BaseDir ".mcpilot-token"
if (-not (Test-Path -LiteralPath $TokenFile)) {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $key = [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
    [IO.File]::WriteAllText($TokenFile, $key, $Utf8NoBom)
    Write-Host "[MCPilot] Generated protected per-machine key at .mcpilot-token." -ForegroundColor Green
} else {
    Write-Host "[MCPilot] Preserving existing .mcpilot-token." -ForegroundColor Cyan
}
Protect-PathAcl $TokenFile

# Resolve Tunnel Mode
$LocalCfg = Join-Path $BaseDir "config.yml"
$LocalCred = Join-Path $BaseDir "credentials.json"
$UserCfg = Join-Path $env:USERPROFILE ".cloudflared\config.yml"
$TokenCfg = Join-Path $BaseDir ".mcpilot-tunnel-token"
$QuickFlag = Join-Path $BaseDir ".mcpilot-tunnel-quick"
$OffFlag = Join-Path $BaseDir ".mcpilot-tunnel-off"
$HostCfg = Join-Path $BaseDir ".mcpilot-tunnel-host"
$ModeFile = Join-Path $BaseDir ".mcpilot-tunnel-mode"

if ($TunnelMode -eq "Auto") {
    if ($TunnelToken) { $TunnelMode = "Token" }
    elseif ((Test-Path -LiteralPath $LocalCfg) -or (Test-Path -LiteralPath $UserCfg)) { $TunnelMode = "Config" }
    elseif ($NonInteractive) { $TunnelMode = "Quick" }
    else {
        Write-Host ""
        Write-Host "Select Cloudflare Tunnel Mode:" -ForegroundColor Cyan
        Write-Host "  [1] Quick Cloudflare HTTPS Tunnel (Instant *.trycloudflare.com, zero signup) [Default]"
        Write-Host "  [2] Cloudflare Tunnel Token (Use a Zero Trust connector token)"
        Write-Host "  [3] Cloudflare Browser Login (Authenticate with your Cloudflare account)"
        Write-Host "  [4] Local Only (127.0.0.1:$Port only, no external tunnel)"
        $choice = Read-Host "Choice [1-4]"
        switch ($choice.Trim()) {
            "2" { $TunnelMode = "Token" }
            "3" { $TunnelMode = "Login" }
            "4" { $TunnelMode = "Local" }
            default { $TunnelMode = "Quick" }
        }
    }
}

Remove-Item -LiteralPath $QuickFlag, $OffFlag -Force -ErrorAction SilentlyContinue
if ($TunnelMode -eq "Token") {
    if (-not $TunnelToken -and -not $NonInteractive) {
        $TunnelToken = (Read-Host "Paste Cloudflare Tunnel Token").Trim()
    }
    if (-not $TunnelToken) { throw "TunnelMode Token selected without a TunnelToken." }
    Ensure-Cloudflared | Out-Null
    [IO.File]::WriteAllText($TokenCfg, $TunnelToken.Trim(), $Utf8NoBom)
    Protect-PathAcl $TokenCfg
    if ($TunnelHostname) {
        [IO.File]::WriteAllText($HostCfg, $TunnelHostname.Trim(), $Utf8NoBom)
    }
    [IO.File]::WriteAllText($ModeFile, "token`n", $Utf8NoBom)
    Write-Host "[MCPilot] Cloudflare Tunnel Token configured." -ForegroundColor Green
} elseif ($TunnelMode -eq "Login") {
    $cf = Ensure-Cloudflared
    Write-Host "[MCPilot] Opening Cloudflare login flow in browser..." -ForegroundColor Cyan
    & $cf tunnel login
    [IO.File]::WriteAllText($QuickFlag, "quick-fallback", $Utf8NoBom)
    [IO.File]::WriteAllText($ModeFile, "quick`n", $Utf8NoBom)
    Write-Host "[MCPilot] Login complete. Quick Tunnel remains active until you save ~/.cloudflared/config.yml." -ForegroundColor Green
} elseif ($TunnelMode -eq "Local") {
    Remove-Item -LiteralPath $TokenCfg -Force -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText($OffFlag, "disabled", $Utf8NoBom)
    [IO.File]::WriteAllText($ModeFile, "off`n", $Utf8NoBom)
    Write-Host "[MCPilot] Configured Local-Only mode (tunnel disabled)." -ForegroundColor Cyan
} elseif ($TunnelMode -eq "Quick") {
    Ensure-Cloudflared | Out-Null
    [IO.File]::WriteAllText($QuickFlag, "enabled", $Utf8NoBom)
    [IO.File]::WriteAllText($ModeFile, "quick`n", $Utf8NoBom)
    Write-Host "[MCPilot] Enabled instant Cloudflare Quick HTTPS Tunnel (trycloudflare.com)." -ForegroundColor Green
} else {
    Ensure-Cloudflared | Out-Null
    [IO.File]::WriteAllText($ModeFile, "config`n", $Utf8NoBom)
    if ($TunnelHostname) {
        [IO.File]::WriteAllText($HostCfg, $TunnelHostname.Trim(), $Utf8NoBom)
    }
    Protect-PathAcl $LocalCfg
    Protect-PathAcl $LocalCred
    Write-Host "[MCPilot] Named Cloudflare tunnel configuration ready (config.yml)." -ForegroundColor Green
}

Protect-PathAcl (Join-Path $BaseDir ".mcpilot-admin-hash")
Protect-PathAcl (Join-Path $BaseDir ".mcpilot-config.json")
Protect-PathAcl (Join-Path $BaseDir ".mcpilot-shortcuts.json")

# Lock log directory ACL
$LogsDir = Join-Path $BaseDir "logs"
New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
Protect-PathAcl $LogsDir -IsDirectory

if ($HardenPower) {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & powercfg.exe /change standby-timeout-ac 0 2>$null | Out-Null
        & powercfg.exe /change hibernate-timeout-ac 0 2>$null | Out-Null
        & powercfg.exe /setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 0 2>$null | Out-Null
        & powercfg.exe /setacvalueindex SCHEME_CURRENT 19cbb8fa-5279-450e-9fac-8a3d5fedd0c1 12bbebe6-58d6-4636-95bb-3217ef867c1a 0 2>$null | Out-Null
        & powercfg.exe /setdcvalueindex SCHEME_CURRENT 19cbb8fa-5279-450e-9fac-8a3d5fedd0c1 12bbebe6-58d6-4636-95bb-3217ef867c1a 0 2>$null | Out-Null
        & powercfg.exe /setactive SCHEME_CURRENT 2>$null | Out-Null
        Write-Host "[MCPilot] Applied AC keep-awake + Wi-Fi Maximum Performance settings (prevents sleep dropping tunnel)." -ForegroundColor Cyan
    } catch {} finally {
        $ErrorActionPreference = $prevPref
    }
}

# Run offline self-check before starting
Write-Host "[MCPilot] Running preflight checks..." -ForegroundColor Yellow
& $NodeExe (Join-Path $BaseDir "mcpilot.cjs") --self-check | Out-Null
if ($LASTEXITCODE -ne 0) { throw "MCPilot --self-check failed." }
Write-Host "[MCPilot] Self-check passed." -ForegroundColor Green

# Register logon task cleanly (with explicit -User $me so standard & admin accounts succeed without duplicate Startup shortcut)
$watchdogVbs = Join-Path $BaseDir "StartWatchdog.vbs"
$wscriptExe = Join-Path $env:SystemRoot "System32\wscript.exe"
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$runLevel = if ($OsProfile.IsAdmin) { "Highest" } else { "Limited" }
$schRunLevel = if ($OsProfile.IsAdmin) { "HIGHEST" } else { "LIMITED" }
$startupLink = Join-Path ([Environment]::GetFolderPath("Startup")) "MCPilot Watchdog.lnk"
$registeredStartup = $false
try {
    $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument "`"$watchdogVbs`"" -WorkingDirectory $BaseDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew
    $principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel $runLevel
    Register-ScheduledTask -TaskName "MCPilot_Watchdog" -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    Write-Host "[MCPilot] Registered MCPilot_Watchdog startup task ($runLevel privilege)." -ForegroundColor Green
    $registeredStartup = $true
} catch {
    $prevErr = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & schtasks.exe /Create /TN "MCPilot_Watchdog" /TR "`"$wscriptExe`" `"$watchdogVbs`"" /SC ONLOGON /RU $me /RL $schRunLevel /F *>$null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "[MCPilot] Registered MCPilot_Watchdog startup task via schtasks fallback ($runLevel)." -ForegroundColor Green
            $registeredStartup = $true
        }
    } catch {} finally {
        $ErrorActionPreference = $prevErr
    }
}

if ($registeredStartup -and (Test-Path -LiteralPath $startupLink)) {
    Remove-Item -LiteralPath $startupLink -Force -ErrorAction SilentlyContinue
}

if (-not $registeredStartup) {
    try {
        $startupDir = [Environment]::GetFolderPath("Startup")
        if ($startupDir) {
            $sh = New-Object -ComObject WScript.Shell
            $lnk = $sh.CreateShortcut($startupLink)
            $lnk.TargetPath = $wscriptExe
            $lnk.Arguments = "`"$watchdogVbs`""
            $lnk.WorkingDirectory = $BaseDir
            $lnk.Save()
            Write-Host "[MCPilot] Created Startup folder shortcut fallback for MCPilot Watchdog." -ForegroundColor Green
            $registeredStartup = $true
        }
    } catch {
        Write-Warning "Could not register startup task ($($_.Exception.Message)); launch anytime via START.cmd."
    }
}

if (-not $SkipStart) {
    $startScript = Join-Path $BaseDir "StartMCPilot.ps1"
    $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    if (-not (Test-Path -LiteralPath $psExe)) { $psExe = "powershell.exe" }
    if (Test-Path -LiteralPath $startScript) {
        & $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $startScript
    }
    $healthy = $false
    for ($i = 0; $i -lt 40; $i++) {
        try {
            $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
            if ($resp.status -eq "ok") { $healthy = $true; break }
        } catch {}
        Start-Sleep -Milliseconds 500
    }
    if (-not $healthy) { throw "MCPilot did not become healthy on port $Port." }
    Write-Host "[MCPilot] Control Room : http://127.0.0.1:$Port/app" -ForegroundColor Cyan

    if ($TunnelMode -in @("Config", "Quick", "Token", "Login")) {
        $activeUrlFile = Join-Path $LogsDir "active-url.txt"
        $tokVal = [IO.File]::ReadAllText($TokenFile).Trim()
        $wdHdr = @{ Authorization = "Bearer $tokVal" }
        $publicUrl = $null
        for ($i = 0; $i -lt 40; $i++) {
            try {
                $wd = Invoke-RestMethod -Uri "http://127.0.0.1:27878/status" -Headers $wdHdr -TimeoutSec 2
                if ($wd.tunnel -and $wd.tunnel.tunnelUrl -and $wd.tunnel.ready -and $wd.tunnel.ready.ok) {
                    $publicUrl = $wd.tunnel.tunnelUrl
                    break
                }
            } catch {}
            if (Test-Path -LiteralPath $activeUrlFile) {
                $cand = (Get-Content -LiteralPath $activeUrlFile -ErrorAction SilentlyContinue | Select-Object -First 1)
                if ($cand -match "^https://") { $publicUrl = $cand.Trim() }
            }
            Start-Sleep -Milliseconds 500
        }
        if ($publicUrl) {
            Write-Host "[MCPilot] Public Tunnel: $publicUrl" -ForegroundColor Green
            Write-Host "[MCPilot] Remote MCP   : $publicUrl/mcp" -ForegroundColor Green
            Write-Host "[MCPilot] Download URL : $publicUrl/download" -ForegroundColor Green
        } else {
            Write-Host "[MCPilot] Tunnel is connecting in the background; check http://127.0.0.1:$Port/health" -ForegroundColor Yellow
        }
    }
    Write-Host "[MCPilot] Local Key File: $TokenFile" -ForegroundColor Cyan
}
