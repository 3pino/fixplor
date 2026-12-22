$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..\..")
$BuildDir = Join-Path $ScriptDir "build"
$MsiV1 = Join-Path $RepoRoot "src-tauri\windows-service\fixplor-ntfs-index.msi"
$MsiV2 = Join-Path $BuildDir "fixplor-ntfs-index-upgrade.msi"
$TestsExe = Join-Path $BuildDir "ntfs-index-tests.exe"
$ProbeExe = Join-Path $BuildDir "ntfs-service-probe.exe"

function Pack-Version([string]$Ver) {
    if ($Ver -notmatch '^(\d+)\.(\d+)\.(\d+)') { throw "Bad version: $Ver" }
    return (([uint32]$Matches[1]) -shl 20) -bor (([uint32]$Matches[2]) -shl 10) -bor ([uint32]$Matches[3])
}

function Assert-True([bool]$Cond, [string]$Message) {
    if (-not $Cond) { throw "ASSERTION FAILED: $Message" }
}

function Wait-Ready([string]$DriveLetter) {
    $Bit = 1 -shl ([int][char]$DriveLetter - [int][char]'A')
    for ($i = 0; $i -lt 60; $i++) {
        $raw = & $ProbeExe status
        if ($LASTEXITCODE -eq 0) {
            $res = $raw | ConvertFrom-Json
            if ($res.ok -and (($res.ready -band $Bit) -ne 0)) {
                return $res
            }
        }
        Start-Sleep -Seconds 1
    }
    throw "Timed out waiting for drive ${DriveLetter}: to become ready in FixplorNtfsIndex"
}

function Wait-Search([string]$Word, [string]$MatchPath, [bool]$ExpectPresent, [string]$DirsOnly = "0") {
    for ($i = 0; $i -lt 30; $i++) {
        $raw = & $ProbeExe search $DirsOnly $Word
        if ($LASTEXITCODE -eq 0) {
            $res = $raw | ConvertFrom-Json
            $found = @($res.hits | Where-Object { $_.path -ieq $MatchPath }).Count -gt 0
            if ($found -eq $ExpectPresent) { return }
        }
        Start-Sleep -Milliseconds 500
    }
    throw "Timed out waiting for search('$Word') present=$ExpectPresent for $MatchPath"
}

Write-Host "1. Running C++ unit tests..."
& $TestsExe
if ($LASTEXITCODE -ne 0) { throw "Unit tests failed" }

$Conf = Get-Content (Join-Path $RepoRoot "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
$BaseVersion = $Conf.version
if ($BaseVersion -notmatch '^(\d+)\.(\d+)\.(\d+)') { throw "Invalid base version" }
$UpgradeVersion = "$($Matches[1]).$($Matches[2]).$([int]$Matches[3] + 1)"

$TestDrive = "C"
$TempRoot = Join-Path "C:\" ("fxidx-ci-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$SiblingRoot = "$TempRoot-sibling"
$PublicDir = Join-Path $TempRoot "public"
$SecretDir = Join-Path $TempRoot "secret"
$IgnoredDir = Join-Path $TempRoot "node_modules"
$JunctionDir = Join-Path $TempRoot "junction"
$TestUser = "fxci" + (Get-Random -Minimum 1000 -Maximum 9999)
$TestPassPlain = "Fx!" + [guid]::NewGuid().ToString("N").Substring(0, 12) + "aA9"
$TestPass = ConvertTo-SecureString $TestPassPlain -AsPlainText -Force
$CreatedUser = $false
$Installed = $false

try {
    Write-Host "2. Installing MSI ($BaseVersion)..."
    $p = Start-Process msiexec.exe -ArgumentList "/i `"$MsiV1`" /qn /norestart /l*v `"$BuildDir\install-v1.log`"" -Wait -PassThru
    Assert-True ($p.ExitCode -eq 0) "MSI install exit code was $($p.ExitCode)"
    $Installed = $true

    Write-Host "3. Verifying SCM registration, quoted ImagePath, SID type, and minimal privileges..."
    $SvcKey = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\FixplorNtfsIndex"
    Assert-True ($SvcKey.ImagePath.StartsWith('"') -or $SvcKey.ImagePath.Contains('Program Files')) "ImagePath exists: $($SvcKey.ImagePath)"
    Assert-True ($SvcKey.ImagePath.Trim().StartsWith('"')) "ImagePath must be quoted: $($SvcKey.ImagePath)"
    Assert-True ($SvcKey.ServiceSidType -eq 1) "ServiceSidType must be 1 (got $($SvcKey.ServiceSidType))"
    $Privs = @($SvcKey.RequiredPrivileges | Where-Object { $_ }) | Sort-Object
    $ExpectedPrivs = @("SeChangeNotifyPrivilege", "SeImpersonatePrivilege", "SeManageVolumePrivilege") | Sort-Object
    Assert-True ((($Privs -join ",") -eq ($ExpectedPrivs -join ","))) "RequiredPrivileges mismatch: $($Privs -join ',')"

    $status = Wait-Ready $TestDrive
    Assert-True ($status.version -eq (Pack-Version $BaseVersion)) "Unexpected service version: $($status.version)"
    Write-Host "   Service ready on drive ${TestDrive}: (pid=$($status.pid), version=$($status.version))"

    Write-Host "4. Testing live MFT, USN create/rename/delete, ignore, hidden, junction, and bad packet..."
    New-Item -ItemType Directory -Force -Path $PublicDir, $SecretDir, $IgnoredDir | Out-Null
    $Token = "fxci" + [guid]::NewGuid().ToString("N").Substring(0, 10)
    $PubFile = Join-Path $PublicDir "${Token}_pub.txt"
    $RenamedFile = Join-Path $PublicDir "${Token}_moved.txt"
    $HiddenFile = Join-Path $PublicDir "${Token}_hid.txt"
    $DotFile = Join-Path $PublicDir ".${Token}_dot.txt"
    $IgnFile = Join-Path $IgnoredDir "${Token}_ign.txt"
    $SecFile = Join-Path $SecretDir "${Token}_sec.txt"
    Set-Content -Path $PubFile -Value "public"
    Set-Content -Path $HiddenFile -Value "hidden"
    (Get-Item $HiddenFile).Attributes = 'Hidden'
    Set-Content -Path $DotFile -Value "dot"
    Set-Content -Path $IgnFile -Value "ignored"
    Set-Content -Path $SecFile -Value "secret"
    cmd.exe /c "mklink /J `"$JunctionDir`" `"$PublicDir`"" | Out-Null

    Wait-Search $Token $PubFile $true
    # Rename reflected via USN journal
    Rename-Item -Path $PubFile -NewName "${Token}_moved.txt"
    Wait-Search $Token $RenamedFile $true
    Wait-Search $Token $PubFile $false

    # Hidden, dot-file, junction, and ignored paths must not appear
    $raw = & $ProbeExe search 0 $Token --ignore "node_modules"
    Assert-True ($LASTEXITCODE -eq 0) "probe search failed"
    $res = $raw | ConvertFrom-Json
    $paths = @($res.hits | ForEach-Object { $_.path.ToLowerInvariant() })
    Assert-True ($paths -contains $RenamedFile.ToLowerInvariant()) "renamed file present"
    Assert-True ($paths -notcontains $HiddenFile.ToLowerInvariant()) "hidden file excluded"
    Assert-True ($paths -notcontains $DotFile.ToLowerInvariant()) "dot file excluded"
    Assert-True ($paths -notcontains $IgnFile.ToLowerInvariant()) "ignored file excluded"
    Assert-True (($paths | Where-Object { $_ -like "*junction*" }).Count -eq 0) "junction excluded"

    # 1 回の検索で、同じ親の下の全部が返ること（ドライブ直下の別フォルダ 2 つ・同じフォルダのファイル 2 つ）。
    New-Item -ItemType Directory -Force -Path $SiblingRoot | Out-Null
    $SiblingFile = Join-Path $SiblingRoot "${Token}_sibling.txt"
    $SecondFile = Join-Path $PublicDir "${Token}_second.txt"
    Set-Content -Path $SiblingFile -Value "sibling root"
    Set-Content -Path $SecondFile -Value "same folder"
    $Expected = @($RenamedFile, $SecondFile, $SiblingFile, $SecFile) | ForEach-Object { $_.ToLowerInvariant() }
    $missing = $Expected
    for ($i = 0; $i -lt 20 -and $missing.Count -gt 0; $i++) {
        Start-Sleep -Milliseconds 500
        $res = (& $ProbeExe search 0 $Token) | ConvertFrom-Json
        $paths = @($res.hits | ForEach-Object { $_.path.ToLowerInvariant() })
        $missing = @($Expected | Where-Object { $paths -notcontains $_ })
    }
    Assert-True ($missing.Count -eq 0) "one search must return every sibling. missing: $($missing -join ', ') / returned: $($paths -join ', ')"

    # Malformed request rejected cleanly
    $badRaw = & $ProbeExe bad
    Assert-True ($LASTEXITCODE -eq 0 -and (($badRaw | ConvertFrom-Json).rejected)) "bad packet rejected"

    # Delete reflected via USN journal
    Remove-Item -Path $RenamedFile -Force
    Wait-Search $Token $RenamedFile $false
    Set-Content -Path $PubFile -Value "public-again"
    Wait-Search $Token $PubFile $true

    Write-Host "5. Testing standard (non-admin) user pipe ACL and MFT visibility isolation..."
    New-LocalUser -Name $TestUser -Password $TestPass -AccountNeverExpires -PasswordNeverExpires | Out-Null
    Add-LocalGroupMember -Group "Users" -Member $TestUser
    $CreatedUser = $true

    # Allow test user to run probe from a readable folder, read PublicDir, deny SecretDir.
    $ProbeDir = Join-Path $TempRoot "bin"
    New-Item -ItemType Directory -Force -Path $ProbeDir | Out-Null
    $UserProbe = Join-Path $ProbeDir "probe.exe"
    $UserOut = Join-Path $PublicDir "out.json"
    $UserRightsOut = Join-Path $PublicDir "rights.json"
    Copy-Item $ProbeExe $UserProbe
    & icacls.exe $TempRoot /grant "${TestUser}:(OI)(CI)RX" | Out-Null
    & icacls.exe $PublicDir /grant "${TestUser}:(OI)(CI)M" | Out-Null
    & icacls.exe $SecretDir /inheritance:r /grant "SYSTEM:(OI)(CI)F" /grant "Administrators:(OI)(CI)F" /deny "${TestUser}:(OI)(CI)F" | Out-Null

    $Cred = New-Object System.Management.Automation.PSCredential($TestUser, $TestPass)
    $sp = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c `"`"$UserProbe`" search 0 $Token > `"$UserOut`"`"" `
        -Credential $Cred -WorkingDirectory $PublicDir -Wait -PassThru -WindowStyle Hidden
    Assert-True ($sp.ExitCode -eq 0) "non-admin probe exited with $($sp.ExitCode)"
    $userRes = Get-Content $UserOut -Raw | ConvertFrom-Json
    Assert-True ($userRes.ok) "non-admin probe succeeded"
    $userPaths = @($userRes.hits | ForEach-Object { $_.path.ToLowerInvariant() })
    Assert-True ($userPaths -contains $PubFile.ToLowerInvariant()) "non-admin sees public file"
    Assert-True ($userPaths -notcontains $SecFile.ToLowerInvariant()) "non-admin MUST NOT see denied file"

    $spRights = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c `"`"$UserProbe`" rights > `"$UserRightsOut`"`"" `
        -Credential $Cred -WorkingDirectory $PublicDir -Wait -PassThru -WindowStyle Hidden
    $rightsText = if (Test-Path $UserRightsOut) { (Get-Content $UserRightsOut -Raw).Trim() } else { "<missing>" }
    Write-Host "   non-admin rights probe (exit=$($spRights.ExitCode)): $rightsText"
    Assert-True ($spRights.ExitCode -eq 0) "non-admin rights probe exited with $($spRights.ExitCode): $rightsText"
    $rights = $rightsText | ConvertFrom-Json
    Assert-True ($rights.blockedWriteDac -and $rights.blockedWriteOwner -and $rights.blockedGenericAll -and $rights.blockedServerPipe) "non-admin forbidden pipe rights denied: $rightsText"

    $spStop = Start-Process -FilePath "sc.exe" -ArgumentList "stop FixplorNtfsIndex" `
        -Credential $Cred -WorkingDirectory $PublicDir -Wait -PassThru -WindowStyle Hidden
    Assert-True ($spStop.ExitCode -ne 0) "non-admin must not be able to stop FixplorNtfsIndex (exit=$($spStop.ExitCode))"
    Write-Host "   non-admin sc stop denied (exit=$($spStop.ExitCode))"

    Write-Host "6. Testing MSI upgrade ($BaseVersion -> $UpgradeVersion)..."
    & (Join-Path $ScriptDir "build.ps1") -Version $UpgradeVersion -OutMsi $MsiV2
    $pUp = Start-Process msiexec.exe -ArgumentList "/i `"$MsiV2`" /qn /norestart /l*v `"$BuildDir\upgrade-v2.log`"" -Wait -PassThru
    Assert-True ($pUp.ExitCode -eq 0) "MSI upgrade exit code was $($pUp.ExitCode)"
    $statusV2 = Wait-Ready $TestDrive
    Assert-True ($statusV2.version -eq (Pack-Version $UpgradeVersion)) "Upgraded service version mismatch: $($statusV2.version)"

    Write-Host "7. Testing MSI uninstall leaves nothing behind..."
    $pUn = Start-Process msiexec.exe -ArgumentList "/x `"$MsiV2`" /qn /norestart /l*v `"$BuildDir\uninstall.log`"" -Wait -PassThru
    Assert-True ($pUn.ExitCode -eq 0) "MSI uninstall exit code was $($pUn.ExitCode)"
    $Installed = $false
    Assert-True (-not (Get-Service -Name "FixplorNtfsIndex" -ErrorAction SilentlyContinue)) "Service still present after uninstall"
    Assert-True (-not (Test-Path "C:\Program Files\Fixplor\IndexService\fixplor-index-service.exe")) "Service binary still present after uninstall"
    Assert-True (-not (Test-Path "HKLM:\SYSTEM\CurrentControlSet\Services\FixplorNtfsIndex")) "Service registry key still present after uninstall"

    Write-Host "All Windows NTFS service integration tests passed!"
}
finally {
    if ($Installed) {
        if (Test-Path $MsiV2) { Start-Process msiexec.exe -ArgumentList "/x `"$MsiV2`" /qn /norestart" -Wait | Out-Null }
        if (Test-Path $MsiV1) { Start-Process msiexec.exe -ArgumentList "/x `"$MsiV1`" /qn /norestart" -Wait | Out-Null }
    }
    if ($CreatedUser) {
        Remove-LocalUser -Name $TestUser -ErrorAction SilentlyContinue
    }
    if (Test-Path $JunctionDir) {
        cmd.exe /c "rmdir `"$JunctionDir`"" | Out-Null
    }
    if (Test-Path $SiblingRoot) {
        Remove-Item -Path $SiblingRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path $TempRoot) {
        Remove-Item -Path $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
