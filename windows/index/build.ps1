param(
    [string]$Version = "",
    [string]$OutMsi = "",
    [switch]$BuildTests
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..\..")
$BuildDir = Join-Path $ScriptDir "build"
New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null

if ([string]::IsNullOrWhiteSpace($Version)) {
    $Conf = Get-Content (Join-Path $RepoRoot "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
    $Version = $Conf.version
}
if ($Version -notmatch '^(\d+)\.(\d+)\.(\d+)') {
    throw "Invalid version format: $Version"
}
$Major = [uint32]$Matches[1]
$Minor = [uint32]$Matches[2]
$Patch = [uint32]$Matches[3]
if ($Minor -ge 1024 -or $Patch -ge 1024) {
    throw "Version components out of packed range: $Version"
}
$PackedVersion = ($Major -shl 20) -bor ($Minor -shl 10) -bor $Patch
$MsiVersion = "$Major.$Minor.$Patch"

if ([string]::IsNullOrWhiteSpace($OutMsi)) {
    $OutMsi = Join-Path $RepoRoot "src-tauri\windows-service\fixplor-ntfs-index.msi"
}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutMsi) | Out-Null

# Locate MSVC via vswhere when cl.exe is not already on PATH.
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $VsWhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $VsWhere)) {
        throw "vswhere.exe not found; cannot initialize MSVC environment"
    }
    $VsPath = & $VsWhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ([string]::IsNullOrWhiteSpace($VsPath)) {
        throw "Visual Studio C++ x64 build tools not found"
    }
    $VsDevCmd = Join-Path $VsPath "Common7\Tools\VsDevCmd.bat"
    $Dump = cmd.exe /c "`"$VsDevCmd`" -arch=x64 -host_arch=x64 >nul && set"
    foreach ($line in $Dump) {
        if ($line -match '^([^=]+)=(.*)$') {
            [System.Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], "Process")
        }
    }
}

$ServiceExe = Join-Path $BuildDir "fixplor-index-service.exe"
$CommonFlags = @(
    "/nologo", "/std:c++20", "/O2", "/MT", "/EHsc",
    "/W4", "/WX", "/GS", "/sdl", "/guard:cf", "/utf-8",
    "/DUNICODE", "/D_UNICODE", "/DFIXPLOR_SERVICE_VERSION=${PackedVersion}u"
)
$LinkFlags = @(
    "/link", "/DYNAMICBASE", "/NXCOMPAT", "/HIGHENTROPYVA", "/GUARD:CF", "/CETCOMPAT"
)

Write-Host "Building fixplor-index-service.exe (version $MsiVersion, packed $PackedVersion)..."
& cl.exe @CommonFlags `
    (Join-Path $ScriptDir "service.cpp") `
    (Join-Path $ScriptDir "volume.cpp") `
    (Join-Path $ScriptDir "visibility.cpp") `
    "/Fo$BuildDir/" `
    "/Fe:$ServiceExe" `
    @LinkFlags advapi32.lib kernel32.lib
if ($LASTEXITCODE -ne 0) { throw "MSVC build of service failed with exit code $LASTEXITCODE" }

if ($BuildTests) {
    Write-Host "Building ntfs-index-tests.exe and ntfs-service-probe.exe..."
    & cl.exe @CommonFlags `
        (Join-Path $ScriptDir "tests.cpp") `
        "/Fo$BuildDir/" `
        "/Fe:$(Join-Path $BuildDir 'ntfs-index-tests.exe')" `
        @LinkFlags kernel32.lib
    if ($LASTEXITCODE -ne 0) { throw "MSVC build of tests failed with exit code $LASTEXITCODE" }

    & cl.exe @CommonFlags `
        (Join-Path $ScriptDir "probe.cpp") `
        "/Fo$BuildDir/" `
        "/Fe:$(Join-Path $BuildDir 'ntfs-service-probe.exe')" `
        @LinkFlags advapi32.lib kernel32.lib
    if ($LASTEXITCODE -ne 0) { throw "MSVC build of probe failed with exit code $LASTEXITCODE" }
}

if (-not (Get-Command wix -ErrorAction SilentlyContinue)) {
    $ToolsPath = Join-Path $env:USERPROFILE ".dotnet\tools"
    if (Test-Path (Join-Path $ToolsPath "wix.exe")) {
        $env:PATH = "$ToolsPath;$env:PATH"
    } else {
        Write-Host "Installing WiX toolset globally..."
        & dotnet tool install --global wix --version 5.0.2
        if ($LASTEXITCODE -ne 0) { throw "Failed to install WiX toolset" }
        $env:PATH = "$ToolsPath;$env:PATH"
    }
}

Write-Host "Building MSI $OutMsi (version $MsiVersion)..."
& wix build `
    -arch x64 `
    -d "Version=$MsiVersion" `
    -d "ServiceExe=$ServiceExe" `
    (Join-Path $ScriptDir "fixplor-ntfs-index.wxs") `
    -o $OutMsi
if ($LASTEXITCODE -ne 0) { throw "WiX build failed with exit code $LASTEXITCODE" }

Write-Host "Built $OutMsi"
