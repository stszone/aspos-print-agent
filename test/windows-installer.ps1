$ErrorActionPreference = 'Stop'
# Exercise the same loading path as the dashboard command on Windows PowerShell 5.1.
Invoke-Expression (Get-Content install/windows/install.ps1 -Raw)
$root = Join-Path $env:RUNNER_TEMP ('aspos-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $root | Out-Null
try {
    $archive = (Get-ChildItem dist-test/aspos-agent-*.tar.gz).FullName
    $hash = (Get-FileHash $archive -Algorithm SHA256).Hash
    $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
    $extracted = Join-Path $root 'package'
    $target = Join-Path $root 'agent'
    New-Item -ItemType Directory $target | Out-Null
    foreach ($name in @('.git', 'logs', 'versions', 'src')) { New-Item -ItemType Directory (Join-Path $target $name) | Out-Null }
    foreach ($name in @('.env', 'agent-buffer.db', 'agent-history.db', 'current.json', 'update-state.json', 'AsposAgent.exe', 'logs\agent.log', 'versions\marker', 'src\old.js')) {
        Set-Content -LiteralPath (Join-Path $target $name) -Value 'preserved'
    }
    try { Expand-AsposPackage -Archive $archive -Destination $extracted -Version $version -Sha256 ('0' * 64); throw 'Expected hash rejection' }
    catch { if ($_.Exception.Message -notmatch 'SHA256 mismatch') { throw } }
    if (-not (Test-Path (Join-Path $target 'src\old.js'))) { throw 'Hash failure changed the installation' }
    Expand-AsposPackage -Archive $archive -Destination $extracted -Version $version -Sha256 $hash
    # A locked package file forces a partial copy after the old files were moved.
    $lock = [IO.File]::Open((Join-Path $extracted 'src\index.js'), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    try {
        try { Install-AsposPackageFiles -PackageDir $extracted -InstallDir $target; throw 'Expected copy failure' }
        catch { if ($_.Exception.Message -eq 'Expected copy failure') { throw } }
    } finally { $lock.Dispose() }
    if (-not (Test-Path (Join-Path $target 'src\old.js')) -or -not (Test-Path (Join-Path $target '.git'))) { throw 'Failed replacement did not restore old files' }
    Install-AsposPackageFiles -PackageDir $extracted -InstallDir $target
    if (Test-Path (Join-Path $target '.git')) { throw 'Old metadata remains' }
    if (Test-Path (Join-Path $target 'src\old.js')) { throw 'Old source remains' }
    foreach ($name in @('.env', 'agent-buffer.db', 'agent-history.db', 'current.json', 'update-state.json', 'AsposAgent.exe', 'logs\agent.log', 'versions\marker')) {
        if ((Get-Content -LiteralPath (Join-Path $target $name) -Raw).Trim() -ne 'preserved') { throw "Changed local file: $name" }
    }
    foreach ($name in @('src\index.js', 'node_modules', 'install\windows\aspos-agent.xml')) {
        if (-not (Test-Path (Join-Path $target $name))) { throw "Missing release file: $name" }
    }
} finally { Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue }
