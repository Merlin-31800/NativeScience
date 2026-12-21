/**
 * TodoWrite/TodoRead 对齐验收 GUI E2E(Playwright _electron 驱动打包产物,隔离 userData):
 *   A. 任务清单面板真实链路:主进程 webContents.send('agent:event-batch') → preload 批量通道
 *      → sessionEventBus → chatReducer → ChatPane 常驻 TodoCard
 *      A1 初版清单(1 完成/1 进行中/2 待办) → A2 进度推进 → A3 全部完成自动清空(面板消失)
 *   B. 附带:资料库真实 IPC(隔离库根):新建文件夹+重命名落盘 → 新建 Markdown → 打开应用内编辑器
 * 截图输出 docs/evidence/todo-e2e/*.png
 * 运行:node tests/gui/todocard.gui.mjs(需先 npm run build)
 */
import { _electron as electron } from 'playwright-core'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = join(process.cwd(), 'docs', 'evidence', 'todo-e2e')
mkdirSync(OUT, { recursive: true })
const results = []
const ok = (name, pass, extra = '') => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)
}

const userData = mkdtempSync(join(tmpdir(), 'nexus-todo-gui-'))
const app = await electron.launch({
  args: ['out/main/index.js'],
  cwd: process.cwd(),
  env: { ...process.env, NEXUS_TEST_USERDATA: userData }
})
app.process().stdout?.on('data', (d) => {
  const t = d.toString()
  if (/error|Error|RENDER_GONE/i.test(t)) console.log('[main]', t.slice(0, 200))
})
const win = await app.firstWindow()
win.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)))
win.on('console', (m) => { if (m.type() === 'error') console.log('[console]', m.text().slice(0, 160)) })
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('[data-testid="split-renderer"]', { timeout: 30000 })
await win.waitForSelector('[data-testid^="chat-pane-"]', { timeout: 30000 })
await win.waitForTimeout(1200)

// —— 会话 id 来自真实 DOM(chat-pane-<sessionId>) ——
const sessionId = (await win.locator('[data-testid^="chat-pane-"]').first().getAttribute('data-testid'))?.replace('chat-pane-', '')
console.log('sessionId =', sessionId)

// —— 事件注入:走真实 主进程→renderer 批量通道(与 TodoWrite 工具 emitAgentEvent 同一条管道) ——
let seq = 0
const sendBatch = async (events) => {
  await app.evaluate(({ BrowserWindow }, batch) => {
    const w = BrowserWindow.getAllWindows().find(x => !x.isDestroyed())
    w?.webContents.send('agent:event-batch', batch)
  }, events.map(event => ({ sessionId, seq: ++seq, event })))
  await win.waitForTimeout(400)
}

const TODO_V1 = [
  { content: 'Inspect codebase', status: 'completed', activeForm: 'Inspecting codebase' },
  { content: 'Implement TodoCard panel', status: 'in_progress', activeForm: 'Implementing TodoCard panel' },
  { content: 'Add unit tests', status: 'pending', activeForm: 'Adding unit tests' },
  { content: 'Update docs', status: 'pending', activeForm: 'Updating docs' },
]
const TODO_V2 = [
  { content: 'Inspect codebase', status: 'completed', activeForm: 'Inspecting codebase' },
  { content: 'Implement TodoCard panel', status: 'completed', activeForm: 'Implementing TodoCard panel' },
  { content: 'Add unit tests', status: 'in_progress', activeForm: 'Adding unit tests' },
  { content: 'Update docs', status: 'pending', activeForm: 'Updating docs' },
]

try {
  // 对话转录(真实 turn_snapshot 事件,让截图有上下文)
  const now = Date.now()
  await sendBatch([
    { type: 'turn_snapshot', runId: 'r1', message: { id: 'gui-u1', role: 'user', content: '帮我给应用加一个会话任务清单面板,对齐 Claude Code 的 TodoWrite 语义。', timestamp: now } },
    { type: 'turn_snapshot', runId: 'r1', message: { id: 'gui-a1', role: 'assistant', content: '好的。方案:工具层会话级内存存储 + todo_updated 事件 → chatReducer → ChatPane 常驻清单卡片。我先建任务清单跟踪进度:', timestamp: now + 1 } },
  ])

  // A1 初版清单
  await sendBatch([{ type: 'todo_updated', todos: TODO_V1 }])
  await win.waitForSelector('[data-testid="todo-card"]', { timeout: 5000 })
  ok('A1 清单面板出现(真实 IPC 事件链)', true)
  const inProg = win.locator('[data-testid="todo-item-1"]')
  ok('A1 in_progress 显示 activeForm', (await inProg.textContent())?.includes('Implementing TodoCard panel'), await inProg.textContent() ?? '')
  ok('A1 completed 划线置灰', (await win.locator('[data-testid="todo-item-0"]').getAttribute('data-status')) === 'completed')
  ok('A1 头部含 ✻ 与计时', /✻/.test((await win.locator('[data-testid="todo-card-header"]').textContent()) || '') && /^\d+m \d+s$/.test((await win.locator('[data-testid="todo-card-timer"]').textContent()) || ''))
  await win.screenshot({ path: join(OUT, '01-todo-panel-initial.png') })

  // A1b 暗色模式截图(与参考图同色系)
  await win.evaluate(() => document.documentElement.classList.add('dark'))
  await win.waitForTimeout(400)
  await win.screenshot({ path: join(OUT, '01b-todo-panel-dark.png') })
  await win.evaluate(() => document.documentElement.classList.remove('dark'))
  await win.waitForTimeout(300)

  // A2 进度推进(更多完成项)
  await sendBatch([{ type: 'todo_updated', todos: TODO_V2 }])
  await win.waitForTimeout(300)
  ok('A2 第二项转 completed 划线', (await win.locator('[data-testid="todo-item-1"]').getAttribute('data-status')) === 'completed')
  await win.screenshot({ path: join(OUT, '02-todo-panel-progress.png') })

  // A3 全部完成 → 自动清空 → 面板消失(cc allDone 语义)
  await sendBatch([{ type: 'todo_updated', todos: [] }])
  await win.waitForTimeout(600)
  ok('A3 全部完成自动清空后面板消失', (await win.locator('[data-testid="todo-card"]').count()) === 0)
  await win.screenshot({ path: join(OUT, '03-todo-panel-cleared.png') })

  // B 资料 library 真实 IPC(隔离库根)
  await win.locator('[data-testid="nav-library"]').click()
  await win.waitForSelector('[data-testid="library-view"]', { timeout: 10000 })
  await win.waitForSelector('[data-testid="library-new-folder"]', { timeout: 5000 })
  await win.locator('[data-testid="library-new-folder"]').click()
  await win.waitForSelector('[data-testid="library-rename-input"]', { timeout: 5000 })
  ok('B1 新建文件夹 → 自动进入重命名态', true)
  await win.screenshot({ path: join(OUT, '04-library-create-folder.png') })
  await win.locator('[data-testid="library-rename-input"]').press('Control+a')
  await win.keyboard.type('验收演示', { delay: 30 })
  await win.keyboard.press('Enter')
  await win.waitForSelector('[data-testid="library-entry-验收演示"]', { timeout: 5000 })
  ok('B1 重命名落盘', true)

  await win.locator('[data-testid="library-new-md"]').click()
  await win.waitForSelector('[data-testid="library-entry-未命名文档.md"]', { timeout: 5000 })
  await win.locator('[data-testid="library-entry-未命名文档.md"]').dblclick()
  await win.waitForSelector('[data-testid="library-editor-textarea"]', { timeout: 5000 })
  const mdContent = await win.locator('[data-testid="library-editor-textarea"]').inputValue()
  ok('B2 新建 Markdown → 应用内编辑器带 # 模板', mdContent.includes('# 未命名文档'), mdContent.slice(0, 30))
  await win.screenshot({ path: join(OUT, '05-library-md-editor.png') })
} catch (e) {
  ok('GUI E2E 异常', false, String(e).slice(0, 300))
  await win.screenshot({ path: join(OUT, '99-failure.png') }).catch(() => {})
}

const failed = results.filter(r => !r.pass).length
console.log(`\n${failed === 0 ? 'ALL PASS' : failed + ' FAILED'}  (${results.filter(r => r.pass).length}/${results.length})`)
await app.close()
rmSync(userData, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
