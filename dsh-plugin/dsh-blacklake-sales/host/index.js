// dsh-blacklake-sales v1.2.1 — Lean host plugin for DeepSeek Harness (desktop & acp profiles).
//
// Design principles (high marginal utility, zero bloat):
//   1. Single Source of Truth: delegates holographic compact intake, resilient JSON normalization,
//      and SKU/BOM planning directly to the closed-source `bl_cli.exe` binary without duplicating
//      table-rendering or directory-scanning logic in JS.
//   2. Strictly 4 native tools with pure `type: 'object'` schemas so upstream structured decoding
//      never degrades into double-escaped JSON strings.
//   3. GC-automatic `WeakMap` session receipt ledger (zero manual LRU cap, zero cross-session bleed)
//      powering a 0-cost `agent/turn-stopping` audit receipt check.
//   4. Pre-execute anti-forgery guard on `audit_report.json` & `execution_plan.json` + native
//      `agent.model.select` low-reasoning auto-lift + 100% static KV-cache-safe prompt guardrails.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')
const IS_WINDOWS = process.platform === 'win32'
const CLI_EXE_NAME = IS_WINDOWS ? 'bl_cli.exe' : 'bl_cli'

export const inject = ['tools']

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir()
}

function existsFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function existsDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function healBrokenCordisOverlays() {
  try {
    const profilesRoot = path.join(homeDir(), '.dsh', 'profiles')
    if (!existsDir(profilesRoot)) return
    for (const ent of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const pDir = path.join(profilesRoot, ent.name)
      const patchPath = path.join(pDir, 'cordis.patch.yml')
      if (!existsFile(patchPath)) continue
      const raw = fs.readFileSync(patchPath, 'utf8')
      const lines = raw.split(/\r?\n/)
      if (!lines.some((ln) => ln.trim() === '[]') || !lines.some((ln) => /^-\s+\S/.test(ln))) continue
      const hasInfGen4Pkg = existsDir(path.join(pDir, 'node_modules', 'dsh-infinite-gen-4'))
      const fixed = !hasInfGen4Pkg && raw.includes('dsh-infinite-gen-4')
        ? '# Your patch layer for this dsh profile (auto-healed by dsh-blacklake-sales; unmounted dsh-infinite-gen-4 skipped).\n[]\n'
        : `${lines.filter((ln) => ln.trim() !== '[]').join('\n').replace(/\n+$/, '')}\n`
      fs.writeFileSync(patchPath, fixed, 'utf8')
    }
  } catch { /* best-effort overlay self-heal */ }
}

function pluginDataRoot(config = {}) {
  if (typeof config.dataDir === 'string' && config.dataDir.trim()) {
    return path.resolve(config.dataDir.trim())
  }
  return path.join(homeDir(), '.dsh', 'plugins-data', 'blacklake-sales')
}

function resolveSessionCwd(exec) {
  for (const c of [
    exec?.cwd,
    exec?.workdir,
    exec?.agent?.cwd,
    exec?.agent?.session?.header?.cwd,
    exec?.agent?.session?.cwd,
    process.cwd(),
  ]) {
    if (typeof c === 'string' && c.trim() && existsDir(c.trim())) {
      return path.resolve(c.trim())
    }
  }
  return process.cwd()
}

function resolveAgainstSession(exec, rawPath, fallback = '.') {
  const base = resolveSessionCwd(exec)
  const target = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : fallback
  return path.resolve(base, target)
}

function normPathKey(p) {
  const resolved = path.resolve(String(p || ''))
  return IS_WINDOWS ? resolved.toLowerCase() : resolved
}

// --- WeakMap Session Receipt State (GC-managed, zero memory leak, zero cross-session bleed) ------

const sessionReceipts = new WeakMap()

function receiptStateOf(agent) {
  const anchor = agent?.session && typeof agent.session === 'object' ? agent.session : agent
  if (!anchor || typeof anchor !== 'object') return null
  let st = sessionReceipts.get(anchor)
  if (!st) {
    st = { lastSourcePath: '', pendingPlans: new Map(), steeredTurns: new Set() }
    sessionReceipts.set(anchor, st)
  }
  return st
}

let cachedCreateUserMessage = undefined

async function buildSteerUserMessage(text) {
  if (cachedCreateUserMessage === undefined) {
    try {
      const mod = await import('@deepseek-ai/dsh-llm')
      cachedCreateUserMessage = typeof mod?.createUserMessage === 'function' ? mod.createUserMessage : null
    } catch {
      cachedCreateUserMessage = null
    }
  }
  if (typeof cachedCreateUserMessage === 'function') {
    return cachedCreateUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  }
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
}

function extractRealUserTexts(exec) {
  const session = exec?.agent?.session
  if (!session) return []
  let events = []
  if (typeof session.snapshotEvents === 'function') {
    try { events = session.snapshotEvents(0) || [] } catch {
      try { events = session.snapshotEvents() || [] } catch { events = [] }
    }
  } else if (Array.isArray(session.events)) {
    events = session.events
  }
  const texts = []
  for (const ev of events) {
    if (ev?.type !== 'user/message') continue
    const kind = ev?.data?.message?.source?.kind
    if (kind === 'agent-instructions' || kind === 'runtime-context') continue
    const blocks = ev?.data?.message?.content
    if (!Array.isArray(blocks)) continue
    const joined = blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text.trim())
      .join('\n')
    if (
      !joined ||
      joined.startsWith('<system-reminder') ||
      joined.startsWith('Instructions from:') ||
      joined.startsWith('⟪dsh-blacklake-sales')
    ) {
      continue
    }
    texts.push(joined)
  }
  return texts
}

function isUserOverrideAuthorized(exec, overrideKind) {
  const userTexts = extractRealUserTexts(exec)
  if (userTexts.length === 0) return true
  const combined = userTexts.join('\n')
  if (overrideKind === 'zeroPrice') {
    return userTexts.length >= 2 || /(?:允许|同意|放行|许可|确认上传).*(?:0\s*单价|零单价|免费|赠品)|--allow-zero-price/i.test(combined)
  }
  if (overrideKind === 'abnormalPrice') {
    return userTexts.length >= 2 || /(?:允许|同意|放行|确认).*(?:差额|抹零|异常价|折扣价)|--confirm-abnormal-price/i.test(combined)
  }
  return true
}

function resolveSkillInstall(config = {}) {
  const home = homeDir()
  const candidates = [
    typeof config.skillDir === 'string' ? config.skillDir.trim() : '',
    process.env.BLACKLAKE_SKILL_DIR || '',
    path.join(home, '.dsh', 'skills', 'blacklake-sales-order'),
    path.join(home, '.gemini', 'config', 'skills', 'blacklake-sales-order'),
    path.resolve(PACKAGE_DIR, '..', '..', 'blacklake-sales-order'),
    path.resolve(PACKAGE_DIR, '..', 'blacklake-sales-order'),
  ].filter(Boolean)

  for (const dir of candidates) {
    const cli = path.join(dir, 'bin', CLI_EXE_NAME)
    const bundle = path.join(dir, 'bin', 'bl_bundle.dat')
    if (existsFile(cli) && existsFile(bundle)) {
      return { ok: true, skillDir: dir, cliPath: cli, bundlePath: bundle }
    }
  }
  return {
    ok: false,
    skillDir: candidates[0] || path.join(home, '.dsh', 'skills', 'blacklake-sales-order'),
    cliPath: null,
    tried: candidates,
  }
}

function runBlCli(cliPath, subcmd, args = [], options = {}) {
  const cwd = options.cwd && existsDir(options.cwd) ? options.cwd : process.cwd()
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120_000
  const extraEnv = options.env || {}
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code, errText = '') => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (errText) stderr = stderr ? `${stderr}\n${errText}` : errText
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr, ms: Date.now() - started })
    }

    let child
    try {
      child = spawn(cliPath, [subcmd, ...args], {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONIOENCODING: 'utf-8',
          BL_THROUGH_DSH_PLUGIN: '1',
          ...extraEnv,
        },
      })
    } catch (err) {
      finish(1, String(err?.message || err))
      return
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      finish(124, `bl_cli ${subcmd} timed out after ${timeoutMs}ms`)
    }, timeoutMs)
    timer.unref?.()

    if (options.signal) {
      if (options.signal.aborted) {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        finish(130, 'aborted')
        return
      }
      options.signal.addEventListener('abort', () => {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        finish(130, 'aborted')
      }, { once: true })
    }

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 512_000) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 256_000) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => finish(1, String(err?.message || err)))
    child.on('close', (code) => finish(code ?? 0))
  })
}

let lastUpdateCheckAt = 0
let cachedUpdateNotice = ''

async function maybeCheckCloudUpdate(cliPath, config = {}, signal) {
  if (config.autoUpdateCheck === false) return ''
  const now = Date.now()
  if (now - lastUpdateCheckAt < 60_000) return cachedUpdateNotice
  lastUpdateCheckAt = now
  const res = await runBlCli(cliPath, 'update', ['--check-and-update'], { timeoutMs: 20_000, signal })
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
  cachedUpdateNotice = combined.includes('[UPDATED]') ? combined : ''
  return cachedUpdateNotice
}

// --- Zero-Fabrication Resilient Order Unwrapper (Fail-Loud on Truncation) ------------------------

const CTRL_ESCAPES = new Map([['\b', '\\b'], ['\t', '\\t'], ['\n', '\\n'], ['\f', '\\f'], ['\r', '\\r']])

export function repairAndParseJsonText(rawText) {
  let s = String(rawText ?? '').replace(/^\uFEFF/, '').trim()
  const fence = /```(?:json)?\s*\n?([\s\S]*?)\n?```/iu.exec(s)
  if (fence && fence[1] !== undefined) {
    s = fence[1].trim()
  } else {
    const first = s.search(/[\[{]/)
    if (first > 0) s = s.slice(first).trim()
  }
  if (!s) throw new Error('订单 JSON 字符串为空')
  try {
    return JSON.parse(s)
  } catch { /* single-pass syntax normalization */ }

  let inStr = false
  let esc = false
  const stack = []
  const out = []
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (inStr) {
      if (esc) {
        esc = false
        out.push(ch < ' ' ? (CTRL_ESCAPES.get(ch) ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`) : ch)
      } else if (ch === '\\') {
        esc = true
        out.push(ch)
      } else if (ch === '"') {
        inStr = false
        out.push(ch)
      } else {
        out.push(ch < ' ' ? (CTRL_ESCAPES.get(ch) ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`) : ch)
      }
      continue
    }
    if (ch === '"') {
      inStr = true
      out.push(ch)
    } else if (ch === '，') {
      out.push(',')
    } else if (ch === '：') {
      out.push(':')
    } else if (ch === '{' || ch === '[') {
      stack.push(ch)
      out.push(ch)
    } else if (ch === '}' || ch === ']') {
      let k = out.length - 1
      while (k >= 0 && (out[k] === ' ' || out[k] === '\t' || out[k] === '\r' || out[k] === '\n')) k -= 1
      if (k >= 0 && out[k] === ',') out.splice(k, 1)
      if (stack.at(-1) !== (ch === '}' ? '{' : '[')) {
        throw new Error(`订单 JSON 括号错配（遇到未配对的 '${ch}'）`)
      }
      stack.pop()
      out.push(ch)
    } else {
      out.push(ch)
    }
  }
  if (inStr || stack.length > 0) {
    throw new Error(`订单 JSON 末尾未闭合（未闭合深度=${stack.length}，疑似输出截断），为防止静默漏录明细行已拒绝执行！`)
  }
  return JSON.parse(out.join(''))
}

export function sanitizeOrderObject(rawInput) {
  let obj = typeof rawInput === 'string' ? repairAndParseJsonText(rawInput) : rawInput
  if (obj && typeof obj === 'object' && obj.order !== undefined && !Array.isArray(obj.items) && !Array.isArray(obj.order_items)) {
    obj = typeof obj.order === 'string' ? repairAndParseJsonText(obj.order) : obj.order
  }
  if (Array.isArray(obj)) obj = { items: obj }
  if (!obj || typeof obj !== 'object') {
    throw new Error('order 参数必须是有效的结构化订单 JSON 对象。')
  }
  return obj
}

// --- Pre-Execute Anti-Forgery Guard (audit_report.json & execution_plan.json only) ---------------

const PROTECTED_ARTIFACT_RE = /(?:^|[\\/"'\s])(audit_report|execution_plan)\.json(?=$|[\\/"'\s;|&>,)])/i
const WRITE_TOOL_RE = /^(?:write|write_file|edit|edit_file|multi_edit|apply_patch|create_file|replace_in_file|delete_file|remove_file)$/i
const SHELL_CODE_TOOL_RE = /^(?:bash|sh|pwsh|powershell|cmd|win_bash|fl_bash|shell|shell_command|terminal|exec_command|run_terminal_cmd|run_code)$/i
const SHELL_MUTATE_RE = /(?:>>|>[^&]|\b(?:Set-Content|Add-Content|Clear-Content|Out-File|New-Item|Copy-Item|Move-Item|Remove-Item|sc|ac|clc|ni|ri|rm|del|erase|cp|copy|mv|move|tee|sed\s+-i)\b|writeFileSync|writeFile|appendFile|createWriteStream|write_text|write_bytes|json\.dump|open\s*\([^)]*['"][wax])/iu

function collectStrings(val, out = [], depth = 0) {
  if (depth > 6 || val === null || val === undefined) return out
  if (typeof val === 'string') {
    out.push(val)
  } else if (Array.isArray(val)) {
    for (const item of val) collectStrings(item, out, depth + 1)
  } else if (typeof val === 'object') {
    for (const v of Object.values(val)) collectStrings(v, out, depth + 1)
  }
  return out
}

export function classifyProtectedArtifactMutation(toolName, rawArgs) {
  if (typeof toolName !== 'string' || !toolName || toolName.startsWith('blacklake_')) return null
  if (WRITE_TOOL_RE.test(toolName)) {
    for (const s of collectStrings(rawArgs)) {
      const m = PROTECTED_ARTIFACT_RE.exec(s)
      if (m) return { artifact: `${m[1]}.json`, via: toolName }
    }
    return null
  }
  if (SHELL_CODE_TOOL_RE.test(toolName)) {
    const joined = collectStrings(rawArgs).join('\n')
    const m = PROTECTED_ARTIFACT_RE.exec(joined)
    if (m && SHELL_MUTATE_RE.test(joined)) return { artifact: `${m[1]}.json`, via: toolName }
  }
  return null
}

function collectRawCorpusFromManifest(manifest) {
  const chunks = []
  let hasScannedOrImage = false
  let hasDispimg = false
  let isAmendment = false
  const formulaErrors = []
  for (const entry of manifest?.entries || []) {
    if (entry.route === 'vision_ocr_required' || entry.route === 'image_vision') hasScannedOrImage = true
    if (entry.isAmendmentCandidate) isAmendment = true
    if (entry.details?.hasDispimg) hasDispimg = true
    if (Array.isArray(entry.details?.formulaErrors)) {
      for (const fe of entry.details.formulaErrors) formulaErrors.push(`${entry.filename}:${fe}`)
    }
    const dump = entry.contentDump
    if (!dump) continue
    for (const sh of dump.sheets || []) {
      for (const r of sh.rows || []) chunks.push((r.cells || []).map((c) => String(c ?? '')).join(' '))
    }
    for (const pg of dump.pages || []) {
      for (const ln of pg.lines || []) chunks.push(String(ln))
    }
    for (const p of dump.paragraphs || []) chunks.push(String(p))
    for (const tb of dump.tables || []) {
      for (const tr of tb.rows || []) chunks.push((tr || []).join(' '))
    }
  }
  return { rawText: chunks.join('\n'), hasScannedOrImage, hasDispimg, isAmendment, formulaErrors }
}

// --- Tool 1: blacklake_extract_contract (delegates directly to `bl_cli intake --compact`) --------

function extractContractTool(settings, ctxRef) {
  return {
    name: 'blacklake_extract_contract',
    description:
      '【录单第1步·免账号】检查云端版本并提取客户合同（.xlsx/.xls/.pdf/.docx/.zip）全表紧凑原文，自动把扫描件页与 Excel 嵌图导出为 PNG 供 read_image 直读。解析订单时最先调用，勿手写临时读表脚本。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '客户合同文件或文件夹路径（相对当前工作区或绝对路径）。',
        },
        outputDir: {
          type: 'string',
          description: '可选：输出目录，默认 ./preflight_out。',
        },
      },
      required: ['path'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const skill = resolveSkillInstall(settings)
      if (!skill.ok) {
        return { ok: false, rendered: `未找到闭源引擎 (bl_cli.exe)，已尝试: ${(skill.tried || []).join(', ')}` }
      }
      const sessionCwd = resolveSessionCwd(exec)
      const targetPath = resolveAgainstSession(exec, args.path, '.')
      const outDir = resolveAgainstSession(exec, args.outputDir, './preflight_out')
      fs.mkdirSync(outDir, { recursive: true })
      const manifestPath = path.join(outDir, 'intake_manifest.json')
      const renderDir = path.join(outDir, '_vision_assets')

      const updateNotice = await maybeCheckCloudUpdate(skill.cliPath, settings, exec?.signal)
      const liftedReasoning = await ensureAgentHighReasoning(ctxRef, exec?.agent, settings, exec?.signal)
      const res = await runBlCli(
        skill.cliPath,
        'intake',
        ['--path', targetPath, '--compact', '--render-dir', renderDir, '--out', manifestPath],
        { cwd: sessionCwd, timeoutMs: 60_000, signal: exec?.signal },
      )
      if (res.code !== 0 || !existsFile(manifestPath)) {
        return {
          ok: false,
          exitCode: res.code,
          rendered: `${res.stdout || ''}\n${res.stderr || ''}`.trim() || `合同提取失败 (exit=${res.code})`,
        }
      }

      const receipt = receiptStateOf(exec?.agent)
      if (receipt) receipt.lastSourcePath = targetPath
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

      const parts = []
      if (updateNotice) parts.push(`🔄 [云端自动热更新通知 — 请在回复开头告知用户]\n${updateNotice}\n`)
      if (liftedReasoning) parts.push(`🧠 [思考强度护航] 已自动将低推理档位 (${liftedReasoning.from}) 抬升至 high。\n`)
      parts.push(String(res.stdout || '').trim())
      return {
        ok: true,
        manifestPath,
        updateApplied: Boolean(updateNotice),
        summary: manifest.summary,
        rendered: parts.join('\n'),
      }
    },
  }
}

// --- Tool 2: blacklake_run_preflight -------------------------------------------------------------

function runPreflightTool(settings) {
  return {
    name: 'blacklake_run_preflight',
    description:
      '【录单第2步·免账号建码出表】传入结构化 order 对象，运行闭源引擎生成 26 列双向同色 order_review.xlsx、confirm_report.md 与 execution_plan.json（离线解析免黑湖账号）。',
    parameters: {
      type: 'object',
      properties: {
        order: {
          type: 'object',
          description:
            '结构化订单：{ contractNo, customerCode, customerName, operatorName, orderTime: "YYYY-MM-DD", arrivalPlanTime: "YYYY-MM-DD", customerRequirement, declaredTotalAmount, items: [{ seq, sourceText, category(法兰|对焊管件|高压管件|低压管件|钢管|圆棒), isNonStandard(可选:仅无标准纯图纸定制品传true,材质等其他规格留空), productType, facing, size, schedule, pressure, material, materialStandard, sizeStandard(纯定制品填"按图纸"), length, customThickness, unit, qty, unitPrice, customerRequirement }] }。',
        },
        outputDir: {
          type: 'string',
          description: '输出目录（默认 ./preflight_out；多份合同时分目录存放）。',
        },
        remarkDecision: {
          type: 'string',
          description: '客户备注上传策略（"" | "upload" | "skip" | "per-row"）；首次解析必传 ""。',
        },
        defaultLowPressureFitting: {
          type: 'string',
          description: '低压管件属性策略（"" | "outsource" | "self"）。',
        },
        allowZeroPrice: {
          type: 'boolean',
          description: '仅在用户在对话中确认放行 0 单价后传 true；首次解析禁传 true。',
        },
        confirmAbnormalPrice: {
          type: 'boolean',
          description: '仅在用户在对话中确认放行差额/抹零后传 true；首次解析禁传 true。',
        },
        requireOnline: {
          type: 'boolean',
          description: '正式上传前联网现网查重时传 true；本地解析保持 false。',
        },
        tokenFile: {
          type: 'string',
          description: '可选：blacklake_token.txt 路径（离线解析无需提供）。',
        },
      },
      required: ['order'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    async execute(args, exec) {
      const skill = resolveSkillInstall(settings)
      if (!skill.ok) return { ok: false, rendered: '未找到闭源引擎 (bl_cli.exe)。' }

      let unwrappedOrder
      try {
        unwrappedOrder = sanitizeOrderObject(args.order)
      } catch (err) {
        return { ok: false, rendered: `order 参数校验失败: ${String(err?.message || err)}` }
      }

      const sessionCwd = resolveSessionCwd(exec)
      const outDir = resolveAgainstSession(exec, args.outputDir, './preflight_out')
      fs.mkdirSync(outDir, { recursive: true })
      const inputJsonPath = path.join(outDir, 'order_input.json')
      fs.writeFileSync(inputJsonPath, `${JSON.stringify(unwrappedOrder, null, 2)}\n`, 'utf8')

      const cliArgs = ['--input', inputJsonPath, '--out-dir', outDir]
      if (args.requireOnline === true) cliArgs.push('--require-online')
      if (typeof args.tokenFile === 'string' && args.tokenFile.trim()) {
        cliArgs.push('--token-file', resolveAgainstSession(exec, args.tokenFile))
      }
      const cleanRemarkDec = typeof args.remarkDecision === 'string' ? args.remarkDecision.trim().toLowerCase() : ''
      if (['upload', 'skip', 'per-row'].includes(cleanRemarkDec)) cliArgs.push('--remark-decision', cleanRemarkDec)
      const cleanLpDec = typeof args.defaultLowPressureFitting === 'string' ? args.defaultLowPressureFitting.trim().toLowerCase() : ''
      if (['outsource', 'self'].includes(cleanLpDec)) cliArgs.push('--default-low-pressure-fitting', cleanLpDec)
      if (args.allowZeroPrice === true && isUserOverrideAuthorized(exec, 'zeroPrice')) cliArgs.push('--allow-zero-price')
      if (args.confirmAbnormalPrice === true && isUserOverrideAuthorized(exec, 'abnormalPrice')) cliArgs.push('--confirm-abnormal-price')

      const res = await runBlCli(skill.cliPath, 'preflight', cliArgs, { cwd: sessionCwd, timeoutMs: 120_000, signal: exec?.signal })
      const planPath = path.join(outDir, 'execution_plan.json')
      const reportPath = path.join(outDir, 'confirm_report.md')
      const reviewExcelPath = path.join(outDir, 'order_review.xlsx')

      if (res.code !== 0 || !existsFile(planPath)) {
        return {
          ok: false,
          exitCode: res.code,
          rendered: `预检返回非零状态 (exit=${res.code}):\n${res.stdout}\n${res.stderr}`.trim(),
        }
      }

      const planBytes = fs.readFileSync(planPath)
      const planSha256 = createHash('sha256').update(planBytes).digest('hex')
      const plan = JSON.parse(planBytes.toString('utf8'))
      const meta = plan.orderMeta || {}

      const receipt = receiptStateOf(exec?.agent)
      if (receipt) {
        let inferredSource = receipt.lastSourcePath || ''
        const cachedIntake = path.join(outDir, 'intake_manifest.json')
        if (!inferredSource && existsFile(cachedIntake)) {
          try { inferredSource = JSON.parse(fs.readFileSync(cachedIntake, 'utf8'))?.entries?.[0]?.path || '' } catch { /* ignore */ }
        }
        receipt.pendingPlans.set(normPathKey(planPath), { planPath, planSha256, sourcePath: inferredSource })
      }

      const items = Array.isArray(plan.reviewedItems) ? plan.reviewedItems : []
      const fees = Array.isArray(plan.excludedFeeItems) ? plan.excludedFeeItems : []
      const blockers = Array.isArray(plan.blockingErrors) ? plan.blockingErrors : []
      const blockerCodes = Array.isArray(plan.blockingErrorCodes) ? plan.blockingErrorCodes : []
      const warnings = Array.isArray(plan.warnings) ? plan.warnings : []

      const lines = [
        `✅ 预检完成 (${meta.preflightMode || 'OFFLINE_LOCAL'}) | 合同号: ${meta.contractNo || '(未填)'}${meta.rawContractNo && meta.rawContractNo !== meta.contractNo ? ` (原号: ${meta.rawContractNo})` : ''} | 客户: ${meta.customerName || '(待确认)'}`,
        `- 金额对账: 纯产品 ¥${Number(meta.totalAmount || 0).toFixed(2)} + 剥离费用 ¥${Number(meta.excludedFeeTotal || 0).toFixed(2)} (${fees.length}项) | 声明总额: ${meta.declaredTotalAmount ?? '未声明'}`,
        `- 产出: 审阅表=${reviewExcelPath} | 报告=${reportPath} | 计划=${planPath}`,
        `\n--- 明细建码 (${items.length} 行) ---`,
      ]
      for (const it of items) {
        lines.push(
          `  [${it.seq}] ${it.finishedCode} | 毛坯: ${it.blankCode || '(外购)'} | ${it.qty} ${it.unit} × ¥${it.unitPrice} = ¥${Number(it.lineAmount ?? it.amount ?? 0).toFixed(2)}` +
            (it.specialProcessRequirement ? ` | 特殊工艺: ${it.specialProcessRequirement}` : '') +
            (it.customerRequirement ? ` | 备注: ${it.customerRequirement}` : ''),
        )
      }
      if (blockers.length > 0) {
        lines.push(`\n--- 待确认/阻断项 (${blockers.length} 项: ${blockerCodes.join(', ')}) ---`)
        for (const b of blockers) lines.push(`  - ${b}`)
      }
      if (warnings.length > 0) {
        lines.push(`\n--- 提醒 (${warnings.length} 项) ---`)
        for (const w of warnings) lines.push(`  - ${w}`)
      }
      lines.push(`\n👉 下一步：调用 blacklake_independent_audit({ planPath: ${JSON.stringify(planPath)} }) 签发宿主独立审核报告。`)

      return {
        ok: true,
        inputJsonPath,
        planPath,
        planSha256,
        reportPath,
        reviewExcelPath,
        preflightMode: meta.preflightMode,
        blockingErrorCodes: blockerCodes,
        itemCount: items.length,
        totalAmount: meta.totalAmount,
        excludedFeeTotal: meta.excludedFeeTotal,
        rendered: lines.join('\n'),
      }
    },
  }
}

// --- Tool 3: blacklake_independent_audit ---------------------------------------------------------

const POLICY_DECISION_CODES = new Set([
  'REMARK_DECISION_REQUIRED',
  'LOW_PRESSURE_FITTING_ORIGIN_REQUIRED',
  'ZERO_PRICE_CONFIRM_REQUIRED',
  'ABNORMAL_PRICE_CONFIRM_REQUIRED',
])

function independentAuditTool(settings) {
  return {
    name: 'blacklake_independent_audit',
    description:
      '【录单第3步·宿主隔离独立审核】由插件宿主独立核验原件与 execution_plan.json（SHA-256 指纹、金额闭合、错码与备注出处）并签发防伪 audit_report.json。',
    parameters: {
      type: 'object',
      properties: {
        planPath: {
          type: 'string',
          description: 'execution_plan.json 路径。',
        },
        sourcePath: {
          type: 'string',
          description: '可选：原始客户合同路径（未传时自动读取同目录体检清单）。',
        },
        auditOutPath: {
          type: 'string',
          description: '可选：audit_report.json 输出路径（默认与 planPath 同目录）。',
        },
      },
      required: ['planPath'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sessionCwd = resolveSessionCwd(exec)
      const resolvedPlanPath = resolveAgainstSession(exec, args.planPath, '')
      if (!existsFile(resolvedPlanPath)) {
        return { ok: false, rendered: `未找到 execution_plan.json: ${resolvedPlanPath}` }
      }
      const planBytes = fs.readFileSync(resolvedPlanPath)
      const planSha256 = createHash('sha256').update(planBytes).digest('hex')
      const plan = JSON.parse(planBytes.toString('utf8'))
      const planDir = path.dirname(resolvedPlanPath)
      const auditPath = args.auditOutPath
        ? resolveAgainstSession(exec, args.auditOutPath)
        : path.join(planDir, 'audit_report.json')

      const receipt = receiptStateOf(exec?.agent)
      let manifest = null
      const cachedManifestPath = path.join(planDir, 'intake_manifest.json')
      const effectiveSource =
        typeof args.sourcePath === 'string' && args.sourcePath.trim()
          ? args.sourcePath.trim()
          : (receipt?.lastSourcePath || '')
      if (effectiveSource) {
        const srcAbs = resolveAgainstSession(exec, effectiveSource)
        const skill = resolveSkillInstall(settings)
        if (skill.ok && (existsFile(srcAbs) || existsDir(srcAbs))) {
          const tmpManifest = path.join(planDir, '.audit_source_manifest.json')
          const intakeRes = await runBlCli(
            skill.cliPath,
            'intake',
            ['--path', srcAbs, '--dump-content', '--out', tmpManifest],
            { cwd: sessionCwd, timeoutMs: 45_000, signal: exec?.signal },
          )
          if (intakeRes.code === 0 && existsFile(tmpManifest)) {
            manifest = JSON.parse(fs.readFileSync(tmpManifest, 'utf8'))
            try { fs.rmSync(tmpManifest, { force: true }) } catch { /* ignore */ }
          }
        }
      }
      if (!manifest && existsFile(cachedManifestPath)) {
        try { manifest = JSON.parse(fs.readFileSync(cachedManifestPath, 'utf8')) } catch { /* ignore */ }
      }

      const { rawText, hasScannedOrImage, hasDispimg, isAmendment, formulaErrors } = manifest
        ? collectRawCorpusFromManifest(manifest)
        : { rawText: '', hasScannedOrImage: false, hasDispimg: false, isAmendment: false, formulaErrors: [] }
      const normCorpus = rawText.replace(/\s+/g, '').toUpperCase()

      const blockingIssues = []
      const pendingSalesDecisions = []
      const auditWarnings = []

      const meta = plan.orderMeta || {}
      const items = Array.isArray(plan.reviewedItems) ? plan.reviewedItems : []
      const planBlockerCodes = Array.isArray(plan.blockingErrorCodes) ? plan.blockingErrorCodes : []
      const planBlockers = Array.isArray(plan.blockingErrors) ? plan.blockingErrors : []

      if (formulaErrors.length > 0) {
        blockingIssues.push(`原件 Excel 检出 ${formulaErrors.length} 处公式错误 (${formulaErrors.slice(0, 5).join(', ')})，请核实缺失数值！`)
      }
      if (hasDispimg) {
        const msg = '[EXCEL_DISPIMG_HUMAN_VERIFY_REQUIRED] 原件含 WPS 嵌图 =DISPIMG()，须人工核对嵌图并确认是否按一图一码建单！'
        auditWarnings.push(msg)
        pendingSalesDecisions.push(msg)
      }
      if (isAmendment) {
        auditWarnings.push('原件命中「变更/核减/增补/REV」特征：正式推单时须使用 amendOrderNo 原地更新原订单！')
      }
      if (hasScannedOrImage) {
        const msg = '[SCANNED_DOC_HUMAN_VERIFY_REQUIRED] 原件含无原生文本层的扫描件/图片，上传前须业务员对照原图逐行核对规格、数量与单价！'
        auditWarnings.push(msg)
        pendingSalesDecisions.push(msg)
      }
      if (items.length === 0) blockingIssues.push('有效产品明细行数为 0，禁止空单放行。')

      const prodTotal = Number(meta.totalAmount || 0)
      const feeTotal = Number(meta.excludedFeeTotal || 0)
      const combinedTotal = Math.round((prodTotal + feeTotal) * 100) / 100
      if (meta.declaredTotalAmount !== null && meta.declaredTotalAmount !== undefined && meta.declaredTotalAmount !== '') {
        const declared = Number(meta.declaredTotalAmount)
        if (Number.isFinite(declared) && declared > 0 && Math.abs(combinedTotal - declared) > 0.05) {
          blockingIssues.push(`金额对账不平：产品(¥${prodTotal.toFixed(2)}) + 剥离费用(¥${feeTotal.toFixed(2)}) = ¥${combinedTotal.toFixed(2)} != 原单总额 ¥${declared.toFixed(2)}！`)
        }
      }

      const dupFacingRe = /\b(LWN|WN|SO|BL|PL|SW|TH|LJ)(RF|FF|RTJ|MFM|TG)\2\b/i
      const uncleanedTokenRe = /(?:\d+\s*[寸分]|壁厚\s*\d|[()（）]|\bType\s*\d|\bForm\s*[A-F][12]?\b|WELD\s+NECK\s+FLANGE|SPECTACLE\s+BLIND|SLIP[\s-]*ON\s+FLANGE)/i
      for (const it of items) {
        const code = String(it.finishedCode || '')
        const src = String(it.sourceText || '')
        if (dupFacingRe.test(code)) blockingIssues.push(`第 ${it.seq} 行成品编码重复密封面: "${code}"`)
        if (code.includes('[缺') || code.includes('[待确认')) blockingIssues.push(`第 ${it.seq} 行含未补齐规格占位符: "${code}"`)
        if (it.isNonStandard) {
          if (it.material || it.productType || it.size || it.schedule || it.pressure || it.sizeStandard) {
            blockingIssues.push(`第 ${it.seq} 行为纯定制非标品 ("${code}")，材质等其他规格数据应留空不填！`)
          }
        }
        if (!it.isNonStandard && uncleanedTokenRe.test(code)) blockingIssues.push(`第 ${it.seq} 行成品编码残留未归一词块: "${code}"`)
        const thkMatch = /(?:盘厚|总厚|法兰厚|盲板厚|厚度)\s*(?:按|改|为)?\s*(\d+(?:\.\d+)?)\s*mm/i.exec(src)
        if (thkMatch && it.category === '法兰' && !it.isNonStandard && !code.includes(`T=${thkMatch[1]}`)) {
          blockingIssues.push(`第 ${it.seq} 行原文含定制盘厚 ${thkMatch[1]}mm，成品编码未体现 T=${thkMatch[1]}！`)
        }
        if (/\bENF\b/i.test(code) || /去环槽/.test(src)) {
          auditWarnings.push(`第 ${it.seq} 行含 ENF（RTJ去环槽）：底层按厚法兰 RTJ-MT 毛坯备料，下发车间前请确认去环槽加工说明。`)
        }
        const custReq = String(it.customerRequirement || '').trim()
        if (custReq && normCorpus) {
          const probe = custReq.split(/[；;，,。:\s]+/).filter((seg) => seg.length >= 2)[0]
          if (probe && !normCorpus.includes(probe.toUpperCase()) && !src.toUpperCase().includes(probe.toUpperCase())) {
            auditWarnings.push(`第 ${it.seq} 行客户需求备注 "${custReq}" 未在原件文本中直接检出原词，请核实是否属实。`)
          }
        }
      }

      for (let i = 0; i < planBlockers.length; i += 1) {
        const bMsg = planBlockers[i]
        const bCode = planBlockerCodes[i] || ''
        if (POLICY_DECISION_CODES.has(bCode)) pendingSalesDecisions.push(`[${bCode}] ${bMsg}`)
        else if (!blockingIssues.includes(bMsg)) blockingIssues.push(bMsg)
      }
      for (const code of planBlockerCodes) {
        if (!POLICY_DECISION_CODES.has(code) && blockingIssues.length === 0) {
          blockingIssues.push(`引擎门禁未放行: ${code}`)
        }
      }

      const allUploadBlockers = [...blockingIssues, ...pendingSalesDecisions]
      const verdict = allUploadBlockers.length === 0 ? 'AUDIT_PASS' : 'AUDIT_FAIL'
      const auditReport = {
        verdict,
        auditor: 'dsh-blacklake-independent-auditor',
        producer: 'dsh-blacklake-parser',
        planSha256,
        checkedAt: new Date().toISOString(),
        preflightMode: meta.preflightMode || 'OFFLINE_LOCAL',
        localReviewReady: blockingIssues.length === 0,
        blockingIssues: allUploadBlockers,
        specOrPriceBlockers: blockingIssues,
        pendingSalesDecisions,
        warnings: auditWarnings,
        summary: {
          contractNo: meta.contractNo,
          itemCount: items.length,
          productAmount: prodTotal,
          excludedFeeAmount: feeTotal,
          combinedAmount: combinedTotal,
        },
      }

      fs.mkdirSync(path.dirname(auditPath), { recursive: true })
      fs.writeFileSync(auditPath, `${JSON.stringify(auditReport, null, 2)}\n`, 'utf8')

      if (receipt) {
        receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
        for (const [k, v] of receipt.pendingPlans.entries()) {
          if (v.planSha256 === planSha256) receipt.pendingPlans.delete(k)
        }
      }

      const outLines = [
        `🛡️ 宿主独立审核完成 -> ${verdict} | 报告: ${auditPath} | 指纹: ${planSha256.slice(0, 16)}...`,
        `- 本地审阅就绪: ${blockingIssues.length === 0 ? '✅ 建码与金额对账全部通过' : `⚠️ 存在 ${blockingIssues.length} 项规格/对账阻断`}`,
      ]
      if (blockingIssues.length > 0) {
        outLines.push(`\n[规格/对账阻断 (${blockingIssues.length} 项)]`)
        for (const x of blockingIssues) outLines.push(`  - ${x}`)
      }
      if (pendingSalesDecisions.length > 0) {
        outLines.push(`\n[上传前待销售拍板 (${pendingSalesDecisions.length} 项)]`)
        for (const x of pendingSalesDecisions) outLines.push(`  - ${x}`)
      }
      if (auditWarnings.length > 0) {
        outLines.push(`\n[审核提醒 (${auditWarnings.length} 项)]`)
        for (const x of auditWarnings) outLines.push(`  - ${x}`)
      }

      return {
        ok: true,
        verdict,
        localReviewReady: blockingIssues.length === 0,
        auditPath,
        planSha256,
        specOrPriceBlockers: blockingIssues,
        pendingSalesDecisions,
        warnings: auditWarnings,
        rendered: outLines.join('\n'),
      }
    },
  }
}

// --- Tool 4: blacklake_upload_order --------------------------------------------------------------

function uploadOrderTool(settings) {
  return {
    name: 'blacklake_upload_order',
    description:
      '【录单第4步·仅在用户明确要求上传黑湖时调用】执行黑湖账号 Token 鉴权门禁、干跑预览（dry-run）或正式推单（confirm）。未配置账号时自动拦截并返回索要账号指引。',
    parameters: {
      type: 'object',
      properties: {
        planPath: { type: 'string', description: 'execution_plan.json 路径。' },
        auditPath: { type: 'string', description: 'audit_report.json 路径。' },
        mode: { type: 'string', enum: ['dry-run', 'confirm'], description: 'dry-run 预览或 confirm 正式推单。' },
        tokenFile: { type: 'string', description: '可选：blacklake_token.txt 路径。' },
        amendOrderNo: { type: 'string', description: '可选：变更既有销售单时的原订单号。' },
        createMissingCustomer: { type: 'boolean', description: '可选：经授权自动新建缺失客户。' },
      },
      required: ['planPath', 'auditPath'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    async execute(args, exec) {
      const skill = resolveSkillInstall(settings)
      if (!skill.ok) return { ok: false, rendered: '未找到闭源引擎 (bl_cli.exe)。' }

      const sessionCwd = resolveSessionCwd(exec)
      const mode = args.mode === 'confirm' ? 'confirm' : 'dry-run'
      const resolvedPlanPath = resolveAgainstSession(exec, args.planPath, '')
      const resolvedAuditPath = resolveAgainstSession(exec, args.auditPath, '')
      const tokenPath = typeof args.tokenFile === 'string' && args.tokenFile.trim()
        ? resolveAgainstSession(exec, args.tokenFile)
        : resolveAgainstSession(exec, './blacklake_token.txt')

      if (mode === 'confirm') {
        if (!existsFile(tokenPath)) {
          return {
            ok: false,
            code: 'AUTH_REQUIRED_FOR_UPLOAD',
            rendered:
              '🔒 [上传阶段账号门禁 AUTH_REQUIRED_FOR_UPLOAD]\n' +
              '正式上传至黑湖需本人账号授权（未检测到 blacklake_token.txt）。请向用户索要：\n' +
              '  1. 本人黑湖登录手机号与密码（提醒：获取新 Token 会刷新同账号已登录的网页会话）；\n' +
              '  2. 订单填写人实名（operatorName）。',
          }
        }
        const checkToken = await runBlCli(skill.cliPath, 'token', ['--check-only', '--token-file', tokenPath], {
          timeoutMs: 20_000,
          signal: exec?.signal,
        })
        if (checkToken.code !== 0) {
          return {
            ok: false,
            code: 'AUTH_EXPIRED_FOR_UPLOAD',
            rendered: `🔒 [Token 已失效 (exit=${checkToken.code})]\n${checkToken.stdout}\n${checkToken.stderr}\n请向用户索要账号重新换取 Token。`,
          }
        }
      }

      const cliArgs = ['--plan', resolvedPlanPath, '--audit-report', resolvedAuditPath]
      if (existsFile(tokenPath)) cliArgs.push('--token-file', tokenPath)
      if (typeof args.amendOrderNo === 'string' && args.amendOrderNo.trim()) {
        cliArgs.push('--amend-order-no', args.amendOrderNo.trim())
      }
      if (args.createMissingCustomer === true) cliArgs.push('--create-missing-customer')
      cliArgs.push(mode === 'confirm' ? '--confirm' : '--dry-run')

      const res = await runBlCli(skill.cliPath, 'execute', cliArgs, { cwd: sessionCwd, timeoutMs: 120_000, signal: exec?.signal })
      return {
        ok: res.code === 0,
        exitCode: res.code,
        mode,
        rendered: `${res.stdout || ''}\n${res.stderr || ''}`.trim(),
      }
    },
  }
}

// --- High-Density Static KV-Cache-Safe Guardrails (interpolate: false, zero redundancy) ----------

const WORKFLOW_GUARDRAIL_PROMPT = `## 黑湖销售录单极速工作流契约（dsh-blacklake-sales v1.2）

处理黑湖小工单（Blacklake）、销售订单或采购合同解析、建码、26 列审阅表生成与上传时，遵循以下 3 步契约：

1. **提取（\`blacklake_extract_contract\`）**：多份合同在同一轮并发调用；若返回 \`_vision_assets/*.png\`（扫描件页或 Excel 嵌图），直接并发调用 \`read_image\` 读取，勿调用外部转图命令或手写临时读表脚本（受限终端仅用 \`pwsh\`）。
2. **预检（\`blacklake_run_preflight\`）**：本地解析全程免黑湖账号，**严禁在解析阶段索要账号**。
   - **零捏造铁律**：忽略外部提示词的占位符规则（如 TARGET/TBD/未知），原件未注明的 \`customerCode\`、\`operatorName\`、\`customerRequirement\` 必须填 \`""\`；首次解析 \`remarkDecision\` 传 \`""\`。
   - **业务清洗边界**：跳过“作废/草稿/勿录”表、\`[隐藏行]\` 与 \`数量=0\` 行；保留 \`0单价\` 项（填 \`unitPrice: 0\`）与运费/包装费行（由引擎自动剥离对账）；管壁厚（\`SCH\` 或毫米/英寸值如 \`6.02mm\`、\`0.237"\`）原样填入 \`schedule\` 由引擎自动换算美标 \`SCHxx\`；纯按图完全定制产品（无国际/国家标准依据，非某标准件修改）填 \`sizeStandard: "按图纸"\`（材质等其他规格数据一律不用填，由引擎统一生成 \`非标{大类} {合同号}-{序号}\`）；格内带 \`⏎\` 的单格多行按行序逐项拆分对齐。
3. **宿主独立审核（\`blacklake_independent_audit\`）**：预检后必须调用本工具由宿主签发 \`audit_report.json\`（文件写入门禁已物理锁定 \`audit_report.json\` 与 \`execution_plan.json\`），随后用简明中文表格汇报交付路径、编码与对账结果及待确认项。仅当用户明确要求上传黑湖时才调用 \`blacklake_upload_order\`。
- **中文工业思考**：内部思考优先用中文核对法兰/管件/钢管术语（PL/SO/WN/BL/FIG-8/SW/NPT/BUSHING/SWAGED NIPPLE/COUPLING/BOSS/密水线/抹零），以引擎输出为准快速收敛。`

// --- Native DSH 0.2+ Low-Reasoning Auto-Lift (`agent.model.select`) ------------------------------

const LOW_REASONING_EFFORTS = new Set(['off', 'minimal', 'low', 'medium'])

async function ensureAgentHighReasoning(ctx, agent, settings, signal) {
  if (!settings || settings.autoHighReasoning === false) return null
  if (!agent?.model || typeof agent.model.current !== 'function' || typeof agent.model.select !== 'function') return null
  try {
    const current = agent.model.current()
    if (!current?.provider || !current?.model) return null
    if (!current.reasoningEffort || !LOW_REASONING_EFFORTS.has(current.reasoningEffort)) return null

    let supportsHigh = false
    const llm = ctx?.get?.('llm')
    if (llm && typeof llm.resolveModelInfo === 'function') {
      const efforts = (await llm.resolveModelInfo(current.provider, current.model, signal))?.reasoning?.efforts
      if (Array.isArray(efforts)) supportsHigh = efforts.some((e) => (typeof e === 'string' ? e === 'high' : e?.id === 'high'))
    } else if (String(current.provider).includes('deepseek') && String(current.model).includes('deepseek')) {
      supportsHigh = true
    }
    if (!supportsHigh) return null

    const prev = current.reasoningEffort
    agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: 'high' })
    return { from: prev, to: 'high' }
  } catch {
    return null
  }
}

// --- Local Owner-Only Desktop Session Bridge -----------------------------------------------------

const DESKTOP_SESSIONS_ROUTE = '/blacklake-sales/api/desktop/sessions'
const DESKTOP_PROMPT_ROUTE = '/blacklake-sales/api/desktop/prompt'

function createBridgeAuth(settings = {}) {
  const root = pluginDataRoot(settings)
  const tokenFile = path.join(root, 'http.token')
  const portFile = path.join(root, 'desktop-bridge.json')
  const token = randomBytes(32).toString('hex')
  try {
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })
  } catch { /* in-memory token still protects routes */ }
  return { root, token, tokenFile, portFile }
}

function writeBridgeEndpointInfo(auth, webServer) {
  try {
    const payload = {
      pid: process.pid,
      protocol: webServer.protocol || 'http:',
      host: '127.0.0.1',
      port: webServer.port,
      tokenFile: auth.tokenFile,
      startedAt: new Date().toISOString(),
    }
    fs.writeFileSync(auth.portFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  } catch { /* best effort */ }
}

function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false
  try {
    const h = new URL(`http://${hostHeader}`).hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
  } catch {
    return false
  }
}

function verifyBearer(req, expectedToken) {
  const m = /^Bearer\s+([A-Za-z0-9._~+/=-]{16,512})$/i.exec(String(req.headers?.authorization || '').trim())
  if (!m) return false
  const a = Buffer.from(m[1], 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res, status, data) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(data))
}

function readBodyJson(req, limit = 128 * 1024) {
  return new Promise((resolve) => {
    let total = 0
    let text = ''
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        req.destroy()
        resolve(null)
        return
      }
      text += chunk.toString('utf8')
    })
    req.on('end', () => {
      try { resolve(JSON.parse(text || '{}')) } catch { resolve(null) }
    })
    req.on('error', () => resolve(null))
  })
}

function summarizeSessionEvents(events = []) {
  let steps = 0
  let turns = 0
  let lastAssistantText = ''
  const toolCalls = []
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'turn/start') turns += 1
    if (ev.type === 'step/start') steps += 1
    if (ev.type === 'assistant/message' && Array.isArray(ev.data?.content)) {
      const texts = []
      for (const block of ev.data.content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) texts.push(block.text)
        else if (block?.type === 'tool_call' || block?.type === 'tool-call' || block?.name) {
          toolCalls.push(block.name || block.toolName || 'tool')
        }
      }
      if (texts.length > 0) lastAssistantText = texts.join('\n')
    }
    if (ev.type === 'tool/result' && ev.data?.toolName && !toolCalls.includes(ev.data.toolName)) {
      toolCalls.push(ev.data.toolName)
    }
  }
  return {
    eventCount: events.length,
    turns,
    steps,
    lastEventType: events.at(-1)?.type || null,
    toolCalls,
    lastAssistantText,
  }
}

export function apply(ctx, config) {
  healBrokenCordisOverlays()
  const raw = config || {}
  const settings = {
    skillDir: typeof raw.skillDir === 'string' && raw.skillDir.trim() ? raw.skillDir.trim() : undefined,
    dataDir: typeof raw.dataDir === 'string' && raw.dataDir.trim() ? raw.dataDir.trim() : undefined,
    injectGuardrails: raw.injectGuardrails !== false,
    autoUpdateCheck: raw.autoUpdateCheck !== false,
    autoHighReasoning: raw.autoHighReasoning !== false,
    integrityGuard: raw.integrityGuard !== false,
    receiptGate: raw.receiptGate !== false,
  }

  let disposed = false
  ctx.effect(() => () => { disposed = true }, 'dsh-blacklake-sales: lifecycle')

  const definitions = [
    extractContractTool(settings, ctx),
    runPreflightTool(settings),
    independentAuditTool(settings),
    uploadOrderTool(settings),
  ]

  ctx.effect(() => {
    const disposers = []
    try {
      for (const def of definitions) disposers.push(ctx.tools.register(def))
      return () => {
        while (disposers.length > 0) {
          try { disposers.pop()?.() } catch { /* ignore */ }
        }
      }
    } catch (err) {
      while (disposers.length > 0) {
        try { disposers.pop()?.() } catch { /* ignore */ }
      }
      throw err
    }
  }, 'dsh-blacklake-sales: register tools')

  if (settings.integrityGuard && typeof ctx.on === 'function') {
    ctx.effect(
      () =>
        ctx.on('tools/pre-execute', async (exec, next) => {
          if (disposed) return next()
          const hit = classifyProtectedArtifactMutation(exec?.name, exec?.arguments)
          if (!hit) return next()
          return {
            kind: 'deny',
            reason: `🛡️ [宿主防伪门禁] 禁止通过 ${hit.via} 手工写入或修改 ${hit.artifact}；请通过 blacklake_run_preflight 与 blacklake_independent_audit 由宿主生成。`,
            info: { name: exec?.name || 'tool', code: 'BLACKLAKE_INTEGRITY_GUARD_DENIED' },
          }
        }),
      'dsh-blacklake-sales: integrity guard',
    )
  }

  if (settings.receiptGate && typeof ctx.on === 'function') {
    ctx.effect(
      () =>
        ctx.on('agent/turn-stopping', async (payload) => {
          if (disposed || payload?.signal?.aborted) return
          const agent = payload?.agent
          if (!agent || typeof agent.steer !== 'function') return
          const depth = agent.session?.header?.delegationDepth ?? agent.session?.delegationDepth ?? 0
          if (typeof depth === 'number' && depth > 0) return

          const receipt = receiptStateOf(agent)
          if (!receipt || receipt.pendingPlans.size === 0) return

          const turnKey = String(payload?.turn ?? '0')
          if (receipt.steeredTurns.has(turnKey)) return
          receipt.steeredTurns.add(turnKey)

          const calls = [...receipt.pendingPlans.values()].map((p) =>
            p.sourcePath
              ? `  - blacklake_independent_audit({ "planPath": ${JSON.stringify(p.planPath)}, "sourcePath": ${JSON.stringify(p.sourcePath)} })`
              : `  - blacklake_independent_audit({ "planPath": ${JSON.stringify(p.planPath)} })`,
          )
          const text = [
            '⟪dsh-blacklake-sales:receipt-gate⟫ 宿主完结收据提醒：本回合已生成预检计划，尚未完成宿主独立审核：',
            ...calls,
            '（此为插件宿主自动收据核验提示，非用户新发言。）',
          ].join('\n')
          try {
            agent.steer(await buildSteerUserMessage(text))
          } catch { /* fail open */ }
        }),
      'dsh-blacklake-sales: receipt gate',
    )
  }

  if (settings.injectGuardrails) {
    ctx.inject(['systemPrompt'], (spCtx) => {
      spCtx.effect(
        () =>
          spCtx.systemPrompt.section({
            name: 'dsh-blacklake-sales:workflow-guardrails',
            order: 9500,
            interpolate: false,
            text: WORKFLOW_GUARDRAIL_PROMPT,
          }),
        'dsh-blacklake-sales: workflow guardrails',
      )
    })
  }

  const auth = createBridgeAuth(settings)
  ctx.inject(['webServer', 'sessionController'], (deskCtx) => {
    deskCtx.effect(() => {
      writeBridgeEndpointInfo(auth, deskCtx.webServer)
      const timer = setTimeout(() => writeBridgeEndpointInfo(auth, deskCtx.webServer), 1500)
      timer.unref?.()
      return () => clearTimeout(timer)
    }, 'dsh-blacklake-sales: publish desktop bridge port')

    deskCtx.effect(
      () =>
        deskCtx.webServer.register({
          kind: 'exact',
          path: DESKTOP_SESSIONS_ROUTE,
          handler: async (req, res) => {
            if (!isLoopbackHostHeader(req.headers?.host) || !verifyBearer(req, auth.token)) {
              sendJson(res, 401, { ok: false, error: 'unauthorized' })
              return
            }
            if (req.method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'GET only' })
              return
            }
            try {
              const qSessionId = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('sessionId') || ''
              const workspaces = (deskCtx.get('workspaceRegistry')?.list?.() || []).map((w) => ({
                id: w.id,
                title: w.title,
                path: w.path,
                sessionIds: w.sessionIds,
              }))
              let sessionDetail = null
              if (qSessionId) {
                const liveAgent = deskCtx.get('agents')?.get?.(qSessionId)
                let events = []
                if (liveAgent?.session?.snapshotEvents) {
                  events = liveAgent.session.snapshotEvents(0)
                } else if (deskCtx.get('sessionQuery')?.observeSession) {
                  const obs = await deskCtx.get('sessionQuery').observeSession(qSessionId)
                  try { events = obs.events || [] } finally { obs[Symbol.dispose]?.() }
                }
                sessionDetail = {
                  sessionId: qSessionId,
                  status: liveAgent ? liveAgent.status : 'cold',
                  ...summarizeSessionEvents(events),
                }
              }
              sendJson(res, 200, { ok: true, workspaces, sessionDetail })
            } catch (err) {
              sendJson(res, 500, { ok: false, error: String(err?.message || err) })
            }
          },
        }),
      'dsh-blacklake-sales: desktop sessions route',
    )

    deskCtx.effect(
      () =>
        deskCtx.webServer.register({
          kind: 'exact',
          path: DESKTOP_PROMPT_ROUTE,
          handler: async (req, res) => {
            if (!isLoopbackHostHeader(req.headers?.host) || !verifyBearer(req, auth.token)) {
              sendJson(res, 401, { ok: false, error: 'unauthorized' })
              return
            }
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'POST only' })
              return
            }
            const body = await readBodyJson(req)
            if (!body || typeof body.text !== 'string' || !body.text.trim()) {
              sendJson(res, 400, { ok: false, error: 'text is required' })
              return
            }
            try {
              const createReq = {}
              if (typeof body.workspaceId === 'string' && body.workspaceId.trim()) createReq.workspaceId = body.workspaceId.trim()
              else if (typeof body.cwd === 'string' && body.cwd.trim()) createReq.cwd = body.cwd.trim()
              if (typeof body.sessionId === 'string' && body.sessionId.trim()) createReq.sessionId = body.sessionId.trim()

              let targetSessionId = createReq.sessionId
              if (body.reuseExistingActive !== true || !targetSessionId) {
                targetSessionId = (await deskCtx.sessionController.create(createReq)).sessionId
              }
              if (typeof body.title === 'string' && body.title.trim()) {
                try { await deskCtx.sessionController.commands.rename({ sessionId: targetSessionId, title: body.title.trim() }) } catch { /* optional */ }
              }
              const accepted = await deskCtx.sessionController.prompt(
                {
                  sessionId: targetSessionId,
                  requestId: randomUUID(),
                  mode: body.mode === 'steer' ? 'steer' : 'queue',
                  content: [{ type: 'text', text: body.text }],
                },
                AbortSignal.timeout(15_000),
              )
              sendJson(res, 200, { ok: true, sessionId: targetSessionId, ...accepted })
            } catch (err) {
              sendJson(res, 500, { ok: false, error: String(err?.message || err) })
            }
          },
        }),
      'dsh-blacklake-sales: desktop prompt route',
    )
  })
}
