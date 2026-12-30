# ASPOS Print Agent — Windows PowerShell installer
# Run in an elevated (Administrator) PowerShell prompt.
#
# Usage:
#   Install-AsposAgent -Token <token> -AgentId <id> -TenantId <slug> [-BackendUrl <url>] [-ReverbAppKey <key>] [-ReverbHost <host>]
#
# One-liner from ASPOS UI (copy-paste into elevated PowerShell):
#   iwr -useb https://aspos.io/install/agent/windows/install.ps1 | iex; `
#     Install-AsposAgent -Token "aspos_agt_xxx" -AgentId 42 -TenantId "<tenant>" -BackendUrl "https://aspos.io" -ReverbAppKey "rev_key_xxx"

#Requires -RunAsAdministrator


# These functions can also be used independently to validate and install a package.
function Expand-AsposPackage {
    param([string]$Archive, [string]$Destination, [string]$Version, [string]$Sha256)
    if ($Sha256 -notmatch '^[0-9a-fA-F]{64}$') { throw '[aspos-install] ERROR: Invalid package SHA256.' }
    $actual = (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash
    if ($actual -ne $Sha256) { throw '[aspos-install] ERROR: Package SHA256 mismatch; the installed agent was not changed.' }
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { throw '[aspos-install] ERROR: Windows tar.exe is missing.' }
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    & $tar -xzf $Archive -C $Destination
    if ($LASTEXITCODE -ne 0) { throw '[aspos-install] ERROR: Package extraction failed.' }
    foreach ($path in @('package.json', 'src\index.js', 'src\app.js', 'install\windows\aspos-agent.xml')) {
        if (-not (Test-Path -LiteralPath (Join-Path $Destination $path) -PathType Leaf)) { throw "[aspos-install] ERROR: Package is missing $path." }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Destination 'node_modules') -PathType Container)) { throw '[aspos-install] ERROR: Package is missing node_modules.' }
    $pkg = Get-Content -LiteralPath (Join-Path $Destination 'package.json') -Raw | ConvertFrom-Json
    if ($pkg.version -cne $Version) { throw '[aspos-install] ERROR: Package version does not match the manifest.' }
}

function Install-AsposPackageFiles {
    param([string]$PackageDir, [string]$InstallDir)
    # Only replace release files; local configuration, databases, logs and updater state remain in place.
    $backup = Join-Path ([System.IO.Path]::GetDirectoryName($InstallDir)) ('.aspos-backup-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    New-Item -ItemType Directory -Path $backup | Out-Null
    $names = @('src', 'node_modules', 'install', 'package.json', 'package-lock.json', '.git')
    $saved = New-Object System.Collections.ArrayList
    $installed = New-Object System.Collections.ArrayList
    try {
        foreach ($name in $names) {
            $old = Join-Path $InstallDir $name
            if (Test-Path -LiteralPath $old) {
                Move-Item -LiteralPath $old -Destination (Join-Path $backup $name)
                [void]$saved.Add($name)
            }
        }
        foreach ($name in $names) {
            $source = Join-Path $PackageDir $name
            if ($name -ne '.git' -and (Test-Path -LiteralPath $source)) {
                # Record first so a partial copy is removed on failure.
                [void]$installed.Add($name)
                Copy-Item -LiteralPath $source -Destination (Join-Path $InstallDir $name) -Recurse -Force
            }
        }
    } catch {
        $failure = $_
        foreach ($name in $installed) { Remove-Item -LiteralPath (Join-Path $InstallDir $name) -Recurse -Force -ErrorAction SilentlyContinue }
        foreach ($name in $saved) { Move-Item -LiteralPath (Join-Path $backup $name) -Destination (Join-Path $InstallDir $name) }
        throw $failure
    }
    Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
}

function Invoke-AsposDownload {
    param([string]$Uri, [string]$OutFile)
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            if ($OutFile) { Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing -TimeoutSec 120 -MaximumRedirection 0; return }
            return Invoke-RestMethod -Uri $Uri -UseBasicParsing -TimeoutSec 30 -MaximumRedirection 0
        } catch {
            if ($attempt -eq 3) { throw "[aspos-install] ERROR: Download failed after 3 attempts: $($_.Exception.Message)" }
            Start-Sleep -Seconds 2
        }
    }
}

function Install-AsposAgent {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)]
        [ValidateNotNullOrEmpty()]
        [string]$Token,

        [Parameter(Mandatory=$true)]
        [ValidateRange(1, [int]::MaxValue)]
        [int]$AgentId,

        [Parameter(Mandatory=$true)]
        [ValidateNotNullOrEmpty()]
        [string]$TenantId,

        [ValidateNotNullOrEmpty()]
        [string]$BackendUrl    = "https://aspos.io",
        [string]$ReverbAppKey  = "",
        [string]$ReverbHost    = "",
        [int]$ReverbPort       = 443,
        [string]$ReverbScheme  = "https"
    )

    $ErrorActionPreference = "Stop"

    $InstallDir      = "C:\Program Files\ASPOS Agent"
    $TargetNodeMajor = 24
    $NodeDir         = "C:\Program Files\nodejs-${TargetNodeMajor}"
    $WinswUrl    = "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe"
    # WinSW v2.12.0 binaries are not Authenticode-signed (verified May 2026).
    # Using SHA256 pinning instead. Update this hash when bumping the WinSW version.
    $WinswSha256 = "05B82D46AD331CC16BDC00DE5C6332C1EF818DF8CEEFCD49C726553209B3A0DA"
    $WinswExe    = Join-Path $InstallDir "AsposAgent.exe"
    $ServiceXml  = Join-Path $InstallDir "AsposAgent.xml"
    $EnvFile     = Join-Path $InstallDir ".env"
    $LogDir      = Join-Path $InstallDir "logs"
    $HealthUrl   = "http://127.0.0.1:8585/health"

    function Write-Log { param([string]$Msg) Write-Host "[aspos-install] $Msg" }

    # `#Requires -RunAsAdministrator` is ignored when this file is loaded via
    # `iwr … | iex` (it only applies to script-file invocation). Check in-process
    # so non-elevated shells fail with clear steps instead of a cryptic
    # permission errors under Program Files.
    function Test-IsAdministrator {
        $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    }
    if (-not (Test-IsAdministrator)) {
        throw @"
[aspos-install] ERROR: Not running as Administrator.

The agent installs under '$InstallDir', which requires elevated rights.

How to fix:
  1. Close this PowerShell window.
  2. Start menu → type Windows PowerShell → right-click → Run as administrator.
  3. Paste the install command from the ASPOS dashboard again (copy a fresh
     command if you need a new token).
"@
    }

    # Validate required parameters
    if ([string]::IsNullOrEmpty($ReverbAppKey)) {
        throw "[aspos-install] ERROR: -ReverbAppKey is required. Obtain it from your ASPOS dashboard."
    }
    $uri = $null
    if (-not [Uri]::TryCreate($BackendUrl, [UriKind]::Absolute, [ref]$uri)) {
        throw "[aspos-install] ERROR: -BackendUrl '$BackendUrl' is not a valid absolute URI."
    }

    # Derive REVERB_HOST, REVERB_SCHEME, REVERB_PORT from BackendUrl if not supplied
    if ([string]::IsNullOrEmpty($ReverbHost)) {
        $ReverbHost = $uri.Host
        if (-not $PSBoundParameters.ContainsKey('ReverbScheme')) {
            $ReverbScheme = $uri.Scheme
        }
        if (-not $PSBoundParameters.ContainsKey('ReverbPort')) {
            $ReverbPort = if ($uri.Port -eq -1) { if ($uri.Scheme -eq 'https') { 443 } else { 80 } } else { $uri.Port }
        }
    }

    # ── Helpers ───────────────────────────────────────────────────────────────

    function Get-NodeDistEntry {
        $idx = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -UseBasicParsing -TimeoutSec 30
        $entry = $idx | Where-Object { ([int]($_.version -replace '^v(\d+)\..*','$1')) -eq $TargetNodeMajor } | Select-Object -First 1
        if (-not $entry) { throw "[aspos-install] ERROR: Could not find Node.js v${TargetNodeMajor}.x in distribution index." }
        return $entry
    }

    function Assert-NodeSha256 {
        param([string]$FilePath, [string]$Filename, [string]$NodeVersion)
        $shasums = (Invoke-WebRequest -Uri "https://nodejs.org/dist/${NodeVersion}/SHASUMS256.txt" -UseBasicParsing -TimeoutSec 30).Content
        $expectedHash = (($shasums -split "`n") | Where-Object { $_ -match "\s$([regex]::Escape($Filename))$" } | Select-Object -First 1) -replace '\s.*', ''
        if ([string]::IsNullOrEmpty($expectedHash)) {
            Remove-Item $FilePath -Force
            throw "[aspos-install] ERROR: SHASUMS256 entry for ${Filename} not found in manifest."
        }
        $actualHash = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash
        if ($actualHash.ToLower() -ne $expectedHash.ToLower()) {
            Remove-Item $FilePath -Force
            throw "[aspos-install] ERROR: SHA256 mismatch for ${Filename} — expected ${expectedHash}, got ${actualHash}."
        }
    }

    # ZIP install: extracts to $NodeDir, preserving any existing system Node on PATH.
    # Used when an older Node version is already installed on the machine.
    function Install-NodeZip {
        $entry = Get-NodeDistEntry
        $ver  = $entry.version
        $file = "node-${ver}-win-x64.zip"
        $tmp  = Join-Path $env:TEMP "nodejs-${TargetNodeMajor}.zip"
        Write-Log "Downloading Node.js ${ver} ZIP..."
        Invoke-WebRequest -Uri "https://nodejs.org/dist/${ver}/${file}" -OutFile $tmp -UseBasicParsing -TimeoutSec 120
        Assert-NodeSha256 -FilePath $tmp -Filename $file -NodeVersion $ver
        Write-Log "Extracting to ${NodeDir}..."
        $extractRoot = Join-Path $env:TEMP "nodejs-${TargetNodeMajor}-extract"
        if (Test-Path $extractRoot) { Remove-Item $extractRoot -Recurse -Force }
        Expand-Archive -Path $tmp -DestinationPath $extractRoot -Force
        Remove-Item $tmp -Force
        $extracted = Get-ChildItem $extractRoot -Directory | Select-Object -First 1
        if (-not $extracted) { throw "[aspos-install] ERROR: ZIP extraction produced no directory in $extractRoot." }
        if (Test-Path $NodeDir) { Remove-Item $NodeDir -Recurse -Force }
        Move-Item $extracted.FullName $NodeDir
        Remove-Item $extractRoot -Force -ErrorAction SilentlyContinue
        if (-not (Test-Path "$NodeDir\node.exe")) { throw "[aspos-install] ERROR: ZIP extracted but node.exe not found at $NodeDir." }
        # CRITICAL: dot in split('.') must be quoted; unquoted dot causes SyntaxError in node -e. Regressed in PR #6, #8, #9.
        $got = [int](& "$NodeDir\node.exe" -e "process.stdout.write(process.versions.node.split('.')[0])")
        if ($got -ne $TargetNodeMajor) { throw "[aspos-install] ERROR: Expected v${TargetNodeMajor}.x but ZIP contained v${got}.x." }
        Write-Log "Node.js $(& "$NodeDir\node.exe" --version) installed at $NodeDir."
        return "$NodeDir\node.exe"
    }

    # MSI install: registers in Add/Remove Programs at the default system path.
    # Used on fresh machines with no existing Node installation.
    function Install-NodeMsi {
        $entry = Get-NodeDistEntry
        $ver  = $entry.version
        $file = "node-${ver}-x64.msi"
        $tmp  = Join-Path $env:TEMP "nodejs-${TargetNodeMajor}.msi"
        Write-Log "Downloading Node.js ${ver} MSI..."
        Invoke-WebRequest -Uri "https://nodejs.org/dist/${ver}/${file}" -OutFile $tmp -UseBasicParsing -TimeoutSec 120
        Assert-NodeSha256 -FilePath $tmp -Filename $file -NodeVersion $ver
        $proc = Start-Process msiexec.exe -Wait -PassThru -ArgumentList "/i `"$tmp`" /quiet /norestart"
        Remove-Item $tmp -Force
        if ($proc.ExitCode -ne 0) { throw "[aspos-install] ERROR: Node.js MSI install failed (exit $($proc.ExitCode))." }
        $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" +
                    [System.Environment]::GetEnvironmentVariable("Path","User")
        $bin = (Get-Command node -ErrorAction SilentlyContinue).Source
        if (-not $bin -or -not (Test-Path $bin)) { throw "[aspos-install] ERROR: Node.js MSI installed but node.exe not found on PATH." }
        # CRITICAL: dot in split('.') must be quoted; unquoted dot causes SyntaxError in node -e. Regressed in PR #6, #8, #9.
        $got = [int](& $bin -e "process.stdout.write(process.versions.node.split('.')[0])")
        if ($got -ne $TargetNodeMajor) { throw "[aspos-install] ERROR: Expected v${TargetNodeMajor}.x but MSI installed v${got}.x." }
        Write-Log "Node.js $(& $bin --version) installed at $bin."
        return $bin
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    # ── 1. Node.js ────────────────────────────────────────────────────────────
    $NodeBin = $null

    # 1a. Probe $NodeDir first — present when this script ran previously (ZIP install)
    if (Test-Path "$NodeDir\node.exe") {
        try {
            # CRITICAL: dot in split('.') must be quoted; unquoted dot causes SyntaxError in node -e. Regressed in PR #6, #8, #9.
            $v = [int](& "$NodeDir\node.exe" -e "process.stdout.write(process.versions.node.split('.')[0])")
            if ($v -ge $TargetNodeMajor) { $NodeBin = "$NodeDir\node.exe"; Write-Log "Using existing Node.js $v at $NodeDir." }
        } catch { Write-Warning "[aspos-install] Node detection failed for ${NodeDir}: $($_.Exception.Message)" }
    }

    # 1b. Check PATH node — only accept system-wide installs under Program Files;
    #     user-scoped runtimes (nvm, fnm, WinGet user-scope shims) are ignored
    #     because they can change version or disappear outside our control.
    if (-not $NodeBin) {
        $pathNode = (Get-Command node -ErrorAction SilentlyContinue).Source
        if ($pathNode) {
            $pf64 = [System.Environment]::GetFolderPath('ProgramFiles')
            $pf32 = [System.Environment]::GetFolderPath('ProgramFilesX86')
            $inProgramFiles = $pathNode.StartsWith($pf64, [System.StringComparison]::OrdinalIgnoreCase) -or
                              $pathNode.StartsWith($pf32, [System.StringComparison]::OrdinalIgnoreCase)
            if (-not $inProgramFiles) {
                Write-Log "Ignoring user-scoped Node.js at $pathNode (nvm/fnm/store shim) — will install a managed runtime."
                $pathNode = $null
            }
        }
        if ($pathNode) {
            $pathVer = -1
            # CRITICAL: dot in split('.') must be quoted; unquoted dot causes SyntaxError in node -e. Regressed in PR #6, #8, #9.
            try { $pathVer = [int](& $pathNode -e "process.stdout.write(process.versions.node.split('.')[0])") }
            catch { Write-Warning "[aspos-install] Could not detect version at ${pathNode}: $($_.Exception.Message)" }
            if ($pathVer -ge $TargetNodeMajor) {
                $NodeBin = $pathNode
                Write-Log "Using existing Node.js $pathVer at $pathNode."
            } elseif ($pathVer -ge 0) {
                Write-Log "Found Node.js $pathVer at $pathNode — older than required v${TargetNodeMajor}; installing alongside via ZIP."
                $NodeBin = Install-NodeZip
            }
        }
    }

    # 1c. No suitable Node found — fresh MSI install
    if (-not $NodeBin) {
        Write-Log "No Node.js found — installing Node.js ${TargetNodeMajor}.x via MSI."
        $NodeBin = Install-NodeMsi
    }

    # Verify the complete release before stopping the service.
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ManifestUrl = 'https://aspos.io/install/agent/latest.json'
    $manifest = Invoke-AsposDownload -Uri $ManifestUrl
    $manifestUri = [Uri]$ManifestUrl
    $packageUri = $null
    if (-not [Uri]::TryCreate([string]$manifest.package.url, [UriKind]::Absolute, [ref]$packageUri) -or
        $packageUri.Scheme -ne 'https' -or $packageUri.Host -ne $manifestUri.Host -or
        $packageUri.Port -ne $manifestUri.Port -or $packageUri.UserInfo) {
        throw '[aspos-install] ERROR: Package URL must use HTTPS on the manifest host.'
    }
    if ($manifest.package.format -cne 'tar.gz' -or $manifest.package.sha256 -notmatch '^[0-9a-fA-F]{64}$' -or
        [string]::IsNullOrWhiteSpace([string]$manifest.version)) {
        throw '[aspos-install] ERROR: Invalid package manifest.'
    }
    $tempDir = Join-Path $env:TEMP ('aspos-install-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempDir | Out-Null
    try {
        $archive = Join-Path $tempDir 'package.tar.gz'
        $packageDir = Join-Path $tempDir 'package'
        Write-Log 'Downloading agent package...'
        Invoke-AsposDownload -Uri $packageUri.AbsoluteUri -OutFile $archive
        Expand-AsposPackage -Archive $archive -Destination $packageDir -Version $manifest.version -Sha256 $manifest.package.sha256
        $hadService = $null -ne (Get-Service -Name 'AsposAgent' -ErrorAction SilentlyContinue)
        if ($hadService) {
            Write-Log 'Stopping existing agent service...'
            Stop-Service -Name 'AsposAgent' -Force
        }
        try {
            Install-AsposPackageFiles -PackageDir $packageDir -InstallDir $InstallDir
        } catch {
            if ($hadService) { Start-Service -Name 'AsposAgent' -ErrorAction Continue }
            throw
        }
    } finally {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null

    # ── 4. .env ───────────────────────────────────────────────────────────────
    Write-Log "Writing .env..."
    # Write env file without displaying token in output
    $envContent = @"
BACKEND_URL=$BackendUrl
REVERB_APP_KEY=$ReverbAppKey
REVERB_HOST=$ReverbHost
REVERB_PORT=$ReverbPort
REVERB_SCHEME=$ReverbScheme
AGENT_ID=$AgentId
TENANT_ID=$TenantId
AGENT_TOKEN=$Token
"@
    # Retain local settings that are not supplied by the installer.
    $extra = @()
    if (Test-Path -LiteralPath $EnvFile) {
        $managedKeys = '^(BACKEND_URL|REVERB_APP_KEY|REVERB_HOST|REVERB_PORT|REVERB_SCHEME|AGENT_ID|TENANT_ID|AGENT_TOKEN)='
        $extra = @(Get-Content -LiteralPath $EnvFile | Where-Object { $_ -notmatch $managedKeys })
    }
    if (-not ($extra -match '^HEALTH_PORT=')) { $extra += 'HEALTH_PORT=8585' }
    if (-not ($extra -match '^LOG_LEVEL=')) { $extra += 'LOG_LEVEL=info' }
    $envContent += "`r`n" + ($extra -join "`r`n")
    [System.IO.File]::WriteAllText($EnvFile, $envContent, [System.Text.Encoding]::UTF8)
    # Restrict file permissions to SYSTEM + Administrators only
    $acl = Get-Acl $EnvFile
    $acl.SetAccessRuleProtection($true, $false)
    $acl.Access | ForEach-Object { $acl.RemoveAccessRule($_) | Out-Null }
    $rule1 = New-Object System.Security.AccessControl.FileSystemAccessRule("SYSTEM","FullControl","Allow")
    $rule2 = New-Object System.Security.AccessControl.FileSystemAccessRule("Administrators","FullControl","Allow")
    $acl.AddAccessRule($rule1)
    $acl.AddAccessRule($rule2)
    Set-Acl $EnvFile $acl

    # ── 5. WinSW service ─────────────────────────────────────────────────────
    # Download WinSW if not already present
    if (-not (Test-Path $WinswExe)) {
        Write-Log "Downloading WinSW service wrapper..."
        Invoke-WebRequest -Uri $WinswUrl -OutFile $WinswExe -UseBasicParsing -TimeoutSec 60
    }
    Write-Log "Verifying WinSW SHA256..."
    $actualSha256 = (Get-FileHash -Path $WinswExe -Algorithm SHA256).Hash
    if ($actualSha256.ToUpper() -ne $WinswSha256.ToUpper()) {
        Remove-Item $WinswExe -Force
        throw "[aspos-install] ERROR: WinSW SHA256 mismatch — expected $WinswSha256, got $actualSha256. Aborting."
    }

    # Copy service descriptor XML and patch it with actual install paths
    $srcXml = Join-Path $InstallDir "install\windows\aspos-agent.xml"
    Copy-Item $srcXml $ServiceXml -Force
    $xml = [xml](Get-Content $ServiceXml -Raw)
    $xml.service.executable = [string]$NodeBin
    $xml.service.workingdirectory = [string]$InstallDir
    $xml.service.log.logpath = [string]$LogDir
    foreach ($node in @($xml.service.SelectNodes("env"))) { $xml.service.RemoveChild($node) | Out-Null }
    $xml.Save($ServiceXml)

    # Stop and uninstall existing service before re-installing (idempotent)
    if (Get-Service -Name "AsposAgent" -ErrorAction SilentlyContinue) {
        Write-Log "Removing existing service..."
        & $WinswExe stop 2>$null  # ignore — service may already be stopped
        & $WinswExe uninstall
        if ($LASTEXITCODE -ne 0) { throw "[aspos-install] ERROR: WinSW uninstall failed (exit $LASTEXITCODE)." }
    }

    Write-Log "Installing Windows service..."
    & $WinswExe install
    if ($LASTEXITCODE -ne 0) { throw "[aspos-install] ERROR: WinSW install failed (exit $LASTEXITCODE)." }
    & $WinswExe start
    if ($LASTEXITCODE -ne 0) { throw "[aspos-install] ERROR: WinSW start failed (exit $LASTEXITCODE)." }

    # ── 6. Health check ───────────────────────────────────────────────────────
    Write-Log "Waiting for health check..."
    $retries       = 12
    $wait          = 5
    $lastErrMsg    = ""
    # Accept 200 (connected) or 503 (agent running, Reverb not yet connected).
    # Both mean the process started; Reverb may still be establishing the WebSocket.
    for ($i = 1; $i -le $retries; $i++) {
        try {
            $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
            if ($r.StatusCode -eq 200) {
                Write-Log "Health check passed. Agent connected to Reverb."
                Write-Log "Done. Manage with: AsposAgent.exe {start|stop|status}"
                return
            }
        } catch {
            # Invoke-WebRequest throws on non-2xx responses in PowerShell 5.1.
            # Check for 503 here — it means the agent is up but Reverb not yet connected.
            if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 503) {
                Write-Log "Health check passed. Agent started (Reverb connection pending)."
                Write-Log "Done. Manage with: AsposAgent.exe {start|stop|status}"
                return
            }
            $lastErrMsg = $_.Exception.Message
        }
        Write-Log "  Attempt $i/$retries -- retrying in ${wait}s..."
        Start-Sleep -Seconds $wait
    }
    throw "[aspos-install] ERROR: Health check at $HealthUrl failed after $($retries * $wait)s ($lastErrMsg). Check logs in $LogDir"
}