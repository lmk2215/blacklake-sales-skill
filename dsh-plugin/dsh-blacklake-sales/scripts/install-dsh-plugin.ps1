param(
    [switch]$Uninstall,
    [switch]$RestartDesktop,
    [switch]$SkipSkillSync,
    [string]$SkillSrc = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$MjsScript = Join-Path $ScriptDir "install-dsh-plugin.mjs"

# Prefer global `node`, otherwise fall back to DeepSeek Harness's embedded Electron runtime (`ELECTRON_RUN_AS_NODE=1`)
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
$NodeArgs = @($MjsScript)
if ($Uninstall) { $NodeArgs += "--uninstall" }
if ($RestartDesktop) { $NodeArgs += "--restart-desktop" }
if ($SkipSkillSync) { $NodeArgs += "--skip-skill-sync" }
if ($SkillSrc) { $NodeArgs += @("--skill-src", $SkillSrc) }

if ($NodeCmd) {
    & $NodeCmd.Source @NodeArgs
    exit $LASTEXITCODE
}

$CandidateExes = @(
    "$env:LOCALAPPDATA\Programs\DeepSeek Harness\DeepSeek Harness.exe",
    "D:\DeepSeek Harness\DeepSeek Harness.exe",
    "C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe"
)
$DshExe = $CandidateExes | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $DshExe) {
    Write-Error "未找到 Node.js 或 DeepSeek Harness.exe，无法运行插件安装器。"
    exit 1
}

$env:ELECTRON_RUN_AS_NODE = "1"
& $DshExe @NodeArgs
exit $LASTEXITCODE
