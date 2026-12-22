# Builds the NTFS index service and its MSI: src-tauri/windows-service/fixplor-ntfs-index.msi
# The app's build puts the SHA-256 of this MSI into the app, so run this before `tauri build`.
param(
    [int]$Revision = 0, # only for the upgrade test
    [string]$OutMsi = ""
)
$ErrorActionPreference = "Stop"
$BuildDir = Join-Path $PSScriptRoot "build"
if (-not $OutMsi) { $OutMsi = Join-Path $PSScriptRoot "..\..\src-tauri\windows-service\fixplor-ntfs-index.msi" }
New-Item -ItemType Directory -Force -Path $BuildDir, (Split-Path -Parent $OutMsi) | Out-Null
if (-not $Revision) {
    # The last line of revisions.txt. scripts/ntfs-service-revision.mjs keeps it in step with the sources.
    $Revision = [int]((Get-Content (Join-Path $PSScriptRoot "revisions.txt") | Where-Object { $_ -match '^\d+ ' } | Select-Object -Last 1) -split ' ')[0]
}

. (Join-Path $PSScriptRoot "msvc.ps1")
$ServiceExe = Join-Path $BuildDir "fixplor-index-service.exe"
$Sources = "service.cpp", "catalog.cpp", "access.cpp" | ForEach-Object { Join-Path $PSScriptRoot $_ }
& cl.exe /nologo /std:c++20 /O2 /MT /EHsc /W4 /WX /GS /sdl /guard:cf /utf-8 /DUNICODE /D_UNICODE @Sources "/Fo$BuildDir\" "/Fe:$ServiceExe" `
    /link /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /CETCOMPAT advapi32.lib
if ($LASTEXITCODE -ne 0) { throw "Building the service failed ($LASTEXITCODE)" }

if (-not (Get-Command wix -ErrorAction SilentlyContinue)) {
    $Tools = Join-Path $env:USERPROFILE ".dotnet\tools"
    if (-not (Test-Path (Join-Path $Tools "wix.exe"))) {
        & dotnet tool install --global wix --version 5.0.2
        if ($LASTEXITCODE -ne 0) { throw "Installing WiX failed ($LASTEXITCODE)" }
    }
    $env:PATH = "$Tools;$env:PATH"
}
& wix build -arch x64 -d "Version=1.0.$Revision" -d "ServiceExe=$ServiceExe" (Join-Path $PSScriptRoot "fixplor-ntfs-index.wxs") -o $OutMsi
if ($LASTEXITCODE -ne 0) { throw "Building the MSI failed ($LASTEXITCODE)" }
Write-Host "Built $OutMsi (revision $Revision)"
