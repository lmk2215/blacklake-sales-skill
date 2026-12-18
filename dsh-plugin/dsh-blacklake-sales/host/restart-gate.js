// DSH Plugin Restart Gate for `dsh-blacklake-sales`
// Enforces hard refusal of all skill tool requests after plugin update/install until DeepSeek Harness restarts
// and loads the updated plugin bundle (auto-clears `.restart-required.json` upon clean restart).

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const RESTART_MARKER_FILENAME = '.restart-required.json'
export const HOST_LOADED_FILENAME = '.host-loaded.json'

export const FINGERPRINT_REL_FILES = [
  'cordis.patch.yml',
  'dsh.plugin.json',
  'host/audit-tools.js',
  'host/browser-options.js',
  'host/bundled-skill-provider.js',
  'host/engine-bridge.mjs',
  'host/index.js',
  'host/index.mjs',
  'host/offer-tool.mjs',
  'host/restart-gate.js',
  'host/restart-gate.mjs',
  'host/runtime-bridge.js',
  'host/shared-price-arbitrator.js',
  'host/shared-price-tool.mjs',
  'host/skill-provider.mjs',
  'package.json',
  'runtime/VERSION.json',
  'runtime/bin/bl_bundle.dat',
  'runtime/bin/bl_cli.exe',
  'runtime/bin/deps_sha256.lock',
  'runtime/bin/qa_bundle.dat',
  'runtime/bin/qa_cli.exe',
  'runtime/bin/qg_bundle.dat',
  'runtime/bin/qg_cli.exe',
]

function isFileSync(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function isDirOrLinkSync(p) {
  try {
    return Boolean(p) && fs.existsSync(p)
  } catch {
    return false
  }
}

export function computePluginDiskFingerprint(pluginDir) {
  const h = createHash('sha256')
  if (!pluginDir || !isDirOrLinkSync(pluginDir)) {
    return ''
  }
  for (const rel of FINGERPRINT_REL_FILES) {
    const abs = path.join(pluginDir, ...rel.split('/'))
    if (!isFileSync(abs)) continue
    try {
      const buf = fs.readFileSync(abs)
      const fsha = createHash('sha256').update(buf).digest('hex')
      h.update(`${rel}\n${buf.length}\n${fsha}\n`, 'utf8')
    } catch {
      // ignore unreadable transient file
    }
  }
  return h.digest('hex')
}

function readJsonSafe(p) {
  try {
    if (!isFileSync(p)) return null
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function resolveInstalledContext(pluginDir, pluginId) {
  const normPlugin = path.resolve(pluginDir)
  const parentDir = path.dirname(normPlugin)
  if (path.basename(parentDir).toLowerCase() === 'plugins' && path.basename(normPlugin).toLowerCase() === pluginId.toLowerCase()) {
    return {
      isUnderDshPlugins: true,
      dshHome: path.dirname(parentDir),
      installedDir: normPlugin,
    }
  }
  const dshHome = path.resolve(process.env.QG_DSH_HOME || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
  return {
    isUnderDshPlugins: false,
    dshHome,
    installedDir: path.join(dshHome, 'plugins', pluginId),
  }
}

export function writeRestartRequiredMarker({
  pluginDir,
  pluginId,
  displayName,
  pluginVersion = '',
  reason = '',
  dshAncestorPids = [],
}) {
  if (!pluginDir || !isDirOrLinkSync(pluginDir)) return null
  const pkg = readJsonSafe(path.join(pluginDir, 'package.json')) || {}
  const ver = String(pluginVersion || pkg.version || '').trim()
  const fp = computePluginDiskFingerprint(pluginDir)
  const payload = {
    pluginId,
    pluginDisplayName: displayName || pluginId,
    pluginVersion: ver,
    diskFingerprint: fp,
    updatedAtMs: Date.now(),
    writerPid: process.pid,
    dshAncestorPids: Array.isArray(dshAncestorPids) ? dshAncestorPids.filter((x) => Number.isInteger(x) && x > 0) : [],
    reason: reason || `插件「${displayName || pluginId}」已更新至 v${ver || '最新'}，需要重启 DeepSeek Harness 以完成更新加载。`,
  }
  const markerPath = path.join(pluginDir, RESTART_MARKER_FILENAME)
  const tmpPath = `${markerPath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  fs.renameSync(tmpPath, markerPath)
  return payload
}

export function bootstrapRestartGateOnPluginLoad({ pluginId, displayName, pluginDir }) {
  const ctxInfo = resolveInstalledContext(pluginDir, pluginId)
  const pkg = readJsonSafe(path.join(pluginDir, 'package.json')) || {}
  const bootVersion = String(pkg.version || '').trim()
  const bootFingerprint = computePluginDiskFingerprint(pluginDir)

  const markerDirs = [pluginDir]
  if (ctxInfo.installedDir && path.resolve(ctxInfo.installedDir) !== path.resolve(pluginDir) && isDirOrLinkSync(ctxInfo.installedDir)) {
    markerDirs.push(ctxInfo.installedDir)
  }

  for (const dir of markerDirs) {
    const markerPath = path.join(dir, RESTART_MARKER_FILENAME)
    const marker = readJsonSafe(markerPath)
    if (!marker) continue
    const dirFp = path.resolve(dir) === path.resolve(pluginDir) ? bootFingerprint : computePluginDiskFingerprint(dir)
    const oldPids = Array.isArray(marker.dshAncestorPids) ? marker.dshAncestorPids : []
    const sameProcess = oldPids.includes(process.pid) || marker.writerPid === process.pid
    if (marker.diskFingerprint && marker.diskFingerprint === dirFp && !sameProcess) {
      try {
        fs.unlinkSync(markerPath)
      } catch {
        // ignore cleanup race
      }
    }
  }

  try {
    const loadedPayload = {
      pluginId,
      pluginVersion: bootVersion,
      loadedFingerprint: bootFingerprint,
      hostPid: process.pid,
      loadedAtMs: Date.now(),
    }
    const loadedPath = path.join(pluginDir, HOST_LOADED_FILENAME)
    const tmpPath = `${loadedPath}.${process.pid}.tmp`
    fs.writeFileSync(tmpPath, `${JSON.stringify(loadedPayload, null, 2)}\n`, 'utf8')
    fs.renameSync(tmpPath, loadedPath)
  } catch {
    // non-fatal if pluginDir is read-only
  }

  return {
    pluginId,
    displayName: displayName || pluginId,
    pluginDir: path.resolve(pluginDir),
    installedDir: ctxInfo.installedDir,
    dshHome: ctxInfo.dshHome,
    isUnderDshPlugins: ctxInfo.isUnderDshPlugins,
    bootVersion,
    bootFingerprint,
  }
}

function buildBlockedResponse(gateState, detail, pendingVersion = '') {
  const verHint = pendingVersion ? `（最新版本 v${pendingVersion}）` : ''
  const rendered = [
    `⛔ [DSH_RESTART_REQUIRED] 插件「${gateState.displayName}」${verHint}已更新或尚未完成重启加载（${detail}）。`,
    '',
    '为确保新版功能与安全规则完整生效，在 DeepSeek Harness 完成重启前，已拒绝执行本次技能请求。',
    '',
    '👉 **请先完全退出并重新启动 DeepSeek Harness 客户端**，重启完成插件重载后，再重新发送您的需求即可正常使用。',
    '',
    '（请直接将以上重启提示转告用户并立即结束本回合，严禁尝试通过终端脚本或其他工具绕过！）',
  ].join('\n')
  return {
    blocked: true,
    ok: false,
    status: 'DSH_RESTART_REQUIRED',
    restartRequired: true,
    pluginId: gateState.pluginId,
    pendingVersion,
    detail,
    error: rendered,
    rendered,
  }
}

export function checkDshRestartRequired(gateState) {
  if (!gateState) return { blocked: false }
  const { pluginId, pluginDir, installedDir, dshHome, isUnderDshPlugins, bootFingerprint, bootVersion } = gateState

  const checkDirs = [pluginDir]
  if (installedDir && path.resolve(installedDir) !== path.resolve(pluginDir)) {
    checkDirs.push(installedDir)
  }
  for (const dir of checkDirs) {
    const marker = readJsonSafe(path.join(dir, RESTART_MARKER_FILENAME))
    if (marker) {
      return buildBlockedResponse(
        gateState,
        marker.reason || '检测到插件热更新待重启标记',
        String(marker.pluginVersion || ''),
      )
    }
  }

  if (bootFingerprint && isDirOrLinkSync(pluginDir)) {
    const liveFp = computePluginDiskFingerprint(pluginDir)
    if (liveFp && liveFp !== bootFingerprint) {
      const livePkg = readJsonSafe(path.join(pluginDir, 'package.json')) || {}
      const liveVer = String(livePkg.version || '')
      return buildBlockedResponse(
        gateState,
        `磁盘插件文件已更新（已加载 v${bootVersion || '?'}，磁盘最新 v${liveVer || '?'}），内存仍运行旧版`,
        liveVer,
      )
    }
  }

  if (isUnderDshPlugins && dshHome) {
    const deskPkgPath = path.join(dshHome, 'profiles', 'desktop', 'package.json')
    if (isFileSync(deskPkgPath)) {
      const deskPkg = readJsonSafe(deskPkgPath) || {}
      const deps = deskPkg.dependencies && typeof deskPkg.dependencies === 'object' ? deskPkg.dependencies : {}
      const bundles = Array.isArray(deskPkg?.dsh?.profile?.bundles) ? deskPkg.dsh.profile.bundles : []
      const nmLink = path.join(dshHome, 'profiles', 'desktop', 'node_modules', pluginId)
      if (!deps[pluginId] || !bundles.includes(pluginId) || !isDirOrLinkSync(nmLink)) {
        return buildBlockedResponse(
          gateState,
          '插件在 DeepSeek Harness desktop profile 中尚未完整挂载，需完成修复并重启客户端',
          bootVersion,
        )
      }
    }
  }

  return { blocked: false }
}
