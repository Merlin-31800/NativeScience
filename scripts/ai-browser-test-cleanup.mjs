#!/usr/bin/env node
/**
 * AI 浏览器测试清理工具（仅在 dev 实例 + CDP 9223 下使用）。
 * 默认 dry-run；--apply 才删除。
 *   --dry-run            只列出将删除的测试会话/将关闭的页面
 *   --apply              删除会话 + 关闭多余 Chrome 页 + 关闭多余浏览器标签
 *   --session <id>       只清理指定会话（每条测试结束时使用）
 *   --keep-pages         不关闭 Chrome 页面
 *   --keep-tabs          不关闭浏览器工作区标签
 *
 * 会话匹配来源（保守）：
 *   1. D:/nexus-audit/ai-browser-real-web 下所有 json 里记录的 sessionFile / 「会话 xxxx」前缀；
 *   2. 2026-11-12 之后、工作区 D:/nexus、标题命中测试语料关键词的会话；
 *   3. --session 显式指定的 id。
 * 审计 JSON、截图与报告不删除。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { chromium } from 'playwright'

const AUDIT_DIR = 'D:/nexus-audit/ai-browser-real-web'
const APP_CDP = 'http://127.0.0.1:9223'
const TITLE_RE =
  /(S16|流浪地球|新浪新闻|知乎|LoL|Electron|人工智能|B\s?站|维基|豆瓣|百度|Playwright|Nexus AI browser|IANA|机械键盘|arXiv)/i
const SINCE = Date.parse('2026-11-12T00:00:00Z')

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const KEEP_PAGES = args.includes('--keep-pages')
const KEEP_TABS = args.includes('--keep-tabs')
const sessionIndex = args.indexOf('--session')
const ONLY_SESSION = sessionIndex >= 0 ? args[sessionIndex + 1] : null

function walkJson(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkJson(full, out)
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(full)
  }
  return out
}

function collectAuditTargets() {
  const targets = new Map() // id -> reasons
  let files = []
  try {
    files = walkJson(AUDIT_DIR)
  } catch {
    return targets
  }
  for (const file of files) {
    let data
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    const rows = Array.isArray(data) ? data : [data]
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const sessionFile = row.sessionFile
      if (typeof sessionFile === 'string' && sessionFile.endsWith('.jsonl')) {
        const id = path.basename(sessionFile, '.jsonl')
        if (!targets.has(id)) targets.set(id, new Set())
        targets.get(id).add(path.relative(AUDIT_DIR, file))
      }
      const tail = String(row.finalTail || '')
      for (const match of tail.matchAll(/会话\s+([0-9a-f]{6,})/g)) {
        const id = match[1]
        if (!targets.has(id)) targets.set(id, new Set())
        targets.get(id).add(path.relative(AUDIT_DIR, file) + ' (tail)')
      }
    }
  }
  return targets
}

function chromeCdpUrl() {
  const file = path.join(os.homedir(), 'AppData', 'Roaming', 'nexus-agent', 'browser-agent', 'profile', 'DevToolsActivePort')
  try {
    const port = fs.readFileSync(file, 'utf8').split('\n')[0].trim()
    if (port) return `http://127.0.0.1:${port}`
  } catch {
    // no browser profile yet
  }
  return null
}

async function closeExtraPages(page) {
  const state = await page.evaluate(() => window.electronAPI.browser.state()).catch(() => null)
  if (state && (state.status === 'starting' || state.status === 'running')) {
    console.log('skip page cleanup: browser task is running')
    return 0
  }
  const cdp = chromeCdpUrl()
  if (!cdp) {
    console.log('skip page cleanup: DevToolsActivePort not found')
    return 0
  }
  const targets = await (await fetch(`${cdp}/json/list`)).json()
  const pages = targets.filter((target) => target.type === 'page' && target.id)
  if (pages.length <= 1) {
    console.log(`pages: ${pages.length}, nothing to close`)
    return 0
  }
  const browserState = state || (await page.evaluate(() => window.electronAPI.browser.state()).catch(() => null))
  const keep =
    pages.find((target) => target.id === browserState?.targetId) ||
    pages.find((target) => /^https?:/i.test(target.url || '')) ||
    pages[0]
  let closed = 0
  for (const target of pages) {
    if (target.id === keep.id) continue
    try {
      await fetch(`${cdp}/json/close/${target.id}`)
      closed += 1
      console.log('closed page:', target.id, (target.url || '').slice(0, 80))
    } catch (error) {
      console.log('close page failed:', target.id, String(error).slice(0, 80))
    }
  }
  return closed
}

async function closeExtraBrowserTabs(page) {
  const closed = await page
    .evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('[data-testid^="close-tab-"]'))
      let count = 0
      for (const button of buttons) {
        const tab = button.closest('div.group') || button.parentElement
        const text = (tab?.innerText || '').trim()
        if (!text) continue
        if (!/bilibili|google|百度|新浪|知乎|维基|github|gov\.cn|S16|新闻中心|LoL|豆瓣|IANA|机械键盘|arXiv/i.test(text)) continue
        button.click()
        count += 1
      }
      return count
    })
    .catch(() => 0)
  console.log(`browser tabs closed: ${closed}`)
  return closed
}

const browser = await chromium.connectOverCDP(APP_CDP)
const page = browser.contexts()[0].pages()[0]
const sessions = await page.evaluate(() => window.electronAPI.listSessions())
const audit = collectAuditTargets()

const matches = []
for (const session of sessions || []) {
  const id = String(session.id || '')
  const title = String(session.customTitle || session.title || '')
  const reasons = []
  if (ONLY_SESSION && id === ONLY_SESSION) reasons.push('explicit --session')
  if (!ONLY_SESSION) {
    for (const [target, sources] of audit) {
      if (id === target || (target.length >= 6 && id.startsWith(target))) {
        reasons.push(`audit:${[...sources][0]}`)
        break
      }
    }
    const stamp = session.updatedAt || session.createdAt || 0
    const updated = typeof stamp === 'number' ? stamp : Date.parse(stamp)
    if (!reasons.length && updated >= SINCE && session.workspacePath === 'D:\\nexus' && TITLE_RE.test(title)) {
      reasons.push('title+date match')
    }
  }
  if (reasons.length) matches.push({ id, title, updatedAt: session.updatedAt || session.createdAt, reasons })
}

console.log(`\n${APPLY ? 'APPLY' : 'DRY-RUN'}: ${matches.length} session(s) matched (${(sessions || []).length} total)`)
for (const match of matches) {
  console.log(`- ${match.id} | ${match.title.slice(0, 60)} | ${match.updatedAt || ''} | ${match.reasons.join(', ')}`)
}

let deleted = 0
let pagesClosed = 0
let tabsClosed = 0
if (APPLY) {
  for (const match of matches) {
    const ok = await page.evaluate((id) => window.electronAPI.deleteSession(id), match.id).catch(() => false)
    if (ok) {
      deleted += 1
      console.log('deleted session:', match.id)
    } else {
      console.log('delete failed:', match.id)
    }
  }
  if (!KEEP_PAGES) pagesClosed = await closeExtraPages(page)
  if (!KEEP_TABS) tabsClosed = await closeExtraBrowserTabs(page)
}
console.log(JSON.stringify({ deleted, pagesClosed, tabsClosed }))
await browser.close()
