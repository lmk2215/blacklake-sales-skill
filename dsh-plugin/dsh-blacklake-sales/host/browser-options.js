// Deterministic Blacklake 6-module custom-field option syncer via native Node.js CDP + system Edge/Chrome.
// Zero third-party browser packages (~15KB), zero OS mouse hijacking (uses in-page anti-misclick shield overlay).

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BLACKLAKE_BASE_URL = 'https://liteweb.blacklake.cn'

export const BLACKLAKE_SIX_MODULES = [
  { key: '产品', entityType: 1, slug: 'material', url: `${BLACKLAKE_BASE_URL}/customFields/material` },
  { key: '物料清单', entityType: 10, slug: 'materials', url: `${BLACKLAKE_BASE_URL}/customFields/materials` },
  { key: '工单', entityType: 3, slug: 'workOrder', url: `${BLACKLAKE_BASE_URL}/customFields/workOrder` },
  { key: '出入库明细', entityType: 7, slug: 'inventoryDetails', url: `${BLACKLAKE_BASE_URL}/customFields/inventoryDetails` },
  { key: '销售明细', entityType: 19, slug: 'salesDetail', url: `${BLACKLAKE_BASE_URL}/customFields/salesDetail` },
  { key: '采购明细', entityType: 17, slug: 'purchaseDetail', url: `${BLACKLAKE_BASE_URL}/customFields/purchaseDetail` },
]

const MODULE_BY_NAME = new Map(BLACKLAKE_SIX_MODULES.map((m) => [m.key, m]))
const MODULE_BY_SLUG = new Map(BLACKLAKE_SIX_MODULES.map((m) => [m.slug.toLowerCase(), m]))

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('USER_ABORTED'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('USER_ABORTED'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function existsFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

export function findSystemBrowserExe(overridePath = '') {
  const candidates = []
  if (overridePath && String(overridePath).trim()) candidates.push(String(overridePath).trim())
  if (process.env.BLACKLAKE_BROWSER_EXE) candidates.push(process.env.BLACKLAKE_BROWSER_EXE.trim())

  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    )
  } else {
    candidates.push('/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  }

  for (const p of candidates) {
    if (existsFile(p)) return p
  }
  return ''
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitForCdpTarget(port, timeoutMs = 20_000, signal) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('USER_ABORTED')
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) {
        const list = await res.json()
        const target =
          list.find((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.url?.includes('blacklake.cn')) ||
          list.find((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && !t.url?.startsWith('devtools://'))
        if (target) return target
      }
    } catch { /* retry until browser opens port */ }
    await sleep(250, signal)
  }
  throw new Error(`等待浏览器调试端口 (127.0.0.1:${port}) 就绪超时（${timeoutMs}ms）`)
}

class CdpPage {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
  }

  async connect(timeoutMs = 10_000) {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('当前 Node.js 运行时不支持原生 WebSocket（需 Node 22+ / DSH 0.3.0+）')
    }
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(this.wsUrl)
      this.ws = ws
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        reject(new Error('连接浏览器 CDP WebSocket 超时'))
      }, timeoutMs)

      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer)
        reject(new Error(`CDP WebSocket 错误: ${ev?.message || 'connection failed'}`))
      })
      ws.addEventListener('close', () => {
        this.closed = true
        for (const [, p] of this.pending) {
          clearTimeout(p.timer)
          p.reject(new Error('BROWSER_CLOSED'))
        }
        this.pending.clear()
      })
      ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data || '')) } catch { return }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          clearTimeout(p.timer)
          if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
          else p.resolve(msg.result)
        }
      })
    })
  }

  send(method, params = {}, timeoutMs = 25_000) {
    if (this.closed || !this.ws) return Promise.reject(new Error('BROWSER_CLOSED'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时 (${timeoutMs}ms)`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async eval(fn, ...args) {
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate error'
      throw new Error(`页面脚本异常: ${desc}`)
    }
    return res?.result?.value
  }

  async navigate(url, signal) {
    await this.send('Page.navigate', { url })
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      await sleep(300, signal)
      try {
        const ready = await this.eval(() => ({
          readyState: document.readyState,
          href: location.href,
        }))
        if (ready && ready.readyState === 'complete') break
      } catch { /* navigating */ }
    }
    await sleep(400, signal)
  }

  close() {
    try { this.ws?.close() } catch { /* ignore */ }
  }
}

// --- In-Page Anti-Misclick Shield Overlay (protects only this Edge window, NEVER hijacks OS mouse) ---

function pageInstallOrUpdateShield(mode, title, detail, progressText) {
  try {
    const ROOT_ID = '__bl_auto_shield_root__'
    const KEY_GUARD = '__bl_auto_shield_key_guard__'

    if (!window[KEY_GUARD]) {
      window[KEY_GUARD] = (ev) => {
        if (window.__BL_SHIELD_LOCKED__ && ev.isTrusted) {
          const t = ev.target
          if (t && typeof t.closest === 'function' && t.closest('#__bl_shield_abort_btn__')) return
          ev.preventDefault()
          ev.stopImmediatePropagation()
        }
      }
      window.addEventListener('keydown', window[KEY_GUARD], true)
      window.addEventListener('keypress', window[KEY_GUARD], true)
    }

    if (mode === 'off') {
      window.__BL_SHIELD_LOCKED__ = false
      const old = document.getElementById(ROOT_ID)
      if (old) old.remove()
      return { aborted: Boolean(window.__BL_USER_ABORT__) }
    }

    let root = document.getElementById(ROOT_ID)
    if (!root) {
      root = document.createElement('div')
      root.id = ROOT_ID
      document.documentElement.appendChild(root)
    }

    const locked = mode === 'lock'
    window.__BL_SHIELD_LOCKED__ = locked

    if (locked) {
      root.style.cssText =
        'position:fixed;inset:0;z-index:2147483647;background:rgba(15,23,42,0.14);' +
        'pointer-events:all;cursor:not-allowed;user-select:none;font-family:"Microsoft YaHei",system-ui,sans-serif;'
      root.innerHTML =
        '<div style="position:fixed;top:14px;left:50%;transform:translateX(-50%);min-width:460px;max-width:760px;' +
        'background:rgba(15,23,42,0.94);color:#f8fafc;border:1px solid rgba(56,189,248,0.55);border-radius:12px;' +
        'padding:12px 18px;box-shadow:0 12px 32px rgba(0,0,0,0.35);display:flex;align-items:center;gap:14px;pointer-events:auto;cursor:default;">' +
        '<div style="flex:1;min-width:0;">' +
        `<div style="font-size:14px;font-weight:700;color:#38bdf8;margin-bottom:4px;">🤖 ${String(title || '')} ${progressText ? `<span style="color:#a7f3d0;margin-left:8px;">${progressText}</span>` : ''}</div>` +
        `<div style="font-size:12.5px;color:#e2e8f0;line-height:1.45;word-break:break-all;">${String(detail || '')}</div>` +
        '<div style="font-size:11.5px;color:#94a3b8;margin-top:4px;">本窗口已启用防误触锁定；您可随时切去微信、Excel 或其他软件正常办公，移动鼠标不会干扰自动同步。</div>' +
        '</div>' +
        '<button id="__bl_shield_abort_btn__" type="button" style="flex-shrink:0;background:#ef4444;color:#fff;border:none;border-radius:8px;padding:7px 12px;font-size:12px;font-weight:600;cursor:pointer;">中止任务</button>' +
        '</div>'
      const btn = document.getElementById('__bl_shield_abort_btn__')
      if (btn) {
        btn.onclick = (e) => {
          e.stopPropagation()
          window.__BL_USER_ABORT__ = true
          btn.textContent = '正在中止...'
          btn.disabled = true
          btn.style.background = '#64748b'
        }
      }
    } else {
      // Login banner mode: never blocks mouse clicks so user can log in smoothly.
      root.style.cssText =
        'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
        'pointer-events:none;font-family:"Microsoft YaHei",system-ui,sans-serif;'
      root.innerHTML =
        '<div style="background:rgba(15,23,42,0.92);color:#f8fafc;border:1px solid #f59e0b;border-radius:10px;' +
        'padding:10px 18px;box-shadow:0 8px 24px rgba(0,0,0,0.3);min-width:440px;text-align:center;">' +
        `<div style="font-size:14px;font-weight:700;color:#fbbf24;margin-bottom:3px;">🔐 ${String(title || '')}</div>` +
        `<div style="font-size:12.5px;color:#e2e8f0;">${String(detail || '')}</div>` +
        '</div>'
    }
    return { aborted: Boolean(window.__BL_USER_ABORT__) }
  } catch {
    return { aborted: false }
  }
}

async function setShield(page, mode, title, detail, progressText = '') {
  try {
    const r = await page.eval(pageInstallOrUpdateShield, mode, title, detail, progressText)
    if (r?.aborted) throw new Error('USER_ABORTED_IN_BROWSER')
  } catch (err) {
    if (String(err?.message || '').includes('USER_ABORTED')) throw err
  }
}

async function checkBrowserAbort(page, signal) {
  if (signal?.aborted) throw new Error('USER_ABORTED')
  try {
    const aborted = await page.eval(() => Boolean(window.__BL_USER_ABORT__))
    if (aborted) throw new Error('USER_ABORTED_IN_BROWSER')
  } catch (err) {
    if (String(err?.message || '').includes('USER_ABORTED')) throw err
  }
}

// --- Blacklake Page State Inspection & Deterministic Interactions --------------------------------

function pageInspectAuthAndList() {
  const href = location.href
  const bodyText = (document.body?.innerText || '').trim()
  const hasPwdInput = Boolean(document.querySelector('input[type="password"]'))
  const isLoginUrl = /\/login\b|\/signin\b|passport|auth\/login/i.test(href)
  const looksLikeLogin =
    isLoginUrl ||
    hasPwdInput ||
    ((/手机号登录|账号密码登录|验证码登录|微信扫码登录|密码登录/.test(bodyText)) && !href.includes('/customFields/'))

  const noPermission = /暂无权限|无权限访问|没有.*权限|请联系管理员开通/.test(bodyText)
  const onCustomFieldsList = /\/customFields\/[a-zA-Z]+(?:\?.*)?$/.test(href)
  const onCustomFieldEdit = /\/customFields\/[a-zA-Z]+\/\d+\/edit/.test(href)

  // Count visible "编辑" elements on list page
  const editEls = [...document.querySelectorAll('a, button, span, div')].filter((el) => {
    if (el.closest('#__bl_auto_shield_root__')) return false
    const t = (el.textContent || '').replace(/\s+/g, '')
    if (t !== '编辑') return false
    if (el.children.length > 1) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  })

  return {
    href,
    title: document.title,
    looksLikeLogin,
    noPermission,
    onCustomFieldsList,
    onCustomFieldEdit,
    editButtonCount: editEls.length,
    bodySample: bodyText.slice(0, 300),
  }
}

/**
 * Locate the exact row matching `fieldName` on a Blacklake `/customFields/<slug>` list page
 * and click ONLY its action-column "编辑" control (NEVER "复制到" or "删除", and NEVER the middle-column "编辑"!).
 */
function pageClickFieldEditOnList(fieldName, probeOnly = false) {
  const norm = (s) => String(s || '').replace(/\s+/g, '').trim()
  const targetNorm = norm(fieldName)

  // 1. Find leaf text elements whose normalized text equals `fieldName`
  const nameMatches = [...document.querySelectorAll('div, span, td, p, a')].filter((el) => {
    if (el.closest('#__bl_auto_shield_root__')) return false
    if (el.children.length > 0) return false
    if (norm(el.textContent) !== targetNorm) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.left > 140
  })

  const diagnostics = []
  for (const nameEl of nameMatches) {
    const nameRect = nameEl.getBoundingClientRect()
    // Walk up ancestors to find the row container (height 30..140px, width > 500px) that contains action buttons ("编辑" + "删除" or "复制到")
    let cur = nameEl.parentElement
    let rowEl = null
    for (let depth = 0; depth < 8 && cur && cur !== document.body; depth += 1) {
      const r = cur.getBoundingClientRect()
      const txt = norm(cur.textContent)
      if (r.height >= 28 && r.height <= 160 && r.width >= 480 && txt.includes('编辑') && (txt.includes('删除') || txt.includes('复制到'))) {
        rowEl = cur
        break
      }
      cur = cur.parentElement
    }

    // Fallback: collect all visible "编辑" controls in the same horizontal band as `nameEl`
    const scope = rowEl || document
    const editCandidates = [...scope.querySelectorAll('a, button, span, div')].filter((el) => {
      if (el.closest('#__bl_auto_shield_root__')) return false
      if (norm(el.textContent) !== '编辑') return false
      if (el.children.length > 1) return false
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return false
      // Must be horizontally aligned with the field name cell (same row band)
      return Math.abs((r.top + r.bottom) / 2 - (nameRect.top + nameRect.bottom) / 2) <= 36
    })

    // Deduplicate nested spans inside buttons/links (prefer outermost clickable or rightmost exact leaf)
    const filteredEdits = editCandidates.filter((el) => !editCandidates.some((other) => other !== el && el.contains(other)))
    // Sort by X coordinate ascending: on Blacklake customFields list, action-column "编辑" (next to 复制到/删除) is ALWAYS the RIGHTMOST "编辑"!
    filteredEdits.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)

    // Extra safety check: verify an action sibling ("复制到" or "删除") is immediately to the right of the chosen "编辑"
    const chosen =
      filteredEdits.find((el) => {
        const parentTxt = norm(el.parentElement?.parentElement?.textContent || el.parentElement?.textContent || '')
        return parentTxt.includes('删除') || parentTxt.includes('复制到')
      }) || filteredEdits.at(-1)

    if (chosen) {
      const cRect = chosen.getBoundingClientRect()
      const info = {
        found: true,
        fieldName,
        rowFound: Boolean(rowEl),
        rowTextSample: (rowEl?.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
        editCountInRow: filteredEdits.length,
        chosenTag: chosen.tagName,
        chosenText: chosen.textContent?.trim(),
        chosenLeft: Math.round(cRect.left),
        chosenTop: Math.round(cRect.top),
        allEditLefts: filteredEdits.map((e) => Math.round(e.getBoundingClientRect().left)),
      }
      if (!probeOnly) {
        chosen.scrollIntoView({ block: 'center', inline: 'nearest' })
        chosen.click()
      }
      return info
    }
    diagnostics.push({ nameTop: Math.round(nameRect.top), rowFound: Boolean(rowEl), editCandidates: editCandidates.length })
  }

  // Collect visible field names on page for helpful error diagnostics
  const visibleRows = [...document.querySelectorAll('div, span')].filter((el) => {
    if (el.closest('#__bl_auto_shield_root__') || el.children.length > 0) return false
    const t = norm(el.textContent)
    if (!t || t.length > 24) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.left > 180 && r.left < 520
  }).map((el) => el.textContent.trim())

  return {
    found: false,
    fieldName,
    diagnostics,
    visibleSample: [...new Set(visibleRows)].slice(0, 25),
  }
}

function pageScrollListContainer(action = 'reset') {
  const pickContainer = () => {
    const byClass = [
      ...document.querySelectorAll('.scrollbar-container, .kodo-art-table-body, .ant-table-body'),
    ].filter((el) => {
      if (el.closest('#__bl_auto_shield_root__')) return false
      const r = el.getBoundingClientRect()
      return r.left > 120 && el.clientHeight > 120 && el.scrollHeight > el.clientHeight + 10
    })
    if (byClass.length > 0) {
      // Pick the one with largest scrollable range
      byClass.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))
      return byClass[0]
    }
    const generic = [...document.querySelectorAll('div, main, section')].filter((el) => {
      if (el.closest('#__bl_auto_shield_root__')) return false
      const cls = String(el.className || '')
      if (/sider|sidebar|menu/i.test(cls)) return false
      const r = el.getBoundingClientRect()
      return r.left > 140 && r.width > 400 && el.clientHeight > 150 && el.scrollHeight > el.clientHeight + 20
    })
    generic.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))
    return generic[0] || document.scrollingElement || document.documentElement
  }

  const el = pickContainer()
  if (!el) return { moved: false, atBottom: true, scrollTop: 0, maxScroll: 0 }
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
  if (action === 'reset') {
    el.scrollTop = 0
    el.dispatchEvent(new Event('scroll', { bubbles: true }))
    return { moved: true, atBottom: maxScroll <= 2, scrollTop: 0, maxScroll }
  }
  const prev = el.scrollTop
  const step = Math.max(220, Math.floor(el.clientHeight * 0.6))
  const next = Math.min(maxScroll, prev + step)
  el.scrollTop = next
  el.dispatchEvent(new Event('scroll', { bubbles: true }))
  return {
    moved: next > prev + 1,
    atBottom: next >= maxScroll - 2,
    scrollTop: Math.round(next),
    maxScroll: Math.round(maxScroll),
  }
}

async function findAndClickFieldEditWithScroll(page, fieldName, signal) {
  await page.eval(pageScrollListContainer, 'reset').catch(() => {})
  await sleep(220, signal)
  let lastRes = null
  for (let step = 0; step < 30; step += 1) {
    await checkBrowserAbort(page, signal)
    const res = await page.eval(pageClickFieldEditOnList, fieldName, false)
    if (res?.found) return res
    lastRes = res
    const sc = await page.eval(pageScrollListContainer, 'next').catch(() => ({ moved: false, atBottom: true }))
    if (!sc?.moved) break
    await sleep(260, signal)
  }
  // One final check at bottom
  const finalRes = await page.eval(pageClickFieldEditOnList, fieldName, false)
  if (finalRes?.found) return finalRes
  return finalRes || lastRes
}

function pageReadEditFormState() {
  const inputs = [...document.querySelectorAll('input[placeholder="请输入可选范围"]')].filter(
    (el) => !el.closest('#__bl_auto_shield_root__'),
  )
  const values = inputs.map((el) => String(el.value ?? '').trim())
  const norm = (s) => String(s || '').replace(/\s+/g, '')

  const addBtn =
    document.querySelector('button[data-reporter-text="新增可选项"]') ||
    [...document.querySelectorAll('button, a, span, div')].find((el) => {
      if (el.closest('#__bl_auto_shield_root__')) return false
      const t = norm(el.textContent)
      if (t !== '新增可选项' && t !== '+新增可选项') return false
      if (el.children.length > 2) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })

  const saveBtns = [...document.querySelectorAll('button')].filter((el) => {
    if (el.closest('#__bl_auto_shield_root__')) return false
    if (el.disabled) return false
    const t = norm(el.textContent)
    if (t !== '保存') return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  })
  const saveBtn =
    document.querySelector('button[data-reporter-text="保存"]') ||
    saveBtns.find((b) => /primary/i.test(b.className || '')) ||
    saveBtns.at(-1)

  const fieldNameInput =
    document.querySelector('input[placeholder*="字段名称"]') ||
    document.querySelector('input[value]')

  const fieldTypeText = (document.body?.innerText || '').match(/字段类型[\s\n]+([^\n]+)/)?.[1]?.trim() || ''

  return {
    href: location.href,
    optionCount: inputs.length,
    values,
    emptyIndices: values.map((v, i) => (v === '' ? i : -1)).filter((i) => i >= 0),
    hasAddBtn: Boolean(addBtn),
    addBtnText: addBtn ? addBtn.textContent?.trim() : '',
    hasSaveBtn: Boolean(saveBtn),
    saveBtnText: saveBtn ? saveBtn.textContent?.trim() : '',
    fieldTypeText,
    firstInputVal: fieldNameInput?.value || '',
  }
}

function pageClickAddOptionButton() {
  const norm = (s) => String(s || '').replace(/\s+/g, '')
  const before = document.querySelectorAll('input[placeholder="请输入可选范围"]').length
  const addBtn =
    document.querySelector('button[data-reporter-text="新增可选项"]') ||
    [...document.querySelectorAll('button, a, span, div')].find((el) => {
      if (el.closest('#__bl_auto_shield_root__')) return false
      const t = norm(el.textContent)
      if (t !== '新增可选项' && t !== '+新增可选项') return false
      if (el.children.length > 2) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
  if (!addBtn) return { ok: false, error: '未找到「新增可选项」按钮', before }
  addBtn.scrollIntoView({ block: 'center', inline: 'nearest' })
  addBtn.click()
  return { ok: true, before }
}

let browserSyncInFlight = false

function pageSetOptionInputAt(index, valueText) {
  const inputs = [...document.querySelectorAll('input[placeholder="请输入可选范围"]')].filter(
    (el) => !el.closest('#__bl_auto_shield_root__'),
  )
  const target = inputs[index]
  if (!target) return { ok: false, error: `索引 ${index} 超出范围 (count=${inputs.length})` }
  target.scrollIntoView({ block: 'center', inline: 'nearest' })
  target.focus()
  const lastValue = target.value
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  if (setter) setter.call(target, String(valueText))
  else target.value = String(valueText)
  if (target._valueTracker && typeof target._valueTracker.setValue === 'function') {
    target._valueTracker.setValue(lastValue)
  }
  target.dispatchEvent(new Event('input', { bubbles: true }))
  target.dispatchEvent(new Event('change', { bubbles: true }))
  target.blur()
  return { ok: target.value === String(valueText), actual: target.value }
}

function pageClickSaveButton() {
  const norm = (s) => String(s || '').replace(/\s+/g, '')
  const saveBtns = [...document.querySelectorAll('button')].filter((el) => {
    if (el.closest('#__bl_auto_shield_root__')) return false
    if (el.disabled) return false
    const t = norm(el.textContent)
    if (t !== '保存') return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  })
  const saveBtn =
    document.querySelector('button[data-reporter-text="保存"]') ||
    saveBtns.find((b) => /primary/i.test(b.className || '')) ||
    saveBtns.at(-1)
  if (!saveBtn) return { ok: false, error: '未找到「保存」按钮' }
  saveBtn.scrollIntoView({ block: 'center', inline: 'nearest' })
  saveBtn.click()
  return { ok: true }
}

function pageCheckSaveOutcome(moduleSlug) {
  const href = location.href
  const backOnList = new RegExp(`/customFields/${moduleSlug}(?:\\?.*)?$`).test(href)
  const errNodes = [...document.querySelectorAll('.ant-form-item-explain-error, .ant-message-error, .ant-notification-notice-error, [role="alert"]')].map(
    (el) => (el.textContent || '').trim(),
  ).filter(Boolean)
  const okToast = [...document.querySelectorAll('.ant-message-success, .ant-message-notice-content')].map(
    (el) => (el.textContent || '').trim(),
  ).find((t) => /成功/.test(t))
  return {
    href,
    backOnList,
    okToast: okToast || '',
    errors: errNodes,
  }
}

// --- Normalize Module -> Field -> Values Task Matrix ---------------------------------------------

export function buildSyncTaskMatrix({ planPath = '', options = null, modules = null } = {}) {
  const allowedMods = Array.isArray(modules) && modules.length > 0
    ? modules
        .map((m) => MODULE_BY_NAME.get(String(m).trim()) || MODULE_BY_SLUG.get(String(m).trim().toLowerCase()))
        .filter(Boolean)
    : BLACKLAKE_SIX_MODULES

  const matrix = new Map() // modKey -> Map(fieldName -> Set(values))
  const ensureEntry = (modKey, fieldName, vals) => {
    const cleanField = String(fieldName || '').trim()
    if (!cleanField) return
    const cleanVals = (Array.isArray(vals) ? vals : [vals])
      .map((v) => String(v ?? '').trim())
      .filter(Boolean)
    if (cleanVals.length === 0) return
    if (!matrix.has(modKey)) matrix.set(modKey, new Map())
    const fMap = matrix.get(modKey)
    if (!fMap.has(cleanField)) fMap.set(cleanField, new Set())
    for (const v of cleanVals) fMap.get(cleanField).add(v)
  }

  if (planPath && existsFile(planPath)) {
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'))
    const byMod = plan.missingOptionsByModule
    const union = plan.missingOptions
    if (byMod && typeof byMod === 'object' && Object.keys(byMod).length > 0) {
      for (const [modName, fieldObj] of Object.entries(byMod)) {
        const mod = MODULE_BY_NAME.get(modName) || MODULE_BY_SLUG.get(modName.toLowerCase())
        if (!mod || !allowedMods.some((x) => x.key === mod.key)) continue
        if (fieldObj && typeof fieldObj === 'object') {
          for (const [fn, vals] of Object.entries(fieldObj)) ensureEntry(mod.key, fn, vals)
        }
      }
    } else if (union && typeof union === 'object' && Object.keys(union).length > 0) {
      for (const mod of allowedMods) {
        for (const [fn, vals] of Object.entries(union)) ensureEntry(mod.key, fn, vals)
      }
    }
  }

  if (options && typeof options === 'object') {
    for (const mod of allowedMods) {
      for (const [fn, vals] of Object.entries(options)) ensureEntry(mod.key, fn, vals)
    }
  }

  const tasks = []
  for (const mod of BLACKLAKE_SIX_MODULES) {
    const fMap = matrix.get(mod.key)
    if (!fMap || fMap.size === 0) continue
    tasks.push({
      module: mod,
      fields: [...fMap.entries()].map(([fieldName, valSet]) => ({
        fieldName,
        values: [...valSet],
      })),
    })
  }
  return tasks
}

// --- Main Orchestrator ---------------------------------------------------------------------------

export async function syncBlacklakeCustomOptions({
  planPath = '',
  options = null,
  modules = null,
  dryRun = false,
  loginTimeoutSec = 180,
  keepOpen = false,
  profileDir = '',
  browserExe = '',
  signal = undefined,
} = {}) {
  const tasks = buildSyncTaskMatrix({ planPath, options, modules })
  if (tasks.length === 0) {
    return {
      ok: true,
      code: 'NOTHING_TO_SYNC',
      dryRun,
      results: [],
      rendered: '✅ 未检出需要补齐的 6 模块缺失词条（任务清单为空），无需启动浏览器。',
    }
  }

  const exe = findSystemBrowserExe(browserExe)
  if (!exe) {
    return {
      ok: false,
      code: 'BROWSER_NOT_FOUND',
      rendered: '❌ 未在本机找到 Microsoft Edge 或 Google Chrome，请安装 Edge/Chrome 或设置环境变量 BLACKLAKE_BROWSER_EXE。',
    }
  }

  if (browserSyncInFlight) {
    return {
      ok: false,
      code: 'SYNC_ALREADY_RUNNING',
      rendered: '⏳ 当前已有正在执行的黑湖 6 模块词条同步任务，请等待该任务完成或中止后再重试。',
    }
  }
  browserSyncInFlight = true

  const resolvedProfileDir = profileDir || path.join(os.homedir(), '.dsh', 'plugins-data', 'blacklake-sales', 'browser-profile')
  fs.mkdirSync(resolvedProfileDir, { recursive: true })

  const port = await getFreePort()
  const firstUrl = tasks[0].module.url
  const launchArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${resolvedProfileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--window-size=1280,860',
    firstUrl,
  ]

  const child = spawn(exe, launchArgs, {
    stdio: 'ignore',
    windowsHide: false,
    detached: false,
  })
  let childExited = false
  child.on('exit', () => { childExited = true })

  let page = null
  const results = []
  let hadLoginPrompt = false

  try {
    const target = await waitForCdpTarget(port, 20_000, signal)
    page = new CdpPage(target.webSocketDebuggerUrl)
    await page.connect()
    await page.send('Page.enable')
    await page.send('Runtime.enable')

    // 1. Wait for authenticated Blacklake customFields page (if not logged in, prompt user in browser without lock!)
    const loginDeadline = Date.now() + Math.max(15, Number(loginTimeoutSec) || 180) * 1000
    let authReady = false
    while (Date.now() < loginDeadline) {
      if (childExited) throw new Error('BROWSER_CLOSED_BY_USER')
      await checkBrowserAbort(page, signal)
      let st = null
      try { st = await page.eval(pageInspectAuthAndList) } catch { st = null }

      if (st?.noPermission) {
        return {
          ok: false,
          code: 'NO_CUSTOM_FIELD_PERMISSION',
          rendered: '⛔ 当前登录的黑湖账号缺少「自定义字段配置」编辑权限，请切换为管理员账号登录后重试。',
        }
      }
      if (st && !st.looksLikeLogin && st.onCustomFieldsList && st.editButtonCount > 0) {
        authReady = true
        break
      }
      if (st?.looksLikeLogin) {
        if (!hadLoginPrompt) {
          hadLoginPrompt = true
          try {
            const winInfo = await page.send('Browser.getWindowForTarget', {})
            if (winInfo?.windowId !== undefined) {
              await page.send('Browser.setWindowBounds', {
                windowId: winInfo.windowId,
                bounds: { windowState: 'normal' },
              })
            }
            await page.send('Page.bringToFront')
          } catch { /* ignore */ }
        }
        await setShield(
          page,
          'login',
          '请在下方登录黑湖（需具备自定义字段编辑权限的账号）',
          `登录成功后会自动锁定页面并${dryRun ? '只读巡检' : '自动同步'} ${tasks.length} 个模块的词条（登录态将持久记住，下次免登）。`,
        )
      } else if (st && !st.looksLikeLogin && !st.onCustomFieldsList && !st.onCustomFieldEdit && st.href.includes('blacklake.cn')) {
        // User just finished logging in and landed on Blacklake home/dashboard -> navigate straight to first module!
        await page.navigate(firstUrl, signal)
      }
      await sleep(900, signal)
    }

    if (!authReady) {
      return {
        ok: false,
        code: 'LOGIN_TIMEOUT',
        rendered: `⏱️ 等待黑湖网页登录超时（${loginTimeoutSec}s）。请在弹出的 Edge 窗口完成登录后重新调用。`,
      }
    }

    // 2. Engage in-page anti-misclick shield and run deterministic 6-module sync!
    // Bring the dedicated Edge window to front once at start so user sees progress & shield (never steals focus again afterwards).
    try { await page.send('Page.bringToFront') } catch { /* ignore */ }
    const totalFields = tasks.reduce((acc, t) => acc + t.fields.length, 0)
    let doneFields = 0

    const waitForListReady = async (mod) => {
      for (let w = 0; w < 35; w += 1) {
        await checkBrowserAbort(page, signal)
        const st = await page.eval(pageInspectAuthAndList).catch(() => null)
        if (st?.noPermission) {
          throw new Error(`模块「${mod.key}」提示无自定义字段编辑权限`)
        }
        if (st?.looksLikeLogin) {
          throw new Error('会话在执行中途被登出（可能被其他端顶号）')
        }
        if (st?.onCustomFieldsList && st.editButtonCount > 0) {
          return true
        }
        await sleep(350, signal)
      }
      return false
    }

    for (let mi = 0; mi < tasks.length; mi += 1) {
      const { module: mod, fields } = tasks[mi]
      await checkBrowserAbort(page, signal)

      // Navigate to this module's list page if not already there
      const curHref = await page.eval(() => location.href).catch(() => '')
      if (!new RegExp(`/customFields/${mod.slug}(?:\\?.*)?$`).test(curHref)) {
        await page.navigate(mod.url, signal)
      }

      if (!(await waitForListReady(mod))) {
        throw new Error(`模块「${mod.key}」(${mod.url}) 列表页加载超时`)
      }

      for (const { fieldName, values } of fields) {
        doneFields += 1
        const prog = `(${doneFields}/${totalFields})`

        // Ensure we are on module list page AND list rows are rendered before clicking field edit
        const nowHref = await page.eval(() => location.href).catch(() => '')
        if (!new RegExp(`/customFields/${mod.slug}(?:\\?.*)?$`).test(nowHref)) {
          await page.navigate(mod.url, signal)
        }
        if (!(await waitForListReady(mod))) {
          throw new Error(`模块「${mod.key}」返回列表页加载超时`)
        }
        await setShield(
          page,
          'lock',
          `黑湖 6 模块词条${dryRun ? '只读探测' : '自动同步'}中`,
          `模块 [${mi + 1}/${tasks.length} ${mod.key}] → 字段「${fieldName}」：${values.join('、')}`,
          prog,
        )

        const clickRes = await findAndClickFieldEditWithScroll(page, fieldName, signal)
        if (!clickRes?.found) {
          results.push({
            module: mod.key,
            fieldName,
            status: 'FIELD_NOT_FOUND',
            added: [],
            skippedExisting: [],
            error: `列表页未找到字段「${fieldName}」或操作栏「编辑」按钮（可见项样例: ${(clickRes?.visibleSample || []).join(', ')}）`,
          })
          continue
        }

        // Wait for /customFields/<slug>/<id>/edit and option inputs to render
        let formState = null
        for (let w = 0; w < 35; w += 1) {
          await checkBrowserAbort(page, signal)
          const st = await page.eval(pageReadEditFormState).catch(() => null)
          if (st && /\/customFields\/[a-zA-Z]+\/\d+\/edit/.test(st.href) && st.optionCount > 0) {
            formState = st
            break
          }
          await sleep(350, signal)
        }
        if (!formState) {
          results.push({
            module: mod.key,
            fieldName,
            status: 'EDIT_PAGE_LOAD_FAILED',
            added: [],
            skippedExisting: [],
            error: `未能打开字段「${fieldName}」的编辑页或该字段不是单选框下拉字段`,
          })
          continue
        }

        await setShield(
          page,
          'lock',
          `黑湖 6 模块词条${dryRun ? '只读探测' : '自动同步'}中`,
          `[${mod.key} > ${fieldName}] 现有 ${formState.optionCount} 项，校验追加：${values.join('、')}`,
          prog,
        )

        const existingSet = new Set(formState.values.filter(Boolean))
        const skippedExisting = values.filter((v) => existingSet.has(v))
        const toAdd = values.filter((v) => !existingSet.has(v))

        if (toAdd.length === 0) {
          results.push({
            module: mod.key,
            fieldName,
            status: 'ALREADY_EXISTS',
            editUrl: formState.href,
            optionCountBefore: formState.optionCount,
            added: [],
            skippedExisting,
          })
          continue
        }

        if (dryRun) {
          results.push({
            module: mod.key,
            fieldName,
            status: 'DRY_RUN_WOULD_ADD',
            editUrl: formState.href,
            optionCountBefore: formState.optionCount,
            hasAddBtn: formState.hasAddBtn,
            hasSaveBtn: formState.hasSaveBtn,
            wouldAdd: toAdd,
            added: [],
            skippedExisting,
          })
          continue
        }

        // Real deterministic append: reuse trailing empty slot first, otherwise click "新增可选项"
        for (const val of toAdd) {
          await checkBrowserAbort(page, signal)
          const curForm = await page.eval(pageReadEditFormState)
          let targetIdx = curForm.emptyIndices.length > 0 ? curForm.emptyIndices[0] : -1
          if (targetIdx < 0) {
            const addRes = await page.eval(pageClickAddOptionButton)
            if (!addRes?.ok) {
              throw new Error(`[${mod.key} > ${fieldName}] 点击「新增可选项」失败: ${addRes?.error}`)
            }
            // Wait for input count to grow by 1
            let grown = false
            for (let g = 0; g < 20; g += 1) {
              await sleep(180, signal)
              const after = await page.eval(pageReadEditFormState)
              if (after.optionCount > addRes.before) {
                targetIdx = after.optionCount - 1
                grown = true
                break
              }
            }
            if (!grown) {
              throw new Error(`[${mod.key} > ${fieldName}] 点击「新增可选项」后输入框未增加`)
            }
          }
          const setRes = await page.eval(pageSetOptionInputAt, targetIdx, val)
          if (!setRes?.ok) {
            throw new Error(`[${mod.key} > ${fieldName}] 写入词条 '${val}' 失败: ${setRes?.error || setRes?.actual}`)
          }
          await sleep(150, signal)
        }

        // Verify all new values present in DOM before clicking Save
        const preSave = await page.eval(pageReadEditFormState)
        const preSaveSet = new Set(preSave.values.filter(Boolean))
        const stillMissing = toAdd.filter((v) => !preSaveSet.has(v))
        if (stillMissing.length > 0) {
          throw new Error(`[${mod.key} > ${fieldName}] 保存前自检未读到新写入项: ${stillMissing.join(', ')}`)
        }

        const saveClick = await page.eval(pageClickSaveButton)
        if (!saveClick?.ok) {
          throw new Error(`[${mod.key} > ${fieldName}] 点击「保存」失败: ${saveClick?.error}`)
        }

        // Wait for save confirmation (back on list page OR success toast)
        let savedOk = false
        let saveErr = ''
        for (let sw = 0; sw < 40; sw += 1) {
          await sleep(300, signal)
          const out = await page.eval(pageCheckSaveOutcome, mod.slug).catch(() => null)
          if (!out) continue
          if (out.errors && out.errors.length > 0) {
            saveErr = out.errors.join('; ')
            break
          }
          if (out.backOnList || out.okToast) {
            savedOk = true
            break
          }
        }
        if (!savedOk) {
          throw new Error(`[${mod.key} > ${fieldName}] 保存未确认成功${saveErr ? `: ${saveErr}` : '（等待跳回列表页超时）'}`)
        }

        results.push({
          module: mod.key,
          fieldName,
          status: 'SAVED',
          editUrl: formState.href,
          optionCountBefore: formState.optionCount,
          optionCountAfter: preSave.optionCount,
          added: toAdd,
          skippedExisting,
        })
      }
    }

    await setShield(page, 'off', '', '')

    const failed = results.filter((r) => !['SAVED', 'ALREADY_EXISTS', 'DRY_RUN_WOULD_ADD'].includes(r.status))
    const savedCnt = results.filter((r) => r.status === 'SAVED').length
    const existCnt = results.filter((r) => r.status === 'ALREADY_EXISTS').length
    const dryCnt = results.filter((r) => r.status === 'DRY_RUN_WOULD_ADD').length

    const lines = [
      dryRun
        ? `🔍 [黑湖 6 模块词条只读探测完成] 共检查 ${results.length} 个模块字段（待追加 ${dryCnt} 处，已存在 ${existCnt} 处，异常 ${failed.length} 处）`
        : failed.length === 0
          ? `✅ [黑湖 6 模块词条自动补齐完成] 共处理 ${results.length} 个模块字段（成功保存 ${savedCnt} 处，原已存在跳过 ${existCnt} 处，0 处失败）`
          : `⚠️ [黑湖 6 模块词条部分完成] 成功保存 ${savedCnt} 处，原已存在 ${existCnt} 处，失败 ${failed.length} 处`,
    ]
    for (const r of results) {
      if (r.status === 'SAVED') {
        lines.push(`  - ✅ [${r.module} > ${r.fieldName}] 已保存新增: ${r.added.join('、')} (选项数 ${r.optionCountBefore} -> ${r.optionCountAfter})${r.skippedExisting.length ? `；已存在跳过: ${r.skippedExisting.join('、')}` : ''}`)
      } else if (r.status === 'ALREADY_EXISTS') {
        lines.push(`  - ⏭️ [${r.module} > ${r.fieldName}] 全部已存在跳过: ${r.skippedExisting.join('、')} (当前 ${r.optionCountBefore} 项)`)
      } else if (r.status === 'DRY_RUN_WOULD_ADD') {
        lines.push(`  - 🧪 [${r.module} > ${r.fieldName}] 试运行命中（现有 ${r.optionCountBefore} 项，新增按钮=${r.hasAddBtn ? 'OK' : '缺'}，保存按钮=${r.hasSaveBtn ? 'OK' : '缺'}），拟追加: ${r.wouldAdd.join('、')}`)
      } else {
        lines.push(`  - ❌ [${r.module} > ${r.fieldName}] ${r.status}: ${r.error}`)
      }
    }
    if (!dryRun && savedCnt > 0) {
      lines.push(
        '\n⚠️ [防顶号与复核提醒]：\n' +
        '  1. 若本次浏览器登录的黑湖账号与录单所用 blacklake_token.txt 为同一账号，原 API Token 可能已被网页会话刷新失效，下一步联网预检若报 401 请重新换取 Token；\n' +
        '  2. 请立即重跑一次联网预检（blacklake_run_preflight + requireOnline: true）确认 6 模块缺失词条已清零，再进入正式推单！',
      )
    }

    return {
      ok: failed.length === 0,
      dryRun,
      browserExe: exe,
      profileDir: resolvedProfileDir,
      hadLoginPrompt,
      results,
      rendered: lines.join('\n'),
    }
  } catch (err) {
    const msg = String(err?.message || err)
    const isAbort = msg.includes('USER_ABORTED') || msg.includes('BROWSER_CLOSED')
    return {
      ok: false,
      code: isAbort ? 'ABORTED_BY_USER' : 'SYNC_FAILED',
      results,
      rendered: isAbort
        ? `🛑 [已按用户指令中止] 黑湖词条自动同步已安全停止（此前已完成 ${results.filter((r) => r.status === 'SAVED').length} 处保存）。`
        : `❌ [黑湖词条自动同步失败] ${msg}`,
    }
  } finally {
    browserSyncInFlight = false
    if (page) {
      if (keepOpen) {
        await setShield(page, 'off', '', '').catch(() => {})
      } else {
        await page.send('Browser.close').catch(() => {})
      }
      page.close()
    }
    if (!keepOpen && !childExited) {
      try { child.kill() } catch { /* ignore */ }
    }
  }
}

// --- Direct CLI Test Entrypoint (`node browser-options.js --dry-run --field 尺寸标准 --value BS4504`) ---

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const argv = process.argv.slice(2)
  const getArg = (flag, def = '') => {
    const idx = argv.indexOf(flag)
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : def
  }
  const hasFlag = (flag) => argv.includes(flag)
  const field = getArg('--field', '尺寸标准')
  const value = getArg('--value', 'BS4504')
  const planPath = getArg('--plan', '')
  const modsArg = getArg('--modules', '')
  const dryRun = hasFlag('--dry-run')
  const keepOpen = hasFlag('--keep-open')
  const loginTimeoutSec = Number(getArg('--login-timeout', '180'))

  const opts = planPath ? null : { [field]: value.split(',').map((s) => s.trim()).filter(Boolean) }
  const modules = modsArg ? modsArg.split(',').map((s) => s.trim()).filter(Boolean) : null

  syncBlacklakeCustomOptions({ planPath, options: opts, modules, dryRun, keepOpen, loginTimeoutSec })
    .then((res) => {
      console.log(res.rendered)
      process.exit(res.ok ? 0 : 1)
    })
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
}
