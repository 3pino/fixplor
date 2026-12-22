# Puts cl.exe on PATH when it is not there yet. Dot-source this file.
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $VsWhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $VsWhere)) { throw "Visual Studio Build Tools (C++ x64) are required" }
    $VsPath = & $VsWhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ([string]::IsNullOrWhiteSpace($VsPath)) { throw "Visual Studio Build Tools (C++ x64) are required" }
    foreach ($line in (cmd.exe /c "`"$VsPath\Common7\Tools\VsDevCmd.bat`" -arch=x64 -host_arch=x64 >nul && set")) {
        if ($line -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], "Process") }
    }
}
