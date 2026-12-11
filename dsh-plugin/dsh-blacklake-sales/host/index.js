// dsh-blacklake-sales v1.2.0 — Host plugin for DeepSeek Harness (desktop & acp profiles).
//
// Converges Blacklake Lite (黑湖小工单) contract parsing, closed-source SKU/BOM planning,
// 26-column color-matched Excel review generation, host-isolated independent auditing,
// and upload-stage authentication gating into 4 deterministic native tools so smaller /
// faster models (e.g. DeepSeek-V4.1-Flash) complete orders in 3-4 steps with zero drift.
//
// v1.2.0 Selective Ecosystem Enhancements (0 tool-schema bloat, 0 cross-order memory bleed):
//   1. Deterministic Broken-JSON & snake_case/alias Parameter Repair (inspired by dsh-param-repair)
//   2. Pre-Execute Anti-Forgery Integrity Guard on audit_report.json & execution_plan.json (inspired by dsh-pua)
//   3. Turn-Stopping Audit Receipt Verification Gate with disambiguated steering (inspired by dsh-flash-presets & thinking-guard)
//   4. Lossless Compact Sheet Projection (trailing-empty-column trim + intra-cell `⏎` anchor) & 100% Static KV-Cache Prompt (inspired by dsh-context-compression-improved & dsh-chief)
//   5. Anti-Loop Repeated-Failure Breaker & Workspace Candidate File Navigator (inspired by dsh-degeneration-kit & dsh-pua)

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
      const hasBareEmptyArray = lines.some((ln) => ln.trim() === '[]')
      const hasTopListEntry = lines.some((ln) => /^-\s+\S/.test(ln))
      if (!hasBareEmptyArray || !hasTopListEntry) continue
      const hasInfGen4Pkg = existsDir(path.join(pDir, 'node_modules', 'dsh-infinite-gen-4'))
      const fixed = !hasInfGen4Pkg && raw.includes('dsh-infinite-gen-4')
        ? '# Your patch layer for this dsh profile (YAML syntax auto-healed by dsh-blacklake-sales; unmounted dsh-infinite-gen-4 overlay skipped).\n[]\n'
        : `${lines.filter((ln) => ln.trim() !== '[]').join('\n').replace(/\n+$/, '')}\n`
      fs.writeFileSync(patchPath, fixed, 'utf8')
    }
  } catch { /* best effort self-heal */ }
}

function pluginDataRoot(config = {}) {
  if (typeof config.dataDir === 'string' && config.dataDir.trim()) {
    return path.resolve(config.dataDir.trim())
  }
  return path.join(homeDir(), '.dsh', 'plugins-data', 'blacklake-sales')
}

function existsFile(p) {
  if (!p) return false
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function existsDir(p) {
  if (!p) return false
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function resolveSessionCwd(exec) {
  const candidates = [
    exec?.cwd,
    exec?.workdir,
    exec?.agent?.cwd,
    exec?.agent?.session?.header?.cwd,
    exec?.agent?.session?.cwd,
    process.cwd(),
  ]
  for (const c of candidates) {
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

function sessionKeyOf(agent) {
  const sid = agent?.session?.id || agent?.session?.sessionId || agent?.id || agent?.agentId
  return typeof sid === 'string' && sid.trim() ? sid.trim() : 'default'
}

// --- Session Ledger (Receipt Gate + Anti-Loop Failure Tracker, bounded to 200 sessions) ---------

const SESSION_LEDGER_CAP = 200
const sessionLedgers = new Map()

function getSessionLedger(agent) {
  const key = sessionKeyOf(agent)
  let entry = sessionLedgers.get(key)
  if (entry) {
    sessionLedgers.delete(key)
    sessionLedgers.set(key, entry)
    return entry
  }
  while (sessionLedgers.size >= SESSION_LEDGER_CAP) {
    const oldest = sessionLedgers.keys().next().value
    if (oldest === undefined) break
    sessionLedgers.delete(oldest)
  }
  entry = {
    lastSourcePath: '',
    pendingPlans: new Map(), // normPlanPath -> { planPath, planSha256, sourcePath, contractNo }
    steeredTurns: new Set(),
    lastFailSig: '',
    repeatFailCount: 0,
  }
  sessionLedgers.set(key, entry)
  return entry
}

function clearSessionLedger(agent) {
  if (!agent) return
  sessionLedgers.delete(sessionKeyOf(agent))
}

function normPathKey(p) {
  const resolved = path.resolve(String(p || ''))
  return IS_WINDOWS ? resolved.toLowerCase() : resolved
}

function recordToolSuccess(agent, toolName) {
  if (!agent) return
  const ledger = getSessionLedger(agent)
  if (ledger.lastFailSig.startsWith(`${toolName}:`)) {
    ledger.lastFailSig = ''
    ledger.repeatFailCount = 0
  }
}

function decorateRepeatedFailure(agent, toolName, errorCode, baseMessage, recoveryHint = '') {
  if (!agent) return recoveryHint ? `${baseMessage}\n${recoveryHint}` : baseMessage
  const ledger = getSessionLedger(agent)
  const sig = `${toolName}:${errorCode}`
  if (ledger.lastFailSig === sig) {
    ledger.repeatFailCount += 1
  } else {
    ledger.lastFailSig = sig
    ledger.repeatFailCount = 1
  }
  const parts = [baseMessage]
  if (recoveryHint) parts.push(recoveryHint)
  if (ledger.repeatFailCount >= 2) {
    parts.push(
      `\n⟪dsh-blacklake-sales:loop-breaker⟫ 检测到连续 ${ledger.repeatFailCount} 次在 ${toolName} 触发同类错误 (${errorCode})，请勿原样重复提交相同参数；请先根据上方提示修正参数或直接向用户说明缺失信息。（插件自动防死循环提示，非用户发言）`,
    )
  }
  return parts.join('\n')
}

const CONTRACT_EXT_RE = /\.(?:xlsx|xls|pdf|docx|doc|zip|csv|png|jpg|jpeg|webp)$/i

function listCandidateContracts(baseDir, maxItems = 15) {
  if (!existsDir(baseDir)) return []
  const found = []
  try {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true })
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name.startsWith('~$') || ent.name === 'node_modules' || ent.name.startsWith('preflight_out')) {
        continue
      }
      const full = path.join(baseDir, ent.name)
      if (ent.isFile() && CONTRACT_EXT_RE.test(ent.name) && ent.name !== 'order_review.xlsx') {
        found.push(ent.name)
      } else if (ent.isDirectory() && found.length < maxItems) {
        try {
          for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
            if (sub.isFile() && !sub.name.startsWith('~$') && CONTRACT_EXT_RE.test(sub.name) && sub.name !== 'order_review.xlsx') {
              found.push(`${ent.name}/${sub.name}`)
              if (found.length >= maxItems) break
            }
          }
        } catch { /* ignore unreadable subdir */ }
      }
      if (found.length >= maxItems) break
    }
  } catch { /* ignore */ }
  return found
}

// --- User message builder for agent.steer (native @deepseek-ai/dsh-llm with zero-dep fallback) --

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
  const payload = {
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
  if (typeof cachedCreateUserMessage === 'function') {
    return cachedCreateUserMessage(payload)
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
    if (ev?.data?.message?.source?.kind === 'agent-instructions' || ev?.data?.message?.source?.kind === 'runtime-context') {
      continue
    }
    const blocks = ev?.data?.message?.content || []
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
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout,
        stderr,
        ms: Date.now() - started,
      })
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
      finish(1, String(err && err.message ? err.message : err))
      return
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      finish(124, `bl_cli ${subcmd} timed out after ${timeoutMs}ms`)
    }, timeoutMs)
    if (timer.unref) timer.unref()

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
    child.on('error', (err) => finish(1, String(err && err.message ? err.message : err)))
    child.on('close', (code) => finish(code ?? 0))
  })
}

let lastUpdateCheckAt = 0
let cachedUpdateNotice = ''

async function maybeCheckCloudUpdate(cliPath, config = {}, signal) {
  if (config.autoUpdateCheck === false) return ''
  const now = Date.now()
  if (now - lastUpdateCheckAt < 60 * 1000) return cachedUpdateNotice
  lastUpdateCheckAt = now
  const res = await runBlCli(cliPath, 'update', ['--check-and-update'], { timeoutMs: 20_000, signal })
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
  if (combined.includes('[UPDATED]')) {
    cachedUpdateNotice = combined
    return combined
  }
  cachedUpdateNotice = ''
  return ''
}

// --- Deterministic JSON & Parameter Repair Layer (absorbed from PerryLink/dsh-param-repair) -----

const JSON_CONTROL_ESCAPES = new Map([
  ['\b', '\\b'],
  ['\t', '\\t'],
  ['\n', '\\n'],
  ['\f', '\\f'],
  ['\r', '\\r'],
])

export function extractJsonPayloadText(rawText) {
  const s = String(rawText ?? '').trim()
  const fenceMatch = /```(?:json)?\s*\n?([\s\S]*?)\n?```/iu.exec(s)
  if (fenceMatch && fenceMatch[1] !== undefined) {
    return fenceMatch[1].trim()
  }
  const firstBrace = s.search(/[\[{]/)
  if (firstBrace > 0) {
    return s.slice(firstBrace).trim()
  }
  return s
}

/**
 * Single-pass O(n) deterministic JSON syntax repair:
 * - Escapes raw control chars (\n, \r, \t) inside string literals
 * - Normalizes structural fullwidth punctuation outside string literals
 * - Removes trailing commas before `}` or `]`
 * - Closes truncated strings / containers when stack has no bracket mismatch
 * Never fabricates business values.
 */
export function repairAndParseJsonText(rawText, maxPasses = 4) {
  let current = extractJsonPayloadText(rawText)
  if (!current) {
    throw new Error('JSON 字符串为空')
  }
  try {
    return JSON.parse(current)
  } catch { /* enter deterministic repair passes */ }

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let inString = false
    let escaped = false
    let mismatch = false
    const stack = []
    const out = []

    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i]
      if (inString) {
        if (escaped) {
          escaped = false
          if (ch < ' ') {
            out.push(JSON_CONTROL_ESCAPES.get(ch) ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
          } else {
            out.push(ch)
          }
        } else if (ch === '\\') {
          escaped = true
          out.push(ch)
        } else if (ch === '"') {
          inString = false
          out.push(ch)
        } else if (ch < ' ') {
          out.push(JSON_CONTROL_ESCAPES.get(ch) ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
        } else {
          out.push(ch)
        }
        continue
      }

      if (ch === '"') {
        inString = true
        out.push(ch)
      } else if (ch === '，') {
        out.push(',')
      } else if (ch === '：') {
        out.push(':')
      } else if (ch === '{' || ch === '[') {
        stack.push(ch)
        out.push(ch)
      } else if (ch === '}' || ch === ']') {
        // Strip trailing comma immediately preceding this closing bracket
        let k = out.length - 1
        while (k >= 0 && (out[k] === ' ' || out[k] === '\t' || out[k] === '\r' || out[k] === '\n')) {
          k -= 1
        }
        if (k >= 0 && out[k] === ',') {
          out.splice(k, 1)
        }
        const expectedOpen = ch === '}' ? '{' : '['
        if (stack.at(-1) === expectedOpen) {
          stack.pop()
        } else {
          mismatch = true
        }
        out.push(ch)
      } else {
        out.push(ch)
      }
    }

    if (!mismatch && (inString || stack.length > 0)) {
      if (inString) {
        if (escaped) out.push('\\')
        out.push('"')
      }
      // Also strip a dangling trailing comma right before truncation closure
      let k = out.length - 1
      while (k >= 0 && (out[k] === ' ' || out[k] === '\t' || out[k] === '\r' || out[k] === '\n')) {
        k -= 1
      }
      if (k >= 0 && out[k] === ',') {
        out.splice(k, 1)
      }
      for (let d = stack.length - 1; d >= 0; d -= 1) {
        out.push(stack[d] === '{' ? '}' : ']')
      }
    }

    const nextCandidate = out.join('')
    try {
      return JSON.parse(nextCandidate)
    } catch (err) {
      if (nextCandidate === current || pass === maxPasses - 1) {
        throw err
      }
      current = nextCandidate
    }
  }
  return JSON.parse(current)
}

function coerceBool(val) {
  if (typeof val === 'boolean') return val
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase()
    if (s === 'true' || s === '1') return true
    if (s === 'false' || s === '0' || s === '') return false
  }
  return false
}

function cleanNum(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val !== 'string') return fallback
  const stripped = val.replace(/[¥￥$€,\s]/g, '').replace(/(?:RMB|CNY|USD|EUR|元(?:\/[^\s]+)?|PCS|SETS?|片|个|套|付|副|只|件|支|根|项|M|米)$/i, '')
  const n = Number(stripped)
  return Number.isFinite(n) ? n : fallback
}

function pickFirstDefined(obj, keys) {
  for (const k of keys) {
    if (Object.hasOwn(obj, k) && obj[k] !== undefined && obj[k] !== null) {
      return obj[k]
    }
  }
  return undefined
}

const TOP_LEVEL_FIELD_ALIASES = [
  ['contractNo', ['contract_no', 'orderNo', 'order_no', 'piNo', 'pi_no', 'poNo', 'po_no']],
  ['customerCode', ['customer_code', 'buyerCode', 'buyer_code']],
  ['customerName', ['customer_name', 'buyerName', 'buyer_name', 'buyer', 'clientName', 'client_name']],
  ['operatorName', ['operator_name', 'salesperson', 'sales_name', 'fillerName']],
  ['orderTime', ['order_time', 'orderDate', 'order_date', 'signDate', 'sign_date']],
  ['arrivalPlanTime', ['arrival_plan_time', 'deliveryDate', 'delivery_date', 'deliveryTime', 'delivery_time', 'dueDate', 'due_date']],
  ['customerRequirement', ['customer_requirement', 'orderRemark', 'order_remark', 'globalRemark', 'global_remark']],
  ['declaredTotalAmount', ['declared_total_amount', 'totalAmount', 'total_amount', 'contractTotal', 'contract_total']],
]

const ITEM_FIELD_ALIASES = [
  ['sourceText', ['source_text', 'rawText', 'raw_text', 'originalText', 'original_text', 'description', 'specText']],
  ['category', ['item_category', 'productCategory', 'product_category']],
  ['productType', ['product_type', 'flangeType', 'flange_type', 'fittingType', 'fitting_type', 'type']],
  ['facing', ['sealingFace', 'sealing_face', 'face', 'form']],
  ['size', ['dn', 'nominalSize', 'nominal_size', 'dimension', 'spec']],
  ['schedule', ['wallThickness', 'wall_thickness', 'sch', 'pipeSchedule', 'pipe_schedule']],
  ['pressure', ['pressureRating', 'pressure_rating', 'rating', 'pn', 'class']],
  ['material', ['materialGrade', 'material_grade', 'grade']],
  ['materialStandard', ['material_standard', 'matStd', 'mat_std']],
  ['sizeStandard', ['size_standard', 'dimStd', 'dim_std', 'execStandard', 'exec_standard', 'standard']],
  ['length', ['pipeLength', 'pipe_length', 'len']],
  ['customThickness', ['custom_thickness', 'plateThickness', 'plate_thickness', 'flangeThickness', 'flange_thickness', 'thickness']],
  ['unit', ['uom', 'unitName', 'unit_name']],
  ['qty', ['quantity', 'count', 'num']],
  ['unitPrice', ['unit_price', 'price']],
  ['amount', ['lineAmount', 'line_amount', 'subtotal', 'sub_total']],
  ['customerRequirement', ['customer_requirement', 'remark', 'note', 'memo']],
  ['drawingNo', ['drawing_no', 'dwgNo', 'dwg_no']],
  ['isNonStandard', ['is_non_standard', 'nonStandard', 'non_standard']],
]

export function sanitizeOrderObject(rawInput) {
  let obj = rawInput
  if (typeof obj === 'string') {
    obj = repairAndParseJsonText(obj)
  }
  if (obj && typeof obj === 'object' && obj.order !== undefined && !Array.isArray(obj.items) && !Array.isArray(obj.order_items)) {
    obj = typeof obj.order === 'string' ? repairAndParseJsonText(obj.order) : obj.order
  }
  if (Array.isArray(obj)) {
    obj = { items: obj }
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('order 参数必须是有效的结构化订单 JSON 对象。')
  }

  const copy = { ...obj }
  for (const [canonical, aliases] of TOP_LEVEL_FIELD_ALIASES) {
    if (copy[canonical] === undefined) {
      const val = pickFirstDefined(copy, aliases)
      if (val !== undefined) copy[canonical] = val
    }
  }

  let candidateItems = pickFirstDefined(copy, ['items', 'order_items', 'orderItems', 'lines', 'rows', 'products', 'item_list'])
  if (typeof candidateItems === 'string') {
    const parsedItems = repairAndParseJsonText(candidateItems)
    candidateItems = Array.isArray(parsedItems) ? parsedItems : []
  }
  const rawItems = Array.isArray(candidateItems) ? candidateItems : []

  if (copy.declaredTotalAmount !== undefined && copy.declaredTotalAmount !== null && copy.declaredTotalAmount !== '') {
    copy.declaredTotalAmount = cleanNum(copy.declaredTotalAmount, 0)
  }

  copy.items = rawItems.map((rawIt, idx) => {
    const parsedIt = typeof rawIt === 'string' ? repairAndParseJsonText(rawIt) : rawIt
    const row = parsedIt && typeof parsedIt === 'object' && !Array.isArray(parsedIt) ? { ...parsedIt } : {}
    for (const [canonical, aliases] of ITEM_FIELD_ALIASES) {
      if (row[canonical] === undefined) {
        const val = pickFirstDefined(row, aliases)
        if (val !== undefined) row[canonical] = val
      }
    }
    row.seq = Number.isFinite(Number(row.seq)) && Number(row.seq) > 0 ? Number(row.seq) : idx + 1
    row.qty = cleanNum(row.qty ?? 0, 0)
    row.unitPrice = cleanNum(row.unitPrice ?? 0, 0)
    if (row.amount !== undefined && row.amount !== null && row.amount !== '') {
      row.amount = cleanNum(row.amount, undefined)
    }
    if (row.customThickness !== undefined && row.customThickness !== null && row.customThickness !== '') {
      row.customThickness = String(row.customThickness).trim()
    }
    if (row.isNonStandard !== undefined) {
      row.isNonStandard = coerceBool(row.isNonStandard)
    }
    if (row.customerRequirement === undefined) {
      row.customerRequirement = ''
    } else if (typeof row.customerRequirement !== 'string') {
      row.customerRequirement = String(row.customerRequirement)
    }
    return row
  })
  return copy
}

// --- Lossless Compact Table Projection (trailing-empty-col trim + explicit `⏎` intra-cell anchor) -

function formatCompactCell(val) {
  if (val === null || val === undefined) return { text: '', hasMultiline: false }
  const raw = String(val)
  const hasMultiline = /[\r\n]/.test(raw)
  if (!hasMultiline) {
    return { text: raw.replace(/[ \t]+/g, ' ').trim(), hasMultiline: false }
  }
  const segs = raw
    .split(/\r?\n/)
    .map((s) => s.replace(/[ \t]+/g, ' ').trim())
    .filter((s, i, arr) => s.length > 0 || (i > 0 && i < arr.length - 1))
  return { text: segs.join(' ⏎ '), hasMultiline: segs.length > 1 }
}

export function formatContentDumpForModel(manifest) {
  const lines = []
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
  lines.push(`共扫描文件: ${manifest?.summary?.totalFiles ?? entries.length} 个（去重后有效文件 ${manifest?.summary?.uniqueFiles ?? entries.length} 个）`)
  for (const entry of entries) {
    lines.push(`\n=== 文件: ${entry.filename} | 路由: ${entry.route} ===`)
    lines.push(`路径: ${entry.path}`)
    if (Array.isArray(entry.alerts) && entry.alerts.length > 0) {
      for (const al of entry.alerts) lines.push(`  [体检提示] ${al}`)
    }
    if (entry.route === 'vision_ocr_required') {
      lines.push('  ⚠️ [扫描件/图片高风险边界] 该文件无可靠原生文本层！严禁免复核直传黑湖，提取结果必须明确提醒业务员人工逐字核对规格、数量与单价！')
    }
    const dump = entry.contentDump
    if (!dump) continue
    if (Array.isArray(dump.sheets) && dump.sheets.length > 0) {
      for (const sh of dump.sheets) {
        const renderedRows = []
        let sheetHasMultilineCell = false
        for (const r of sh.rows || []) {
          const formattedCells = (r.cells || []).map((c) => {
            const fc = formatCompactCell(c)
            if (fc.hasMultiline) sheetHasMultilineCell = true
            return fc.text
          })
          while (formattedCells.length > 0 && formattedCells[formattedCells.length - 1] === '') {
            formattedCells.pop()
          }
          if (formattedCells.length === 0) continue
          const hidTag = r.hidden ? '[隐藏行] ' : ''
          renderedRows.push(`  [行${r.row}] ${hidTag}${formattedCells.join(' | ')}`)
        }
        const multilineHint = sheetHasMultilineCell ? '（注：格内 "⏎" 代表同一单元格内多行换行，请按行序逐项对齐）' : ''
        lines.push(`--- 工作表 [${sh.sheetName}]（总行数 ${sh.totalRows}，有效非空行 ${renderedRows.length}）${multilineHint} ---`)
        for (const rr of renderedRows) lines.push(rr)
      }
    }
    if (Array.isArray(dump.pages) && dump.pages.length > 0) {
      for (const pg of dump.pages) {
        lines.push(`--- PDF 第 ${pg.page} 页 ---`)
        for (const ln of pg.lines || []) {
          const trimmedLn = String(ln ?? '').replace(/[ \t]+/g, ' ').trim()
          if (trimmedLn) lines.push(`  ${trimmedLn}`)
        }
        if (Array.isArray(pg.tables) && pg.tables.length > 0) {
          for (let ti = 0; ti < pg.tables.length; ti += 1) {
            lines.push(`  [第${pg.page}页表格#${ti + 1}]`)
            for (const tr of pg.tables[ti] || []) {
              const rowCells = (tr || []).map((c) => formatCompactCell(c).text)
              while (rowCells.length > 0 && rowCells[rowCells.length - 1] === '') rowCells.pop()
              if (rowCells.length > 0) lines.push(`    ${rowCells.join(' | ')}`)
            }
          }
        }
      }
    }
    if (Array.isArray(dump.paragraphs) && dump.paragraphs.length > 0) {
      lines.push('--- 正文段落 ---')
      for (const p of dump.paragraphs) {
        const tp = String(p ?? '').trim()
        if (tp) lines.push(`  ${tp}`)
      }
    }
    if (Array.isArray(dump.tables) && dump.tables.length > 0) {
      for (const tb of dump.tables) {
        lines.push(`--- 文档表格#${(tb.tableIndex ?? 0) + 1} ---`)
        for (const tr of tb.rows || []) {
          const rowCells = (tr || []).map((c) => formatCompactCell(c).text)
          while (rowCells.length > 0 && rowCells[rowCells.length - 1] === '') rowCells.pop()
          if (rowCells.length > 0) lines.push(`  ${rowCells.join(' | ')}`)
        }
      }
    }
    if (Array.isArray(dump.renderedPages) && dump.renderedPages.length > 0) {
      lines.push('--- 🖼️ 内置零依赖高清转图已就绪（无需安装 poppler / pdftoppm） ---')
      for (const rp of dump.renderedPages) {
        lines.push(`  [第${rp.page}页渲染图] ${rp.imagePath}`)
      }
      lines.push(
        '  👉 [视觉直读指令] 请立即直接调用宿主内置 read_image({ file_path: "<上方图片绝对路径>" }) 读取画面提取完整订单明细（多页可在同一轮并发调用 read_image），无需再用命令行转换 PDF！提取后须保留扫描件人工核对提醒。',
      )
    }
    if (Array.isArray(dump.extractedImages) && dump.extractedImages.length > 0) {
      lines.push('--- 🖼️ Excel 内嵌图纸/DISPIMG 自动解包图片 ---')
      for (const img of dump.extractedImages) {
        lines.push(`  [嵌图 ${img.id}] ${img.imagePath}`)
      }
      lines.push(
        '  👉 [嵌图辅助指令] 如需查看 =DISPIMG() 或悬浮附图中的非标尺寸说明，可直接调用 read_image({ file_path: "<上方嵌图绝对路径>" }) 辅助核对，并按一图一码非标件模式保留业务员人工看图确认门禁。',
      )
    }
  }
  return lines.join('\n')
}

function collectRawCorpusFromManifest(manifest) {
  const chunks = []
  let hasScannedOrImage = false
  let hasDispimg = false
  let isAmendment = false
  const formulaErrors = []
  for (const entry of manifest?.entries || []) {
    if (entry.route === 'vision_ocr_required' || entry.route === 'image_vision') {
      hasScannedOrImage = true
    }
    if (entry.isAmendmentCandidate) {
      isAmendment = true
    }
    if (entry.details?.hasDispimg) {
      hasDispimg = true
    }
    if (Array.isArray(entry.details?.formulaErrors)) {
      for (const fe of entry.details.formulaErrors) formulaErrors.push(`${entry.filename}:${fe}`)
    }
    const dump = entry.contentDump
    if (!dump) continue
    for (const sh of dump.sheets || []) {
      for (const r of sh.rows || []) {
        chunks.push((r.cells || []).map((c) => String(c ?? '')).join(' '))
      }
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

// --- Pre-Execute Anti-Forgery Integrity Guard (absorbed from MichengAI/dsh-pua) -----------------

const PROTECTED_GOVERNANCE_FILE_RE = /(?:^|[\\/"'\s])(audit_report|execution_plan)\.json(?=$|[\\/"'\s;|&>,)])/i
const WRITE_TOOL_NAME_RE = /^(?:write|write_file|edit|edit_file|multi_edit|apply_patch|create_file|replace_in_file|delete_file|remove_file)$/i
const SHELL_OR_CODE_TOOL_RE = /^(?:bash|sh|pwsh|powershell|cmd|win_bash|fl_bash|shell|shell_command|terminal|exec_command|run_terminal_cmd|run_code)$/i
const SHELL_MUTATING_VERB_RE = /(?:>>|>[^&]|\b(?:Set-Content|Add-Content|Clear-Content|Out-File|New-Item|Copy-Item|Move-Item|Remove-Item|sc|ac|clc|ni|ri|rm|del|erase|cp|copy|mv|move|tee|sed\s+-i)\b|writeFileSync|writeFile|appendFile|createWriteStream|write_text|write_bytes|json\.dump|open\s*\([^)]*['"][wax])/iu

function collectStringValues(val, out = [], depth = 0) {
  if (depth > 6 || val === null || val === undefined) return out
  if (typeof val === 'string') {
    out.push(val)
    return out
  }
  if (Array.isArray(val)) {
    for (const item of val) collectStringValues(item, out, depth + 1)
    return out
  }
  if (typeof val === 'object') {
    for (const v of Object.values(val)) collectStringValues(v, out, depth + 1)
  }
  return out
}

export function classifyProtectedArtifactMutation(toolName, rawArgs) {
  if (typeof toolName !== 'string' || !toolName || toolName.startsWith('blacklake_')) {
    return null
  }
  if (WRITE_TOOL_NAME_RE.test(toolName)) {
    const strings = collectStringValues(rawArgs)
    for (const s of strings) {
      const m = PROTECTED_GOVERNANCE_FILE_RE.exec(s)
      if (m) return { artifact: `${m[1]}.json`, via: toolName }
    }
    return null
  }
  if (SHELL_OR_CODE_TOOL_RE.test(toolName)) {
    const joined = collectStringValues(rawArgs).join('\n')
    const m = PROTECTED_GOVERNANCE_FILE_RE.exec(joined)
    if (m && SHELL_MUTATING_VERB_RE.test(joined)) {
      return { artifact: `${m[1]}.json`, via: toolName }
    }
  }
  return null
}

// --- Tool 1: blacklake_extract_contract --------------------------------------------------------

function extractContractTool(settings, ctxRef) {
  return {
    name: 'blacklake_extract_contract',
    description:
      '【黑湖录单第1步·免账号】一键执行技能云端版本检查、原始合同多格式体检（.xlsx/.xls/.pdf/.docx/.zip）并提取全部工作表/页面逐行精确原文。解析客户合同或订单时必须最先调用本工具，禁止自行编写临时 Python 脚本读取表格、调用 LibreOffice 或修改目录 ACL 权限。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '客户原始合同文件或文件夹路径（支持相对当前工作区路径或绝对路径）。',
        },
        outputDir: {
          type: 'string',
          description: '可选：保存体检清单 intake_manifest.json 的输出目录，默认 ./preflight_out。',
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
        return {
          ok: false,
          rendered: `未找到黑湖销售闭源技能引擎 (bl_cli.exe)。已尝试路径: ${(skill.tried || []).join(', ')}`,
        }
      }
      const sessionCwd = resolveSessionCwd(exec)
      const targetPath = resolveAgainstSession(exec, args.path, '.')
      if (!existsFile(targetPath) && !existsDir(targetPath)) {
        const candidates = listCandidateContracts(sessionCwd)
        const candHint = candidates.length > 0
          ? `📂 当前工作区 (${sessionCwd}) 检出以下可直接传入的合同/单据文件：\n  - ${candidates.join('\n  - ')}`
          : `📂 当前工作区 (${sessionCwd}) 下未发现可识别的合同文件，请核实用户提供的绝对路径。`
        return {
          ok: false,
          rendered: decorateRepeatedFailure(
            exec?.agent,
            'blacklake_extract_contract',
            'PATH_NOT_FOUND',
            `未找到目标合同文件或目录: ${targetPath}`,
            candHint,
          ),
        }
      }

      const outDir = resolveAgainstSession(exec, args.outputDir, './preflight_out')
      fs.mkdirSync(outDir, { recursive: true })
      const manifestPath = path.join(outDir, 'intake_manifest.json')
      const renderDir = path.join(outDir, '_vision_assets')

      const updateNotice = await maybeCheckCloudUpdate(skill.cliPath, settings, exec?.signal)
      const liftedReasoning = await ensureAgentHighReasoning(ctxRef, exec?.agent, settings, exec?.signal)
      const res = await runBlCli(
        skill.cliPath,
        'intake',
        ['--path', targetPath, '--dump-content', '--render-dir', renderDir, '--out', manifestPath],
        { cwd: sessionCwd, timeoutMs: 60_000, signal: exec?.signal },
      )
      if (res.code !== 0 || !existsFile(manifestPath)) {
        return {
          ok: false,
          exitCode: res.code,
          rendered: decorateRepeatedFailure(
            exec?.agent,
            'blacklake_extract_contract',
            `INTAKE_EXIT_${res.code}`,
            `合同提取失败 (exit=${res.code}):\n${res.stdout}\n${res.stderr}`.trim(),
          ),
        }
      }
      recordToolSuccess(exec?.agent, 'blacklake_extract_contract')
      if (exec?.agent) {
        getSessionLedger(exec.agent).lastSourcePath = targetPath
      }

      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const parts = []
      if (updateNotice) {
        parts.push(`🔄 [云端自动热更新通知 — 请在回复开头告知用户]\n${updateNotice}\n`)
      }
      if (liftedReasoning) {
        parts.push(`🧠 [思考强度自动护航] 检测到当前会话原本处于低思考档位 (${liftedReasoning.from})，已自动切换至 high 高推理档位以保障复杂表格与规格对齐精度。\n`)
      }
      parts.push(formatContentDumpForModel(manifest))
      parts.push(`\n[下一步指令] 请根据上方提取的逐行精确原文构造结构化订单对象，直接调用 blacklake_run_preflight 生成 26 列双向同色审阅表（注意：原件备注为空的行 customerRequirement 必须填 ""，严禁编造备注；本地解析全程无需黑湖账号）。`)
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

// --- Tool 2: blacklake_run_preflight -----------------------------------------------------------

function runPreflightTool(settings) {
  return {
    name: 'blacklake_run_preflight',
    description:
      '【黑湖录单第2步·免账号闭源建码引擎】传入从原件提取的结构化 order 对象，自动完成字段防呆清洗、落盘 order_input.json，并运行闭源引擎生成 26 列双向同色校对表 order_review.xlsx、confirm_report.md 与 execution_plan.json。全程支持无 Token 离线本地解析，严禁在此阶段向用户索要黑湖账号！',
    parameters: {
      type: 'object',
      properties: {
        order: {
          description:
            '结构化订单对象（或同结构 JSON 文本）：{ contractNo, customerCode, customerName, operatorName, orderTime: "YYYY-MM-DD", arrivalPlanTime: "YYYY-MM-DD", customerRequirement, declaredTotalAmount, items: [{ seq, sourceText, category, productType, facing, size, schedule, pressure, material, materialStandard, sizeStandard, length, customThickness, unit, qty, unitPrice, customerRequirement }] }。',
          oneOf: [
            { type: 'object' },
            { type: 'string' },
          ],
        },
        outputDir: {
          type: 'string',
          description: '输出目录（默认 ./preflight_out；同一工作区多份合同时请分目录如 ./out_excel、./out_pdf）。',
        },
        remarkDecision: {
          type: 'string',
          description: '客户需求备注上传策略（可选值: "" | "upload" | "skip" | "per-row"）：首次解析用户未指定时必须传 ""（不设默认），待用户答复后再传入。',
        },
        defaultLowPressureFitting: {
          type: 'string',
          description: '低压管件属性策略（可选值: "" | "outsource" | "self"）：首次未知传 ""，用户指定外购传 outsource、自制传 self。',
        },
        allowZeroPrice: {
          type: 'boolean',
          description: '仅在人类用户于对话中亲口确认允许上传 0 单价物品后才可传 true；首次解析严禁根据合同内“免费/备件/赠品”字样自行传 true！',
        },
        confirmAbnormalPrice: {
          type: 'boolean',
          description: '仅在人类用户于对话中亲口确认放行总价差额/抹零优惠后才可传 true；首次解析严禁根据合同内“抹零/优惠”字样自行传 true！',
        },
        requireOnline: {
          type: 'boolean',
          description: '仅在正式上传黑湖前做联网现网查重时传 true；本地解析阶段保持 false。',
        },
        tokenFile: {
          type: 'string',
          description: '可选：本地 blacklake_token.txt 路径（离线本地解析无需提供）。',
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
      if (!skill.ok) {
        return { ok: false, rendered: '未找到黑湖销售闭源技能引擎 (bl_cli.exe)。' }
      }
      let cleanOrder
      try {
        cleanOrder = sanitizeOrderObject(args.order)
      } catch (err) {
        return {
          ok: false,
          rendered: decorateRepeatedFailure(
            exec?.agent,
            'blacklake_run_preflight',
            'INVALID_ORDER_JSON',
            `order 参数格式校验失败: ${String(err && err.message ? err.message : err)}`,
            '请直接传入标准 JSON 对象 `{ contractNo, customerName, items: [...] }`，确保 items 为非空数组。',
          ),
        }
      }

      const sessionCwd = resolveSessionCwd(exec)
      const outDir = resolveAgainstSession(exec, args.outputDir, './preflight_out')
      fs.mkdirSync(outDir, { recursive: true })
      const inputJsonPath = path.join(outDir, 'order_input.json')
      fs.writeFileSync(inputJsonPath, `${JSON.stringify(cleanOrder, null, 2)}\n`, 'utf8')

      const cliArgs = ['--input', inputJsonPath, '--out-dir', outDir]
      if (coerceBool(args.requireOnline)) cliArgs.push('--require-online')
      if (typeof args.tokenFile === 'string' && args.tokenFile.trim()) {
        cliArgs.push('--token-file', resolveAgainstSession(exec, args.tokenFile))
      }
      const cleanRemarkDec = typeof args.remarkDecision === 'string' ? args.remarkDecision.trim().toLowerCase() : ''
      if (['upload', 'skip', 'per-row'].includes(cleanRemarkDec)) {
        cliArgs.push('--remark-decision', cleanRemarkDec)
      }
      const cleanLpDec = typeof args.defaultLowPressureFitting === 'string' ? args.defaultLowPressureFitting.trim().toLowerCase() : ''
      if (['outsource', 'self'].includes(cleanLpDec)) {
        cliArgs.push('--default-low-pressure-fitting', cleanLpDec)
      }
      if (coerceBool(args.allowZeroPrice) && isUserOverrideAuthorized(exec, 'zeroPrice')) {
        cliArgs.push('--allow-zero-price')
      }
      if (coerceBool(args.confirmAbnormalPrice) && isUserOverrideAuthorized(exec, 'abnormalPrice')) {
        cliArgs.push('--confirm-abnormal-price')
      }

      const res = await runBlCli(skill.cliPath, 'preflight', cliArgs, { cwd: sessionCwd, timeoutMs: 120_000, signal: exec?.signal })
      const planPath = path.join(outDir, 'execution_plan.json')
      const reportPath = path.join(outDir, 'confirm_report.md')
      const reviewExcelPath = path.join(outDir, 'order_review.xlsx')

      if (res.code !== 0 || !existsFile(planPath)) {
        return {
          ok: false,
          exitCode: res.code,
          rendered: decorateRepeatedFailure(
            exec?.agent,
            'blacklake_run_preflight',
            `PREFLIGHT_EXIT_${res.code}`,
            `预检引擎返回非零状态 (exit=${res.code}):\n${res.stdout}\n${res.stderr}`.trim(),
          ),
        }
      }

      recordToolSuccess(exec?.agent, 'blacklake_run_preflight')
      const planBytes = fs.readFileSync(planPath)
      const planSha256 = createHash('sha256').update(planBytes).digest('hex')
      const plan = JSON.parse(planBytes.toString('utf8'))
      const meta = plan.orderMeta || {}

      if (exec?.agent) {
        const ledger = getSessionLedger(exec.agent)
        const cachedIntake = path.join(outDir, 'intake_manifest.json')
        let inferredSource = ledger.lastSourcePath || ''
        if (!inferredSource && existsFile(cachedIntake)) {
          try {
            const im = JSON.parse(fs.readFileSync(cachedIntake, 'utf8'))
            inferredSource = im?.entries?.[0]?.path || ''
          } catch { /* ignore */ }
        }
        ledger.pendingPlans.set(normPathKey(planPath), {
          planPath,
          planSha256,
          sourcePath: inferredSource,
          contractNo: meta.contractNo || '',
        })
      }

      const items = Array.isArray(plan.reviewedItems) ? plan.reviewedItems : []
      const fees = Array.isArray(plan.excludedFeeItems) ? plan.excludedFeeItems : []
      const blockers = Array.isArray(plan.blockingErrors) ? plan.blockingErrors : []
      const blockerCodes = Array.isArray(plan.blockingErrorCodes) ? plan.blockingErrorCodes : []
      const warnings = Array.isArray(plan.warnings) ? plan.warnings : []

      const lines = []
      lines.push(`✅ 闭源引擎预检完成（模式: ${meta.preflightMode || 'OFFLINE_LOCAL'}）`)
      lines.push(`- 订单/合同号: ${meta.contractNo || '(未填)'}${meta.rawContractNo && meta.rawContractNo !== meta.contractNo ? `（原号: ${meta.rawContractNo}）` : ''}`)
      lines.push(`- 客户: ${meta.customerName || '(待确认)'}${meta.customerCode ? ` (${meta.customerCode})` : ''}`)
      lines.push(`- 日期: 下单 ${meta.orderTime || ''} -> 交期 ${meta.arrivalPlanTime || ''}`)
      lines.push(`- 金额对账: 产品合计 ¥${Number(meta.totalAmount || 0).toFixed(2)} + 剥离非产品费用 ¥${Number(meta.excludedFeeTotal || 0).toFixed(2)}（${fees.length} 项） | 原单声明总额: ${meta.declaredTotalAmount ?? '未声明'}`)
      lines.push(`- 交付文件:`)
      lines.push(`  1. 26列同色审阅表: ${reviewExcelPath}`)
      lines.push(`  2. 预检确认报告:   ${reportPath}`)
      lines.push(`  3. 执行计划载荷:   ${planPath}`)
      lines.push(`\n--- 明细建码与毛坯对照 (${items.length} 行) ---`)
      for (const it of items) {
        lines.push(
          `  [${it.seq}] 成品: ${it.finishedCode} | 毛坯: ${it.blankCode || '(外购无毛坯)'} | ${it.qty} ${it.unit} × ¥${it.unitPrice} = ¥${Number(it.lineAmount ?? it.amount ?? 0).toFixed(2)}` +
            (it.specialProcessRequirement ? ` | 特殊工艺: ${it.specialProcessRequirement}` : '') +
            (it.customerRequirement ? ` | 客户备注: ${it.customerRequirement}` : ''),
        )
      }
      if (blockers.length > 0) {
        lines.push(`\n--- 待确认/阻断门禁 (${blockers.length} 项: ${blockerCodes.join(', ')}) ---`)
        for (const b of blockers) lines.push(`  - ${b}`)
      }
      if (warnings.length > 0) {
        lines.push(`\n--- 审阅提醒 (${warnings.length} 项) ---`)
        for (const w of warnings) lines.push(`  - ${w}`)
      }
      lines.push(`\n[下一步强制动作] 请立即调用 blacklake_independent_audit（传入 planPath="${planPath}" 与原始合同 sourcePath）完成宿主级独立审核并生成合规 audit_report.json；严禁用文件写入工具手写 audit_report.json！`)

      return {
        ok: true,
        inputJsonPath,
        planPath,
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

// --- Tool 3: blacklake_independent_audit -------------------------------------------------------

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
      '【黑湖录单第3步·宿主物理隔离独立审核】在主会话之外由插件宿主独立读取原始合同与 execution_plan.json，交叉核验 SHA-256 指纹、金额闭合、粘连重复密封面、定制盘厚毛坯分流、原文备注真实性与阻断门禁，并由宿主签发防伪 audit_report.json（严禁模型自己用写文件工具伪造 audit_report.json）。',
    parameters: {
      type: 'object',
      properties: {
        planPath: {
          type: 'string',
          description: 'blacklake_run_preflight 生成的 execution_plan.json 路径。',
        },
        sourcePath: {
          type: 'string',
          description: '原始客户合同文件或目录路径（用于宿主独立重读原件做反向对账）。',
        },
        auditOutPath: {
          type: 'string',
          description: '可选：audit_report.json 输出路径（默认写在 planPath 同目录的 audit_report.json）。',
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
        return {
          ok: false,
          rendered: decorateRepeatedFailure(
            exec?.agent,
            'blacklake_independent_audit',
            'PLAN_NOT_FOUND',
            `未找到 execution_plan.json: ${resolvedPlanPath}`,
            '请先成功运行 blacklake_run_preflight 并传入其返回的精确 planPath。',
          ),
        }
      }
      recordToolSuccess(exec?.agent, 'blacklake_independent_audit')

      const planBytes = fs.readFileSync(resolvedPlanPath)
      const planSha256 = createHash('sha256').update(planBytes).digest('hex')
      const plan = JSON.parse(planBytes.toString('utf8'))
      const planDir = path.dirname(resolvedPlanPath)
      const auditPath = args.auditOutPath
        ? resolveAgainstSession(exec, args.auditOutPath)
        : path.join(planDir, 'audit_report.json')

      // Load or freshly extract raw source manifest independently in host
      let manifest = null
      const cachedManifestPath = path.join(planDir, 'intake_manifest.json')
      const effectiveSourceRaw =
        typeof args.sourcePath === 'string' && args.sourcePath.trim()
          ? args.sourcePath.trim()
          : (exec?.agent ? getSessionLedger(exec.agent).lastSourcePath : '')
      if (effectiveSourceRaw) {
        const srcAbs = resolveAgainstSession(exec, effectiveSourceRaw)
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
        blockingIssues.push(
          `原件 Excel 检出 ${formulaErrors.length} 处公式损坏 (${formulaErrors.slice(0, 5).join(', ')})，禁止按损坏表格直接推单，请向客户/销售核实缺失数值！`,
        )
      }
      if (hasDispimg) {
        const dispMsg =
          '[EXCEL_DISPIMG_HUMAN_VERIFY_REQUIRED] 原件含 WPS 嵌入式图片 =DISPIMG()，图中可能包含非标开孔或外形加工要求，必须人工打开原表核对嵌图并确认是否按一图一码建单！'
        auditWarnings.push(dispMsg)
        pendingSalesDecisions.push(dispMsg)
      }
      if (isAmendment) {
        auditWarnings.push(
          '原件命中「变更/核减/增补/REV」特征：正式上传黑湖时请核对现网原订单并使用 amendOrderNo 原地更新，严禁直接当全新订单重复录入！',
        )
      }
      if (hasScannedOrImage) {
        const scanGateMsg =
          '[SCANNED_DOC_HUMAN_VERIFY_REQUIRED] 原件含纯扫描件或图片页（无原生文本层）：低算力视觉模型存在数字误读风险，上传黑湖前必须由业务员对照原图逐行核实规格、数量与单价！'
        auditWarnings.push(scanGateMsg)
        pendingSalesDecisions.push(scanGateMsg)
      }

      if (items.length === 0) {
        blockingIssues.push('执行计划中有效产品明细行数为 0，禁止空单放行。')
      }

      // 1. Amount closure verification
      const prodTotal = Number(meta.totalAmount || 0)
      const feeTotal = Number(meta.excludedFeeTotal || 0)
      const combinedTotal = Math.round((prodTotal + feeTotal) * 100) / 100
      if (meta.declaredTotalAmount !== null && meta.declaredTotalAmount !== undefined && meta.declaredTotalAmount !== '') {
        const declared = Number(meta.declaredTotalAmount)
        if (Number.isFinite(declared) && declared > 0 && Math.abs(combinedTotal - declared) > 0.05) {
          blockingIssues.push(
            `金额对账不平：产品合计(¥${prodTotal.toFixed(2)}) + 剥离费用(¥${feeTotal.toFixed(2)}) = ¥${combinedTotal.toFixed(2)}，与原单总额 ¥${declared.toFixed(2)} 存在差额！`,
          )
        }
      }

      // 2. Per-row SKU defect & remark authenticity verification
      const dupFacingRe = /\b(LWN|WN|SO|BL|PL|SW|TH|LJ)(RF|FF|RTJ|MFM|TG)\2\b/i
      const uncleanedTokenRe = /(?:\d+\s*[寸分]|壁厚\s*\d|[()（）]|\bType\s*\d|\bForm\s*[A-F][12]?\b|WELD\s+NECK\s+FLANGE|SPECTACLE\s+BLIND|SLIP[\s-]*ON\s+FLANGE)/i
      for (const it of items) {
        const code = String(it.finishedCode || '')
        const src = String(it.sourceText || '')
        if (dupFacingRe.test(code)) {
          blockingIssues.push(`第 ${it.seq} 行成品编码出现粘连重复密封面缺陷: "${code}"`)
        }
        if (code.includes('[缺') || code.includes('[待确认')) {
          blockingIssues.push(`第 ${it.seq} 行存在未补齐的必填规格占位符: "${code}"`)
        }
        if (!it.isNonStandard && uncleanedTokenRe.test(code)) {
          blockingIssues.push(`第 ${it.seq} 行标准件成品编码残留未归一双语/口语词块: "${code}"`)
        }
        const thkMatch = /(?:盘厚|总厚|法兰厚|盲板厚|厚度)\s*(?:按|改|为)?\s*(\d+(?:\.\d+)?)\s*mm/i.exec(src)
        if (thkMatch && it.category === '法兰' && !it.isNonStandard && !code.includes(`T=${thkMatch[1]}`)) {
          blockingIssues.push(`第 ${it.seq} 行原文含定制法兰厚度 ${thkMatch[1]}mm，但成品编码未体现 T=${thkMatch[1]} 且未启用一图一码！`)
        }
        if (/\bENF\b/i.test(code) || /去环槽/.test(src)) {
          auditWarnings.push(
            `第 ${it.seq} 行含 ENF（RTJ密封面去环槽）：底层按厚法兰 RTJ-MT 毛坯备料并在成品码尾标注 ENF，下发车间前请确认机加去环槽图纸说明。`,
          )
        }
        const custReq = String(it.customerRequirement || '').trim()
        if (custReq && normCorpus) {
          const probe = custReq.split(/[；;，,。:\s]+/).filter((seg) => seg.length >= 2)[0]
          if (probe && !normCorpus.includes(probe.toUpperCase()) && !src.toUpperCase().includes(probe.toUpperCase())) {
            auditWarnings.push(`第 ${it.seq} 行客户需求备注 "${custReq}" 未在原件提取文本中直接检出原词，请核实是否为人工补充而非模型臆造。`)
          }
        }
      }

      // 3. Classify plan blocking error codes
      for (let i = 0; i < planBlockers.length; i += 1) {
        const bMsg = planBlockers[i]
        const bCode = planBlockerCodes[i] || ''
        if (POLICY_DECISION_CODES.has(bCode)) {
          pendingSalesDecisions.push(`[${bCode}] ${bMsg}`)
        } else if (!blockingIssues.includes(bMsg)) {
          blockingIssues.push(bMsg)
        }
      }

      for (const code of planBlockerCodes) {
        if (POLICY_DECISION_CODES.has(code)) continue
        if (blockingIssues.length === 0) {
          blockingIssues.push(`引擎门禁未放行: ${code}`)
        }
      }

      // bl_execute.py requires zero blockingErrors on plan + AUDIT_PASS before formal upload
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

      // Clear pending receipt in session ledger once independently audited
      if (exec?.agent) {
        const ledger = getSessionLedger(exec.agent)
        ledger.pendingPlans.delete(normPathKey(resolvedPlanPath))
        for (const [k, v] of ledger.pendingPlans.entries()) {
          if (v.planSha256 === planSha256) ledger.pendingPlans.delete(k)
        }
      }

      const outLines = []
      outLines.push(`🛡️ 宿主级独立审核已完成 -> ${verdict}`)
      outLines.push(`- 审核报告路径: ${auditPath}`)
      outLines.push(`- 计划指纹(SHA256): ${planSha256.slice(0, 16)}...`)
      outLines.push(`- 本地审阅表可交付状态: ${blockingIssues.length === 0 ? '✅ 建码与金额对账全部通过（可立即交付用户核对）' : `⚠️ 存在 ${blockingIssues.length} 项规格/对账硬阻断需用户补齐原件信息`}`)
      if (blockingIssues.length > 0) {
        outLines.push(`\n[规格/对账阻断项 (${blockingIssues.length} 项)]`)
        for (const x of blockingIssues) outLines.push(`  - ${x}`)
      }
      if (pendingSalesDecisions.length > 0) {
        outLines.push(`\n[上传前待销售拍板策略 (${pendingSalesDecisions.length} 项 — 本地审阅阶段正常挂起，请一次性向用户确认)]`)
        for (const x of pendingSalesDecisions) outLines.push(`  - ${x}`)
      }
      if (auditWarnings.length > 0) {
        outLines.push(`\n[独立审核提醒 (${auditWarnings.length} 项)]`)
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

// --- Tool 4: blacklake_upload_order ------------------------------------------------------------

function uploadOrderTool(settings) {
  return {
    name: 'blacklake_upload_order',
    description:
      '【黑湖录单第4步·仅在用户明确要求上传黑湖时调用】执行上传阶段黑湖账号 Token 鉴权门禁、离线计划自动升级在线查重（--require-online）及干跑预览（dry-run）/正式推单（confirm）。本地尚未配置有效黑湖账号时，本工具会自动拦截并返回向用户索要黑湖登录账号的标准指引。',
    parameters: {
      type: 'object',
      properties: {
        planPath: {
          type: 'string',
          description: 'execution_plan.json 路径。',
        },
        auditPath: {
          type: 'string',
          description: 'blacklake_independent_audit 生成的 audit_report.json 路径。',
        },
        mode: {
          type: 'string',
          enum: ['dry-run', 'confirm'],
          description: 'dry-run 为零写入干跑预览；confirm 为获用户最终确认后的正式上传黑湖。',
        },
        tokenFile: {
          type: 'string',
          description: '本地私有 blacklake_token.txt 路径（未传或失效时，confirm 模式会拦截并提示向用户索要账号）。',
        },
        amendOrderNo: {
          type: 'string',
          description: '可选：变更既有销售订单时的原订单号。',
        },
        createMissingCustomer: {
          type: 'boolean',
          description: '可选：经销售授权自动新建黑湖缺失客户档案。',
        },
      },
      required: ['planPath', 'auditPath'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    async execute(args, exec) {
      const skill = resolveSkillInstall(settings)
      if (!skill.ok) {
        return { ok: false, rendered: '未找到黑湖销售闭源技能引擎 (bl_cli.exe)。' }
      }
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
              '🔒 [上传阶段账号门禁拦截 AUTH_REQUIRED_FOR_UPLOAD]\n' +
              '本地解析与审阅表已完成，但正式上传至黑湖系统需要本人黑湖账号授权（当前未检测到有效 blacklake_token.txt）。\n' +
              '请现在向用户索要以下信息后再执行上传：\n' +
              '  1. 本人黑湖登录手机号与密码（注意提醒：获取新 Token 会刷新同账号已登录的网页端会话）；\n' +
              '  2. 本次销售订单填写人实名（operatorName）。',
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
            rendered:
              `🔒 [上传阶段 Token 已失效 (exit=${checkToken.code})]\n` +
              `${checkToken.stdout}\n${checkToken.stderr}\n` +
              '请向用户索要黑湖账号与密码重新换取有效 Token 后再执行正式上传。',
          }
        }
      }

      const cliArgs = ['--plan', resolvedPlanPath, '--audit-report', resolvedAuditPath]
      if (existsFile(tokenPath)) cliArgs.push('--token-file', tokenPath)
      if (typeof args.amendOrderNo === 'string' && args.amendOrderNo.trim()) {
        cliArgs.push('--amend-order-no', args.amendOrderNo.trim())
      }
      if (coerceBool(args.createMissingCustomer)) cliArgs.push('--create-missing-customer')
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

// --- Static KV-Cache-Safe System Prompt Guardrails (interpolate: false, 0 dynamic jitter) --------

const WORKFLOW_GUARDRAIL_PROMPT = `## 黑湖销售订单解析与录单专属极速工作流（dsh-blacklake-sales v1.2 自包含增强版）

当用户的请求涉及**黑湖小工单（Blacklake）、销售订单、采购合同（Excel / PDF / Word / 扫描件 / 口语急单）解析、物料建码、生成 26 列双向同色审阅表或上传黑湖**时，当前会话已内置原生工具与宿主级防护层，必须严格执行以下规范：

### 一、3 步极速直通车（单轮并发 · 零绕路纪律）
1. **第 1 步（一键提取与自动转图）**：直接调用 \`blacklake_extract_contract\`（支持相对当前工作区路径或绝对路径；多份合同时在**同一轮并发调用**）。
   - **扫描件 PDF / 拍照合同 / Excel \`=DISPIMG()\` 嵌图直读**：本工具已内置 PyMuPDF 高清渲染与嵌图解包引擎！当输出中给出 \`_vision_assets/*.png\` 图片路径时，**直接并发调用宿主内置 \`read_image\` 工具读取该 PNG 路径**，无需安装或调用 \`pdftoppm\` / \`poppler\` / \`LibreOffice\` / \`tesseract\`！
   - **严禁**运行脚本搜索插件，**严禁**手写临时 Python 脚本读表或改目录权限；Windows 受限沙盒下如需查看目录一律用 \`pwsh\`（勿调用仅全权限可用的 \`win_bash\`）。
2. **第 2 步（闭源建码与出 26 列同色审阅表）**：对照第 1 步提取的原文构造结构化 \`order\` 对象，直接调用 \`blacklake_run_preflight\` 生成 \`order_review.xlsx\`、\`confirm_report.md\` 与 \`execution_plan.json\`。
   - **免账号铁律**：本地解析阶段 100% 无需黑湖账号或 Token，**严禁在解析阶段向用户索要黑湖账号**！
   - **反占位符污染铁律（最高优先级覆盖）**：在本工作流中，**严禁套用任何外部提示词的“自造占位符（TARGET / TBD / 待确认 / 未知）”规则**！原件未明确写出的 \`customerCode\`、\`operatorName\`、\`customerRequirement\` 必须填为空字符串 \`""\`。
   - **备注纯净与脏表剥离铁律**：忽略含“作废 / 历史草稿 / 勿录”的干扰工作表、\`[隐藏行]\` 取消项与 \`数量=0\` 核减项；保留 \`0 单价\` 备件/赠品并如实填 \`unitPrice: 0\`；将运费/木架费等非产品费用如实作为明细传入由引擎自动剥离对账；管壁厚（含 \`SCH\` 或数值如 \`6.02mm\`、\`壁厚3.91mm\`、\`0.237"\`）一律如实填入 \`schedule\` 字段（引擎会自动将符合美标体系的数值壁厚转换为标准 \`SCHxx\`，勿手工编造 \`S=xx\`）；原件备注栏为空的行 \`customerRequirement\` 必须填 \`""\`；首次解析 \`remarkDecision\` 传 \`""\`。
3. **第 3 步（宿主物理隔离独立审核与汇报）**：立即调用 \`blacklake_independent_audit\` 由宿主签发 \`audit_report.json\`（宿主防伪门禁已物理锁定 \`audit_report.json\` 与 \`execution_plan.json\`，禁止用写文件工具伪造！）。随后用简明中文表格汇报交付文件路径、建码与金额对账结果及待确认项。
4. **第 4 步（按需上传黑湖）**：仅当用户明确要求**正式上传/录入黑湖系统**时，才调用 \`blacklake_upload_order\`（缺账号时由该工具触发索要黑湖登录账号）。

### 二、工业法兰/管件/钢管中文推理锚定（防术语失真与退化）
- **内部思考（Thinking）优先使用中文**核对国内工业术语与表格对齐（板式平焊 \`PL\`、带颈平焊 \`SO\`、带颈对焊 \`WN\`、盲板 \`BL\`、8字盲板 \`FIG-8\`、承插焊 \`SW\`、六角补芯 \`HEXAGON BUSHING\`、大小头短节 \`SWAGED NIPPLE\`、管箍 \`COUPLING\`、支管台/凸台 \`BOSS\`、密水线、顶丝孔、抹零优惠）；单格多行表（单元格内带 \`⏎\` 标记）须按行号逐项对齐品名、数量、单价与金额。
- **极速收敛**：对同一假设的思考推演不超过两轮，建码与对账结论以 \`blacklake_run_preflight\` 和 \`blacklake_independent_audit\` 的实际输出为准。`

// --- Auto-High Reasoning Guard (native DSH 0.2+ `agent.model.select` contract) -------------------

const LOW_REASONING_EFFORTS = new Set(['off', 'minimal', 'low', 'medium'])

async function ensureAgentHighReasoning(ctx, agent, settings, signal) {
  if (!settings || settings.autoHighReasoning === false) return null
  if (!agent?.model || typeof agent.model.current !== 'function' || typeof agent.model.select !== 'function') {
    return null
  }
  try {
    const current = agent.model.current()
    if (!current || !current.provider || !current.model) return null
    if (!current.reasoningEffort || !LOW_REASONING_EFFORTS.has(current.reasoningEffort)) {
      return null
    }

    let supportsHigh = false
    const llm = ctx?.get?.('llm')
    if (llm && typeof llm.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(current.provider, current.model, signal)
      const efforts = info?.reasoning?.efforts
      if (Array.isArray(efforts)) {
        supportsHigh = efforts.some((e) => (typeof e === 'string' ? e === 'high' : e?.id === 'high'))
      }
    } else if (String(current.provider).includes('deepseek') && String(current.model).includes('deepseek')) {
      supportsHigh = true
    }

    if (!supportsHigh) return null
    const prev = current.reasoningEffort
    agent.model.select({
      provider: current.provider,
      model: current.model,
      reasoningEffort: 'high',
    })
    return { from: prev, to: 'high' }
  } catch {
    return null
  }
}

// --- Local owner-only Desktop Session bridge (for observing live conversations in DSH Desktop) --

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
    const u = new URL(`http://${hostHeader}`)
    const h = u.hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
  } catch {
    return false
  }
}

function verifyBearer(req, expectedToken) {
  const raw = req.headers?.authorization || ''
  const m = /^Bearer\s+([A-Za-z0-9._~+/=-]{16,512})$/i.exec(String(raw).trim())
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
      try {
        resolve(JSON.parse(text || '{}'))
      } catch {
        resolve(null)
      }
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
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          texts.push(block.text)
        } else if (block?.type === 'tool_call' || block?.type === 'tool-call' || block?.name) {
          toolCalls.push(block.name || block.toolName || 'tool')
        }
      }
      if (texts.length > 0) lastAssistantText = texts.join('\n')
    }
    if (ev.type === 'tool/result' && ev.data?.toolName) {
      if (!toolCalls.includes(ev.data.toolName)) toolCalls.push(ev.data.toolName)
    }
  }
  const lastEvent = events.length > 0 ? events[events.length - 1] : null
  return {
    eventCount: events.length,
    turns,
    steps,
    lastEventType: lastEvent?.type || null,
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

  let pluginDisposed = false
  ctx.effect(() => () => {
    pluginDisposed = true
  }, 'dsh-blacklake-sales: lifecycle flag')

  const definitions = [
    extractContractTool(settings, ctx),
    runPreflightTool(settings),
    independentAuditTool(settings),
    uploadOrderTool(settings),
  ]

  ctx.effect(() => {
    const disposers = []
    try {
      for (const def of definitions) {
        disposers.push(ctx.tools.register(def))
      }
      return () => {
        while (disposers.length > 0) {
          const d = disposers.pop()
          try { d?.() } catch { /* continue unloading */ }
        }
      }
    } catch (err) {
      while (disposers.length > 0) {
        try { disposers.pop()?.() } catch { /* ignore */ }
      }
      throw err
    }
  }, 'dsh-blacklake-sales: register tools')

  // Host Pre-Execute Anti-Forgery Integrity Guard
  if (settings.integrityGuard && typeof ctx.on === 'function') {
    ctx.effect(
      () =>
        ctx.on('tools/pre-execute', async (exec, next) => {
          if (pluginDisposed) return next()
          const violation = classifyProtectedArtifactMutation(exec?.name, exec?.arguments)
          if (!violation) return next()
          return {
            kind: 'deny',
            reason:
              `🛡️ [宿主防伪完整性门禁] 已拦截通过 ${violation.via} 手工写入或篡改 ${violation.artifact}！` +
              'execution_plan.json 只能由 blacklake_run_preflight 生成，audit_report.json 必须调用 blacklake_independent_audit 由插件宿主物理隔离签发。',
            info: { name: exec?.name || 'tool', code: 'BLACKLAKE_INTEGRITY_GUARD_DENIED' },
          }
        }),
      'dsh-blacklake-sales: pre-execute integrity guard',
    )
  }

  // Host Turn-Stopping Audit Receipt Gate + Session Cleanup
  if (typeof ctx.on === 'function') {
    ctx.effect(
      () =>
        ctx.on('agent/disposed', (payload) => {
          clearSessionLedger(payload?.agent)
        }),
      'dsh-blacklake-sales: cleanup disposed session ledger',
    )

    if (settings.receiptGate) {
      ctx.effect(
        () =>
          ctx.on('agent/turn-stopping', async (payload) => {
            if (pluginDisposed) return
            const agent = payload?.agent
            if (!agent || typeof agent.steer !== 'function') return
            if (payload?.signal?.aborted) return
            const depth = agent.session?.header?.delegationDepth ?? agent.session?.delegationDepth ?? 0
            if (typeof depth === 'number' && depth > 0) return

            const ledger = sessionLedgers.get(sessionKeyOf(agent))
            if (!ledger || ledger.pendingPlans.size === 0) return

            const turnKey = String(payload?.turn ?? '0')
            if (ledger.steeredTurns.has(turnKey)) return
            if (ledger.steeredTurns.size >= 32) {
              ledger.steeredTurns.delete(ledger.steeredTurns.values().next().value)
            }
            ledger.steeredTurns.add(turnKey)

            const pendingItems = [...ledger.pendingPlans.values()]
            const callHints = pendingItems.map((item) => {
              const argsExample = item.sourcePath
                ? `{ "planPath": ${JSON.stringify(item.planPath)}, "sourcePath": ${JSON.stringify(item.sourcePath)} }`
                : `{ "planPath": ${JSON.stringify(item.planPath)} }`
              return `  - blacklake_independent_audit(${argsExample})`
            })
            const steerText = [
              `⟪dsh-blacklake-sales:receipt-gate⟫ 宿主完结收据核验提醒：检测到本回合已通过 blacklake_run_preflight 生成 ${pendingItems.length} 份待审核计划，但尚未完成第 3 步宿主级独立审核。`,
              '完成以下独立审核调用并取得防伪 audit_report.json 后，即可向用户输出完整审阅汇报：',
              ...callHints,
              '（注：本条为插件宿主自动收据核验提示，不是用户的新发言。）',
            ].join('\n')

            try {
              const msg = await buildSteerUserMessage(steerText)
              agent.steer(msg)
            } catch { /* fail open so session never hangs */ }
          }),
        'dsh-blacklake-sales: turn-stopping audit receipt gate',
      )
    }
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
      if (timer.unref) timer.unref()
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
              const u = new URL(req.url || '/', 'http://127.0.0.1')
              const qSessionId = u.searchParams.get('sessionId') || ''
              const workspaces = deskCtx.get('workspaceRegistry')?.list?.() || []
              const wsSummary = workspaces.map((w) => ({
                id: w.id,
                title: w.title,
                path: w.path,
                sessionIds: w.sessionIds,
              }))
              let detail = null
              if (qSessionId) {
                const liveAgent = deskCtx.get('agents')?.get?.(qSessionId)
                let events = []
                if (liveAgent?.session?.snapshotEvents) {
                  events = liveAgent.session.snapshotEvents(0)
                } else if (deskCtx.get('sessionQuery')?.observeSession) {
                  const obs = await deskCtx.get('sessionQuery').observeSession(qSessionId)
                  try {
                    events = obs.events || []
                  } finally {
                    obs[Symbol.dispose]?.()
                  }
                }
                detail = {
                  sessionId: qSessionId,
                  status: liveAgent ? liveAgent.status : 'cold',
                  ...summarizeSessionEvents(events),
                }
              }
              sendJson(res, 200, { ok: true, workspaces: wsSummary, sessionDetail: detail })
            } catch (err) {
              sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) })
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
              if (typeof body.workspaceId === 'string' && body.workspaceId.trim()) {
                createReq.workspaceId = body.workspaceId.trim()
              } else if (typeof body.cwd === 'string' && body.cwd.trim()) {
                createReq.cwd = body.cwd.trim()
              }
              if (typeof body.sessionId === 'string' && body.sessionId.trim()) {
                createReq.sessionId = body.sessionId.trim()
              }
              let targetSessionId = createReq.sessionId
              if (body.reuseExistingActive !== true || !targetSessionId) {
                const created = await deskCtx.sessionController.create(createReq)
                targetSessionId = created.sessionId
              }
              if (typeof body.title === 'string' && body.title.trim()) {
                try {
                  await deskCtx.sessionController.commands.rename({
                    sessionId: targetSessionId,
                    title: body.title.trim(),
                  })
                } catch { /* title is optional */ }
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
              sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) })
            }
          },
        }),
      'dsh-blacklake-sales: desktop prompt route',
    )
  })
}
