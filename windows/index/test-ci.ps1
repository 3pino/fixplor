# Installs the real service on this machine and tests it, then removes it. Only for CI: needs an administrator,
# build.ps1, build-tests.ps1 and a compiled `cargo test`.
$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$BuildDir = Join-Path $PSScriptRoot "build"
$Msi = Join-Path $RepoRoot "src-tauri\windows-service\fixplor-ntfs-index.msi"
$NextMsi = Join-Path $BuildDir "next.msi"
$ProbeExe = Join-Path $BuildDir "ntfs-index-probe.exe"
$Service = "FixplorNtfsIndex"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Assert-True([bool]$Cond, [string]$Message) {
    if (-not $Cond) { throw "ASSERTION FAILED: $Message" }
}
function Probe { (& $ProbeExe @args) | ConvertFrom-Json }
function Paths($Answer) { , @($Answer.hits | ForEach-Object { $_.path }) }
function Test-Live([string]$Name) {
    Push-Location (Join-Path $RepoRoot "src-tauri")
    try {
        cargo test --locked --lib $Name -- --ignored --nocapture
        Assert-True ($LASTEXITCODE -eq 0) "Rust test $Name"
    } finally { Pop-Location }
}
function Invoke-Msi([string]$Arguments) {
    $p = Start-Process msiexec.exe -ArgumentList "$Arguments /qn /norestart /l*v `"$BuildDir\msi.log`"" -Wait -PassThru
    if ($p.ExitCode -ne 0) { Get-Content "$BuildDir\msi.log" -Tail 60 | Write-Host }
    return $p.ExitCode
}
function Wait-Ready {
    foreach ($i in 1..180) {
        $s = Probe status
        if ($s.ok -and ($s.ready -band 4) -and $s.building -eq 0) { return $s }
        Start-Sleep -Seconds 1
    }
    throw "Timed out waiting for C: (last answer: $($s | ConvertTo-Json -Compress))"
}
# Searches once. Everything in $Present must come back together, and nothing in $Absent.
function Assert-Search($Answer, [string[]]$Present, [string[]]$Absent, [string]$What) {
    Assert-True $Answer.ok "$What answered: $($Answer | ConvertTo-Json -Compress)"
    $paths = Paths $Answer
    Assert-True (($Answer.complete -band 4) -ne 0) "$What is complete"
    foreach ($p in $Present) { Assert-True ($paths -ccontains $p) "$What returns $p, got: $($paths -join ' | ')" }
    foreach ($p in $Absent) { Assert-True ($paths -notcontains $p) "$What must not return $p" }
}

$Id = [guid]::NewGuid().ToString("N").Substring(0, 8)
$Token = "fxci$Id"
$Root = "C:\fxidx-$Id"
$Sibling = "$Root-sibling"
$User = "fxci" + (Get-Random -Minimum 1000 -Maximum 9999)
$Password = "Fx!" + [guid]::NewGuid().ToString("N").Substring(0, 12) + "aA9"

try {
    Write-Host "::group::Install through the app's own code"
    Test-Live "live_1_install"
    Write-Host "::endgroup::"

    Write-Host "Registration"
    $Key = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\$Service"
    Assert-True ($Key.ImagePath.StartsWith('"C:\Program Files\')) "ImagePath is quoted: $($Key.ImagePath)"
    Assert-True ($Key.ServiceSidType -eq 1) "ServiceSidType"
    $Privileges = (@($Key.RequiredPrivileges | Where-Object { $_ }) | Sort-Object) -join ","
    Assert-True ($Privileges -eq "SeChangeNotifyPrivilege,SeImpersonatePrivilege,SeManageVolumePrivilege") "RequiredPrivileges: $Privileges"

    Write-Host "Drives"
    # The service never creates a USN journal: an NTFS drive without one is left to the app. Then give every
    # other NTFS drive a journal, so that the tests below also cover more than one drive.
    $ready = (Probe status).ready
    $expected = 0
    foreach ($v in Get-Volume | Where-Object { $_.DriveLetter -and $_.DriveType -eq 'Fixed' }) {
        $letter = "$($v.DriveLetter):"
        $bit = 1 -shl ([int][char]$v.DriveLetter - 65)
        & fsutil.exe usn queryjournal $letter | Out-Null
        $journal = $LASTEXITCODE -eq 0
        $covered = ($ready -band $bit) -ne 0
        Write-Host "  $letter $($v.FileSystemType), journal: $journal, covered: $covered"
        Assert-True ($covered -eq ($v.FileSystemType -eq 'NTFS' -and $journal)) "$letter is covered only if it is NTFS with a journal"
        if ($v.FileSystemType -ne 'NTFS') { continue }
        $expected = $expected -bor $bit
        if (-not $journal) {
            & fsutil.exe usn createjournal m=33554432 a=4194304 $letter
            Assert-True ($LASTEXITCODE -eq 0) "create a journal on $letter"
        }
    }
    Restart-Service $Service
    $ready = (Wait-Ready).ready
    Assert-True ($ready -eq $expected) "every NTFS drive is covered (ready: $ready, expected: $expected)"

    Write-Host "Search as administrator"
    New-Item -ItemType Directory -Force "$Root\public", "$Root\secret", "$Root\node_modules", $Sibling | Out-Null
    $A = "$Root\public\$Token a.txt"; $B = "$Root\public\$Token much longer name.txt"; $C = "$Sibling\$Token.txt"
    $Secret = "$Root\secret\$Token secret.txt"; $Ignored = "$Root\node_modules\$Token.txt"; $Hidden = "$Root\public\$Token hidden.txt"
    $Dot = "$Root\public\.$Token.txt"; $Cloud = "$Root\public\$Token cloud.txt"; $Link = "$Root\public\$Token link.txt"
    foreach ($f in $A, $B, $C, $Secret, $Ignored, $Hidden, $Dot, $Cloud, $Link) { Set-Content -LiteralPath $f "x" }
    (Get-Item -LiteralPath $Hidden).Attributes = "Hidden"
    cmd.exe /c "mklink /J `"$Root\junction`" `"$Root\public`"" | Out-Null
    Assert-True (Probe mark plain $Cloud).ok "mark a reparse point that is not a link"
    Assert-True (Probe mark surrogate $Link).ok "mark a reparse point that stands for another place"
    # One search right after the change: no waiting, every folder below C:\ and every file of a folder.
    $r = Probe all $Token --ignore node_modules
    Assert-Search $r @($A, $B, $C, $Secret, $Cloud) @($Ignored, $Hidden, $Dot, $Link, "$Root\junction\$Token a.txt") "administrator"
    Write-Host "  $($r.hits.Count) hits in $($r.ms) ms"
    Assert-Search (Probe folders "fxidx-$Id") @($Root, $Sibling, "$Root\public", "$Root\secret") @("$Root\junction") "folders"

    Write-Host "Changes"
    Rename-Item -LiteralPath $A "$Token renamed.txt"
    $A2 = "$Root\public\$Token renamed.txt"
    Assert-Search (Probe all $Token) @($A2, $B) @($A) "after a rename"
    # One of two names of a file goes away. The other must stay, whichever the index had.
    New-Item -ItemType HardLink -Path "$Root\public\$Token hard.txt" -Target $B | Out-Null
    Assert-Search (Probe all $Token) @() @() "with two names"
    Remove-Item -LiteralPath $B
    Assert-Search (Probe all $Token) @("$Root\public\$Token hard.txt") @($B) "after removing the first name"
    New-Item -ItemType HardLink -Path $B -Target "$Root\public\$Token hard.txt" | Out-Null
    Remove-Item -LiteralPath $B
    Assert-Search (Probe all $Token) @("$Root\public\$Token hard.txt") @($B) "after removing the second name"
    Rename-Item -LiteralPath $Sibling "fxidx-$Id-moved"
    $Sibling = "$Root-moved"; $C = "$Sibling\$Token.txt"
    Assert-Search (Probe all $Token) @($C) @("$Root-sibling\$Token.txt") "after renaming a folder"

    Write-Host "Search as an ordinary user"
    New-LocalUser -Name $User -Password (ConvertTo-SecureString $Password -AsPlainText -Force) | Out-Null
    Add-LocalGroupMember -Group "Users" -Member $User
    New-Item -ItemType Directory -Force "$Root\bin", "$Root\out" | Out-Null
    Copy-Item $ProbeExe "$Root\bin\probe.exe"
    & icacls.exe $Root /grant "${User}:(OI)(CI)RX" | Out-Null
    & icacls.exe "$Root\out" /grant "${User}:(OI)(CI)M" | Out-Null
    & icacls.exe "$Root\secret" /inheritance:r /grant "SYSTEM:(OI)(CI)F" /grant "Administrators:(OI)(CI)F" | Out-Null
    $Credential = New-Object System.Management.Automation.PSCredential($User, (ConvertTo-SecureString $Password -AsPlainText -Force))
    function Probe-AsUser([string]$Arguments) {
        $p = Start-Process cmd.exe -ArgumentList "/c `"`"$Root\bin\probe.exe`" $Arguments > `"$Root\out\answer.json`"`"" `
            -Credential $Credential -WorkingDirectory "$Root\out" -Wait -PassThru -WindowStyle Hidden
        Assert-True ($p.ExitCode -eq 0) "probe $Arguments as a user: $($p.ExitCode)"
        return Get-Content "$Root\out\answer.json" -Raw -Encoding utf8 | ConvertFrom-Json
    }
    Assert-Search (Probe-AsUser "all $Token") @($A2, $C) @($Secret) "user"
    Assert-Search (Probe-AsUser "folders fxidx-$Id") @($Root, $Sibling, "$Root\secret") @() "user, folders" # the folder itself is listed by its parent
    Assert-Search (Probe all $Token) @($A2, $C, $Secret) @() "administrator again"
    $profileFile = Join-Path $env:USERPROFILE "$Token profile.txt"
    Set-Content -LiteralPath $profileFile "x"
    Assert-Search (Probe all $Token) @($profileFile) @() "own profile"
    Assert-Search (Probe-AsUser "all $Token") @($A2) @($profileFile) "someone else's profile"
    Remove-Item -LiteralPath $profileFile
    $r = Probe-AsUser "rights"
    Assert-True ($r.writeDac -eq 5 -and $r.writeOwner -eq 5 -and $r.all -eq 5 -and $r.createInstance -eq 5) "access denied (5) for every other right: $($r | ConvertTo-Json -Compress)"
    $p = Start-Process sc.exe -ArgumentList "stop $Service" -Credential $Credential -WorkingDirectory "$Root\out" -Wait -PassThru -WindowStyle Hidden
    Assert-True ($p.ExitCode -eq 5) "a user cannot stop the service ($($p.ExitCode))"

    Write-Host "Clients that do not answer"
    Assert-True (Probe malformed).rejected "malformed request"
    $hold = Start-Process $ProbeExe -ArgumentList "hold 20000" -PassThru -WindowStyle Hidden
    Start-Sleep -Milliseconds 300
    $r = Probe all $Token
    Assert-Search $r @($A2) @() "while every pipe was held"
    Write-Host "  answered $($r.ms) ms after connecting to a held pipe"
    Stop-Process -Id $hold.Id

    Write-Host "Idle"
    # Nobody asks: the service must not wake up at all.
    $process = Get-Process -Name "fixplor-index-service"
    Start-Sleep -Seconds 3
    $switches = { (Get-CimInstance Win32_PerfRawData_PerfProc_Thread -Filter "IDProcess=$($process.Id)" | Measure-Object ContextSwitchesPersec -Sum).Sum }
    $before = & $switches
    $cpu = (Get-Process -Id $process.Id).TotalProcessorTime.TotalMilliseconds
    Start-Sleep -Seconds 20
    $woke = (& $switches) - $before
    $cpu = (Get-Process -Id $process.Id).TotalProcessorTime.TotalMilliseconds - $cpu
    $process = Get-Process -Id $process.Id
    Write-Host "  context switches in 20 s: $woke, CPU: $cpu ms, private memory: $([math]::Round($process.PrivateMemorySize64 / 1MB, 1)) MB"
    Assert-True ($before -gt 0) "context switches are counted ($before)"
    Assert-True ($woke -lt 20) "idle service woke up $woke times"

    Write-Host "Search time on this machine"
    foreach ($word in "a", "microsoft", "請求書", "dll", $Token) {
        $times = foreach ($i in 1..5) { $r = Probe all $word; $r.ms }
        Write-Host "  '$word': $($r.hits.Count) hits, complete=$($r.complete), ms: $($times -join ', ')"
    }

    Write-Host "::group::The app with the service"
    Test-Live "live_2_jump_uses_the_service"
    Test-Live "live_3_startup_does_not_crawl_covered_drives"
    Write-Host "::endgroup::"

    Write-Host "Stopping with silent clients connected"
    $hold = Start-Process $ProbeExe -ArgumentList "hold 20000" -PassThru -WindowStyle Hidden
    Start-Sleep -Milliseconds 200
    $time = Measure-Command { Stop-Service $Service }
    Stop-Process -Id $hold.Id
    Write-Host "  stopped in $([int]$time.TotalMilliseconds) ms"
    Assert-True ($time.TotalSeconds -lt 3) "stops at once"
    Start-Service $Service
    Wait-Ready | Out-Null

    Write-Host "::group::The app when the service stops"
    Test-Live "live_4_falls_back_when_the_service_stops"
    Write-Host "::endgroup::"

    Write-Host "Update and downgrade"
    & (Join-Path $PSScriptRoot "build.ps1") -Revision 999 -OutMsi $NextMsi
    Assert-True ((Invoke-Msi "/i `"$NextMsi`"") -eq 0) "update"
    Wait-Ready | Out-Null
    Assert-True ((Invoke-Msi "/i `"$Msi`"") -ne 0) "an older service does not replace a newer one"
    Assert-Search (Probe all $Token) @($A2) @() "after the update"

    Write-Host "NSIS hooks"
    & (Join-Path $PSScriptRoot "test-hooks.ps1")

    Write-Host "Removal"
    Assert-True ((Invoke-Msi "/x `"$NextMsi`"") -eq 0) "uninstall"
    Assert-True (-not (Get-Service $Service -ErrorAction SilentlyContinue)) "service is gone"
    Assert-True (-not (Test-Path "C:\Program Files\Fixplor")) "files are gone"
    Assert-True (-not (Test-Path "HKLM:\SYSTEM\CurrentControlSet\Services\$Service")) "registry key is gone"
    Write-Host "NTFS index service tests passed"
}
finally {
    foreach ($m in $NextMsi, $Msi) {
        if ((Get-Service $Service -ErrorAction SilentlyContinue) -and (Test-Path $m)) { Invoke-Msi "/x `"$m`"" | Out-Null }
    }
    Remove-LocalUser -Name $User -ErrorAction SilentlyContinue
    if (Test-Path "$Root\junction") { cmd.exe /c "rmdir `"$Root\junction`"" }
    Remove-Item -LiteralPath $Root, $Sibling -Recurse -Force -ErrorAction SilentlyContinue
}
