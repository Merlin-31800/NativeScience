/**
 * 侧栏导航「自主装卸」+ Word 文档全幅主视图 实机 GUI E2E(Playwright _electron 驱动打包后的应用)。
 * 场景:
 *   N1 默认六条目(含 Word 文档)
 *   N2 点击「Word 文档」→ 全幅工作台视图出现,单例编辑器宿主搬入容器并完成渲染
 *   N3 工具条「返回」→ 回到 workspace(split-renderer 恢复)
 *   N4 铅笔装卸面板:取消 Artifacts → 条目消失
 *   N5 重载后可见集合按 localStorage 恢复(Artifacts 仍被卸掉)
 *   N6 功能目录(终端/模型设置/记忆):默认不上栏,装上后终端开抽屉、记忆深链设置分区
 * 运行:node tests/gui/wordnav.gui.mjs(需先 npm run build)
 */
import { _electron as electron } from 'playwright-core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const results = []
const ok = (name, pass, extra = '') => {
  results.push({ name, pass, extra })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)
}

const userData = mkdtempSync(join(tmpdir(), 'nexus-wordnav-'))
const app = await electron.launch({
  args: ['out/main/index.js'],
  cwd: process.cwd(),
  env: { ...process.env, NEXUS_TEST_USERDATA: userData }
})
app.process().on('exit', (code) => console.log(`[electron exit code=${code}]`))
app.process().stderr?.on('data', (d) => {
  const t = d.toString()
  if (/CRITICAL|Uncaught/i.test(t)) console.log('[stderr]', t.slice(0, 200))
})
const win = await app.firstWindow()
win.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)))
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('[data-testid="split-renderer"]', { timeout: 30000 })
await win.waitForTimeout(800)

try {
  // N1 默认六条目
  const ALL = ['projects', 'artifacts', 'scheduled', 'subagents', 'word', 'customize']
  for (const id of ALL) {
    const visible = await win.locator(`[data-testid="nav-${id}"]`).count()
    ok(`N1 默认条目 nav-${id} 可见`, visible === 1, `count=${visible}`)
  }

  // N2 点击 Word 文档 → 全幅视图 + 单例宿主搬入并渲染出内容
  await win.click('[data-testid="nav-word"]')
  await win.waitForSelector('[data-testid="word-workbench-view"]', { timeout: 10000 })
  ok('N2 word 主视图出现', true)
  await win.waitForSelector('[data-word-container="workbench"] [data-word-host="singleton"]', { timeout: 10000 })
  ok('N2 单例编辑器宿主已搬入视图容器', true)
  const editorMounted = await win
    .locator('[data-word-container="workbench"] [data-word-host="singleton"] > *')
    .count()
  ok('N2 编辑器完成渲染(宿主内有内容)', editorMounted > 0, `children=${editorMounted}`)
  const backVisible = await win.locator('[data-testid="word-workbench-back"]').count()
  ok('N2 工具条(返回/新建/打开)存在', (await win.locator('[data-testid="word-workbench-new-file"]').count()) === 1 && backVisible === 1)

  // N3 返回 → workspace 恢复
  await win.click('[data-testid="word-workbench-back"]')
  await win.waitForSelector('[data-testid="split-renderer"]', { timeout: 10000 })
  const wordGone = await win.locator('[data-testid="word-workbench-view"]').count()
  ok('N3 返回后 workspace 恢复、word 视图卸载', wordGone === 0)

  // N4 装卸面板:取消 Artifacts
  await win.click('[data-testid="nav-customize-trigger"]')
  await win.waitForSelector('[data-testid="nav-customize-menu"]', { timeout: 5000 })
  ok('N4 装卸面板打开', true)
  await win.click('[data-testid="nav-toggle-artifacts"]')
  await win.waitForTimeout(300)
  const artifactsCount = await win.locator('[data-testid="nav-artifacts"]').count()
  ok('N4 Artifacts 条目已卸掉', artifactsCount === 0, `count=${artifactsCount}`)
  const stored = await win.evaluate(() => localStorage.getItem('nexus_sidebar_nav_visible'))
  ok('N4 可见集合已持久化', !!stored && !stored.includes('artifacts'), stored ?? '')

  // N5 重载后恢复
  await win.reload()
  await win.waitForLoadState('domcontentloaded')
  await win.waitForSelector('[data-testid="nav-word"]', { timeout: 30000 })
  await win.waitForTimeout(500)
  const artifactsAfter = await win.locator('[data-testid="nav-artifacts"]').count()
  const wordAfter = await win.locator('[data-testid="nav-word"]').count()
  ok('N5 重载后 Artifacts 仍被卸掉', artifactsAfter === 0)
  ok('N5 重载后 Word 文档入口仍在', wordAfter === 1)

  // 再进入一次 word 视图,确认装卸操作没破坏主视图
  await win.click('[data-testid="nav-word"]')
  const again = await win.waitForSelector('[data-testid="word-workbench-view"]', { timeout: 10000 }).then(() => true).catch(() => false)
  ok('N5 装卸后 word 主视图仍可进入', again)

  // N6 功能目录:终端/模型设置/记忆 默认不上栏;装上后终端开抽屉、记忆深链设置分区
  await win.keyboard.press('Escape')
  await win.click('[data-testid="nav-customize-trigger"]')
  await win.waitForSelector('[data-testid="nav-customize-menu"]', { timeout: 5000 })
  for (const id of ['terminal', 'modelSettings', 'memory']) {
    const c = await win.locator(`[data-testid="nav-toggle-${id}"]`).count()
    ok(`N6 功能目录含 ${id}`, c === 1, `count=${c}`)
  }
  await win.click('[data-testid="nav-toggle-terminal"]')
  await win.click('[data-testid="nav-toggle-memory"]')
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)

  await win.click('[data-testid="nav-terminal"]')
  const termOpen = await win
    .waitForSelector('[data-testid="terminal-drawer"]', { timeout: 5000 })
    .then(() => true)
    .catch(() => false)
  ok('N6 终端入口打开底部终端抽屉', termOpen)

  await win.click('[data-testid="nav-memory"]')
  const memOpen = await win
    .waitForSelector('text=查看与编辑项目记忆', { timeout: 8000 })
    .then(() => true)
    .catch(() => false)
  ok('N6 记忆管理深链打开设置 memory 分区', memOpen)
  await win.keyboard.press('Escape')
} finally {
  const failed = results.filter((r) => !r.pass)
  console.log(`\n== 结果: ${results.length - failed.length}/${results.length} PASS ==`)
  await app.close().catch(() => {})
  try { rmSync(userData, { recursive: true, force: true }) } catch {}
  process.exit(failed.length > 0 ? 1 : 0)
}
