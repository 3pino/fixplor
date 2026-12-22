# Builds and runs the index unit tests, and builds the tools test-ci.ps1 uses.
$ErrorActionPreference = "Stop"
$BuildDir = Join-Path $PSScriptRoot "build"
New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null
. (Join-Path $PSScriptRoot "msvc.ps1")
foreach ($Name in "tests", "bench", "probe") {
    & cl.exe /nologo /std:c++20 /O2 /MT /EHsc /W4 /WX /utf-8 /DUNICODE /D_UNICODE (Join-Path $PSScriptRoot "$Name.cpp") `
        "/Fo$BuildDir\" "/Fe:$BuildDir\ntfs-index-$Name.exe" /link advapi32.lib
    if ($LASTEXITCODE -ne 0) { throw "Building $Name failed ($LASTEXITCODE)" }
}
& "$BuildDir\ntfs-index-tests.exe"
if ($LASTEXITCODE -ne 0) { throw "Unit tests failed" }
