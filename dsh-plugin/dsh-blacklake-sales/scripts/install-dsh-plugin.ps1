param(
    [switch]$Uninstall,
    [switch]$RestartDesktop,
    [switch]$SkipSkillSync,
    [string]$SkillSrc = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$MjsScript = Join-Path $ScriptDir "install-dsh-plugin.mjs"

# Prefer OS-verified KnownFolder absolute `node.exe` install paths before PATH (reject env-spoofed ProgramFiles & CWD/TEMP hijacks, RT14-08/RT15-06)
$NodeArgs = @($MjsScript)
if ($Uninstall) { $NodeArgs += "--uninstall" }
if ($RestartDesktop) { $NodeArgs += "--restart-desktop" }
if ($SkipSkillSync) { $NodeArgs += "--skip-skill-sync" }
if ($SkillSrc) { $NodeArgs += @("--skill-src", $SkillSrc) }

$OsPF = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
$OsPF86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
$OsLocalApp = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$OsUserProf = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
$TmpDir = ([System.IO.Path]::GetTempPath()).TrimEnd("\").ToLowerInvariant()
$TmpPfx = $TmpDir + "\"

$SafeNodeExe = ""
foreach ($nc in @(
    $(if ($OsPF) { Join-Path $OsPF "nodejs\node.exe" }),
    $(if ($OsPF86) { Join-Path $OsPF86 "nodejs\node.exe" }),
    $(if ($OsLocalApp) { Join-Path $OsLocalApp "Programs\nodejs\node.exe" }),
    $(if ($OsUserProf) { Join-Path $OsUserProf ".dsh\runtime\node\node.exe" })
)) {
    if ($nc -and (Test-Path -LiteralPath $nc -PathType Leaf)) {
        $SafeNodeExe = $nc
        break
    }
}
if (-not $SafeNodeExe) {
    $NodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($NodeCmd -and $NodeCmd.Source) {
        $srcDir = (Split-Path -Parent $NodeCmd.Source).TrimEnd("\").ToLowerInvariant()
        $cwdDir = (Get-Location).Path.TrimEnd("\").ToLowerInvariant()
        if ($srcDir -ne $cwdDir -and $srcDir -ne $TmpDir -and -not $srcDir.StartsWith($TmpPfx)) {
            $SafeNodeExe = $NodeCmd.Source
        }
    }
}

if ($SafeNodeExe) {
    & $SafeNodeExe @NodeArgs
    exit $LASTEXITCODE
}

function Get-TrustedDshInstallRoots {
    # RT16-08: ONLY trust administrator-protected OS install roots (`ProgramFiles`, `ProgramFilesX86`, and `HKLM` Uninstall)
    # for unsigned binaries — NEVER trust user-writable `%LOCALAPPDATA%\Programs` or `HKCU` registry without Authenticode signature!
    $roots = New-Object System.Collections.Generic.List[string]
    foreach ($base in @($OsPF, $OsPF86)) {
        if ($base) { $roots.Add($base.TrimEnd("\").ToLowerInvariant() + "\") }
    }
    try {
        Get-ItemProperty "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*", "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like "*DeepSeek Harness*" -and $_.InstallLocation } |
            ForEach-Object {
                $il = [string]$_.InstallLocation
                if ($il -and [System.IO.Path]::IsPathRooted($il)) {
                    $roots.Add($il.TrimEnd("\").ToLowerInvariant() + "\")
                }
            }
    } catch {}
    return $roots
}

function Test-TrustedDshExe([string]$ExePath) {
    # RT15-07 / RT16-08: Verify (1) path/leaf/not-TEMP + PE MZ >=1MB + genuine DSH 0.3+ unpacked (`package.json` with valid existing `main`) OR valid `app.asar` (>=4KB + pickle magic);
    # AND (2) EITHER valid OS Authenticode digital signature (supports signed portable/green builds & per-user installs!)
    # OR resides strictly inside administrator-protected `ProgramFiles`/`HKLM` root (blocks 1s `%LOCALAPPDATA%\Programs` & `HKCU` spoofing)!
    if ([string]::IsNullOrWhiteSpace($ExePath)) { return $false }
    if (-not [System.IO.Path]::IsPathRooted($ExePath)) { return $false }
    if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { return $false }
    $leaf = Split-Path -Leaf $ExePath
    if ($leaf -ine "DeepSeek Harness.exe") { return $false }
    try {
        $full = (Resolve-Path -LiteralPath $ExePath).Path
    } catch { return $false }
    $fullLow = $full.ToLowerInvariant()
    if ($fullLow -eq $TmpDir -or $fullLow.StartsWith($TmpPfx)) { return $false }
    try {
        $fi = Get-Item -LiteralPath $full -ErrorAction Stop
        if ($fi.Length -lt 1048576) { return $false }
        $fs = [System.IO.File]::OpenRead($full)
        try {
            $hdr = New-Object byte[] 2
            if ($fs.Read($hdr, 0, 2) -ne 2 -or $hdr[0] -ne 0x4D -or $hdr[1] -ne 0x5A) { return $false }
        } finally { $fs.Dispose() }
    } catch { return $false }

    # Structure check: genuine unpacked DSH 0.3+ (requires package.json name + real existing entry `main` file) OR valid Electron `app.asar`
    $parent = Split-Path -Parent $full
    $structOk = $false
    $unpackedPkg = Join-Path $parent "resources\app\package.json"
    if (Test-Path -LiteralPath $unpackedPkg -PathType Leaf) {
        try {
            $pkgObj = Get-Content -LiteralPath $unpackedPkg -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($pkgObj -and $pkgObj.name -and ($pkgObj.name -match "(?i)deepseek|harness|dsh") -and $pkgObj.main) {
                $mainPath = Join-Path (Split-Path -Parent $unpackedPkg) ([string]$pkgObj.main)
                if (Test-Path -LiteralPath $mainPath -PathType Leaf) {
                    $structOk = $true
                }
            }
        } catch {}
    }
    if (-not $structOk) {
        $asarPath = Join-Path $parent "resources\app.asar"
        if (Test-Path -LiteralPath $asarPath -PathType Leaf) {
            try {
                $afi = Get-Item -LiteralPath $asarPath -ErrorAction Stop
                if ($afi.Length -ge 4096) {
                    $afs = [System.IO.File]::OpenRead($asarPath)
                    try {
                        $ahdr = New-Object byte[] 4
                        if ($afs.Read($ahdr, 0, 4) -eq 4 -and $ahdr[0] -eq 0x04 -and $ahdr[1] -eq 0x00 -and $ahdr[2] -eq 0x00 -and $ahdr[3] -eq 0x00) {
                            $structOk = $true
                        }
                    } finally { $afs.Dispose() }
                }
            } catch {}
        }
    }
    if (-not $structOk) { return $false }

    # Trust anchor check: (A) OS-verified valid Authenticode signature (allows signed portable/green DSH AND signed LocalAppData installs!)
    try {
        $sig = Get-AuthenticodeSignature -LiteralPath $full -ErrorAction SilentlyContinue
        if ($sig -and $sig.Status -eq "Valid" -and $sig.SignerCertificate -and $sig.SignerCertificate.Subject) {
            return $true
        }
    } catch {}

    # (B) Unsigned fallback ONLY inside administrator-protected OS roots (ProgramFiles / ProgramFilesX86 / HKLM Uninstall — NEVER user-writable LocalAppData or HKCU!)
    $trustedRoots = Get-TrustedDshInstallRoots
    foreach ($tr in $trustedRoots) {
        if ($fullLow.StartsWith($tr)) {
            return $true
        }
    }
    return $false
}

$CandidateExes = @()
if ($env:DSH_EXE) {
    if (-not (Test-TrustedDshExe $env:DSH_EXE)) {
        Write-Error "[SECURITY_BLOCK] 非法或不受信任的 DSH_EXE 路径已被拒绝: $($env:DSH_EXE)"
        exit 2
    }
    $CandidateExes += $env:DSH_EXE
}
$CandidateExes += @(
    $(if ($OsLocalApp) { Join-Path $OsLocalApp "Programs\deepseek-harness\DeepSeek Harness.exe" }),
    $(if ($OsLocalApp) { Join-Path $OsLocalApp "Programs\DeepSeek Harness\DeepSeek Harness.exe" }),
    $(if ($OsPF) { Join-Path $OsPF "DeepSeek Harness\DeepSeek Harness.exe" }),
    $(if ($OsPF86) { Join-Path $OsPF86 "DeepSeek Harness\DeepSeek Harness.exe" })
) | Where-Object { $_ }
# Also probe Windows Uninstall registry keys dynamically instead of hardcoding personal drive paths
foreach ($RegPath in @(
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
)) {
    try {
        Get-ItemProperty $RegPath -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like "*DeepSeek Harness*" -and $_.InstallLocation } |
            ForEach-Object { $CandidateExes += (Join-Path $_.InstallLocation "DeepSeek Harness.exe") }
    } catch {}
}
$DshExe = $CandidateExes | Where-Object { Test-TrustedDshExe $_ } | Select-Object -First 1
if (-not $DshExe) {
    Write-Error "未找到 Node.js 或 DeepSeek Harness.exe，无法运行插件安装器。"
    exit 1
}

$env:ELECTRON_RUN_AS_NODE = "1"
& $DshExe @NodeArgs
exit $LASTEXITCODE
