/**
 * E2E 启动助手：临时 userData + 临时工作区 + Mock LLM 配置 → electron.launch。
 * 复用应用既有测试接缝 NEXUS_TEST_USERDATA（src/main/index.ts:26），workspaceRoot
 * 取进程 cwd（src/main/index.ts:52），因此 cwd 指向临时工作区即可隔离真实数据。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { startMockLLM, type MockLLM, type MockRoute } from './mock-llm-server'

export interface LaunchedApp {
  app: ElectronApplication
  win: Page
  mock: MockLLM
  userDataDir: string
  workspaceDir: string
  logFile: string
  /** 在聊天输入框输入任务并回车发送 */
  sendPrompt(text: string): Promise<void>
  cleanup(): Promise<void>
}

export const MARKER_ALPHA = 'ALPHA-MARKER-9137'
export const MARKER_BETA = 'BETA-MARKER-9138'

export async function launchNexus(opts: {
  routes: MockRoute[]
  titleForLog: string
  env?: Record<string, string>
  prepare?: (workspaceDir: string, userDataDir: string) => void | Promise<void>
}): Promise<LaunchedApp> {
  const userDataDir = mkdtempSync(join(tmpdir(), 'nexus-e2e-ud-'))
  const workspaceDir = mkdtempSync(join(tmpdir(), 'nexus-e2e-ws-'))
  // 预埋真实文件：子代理工具调用的铁证 = 工具结果（真实 FS 列目录输出）回流到
  // 子代理的下一次 LLM 请求，且最终摘要出现在前端
  writeFileSync(join(workspaceDir, 'alpha-e2e.txt'), `${MARKER_ALPHA}\n`, 'utf-8')
  writeFileSync(join(workspaceDir, 'beta-e2e.txt'), `${MARKER_BETA}\n`, 'utf-8')
  mkdirSync(join(workspaceDir, 'notes'))
  writeFileSync(join(workspaceDir, 'notes', 'readme.md'), '# notes\n', 'utf-8')

  const mock = await startMockLLM()
  mock.setRoutes(opts.routes)

  // agent-config.json：schema 与 loadConfig()/ProviderFactory 兼容（apiFormat chat_completions）
  writeFileSync(
    join(userDataDir, 'agent-config.json'),
    JSON.stringify({
      activeModelId: 'e2e-mock-model',
      activeProviderId: 'e2e-mock',
      model: 'e2e-mock-model',
      providerType: 'openai-compatible',
      baseURL: mock.baseURL,
      apiKey: 'sk-e2e-mock',
      temperature: 0.2,
      providers: [
        {
          id: 'e2e-mock',
          name: 'E2E Mock LLM',
          group: 'custom',
          enabled: true,
          baseURL: mock.baseURL,
          apiKey: 'sk-e2e-mock',
          apiFormat: 'chat_completions',
          models: [{ id: 'e2e-mock-model', name: 'E2E Mock Model', enabled: true }],
        },
      ],
    }),
    'utf-8'
  )

  const logDir = join(process.cwd(), 'test-results', 'ui-e2e-logs')
  mkdirSync(logDir, { recursive: true })
  const safeTitle = opts.titleForLog.replace(/[^\w-]+/g, '_').slice(0, 80)
  const logFile = join(logDir, `${safeTitle}-${Date.now()}.log`)
  const logStream = createWriteStream(logFile)

  await opts.prepare?.(workspaceDir, userDataDir)

  const app = await electron.launch({
    // 主脚本必须用绝对路径：cwd 需保持为临时工作区（workspaceRoot = process.cwd()），
    // 相对路径会被 Electron 按 cwd 解析而找不到应用
    args: [join(dirname(fileURLToPath(import.meta.url)), '..', 'out', 'main', 'index.js')],
    cwd: workspaceDir,
    env: { ...process.env, NEXUS_TEST_USERDATA: userDataDir, ...opts.env },
  })
  app.process().stdout?.pipe(logStream, { end: false })
  app.process().stderr?.pipe(logStream, { end: false })

  const win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded')
  // 渲染进程 console（错误/警告）→ 日志文件，定位 UI 侧行为
  win.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      logStream.write(`[renderer:${msg.type()}] ${msg.text()}\n`)
    }
  })
  // 首屏（着陆页 inline 输入框）就绪
  await win.locator('textarea').first().waitFor({ state: 'visible', timeout: 30_000 })

  const sendPrompt = async (text: string) => {
    const box = win.locator('textarea').first()
    await box.click()
    await box.fill(text)
    await box.press('Enter')
  }

  const cleanup = async () => {
    logStream.end()
    await app.close().catch(() => {})
    await mock.close()
    for (const dir of [userDataDir, workspaceDir]) {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  return { app, win, mock, userDataDir, workspaceDir, logFile, sendPrompt, cleanup }
}

/** 收起时侧栏入口藏在「更多」中，聊天工具行的同名按钮只会打开详情。 */
export async function openSubagentsView(win: Page): Promise<void> {
  const nav = win.getByTestId('nav-subagents')
  if (!(await nav.isVisible())) await win.getByTestId('desktop-tools').click()
  await nav.click()
  await win.locator('[data-testid="desktop-surface"][data-view="subagents"]')
    .getByRole('heading', { level: 3, name: /^(运行中|已结束)$/ })
    .first().waitFor({ state: 'visible', timeout: 15_000 })
}

/** 侧栏宿主视图切换回聊天（SubagentsView 头部返回按钮 title）。 */
export async function backToChat(win: Page): Promise<void> {
  await win.locator('[data-testid="desktop-surface"][data-view="subagents"] main').getByTitle('后退', { exact: true }).click()
  await win.locator('[data-testid="desktop-surface"][data-view="workspace"]').waitFor({ state: 'visible' })
}
