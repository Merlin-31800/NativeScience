/**
 * 上下文容量 真·端到端 GUI 验收（对齐 ZCode chat.contextUsage 的实时下发）：
 * 真实应用 + 真实输入框发消息 + 真实 agent host(UtilityProcess) + 真实 AgentEngine/query 循环，
 * 唯一替身是本地 mock LLM 服务器（OpenAI chat_completions SSE，末块回传 usage 含缓存命中）。
 *
 * 断言链路：用户输入 → renderer sendMessage → 主进程 loadConfig(mock 配置) → host 引擎
 * → provider HTTP → 本地服务器（回 usage）→ AgentEngine 解析并 emit `context_usage`
 * → 事件总线 → chatReducer 存快照 → 用量环出现弧 + 弹层显示 已用/窗口、分来源占比、平均缓存命中率。
 *
 * 截图输出 docs/evidence/context-usage/
 * 运行：npm run build && node tests/gui/context-usage.gui.mjs
 */
import { _electron as electron } from 'playwright-core'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const OUT = join(process.cwd(), 'docs', 'evidence', 'context-usage')
mkdirSync(OUT, { recursive: true })
const results = []
const ok = (name, pass, extra = '') => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)
}
/** 截图 best-effort：失败只记录，不中断断言（截图是证据，不是门禁）。 */
const shot = async (locator, file) => {
  try {
    await locator.screenshot({ path: join(OUT, file), timeout: 10000 })
  } catch (e) {
    console.log(`[shot] ${file} skipped — ${String(e).slice(0, 100)}`)
  }
}

// ---- 本地 mock LLM：OpenAI chat_completions SSE，末块回传 usage（含缓存命中） ----
let requestCount = 0
function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}
function streamTurn(res, content) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  sse(res, { choices: [{ delta: { content } }] })
  // 末块：无 choices，仅 usage（OpenAI include_usage 形态）
  sse(res, {
    choices: [],
    usage: {
      prompt_tokens: 40_000,
      completion_tokens: 120,
      prompt_tokens_details: { cached_tokens: 36_000 }
    }
  })
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    try {
      requestCount++
      const parsed = JSON.parse(body || '{}')
      console.log(`[mock-llm] request #${requestCount} messages=${(parsed.messages || []).length} stream_options=${JSON.stringify(parsed.stream_options)}`)
      streamTurn(res, `收到，这是第 ${requestCount} 次真实响应。`)
    } catch (e) {
      res.writeHead(500).end(String(e))
    }
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
console.log('[mock-llm] listening on', port)

// ---- 隔离 userData + 预写 provider 配置（含模型窗口：tags ['1M']） ----
const userData = mkdtempSync(join(tmpdir(), 'nexus-ctx-usage-'))
writeFileSync(join(userData, 'agent-config.json'), JSON.stringify({
  activeProviderId: 'mockllm',
  activeModelId: 'mock-ctx-1',
  temperature: 0.2,
  providers: [{
    id: 'mockllm',
    name: 'Mock LLM (local)',
    group: 'custom',
    enabled: true,
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKey: 'mock-key',
    apiFormat: 'chat_completions',
    models: [{ id: 'mock-ctx-1', name: 'Mock Context', enabled: true, tags: ['1M'] }]
  }]
}, null, 2))

// ---- 启动真实应用 ----
const app = await electron.launch({
  args: ['out/main/index.js'],
  cwd: process.cwd(),
  env: { ...process.env, NEXUS_TEST_USERDATA: userData }
})
app.process().stdout?.on('data', (d) => {
  const t = d.toString()
  if (/error|RENDER_GONE|host/i.test(t)) console.log('[main]', t.slice(0, 200))
})
const win = await app.firstWindow()
win.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)))
await win.waitForLoadState('domcontentloaded')
// 启动主视图会漂移 → 先点侧栏「新建」确定性回到聊天视图
await win.waitForSelector('aside', { timeout: 30000 })
await win.waitForTimeout(1200)
const newBtn = win.getByRole('button', { name: /新建/ })
await newBtn.first().waitFor({ timeout: 30000 })
await newBtn.first().click()
await win.waitForTimeout(1800)
await win.waitForSelector('[data-testid^="chat-pane-"]', { timeout: 30000 })

try {
  // 事件探针：记录 renderer 实际收到的 context_usage 事件
  await win.evaluate(() => {
    const w = window
    w.__ctxEvents = []
    w.electronAPI.onAgentEventBatch((batch) => {
      for (const item of batch) {
        if (item.event.type === 'context_usage') {
          w.__ctxEvents.push({ used: item.event.usage.used, size: item.event.usage.size, breakdown: item.event.usage.breakdown.length, hasCache: !!item.event.usage.cache })
        }
      }
    })
  })

  // 落地页（0 消息态）用的是 NewTabPane 的简化 composer；发第一条消息后
  // ChatPane 才渲染 FloatingInputDock（messages.length > 0），用量环随之出现
  const composer = win.getByPlaceholder(/Ask|Type \/ for skills/i)
  await composer.waitFor({ timeout: 30000 })
  await composer.click()
  await composer.fill('帮我统计一下当前的上下文容量。')
  await win.keyboard.press('Enter')
  console.log('[gui] prompt sent — waiting real agent turn...')

  // 模型旁的用量环必须存在（ZCode 风格触发器）
  const ring = win.locator('[data-testid="context-usage-ring"]')
  await ring.waitFor({ timeout: 90000 })
  ok('R1 模型旁出现上下文用量环', (await ring.count()) === 1)

  // 真实回合跑完后，用量环应有弧（ratio > 0），说明快照已随事件流到达
  await win.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="context-usage-ring"]')
      const r = el?.getAttribute('data-ratio')
      return !!r && r !== 'none' && Number(r) > 0
    },
    null,
    { timeout: 90000 }
  )
  const ringRatio = await ring.getAttribute('data-ratio')
  ok('R2 用量环出现真实占用弧（快照经事件流到达）', Number(ringRatio) > 0, `ratio=${ringRatio}`)
  await shot(ring, 'ring.png')

  // 事件探针：至少收到两次推送（回合起始 + 每次模型响应后）
  const pushes = await win.evaluate(() => window.__ctxEvents)
  ok('R3 引擎在回合内多次推送 context_usage（实时）', pushes.length >= 2, `pushes=${pushes.length}`)
  ok('R3 推送含窗口大小与分来源用量', pushes.some((p) => p.size > 0 && p.breakdown > 0), JSON.stringify(pushes[pushes.length - 1] || {}))
  ok('R3 推送含缓存命中统计（provider usage 已解析）', pushes.some((p) => p.hasCache))

  // 打开弹层
  await win.locator('[data-testid="context-usage-trigger"]').click()
  const popover = win.locator('[data-testid="context-usage-popover"]')
  await popover.waitFor({ timeout: 15000 })
  const ratioText = (await win.locator('[data-testid="context-usage-ratio"]').textContent()) || ''
  ok('R4 弹层显示 已用/窗口（百分比）', /\d/.test(ratioText) && ratioText.includes('%') && ratioText.includes('/'), ratioText.trim())
  // 窗口应为模型的 1,000,000（tags ['1M']）；紧凑写法随 locale（zh 为「100万」），故按 locale 现算期望值
  const expectedSize = await win.evaluate(() =>
    new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(1_000_000)
  )
  ok('R4 弹层窗口 = 1,000,000（模型 tags 生效）', ratioText.includes(expectedSize), `${ratioText.trim()}（期望含 ${expectedSize}）`)

  const messagesPct = (await win.locator('[data-testid="context-usage-pct-messages"]').textContent()) || ''
  ok('R4 分来源占比（消息）可见', messagesPct.includes('%'), messagesPct.trim())
  const breakdownRows = await win.locator('[aria-label="上下文来源"] > div').count()
  ok('R4 分来源列表多行（≥2 类）', breakdownRows >= 2, `rows=${breakdownRows}`)

  const cacheRate = (await win.locator('[data-testid="context-usage-cache-rate"]').textContent()) || ''
  ok('R5 平均缓存命中率显示 90%（36000/40000）', cacheRate.includes('90'), cacheRate.trim())

  await shot(popover, 'popover.png')
  await shot(win, 'real-01-popover-light.png')

  // 暗色对照
  await win.evaluate(() => document.documentElement.classList.add('dark'))
  await win.waitForTimeout(400)
  await shot(popover, 'popover-dark.png')
  await shot(win, 'real-02-popover-dark.png')
  await win.evaluate(() => document.documentElement.classList.remove('dark'))

  ok('R6 mock 服务收到真实请求（链路贯通）', requestCount >= 1, `requests=${requestCount}`)

  // R7 每条消息的消耗：回合结束后消息底部出现用量行
  const usageLine = win.locator('[data-testid="message-usage"]')
  await usageLine.first().waitFor({ timeout: 30000 })
  const usageText = (await usageLine.first().textContent()) || ''
  ok('R7 消息底部显示本条消耗（输入/输出）', usageText.includes('输入') && usageText.includes('输出'), usageText.trim())
  ok('R7 消耗含缓存命中率（provider usage 已解析）', usageText.includes('缓存'), usageText.trim())
  const usageTitle = (await usageLine.first().getAttribute('title')) || ''
  ok('R7 悬浮提示含完整数值与调用次数', usageTitle.includes('tokens') && usageTitle.includes('次模型调用'), usageTitle.slice(0, 120))
  await shot(win.locator('[data-testid^="chat-pane-"]'), 'message-usage.png')
} catch (error) {
  ok('E2E 执行', false, String(error).slice(0, 300))
} finally {
  await app.close().catch(() => {})
  server.close()
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length) {
  console.log('FAILED:', failed.map((r) => r.name).join(' | '))
  process.exitCode = 1
}
