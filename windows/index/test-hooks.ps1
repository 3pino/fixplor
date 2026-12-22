# Tests src-tauri/windows/hooks.nsh with a small installer. The service must be installed (test-ci.ps1 calls this).
# Where the real hook would ask, this one writes a file instead.
$ErrorActionPreference = "Stop"
$MakeNsis = "${env:ProgramFiles(x86)}\NSIS\makensis.exe"
$Hooks = (Resolve-Path (Join-Path $PSScriptRoot "..\..\src-tauri\windows\hooks.nsh")).Path
$Work = Join-Path $PSScriptRoot "build\hooks"
$Dir = Join-Path $Work "app"
$Asked = Join-Path $Work "asked.txt"
Remove-Item $Work -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $Work | Out-Null

function Build([string]$Name, [string]$Question) {
    # The variables and the way options are read are those of Tauri's installer.nsi.
    @"
Unicode true
RequestExecutionLevel user
Name "$Name"
OutFile "$Work\$Name.exe"
InstallDir "$Dir"
!include LogicLib.nsh
!include FileFunc.nsh
!include "$Hooks"
Var UpdateMode
Var PassiveMode
$Question
Function un.onInit
  `${GetOptions} `$CMDLINE "/P" `$PassiveMode
  `${IfNot} `${Errors}
    StrCpy `$PassiveMode 1
  `${EndIf}
  `${GetOptions} `$CMDLINE "/UPDATE" `$UpdateMode
  `${IfNot} `${Errors}
    StrCpy `$UpdateMode 1
  `${EndIf}
FunctionEnd
Page instfiles
UninstPage instfiles
Section
  SetOutPath "`$INSTDIR"
  WriteUninstaller "`$INSTDIR\uninstall.exe"
SectionEnd
Section Uninstall
  SetAutoClose true
  Delete "`$INSTDIR\uninstall.exe"
  !insertmacro NSIS_HOOK_POSTUNINSTALL
SectionEnd
"@ | Set-Content "$Work\$Name.nsi" -Encoding utf8BOM
    & $MakeNsis /V2 /WX "$Work\$Name.nsi"
    if ($LASTEXITCODE -ne 0) { throw "makensis $Name failed ($LASTEXITCODE)" }
}
# As it is: only that it compiles without warnings.
Build "plain" ""
# MessageBox is an instruction, so the question is replaced in a copy of the hook.
$text = Get-Content $Hooks -Raw -Encoding utf8
if (([regex]::Matches($text, '(?m)^\s*MessageBox .*$')).Count -ne 1) { throw "hooks.nsh must ask exactly once" }
$text = $text -replace '(?m)^\s*MessageBox .*$', "      FileOpen `$R8 `"$Asked`" w`r`n      FileWrite `$R8 `$R9`r`n      FileClose `$R8" -replace '(?m)^\s*ExecWait .*$', ''
$Hooks = "$Work\hooks-recorded.nsh"
Set-Content $Hooks $text -Encoding utf8BOM
Build "recorded" ""

function Uninstall([string]$Options, [bool]$Expected, [string]$What) {
    Remove-Item $Asked -ErrorAction SilentlyContinue
    Start-Process "$Work\recorded.exe" -ArgumentList "/S" -Wait
    Start-Process "$Dir\uninstall.exe" -ArgumentList $Options -Wait
    foreach ($i in 1..50) { if (-not (Test-Path "$Dir\uninstall.exe")) { break }; Start-Sleep -Milliseconds 200 }
    Start-Sleep -Milliseconds 1000
    $asks = Test-Path $Asked
    if ($asks -ne $Expected) { throw "NSIS hook: $What (asked: $asks)" }
    if ($asks -and (Get-Content $Asked -Raw) -notmatch '^\{[0-9A-F-]{36}\}$') { throw "NSIS hook: product code is '$(Get-Content $Asked -Raw)'" }
    if (-not (Get-Service FixplorNtfsIndex -ErrorAction SilentlyContinue)) { throw "NSIS hook: $What removed the service" }
    Write-Host "  $What - ok"
}
Uninstall " " $true "an ordinary uninstall asks"
Uninstall "/S" $false "a silent uninstall keeps the service"
Uninstall "/P" $false "a passive uninstall keeps the service"
Uninstall "/UPDATE" $false "an update keeps the service"
Uninstall "_?=$Dir" $false "a new installer removing the old version keeps the service"
