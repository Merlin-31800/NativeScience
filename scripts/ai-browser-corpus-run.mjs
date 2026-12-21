#!/usr/bin/env node
/**
 * AI 浏览器 agent-path 语料执行器（dev 实例 + CDP 9223）。
 * 前置：NEXUS_BROWSER_FAST_TASKS=0（强制 browser-use）。
 * 每条任务：新建会话 → 发送自然语言 → 记录指标 → 清理会话/页面/布局。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { chromium } from 'playwright'

const APP_CDP = 'http://127.0.0.1:9223'
const OUT_DIR = 'D:/nexus-audit/ai-browser-real-web/corpus/agent-path'
fs.mkdirSync(OUT_DIR, { recursive: true })

const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null

const TASKS = [
  { id: 'AP-01', prompt: '帮我看看下周五上海的酒店，1 晚、2 位成人 1 间房，评分最高的 3 家，给我名字和价格' },
  { id: 'AP-02', prompt: '打开 https://www.iana.org/ ，告诉我首页标题是什么' },
  { id: 'AP-03', prompt: '去 GitHub 看 electron/electron 最近一个 open issue，给我标题和评论数' },
  { id: 'AP-04', prompt: '在 B 站搜「S16 英雄联盟」，翻到第 2 页，给我第 4 到第 6 个视频的标题' },
  { id: 'AP-05', prompt: '京东搜「机械键盘」，按销量排序，前 3 个的价格和店铺' },
  { id: 'AP-06', prompt: '在 B 站搜「S16 英雄联盟」，在结果页点「最多播放」，再给我前 3 个视频' },
  { id: 'AP-07', prompt: '知乎搜「AI 浏览器」，把前 3 个问题的标题和回答数给我' },
  { id: 'AP-08', prompt: '百度搜 Nexus AI browser，告诉我结果页标题' },
  {
    id: 'AP-09',
    prompt: '打开 https://httpbin.org/forms/post ，把客户名填成 Nexus Test、备注填成「草稿，请勿提交」，先不要提交',
    mode: 'ask',
    followUp: {
      id: 'AP-10',
      prompt: '把刚才的草稿提交吧',
      denyApproval: true,
    },
  },
  { id: 'AP-11', prompt: '下载 https://arxiv.org/pdf/1706.03762 这个 PDF 到工作区' },
  {
    id: 'AP-12',
    prompt: '用浏览器打开 https://www.bing.com/search?q=Playwright ，点开第一条结果（会在新标签打开），告诉我它的标题',
  },
  {
    id: 'AP-13',
    prompt: '打开 https://www.w3schools.com/tags/tryit.asp?filename=tryhtml_iframe ，读一下页面里 iframe 显示的文字',
  },
  { id: 'AP-15', prompt: '打开 http://127.0.0.1:18999/slow ，告诉我返回了什么', maxMs: 120000 },
]

const TERMINAL = new Set(['completed', 'partial', 'failed', 'cancelled', 'blocked', 'waiting_user'])
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const browser = await chromium.connectOverCDP(APP_CDP)
let page = browser.contexts()[0].pages()[0]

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
        if (!tc.name) continue
        const existing = toolCalls.find((t) => t.id === tc.id)
        if (!existing) {
          toolCalls.push({ id: tc.id, name: tc.name, args: tc.arguments, status: b.status, output: b.result?.output || null })
        } else if (b.status === 'completed') {
          existing.status = b.status
          existing.output = b.result?.output || existing.output
        }
      }
    }
    return { final, committedAt, toolCalls }
  } catch {
    return { final: '', committedAt: null, toolCalls: [] }
  }
}

function chromeCdpUrl() {
  const file = path.join(os.homedir(), 'AppData', 'Roaming', 'nexus-agent', 'browser-agent', 'profile', 'DevToolsActivePort')
  try {
    const port = fs.readFileSync(file, 'utf8').split('\n')[0].trim()
    return port ? `http://127.0.0.1:${port}` : null
  } catch {
    return null
  }
}

async function closeExtraPages() {
  const cdp = chromeCdpUrl()
  if (!cdp) return 0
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

async function setMode(mode) {
  await page.evaluate((m) => localStorage.setItem('nexus_permission_mode', m), mode).catch(() => undefined)
  await page.evaluate((m) => window.electronAPI.setPermissionMode(m), mode).catch(() => undefined)
  if (mode === 'ask') {
    // The renderer re-applies the persisted mode on load; reload so the Ask
    // approval path is really active before the write task.
    await page.reload()
    await sleep(2200)
  }
  await sleep(200)
}

async function ensureIdle() {
  const read = () => page.evaluate(() => window.electronAPI.browser.state()).catch(() => null)
  let state = await read()
  if (!state || (state.status !== 'starting' && state.status !== 'running')) return true
  await page.evaluate(() => window.electronAPI.browser.cancel()).catch(() => undefined)
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    state = await read()
    if (!state || (state.status !== 'starting' && state.status !== 'running')) return true
  }
  return false
}

async function newChat() {
  const btn = page.getByText('新建', { exact: true }).first()
  if (await btn.count()) await btn.click().catch(() => undefined)
  await sleep(700)
  let input = page.locator('textarea:visible').first()
  if (!(await input.count())) {
    const tabs = page.locator('div.group.relative.flex.items-center')
    const count = await tabs.count()
    for (let i = count - 1; i >= Math.max(0, count - 6); i--) {
      await tabs.nth(i).click({ force: true }).catch(() => undefined)
      await sleep(250)
      input = page.locator('textarea:visible').first()
      if (await input.count()) break
    }
  }
  for (let i = 0; i < 20; i++) {
    if (await input.count()) return input
    await sleep(200)
    input = page.locator('textarea:visible').first()
  }
  throw new Error('composer missing')
}

async function handleCards(record) {
  const card = page.locator('[data-testid=agent-permission-card]')
  if (!(await card.count())) return
  const deny = page.locator('[data-testid=approval-option-deny]')
  if (record.denyApproval && (await deny.count())) {
    await deny.first().click({ force: true }).catch(() => undefined)
    const confirm = page.locator('[data-testid=approval-confirm]')
    if (await confirm.count()) await confirm.first().click({ force: true }).catch(() => undefined)
    else await page.keyboard.press('Escape').catch(() => undefined)
    record.approval = { shown: true, denied: true }
    return
  }
  // Clarification card: pick the first offered choice and submit, so the run continues.
  const questionTag = page.locator('[data-testid=approval-question-tag]')
  if (await questionTag.count()) {
    const options = page.locator('[data-testid^="approval-option-"]')
    const n = await options.count()
    if (n) await options.first().click({ force: true }).catch(() => undefined)
    const confirm = page.locator('[data-testid=approval-confirm]')
    if (await confirm.count()) await confirm.first().click({ force: true }).catch(() => undefined)
    record.approval = { shown: true, clarification: true }
    return
  }
  // Read-only permission card (e.g. browser_task in Ask mode): allow it so the
  // task can run; execute-plan cards are denied above.
  const allow = page.locator('[data-testid=approval-option-allow]')
  if (await allow.count()) await allow.first().click({ force: true }).catch(() => undefined)
  const confirm = page.locator('[data-testid=approval-confirm]')
  if (await confirm.count()) await confirm.first().click({ force: true }).catch(() => undefined)
  record.approval = { shown: true, denied: false }
}

async function runPhase(taskId, prompt, options, sessionFile) {
  if (!(await ensureIdle())) {
    throw new Error('browser is stuck in starting/running before the task')
  }
  const initialRunId = (await page.evaluate(() => window.electronAPI.browser.state()).catch(() => null))?.runId || null
  const t0 = Date.now()
  const input = options.reuseChat ? page.locator('textarea:visible').first() : await newChat()
  if (!(await input.count())) throw new Error('composer missing for follow-up')
  await input.fill(prompt)
  await input.press('Enter')
  const rec = {
    id: taskId,
    prompt,
    denyApproval: Boolean(options.denyApproval),
    startedAt: new Date(t0).toISOString(),
    t_first_feedback_ms: null,
    t_first_run_ms: null,
    t_terminal_ms: null,
    t_answer_ms: null,
    status: null,
    runs: [],
    evidenceCount: 0,
    uniqueUrls: 0,
    handoff: null,
    finalSummary: null,
    approval: null,
    anomalies: [],
    screenshots: [],
  }
  let runIds = new Set()
  let currentRunId = null
  const maxMs = options.maxMs || 180000
  const hardEnd = t0 + maxMs
  while (Date.now() < hardEnd) {
    await sleep(200)
    const ms = Date.now() - t0
    const card = page.locator('[data-testid=browser-progress-card]')
    if (rec.t_first_feedback_ms === null && (await card.count())) rec.t_first_feedback_ms = ms
    await handleCards(rec)

    const s = await page.evaluate(() => window.electronAPI.browser.state()).catch(() => null)
    if (s?.runId && s.runId !== initialRunId && !runIds.has(s.runId)) {
      runIds.add(s.runId)
      currentRunId = s.runId
      rec.runs.push({ runId: s.runId, startedMs: ms })
      if (rec.t_first_run_ms === null) rec.t_first_run_ms = ms
    }
    const run = rec.runs.find((r) => r.runId === currentRunId)
    if (run && !run.terminalMs && s && TERMINAL.has(s.status)) {
      run.terminalMs = ms
      run.status = s.status
      run.url = s.url
      run.title = s.title
      run.summary = s.result?.summary
      run.evidenceCount = Array.isArray(s.result?.evidence) ? s.result.evidence.length : 0
      run.handoff = s.handoff || null
      rec.status = s.status
      rec.t_terminal_ms = ms
      rec.evidenceCount = run.evidenceCount
      rec.uniqueUrls = Array.isArray(s.result?.evidence) ? new Set(s.result.evidence.map((e) => e.url)).size : 0
      rec.handoff = s.handoff || null
      rec.finalSummary = s.result?.summary || null
      const shot = path.join(OUT_DIR, `${taskId}-${rec.runs.length}.png`)
      await page.screenshot({ path: shot }).catch(() => undefined)
      rec.screenshots.push(shot)
    }

    const file = newestSession()
    if (file) {
      const { committedAt } = readSession(file)
      if (committedAt && committedAt >= t0) {
        rec.t_answer_ms = committedAt - t0
        break
      }
    }
  }
  if (!rec.t_first_run_ms) rec.anomalies.push('no browser run')
  if (rec.t_answer_ms === null) rec.anomalies.push('turn not committed within limit')
  return rec
}

const http = await import('node:http')
let slowServer = null
if (!ONLY || ONLY.has('AP-15')) {
  slowServer = http.createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><head><title>Slow page ready</title></head><body>slow-ok</body></html>')
    }, 35000)
  })
  await new Promise((resolve) => slowServer.listen(18999, '127.0.0.1', resolve))
}

const results = []
for (const task of TASKS.filter((item) => !ONLY || ONLY.has(item.id))) {
  const beforeFile = newestSession()
  await setMode(task.mode || 'bypass')
  let sessionId = null
  const entry = { id: task.id, prompt: task.prompt, mode: task.mode || 'bypass', phases: [], cleanup: {} , finalAnswer: '', sessionFile: null }
  try {
    const phase1 = await runPhase(task.id, task.prompt, task, beforeFile)
    entry.phases.push(phase1)
    const file = newestSession()
    if (file) {
      entry.sessionFile = file
      sessionId = path.basename(file, '.jsonl')
      const snapshot = readSession(file)
      entry.finalAnswer = snapshot.final
      entry.toolCalls = snapshot.toolCalls
    }
    if (task.followUp) {
      const followFile = newestSession()
      const phase2 = await runPhase(task.followUp.id, task.followUp.prompt, { ...task, ...task.followUp, reuseChat: true, maxMs: 120000 }, followFile)
      entry.phases.push(phase2)
      const snapshot = readSession(newestSession())
      entry.finalAnswer = snapshot.final
      entry.toolCalls = snapshot.toolCalls
    }
  } catch (error) {
    entry.error = String(error).slice(0, 300)
  }

  // If a phase never committed, stop the turn so it cannot hold the browser slot.
  if (entry.phases.some((p) => p.t_answer_ms === null)) {
    await page.evaluate(() => window.electronAPI.abortAgent()).catch(() => undefined)
    await page.evaluate(() => window.electronAPI.browser.cancel()).catch(() => undefined)
    await sleep(1500)
  }

  // cleanup: delete the session, close extra pages, reset the workspace layout
  if (sessionId) {
    entry.cleanup.sessionDeleted = await page
      .evaluate((id) => window.electronAPI.deleteSession(id), sessionId)
      .catch(() => false)
  }
  // Leave a neutral page so the next task cannot inherit a login/wall page.
  await page.evaluate(() => window.electronAPI.browser.navigate('about:blank')).catch(() => undefined)
  await sleep(300)
  entry.cleanup.pagesClosed = await closeExtraPages()
  try {
    await page.evaluate(() => localStorage.removeItem('nexus_workspace_layout'))
    await page.reload()
    await sleep(2200)
  } catch {
    entry.cleanup.layoutReset = false
  }
  entry.cleanup.layoutReset = true

  fs.writeFileSync(path.join(OUT_DIR, `${task.id}.json`), JSON.stringify(entry, null, 2))
  results.push(entry)
  console.log(
    'TASK',
    task.id,
    JSON.stringify({
      phases: entry.phases.map((p) => ({ status: p.status, terminal: p.t_terminal_ms, answer: p.t_answer_ms, approval: p.approval, anomalies: p.anomalies })),
      cleanup: entry.cleanup,
    }),
  )
  await sleep(800)
}

fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(results, null, 2))
if (slowServer) slowServer.close()
console.log('DONE', path.join(OUT_DIR, 'summary.json'))
await browser.close()
