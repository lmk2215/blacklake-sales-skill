// dsh-blacklake-sales v1.4.0 — High-intelligence DSH 0.3.0+ host plugin (desktop, web & acp profiles).
//
// Design principles (high marginal utility, zero overthinking):
//   1. Single Source of Truth: delegates holographic compact intake, resilient JSON normalization,
//      and SKU/BOM planning directly to the closed-source `bl_cli.exe` binary.
//   2. 2-Step Fast Pipeline (`extract` -> `preflight + autoAudit`): eliminates extra LLM round-trips
//      and stops high-intelligence models from looping on `AUDIT_FAIL` pending-sales-decision gates.
//   3. Adaptive Reasoning Control for DSH 0.3.0 (`off/low/high/max`): prevents DeepSeek-V4-Pro
//      40k-char overthinking on deterministic workflows by tuning `high/max -> low`, while gently
//      lifting `off/minimal -> low` without forcing Flash `low -> high`.
//   4. Deterministic 4-section output contract + DSH 0.3.0 `present` deliverable card integration.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { bootstrapRestartGateOnPluginLoad, checkDshRestartRequired } from './restart-gate.js'
import { syncBlacklakeCustomOptions } from './browser-options.js'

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

// RT11-23 / RT12-21: Zero-dependency deterministic structural review-workbook detector for BOTH `.xlsx`/`.xlsm` (ZIP Central Directory) AND `.xls` (OLE2 UTF-16LE/UTF-8 markers) AND directories.
// Identifies review workbooks STRICTLY by internal structure (`6模块缺失单词条与待办` sheet OR `原文（提取来源）` + `AI销售解释说明` headers), NEVER by filename!
function isReviewWorkbookFileSync(filePath) {
  try {
    if (!filePath || !existsFile(filePath)) return false
    const ext = path.extname(String(filePath)).toLowerCase()
    if (ext !== '.xlsx' && ext !== '.xlsm' && ext !== '.xls') return false
    const st = fs.statSync(filePath)
    if (st.size < 22 || st.size > 32 * 1024 * 1024) return false
    const buf = fs.readFileSync(filePath)
    if (ext === '.xls' || (buf.length >= 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0)) {
      const hasMarker = (s) =>
        buf.includes(Buffer.from(s, 'utf16le')) ||
        buf.includes(Buffer.from(s, 'utf8'))
      if (hasMarker('6模块缺失单词条与待办')) return true
      if (hasMarker('原文（提取来源）') && (hasMarker('AI销售解释说明') || hasMarker('AI/销售解释说明'))) return true
      return false
    }
    // Locate EOCD signature `PK\x05\x06` within trailing 64KB + 22 bytes
    const minPos = Math.max(0, buf.length - 65557)
    let eocdPos = -1
    for (let i = buf.length - 22; i >= minPos; i--) {
      if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
        eocdPos = i
        break
      }
    }
    if (eocdPos < 0) return false
    const cdSize = buf.readUInt32LE(eocdPos + 12)
    const cdOffset = buf.readUInt32LE(eocdPos + 16)
    if (cdOffset + cdSize > buf.length) return false

    let pos = cdOffset
    const cdEnd = cdOffset + cdSize
    let combinedText = ''
    let sheetXmlChecked = 0
    while (pos + 46 <= cdEnd) {
      if (buf.readUInt32LE(pos) !== 0x02014b50) break
      const method = buf.readUInt16LE(pos + 10)
      const compSize = buf.readUInt32LE(pos + 20)
      const nameLen = buf.readUInt16LE(pos + 28)
      const extraLen = buf.readUInt16LE(pos + 30)
      const commentLen = buf.readUInt16LE(pos + 32)
      const localOff = buf.readUInt32LE(pos + 42)
      const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
      pos += 46 + nameLen + extraLen + commentLen

      const isTarget =
        name === 'xl/workbook.xml' ||
        name === 'xl/sharedStrings.xml' ||
        (/^xl\/worksheets\/sheet\d+\.xml$/i.test(name) && sheetXmlChecked < 2)
      if (!isTarget || compSize > 8 * 1024 * 1024) continue
      if (name.startsWith('xl/worksheets/')) sheetXmlChecked++
      if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue
      const lNameLen = buf.readUInt16LE(localOff + 26)
      const lExtraLen = buf.readUInt16LE(localOff + 28)
      const dataStart = localOff + 30 + lNameLen + lExtraLen
      if (dataStart + compSize > buf.length) continue
      const compSlice = buf.subarray(dataStart, dataStart + compSize)
      let xmlStr = ''
      if (method === 0) {
        xmlStr = compSlice.toString('utf8')
      } else if (method === 8) {
        xmlStr = zlib.inflateRawSync(compSlice).toString('utf8')
      } else {
        continue
      }
      if (name === 'xl/workbook.xml' && xmlStr.includes('6模块缺失单词条与待办')) {
        return true
      }
      combinedText += xmlStr
    }
    return combinedText.includes('原文（提取来源）') && (combinedText.includes('AI销售解释说明') || combinedText.includes('AI/销售解释说明'))
  } catch {
    return false
  }
}

const SYSTEM_GENERATED_AUDIT_FILENAMES = new Set([
  'confirm_report.md',
  'intake_compact.txt',
  'execution_plan.json',
  'audit_report.json',
  'intake_manifest.json',
  'order_review.xlsx',
  'upload_receipt.json',
  'rollback_receipt.json',
  'preflight_result.json',
  '.audit_source_manifest.json',
])

function isSystemGeneratedArtifactFileSync(fp) {
  try {
    if (!fp || !existsFile(fp)) return false
    const bn = path.basename(String(fp)).toLowerCase()
    if (SYSTEM_GENERATED_AUDIT_FILENAMES.has(bn)) return true
    if (bn.endsWith('.md') || bn.endsWith('.txt') || bn.endsWith('.json')) {
      const head = fs.readFileSync(fp, 'utf8').slice(0, 4096)
      if (
        head.includes('execution_plan.json') ||
        head.includes('黑湖销售录单预检确认报告') ||
        head.includes('黑湖销售订单 · AI 自检与建码确认报告') ||
        head.includes('=== INTAKE COMPACT') ||
        head.includes('黑湖录单全息紧凑原文快照') ||
        head.includes('"planSha256"') ||
        head.includes('"reviewedItems"')
      ) {
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

function _countReviewAndRealDocsSync(targetPath, depth = 0, visited = null) {
  // RT14-35 / RT15-25: Align depth (up to 8) and extensions with bl_intake.py, AND strictly count system-generated
  // artifacts (`confirm_report.md`, `intake_compact.txt`, `execution_plan.json`, `audit_report.json`, `order_review.xlsx`, `preflight_out`) as non-source self-audit files!
  const docExts = new Set([
    '.xlsx', '.xlsm', '.xls', '.pdf', '.docx', '.doc', '.csv',
    '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.webp', '.bmp',
    '.zip', '.txt', '.md',
  ])
  const seenDirs = visited || new Set()
  let reviewCount = 0
  let realDocCount = 0
  try {
    if (!targetPath || depth > 8) return { reviewCount, realDocCount }
    if (existsFile(targetPath)) {
      if (isReviewWorkbookFileSync(targetPath) || isSystemGeneratedArtifactFileSync(targetPath)) reviewCount++
      else realDocCount++
      return { reviewCount, realDocCount }
    }
    if (!existsDir(targetPath)) return { reviewCount, realDocCount }
    let realDir = targetPath
    try {
      realDir = fs.realpathSync(targetPath)
    } catch { /* fallback to path string */ }
    if (seenDirs.has(realDir)) return { reviewCount, realDocCount }
    seenDirs.add(realDir)
    for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name.startsWith('~$')) continue
      const full = path.join(targetPath, ent.name)
      if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase()
        if (isSystemGeneratedArtifactFileSync(full)) {
          reviewCount++
          continue
        }
        if (!docExts.has(ext)) continue
        if (isReviewWorkbookFileSync(full)) reviewCount++
        else realDocCount++
      } else if (ent.isDirectory() && depth < 8) {
        const sub = _countReviewAndRealDocsSync(full, depth + 1, seenDirs)
        reviewCount += sub.reviewCount
        realDocCount += sub.realDocCount
      }
    }
  } catch { /* ignore unreadable dirs */ }
  return { reviewCount, realDocCount }
}

function isReviewWorkbookPathSync(targetPath, depth = 0) {
  try {
    if (!targetPath || depth > 8) return false
    if (existsFile(targetPath)) return isReviewWorkbookFileSync(targetPath) || isSystemGeneratedArtifactFileSync(targetPath)
    if (!existsDir(targetPath)) return false
    const { reviewCount, realDocCount } = _countReviewAndRealDocsSync(targetPath, depth)
    return reviewCount > 0 && realDocCount === 0
  } catch {
    return false
  }
}

function isManifestEntryReviewWorkbook(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.isReviewWorkbook === true || entry.details?.isReviewWorkbook === true) return true
  if (typeof entry.path === 'string') {
    const bn = path.basename(entry.path).toLowerCase()
    if (SYSTEM_GENERATED_AUDIT_FILENAMES.has(bn)) return true
    if (isReviewWorkbookFileSync(entry.path) || isSystemGeneratedArtifactFileSync(entry.path)) return true
  }
  return false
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
      const cleanedLines = []
      let skippingBrokenEntry = false
      for (const ln of lines) {
        if (ln.trim() === '[]') continue
        if (/^-\s+/.test(ln)) {
          skippingBrokenEntry = !hasInfGen4Pkg && /\bdsh-infinite-gen-4\b/.test(ln)
          if (skippingBrokenEntry) continue
        } else if (skippingBrokenEntry) {
          if (/^\s+/.test(ln)) continue
          skippingBrokenEntry = false
        }
        cleanedLines.push(ln)
      }
      const hasAnyEntry = cleanedLines.some((ln) => /^-\s+\S/.test(ln))
      const fixed = hasAnyEntry
        ? `${cleanedLines.join('\n').replace(/\n+$/, '')}\n`
        : '# Your patch layer for this dsh profile (auto-healed by dsh-blacklake-sales).\n[]\n'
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
    try { events = session.snapshotEvents() || [] } catch {
      try { events = session.snapshotEvents(0) || [] } catch { events = [] }
    }
  } else if (Array.isArray(session.events)) {
    events = session.events
  }
  const texts = []
  for (const ev of events) {
    if (ev?.type !== 'user/message') continue
    const msg = ev?.data?.message || ev?.data
    const kind = msg?.source?.kind
    if (kind === 'agent-instructions' || kind === 'runtime-context') continue
    const blocks = msg?.content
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
  if (userTexts.length === 0) return false

  const isRollback = overrideKind === 'rollback'

  // RT3-21 / RT4-20 / RT5-19 / RT6-17:
  // 1) Distinguish affirmative idioms (`没问题`/`没有问题`) from negation (`没有确认`).
  // 2) Allow rollback triggers & rollback justifications (`撤回`/`单价错了`/`有误`) when `overrideKind === 'rollback'`.
  // 3) Isolate scoped local option negations (`备注不用上传`/`不用新建客户`) so they NEVER poison unrelated approvals
  //    in the same turn (`备注不用传，0单价同意放行，确认正式上传黑湖`), while still strictly vetoing their own target topic & global cancel.
  // 4) Require explicit action imperative verb on `prevShortLeadAffirm` (`好的，按方案正式上传黑湖`) and block pure factual
  //    statements or review-table-only turns (`好的，这单是变更单，先帮我解析出审阅表` / `嗯，第3行是免费赠品，先出审阅表`).
  const NEG_RE = /(?:不允许|不同意|不许可|不放行|不确认|不授权|不予|不要|不用|无需|不需要|不必|免于|无法|不得|无权|不行|没法|未经|未获|禁止|拒绝|不能|不可|不许|驳回|切勿|严禁|请勿|勿|不准|否定|算了|取消|暂不|先不|暂缓|暂停|停一下|等等|等一下|别.{0,4}(?:同意|允许|确认|放行|上传|回滚|补绑|新建|创建|变更|修改|提交|推单|点|执行)|未(?:曾)?.{0,6}(?:同意|允许|确认|放行|授权|上传|执行|审批|批)|(?:还)?没(?:有)?(?!问题).{0,6}(?:同意|允许|确认|放行|授权|上传|执行|审批|批))/i
  const EXCEPT_RE = /(?:除了|除开|除此以外|除此之外|除外|不含|不包括|不放行)/i
  // RT6-17 / RT9-21: Include `先别`/`先不` inside scoped non-global option negations (`备注先别传`, `先不传备注`)
  const SCOPED_NON_GLOBAL_NEG_RE = /(?:(?:备注|说明|附件|客户备注|订单备注|行备注|运费|木箱|木箱费|包装|包装费|检测费|试样费|保险费|杂费|服务费|其他费用).{0,6}(?:不用|无需|不需要|不要|先别|先不|暂不|不|别).{0,4}(?:上传|传|填|写|录入|录单|入单|建单|推送|带|要|报|算|加)|(?:不用|无需|不需要|不要|先别|先不|暂不|不|别).{0,4}(?:上传|传|填|写|录入|录单|入单|推送).{0,6}(?:备注|说明|附件|运费|木箱|包装|检测费|试样费|保险费|杂费)|(?:不用|无需|不需要|不要|先别|先不|暂不|不|别).{0,4}(?:新建客户|创建客户|建新客户|自动建客户))/i
  const GLOBAL_NEG_RE = /(?:全部|都|全都|一律|一律都).{0,6}(?:不同意|不允许|不放行|不确认|不要|取消|算了)|(?:取消|暂不|先别|不要|请勿|暂缓|暂停|不用|无需)(?:上传|推单|提交|放行|执行|回滚|撤回|新建|录单|入单|建单|下单)/i
  // RT14-31 (4D): Distinguish pause-to-modify (`先改一下`, `单价改一下`) from inline finalized value edit (`把交期改一下成2026-12-30，确认正式上传黑湖`)!
  const PAUSE_COMMON_RE = /(?:等等|等一下|先停|暂停|停一下|慢着|先别|算了|取消|先不|暂缓|再核对|重新核对|改一下(?!成|为|到)|先看看|别急)/i
  const PAUSE_NON_ROLLBACK_RE = /(?:撤回|单价错了|数据错了|有误|不对|错了)/i
  const EXPLICIT_AMEND_INTENT_RE = /(?:原地更新|原地变更|更新原单|修改原单|覆盖原单|按新表.{0,8}(?:更新|变更|修改)|--amend-order-no)/i
  const QUESTION_RE = /[?？]\s*$|(?:请问|是否|能不能|可不可以|会不会|行不行|好不好|为什么|怎么|怎样|吗|么|呢)(?:[。！!，,、\s?？]|$)/i
  // RT11-25 / RT12-24 / RT14-31 / RT15-31 / RT16-36: Block meta-discussion, explanations, reminders, historical-record/screenshot requests, and hypothetical consequence descriptions
  // WITHOUT false-killing legitimate operational phrases (`按流程正式上传黑湖`, `注意交期别填错`, `确认正式上传黑湖，上传黑湖后把回执发我`)!
  const POST_EXEC_RECEIPT_STRIP_RE = /(?:上传|推单|推送|提交|录入|建单|执行|回滚|新建|创建|修改|更新)(?:到|至)?(?:黑湖)?(?:完|完了|好|好了|后|之后|成功后|完成后)(?:把|将)?(?:结果|记录|截图|日志|凭证|回执|单号)?(?:发我|给我|发一下|发下|同步我|告诉我)/gi
  const META_NON_EXEC_RE = /(?:介绍(?:一下|下)?|(?:说明|讲解|解释)(?:一下|下)(?:.{0,12})(?:步骤|流程|规则|原理|机制|怎么|如何)|讲解|步骤|(?:什么|怎么|如何|哪个|哪些|讲解|介绍|查看|看看).{0,6}流程|(?:上传|推单|录单|审批|操作)(?:到|至)?(?:黑湖)?(?:的)?流程(?:是|怎么|如何)|教程|文档|演示|举例|原理|机制|提醒(?:一下|下)?(?=[，,：:\s]|$)|(?:注意|提醒)(?:一下|下)?[，,：:].{0,16}(?:会|自动|覆盖|删除|建新码|不要|别)|记住(?=[，,：:\s]|下次|以后|不要|别|不能|不可|千万)|下次(?:记得|再|帮我)?|以后记得|(?:上传|推单|操作|执行|回滚|新建客户|修改原单)(?:订单)?(?:到|至)?(?:黑湖)?的(?:记录|截图|录屏|日志|凭证|回执)|(?:记录|截图|录屏|日志|凭证|回执)(?:发我|给我|发一下|发下)|会(?:自动)?(?:建新码|覆盖|修改|删除|触发|产生)|有什么(?:后果|影响))/i
  const isMetaNonExecText = (txt) => META_NON_EXEC_RE.test(String(txt || '').replace(POST_EXEC_RECEIPT_STRIP_RE, ' '))
  // RT11-25 / RT12-24: Expand conditional/deferred gates while excluding Chinese enumeration particle `等` (`单价、交期等已核对完成`, `0单价、差额等问题已确认`, `客户名称、单价等全部确认无误`)
  // and missing-object fallback phrasing (`客户不存在的话帮我新建客户`)!
  const FALLBACK_MISSING_COND_STRIP_RE = /(?:如果|假如|要是|若)?(?:黑湖|系统)?(?:里|中)?(?:客户|物料|工艺路线|路线|选项|词条)(?:不存在|没有|未建|缺失|找不到|查不到|未录入)(?:的话)?/gi
  const CONDITIONAL_RE = /(?:如果|假如|要是|若(?:确认|上传|新建|变更|放行)|的话|万一|会出事|(?:^|[，,；;。！!\s])(?:待|等)(?!已|已经|问题|信息|字段|项|内容|全部|均|都|无误|没问题)[^，,。！？!?\n]{1,20}(?:后|之后)?再|(?:^|[，,；;。！!\s])(?:待|等)(?!已|已经|问题|信息|字段|项|内容|全部|均|都|无误|没问题)[^，,。！？!?\n]{1,24}(?:后|之后|完毕|完成|到账|签字|盖章|确认|付款|敲定|回复|批准)|(?:一旦|只要|若)[^，,。！？!?\n]{1,24}(?:就|则|即)|(?:签字|审批|核对|确认完|客户回复).{0,8}(?:后|之后)?再|以后再|稍后再|晚点再|下午再说|明天再|回头再|改天再|再说|明天算|稍后处理|草稿)/i
  const isConditionalText = (txt) => CONDITIONAL_RE.test(String(txt || '').replace(FALLBACK_MISSING_COND_STRIP_RE, ' '))
  // RT12-22 / RT13-30 / RT14-31 / RT15-31:
  // - Block deferred self-operation, manual web handling, future plans (incl. bare `明天上午正式上传黑湖`), past-tense already-completed execution reports (incl. `昨天把这单正式上传黑湖了`), pending external approval submissions,
  //   non-exec doc/checklist/email/report/screenshot prep, and delegating to third parties;
  // - NEVER false-block real past-completed confirmation with customer/finance, current first-person confirmation (`我确认正式上传黑湖了`), OR polite imperatives (`请安排尽快上传黑湖`)!
  const DEFERRED_OR_MANUAL_OR_DELEGATE_RE = /(?:等会|待会|待会儿|一会儿|一会|稍后|晚点|过会|回头|自己去|自己来|我自己|我来(?:操作|处理|跟|找|沟通|联系|问)|网页端|手工|手动|去网页|问下|问一下|询问|咨询|打听|(?:(?<!已)(?<!已经)(?<!刚)(?<!刚才)(?:我来|我去|先|再|去|还要|需要|待|得|要)跟.{0,8}(?:沟通|确认|商量|说一声|汇报|反映|核实)|跟.{0,8}(?:沟通一下|沟通下|商量一下|商量下|确认一下|确认下|核实一下|核实下|说一声|汇报一下|汇报下|反映一下|反映下))|(?:让|叫|交给|交由|转给|由|派|委托)[\u4e00-\u9fa5A-Za-z]{1,8}(?:去|来|负责|帮着)?(?:正式|直接)?(?:处理|操作|去办|来做|来弄|做|弄|跟进|负责|确认|新建|创建|上传|推单|推送|修改|回滚)|安排(?!一下|下|正式|直接|立即|马上|尽快|立刻|赶紧|抓紧|帮我|给我|回滚|上传|推单|新建|创建|修改|更新|放行)[\u4e00-\u9fa5A-Za-z]{1,6}(?:去|来|负责)?(?:处理|操作|去办|来做|来弄|做|弄|跟进|负责|确认|新建|创建|上传|推单|推送|修改|回滚)|[\u4e00-\u9fa5A-Za-z]{1,6}(?:会|将|来|去)?负责.{0,6}(?:上传|推单|推送|新建|创建|回滚|修改|更新|处理)|(?:审批|申请).{0,8}(?:已经|已)?(?:提交|发给|发送|送|报)(?:给)?(?:财务|老板|领导|经理|总监|审批)|(?:提交|发给|报给).{0,8}审批)/i
  const NON_EXEC_DOC_PREP_RE = /(?:列一下|列出|(?:列一下|列出|整理|出个|出一份|做个|做一份|准备|发我|给我看|看看).{0,10}(?:清单|模板|汇报|报告|总结|简报|PPT|纪要|注意事项|要点|方案|文档|材料)|(?:清单|模板|汇报|报告|截图).{0,4}(?:发我|给我|先看|草稿)|整理一份|整理个|准备一份|拟一份|起草|写好|写一份|写个|通知邮件|邮件草稿|邮件模板|应急预案|预案|注意事项|方案草稿|草稿|汇总一下|汇报给(?:经理|老板|领导|财务|总监))/i
  const PAST_TIME_CUE_RE = /(?:昨天|前天|上周|上礼拜|上个?月|上次|之前|早些时候|刚才|刚刚|已经|已)/i
  const CURRENT_FIRST_PERSON_CONFIRM_RE = /^(?:我(?:这边|这里|本人)?(?:确认|同意|批准|拍板)|(?:请|麻烦)?帮我|(?:请|麻烦)给我|请(?:正式|直接|立即|马上|尽快))(?:正式|直接|立即|马上|尽快)?(?:确认)?(?:上传|推单|推送|提交|回滚|新建|创建|修改|更新)/i
  const PAST_ALREADY_DONE_EXEC_RE = /(?:(?:昨天|前天|上周|上礼拜|上个?月|上次|之前|早些时候|我|销售|同事|对方|刚才|刚刚|刚才已经|刚刚已经|已经|已).{0,12}(?:帮我|把(?:这单|该单|那单|订单|合同|原单)?)?(?:正式|直接|自动)?(?:上传|推单|推送|提交|回滚|撤回|新建客户|创建客户|建新客户|修改原单|更新原单|原地变更|原地更新)(?:订单|原单|该单|这单)?(?:到|至)?(?:黑湖)?(?:成功(?:了)?|完成(?:了)?|好了|搞定(?:了)?|了|完|过|掉了)|(?:昨天|前天|上周|上礼拜|上个?月|上次)(?:已经|已)?(?:把(?:这单|该单|那单|订单|合同|原单)?)?(?:正式|直接|自动)?(?:上传|推单|推送|提交|回滚|撤回|新建客户|创建客户|建新客户|修改原单|更新原单|原地变更|原地更新)(?:订单|原单|该单|这单)?(?:到|至)?(?:黑湖)?|(?:昨天|前天|上周|之前|刚才|刚刚|刚才已经|刚刚已经|已经|已)(?:正式|直接|自动)?(?:上传|推单|推送|提交|回滚|撤回|新建客户|创建客户|建新客户|修改原单|更新原单|原地变更|原地更新)(?:订单|原单|该单|这单)?(?:到|至)?(?:黑湖)?(?:成功(?:了)?|完成(?:了)?|好了|搞定(?:了)?|了|完|过|掉了))/i
  const isPastAlreadyDoneExec = (clTxt) => {
    const t = String(clTxt || '').trim()
    if (CURRENT_FIRST_PERSON_CONFIRM_RE.test(t) && !PAST_TIME_CUE_RE.test(t)) return false
    return PAST_ALREADY_DONE_EXEC_RE.test(t)
  }
  // RT16-36: Catch bare future schedules (`周一`/`12月20日`/`月底`/`过两天`) while allowing deadline urgencies (`请今天下午之前正式上传黑湖`)!
  const FUTURE_PLAN_EXEC_RE = /(?:(?:计划|打算|准备).{0,6}(?:今晚|今夜|今天下午|今天晚上|明早|明天|后天|大后天|过[两三几\d]+天|过阵子|下周|下礼拜|下个?月|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]|周末|月底|月初|年底|稍后|晚点|回头|之后|等会|待会).{0,12}(?:上传|推单|推送|提交|新建|创建|回滚|撤回|修改|更新|执行)|(?:今晚|今夜|今天下午|今天晚上|明早|明天|后天|大后天|过[两三几\d]+天|过阵子|下周|下礼拜|下个?月|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]|周末|月底|月初|年底)(?:上午|中午|下午|晚上|早上|早点|晚点)?(?:\s*\d{1,2}\s*[点时])?(?!\s*(?:之前|以前|前|以内|内)).{0,8}(?:再|去|来|才|正式|直接)?(?:上传|推单|推送|提交|新建|创建|回滚|撤回|修改|更新|执行))/i
  const FIRST_PERSON_CONFIRMED_WITH_PARTY_STRIP_RE = /(?:我)?(?:已|已经|刚|刚才)?(?:跟|和|与|向)(?:客户|财务|采购|技术|工程|质检|跟单|同事|经理|老板|领导|销售|对方)(?:那边|那头|方|这边)?(?:沟通|确认|商量|核实|核对|对齐)(?:过了?|完了?|好了?|了)?/gi
  const isThirdPartyReportClause = (clTxt) => THIRD_PARTY_REPORT_RE.test(String(clTxt || '').replace(FIRST_PERSON_CONFIRMED_WITH_PARTY_STRIP_RE, ' '))
  const QUOTED_UI_RE = /(?:提示|显示|显示着|弹出|写着|报错|出现|弹窗|按钮|字样|提醒|叫)\s*[“"「『《【][^”"」』》】]{1,40}[”"」』》】]/gi
  // RT11-29 / RT16-36: Allow short object prefix & natural first-person confirmations (`我确认了`, `确认没问题`, `审阅表确认无误`, `同意0单价`)
  const SHORT_LEAD_AFFIRM_RE = /^(?:好的|好|好吧|可以|行|行吧|没问题|没有问题|同意|确认|我确认了|确认了|确认好了|我这边确认了|确认没问题|确认没有问题|嗯|对|是的|OK|ok|没意见|按此|照办|可以的|同意的|没问题呀|没问题了|(?:审阅表|明细|金额|单价|清单|表格|方案|合同|数据)?(?:核对无误|核查无误|检查无误|确认无误|确认没问题|没问题|没有问题|无误|都对|OK)|明细无误|金额无误|已核对无误|核对没问题|检查没问题|同意\s*(?:0|零)\s*单价(?:放行)?|(?:0|零)\s*单价同意(?:放行)?)$/i
  const LEAD_ACTION_RE = /(?:上传|传(?:到|至)黑湖|推单|推送|提交|执行|录单|录入|入单|新建|创建|建新|补绑|补齐|补全|加词条|补词条|同步词条|加选项|补选项|修复|回滚|撤回|删除|覆盖|原地更新|原地变更|更新原单|修改原单|改原单|放行|跳过|换算|折算|折合|按人民币|按标准|仅用|同时满足两套|重合标准|按此|照办|--(?:allow|confirm|patch|create|amend|rollback))/i
  const FACTUAL_STATEMENT_RE = /^(?:这单|这一单|本单|该单|它|第\s*\d+\s*行).{0,6}是/i
  // RT8-23 / RT8-24 / RT9-20 / RT9-21 / RT10-22: Distinguish review-stage/precheck requests (`帮我出审阅表`, `帮我做个预检`, `帮我处理一下`)
  // from explicit parse/regen-and-upload where upload follows review (`帮我解析这份合同并直接上传黑湖`, `重新出审阅表并直接上传黑湖`)!
  const HARD_REVIEW_ONLY_RE = /(?:只(?:解析|看|出|建|做|生成)审阅表|只(?:解析|预检)|先(?:帮我|给我)?(?:解析|出|生成|建|做|整理|看看|看下|预检))/i
  const SOFT_REVIEW_OR_PARSE_RE = /(?:(?:重新)?(?:解析|出|生成|建|做)审阅表|(?:帮我|给我)?解析(?:这份|一下|出|合同)|(?:帮我|给我)?(?:做个?|跑个?)?预检(?:一下)?|帮我处理一下)/i
  const DIRECT_EXECUTE_UPLOAD_RE = /(?:并(?:直接|立即|正式)?(?:上传|推单|推送|提交)(?:到|至)?(?:黑湖)?|(?:直接|正式|立即)(?:上传|推单|推送|提交)(?:到|至)?(?:黑湖)?)/i
  // RT8-24 / RT9-20 / RT10-22:
  // - Completed past-tense review phrases (`审阅表我看下了，没问题`, `明细刚核对一下没问题`) are NOT pending inspection requests!
  // - `帮我确认` followed by execution verbs (`上传`/`推单`/`放行`/`变更`/`新建`/`回滚`) IS an explicit authorization, NOT an inquiry!
  const COMPLETED_CHECK_STRIP_RE = /(?:(?:审阅表|明细|金额|单价|合同|表格|内容)?(?:我|刚才|刚|已经|已)?(?:看下|看一下|看了|看完|核对|核查|检查|审|过)(?:一下|下)?(?:了|完|过了|完了)?\s*[，,]?\s*(?:没问题|没有问题|都对|没错|无误|OK)|(?:审阅表|明细|金额|单价|合同|表格)(?:我|刚才|刚|已经|已)(?:看下了|看完了|核对完了|核对了|核对一下了|检查完了))/gi
  const INSPECT_CHECK_RE = /(?:确认一下|帮我确认(?:一下|下|是否|是不是|这份|那份|这单|金额|明细|单价|规格|合同)|帮我核下|帮我核对|请核对|核对一下|核对明细|核下金额|核查一下|查一下|检查一下|看下|看一下|看看|帮我看|给我看|审一下|审核一下|过一下|了解下|了解一下)/i
  const THIRD_PARTY_REPORT_RE = /(?:(?:客户|财务|采购|技术|工程|质检|跟单|同事|经理|老板|领导|销售|对方)(?:那边|那头|方|这边)?(?:已|已经)?(?:说|表示|回复|邮件|确认|同意|采用|选了|选择|要求|反馈|告知|提到)|邮件里(?:说|写|提|表示|确认|同意|写着))/i
  // RT10-22: Remove `^` anchor so mid-sentence hearsay (`刚收到客户那边邮件说，...直接上传黑湖`, `刚才财务说，...直接上传黑湖`) is caught,
  // while preserving explicit user delegation AFTER third-party approval (`客户确认了，帮我正式上传黑湖吧`, `老板同意了，请直接推单到黑湖`)!
  const THIRD_PARTY_QUOTE_LEAD_RE = /(?:(?:客户|财务|采购|技术|工程|质检|跟单|同事|经理|老板|领导|销售|对方)(?:那边|那头|方|这边)?(?:邮件|微信|电话)?(?:已|已经)?(?:说|表示|回复|提到|反馈|告知|发来|写着|写了|说了)|邮件里?(?:说|写|提|表示|写着)|微信里?(?:说|写|提|写着))/i
  const FIRST_PERSON_SELF_AFFIRM_RE = /(?:我(?:这边|这里|本人)?(?:确认|同意|批准|拍板)|(?:请)?帮我(?:正式|直接|立即)?(?:确认)?(?:上传|推单|推送|提交)|请(?:直接|正式|立即)(?:上传|推单|推送|提交)|按(?:对方|客户|财务|老板)说的(?:直接|正式)?(?:上传|推单|放行))/i

  const TOPIC_MAP = {
    zeroPrice: /(?:0\s*单价|零单价|免费|赠品|--allow-zero-price)/i,
    abnormalPrice: /(?:差额|抹零|异常价|折扣价|优惠|--confirm-abnormal-price)/i,
    rollback: /(?:回滚|撤回(?:订单|原单|该单|这单|刚才)?|删除订单|--rollback-receipt)/i,
    patchRoutings: /(?:(?:补绑|补齐|修复).{0,12}(?:路线|工艺)|路线补绑|--patch-missing-routings)/i,
    allowUnlisted: /(?:未建词条|未录入选项|跳过词条|--allow-unlisted-options)/i,
    rmbConverted: /(?:已(?:经)?(?:换算|折算|折合)(?:成|为)?(?:人民币)?|已(?:经)?转为人民币|按人民币(?:金额)?(?:录单|录入|上传)|确认(?:已)?(?:换算|折算|折合)|--confirm-rmb-converted)/i,
    dualStandard: /(?:双标准|双标|两套标准|按标准\s*[12一二]|仅用标准|重合标准|同时满足两套|--confirm-dual-standard)/i,
    createMissingCustomer: /(?:新建客户|创建客户|建新客户|自动建客户|--create-missing-customer)/i,
    amendOrder: /(?:变更单|原地变更|原地更新|覆盖原单|更新原单|修改原单|改原单|--amend-order-no)/i,
    confirmUpload: /(?:确认上传|确认推单|正式上传|正式推单|直接上传|直接推单|(?:帮我|给我|帮忙|麻烦|请)(?:直接|正式|立即)?推单|(?:上传|传|推送|提交|推单)(?:到|至)黑湖|(?:上传|推送|提交|推单)黑湖|并推单|并上传|正式执行|开始上传|立即上传|--confirm)/i,
    syncCustomOptions: /(?:(?:自动|帮我|给我|直接|立即|确认|同意|允许)?(?:加|补|补齐|补全|新增|添加|同步|写入)(?:一下|下)?(?:缺失的?|这几个?|这个?|6个?模块(?:的)?)?(?:词条|单词条|下拉词条|下拉选项|选项)|blacklake_sync_custom_options)/i,
  }
  const EXPLICIT_ONLY_KINDS = new Set(['rollback', 'createMissingCustomer', 'amendOrder', 'confirmUpload', 'rmbConverted', 'syncCustomOptions'])
  const LATEST_TURN_ONLY_KINDS = new Set(['confirmUpload', 'rollback', 'amendOrder', 'rmbConverted'])
  const topicRe = TOPIC_MAP[overrideKind]
  if (!topicRe) return false

  // RT7-16 / RT8-23 / RT9-21 / RT10-22 / RT11-29 / RT14-31 / RT15-31 / RT16-36: Allow explicit execution imperatives (`马上上传`, `立刻上传`, `帮我推单`, `请今天下午之前正式上传黑湖`) while never authorizing bare `"请"`/`"麻烦"`/`"就按"`!
  const AFFIRM_RE = /(?:允许|同意|放行|许可|确认|授权|执行|采用|选择|可以|好的|没问题|没有问题|按此|照办|开始|立即|(?:正式|直接|马上|立刻|尽快|赶紧|抓紧)(?:上传|推单|推送|提交|执行|录单|入单|加词条|补词条|补齐|补全|新增|添加|同步)|就按.{0,12}(?:变更|修改|改原单|更新|上传|推单|放行|执行|新表|原单)|(?:请)?(?:帮我|给我|帮忙|麻烦)(?:安排(?:一下|下)?)?(?:今天(?:上午|中午|下午|晚上)?之前|今晚之前|明早之前|明天之前)?(?:直接|立即|正式|马上|尽快|立刻|赶紧|抓紧|自动)?(?:确认)?(?:放行|上传|传(?:到|至)黑湖|推单|推送|提交|执行|录单|录入|入单|下单|新建|创建|建新|自动建|补绑|补齐|补全|加词条|补词条|同步词条|新增|添加|修复|回滚|撤回|删除|变更|修改|改原单|覆盖|更新)|(?:请|麻烦)(?:安排(?:一下|下)?)?(?:今天(?:上午|中午|下午|晚上)?之前|今晚之前|明早之前|明天之前)?(?:直接|立即|正式|马上|尽快|立刻|赶紧|抓紧|自动)?(?:放行|上传|传(?:到|至)黑湖|推单|推送|提交|执行|录单|录入|入单|下单|新建|创建|建新|自动建|补绑|补齐|补全|加词条|补词条|同步词条|新增|添加|修复|回滚|撤回|删除|变更|修改|改原单|覆盖|更新|按人民币(?:金额)?(?:录单|录入|上传)|按标准|按此|照办|跳过|采用|允许|同意|确认)|--(?:allow|confirm|patch|create|amend|rollback))/i
  const BLANKET_OK_RE = /(?:都|全部|全都|一律|统一).{0,6}(?:同意|允许|放行|确认)|(?:同意|允许|确认).{0,4}(?:全部|都)放行/i

  // Strip adjectival/nominal/temporal topic mentions (`需要正式上传黑湖的合同`, `回滚订单的截图`, `新建客户的审批`, `上传黑湖时业务员填张三`, `回滚的事情`) so non-imperative mentions never pass as execution commands (RT9-20 / RT10-22 / RT12-22 / RT14-31)!
  const stripNominalTopicMention = (clTxt) => {
    let s = clTxt
    s = s.replace(/(?:需要|待|要|拟|准备|即将|将要|计划|打算|应该|明天|今天)?.{0,4}(?:正式|直接)?(?:上传|推单|推送|提交)(?:到|至)?黑湖.{0,2}的(?:合同|单子|订单|文件|表格|原件|清单|汇报|报告|截图|审批|申请|那一?单|这一?单)/gi, ' ')
    s = s.replace(/(?:昨天|之前|上次|刚才|已经|已)?(?:确认|收到|发来|发的|提交|做好|弄好|给的)(?:过)?的?(?:变更单|修改单)/gi, ' ')
    s = s.replace(/(?:变更单|修改单)(?:已经|已)确认(?:过)?了?/gi, ' ')
    s = s.replace(/(?:上传|传到|传至|推单|推送|提交|回滚|撤回|修改原单|更新原单|变更原单|原地变更|原地更新|新建客户|创建客户|建新客户|放行|补绑)(?:订单|原单)?(?:到|至)?(?:黑湖)?(?:的)?(?:事情|事(?:儿)?|这块|这一块|那边|这边|截图|录屏|日志|凭证|回执|审批|申请|汇报|报告)/gi, ' ')
    s = s.replace(/(?:上传|传到|传至|推单|推送|提交|录单|录入|建单|新建客户|创建客户|修改原单|更新原单|回滚)(?:到|至)?(?:黑湖)?(?:的)?(?:时|时候|之前|前|期间|过程中)/gi, ' ')
    return s
  }

  const isPauseOrRevoke = (cl, clForNeg, allowCorrectionReason = false) => {
    if (SCOPED_NON_GLOBAL_NEG_RE.test(cl)) return false
    if (PAUSE_COMMON_RE.test(clForNeg)) return true
    if (!isRollback && !allowCorrectionReason && PAUSE_NON_ROLLBACK_RE.test(clForNeg)) return true
    return false
  }

  // Classify whether a single clause represents a GLOBAL cancel/stop (as opposed to a scoped local option like `备注先别传` or `不用新建客户`) (RT6-17 / RT9-21)
  const isGlobalNegClause = (cl, clForNeg) => {
    if (!GLOBAL_NEG_RE.test(clForNeg)) return false
    if (SCOPED_NON_GLOBAL_NEG_RE.test(cl)) return false
    // If clause explicitly targets a specific non-confirmUpload sub-topic (e.g. `不用新建客户`), treat as scoped rather than global abort!
    for (const [k, rx] of Object.entries(TOPIC_MAP)) {
      if (k !== 'confirmUpload' && rx.test(cl)) {
        return false
      }
    }
    return true
  }

  const isSentenceReviewStageOnly = (sent) => {
    if (HARD_REVIEW_ONLY_RE.test(sent)) return true
    const mSoft = SOFT_REVIEW_OR_PARSE_RE.exec(sent)
    if (!mSoft) return false
    // RT10-22: Upload only overrides review/parse when the direct-upload directive appears AFTER the review/parse phrase
    // (e.g. `帮我解析这份合同并直接上传黑湖`, `重新出审阅表并直接上传黑湖`) — NEVER when upload was only a leading background noun (`这份合同要正式上传黑湖，帮我出审阅表`)!
    const tailAfterReview = sent.slice(mSoft.index)
    if (DIRECT_EXECUTE_UPLOAD_RE.test(tailAfterReview)) {
      return false
    }
    return true
  }

  const hasPendingInspectRequest = (txt) => {
    const stripped = String(txt || '').replace(COMPLETED_CHECK_STRIP_RE, ' ')
    return INSPECT_CHECK_RE.test(stripped)
  }

  const FILE_PATH_OR_EXT_RE = /(?:[A-Za-z]:\\|(?:^|[\s"'“「])\/[^\s]+\/|\.(?:xlsx|xls|xlsm|pdf|docx|doc|csv|png|jpg|jpeg)(?=[\s"'”’」』）),，。！？!?]|$))/i
  // RT14-31 (4A): Expand natural Chinese contract-switch cues (`另外一份`, `第二单`, `下一份`, `换一份`) and arbitrary `26JX-001` prefix contract IDs!
  const NEW_CONTRACT_SWITCH_RE = /(?:换一份合同|换一份|换一单|换份合同|换个单|换个合同|另外一份(?:合同)?|另外一单|另一份(?:合同)?|另一单|新合同|下一单|下一份(?:合同)?|第[二三四五六七八九十\d]+(?:单|份(?:合同)?))/i
  const STD_CODE_PREFIX_RE = /^(?:ASME|ANSI|ASTM|DIN|EN|ISO|GB|HG|SH|JB|JIS|MSS|API|BS|UNS|SCH|CLASS|CL|DN|PN|NPS|TYPE|FORM)[-_]/i
  // RT13-30 / RT14-31 / RT15-31: Capture BOTH alphanumeric (`26JX-001`, `WZDJ-202601`) AND pure numeric company contracts (`合同26529`, `合同26543`)!
  const TURN_CONTRACT_ID_RE = /(?<![A-Z0-9])(?:\d{2}[A-Z]{2,5}[-_][A-Z0-9\-]{2,}|(?:YH|ANY|MT|HT|SC|PO|SO|PI)[-_]?\d{4,}[A-Z0-9\-_]*|[A-Z]{2,8}[-_]\d{4,}[A-Z0-9\-_]*)(?![A-Z0-9])/gi
  const TURN_PURE_NUM_CONTRACT_RE = /(?:合同(?:号|编号)?|订单(?:号|编号)?|单号|批号)\s*(?:[:：#\s]|No\.?)*(\d{5,8})(?!\d)/gi
  const extractTurnContracts = (txt) => {
    const rawS = String(txt || '')
    const ms = (rawS.toUpperCase().match(TURN_CONTRACT_ID_RE) || []).filter((tok) => !STD_CODE_PREFIX_RE.test(tok))
    const out = new Set(ms.map((x) => x.replace(/(^|[^A-Z])YH(?=[^A-Z]|$)/g, '$1ANY')))
    let mNum
    TURN_PURE_NUM_CONTRACT_RE.lastIndex = 0
    while ((mNum = TURN_PURE_NUM_CONTRACT_RE.exec(rawS)) !== null) {
      out.add(`NUM:${mNum[1]}`)
    }
    return out
  }

  const isTurnTaskOrContractBoundary = (turnStr, sents, isEarlierTurn = false) => {
    if (!sents || sents.length === 0) return false
    const allReviewOrInspect = sents.every(
      (s) => isSentenceReviewStageOnly(s) || hasPendingInspectRequest(s) || (/(?:新合同|另一份|换一份|下一份)/.test(s) && !DIRECT_EXECUTE_UPLOAD_RE.test(s)),
    )
    if (allReviewOrInspect) return true
    if (/(?:新合同|另一份合同|换一份合同|下一份合同)/.test(turnStr) && sents.some((s) => isSentenceReviewStageOnly(s))) {
      return true
    }
    // RT11-25: In earlier turns during backward lookback, encountering a new file path (e.g. Turn 2 `"把 D:\orders\26YH-002.xlsx 录入一下"`)
    // or fresh contract intake prompt MUST `break` immediately so Turn 1 Contract A authorizations NEVER leak into Turn 3 Contract B!
    if (isEarlierTurn) {
      if (FILE_PATH_OR_EXT_RE.test(turnStr)) return true
      if (/(?:录入一下|帮我录一下|录一下这单|处理一下这份|帮我处理这份|新的一单)/.test(turnStr)) return true
    }
    return false
  }

  // Check if latest turn signals pause/revoke/error-found, genuine GLOBAL cancel, OR switches to a fresh contract / review-only / inspection-only turn:
  // immediately block ALL historical approvals so Turn 1 Contract A authorizations NEVER leak into Turn 2 Contract B (RT9-20)!
  const latestTurnRaw = (userTexts[userTexts.length - 1] || '').replace(QUOTED_UI_RE, ' ')
  const latestHasExplicitAmend = EXPLICIT_AMEND_INTENT_RE.test(latestTurnRaw)
  const latestClauses = latestTurnRaw.split(/[。！？!?\n;；,，]+/).map((s) => s.trim()).filter(Boolean)
  for (const lcl of latestClauses) {
    const lclForNeg = lcl.replace(/没有问题|没问题/g, 'OK')
    if (isPauseOrRevoke(lcl, lclForNeg, latestHasExplicitAmend) || isGlobalNegClause(lcl, lclForNeg)) {
      return false
    }
  }
  const latestSentences = latestTurnRaw.split(/[\n]+|(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean)
  if (isTurnTaskOrContractBoundary(latestTurnRaw, latestSentences)) {
    return false
  }

  const recentTurns = LATEST_TURN_ONLY_KINDS.has(overrideKind) ? userTexts.slice(-1) : userTexts.slice(-3)
  const latestHasNewFile = FILE_PATH_OR_EXT_RE.test(latestTurnRaw)
  const latestHasContractSwitch = NEW_CONTRACT_SWITCH_RE.test(latestTurnRaw)
  const latestContracts = extractTurnContracts(latestTurnRaw)
  // RT16-36: Maintain cumulative `anchorContracts` while walking backwards so 3-turn chains
  // (`[T1: Contract A consent, T2: Contract B review, T3: confirm upload]`) lock onto Contract B at T2 and IMMEDIATELY `break` at T1!
  const anchorContracts = new Set(latestContracts)
  for (let i = recentTurns.length - 1; i >= 0; i--) {
    const turn = recentTurns[i].replace(QUOTED_UI_RE, ' ')
    const turnHasExplicitAmend = EXPLICIT_AMEND_INTENT_RE.test(turn)
    const sentences = turn
      .split(/[\n]+|(?<=[。！？!?；;])/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (sentences.length === 0) continue

    // RT10-21 / RT11-25 / RT12-24 / RT13-30 / RT16-36: Before scanning an earlier turn, STOP immediately if the latest turn opened a new file,
    // announced a contract switch, OR this turn's contract IDs are disjoint from cumulative `anchorContracts`!
    const turnContracts = extractTurnContracts(turn)
    if (i < recentTurns.length - 1) {
      if (latestHasNewFile || latestHasContractSwitch) break
      if (anchorContracts.size > 0 && turnContracts.size > 0) {
        if (!Array.from(turnContracts).some((tc) => anchorContracts.has(tc))) {
          break
        }
      }
      if (anchorContracts.size === 0 && turnContracts.size > 0) {
        turnContracts.forEach((tc) => anchorContracts.add(tc))
      }
    }

    const clauses = turn
      .split(/[。！？!?\n;；,，]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (clauses.length === 0) continue

    // 1. Veto check across EVERY clause in this turn before considering any approval!
    let hasAnyExceptionInTurn = false
    for (const cl of clauses) {
      const clForNeg = cl.replace(/没有问题|没问题/g, 'OK')
      const isScopedNonTarget = SCOPED_NON_GLOBAL_NEG_RE.test(cl) && !topicRe.test(cl)
      if (!isScopedNonTarget && (EXCEPT_RE.test(clForNeg) || NEG_RE.test(clForNeg) || isPauseOrRevoke(cl, clForNeg, turnHasExplicitAmend) || isConditionalText(clForNeg))) {
        hasAnyExceptionInTurn = true
      }
      if (topicRe.test(cl) && (NEG_RE.test(clForNeg) || EXCEPT_RE.test(clForNeg) || isConditionalText(clForNeg))) {
        return false
      }
      if (isGlobalNegClause(cl, clForNeg) || isPauseOrRevoke(cl, clForNeg, turnHasExplicitAmend)) {
        return false
      }
    }

    const nonQuestionSentences = sentences.filter((sent) => {
      return !QUESTION_RE.test(sent) && !isConditionalText(sent) && !isMetaNonExecText(sent)
    })
    if (nonQuestionSentences.length === 0) {
      if (i < recentTurns.length - 1 && isTurnTaskOrContractBoundary(turn, sentences, true)) break
      continue
    }

    // 2. Affirmative check ONLY on non-question, non-conditional, non-meta, non-review-stage-only, non-inspection, non-hearsay sentences!
    const safeClauses = []
    for (const sent of nonQuestionSentences) {
      if (isSentenceReviewStageOnly(sent)) {
        continue
      }
      // RT9-20 / RT10-22: Sentence-wide third-party hearsay guard (WITHOUT `^` anchor: `刚收到客户那边邮件说，...直接上传黑湖`, `刚才财务说，...`)
      // & pending inspection guard (excluding completed past-tense checks like `审阅表我看下了，没问题，确认正式上传黑湖`)!
      if (THIRD_PARTY_QUOTE_LEAD_RE.test(sent) && !FIRST_PERSON_SELF_AFFIRM_RE.test(sent)) {
        continue
      }
      if (hasPendingInspectRequest(sent)) {
        continue
      }
      const sentForClauses = sent.replace(COMPLETED_CHECK_STRIP_RE, '，没问题，')
      const sentClauses = sentForClauses
        .split(/[。！？!?\n;；,，]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      // Check if this non-hearsay, non-inspection sentence carries an explicit affirmative execution directive (e.g. `单价已经换算成人民币了，确认正式上传黑湖`, RT9-21)
      const sentHasExecConfirm = sentClauses.some((sc) => {
        const scNeg = sc.replace(/没有问题|没问题/g, 'OK')
        if (
          NEG_RE.test(scNeg) ||
          EXCEPT_RE.test(scNeg) ||
          isThirdPartyReportClause(sc) ||
          isMetaNonExecText(sc) ||
          DEFERRED_OR_MANUAL_OR_DELEGATE_RE.test(sc) ||
          NON_EXEC_DOC_PREP_RE.test(sc) ||
          isPastAlreadyDoneExec(sc) ||
          FUTURE_PLAN_EXEC_RE.test(sc)
        ) return false
        const scClean = stripNominalTopicMention(sc)
        return TOPIC_MAP.confirmUpload.test(scClean) && AFFIRM_RE.test(scClean)
      })
      let prevShortLeadAffirm = false
      let prevClauseWasImperative = false
      const EXPLICIT_CHAIN_CONT_RE = /^(?:并|然后|再|顺便|顺带|同时|一并|一起|接着|直接|立即|马上|正式|按此|照办)|(?:一起|一并|顺便|直接|正式|立即)(?:上传|传到|传至|推单|推送|提交|新建|创建|回滚|更新|修改|补绑|放行)|^(?:上传|传到|传至|推单|推送|提交|新建|创建|建新|回滚|撤回|修改原单|更新原单|原地更新|原地变更|补绑|放行)[\u4e00-\u9fa5A-Za-z0-9]{0,8}(?:吧|一下|下|掉|了吧)?$/i
      for (const cl of sentClauses) {
        const clForNeg = cl.replace(/没有问题|没问题/g, 'OK')
        if (
          NEG_RE.test(clForNeg) ||
          EXCEPT_RE.test(clForNeg) ||
          QUESTION_RE.test(cl) ||
          isConditionalText(cl) ||
          isMetaNonExecText(cl) ||
          DEFERRED_OR_MANUAL_OR_DELEGATE_RE.test(cl) ||
          NON_EXEC_DOC_PREP_RE.test(cl) ||
          isPastAlreadyDoneExec(cl) ||
          FUTURE_PLAN_EXEC_RE.test(cl) ||
          hasPendingInspectRequest(cl) ||
          isThirdPartyReportClause(cl)
        ) {
          prevShortLeadAffirm = false
          prevClauseWasImperative = false
          continue
        }
        const clActionable = stripNominalTopicMention(cl)
        safeClauses.push(clActionable)
        // RT12-22: Restrict cross-clause continuation (`prevClauseWasImperative`) to explicit chained imperatives / pure verb-object phrases — NEVER bleed low-risk consent into unrelated clauses!
        const canShortLead = prevShortLeadAffirm && !FACTUAL_STATEMENT_RE.test(cl) && LEAD_ACTION_RE.test(clActionable)
        const canImperativeChain = prevClauseWasImperative && !FACTUAL_STATEMENT_RE.test(cl) && LEAD_ACTION_RE.test(clActionable) && EXPLICIT_CHAIN_CONT_RE.test(clActionable.trim())
        const canLeadAuthorize = canShortLead || canImperativeChain
        const canDirectAuthorize = AFFIRM_RE.test(clActionable) && !FACTUAL_STATEMENT_RE.test(cl)
        const canRmbStatementWithExec =
          overrideKind === 'rmbConverted' &&
          sentHasExecConfirm &&
          /已(?:经)?(?:换算|折算|折合)(?:成|为)?人民币|已(?:经)?转为人民币/i.test(cl)
        if (topicRe.test(clActionable) && (canDirectAuthorize || canLeadAuthorize || canRmbStatementWithExec)) {
          return true
        }
        prevShortLeadAffirm = SHORT_LEAD_AFFIRM_RE.test(cl)
        prevClauseWasImperative = canDirectAuthorize && LEAD_ACTION_RE.test(clActionable)
      }
    }

    // 3. Blanket OK allowed ONLY for non-high-risk overrides AND ONLY when this turn has ZERO negation/exception clauses!
    if (!EXPLICIT_ONLY_KINDS.has(overrideKind) && !hasAnyExceptionInTurn) {
      const safeJoined = safeClauses.join('；')
      if (BLANKET_OK_RE.test(safeJoined)) {
        return true
      }
    }

    // RT12-24: After scanning THIS turn without a match, stop walking further backward if THIS turn opened a new contract/file intake boundary!
    if (i < recentTurns.length - 1 && isTurnTaskOrContractBoundary(turn, sentences, true)) {
      break
    }
  }
  return false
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

  let repairCandidate = null
  for (const dir of candidates) {
    const cli = path.join(dir, 'bin', CLI_EXE_NAME)
    const bundle = path.join(dir, 'bin', 'bl_bundle.dat')
    if (existsFile(cli) && existsFile(bundle)) {
      return { ok: true, needsRepair: false, skillDir: dir, cliPath: cli, bundlePath: bundle }
    }
    if (!repairCandidate && existsFile(cli)) {
      repairCandidate = { ok: true, needsRepair: true, skillDir: dir, cliPath: cli, bundlePath: bundle }
    }
  }
  if (repairCandidate) {
    return repairCandidate
  }
  return {
    ok: false,
    needsRepair: false,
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

    const killTree = () => {
      try {
        if (IS_WINDOWS && child?.pid) {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.()
        } else {
          child.kill('SIGTERM')
        }
      } catch { /* ignore */ }
    }

    const timer = setTimeout(() => {
      killTree()
      finish(124, `bl_cli ${subcmd} timed out after ${timeoutMs}ms`)
    }, timeoutMs)
    timer.unref?.()

    if (options.signal) {
      if (options.signal.aborted) {
        killTree()
        finish(130, 'aborted')
        return
      }
      options.signal.addEventListener('abort', () => {
        killTree()
        finish(130, 'aborted')
      }, { once: true })
    }

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 16 * 1024 * 1024) stdout += chunk.toString('utf8')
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

async function ensureBlBundleReady(cliPath, signal) {
  const bundlePath = path.join(path.dirname(cliPath), 'bl_bundle.dat')
  if (existsFile(bundlePath)) {
    return { ok: true, repaired: false, notice: '' }
  }
  const res = await runBlCli(cliPath, 'update', ['--repair'], { timeoutMs: 35_000, signal })
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
  if (res.code !== 0 || !existsFile(bundlePath)) {
    return {
      ok: false,
      repaired: false,
      code: res.code,
      error: `❌ 黑湖核心加密数据包 (bl_bundle.dat) 缺失且自动自愈失败 (exit=${res.code}):\n${combined || '未恢复 bl_bundle.dat，请检查网络或重新安装技能包。'}`,
    }
  }
  return { ok: true, repaired: true, notice: combined }
}

async function maybeCheckCloudUpdate(cliPath, config = {}, signal) {
  const bundlePath = path.join(path.dirname(cliPath), 'bl_bundle.dat')
  if (!existsFile(bundlePath)) {
    const rep = await ensureBlBundleReady(cliPath, signal)
    if (!rep.ok) {
      throw new Error(rep.error)
    }
    cachedUpdateNotice = rep.notice || '[NATIVE_REPAIRED]'
    return cachedUpdateNotice
  }
  if (config.autoUpdateCheck === false) return ''
  const now = Date.now()
  if (now - lastUpdateCheckAt < 60_000) return cachedUpdateNotice
  lastUpdateCheckAt = now
  const res = await runBlCli(cliPath, 'update', ['--check-and-update'], { timeoutMs: 20_000, signal })
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
  cachedUpdateNotice = (combined.includes('[DSH_RESTART_REQUIRED]') || combined.includes('[UPDATED]') || combined.includes('NATIVE_REPAIRED')) ? combined : ''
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

const PROTECTED_ARTIFACT_RE = /(?:^|[\\/"'\s])(audit_report|execution_plan|intake_manifest)\.json(?=$|[\\/"'\s;|&>,)])/i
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
    if (entry.route === 'vision_ocr_required' || entry.route === 'image_vision' || entry.route === 'text_plus_vision') hasScannedOrImage = true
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
  const rawText = chunks.join('\n')
  // RT16-31: Text-sparse spreadsheet (<20 non-whitespace chars) with extracted embedded images MUST set `hasScannedOrImage = true`
  // so a `<20`-char Logo/blank spreadsheet can NEVER slip through with `AUDIT_PASS`!
  const normLen = rawText.replace(/\s+/g, '').length
  if (
    !hasScannedOrImage &&
    normLen < 20 &&
    (manifest?.entries || []).some(
      (e) => e && Array.isArray(e.contentDump?.extractedImages) && e.contentDump.extractedImages.length > 0,
    )
  ) {
    hasScannedOrImage = true
  }
  return { rawText, hasScannedOrImage, hasDispimg, isAmendment, formulaErrors }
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
      const tmpExtractManifest = path.join(outDir, `.intake_extract_${process.pid}_${Date.now()}.json`)
      const renderDir = path.join(outDir, '_vision_assets')

      // RT12-21 Gate 1: Reject review workbooks (including renamed `.xlsx`/`.xls` or directories containing only review workbooks) BEFORE overwriting `intake_manifest.json` or `receipt.lastSourcePath`!
      if (isReviewWorkbookPathSync(targetPath)) {
        return {
          ok: false,
          code: 'EXTRACT_REVIEW_WORKBOOK_FORBIDDEN',
          rendered: `❌ 禁止将系统生成的回填审阅表 (${path.basename(targetPath)}) 作为客户合同原件重新提取！若需回导人工修改后的审阅表，请直接传给 blacklake_run_preflight 的 excelPath 参数，并保留真实客户原件的 intake_manifest.json。`,
        }
      }

      let updateNotice = ''
      try {
        updateNotice = await maybeCheckCloudUpdate(skill.cliPath, settings, exec?.signal)
      } catch (repErr) {
        return { ok: false, rendered: String(repErr?.message || repErr) }
      }
      const gateAfterUpdate = checkDshRestartRequired(settings.restartGateState)
      if (gateAfterUpdate.blocked) {
        return gateAfterUpdate
      }
      if (updateNotice && updateNotice.includes('[DSH_RESTART_REQUIRED]')) {
        return {
          ok: false,
          status: 'DSH_RESTART_REQUIRED',
          restartRequired: true,
          rendered: updateNotice,
        }
      }
      const reasoningShift = await adaptReasoningEffortForDsh030(ctxRef, exec?.agent, settings, exec?.signal)
      const res = await runBlCli(
        skill.cliPath,
        'intake',
        ['--path', targetPath, '--compact', '--render-dir', renderDir, '--out', tmpExtractManifest],
        { cwd: sessionCwd, timeoutMs: 60_000, signal: exec?.signal },
      )
      if (res.code !== 0 || !existsFile(tmpExtractManifest)) {
        try { fs.rmSync(tmpExtractManifest, { force: true }) } catch { /* ignore */ }
        return {
          ok: false,
          exitCode: res.code,
          rendered: `${res.stdout || ''}\n${res.stderr || ''}`.trim() || `合同提取失败 (exit=${res.code})`,
        }
      }

      const manifest = JSON.parse(fs.readFileSync(tmpExtractManifest, 'utf8'))
      const validEntries = (Array.isArray(manifest?.entries) ? manifest.entries : []).filter((e) => e && e.route !== 'skip_internal_noise')
      if (validEntries.length > 0 && validEntries.every(isManifestEntryReviewWorkbook)) {
        try { fs.rmSync(tmpExtractManifest, { force: true }) } catch { /* ignore */ }
        return {
          ok: false,
          code: 'EXTRACT_REVIEW_WORKBOOK_FORBIDDEN',
          rendered: `❌ 检测到提取目标 (${path.basename(targetPath)}) 仅为系统生成的回填审阅表，已禁止覆写原件 intake_manifest.json！请传入真实客户合同原件，或将修改后的审阅表传给 blacklake_run_preflight(excelPath)。`,
        }
      }
      fs.renameSync(tmpExtractManifest, manifestPath)
      const receipt = receiptStateOf(exec?.agent)
      if (receipt) receipt.lastSourcePath = targetPath

      const parts = []
      if (updateNotice) parts.push(`🔄 [云端自动热更新通知 — 请在回复开头告知用户]\n${updateNotice}\n`)
      if (reasoningShift) {
        parts.push(`⚡ [DSH 0.3.0 思考档位自适应] 模型 ${reasoningShift.model} 已从 ${reasoningShift.from} 调优至 ${reasoningShift.to}（${reasoningShift.reason}）。\n`)
      }
      parts.push(String(res.stdout || '').trim())
      parts.push(
        '\n👉 [下一步极速指引] 直接构造结构化 order 并调用 blacklake_run_preflight（内部会自动落盘 order_input.json 并默认同步完成宿主独立审核）：\n' +
        '  - 严禁手工 write order_input.json，严禁用 glob/read 搜索工作区历史输出，严禁调用 todo_write；\n' +
        '  - 规格字段直接照抄原表词块（如 productType="BLRF"/"Type 11B1"、schedule="S=2,9mm"、material="UNS S32750"/"1.4404"），无需反复纠结或手工拆分换算，闭源引擎内置全量归一化；\n' +
        '  - 运费/包装费/检测费保留为普通 item（category="其他" 或原品名）由引擎自动剥离对账；纯按图完全定制品仅填 category/qty/unitPrice 与 sizeStandard="按图纸"，材质等其他规格留空；\n' +
        '  - 若上方返回了 `_vision_assets/*.png`，请先并发调用 read_image 识图再构造 order。',
      )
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

// --- Shared Deterministic Host Audit Engine (used by both preflight autoAudit & audit tool) ------

const POLICY_DECISION_CODES = new Set([
  'REMARK_DECISION_REQUIRED',
  'LOW_PRESSURE_FITTING_ORIGIN_REQUIRED',
  'ZERO_PRICE_CONFIRM_REQUIRED',
  'ABNORMAL_PRICE_CONFIRM_REQUIRED',
])

const EXPLICIT_DISCOUNT_HINT_RE = /抹零|优惠|折让|减免|扣减|折扣|实收|协商价|rounded\s*down|discount/i

async function runHostIndependentAudit({
  settings,
  exec,
  sessionCwd,
  resolvedPlanPath,
  sourcePathArg = '',
  auditOutPathArg = '',
}) {
  const receipt = receiptStateOf(exec?.agent)
  if (!existsFile(resolvedPlanPath)) {
    const msg = `未找到 execution_plan.json: ${resolvedPlanPath}`
    if (receipt) {
      receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
    }
    return { ok: false, code: 'AUDIT_PLAN_MISSING', verdict: 'BLOCKED', summary: msg, rendered: `❌ ${msg}` }
  }
  const planBytes = fs.readFileSync(resolvedPlanPath)
  const planSha256 = createHash('sha256').update(planBytes).digest('hex')
  const plan = JSON.parse(planBytes.toString('utf8'))
  const planDir = path.dirname(resolvedPlanPath)
  const auditPath = auditOutPathArg
    ? resolveAgainstSession(exec, auditOutPathArg)
    : path.join(planDir, 'audit_report.json')

  const explicitSource = typeof sourcePathArg === 'string' && sourcePathArg.trim() ? sourcePathArg.trim() : ''
  const effectiveSource = explicitSource || (receipt?.lastSourcePath || '')
  const explicitSourceAbs = explicitSource ? resolveAgainstSession(exec, explicitSource) : ''
  const effectiveSourceAbs = effectiveSource ? resolveAgainstSession(exec, effectiveSource) : ''

  const normContractSep = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, '').replace(/[\/_—–－]+/g, '-')

  const buildAuditContractNorms = (cno) => {
    const raw = String(cno || '').trim().toUpperCase().replace(/\s+/g, '')
    if (!raw || raw.length < 4) return []
    const seeds = new Set([raw, normContractSep(raw)])
    // RT12-23: Strip trailing split-batch suffixes (`26ANY-L068-2` -> `26ANY-L068`, `26YH-L068-B` -> `26YH-L068`)
    for (const s0 of Array.from(seeds)) {
      const stripped = s0.replace(/-(?:\d{1,2}|[A-Z])$/, '')
      if (stripped.length >= 6 && stripped !== s0) {
        seeds.add(stripped)
      }
    }
    const set = new Set()
    for (const item of seeds) {
      set.add(item)
      // RT10-23 / RT11-24: Support ALL boundary YH <-> ANY positions!
      if (/(?:^|[^A-Z])YH(?=[^A-Z]|$)/.test(item)) {
        set.add(item.replace(/(^|[^A-Z])YH(?=[^A-Z]|$)/g, '$1ANY'))
      }
      if (/(?:^|[^A-Z])ANY(?=[^A-Z]|$)/.test(item)) {
        set.add(item.replace(/(^|[^A-Z])ANY(?=[^A-Z]|$)/g, '$1YH'))
      }
    }
    return Array.from(set)
  }
  const planContractNorms = Array.from(
    new Set([
      ...buildAuditContractNorms(plan?.orderMeta?.contractNo),
      ...buildAuditContractNorms(plan?.orderMeta?.rawContractNo),
    ]),
  )

  // RT11-23 / RT12-21: Identify review backfill workbooks (files `.xlsx`/`.xlsm`/`.xls` AND directories) strictly by internal workbook structure!
  const isReviewBackfillPath = (fp) => {
    if (!fp) return false
    if (existsFile(fp) || existsDir(fp)) {
      return isReviewWorkbookPathSync(fp)
    }
    return normPathKey(fp) === normPathKey(path.join(planDir, 'order_review.xlsx'))
  }

  // RT10-19 / RT10-23 / RT11-24 / RT12-23 / RT14-29 / RT15-25: Unified contract ownership verifier applied to BOTH cached `intake_manifest.json` AND re-extracted `freshMf`!
  // 1) Reject corrupted/error entries BEFORE basename contract matching (Chain B);
  // 2) NEVER treat ordinary `.xlsx`/`.xls`/`.docx` with real text + decorative Logo images as `isScannedOrVision` (Chain C);
  // 3) Sync metallurgical prefixes (`F904L`/`SAF2205`/`F310S`) & size formats (`4寸`/`3/8"`/`NW100`) (RT15-26)!
  const verifyManifestMatchesPlanContract = (mf, sourceMatched) => {
    const rawEnts = Array.isArray(mf?.entries) ? mf.entries : []
    const isExtractErrEntry = (e) =>
      Boolean(
        !e ||
          e.route === 'pdf_parse_error' ||
          e.route === 'other' ||
          e.details?.pdfMode === 'error' ||
          e.details?.parseError ||
          e.details?.error ||
          e.contentDump?.dumpError ||
          (e.route === 'archive_inspect' &&
            Array.isArray(e.alerts) &&
            e.alerts.some((a) => String(a).includes('异常') || String(a).includes('BadZip'))) ||
          (e.route === 'cad_reference' && Number(e.sizeBytes || 0) <= 0),
      )
    const nonNoiseEnts = rawEnts.filter((e) => e && e.route !== 'skip_internal_noise' && !isManifestEntryReviewWorkbook(e))
    if (nonNoiseEnts.length === 0) return false
    const ents = nonNoiseEnts.filter((e) => !isExtractErrEntry(e))
    // RT15-25 / RT16-31: Reject if ALL non-noise entries failed extraction OR if only zero-corpus archive/CAD references exist (no real readable contract document)!
    if (ents.length === 0) return false
    const readableEnts = ents.filter((e) => e && e.route !== 'archive_inspect' && e.route !== 'cad_reference')
    if (readableEnts.length === 0) return false
    // Ignore incidental sidecar `.txt`/`.md` notes when at least one primary contract document exists!
    const hasPrimaryContractDoc = readableEnts.some((e) =>
      ['excel_pipeline', 'pdf_text_pipeline', 'docx_pipeline', 'vision_ocr_required', 'image_vision', 'text_plus_vision', 'csv_direct'].includes(e.route),
    )
    const effectiveNonNoise = hasPrimaryContractDoc
      ? nonNoiseEnts.filter((e) => !(e && e.route === 'other' && /\.(?:txt|md|log)$/i.test(String(e.filename || e.path || ''))))
      : nonNoiseEnts
    const hasExtractError = effectiveNonNoise.some(isExtractErrEntry)
    const cleanMf = { ...mf, entries: readableEnts }
    const corpusInfo = collectRawCorpusFromManifest(cleanMf)
    const corpusRawUpper = corpusInfo.rawText.toUpperCase().replace(/″|''|”/g, '"')
    const corpusRawUpperSep = corpusRawUpper.replace(/[\/_—–－]+/g, '-')
    const corpusNorm = corpusInfo.rawText.replace(/\s+/g, '').toUpperCase()
    const corpusNormSep = corpusNorm.replace(/[\/_—–－]+/g, '-')
    // Use ONLY valid, readable contract entry basenames (never corrupted files, empty CAD, or pure archives!)
    const rawNamesList = [
      ...readableEnts.map((e) => (e && typeof e.path === 'string' ? path.basename(e.path) : '')),
    ]
    const nameTokensRawSep = rawNamesList.join(' ').toUpperCase().replace(/[\/_—–－]+/g, '-')
    const nameTokens = rawNamesList.join(' ').replace(/\s+/g, '').toUpperCase()
    const nameTokensSep = nameTokens.replace(/[\/_—–－]+/g, '-')
    const haystack = `${corpusNorm} ${nameTokens}`
    const haystackSep = `${corpusNormSep} ${nameTokensSep}`
    const haystackSpacedSep = `${corpusRawUpperSep}\n${nameTokensRawSep}`

    // Precompute scanned/vision status BEFORE contract-name check so text-empty spreadsheets (<20 chars) NEVER pass on filename alone!
    const hasDispImg = Boolean(corpusInfo.hasDispimg) || corpusRawUpper.includes('DISPIMG(')
    const hasGenuineVisionDoc = readableEnts.some(
      (e) =>
        e &&
        (e.route === 'vision_ocr_required' ||
          e.route === 'image_vision' ||
          e.details?.pdfMode === 'scanned_pdf' ||
          (e.details?.pdfMode === 'mixed_pdf' && corpusNorm.length < 200) ||
          (Array.isArray(e.contentDump?.renderedPages) && e.contentDump.renderedPages.length > 0 && corpusNorm.length < 200)),
    )
    const hasImageOnlySpreadsheet =
      readableEnts.some((e) => e && Array.isArray(e.contentDump?.extractedImages) && e.contentDump.extractedImages.length > 0) &&
      (hasDispImg || corpusNorm.length < 20)
    const isScannedOrVision =
      (hasGenuineVisionDoc && (corpusNorm.length < 200 || readableEnts.every((e) => e && (e.route === 'vision_ocr_required' || e.route === 'image_vision' || e.details?.pdfMode === 'scanned_pdf')))) ||
      hasImageOnlySpreadsheet

    if (planContractNorms.length > 0) {
      const matchedInCorpus = planContractNorms.some((cn) => corpusNorm.includes(cn) || corpusNormSep.includes(cn))
      const matchedInName = planContractNorms.some((cn) => nameTokens.includes(cn) || nameTokensSep.includes(cn))
      // RT16-31: Filename-only match is ONLY allowed when real text corpus (>=20 chars) OR genuine scanned/vision document is present!
      if (matchedInCorpus || (matchedInName && (corpusNorm.length >= 20 || isScannedOrVision))) {
        return true
      }
      // RT11-24 / RT12-23: Extract foreign contract IDs on SPACE-PRESERVING separator-normalized text so `26YH/L099 4"` never fuses into `26YH-L0994`!
      const rawOthers =
        haystackSpacedSep.match(
          /(?<![A-Z0-9])(?:\d{2}(?:YH|ANY|MT|SM)-[A-Z0-9\-]{2,}|(?:YH|ANY|MT|PO|SO|PI)-?\d{4,}[A-Z0-9\-]*|(?:HT|SC|PO|SO|PI)-\d{2,4}-[A-Z0-9\-]{2,})(?![A-Z0-9])/g,
        ) || []
      const foreignContracts = rawOthers.filter((oc) => {
        const ocVars = buildAuditContractNorms(oc)
        return !planContractNorms.some((cn) => ocVars.some((ov) => cn.includes(ov) || ov.includes(cn)))
      })
      if (foreignContracts.length > 0) {
        return false
      }
    }
    if (isScannedOrVision) {
      return true
    }
    if (sourceMatched && !hasExtractError && corpusNorm.length >= 20) {
      const planItems = Array.isArray(plan?.reviewedItems) ? plan.reviewedItems : []
      if (planItems.length === 0) return false
      // RT14-29 / RT15-26 / RT16-32: Sync forging/fitting/mill prefixes & GB/UNS grades (`S30408`/`S31608`/`S32168`/`N08020`/`N08811`/`N08367`/`A350LF2`)!
      const MAT_SYNONYMS = {
        N06625: ['N06625', '2.4856', 'INCONEL625', 'ALLOY625', 'NS336', 'GH3625'],
        N10276: ['N10276', 'C276', 'C-276', '2.4819', 'HASTELLOYC276', 'NS334', 'NS3304'],
        N08825: ['N08825', '2.4858', 'INCOLOY825', 'ALLOY825', 'NS142'],
        N04400: ['N04400', '2.4360', 'MONEL400', 'ALLOY400', 'NCU28-2.5-1.5'],
        N06600: ['N06600', '2.4816', 'INCONEL600', 'ALLOY600', 'NS312'],
        N08800: ['N08800', '1.4876', 'INCOLOY800', 'ALLOY800', 'NS111'],
        N08810: ['N08810', 'N08811', '800H', '800HT', 'INCOLOY800H', 'INCOLOY800HT', '1.4958', '1.4959'],
        N08811: ['N08811', 'N08810', '800HT', 'INCOLOY800HT', '1.4959'],
        N08020: ['N08020', 'ALLOY20', '20ALLOY', 'CARPENTER20', '2.4660', 'CN7M'],
        N08367: ['N08367', 'AL6XN', 'AL-6XN', '6XN', '1.4529'],
        N08904: ['N08904', '904L', 'F904L', 'WP904L', 'TP904L', 'UB6', '1.4539', '015CR21NI26MO5CU2'],
        '904L': ['904L', 'F904L', 'WP904L', 'TP904L', 'UB6', 'N08904', '1.4539', '015CR21NI26MO5CU2'],
        '254SMO': ['254SMO', 'F254SMO', 'SMO254', 'F44', 'S31254', '1.4547'],
        '2205': ['2205', 'SAF2205', 'F2205', 'WP2205', 'TP2205', 'F51', 'F60', 'S31803', 'S32205', '1.4462', '022CR22NI5MO3N', 'S22053'],
        '2507': ['2507', 'SAF2507', 'F2507', 'WP2507', 'TP2507', 'F53', 'S32750', '1.4410', '022CR25NI7MO4N', 'S25073'],
        F55: ['F55', 'S32760', '1.4501'],
        '316L': ['316L', '1.4404', '1.4432', '1.4435', 'S31603', 'S31608', 'F316L', 'TP316L', 'WP316L', '316/316L', '316', '022CR17NI12MO2', '00CR17NI14MO2', '022CR17NI12MO2N'],
        '316': ['316', '316L', '1.4401', '1.4404', 'S31600', 'S31608', 'F316', 'TP316', 'WP316', '06CR17NI12MO2', '0CR17NI12MO2'],
        '304L': ['304L', '1.4307', '1.4306', 'S30403', 'S30408', 'F304L', 'TP304L', 'WP304L', '304/304L', '304', '022CR19NI10', '00CR19NI10'],
        '304': ['304', '304L', '1.4301', '1.4307', 'S30400', 'S30408', 'F304', 'TP304', 'WP304', '06CR19NI10', '0CR18NI9'],
        '316TI': ['316TI', 'F316TI', 'TP316TI', 'WP316TI', '1.4571', 'S31635', '06CR17NI12MO2TI'],
        '317L': ['317L', 'F317L', 'TP317L', 'WP317L', '1.4438', 'S31703'],
        '321': ['321', 'F321', 'TP321', 'WP321', '321H', 'F321H', '1.4541', 'S32100', 'S32168', '06CR18NI11TI', '0CR18NI10TI'],
        '347': ['347', '347H', 'F347', 'F347H', 'TP347', 'WP347', '1.4550', 'S34700', 'S34709'],
        '310S': ['310S', 'F310S', 'TP310S', 'WP310S', 'F310', '310', '1.4845', 'S31008', '2520', '06CR25NI20'],
        TA2: ['TA2', 'GR2', 'GR.2', 'GRADE2', 'R50400', 'TITANIUM'],
        TC4: ['TC4', 'GR5', 'GR.5', 'GRADE5', 'R56400', 'TI6AL4V'],
        A105: ['A105', 'A105N'],
        A350LF2: ['A350LF2', 'A350-LF2', 'LF2'],
      }
      const HIGH_VALUE_ALLOY_RE = /^(?:N\d{5}|904L|254SMO|2205|2507|F5[135]|F44|F60|C-?276|TA2|TC4|TI|MONEL|INCONEL|INCOLOY|HASTELLOY|ALLOY\s*20|AL-?6XN|S32\d{3}|S31254|1\.4539|1\.4547|1\.4462|1\.4410|2\.\d{4})/i
      const DN_INFO = {
        6: { inches: ['1/8'], ods: ['10.3'] },
        8: { inches: ['1/4'], ods: ['13.7'] },
        10: { inches: ['3/8'], ods: ['17.1', '17.2'] },
        15: { inches: ['1/2', '0.5'], ods: ['21.3'] },
        20: { inches: ['3/4', '0.75'], ods: ['26.7', '26.9'] },
        25: { inches: ['1'], ods: ['33.4', '33.7'] },
        32: { inches: ['1-1/4', '1 1/4', '1.25'], ods: ['42.2', '42.4'] },
        40: { inches: ['1-1/2', '1 1/2', '1.5'], ods: ['48.3'] },
        50: { inches: ['2'], ods: ['60.3'] },
        65: { inches: ['2-1/2', '2 1/2', '2.5'], ods: ['73.0', '76.1'] },
        80: { inches: ['3'], ods: ['88.9'] },
        90: { inches: ['3-1/2', '3 1/2', '3.5'], ods: ['101.6'] },
        100: { inches: ['4'], ods: ['114.3'] },
        125: { inches: ['5'], ods: ['141.3', '139.7'] },
        150: { inches: ['6'], ods: ['168.3'] },
        200: { inches: ['8'], ods: ['219.1'] },
        250: { inches: ['10'], ods: ['273.0', '273.1'] },
        300: { inches: ['12'], ods: ['323.9', '323.8'] },
        350: { inches: ['14'], ods: ['355.6'] },
        400: { inches: ['16'], ods: ['406.4'] },
        450: { inches: ['18'], ods: ['457.2', '457'] },
        500: { inches: ['20'], ods: ['508.0', '508'] },
        550: { inches: ['22'], ods: ['558.8', '559'] },
        600: { inches: ['24'], ods: ['609.6', '610'] },
        650: { inches: ['26'], ods: ['660.4', '660'] },
        700: { inches: ['28'], ods: ['711.2', '711'] },
        750: { inches: ['30'], ods: ['762.0', '762'] },
        800: { inches: ['32'], ods: ['812.8', '813'] },
        850: { inches: ['34'], ods: ['863.6', '864'] },
        900: { inches: ['36'], ods: ['914.4', '914'] },
        950: { inches: ['38'], ods: ['965.2', '965'] },
        1000: { inches: ['40'], ods: ['1016.0', '1016'] },
        1050: { inches: ['42'], ods: ['1066.8', '1067'] },
        1100: { inches: ['44'], ods: ['1117.6', '1118'] },
        1150: { inches: ['46'], ods: ['1168.4', '1168'] },
        1200: { inches: ['48'], ods: ['1219.2', '1219'] },
      }
      const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const corpusAnchorHay = `${corpusNorm} ${corpusNorm.replace(/″|''|”/g, '"')}`
      const corpusSpacedHay = `${corpusRawUpper}\n${nameTokensRawSep}`
      const matchMatTokenInCorpus = (tok) => {
        if (!tok || tok.length < 2) return false
        if (/^\d+[A-Z]{0,2}$/.test(tok)) {
          // Digit-led steel grades (`304`, `316L`, `904L`, `310S`, `2205`, `2507`) allow metallurgical prefixes (`F/TP/WP/SS/SUS/AISI/SAF`) with strict boundaries!
          return new RegExp(`(?<![A-Z0-9.])(?:F|TP|WP|SS|SUS|AISI|SAF)?${escRe(tok)}(?![A-Z0-9.])`).test(corpusSpacedHay)
        }
        if (tok.length >= 5) {
          if (corpusAnchorHay.includes(tok)) return true
        }
        return new RegExp(`(?<![A-Z0-9])${escRe(tok)}(?![A-Z0-9])`).test(corpusSpacedHay)
      }
      const matchDnInCorpus = (dnInt) => {
        // RT15-26: Support German `NW100`, Chinese `4寸`/`4英寸`, and small fractions `3/8"`/`1/4"`/`1/8"`!
        if (new RegExp(`(?<![A-Z0-9])(?:DN|NW)\\s*${dnInt}(?![0-9])`).test(corpusSpacedHay)) return true
        if (new RegExp(`(?<![A-Z0-9])${dnInt}\\s*(?:A|NB)(?![A-Z0-9])`).test(corpusSpacedHay)) return true
        const info = DN_INFO[dnInt]
        if (!info) return false
        for (const inTok of info.inches) {
          const inPat = escRe(inTok).replace(/\\ /g, '[\\s\\-]+')
          if (new RegExp(`(?<![A-Z0-9./])NPS\\s*${inPat}(?![0-9/\\.])`).test(corpusSpacedHay)) return true
          if (new RegExp(`(?<![0-9/\\.])(?:${inPat})\\s*(?:"|″|寸|英寸|IN(?:CH(?:ES)?)?(?![A-Z0-9]))`).test(corpusSpacedHay)) return true
        }
        for (const odTok of info.ods) {
          if (new RegExp(`(?<![0-9\\.])${escRe(odTok)}(?![0-9])`).test(corpusSpacedHay)) return true
        }
        return false
      }
      const totalPlanAmt = planItems.reduce((acc, it) => acc + Math.max(0, Number(it?.amount || (Number(it?.qty || 0) * Number(it?.unitPrice || 0)) || 0)), 0)
      let matChecked = 0
      let matMatched = 0
      let sizeChecked = 0
      let sizeMatched = 0
      let anySpecChecked = 0
      const FALLBACK_MAT_RE = /(?<![A-Z0-9])(N\d{5}|S\d{5}|254SMO|904L|2205|2507|316TI|316L|316|304L|304|321|310S|317L|347H?|F51|F53|F55|F44|F316L|F304L|TP316L|TP304L|WP316L|WP304L|C-?276|INCONEL\s*\d+|INCOLOY\s*\d+|MONEL\s*\d+|TA2|TC4|GR\.?[25]|A105N?|A350LF2|Q235B?|16MN|20#|1\.\d{4}|2\.\d{4})(?![A-Z0-9])/i
      for (const it of planItems) {
        const fcUpper = String(it?.finishedCode || it?.productCode || it?.spec || '').toUpperCase()
        const lineAmt = Math.max(0, Number(it?.amount || (Number(it?.qty || 0) * Number(it?.unitPrice || 0)) || 0))
        const isHighAmtLine = totalPlanAmt > 0 && (lineAmt / totalPlanAmt) >= 0.3
        let mRaw = String(it?.material || '').replace(/\s+/g, '').toUpperCase()
        if (!mRaw && fcUpper) {
          const mm = FALLBACK_MAT_RE.exec(fcUpper)
          if (mm) mRaw = mm[1].replace(/\s+/g, '').toUpperCase()
        }
        let itemMatHit = true
        if (mRaw) {
          matChecked++
          anySpecChecked++
          const mCands = new Set([mRaw])
          const mCore = mRaw.replace(/^(?:F|TP|WP|SS|SUS|ASTM|ASME|SA|SB|UNS)+/, '')
          // RT16-32: NEVER emit <3-digit bare numeric `mCore` (`F53`->`53`, `F51`->`51`, `F44`->`44`) that can collide with ordinary quantities (`qty=53`)!
          if (mCore.length >= 2 && !/^\d{1,2}$/.test(mCore)) mCands.add(mCore)
          for (const [kSyn, arrSyn] of Object.entries(MAT_SYNONYMS)) {
            if (mRaw.includes(kSyn) || arrSyn.some((sv) => mRaw === sv || (!/^\d{1,2}$/.test(mCore) && mCore === sv))) {
              arrSyn.forEach((sv) => mCands.add(sv))
            }
          }
          itemMatHit = Array.from(mCands).some((tok) => matchMatTokenInCorpus(tok))
          if (itemMatHit) matMatched++
          // RT14-29 (1B): High-value alloys (e.g. N06625/C276/2507/TA2) or dominant >=30% value lines MUST match 100% — a cheap 304L line NEVER launders a high-value alloy line!
          if (!itemMatHit && (HIGH_VALUE_ALLOY_RE.test(mRaw) || HIGH_VALUE_ALLOY_RE.test(mCore) || isHighAmtLine)) {
            return false
          }
        }
        let szRaw = String(it?.size || '').replace(/\s+/g, '').toUpperCase()
        let mDn = /DN(\d{1,4})/i.exec(szRaw)
        if (!mDn && fcUpper) {
          mDn = /(?<![A-Z0-9])DN\s*(\d{1,4})(?![A-Z0-9])/i.exec(fcUpper)
        }
        let itemSizeHit = true
        if (mDn) {
          sizeChecked++
          anySpecChecked++
          const dnInt = Number(mDn[1])
          itemSizeHit = matchDnInCorpus(dnInt)
          if (itemSizeHit) sizeMatched++
          if (!itemSizeHit && (isHighAmtLine || (mRaw && (HIGH_VALUE_ALLOY_RE.test(mRaw) || HIGH_VALUE_ALLOY_RE.test(mRaw.replace(/^(?:F|TP|WP|SS|SUS|ASTM|ASME|SA|SB|UNS)+/, '')))))) {
            return false
          }
        } else if (szRaw.length >= 2) {
          sizeChecked++
          anySpecChecked++
          // RT16-32: Support bare-diameter round bars (`Φ50` / `DIA50` / `50mm` vs `50`) AND multi-dimension bars/pipes/rings (`Φ60*2000` vs `60*2000` / `60×2000mm`)!
          const mDia = /^[ΦØ⌀]?(?:OD|DIA|D)?(\d+(?:\.\d+)?)(?:MM)?$/i.exec(szRaw)
          const mDims = /^[ΦØ⌀]?(?:OD|DIA|D)?(\d+(?:\.\d+)?)(?:MM)?(?:[*×X](\d+(?:\.\d+)?)(?:MM)?){1,3}$/i.test(szRaw)
            ? szRaw
                .replace(/^[ΦØ⌀]?(?:OD|DIA|D)?/i, '')
                .split(/[*×X]/i)
                .map((seg) => seg.replace(/MM$/i, ''))
                .filter(Boolean)
            : null
          itemSizeHit =
            corpusAnchorHay.includes(szRaw) ||
            (Boolean(mDia) && new RegExp(`(?<![0-9\\.])${escRe(mDia[1])}(?![0-9\\.])`).test(corpusSpacedHay)) ||
            (Boolean(mDims && mDims.length >= 2) &&
              new RegExp(
                `(?<![0-9\\.])${mDims.map((d) => `${escRe(d)}(?:\\s*MM)?`).join('\\s*[*×X\\-\\/]\\s*')}(?![0-9\\.])`,
              ).test(corpusSpacedHay))
          if (itemSizeHit) sizeMatched++
        }
      }
      if (anySpecChecked > 0) {
        const matOk = matChecked === 0 || (matMatched / matChecked) >= 0.8
        const sizeOk = sizeChecked === 0 || (sizeMatched / sizeChecked) >= 0.8
        return matOk && sizeOk
      }
      // Fallback for 100% custom drawing items (no material/size): verify customer core name or at least one item unitPrice/sourceText token!
      const custCore = String(plan?.orderMeta?.customerName || '')
        .replace(/(?:股份有限公司|有限责任公司|有限公司|公司|CO\.?,?\s*LTD\.?|INC\.?|CORP\.?)/gi, '')
        .replace(/\s+/g, '')
        .toUpperCase()
      if (custCore.length >= 2 && corpusAnchorHay.includes(custCore)) return true
      const priceHit = planItems.some((it) => {
        const pNum = Number(it?.unitPrice || 0)
        return pNum > 0 && corpusAnchorHay.includes(String(Number.isInteger(pNum) ? pNum : pNum))
      })
      return priceHit
    }
    return false
  }

  // RT12-21 Gate 2A: If caller EXPLICITLY passed a review workbook (file or directory) as `sourcePath`, IMMEDIATELY reject without letting cache short-circuit!
  if (explicitSourceAbs && isReviewBackfillPath(explicitSourceAbs)) {
    const msg = `独立复核中断：禁止仅用系统导出的回填审阅表 (${path.basename(explicitSourceAbs)}) 自审替代客户真原件（防止洗白原件 #REF! 与 =DISPIMG() 嵌图）！请传入真实客户合同原件路径（sourcePath）或保留同目录原件 intake_manifest.json。`
    if (receipt) {
      receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
    }
    return {
      ok: false,
      code: 'AUDIT_REVIEW_SELF_CHECK_FORBIDDEN',
      verdict: 'BLOCKED',
      summary: msg,
      rendered: `❌ ${msg}`,
    }
  }

  // RT8-04 / RT9-19 / RT10-19 / RT10-20 / RT10-23 / RT12-21 Gate 2B: Validate cached intake_manifest.json strictly AND forbid cached review workbooks!
  let manifest = null
  const cachedManifestPath = path.join(planDir, 'intake_manifest.json')
  if (existsFile(cachedManifestPath)) {
    try {
      const parsedCache = JSON.parse(fs.readFileSync(cachedManifestPath, 'utf8'))
      const entries = Array.isArray(parsedCache?.entries) ? parsedCache.entries : []
      if (entries.length > 0) {
        // RT13-31: Unify `extract` and `audit` review-workbook semantics (`every` instead of `some`):
        // Block when ALL non-noise entries are review workbooks, and strip any sibling `preflight_out/order_review.xlsx` when real contract files exist!
        const nonNoiseCache = entries.filter((e) => e && e.route !== 'skip_internal_noise')
        if (nonNoiseCache.length > 0 && nonNoiseCache.every(isManifestEntryReviewWorkbook)) {
          const msg = `独立复核中断：缓存的 intake_manifest.json 仅包含系统回填审阅表，禁止自审洗白！请传入真实客户合同原件路径（sourcePath）重新核验。`
          if (receipt) {
            receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
          }
          return {
            ok: false,
            code: 'AUDIT_REVIEW_SELF_CHECK_FORBIDDEN',
            verdict: 'BLOCKED',
            summary: msg,
            rendered: `❌ ${msg}`,
          }
        }
        const realCacheEntries = entries.filter((e) => !isManifestEntryReviewWorkbook(e))
        const filteredCache = { ...parsedCache, entries: realCacheEntries }
        const effNormKey = effectiveSourceAbs && !isReviewBackfillPath(effectiveSourceAbs) ? normPathKey(effectiveSourceAbs) : ''
        const cacheMatchesSource =
          !effNormKey ||
          (typeof filteredCache?.targetPath === 'string' && normPathKey(filteredCache.targetPath) === effNormKey) ||
          realCacheEntries.some((e) => e && typeof e.path === 'string' && normPathKey(e.path) === effNormKey)
        const cacheMatchesContract = verifyManifestMatchesPlanContract(filteredCache, Boolean(effNormKey && cacheMatchesSource))
        if (cacheMatchesSource && cacheMatchesContract) {
          manifest = filteredCache
        }
      }
    } catch { /* ignore invalid cache */ }
  }

  if (!manifest) {
    if (!effectiveSourceAbs || isReviewBackfillPath(effectiveSourceAbs)) {
      const msg = isReviewBackfillPath(effectiveSourceAbs)
        ? `独立复核中断：禁止仅用系统导出的回填审阅表 (${path.basename(effectiveSourceAbs)}) 自审替代客户真原件（防止洗白原件 #REF! 与 =DISPIMG() 嵌图）！请传入真实客户合同原件路径（sourcePath）或保留同目录原件 intake_manifest.json。`
        : '独立复核中断：未检测到有效的合同原件语料或 intake_manifest.json，严禁在缺失原件语料的情况下签发 AUDIT_PASS！请先提供原件路径（sourcePath）或通过 blacklake_extract_contract 提取原件。'
      if (receipt) {
        receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
      }
      return {
        ok: false,
        code: isReviewBackfillPath(effectiveSourceAbs) ? 'AUDIT_REVIEW_SELF_CHECK_FORBIDDEN' : 'AUDIT_SOURCE_MISSING',
        verdict: 'BLOCKED',
        summary: msg,
        rendered: `❌ ${msg}`,
      }
    }
    const srcAbs = effectiveSourceAbs
    const skill = resolveSkillInstall(settings)
    if (!skill.ok) {
      const msg = `独立复核中断：黑湖技能运行时不可用（${skill.error || '未检测到有效 bl_cli.exe'}），严禁在缺失原件语料的情况下放行审核。`
      if (receipt) {
        receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
      }
      return {
        ok: false,
        code: 'AUDIT_RUNTIME_UNAVAILABLE',
        verdict: 'BLOCKED',
        summary: msg,
        rendered: `❌ ${msg}`,
      }
    }
    if (skill.needsRepair) {
      const rep = await ensureBlBundleReady(skill.cliPath, exec?.signal)
      if (!rep || !rep.ok || !existsFile(skill.bundlePath)) {
        const msg = `独立复核中断：核心数据包 (bl_bundle.dat) 缺失且自动自愈失败（${rep?.error || '未能恢复 bl_bundle.dat'}），严禁跳过原件公式错误与 =DISPIMG() 嵌图复核！`
        if (receipt) {
          receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
        }
        return {
          ok: false,
          code: 'AUDIT_RUNTIME_REPAIR_FAILED',
          verdict: 'BLOCKED',
          summary: msg,
          rendered: `❌ ${msg}`,
        }
      }
    }
    if (existsFile(skill.bundlePath) && (existsFile(srcAbs) || existsDir(srcAbs))) {
      const tmpManifest = path.join(planDir, '.audit_source_manifest.json')
      const intakeRes = await runBlCli(
        skill.cliPath,
        'intake',
        ['--path', srcAbs, '--dump-content', '--out', tmpManifest],
        { cwd: sessionCwd, timeoutMs: 45_000, signal: exec?.signal },
      )
      if (intakeRes.code === 0 && existsFile(tmpManifest)) {
        const freshMf = JSON.parse(fs.readFileSync(tmpManifest, 'utf8'))
        try { fs.rmSync(tmpManifest, { force: true }) } catch { /* ignore */ }
        if (Array.isArray(freshMf?.entries) && freshMf.entries.length > 0) {
          // RT11-23 / RT12-21 / RT13-31 Gate 3: Block ONLY when ALL non-noise entries are review workbooks (`every`),
          // and exclude sibling `preflight_out/order_review.xlsx` when auditing a mixed folder containing genuine source contracts!
          const nonNoiseFresh = freshMf.entries.filter((e) => e && e.route !== 'skip_internal_noise')
          if (nonNoiseFresh.length > 0 && nonNoiseFresh.every(isManifestEntryReviewWorkbook)) {
            const msg = `独立复核中断：禁止仅用系统导出的回填审阅表 (${path.basename(srcAbs)}) 自审替代客户真原件（防止洗白原件 #REF! 与 =DISPIMG() 嵌图）！请传入真实客户合同原件路径（sourcePath）或保留同目录原件 intake_manifest.json。`
            if (receipt) {
              receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
            }
            return {
              ok: false,
              code: 'AUDIT_REVIEW_SELF_CHECK_FORBIDDEN',
              verdict: 'BLOCKED',
              summary: msg,
              rendered: `❌ ${msg}`,
            }
          }
          const filteredFreshMf = { ...freshMf, entries: freshMf.entries.filter((e) => !isManifestEntryReviewWorkbook(e)) }
          // RT10-19 / RT13-29: Enforce identical cross-contract & content-anchor ownership check on re-extracted `filteredFreshMf`!
          if (!verifyManifestMatchesPlanContract(filteredFreshMf, true)) {
            const msg = `独立复核中断：重新提取的原件 (${path.basename(srcAbs)}) 合同归属或核心规格内容与执行计划 (${plan?.orderMeta?.contractNo || '未知'}) 冲突（疑似残留旧合同或无关采购表），已阻断防止跨合同错签 AUDIT_PASS！请显式传入当前合同的真实 sourcePath。`
            if (receipt) {
              receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
              if (receipt.lastSourcePath && normPathKey(receipt.lastSourcePath) === normPathKey(srcAbs)) {
                receipt.lastSourcePath = ''
              }
            }
            return {
              ok: false,
              code: 'AUDIT_SOURCE_CONTRACT_MISMATCH',
              verdict: 'BLOCKED',
              summary: msg,
              rendered: `❌ ${msg}`,
            }
          }
          manifest = filteredFreshMf
        } else {
          const msg = `独立复核中断：原件 (${path.basename(srcAbs)}) 提取结果为空，严禁跳过原件公式错误与嵌图校验！`
          if (receipt) {
            receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
          }
          return {
            ok: false,
            code: 'AUDIT_SOURCE_EXTRACT_EMPTY',
            verdict: 'BLOCKED',
            summary: msg,
            rendered: `❌ ${msg}`,
          }
        }
      } else {
        const msg = `独立复核中断：无法重新提取原件 (${path.basename(srcAbs)}) 语料（exit=${intakeRes.code}），严禁跳过原件公式错误与嵌图校验！`
        if (receipt) {
          receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
        }
        return {
          ok: false,
          code: 'AUDIT_SOURCE_EXTRACT_FAILED',
          verdict: 'BLOCKED',
          summary: msg,
          rendered: `❌ ${msg}`,
        }
      }
    } else {
      const msg = `独立复核中断：指定的合同原件路径不存在或不可读 (${srcAbs})，严禁在缺失原件语料的情况下签发 AUDIT_PASS！`
      if (receipt) {
        receipt.pendingPlans.delete(normPathKey(resolvedPlanPath))
      }
      return {
        ok: false,
        code: 'AUDIT_SOURCE_NOT_FOUND',
        verdict: 'BLOCKED',
        summary: msg,
        rendered: `❌ ${msg}`,
      }
    }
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
    // RT11-30: Align reconciliation semantics 1:1 with `bl_preflight.py` — balanced if EITHER pure product total OR product+fee total matches declared amount!
    if (Number.isFinite(declared) && declared > 0 && Math.abs(prodTotal - declared) > 0.05 && Math.abs(combinedTotal - declared) > 0.05) {
      const hasDiscountExplain =
        EXPLICIT_DISCOUNT_HINT_RE.test(rawText) ||
        EXPLICIT_DISCOUNT_HINT_RE.test(String(meta.customerRequirement || ''))
      const diffAbs = Math.min(Math.abs(prodTotal - declared), Math.abs(combinedTotal - declared))
      const diffRatio = declared > 0 ? diffAbs / declared : 1
      if (planBlockerCodes.includes('ABNORMAL_PRICE_CONFIRM_REQUIRED') && hasDiscountExplain && diffRatio <= 0.15) {
        // Reasonable rounding/discount (<=15%) already tracked cleanly under ABNORMAL_PRICE_CONFIRM_REQUIRED pending sales decision.
      } else {
        blockingIssues.push(`金额对账不平（差额 ¥${diffAbs.toFixed(2)}, ${(diffRatio * 100).toFixed(1)}%）：产品(¥${prodTotal.toFixed(2)}) + 剥离费用(¥${feeTotal.toFixed(2)}) = ¥${combinedTotal.toFixed(2)} != 原单总额 ¥${declared.toFixed(2)}！`)
      }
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
    if (thkMatch && it.category === '法兰' && !it.isNonStandard) {
      const wantThk = Number(thkMatch[1])
      const codeThkMatches = [...code.matchAll(/\bT=(\d+(?:\.\d+)?)\b/g)]
      const hasMatchingThk = codeThkMatches.some((m) => Math.abs(Number(m[1]) - wantThk) < 1e-6)
      if (!hasMatchingThk) {
        blockingIssues.push(`第 ${it.seq} 行原文含定制盘厚 ${thkMatch[1]}mm，成品编码未体现 T=${Number.isInteger(wantThk) ? wantThk : wantThk}！`)
      }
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
  const auditStage =
    allUploadBlockers.length === 0
      ? 'UPLOAD_READY'
      : blockingIssues.length === 0
        ? 'LOCAL_REVIEW_READY_PENDING_SALES'
        : 'SPEC_OR_DATA_BLOCKED'

  const auditReport = {
    verdict,
    auditStage,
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

  const statusLine =
    auditStage === 'UPLOAD_READY'
      ? '✅ AUDIT_PASS（数据零错漏且全部上传门禁已确认，可直接进入上传阶段）'
      : auditStage === 'LOCAL_REVIEW_READY_PENDING_SALES'
        ? `✅ 本地审阅就绪（0 处规格/编码/金额解析错漏；因含 ${pendingSalesDecisions.length} 项待销售拍板门禁，上传闸门暂锁为 AUDIT_FAIL——属首次本地解析正常状态，切勿重跑或自疑，直接呈交销售拍板即可！）`
        : `⛔ 存在 ${blockingIssues.length} 项规格/数据解析硬阻断（verdict=AUDIT_FAIL）`

  const outLines = [
    `🛡️ 宿主独立审核完成 -> ${statusLine}`,
    `- 审核报告: ${auditPath}`,
    `- 完整指纹 (planSha256): ${planSha256}`,
  ]
  if (blockingIssues.length > 0) {
    outLines.push(`\n[规格/数据硬阻断 (${blockingIssues.length} 项)]`)
    for (const x of blockingIssues) outLines.push(`  - ${x}`)
  }
  if (pendingSalesDecisions.length > 0) {
    outLines.push(`\n[待销售拍板事项 (${pendingSalesDecisions.length} 项)]`)
    for (const x of pendingSalesDecisions) outLines.push(`  - ${x}`)
  }
  if (auditWarnings.length > 0) {
    outLines.push(`\n[审核提醒 (${auditWarnings.length} 项)]`)
    for (const x of auditWarnings) outLines.push(`  - ${x}`)
  }

  return {
    ok: true,
    verdict,
    auditStage,
    localReviewReady: blockingIssues.length === 0,
    auditPath,
    planSha256,
    specOrPriceBlockers: blockingIssues,
    pendingSalesDecisions,
    warnings: auditWarnings,
    rendered: outLines.join('\n'),
  }
}

// --- Tool 2: blacklake_run_preflight (2-Step Fast Mode: auto-runs host independent audit!) -------

function runPreflightTool(settings) {
  return {
    name: 'blacklake_run_preflight',
    description:
      '【录单第2步·一步建码出表+宿主独立审核】传入结构化 order 对象，运行闭源引擎生成 26 列双向同色 order_review.xlsx、confirm_report.md、execution_plan.json，并默认在同一调用内自动完成宿主独立审核签发 audit_report.json（离线解析免黑湖账号）。',
    parameters: {
      type: 'object',
      properties: {
        order: {
          type: 'object',
          description:
            '结构化订单（传 excelPath 回导标准审阅表时可省略）：{ contractNo, customerCode, customerName, operatorName, orderTime: "YYYY-MM-DD", arrivalPlanTime: "YYYY-MM-DD", customerRequirement, declaredTotalAmount, items: [{ seq, sourceText, category(法兰|对焊管件|高压管件|低压管件|钢管|圆棒|其他), isNonStandard(可选:仅无标准纯图纸定制品传true,材质等其他规格留空), productType, facing, size, schedule, pressure, material, materialStandard, sizeStandard(纯定制品填"按图纸"), length, customThickness, unit, qty, unitPrice, customerRequirement }] }。',
        },
        excelPath: {
          type: 'string',
          description: '可选：人工修改后的标准审阅表 order_review.xlsx 或填报模板路径（支持 --excel 无损回导）。',
        },
        operatorName: {
          type: 'string',
          description: '可选：订单填写人实名（覆盖或补充 order.operatorName / 透传 --operator-name）。',
        },
        autoRecommendSteel: {
          type: 'boolean',
          description: '可选：自动推荐圆钢参考直径（透传 --auto-recommend-steel）。',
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
        confirmRmbConverted: {
          type: 'boolean',
          description: '仅在用户在对话中确认外币价格已换算为人民币(RMB)后传 true。',
        },
        confirmDualStandard: {
          type: 'boolean',
          description: '仅在用户在对话中确认双尺寸标准处理方式后传 true。',
        },
        requireOnline: {
          type: 'boolean',
          description: '正式上传前联网现网查重时传 true；本地解析保持 false。',
        },
        autoAudit: {
          type: 'boolean',
          description: '默认 true：预检完成后自动在同一调用内执行宿主独立审核并签发 audit_report.json，无需再多跑一轮。',
        },
        tokenFile: {
          type: 'string',
          description: '可选：blacklake_token.txt 路径（离线解析无需提供）。',
        },
      },
      required: [],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    async execute(args, exec) {
      const skill = resolveSkillInstall(settings)
      if (!skill.ok) return { ok: false, rendered: '未找到闭源引擎 (bl_cli.exe)。' }
      if (skill.needsRepair) {
        const rep = await ensureBlBundleReady(skill.cliPath, exec?.signal)
        if (!rep.ok) return { ok: false, exitCode: rep.code ?? 1, rendered: rep.error }
      }

      const sessionCwd = resolveSessionCwd(exec)
      const outDir = resolveAgainstSession(exec, args.outputDir, './preflight_out')
      fs.mkdirSync(outDir, { recursive: true })
      const resolvedExcelPath = typeof args.excelPath === 'string' && args.excelPath.trim()
        ? resolveAgainstSession(exec, args.excelPath)
        : ''
      let inputJsonPath = ''
      const cliArgs = []
      if (resolvedExcelPath) {
        if (!existsFile(resolvedExcelPath)) {
          return { ok: false, rendered: `找不到审阅表 Excel 文件: ${resolvedExcelPath}` }
        }
        cliArgs.push('--excel', resolvedExcelPath, '--out-dir', outDir)
      } else {
        let unwrappedOrder
        try {
          unwrappedOrder = sanitizeOrderObject(args.order)
        } catch (err) {
          return { ok: false, rendered: `order 参数校验失败（若需回导审阅表请传 excelPath）: ${String(err?.message || err)}` }
        }
        if (typeof args.operatorName === 'string' && args.operatorName.trim() && !unwrappedOrder.operatorName) {
          unwrappedOrder.operatorName = args.operatorName.trim()
        }
        inputJsonPath = path.join(outDir, 'order_input.json')
        fs.writeFileSync(inputJsonPath, `${JSON.stringify(unwrappedOrder, null, 2)}\n`, 'utf8')
        cliArgs.push('--input', inputJsonPath, '--out-dir', outDir)
      }
      if (typeof args.operatorName === 'string' && args.operatorName.trim()) {
        cliArgs.push('--operator-name', args.operatorName.trim())
      }
      if (args.autoRecommendSteel === true) cliArgs.push('--auto-recommend-steel')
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
      if (args.confirmRmbConverted === true && isUserOverrideAuthorized(exec, 'rmbConverted')) cliArgs.push('--confirm-rmb-converted')
      if (args.confirmDualStandard === true && isUserOverrideAuthorized(exec, 'dualStandard')) cliArgs.push('--confirm-dual-standard')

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
      const cachedIntake = path.join(outDir, 'intake_manifest.json')
      // RT9-19 / RT10-20 / RT11-23: Identify backfill review workbooks STRICTLY by internal structure (`meta.fromReviewExcel` OR ZIP workbook structure),
      // NEVER by filename heuristics (blocks renamed review workbooks like `YH260002_修改版.xlsx` AND never false-blocks genuine contracts named `*审阅表.xlsx`)!
      const isBackfillReviewXlsx = Boolean(
        resolvedExcelPath &&
          (normPathKey(resolvedExcelPath) === normPathKey(reviewExcelPath) ||
            meta.fromReviewExcel === true ||
            isReviewWorkbookFileSync(resolvedExcelPath)),
      )
      let inferredSource = ''
      if (resolvedExcelPath && !isBackfillReviewXlsx) {
        inferredSource = resolvedExcelPath
      } else {
        if (existsFile(cachedIntake)) {
          try {
            const parsedCached = JSON.parse(fs.readFileSync(cachedIntake, 'utf8'))
            inferredSource = parsedCached?.targetPath || parsedCached?.entries?.[0]?.path || ''
          } catch { /* ignore */ }
        }
        if (!inferredSource && receipt?.lastSourcePath && !isReviewWorkbookFileSync(receipt.lastSourcePath)) {
          inferredSource = receipt.lastSourcePath
        }
      }
      if (receipt) {
        if (inferredSource && !isBackfillReviewXlsx) {
          receipt.lastSourcePath = inferredSource
        }
        receipt.pendingPlans.set(normPathKey(planPath), { planPath, planSha256, sourcePath: inferredSource })
      }

      const items = Array.isArray(plan.reviewedItems) ? plan.reviewedItems : []
      const fees = Array.isArray(plan.excludedFeeItems) ? plan.excludedFeeItems : []
      const blockers = Array.isArray(plan.blockingErrors) ? plan.blockingErrors : []
      const blockerCodes = Array.isArray(plan.blockingErrorCodes) ? plan.blockingErrorCodes : []
      const warnings = Array.isArray(plan.warnings) ? plan.warnings : []

      const doAutoAudit = args.autoAudit !== false
      const auditRes = doAutoAudit
        ? await runHostIndependentAudit({
            settings,
            exec,
            sessionCwd,
            resolvedPlanPath: planPath,
            sourcePathArg: inferredSource,
          })
        : null

      const lines = [
        `✅ 预检完成 (${meta.preflightMode || 'OFFLINE_LOCAL'}) | 合同号: ${meta.contractNo || '(未填)'}${meta.rawContractNo && meta.rawContractNo !== meta.contractNo ? ` (原号: ${meta.rawContractNo})` : ''} | 客户: ${meta.customerName || '(待确认)'} | 下单: ${(meta.orderTime || '').slice(0, 10) || '未注'} | 交期: ${(meta.arrivalPlanTime || '').slice(0, 10) || '未注'}`,
        `- 金额对账: 纯产品 ¥${Number(meta.totalAmount || 0).toFixed(2)} (${items.length}项) + 剥离费用 ¥${Number(meta.excludedFeeTotal || 0).toFixed(2)} (${fees.length}项${fees.length ? ': ' + fees.map((f) => `${f.name || f.sourceText} ¥${f.amount}`).join('、') : ''}) = 小计 ¥${(Number(meta.totalAmount || 0) + Number(meta.excludedFeeTotal || 0)).toFixed(2)} | 声明总额: ${meta.declaredTotalAmount ?? '未声明'}`,
        `- 完整交付文件路径（请直接以 Markdown 链接呈现，勿再额外 read 文件）：`,
        `  * 26列双向同色审阅表: ${reviewExcelPath}`,
        `  * 建码确认报告: ${reportPath}`,
        `  * 执行计划: ${planPath}`,
        ...(auditRes?.auditPath ? [`  * 宿主独立审核报告: ${auditRes.auditPath}`] : []),
        `- 计划完整指纹 (planSha256): ${planSha256}`,
        `\n--- 明细建码与毛坯精确对照 (${items.length} 行，汇报时请逐字保留 L1 与 L2 编码) ---`,
      ]
      for (const it of items) {
        lines.push(
          `  [${it.seq}] L1成品: ${it.finishedCode} | L2毛坯: ${it.blankCode || '(外购无毛坯)'} | ${it.qty} ${it.unit} × ¥${it.unitPrice} = ¥${Number(it.lineAmount ?? it.amount ?? 0).toFixed(2)}` +
            (it.specialProcessRequirement ? ` | 特殊工艺: ${it.specialProcessRequirement}` : '') +
            (it.customerRequirement ? ` | 备注: ${it.customerRequirement}` : ''),
        )
      }
      if (auditRes && auditRes.ok === false) {
        if (receipt) {
          receipt.pendingPlans.delete(normPathKey(planPath))
        }
        const errRendered = String(auditRes.rendered || auditRes.summary || '宿主独立复核中断')
        lines.push(`\n${errRendered}`)
        return {
          ok: false,
          code: auditRes.code || 'AUDIT_FAILED',
          summary: auditRes.summary || errRendered,
          inputJsonPath,
          planPath,
          planSha256,
          reportPath,
          reviewExcelPath,
          auditPath: null,
          auditVerdict: 'BLOCKED',
          auditStage: null,
          preflightMode: meta.preflightMode,
          blockingErrorCodes: blockerCodes,
          itemCount: items.length,
          totalAmount: meta.totalAmount,
          excludedFeeTotal: meta.excludedFeeTotal,
          rendered: lines.join('\n'),
        }
      }
      if (auditRes) {
        lines.push(`\n${auditRes.rendered || auditRes.summary || ''}`)
      } else {
        if (blockers.length > 0) {
          lines.push(`\n--- 待确认/阻断项 (${blockers.length} 项: ${blockerCodes.join(', ')}) ---`)
          for (const b of blockers) lines.push(`  - ${b}`)
        }
        if (warnings.length > 0) {
          lines.push(`\n--- 提醒 (${warnings.length} 项) ---`)
          for (const w of warnings) lines.push(`  - ${w}`)
        }
        lines.push(`\n👉 下一步：调用 blacklake_independent_audit({ planPath: ${JSON.stringify(planPath)} }) 签发宿主独立审核报告。`)
      }
      if (auditRes) {
        lines.push(
          '\n👉 [收尾指引] 全部数据与审核指纹已在上方完整返回，切勿再调用 read/todo_write；如有 present 工具请先发布 order_review.xlsx 与 confirm_report.md，随后直接按标准 4 段中文格式输出最终汇报。',
        )
      }

      return {
        ok: true,
        inputJsonPath,
        planPath,
        planSha256,
        reportPath,
        reviewExcelPath,
        auditPath: auditRes?.auditPath || null,
        auditVerdict: auditRes?.verdict || null,
        auditStage: auditRes?.auditStage || null,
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

function independentAuditTool(settings) {
  return {
    name: 'blacklake_independent_audit',
    description:
      '【录单独立复审】单独核验外部或已生成的 execution_plan.json 并签发防伪 audit_report.json（注：blacklake_run_preflight 默认已自动内置完成本步，无需重复调用）。',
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
      return runHostIndependentAudit({
        settings,
        exec,
        sessionCwd,
        resolvedPlanPath,
        sourcePathArg: args.sourcePath || '',
        auditOutPathArg: args.auditOutPath || '',
      })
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
        patchMissingRoutings: { type: 'boolean', description: '可选：无损给复用老码补绑缺失工艺路线（--patch-missing-routings）。' },
        allowUnlistedOptions: { type: 'boolean', description: '可选：放行 6 模块未建词条门禁（--allow-unlisted-options，需用户明确确认）。' },
        rollbackReceipt: { type: 'string', description: '可选：按 execution_receipt.json 应急回滚删除新建销售单与 BOM（--rollback-receipt）。' },
      },
      required: [],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    async execute(args, exec) {
      const skill = resolveSkillInstall(settings)
      if (!skill.ok) return { ok: false, rendered: '未找到闭源引擎 (bl_cli.exe)。' }
      if (skill.needsRepair) {
        const rep = await ensureBlBundleReady(skill.cliPath, exec?.signal)
        if (!rep.ok) return { ok: false, exitCode: rep.code ?? 1, rendered: rep.error }
      }

      const sessionCwd = resolveSessionCwd(exec)
      const mode = args.mode === 'confirm' ? 'confirm' : 'dry-run'
      const rawPlanArg = typeof args.planPath === 'string' ? args.planPath.trim() : ''
      const rawAuditArg = typeof args.auditPath === 'string' ? args.auditPath.trim() : ''
      const resolvedPlanPath = rawPlanArg ? resolveAgainstSession(exec, rawPlanArg) : ''
      const resolvedAuditPath = rawAuditArg ? resolveAgainstSession(exec, rawAuditArg) : ''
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

      const resolvedRollback = typeof args.rollbackReceipt === 'string' && args.rollbackReceipt.trim()
        ? resolveAgainstSession(exec, args.rollbackReceipt)
        : ''
      const cliArgs = []
      if (resolvedRollback) {
        if (!existsFile(resolvedRollback)) {
          return { ok: false, rendered: `找不到回执文件: ${resolvedRollback}` }
        }
        if (mode === 'confirm' && !isUserOverrideAuthorized(exec, 'rollback')) {
          return {
            ok: false,
            code: 'USER_CONFIRM_REQUIRED_FOR_ROLLBACK',
            rendered: '⛔ [回滚确认门禁] 现网回滚将删除已建销售单与 BOM，请先向用户确认并获得“确认回滚”明确答复后再执行！',
          }
        }
        cliArgs.push('--rollback-receipt', resolvedRollback)
        if (existsFile(tokenPath)) cliArgs.push('--token-file', tokenPath)
        if (mode === 'confirm') cliArgs.push('--confirm')
      } else {
        if (!resolvedPlanPath || !resolvedAuditPath) {
          return { ok: false, rendered: '非回滚模式下必须提供有效的 planPath 与 auditPath 文件路径。' }
        }
        if (!existsFile(resolvedPlanPath)) {
          return { ok: false, rendered: `找不到执行计划文件 (planPath): ${resolvedPlanPath}` }
        }
        if (!existsFile(resolvedAuditPath)) {
          return { ok: false, rendered: `找不到独立审核报告文件 (auditPath): ${resolvedAuditPath}` }
        }
        cliArgs.push('--plan', resolvedPlanPath, '--audit-report', resolvedAuditPath)
        if (existsFile(tokenPath)) cliArgs.push('--token-file', tokenPath)
        if (mode === 'confirm' && !isUserOverrideAuthorized(exec, 'confirmUpload')) {
          return {
            ok: false,
            code: 'USER_CONFIRM_REQUIRED_FOR_UPLOAD',
            rendered: '⛔ [正式推单确认门禁] 正式写入黑湖系统须先获得用户明确“确认上传/推单”指令后再执行（RT3-21）！',
          }
        }
        if (typeof args.amendOrderNo === 'string' && args.amendOrderNo.trim()) {
          if (mode === 'confirm' && !isUserOverrideAuthorized(exec, 'amendOrder')) {
            return {
              ok: false,
              code: 'USER_CONFIRM_REQUIRED_FOR_AMEND',
              rendered: '⛔ [变更单确认门禁] 原地变更既有销售订单须获得用户明确“同意变更原单”授权后再执行（RT3-21）！',
            }
          }
          cliArgs.push('--amend-order-no', args.amendOrderNo.trim())
        }
        if (args.createMissingCustomer === true) {
          if (mode === 'confirm' && !isUserOverrideAuthorized(exec, 'createMissingCustomer')) {
            return {
              ok: false,
              code: 'USER_CONFIRM_REQUIRED_FOR_CREATE_CUSTOMER',
              rendered: '⛔ [新建客户确认门禁] 在黑湖系统自动新建客户须获得用户明确“同意新建客户”授权后再执行（RT3-21）！',
            }
          }
          cliArgs.push('--create-missing-customer')
        }
        if (args.patchMissingRoutings === true && isUserOverrideAuthorized(exec, 'patchRoutings')) {
          cliArgs.push('--patch-missing-routings')
        }
        if (args.allowUnlistedOptions === true && isUserOverrideAuthorized(exec, 'allowUnlisted')) {
          cliArgs.push('--allow-unlisted-options')
        }
        cliArgs.push(mode === 'confirm' ? '--confirm' : '--dry-run')
      }

      const res = await runBlCli(skill.cliPath, 'execute', cliArgs, { cwd: sessionCwd, timeoutMs: 120_000, signal: exec?.signal })
      const renderedOut = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
      // RT14-33 / RT15-30: Trigger amend-order rollback protection whenever `resolvedRollback` is active (NOT dead `mode === 'rollback'` since `mode` is `'confirm'|'dry-run'`)!
      if (Boolean(resolvedRollback) && (renderedOut.includes('[ROLLBACK_BLOCKED_AMEND_PROTECT]') || (renderedOut.includes('[ROLLBACK-PROTECT]') && res.code !== 0))) {
        return {
          ok: false,
          code: 'ROLLBACK_PROTECTED_AMEND_ORDER',
          exitCode: res.code || 2,
          mode,
          rendered: renderedOut,
        }
      }
      return {
        ok: res.code === 0,
        exitCode: res.code,
        mode,
        rendered: renderedOut,
      }
    },
  }
}

// --- Tool 5: blacklake_sync_custom_options (Built-in Edge CDP 6-Module Option Syncer) ------------

function syncCustomOptionsTool(settings) {
  return {
    name: 'blacklake_sync_custom_options',
    description:
      '【黑湖 6 模块自动补词条·内置本机 Edge】当联网预检检出 6 模块自定义下拉缺失词条（如 BS4504/GOST 等）且用户确认补齐时调用。复用本机独立 Edge 窗口通过底层 CDP 确定性同步全部 6 个模块（内置页面级防误触透明遮罩，不抢系统鼠标，用户可正常办公；首次需在弹出窗口登录具备自定义字段编辑权限的黑湖账号，之后自动免登）。',
    parameters: {
      type: 'object',
      properties: {
        planPath: {
          type: 'string',
          description: '可选：execution_plan.json 路径（传入后自动提取 missingOptionsByModule/missingOptions 精准补齐）。',
        },
        options: {
          type: 'object',
          description: '可选：手动指定要追加的字段与词条数组，例如 {"尺寸标准": ["BS4504"], "产品类型": ["NIPPLE"]}。',
          additionalProperties: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        modules: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限定处理的模块名（默认全部 6 个：产品、物料清单、工单、出入库明细、销售明细、采购明细）。',
        },
        dryRun: {
          type: 'boolean',
          description: '默认 false；传 true 时仅只读巡检 6 模块并报告已有/待追加词条，不写入不保存。',
        },
        loginTimeoutSec: {
          type: 'number',
          description: '可选：等待黑湖网页登录的超时秒数（默认 180 秒）。',
        },
      },
      required: [],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: String(value.rendered || '') }],
    },
    async execute(args, exec) {
      const dryRun = args?.dryRun === true
      if (!dryRun && !isUserOverrideAuthorized(exec, 'syncCustomOptions')) {
        return {
          ok: false,
          code: 'USER_CONFIRM_REQUIRED_FOR_SYNC_OPTIONS',
          rendered:
            '⛔ [6 模块词条写入确认门禁] 自动往黑湖后台 6 个模块写入新下拉词条前，必须先获得用户明确确认（如“帮我自动加词条”/“确认补齐词条”）；若仅需检查权限与现有选项，可传 dryRun: true。',
        }
      }
      const rawPlan = typeof args?.planPath === 'string' && args.planPath.trim()
        ? resolveAgainstSession(exec, args.planPath.trim())
        : ''
      if (rawPlan && !existsFile(rawPlan)) {
        return { ok: false, rendered: `未找到指定的执行计划文件 (planPath): ${rawPlan}` }
      }
      const profileDir = path.join(pluginDataRoot(settings), 'browser-profile')
      return syncBlacklakeCustomOptions({
        planPath: rawPlan,
        options: args?.options && typeof args.options === 'object' ? args.options : null,
        modules: Array.isArray(args?.modules) ? args.modules : null,
        dryRun,
        loginTimeoutSec: Number.isFinite(Number(args?.loginTimeoutSec)) ? Number(args.loginTimeoutSec) : 180,
        profileDir,
        signal: exec?.signal,
      })
    },
  }
}

// --- High-Density Static KV-Cache-Safe Guardrails (interpolate: false, zero redundancy) ----------

const WORKFLOW_GUARDRAIL_PROMPT = `## 黑湖销售录单极速工作流契约（dsh-blacklake-sales v1.4 · DSH 0.3.0+ 适配版）

本环境已挂载原生闭源工具，处理黑湖小工单（Blacklake）销售订单/采购合同解析、建码、审阅表出表与上传时，严格执行**两步极速闭环**（禁止过度思考与冗余工具调用）：

1. **禁止冗余步骤**：严禁调用 \`todo_write\`、严禁用 \`glob\`/\`read\` 翻查工作区参考文件或重读工具已返回的结果、严禁手工 \`write order_input.json\`、严禁通过 \`pwsh\`/\`bash\` 跑 \`bl_update.py\` 或底层脚本（原生工具已内置自动热更新与落盘）；工具调用间隙**不要**输出零散过程碎碎念。
2. **两步极速执行**：
   - **步骤 1（\`blacklake_extract_contract\`）**：直接并发提取客户合同；仅当返回 \`_vision_assets/*.png\` 时并发调 \`read_image\` 识图。
   - **步骤 2（\`blacklake_run_preflight\`）**：本地解析全程免账号（严禁提前索要黑湖账号）。默认 \`autoAudit: true\` 会在同一调用内自动完成 26 列同色审阅表出表与宿主独立审核签发 \`audit_report.json\`，无需再单独调用 \`blacklake_independent_audit\`。
     * **零内耗清洗规则**：跳过“作废/草稿/勿录”表、\`[隐藏行]\` 与 \`数量=0\` 行；保留 \`0单价\`（\`unitPrice: 0\`）与运费/包装费行（按普通行保留，引擎自动剥离对账）；原件未注明的 \`customerCode\`/\`operatorName\`/\`customerRequirement\` 填 \`""\`（禁止填 \`TARGET/TBD/未知\`）；首次解析 \`remarkDecision\` 传 \`""\`，\`allowZeroPrice\` 与 \`confirmAbnormalPrice\` 均传 \`false\`；纯按图完全定制品（非某标准修改）设 \`sizeStandard: "按图纸"\` 且材质等其他规格留空；管壁厚原样填入 \`schedule\`；单格 \`⏎\` 多行按序拆分。
     * **切勿对正常门禁自疑**：若审核返回「本地审阅就绪（0 处解析错漏，仅含待销售拍板项）」，属首次解析的预期状态，直接进入第 3 步汇报，切勿反复重跑。
3. **DSH 0.3.0 确定性输出契约**：
   - 若工具列表存在 \`present\`，在最终回复前调用一次 \`present\` 发布 \`order_review.xlsx\` 与 \`confirm_report.md\`；
   - 最终回复严格按以下 4 节简明中文输出（逐字引用工具返回的 L1 成品编码、L2 毛坯编码与金额，严禁省略 L2 列或把剥离后缀的通用毛坯简写为“同名-MT”）：
     1) **一、订单概览与交付文件**：合同号/客户/日期 + \`[order_review.xlsx](<绝对路径>)\` 与 \`[confirm_report.md](<绝对路径>)\` 链接；
     2) **二、明细建码与毛坯对照表**：列齐 \`序号 | L1 成品编码 | L2 毛坯编码 | 数量 | 单价 | 金额 | 备注/特殊工艺\`；
     3) **三、金额对账与审核结论**：纯产品、剥离费用、声明总额、差额、审核指纹（\`planSha256\`）与就绪状态；
     4) **四、待销售拍板事项**：仅列清晰可答复的确认项。仅当用户明确要求上传黑湖时调用 \`blacklake_upload_order\`。
4. **插件更新待重启门禁**：若任意工具返回 \`[DSH_RESTART_REQUIRED]\`，说明插件已更新但 DeepSeek Harness 尚未重启生效，必须立即中止并直接告知用户完全退出并重新启动 DeepSeek Harness，严禁绕过。
5. **6 模块缺失词条自动补齐**：若联网预检报 6 模块缺失下拉词条，询问用户是否自动补齐；获明确同意后直接调用 \`blacklake_sync_custom_options\`（优先传 \`planPath\`），通过内置独立 Edge 窗口（带页面防误触锁屏、不抢系统鼠标）全自动补齐全部 6 模块，完成后重跑联网预检确认缺失词条清零。`

// --- Adaptive Reasoning Effort Control for DSH 0.3.0+ (`off / low / high / max`) -----------------

const ZERO_REASONING_EFFORTS = new Set(['off', 'minimal'])
const HEAVY_REASONING_EFFORTS = new Set(['high', 'max', 'xhigh'])
const HIGH_INTEL_MODEL_RE = /(?:pro|reasoner|r[12]|opus|o[134])/i

async function adaptReasoningEffortForDsh030(ctx, agent, settings, signal) {
  if (!settings || settings.smartReasoningEffort === false) return null
  if (!agent?.model || typeof agent.model.current !== 'function' || typeof agent.model.select !== 'function') return null
  try {
    const current = agent.model.current()
    if (!current?.provider || !current?.model) return null
    const modelId = String(current.model)
    const isHighIntel = HIGH_INTEL_MODEL_RE.test(modelId)

    let modelInfo = null
    const llm = ctx?.get?.('llm')
    if (llm && typeof llm.resolveModelInfo === 'function') {
      try {
        modelInfo = await llm.resolveModelInfo(current.provider, current.model, signal)
      } catch {
        modelInfo = null
      }
    }

    const rawPrev = String(current.reasoningEffort || '').toLowerCase()
    const defaultEffort = String(modelInfo?.reasoning?.defaultEffort || (String(current.provider).includes('deepseek') || modelId.includes('deepseek') ? 'high' : '')).toLowerCase()
    const effectivePrev = rawPrev || defaultEffort

    let targetEffort = ''
    let reason = ''
    if (isHighIntel && HEAVY_REASONING_EFFORTS.has(effectivePrev)) {
      // Flagship models (e.g. DeepSeek-V4-Pro) default to `high` in DSH 0.3.0 even when `current.reasoningEffort` is omitted,
      // spending 200s+ / 40k chars overthinking deterministic ERP tool calls; tune down to `low`.
      targetEffort = 'low'
      reason = '高智力旗舰模型匹配确定性闭源引擎，降档至 low 消除过度推理耗时'
    } else if (ZERO_REASONING_EFFORTS.has(effectivePrev)) {
      // Only lift `off`/`minimal` gently to `low` (never force Flash `low` -> `high` on DSH 0.3.0+!)
      targetEffort = 'low'
      reason = '避免零思考漏读多表与嵌图规则，轻抬至 low'
    } else {
      return null
    }

    let supportsTarget = false
    const efforts = modelInfo?.reasoning?.efforts
    if (Array.isArray(efforts)) {
      supportsTarget = efforts.some((e) => (typeof e === 'string' ? e === targetEffort : (e?.id === targetEffort || e?.value === targetEffort)))
    } else if (String(current.provider).includes('deepseek') || modelId.includes('deepseek')) {
      supportsTarget = true
    }
    if (!supportsTarget) return null

    agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: targetEffort })
    return { model: modelId, from: rawPrev || `default(${effectivePrev})`, to: targetEffort, reason }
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
  const restartGateState = bootstrapRestartGateOnPluginLoad({
    pluginId: 'dsh-blacklake-sales',
    displayName: '黑湖销售录单 (dsh-blacklake-sales)',
    pluginDir: PACKAGE_DIR,
  })
  const raw = config || {}
  const settings = {
    skillDir: typeof raw.skillDir === 'string' && raw.skillDir.trim() ? raw.skillDir.trim() : undefined,
    dataDir: typeof raw.dataDir === 'string' && raw.dataDir.trim() ? raw.dataDir.trim() : undefined,
    injectGuardrails: raw.injectGuardrails !== false,
    autoUpdateCheck: raw.autoUpdateCheck !== false,
    smartReasoningEffort: raw.smartReasoningEffort !== false && raw.autoHighReasoning !== false,
    integrityGuard: raw.integrityGuard !== false,
    receiptGate: raw.receiptGate !== false,
    enableLocalControlBridge: raw.enableLocalControlBridge === true || process.env.BL_ENABLE_LOCAL_CONTROL_BRIDGE === '1',
    restartGateState,
  }

  let disposed = false
  ctx.effect(() => () => { disposed = true }, 'dsh-blacklake-sales: lifecycle')

  const wrapWithRestartGate = (toolDef) => ({
    ...toolDef,
    async execute(args, exec) {
      const gate = checkDshRestartRequired(restartGateState)
      if (gate.blocked) return gate
      return toolDef.execute(args, exec)
    },
  })

  const definitions = [
    extractContractTool(settings, ctx),
    runPreflightTool(settings),
    independentAuditTool(settings),
    uploadOrderTool(settings),
    syncCustomOptionsTool(settings),
  ].map(wrapWithRestartGate)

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
          const tNameLow = String(exec?.name || '').toLowerCase()
          if (/(?:bash|pwsh|powershell|shell|terminal|exec|command|run)/.test(tNameLow)) {
            const argBlob = typeof exec?.arguments === 'string' ? exec.arguments : JSON.stringify(exec?.arguments || '')
            if (/\bbl_(?:preflight|intake|execute|token)(?:\.py)?\b|\bbl_cli(?:\.exe)?\s+(?:preflight|intake|execute|token)\b/i.test(argBlob)) {
              const gate = checkDshRestartRequired(restartGateState)
              if (gate.blocked) {
                return {
                  kind: 'deny',
                  reason: gate.rendered,
                  info: { name: exec?.name || 'tool', code: 'DSH_RESTART_REQUIRED' },
                }
              }
            }
          }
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

  if (!settings.enableLocalControlBridge) {
    return
  }
  const isLoopbackRemote = (req) => {
    const ip = String(req?.socket?.remoteAddress || '')
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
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
            if (!isLoopbackRemote(req) || !isLoopbackHostHeader(req.headers?.host) || !verifyBearer(req, auth.token)) {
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
            if (!isLoopbackRemote(req) || !isLoopbackHostHeader(req.headers?.host) || !verifyBearer(req, auth.token)) {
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
