#!/usr/bin/env node
// Cross-device one-click installer / uninstaller for `dsh-blacklake-sales` + `blacklake-sales-order`.
//
// Usage:
//   node scripts/install-dsh-plugin.mjs [--skill-src <dir>] [--restart-desktop]
//   node scripts/install-dsh-plugin.mjs --uninstall [--restart-desktop]

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeRestartRequiredMarker } from '../host/restart-gate.js'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_SRC_DIR = path.resolve(HERE, '..')
const PLUGIN_NAME = 'dsh-blacklake-sales'
const SKILL_NAME = 'blacklake-sales-order'

const argv = process.argv.slice(2)
const hasFlag = (flag) => argv.includes(flag)
const optValue = (flag) => {
  const i = argv.indexOf(flag)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : ''
}

const UNINSTALL = hasFlag('--uninstall')
const RESTART_DESKTOP = hasFlag('--restart-desktop')
const VERIFY_ONLY = hasFlag('--verify-only')
const SKIP_SKILL_SYNC = hasFlag('--skip-skill-sync')
const EXPLICIT_SKILL_SRC = optValue('--skill-src')
const TARGET_PROFILES = ['desktop', 'web', 'acp']

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir()
}

function existsDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function existsFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function copyFileWinSafe(src, dest) {
  try {
    fs.copyFileSync(src, dest)
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && existsFile(dest)) {
      const aside = `${dest}.${process.pid}.old`
      try { if (existsFile(aside)) fs.unlinkSync(aside) } catch { /* ignore */ }
      try {
        fs.renameSync(dest, aside)
        fs.copyFileSync(src, dest)
        return
      } catch {
        // Same running binary already in place when invoked from self-updating bl_cli.exe
        if (path.basename(dest).toLowerCase() === 'bl_cli.exe') return
        throw err
      }
    }
    throw err
  }
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '__pycache__' || entry.name.endsWith('.pyc') || entry.name.endsWith('.old')) continue
    const s = path.join(src, entry.name)
    const d = path.join(dest, entry.name)
    if (entry.isDirectory()) {
      copyDirRecursive(s, d)
    } else if (entry.isFile()) {
      copyFileWinSafe(s, d)
    }
  }
}

function removeLinkOrDir(targetPath) {
  try {
    const st = fs.lstatSync(targetPath)
    if (st.isSymbolicLink()) {
      fs.unlinkSync(targetPath)
    } else {
      fs.rmSync(targetPath, { recursive: true, force: true })
    }
  } catch {
    try { fs.rmSync(targetPath, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

function findBundledSkillSrc() {
  const cands = [
    EXPLICIT_SKILL_SRC ? path.resolve(EXPLICIT_SKILL_SRC) : '',
    path.resolve(PLUGIN_SRC_DIR, '..', '..', SKILL_NAME),
    path.resolve(PLUGIN_SRC_DIR, '..', SKILL_NAME),
    path.join(homeDir(), '.gemini', 'config', 'skills', SKILL_NAME),
  ].filter(Boolean)
  for (const dir of cands) {
    if (existsFile(path.join(dir, 'SKILL.md')) && existsDir(path.join(dir, 'bin'))) {
      return dir
    }
  }
  return ''
}

function patchProfile(profileDir, pluginDestDir, uninstall = false) {
  const pkgPath = path.join(profileDir, 'package.json')
  if (!existsFile(pkgPath)) return { profile: path.basename(profileDir), skipped: true }

  const rawText = fs.readFileSync(pkgPath, 'utf8')
  const pkg = JSON.parse(rawText)
  const backupPath = `${pkgPath}.bak-blacklake-${Date.now()}`
  fs.writeFileSync(backupPath, rawText, 'utf8')

  pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
  pkg.dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {}
  pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === 'object' ? pkg.dsh.profile : {}
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? [...pkg.dsh.profile.bundles] : []

  const nmDir = path.join(profileDir, 'node_modules')
  const linkPath = path.join(nmDir, PLUGIN_NAME)

  if (uninstall) {
    delete pkg.dependencies[PLUGIN_NAME]
    pkg.dsh.profile.bundles = bundles.filter((b) => b !== PLUGIN_NAME)
    removeLinkOrDir(linkPath)
  } else {
    pkg.dependencies[PLUGIN_NAME] = `file:../../plugins/${PLUGIN_NAME}`
    if (!bundles.includes(PLUGIN_NAME)) {
      bundles.push(PLUGIN_NAME)
    }
    pkg.dsh.profile.bundles = bundles
    fs.mkdirSync(nmDir, { recursive: true })
    removeLinkOrDir(linkPath)
    fs.symlinkSync(pluginDestDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  }

  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  const healedPatch = healProfileCordisPatch(profileDir)
  return { profile: path.basename(profileDir), skipped: false, backupPath, healedCordisPatch: healedPatch }
}

function healProfileCordisPatch(profileDir) {
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  if (!existsFile(patchPath)) return false
  try {
    const raw = fs.readFileSync(patchPath, 'utf8')
    const lines = raw.split(/\r?\n/)
    const hasBareEmptyArray = lines.some((ln) => ln.trim() === '[]')
    const hasTopListEntry = lines.some((ln) => /^-\s+\S/.test(ln))
    if (!hasBareEmptyArray || !hasTopListEntry) return false

    const hasInfGen4Pkg = existsDir(path.join(profileDir, 'node_modules', 'dsh-infinite-gen-4'))
    let fixed
    if (!hasInfGen4Pkg && raw.includes('dsh-infinite-gen-4')) {
      fixed = [
        '# Your patch layer for this dsh profile (YAML syntax auto-healed by dsh-blacklake-sales;',
        '# unmounted dsh-infinite-gen-4 overlay skipped to keep profile bootable).',
        '[]',
        '',
      ].join('\n')
    } else {
      fixed = `${lines.filter((ln) => ln.trim() !== '[]').join('\n').replace(/\n+$/, '')}\n`
    }
    fs.writeFileSync(patchPath, fixed, 'utf8')
    return true
  } catch {
    return false
  }
}

function updatePluginInventory(dshRoot, uninstall = false) {
  const invPath = path.join(dshRoot, 'plugin-inventory.md')
  if (!existsFile(invPath)) return false
  let text = fs.readFileSync(invPath, 'utf8')
  const rowLine = `| 黑湖销售录单特化套件 | ${PLUGIN_NAME} | 黑湖小工单（Blacklake）销售订单免账号闭源建码、26列双向同色审阅表、宿主级独立审核与上传鉴权套件 | 黑湖、录单、销售订单、采购合同、法兰、管件、钢管、审阅表、blacklake | 常开 |`

  // Remove any existing line for this plugin first
  const filteredLines = text
    .split(/\r?\n/)
    .filter((ln) => !ln.includes(`| ${PLUGIN_NAME} |`))

  if (!uninstall) {
    const optHeaderIdx = filteredLines.findIndex((ln) => ln.startsWith('## 可选插件'))
    if (optHeaderIdx > 0) {
      let insertAt = optHeaderIdx
      while (insertAt > 0 && filteredLines[insertAt - 1].trim() === '') insertAt -= 1
      filteredLines.splice(insertAt, 0, rowLine)
    } else {
      filteredLines.push(rowLine)
    }
  }
  text = `${filteredLines.join('\n').replace(/\n+$/, '')}\n`
  fs.writeFileSync(invPath, text, 'utf8')
  return true
}

function detectRunningDesktopExeWin32() {
  if (process.platform !== 'win32') return null
  try {
    const psCmd =
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'dsh-desktop-host' } | Select-Object -First 1 ProcessId, ExecutablePath | ConvertTo-Json -Compress"
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
    if (!out) return null
    const parsed = JSON.parse(out)
    if (parsed && parsed.ProcessId && parsed.ExecutablePath) {
      return { pid: Number(parsed.ProcessId), exePath: String(parsed.ExecutablePath) }
    }
  } catch {
    return null
  }
  return null
}

async function restartDesktopIfRequested() {
  if (!RESTART_DESKTOP) return { restarted: false }
  const info = detectRunningDesktopExeWin32()
  if (!info) return { restarted: false, note: '未检测到正在运行的 DeepSeek Harness 桌面主进程。' }

  try {
    execFileSync('taskkill', ['/PID', String(info.pid), '/F'], { stdio: 'ignore', windowsHide: true })
  } catch { /* ignore */ }

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    try {
      process.kill(info.pid, 0)
      await new Promise((r) => setTimeout(r, 200))
    } catch {
      break
    }
  }
  await new Promise((r) => setTimeout(r, 600))
  let newPid = null
  if (process.platform === 'win32') {
    try {
      const escExe = info.exePath.replace(/'/g, "''")
      const escCwd = path.dirname(info.exePath).replace(/'/g, "''")
      const wmiCmd = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '"${escExe}"'; CurrentDirectory = '${escCwd}' }; Write-Output $r.ProcessId`
      const outPid = execFileSync('powershell.exe', ['-NoProfile', '-Command', wmiCmd], {
        encoding: 'utf8',
        windowsHide: true,
      }).trim()
      newPid = Number(outPid) || null
    } catch { /* fall back to detached spawn below */ }
  }
  if (!newPid) {
    const child = spawn(info.exePath, [], {
      cwd: path.dirname(info.exePath),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    child.unref()
    newPid = child.pid
  }
  return { restarted: true, oldPid: info.pid, newPid, exePath: info.exePath }
}

function verifyInstallation(dshRoot, pluginDestDir) {
  const requiredFiles = [
    path.join(pluginDestDir, 'package.json'),
    path.join(pluginDestDir, 'host', 'index.js'),
    path.join(pluginDestDir, 'cordis.patch.yml'),
  ]
  const missingFiles = requiredFiles.filter((f) => !existsFile(f))
  let pluginVersion = ''
  try {
    pluginVersion = JSON.parse(fs.readFileSync(path.join(pluginDestDir, 'package.json'), 'utf8')).version || ''
  } catch { /* ignore */ }

  const profilesRoot = path.join(dshRoot, 'profiles')
  const profileChecks = []
  for (const prof of TARGET_PROFILES) {
    const pDir = path.join(profilesRoot, prof)
    const pkgPath = path.join(pDir, 'package.json')
    if (!existsFile(pkgPath)) continue
    let hasDep = false
    let hasBundle = false
    try {
      const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      hasDep = Boolean(pj.dependencies && pj.dependencies[PLUGIN_NAME])
      hasBundle = Array.isArray(pj?.dsh?.profile?.bundles) && pj.dsh.profile.bundles.includes(PLUGIN_NAME)
    } catch { /* ignore */ }
    const hasLinkEntry = existsFile(path.join(pDir, 'node_modules', PLUGIN_NAME, 'host', 'index.js'))
    profileChecks.push({ profile: prof, ok: hasDep && hasBundle && hasLinkEntry, hasDep, hasBundle, hasLinkEntry })
  }

  const allOk = missingFiles.length === 0 && profileChecks.length > 0 && profileChecks.every((p) => p.ok)
  return { ok: allOk, pluginVersion, pluginDir: pluginDestDir, missingFiles, profiles: profileChecks }
}

async function main() {
  const dshRoot = path.join(homeDir(), '.dsh')
  const pluginsRoot = path.join(dshRoot, 'plugins')
  const skillsRoot = path.join(dshRoot, 'skills')
  const profilesRoot = path.join(dshRoot, 'profiles')
  const pluginDestDir = path.join(pluginsRoot, PLUGIN_NAME)
  const skillDestDir = path.join(skillsRoot, SKILL_NAME)

  if (!existsDir(dshRoot)) {
    console.error(`[ERROR] 未找到 DSH 用户目录: ${dshRoot}（请确认本机已安装 DeepSeek Harness）`)
    process.exit(1)
  }

  if (VERIFY_ONLY) {
    const report = verifyInstallation(dshRoot, pluginDestDir)
    console.log(JSON.stringify(report, null, 2))
    process.exit(report.ok ? 0 : 2)
  }

  const results = []
  if (UNINSTALL) {
    for (const prof of TARGET_PROFILES) {
      const pDir = path.join(profilesRoot, prof)
      if (existsDir(pDir)) results.push(patchProfile(pDir, pluginDestDir, true))
    }
    removeLinkOrDir(pluginDestDir)
    updatePluginInventory(dshRoot, true)
    const restartInfo = await restartDesktopIfRequested()
    console.log(JSON.stringify({ ok: true, action: 'uninstall', profiles: results, restart: restartInfo }, null, 2))
    return
  }

  // 1. Sync closed-source skill bundle if available (skipped when self-invoked from up-to-date skill)
  const skillSrc = SKIP_SKILL_SYNC ? '' : findBundledSkillSrc()
  let skillSyncedFrom = null
  if (skillSrc && path.resolve(skillSrc) !== path.resolve(skillDestDir)) {
    copyDirRecursive(skillSrc, skillDestDir)
    skillSyncedFrom = skillSrc
  }

  // 2. Copy plugin files into ~/.dsh/plugins/dsh-blacklake-sales
  if (path.resolve(PLUGIN_SRC_DIR) !== path.resolve(pluginDestDir)) {
    removeLinkOrDir(pluginDestDir)
    copyDirRecursive(PLUGIN_SRC_DIR, pluginDestDir)
  }
  writeRestartRequiredMarker({
    pluginDir: pluginDestDir,
    pluginId: PLUGIN_NAME,
    displayName: '黑湖销售录单 (dsh-blacklake-sales)',
    reason: '插件已完成安装/更新，在重启 DeepSeek Harness 完成重载前拒绝使用该技能',
  })

  // 3. Mount into all existing DSH profiles (`desktop`, `web`, `acp`)
  for (const prof of TARGET_PROFILES) {
    const pDir = path.join(profilesRoot, prof)
    if (existsDir(pDir)) {
      results.push(patchProfile(pDir, pluginDestDir, false))
    }
  }

  // 4. Register in plugin-inventory.md if present
  const invUpdated = updatePluginInventory(dshRoot, false)

  // 5. Verify final health
  const verification = verifyInstallation(dshRoot, pluginDestDir)

  // 6. Optional desktop client restart
  const restartInfo = await restartDesktopIfRequested()

  console.log(
    JSON.stringify(
      {
        ok: verification.ok,
        action: 'install',
        pluginVersion: verification.pluginVersion,
        pluginDir: pluginDestDir,
        skillDir: skillDestDir,
        skillSyncedFrom,
        inventoryUpdated: invUpdated,
        profiles: results,
        verification,
        restart: restartInfo,
      },
      null,
      2,
    ),
  )
}

main().catch((err) => {
  console.error('[INSTALL_ERROR]', err)
  process.exit(1)
})
