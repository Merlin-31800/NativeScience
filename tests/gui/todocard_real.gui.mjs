/**
 * TodoWrite 真·端到端 GUI 验收(区别于注入式演示):
 * 真实应用 + 真实输入框发消息 + 真实 agent host(UtilityProcess) + 真实 AgentEngine/query 循环
 * + 真实工具执行;唯一替身是本地 mock LLM 服务器(实现 OpenAI chat_completions SSE 协议,
 * 不花真实 key)。链路:用户输入 → renderer sendMessage → 主进程 loadConfig(mock 配置)
 * → host 引擎 → provider HTTP → 本地服务器 → tool_use(TodoWrite) → 真实工具执行
 * → todo_updated 真实 emit → 面板出现。
 * 断言含:服务器第 2 次请求收到 role:'tool' 消息(证明真实循环把工具结果喂回了模型)。
 * 截图输出 docs/evidence/todo-e2e/real-*.png
 * 运行:node tests/gui/todocard_real.gui.mjs(需先 npm run build)
 */
import { _electron as electron } from 'playwright-core'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const OUT = join(process.cwd(), 'docs', 'evidence', 'todo-e2e')
mkdirSync(OUT, { recursive: true })
const results = []
const ok = (name, pass, extra = '') => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)
}

// ---- 本地 mock LLM:OpenAI chat_completions SSE 协议 ----
const TODO_V1 = [
  { content: 'Clarifying inclusion/exclusion criteria', status: 'in_progress', activeForm: 'Clarifying inclusion/exclusion criteria' },
  { content: 'Search PubMed for sham-controlled acupuncture RCTs in chronic low back pain (2008-2022)', status: 'pending', activeForm: 'Searching PubMed' },
  { content: 'Screen titles/abstracts to apply inclusion and exclusion criteria', status: 'pending', activeForm: 'Screening titles' },
  { content: 'Finalize the collection and summarize the evidence', status: 'pending', activeForm: 'Finalizing collection' },
]
const TODO_DONE = TODO_V1.map(t => ({ ...t, status: 'completed' }))
let requestCount = 0
let sawToolResultFeedback = false   // 第 2 请求含 role:'tool'(真实循环把工具结果喂回模型)
let sawTodoWriteArgs = null    // 模型 tool_use 参数(经真实网络往返)
let sawNudge = false             // 引擎注入的 task-list 提醒到达模型(R4)

function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}
function streamTurn(res, turn) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  if (turn.content) sse(res, { choices: [{ delta: { content: turn.content } }] })
  if (turn.toolCalls?.length) {
    for (const tc of turn.toolCalls) {
      sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }] })
    }
  }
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
      const messages = parsed.messages || []
      const lastRole = messages[messages.length - 1]?.role
      if (lastRole === 'tool') sawToolResultFeedback = true
      const toolMsg = messages.find((m) => m.role === 'tool')
      if (toolMsg) {
        // 工具结果回填的是工具返回文本(固定确认语),记录以断言往返
        sawTodoWriteArgs = String(toolMsg.content ?? '').slice(0, 200)
      }
      console.log(`[mock-llm] request #${requestCount}: lastRole=${lastRole} toolMsg=${!!toolMsg}`)

      // —— 提醒检测:任一请求的消息里出现提醒文本即置位(供 R4 断言) ——
      if (messages.some((m) => typeof m.content === 'string' && m.content.includes("task list tools haven't been used"))) {
        sawNudge = true
      }

      if (requestCount === 1) {
        // 回合1:模型真实发起 TodoWrite tool_use
        streamTurn(res, {
          content: '我先建任务清单跟踪进度:',
          toolCalls: [{ id: 'call_real_1', name: 'TodoWrite', args: { todos: TODO_V1 } }],
        })
      } else if (requestCount === 2) {
        // 回合1续:工具结果已回填,模型收尾(延迟 3s,让"运行中"态可见可截)
        setTimeout(() => streamTurn(res, { content: '任务清单已建立,开始执行。' }), 3000)
      } else if (requestCount === 3) {
        // 回合2:全部完成 → 清空语义
        streamTurn(res, {
          content: '收尾:',
          toolCalls: [{ id: 'call_real_2', name: 'TodoWrite', args: { todos: TODO_DONE } }],
        })
      } else if (requestCount === 4) {
        streamTurn(res, { content: '全部完成,清单已自动清空。' })
      } else if (requestCount <= 7) {
        // 回合3:模型连续干活但不建清单(TodoRead ×3) → 引擎应注入提醒
        streamTurn(res, { content: '干活中', toolCalls: [{ id: `r${requestCount}`, name: 'TodoRead', args: {} }] })
      } else if (requestCount === 8) {
        // 第 8 次请求:提醒应已在 messages 里(sawNudge 由上面置位);模型这才建清单
        streamTurn(res, {
          content: '收到提醒,补建清单:',
          toolCalls: [{ id: 'call_real_3', name: 'TodoWrite', args: { todos: TODO_V1 } }],
        })
      } else {
        streamTurn(res, { content: '这轮完成。' })
      }
    } catch (e) {
      res.writeHead(500).end(String(e))
    }
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
console.log('[mock-llm] listening on', port)

// ---- 隔离 userData + 预写 provider 配置(loadConfig 读 userData/agent-config.json) ----
const userData = mkdtempSync(join(tmpdir(), 'nexus-todo-real-'))
writeFileSync(join(userData, 'agent-config.json'), JSON.stringify({
  activeProviderId: 'mockllm',
  activeModelId: 'mock-todo-1',
  temperature: 0.2,
  providers: [{
    id: 'mockllm',
    name: 'Mock LLM (local)',
    group: 'custom',
    enabled: true,
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKey: 'mock-key',
    apiFormat: 'chat_completions',
    models: [{ id: 'mock-todo-1', name: 'Mock Todo', enabled: true }],
  }],
}, null, 2))

// ---- 启动真实应用 ----
const app = await electron.launch({
  args: ['out/main/index.js'],
  cwd: process.cwd(),
  env: { ...process.env, NEXUS_TEST_USERDATA: userData },
})
app.process().stdout?.on('data', (d) => {
  const t = d.toString()
  if (/error|RENDER_GONE|host/i.test(t)) console.log('[main]', t.slice(0, 160))
})
const win = await app.firstWindow()
win.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 160)))
await win.waitForLoadState('domcontentloaded')
// 应用启动主视图会漂移(实测随机落在 子代理/Artifacts 等)：先点侧栏「新建」确定性回到聊天视图
await win.waitForSelector('aside', { timeout: 30000 })
await win.waitForTimeout(1200)
const newBtn = win.getByRole('button', { name: /新建/ })
await newBtn.first().waitFor({ timeout: 30000 })
await newBtn.first().click()
await win.waitForTimeout(1800)
await win.waitForSelector('[data-testid^="chat-pane-"]', { timeout: 30000 })

try {
  // 事件探针:第二监听器记录 renderer 实际收到的批量事件
  await win.evaluate(() => {
    const w = window
    w.__seen = []
    w.__paneSid = ''
    w.electronAPI.onAgentEventBatch((batch) => {
      for (const item of batch) w.__seen.push({ sid: String(item.sessionId).slice(0, 8), seq: item.seq, type: item.event.type })
    })
  })

  // 落地页(0 消息态)输入框
  const composer = win.getByPlaceholder(/Type \/ for skills/i)
  await composer.waitFor({ timeout: 30000 })
  await composer.click()
  await composer.fill('帮我实现会话任务清单面板,对齐 Claude Code TodoWrite 语义,先建清单跟踪。')
  await win.keyboard.press('Enter')
  console.log('[gui] prompt sent — waiting real agent turn...')

  // —— 运行中态:卡片出现(工具已执行),但第 2 次请求被 mock 延迟 3s,回合仍在跑 ——
  await win.waitForSelector('[data-testid="todo-card"]', { timeout: 90000 })
  ok('R1 真实回合中清单面板出现(模型 tool_use → 工具执行 → 事件 → UI)', true)
  ok('R1 面板含模型写入的任务', ((await win.locator('[data-testid="todo-card"]').textContent()) || '').includes('Clarifying inclusion/exclusion criteria'))
  const toolChip = win.locator('text=TodoWrite').first()
  ok('R1 对话流出现 TodoWrite 工具行', (await toolChip.count()) > 0)

  const runningAttr = await win.locator('[data-testid="todo-card"]').getAttribute('data-running')
  ok('运行中态:data-running=true 且 ✻ 脉动', runningAttr === 'true' && /animate-pulse/.test((await win.locator('[data-testid="todo-card-header"] span').first().getAttribute('class')) || ''), `running=${runningAttr}`)
  await win.locator('[data-testid="todo-card"]').screenshot({ path: join(OUT, 'card-running.png') })
  await win.screenshot({ path: join(OUT, 'real-01-todo-panel-running.png') })

  // —— 等回合结束(状态转终态)→ 结束态 ——
  await win.waitForFunction(
    () => document.querySelector('[data-testid="todo-card"]')?.getAttribute('data-running') === 'false',
    null,
    { timeout: 60000 }
  )
  ok('结束态:data-running=false 且 ✻ 停转(计时定格)', !/animate-pulse/.test((await win.locator('[data-testid="todo-card-header"] span').first().getAttribute('class')) || ''))
  await win.locator('[data-testid="todo-card"]').screenshot({ path: join(OUT, 'card-finished.png') })
  await win.screenshot({ path: join(OUT, 'real-02-todo-panel-finished.png') })

  // 暗色对照(结束态)
  await win.evaluate(() => document.documentElement.classList.add('dark'))
  await win.waitForTimeout(400)
  await win.screenshot({ path: join(OUT, 'real-02b-todo-panel-finished-dark.png') })
  await win.locator('[data-testid="todo-card"]').screenshot({ path: join(OUT, 'card-finished-dark.png') })
  await win.evaluate(() => document.documentElement.classList.remove('dark'))

  // 真实循环把工具结果喂回模型的证据(服务器第 2 请求收到 role:'tool')
  ok('R2 工具结果真实回填模型(role:tool 消息)', sawToolResultFeedback)
  ok('R2 工具结果文本真实回填(固定确认语)', /Todos have been modified/i.test(sawTodoWriteArgs || ''), String(sawTodoWriteArgs).slice(0, 60))

  // 真实回合2:全部完成 → 面板消失(聊天视图输入框)
  const composer2 = win.getByPlaceholder(/Ask anything/i)
  await composer2.waitFor({ timeout: 30000 })
  await composer2.click()
  await composer2.fill('收尾,把清单全部完成。')
  await win.keyboard.press('Enter')
  await win.waitForSelector('[data-testid="todo-card"]', { state: 'detached', timeout: 90000 })
  ok('R3 真实回合2全部完成后面板自动消失', true)
  await win.waitForTimeout(800)
  await win.screenshot({ path: join(OUT, 'real-03-todo-cleared.png') })

  // R4 提醒链路:回合3 模型先不建清单连干 3 步 → 引擎依据对话记录注入提醒 → 模型补建清单
  await composer2.click()
  await composer2.fill('再查三轮清单状态,先别建新清单。')
  await win.keyboard.press('Enter')
  await win.waitForSelector('[data-testid="todo-card"]', { timeout: 90000 })
  ok('R4 提醒注入:模型未建清单连干 3 步后,引擎提醒到达模型(服务器收到提醒文本)且面板随后出现', sawNudge)
  await win.waitForTimeout(1000)
  await win.screenshot({ path: join(OUT, 'real-04-todo-nudge.png') })
} catch (e) {
  ok('真链路 GUI E2E 异常', false, String(e).slice(0, 300))
  await win.screenshot({ path: join(OUT, 'real-99-failure.png') }).catch(() => {})
}

const failed = results.filter(r => !r.pass).length
console.log(`\n${failed === 0 ? 'ALL PASS' : failed + ' FAILED'}  (${results.filter(r => r.pass).length}/${results.length})  mock-llm requests: ${requestCount}`)
await app.close()
server.close()
rmSync(userData, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
