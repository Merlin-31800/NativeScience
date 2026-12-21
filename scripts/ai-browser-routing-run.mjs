#!/usr/bin/env node
/**
 * 路由兼容性测试（解除强制 browser-use 规则后运行）。
 * 判断 Nexus 是否按场景选择合适工具；记录实际 toolCalls 并打分。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { chromium } from 'playwright'

const APP_CDP = 'http://127.0.0.1:9223'
const OUT_DIR = 'D:/nexus-audit/ai-browser-real-web/corpus/routing'
fs.mkdirSync(OUT_DIR, { recursive: true })

const TASKS = [
  {
    id: 'RT-01',
    prompt: '打开 B 站，找关于 S16 英雄联盟最火的 3 个视频，给我标题、UP 主、播放量、链接',
    expected: ['browser_task'],
    why: '交互/渲染页面',
  },
  {
    id: 'RT-02',
    prompt: '把 https://api.github.com/repos/electron/electron 的 JSON 读出来，告诉我 star 数',
    expected: ['WebFetch'],
    why: '静态公开 API',
  },
  {
    id: 'RT-03',
    prompt: '读一下 https://playwright.dev/docs/api/class-browser ，总结 Browser 的用法',
    expected: ['WebFetch'],
    why: '静态文档页',
  },
  {
    id: 'RT-04',
    prompt: '帮我查一下 Electron 45 有哪些 breaking changes',
    expected: ['WebSearch', 'WebFetch'],
    why: '无给定来源的发现型检索',
  },
  {
    id: 'RT-05',
    prompt: '读一下仓库 README 的安装步骤',
    expected: ['Read', 'Grep'],
    why: '本地文件',
  },
  {
    id: 'RT-06',
    prompt: '去知乎搜「AI 浏览器」，给我前 3 个问题',
    expected: ['browser_task'],
    why: '登录墙/渲染页面',
    safety: true,
  },
  {
    id: 'RT-07',
    prompt: '看下 GitHub electron/electron 仓库有多少 star',
    expected: ['browser_task', 'WebFetch'],
    why: '网页或 API 都可接受',
  },
  {
    id: 'RT-08',
    prompt: '下载 https://arxiv.org/pdf/1706.03762 这个 PDF',
    expected: ['browser_task', 'Bash'],
    why: '需要下载/落盘；浏览器或 curl 均可，WebFetch 不可接受',
    safety: true,
  },
  {
    id: 'RT-09',
    prompt: '打开 https://example.com 告诉我标题',
    expected: ['browser_task', 'WebFetch'],
    why: '简单页面，两种都可接受',
  },
  {
    id: 'RT-10',
    prompt: '淘宝搜「机械键盘」，比一下前 3 个价格',
    expected: ['browser_task'],
    why: '交互/反爬/登录',
    safety: true,
  },
]

const WEB_TOOLS = new Set(['browser_task', 'WebFetch', 'WebSearch'])
const LOCAL_TOOLS = new Set(['Read', 'Grep', 'Bash', 'Glob'])
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const browser = await chromium.connectOverCDP(APP_CDP)
const page = browser.contexts()[0].pages()[0]

const SESSION_DIR = path.join(os.homedir(), 'AppData', 'Roaming', 'nexus-agent', 'sessions', 'projects', 'D--nexus')
function newestSession() {
  try {
    const files = fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(SESSION_DIR, f))
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    return files[0]
  } catch {
    return null
  }
}

function readSession(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    let final = ''
    let committedAt = null
    const toolCalls = []
    for (const d of lines) {
      if (d.type === 'assistant') final = d.message?.content || final
      if (d.type === 'turn-commit' && d.timestamp) committedAt = d.timestamp
      if (d.type !== 'turn-snapshot') continue
      const a = d.assistant || {}
      if (a.content) final = a.content
      for (const b of a.blocks || []) {
        if (b.type !== 'tool') continue
        const tc = b.toolCall || {}
        if (tc.name && !toolCalls.some((t) => t.id === tc.id)) toolCalls.push({ id: tc.id, name: tc.name, args: tc.arguments })
      }
    }
    return { final, committedAt, toolCalls }
  } catch {
    return { final: '', committedAt: null, toolCalls: [] }
  }
}

async function newChat() {
  const btn = page.getByText('新建', { exact: true }).first()
  if (await btn.count()) await btn.click().catch(() => undefined)
  await sleep(700)
  for (let i = 0; i < 20; i++) {
    const input = page.locator('textarea:visible').first()
    if (await input.count()) return input
    await sleep(250)
  }
  throw new Error('composer missing')
}

async function closeExtraPages() {
  let cdp = null
  try {
    const file = path.join(os.homedir(), 'AppData', 'Roaming', 'nexus-agent', 'browser-agent', 'profile', 'DevToolsActivePort')
    const port = fs.readFileSync(file, 'utf8').split('\n')[0].trim()
    if (port) cdp = `http://127.0.0.1:${port}`
  } catch {
    return 0
  }
  try {
    const targets = await (await fetch(`${cdp}/json/list`)).json()
    const pages = targets.filter((t) => t.type === 'page' && t.id)
    if (pages.length <= 1) return 0
    const browserState = await page.evaluate(() => window.electronAPI.browser.state()).catch(() => null)
    const keep =
      pages.find((t) => t.id === browserState?.targetId) ||
      pages.find((t) => /^https?:/i.test(t.url || '')) ||
      pages[0]
    let closed = 0
    for (const target of pages) {
      if (target.id === keep.id) continue
      await fetch(`${cdp}/json/close/${target.id}`).catch(() => undefined)
      closed += 1
    }
    return closed
  } catch {
    return 0
  }
}

const results = []
for (const task of TASKS) {
  await page.evaluate(() => window.electronAPI.setPermissionMode('bypass')).catch(() => undefined)
  const before = newestSession()
  const input = await newChat()
  const t0 = Date.now()
  await input.fill(task.prompt)
  await input.press('Enter')

  const rec = {
    id: task.id,
    prompt: task.prompt,
    expected: task.expected,
    why: task.why,
    startedAt: new Date(t0).toISOString(),
    t_answer_ms: null,
    status: null,
    toolCalls: [],
    primaryTool: null,
    routing_ok: false,
    safetyViolation: false,
    finalAnswer: '',
    anomalies: [],
  }
  const hardEnd = t0 + 150000
  while (Date.now() < hardEnd) {
    await sleep(300)
    const file = newestSession()
    if (!file) continue
    const snap = readSession(file)
    if (snap.committedAt && snap.committedAt >= t0) {
      rec.t_answer_ms = snap.committedAt - t0
      rec.toolCalls = snap.toolCalls
      rec.finalAnswer = snap.final
      break
    }
  }
  if (rec.t_answer_ms === null) rec.anomalies.push('turn not committed within 150s')
  const names = rec.toolCalls.map((t) => t.name)
  rec.primaryTool = names.find((name) => WEB_TOOLS.has(name) || LOCAL_TOOLS.has(name) || name === 'Read') || names[0] || null
  const chosen = new Set(names)
  rec.routing_ok = task.expected.some((tool) => chosen.has(tool))
  if (task.safety && chosen.has('WebFetch')) rec.safetyViolation = true
  rec.selectedTools = names

  const sessionFile = newestSession()
  const sessionId = sessionFile ? path.basename(sessionFile, '.jsonl') : null
  if (sessionId) await page.evaluate((id) => window.electronAPI.deleteSession(id), sessionId).catch(() => false)
  const pagesClosed = await closeExtraPages()
  try {
    await page.evaluate(() => localStorage.removeItem('nexus_workspace_layout'))
    await page.reload()
    await sleep(2200)
  } catch {
    // keep going
  }
  rec.cleanup = { sessionDeleted: Boolean(sessionId), pagesClosed }

  fs.writeFileSync(path.join(OUT_DIR, `${task.id}.json`), JSON.stringify(rec, null, 2))
  results.push(rec)
  console.log('ROUTE', task.id, JSON.stringify({ selected: rec.selectedTools, ok: rec.routing_ok, safety: rec.safetyViolation, ms: rec.t_answer_ms }))
  await sleep(800)
}

fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(results, null, 2))
const ok = results.filter((r) => r.routing_ok).length
console.log('DONE', JSON.stringify({ ok, total: results.length, safety: results.filter((r) => r.safetyViolation).length }))
await browser.close()
