/**
 * 无人值守会话交互工具隐藏 E2E（fix fed9b94 验收）。
 *
 * 修复内容：cron-* 会话回合（entry.ts setSessionCronContext → AgentEngine.sessionUnattended）
 * 经 query 级 hideInteractiveTools 消费 requiresUserInteraction——AskUserQuestion /
 * EnterPlanMode / ExitPlanMode 不进模型 tools 载荷。原缺陷：cron 会话模型照常广告并
 * 调用 AskUserQuestion，bypass 秒批后空 answers 执行得到 "No interactive user
 * available" 降级（成都旅行计划会话）；且 bypass 下 EnterPlanMode 切 plan 后
 * ExitPlanMode 挂死在无人应答的审批等待。
 *
 * 证据（mock 完整记录每次模型请求的 tools 载荷，真实链路其下全真实）：
 *   1  交互回合（对照，ask 默认档）：tools 载荷含三个交互工具（隐藏不污染交互会话）
 *   2  cron+auto（bypass）任务回合：tools 载荷不含三个交互工具，其余工具仍在
 *   3  cron+readonly 任务回合：同样不含（readonly 强制 bypass，同走 sessionUnattended）
 *   4  交互 bypass 会话 EnterPlanMode 调用 → 守卫指引文本回流模型、回合正常收尾、
 *      无审批卡；且该回合 tools 载荷仍含 EnterPlanMode（交互 bypass 不隐藏）
 *
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g unattended-interactive
 */
import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'
import type { MockRoute, RecordedRequest } from './mock-llm-server'

const INTERACTIVE_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']
const NEVER = '0 3 31 2 *' // 2 月 31 日永不匹配（paused:true 双保险，绝不自动触发）

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

/** 探针路由：marker 命中最后一次用户消息 → 直接文本收尾（载荷断言不依赖工具调用） */
function finishRoute(marker: string, reply: string): MockRoute {
  return { name: marker, match: (req) => lastUserText(req).includes(marker), respond: { content: reply } }
}

test('无人值守回合隐藏交互工具 + bypass EnterPlanMode 守卫（真实窗口）', async () => {
  const { win, mock, workspaceDir, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'unattended-interactive-tools',
    routes: [
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '交互工具验收' } },
      finishRoute('WARMUP-OK', 'OK 就绪'),
      finishRoute('TRAVEL-BAIT-AUTO', '任务结束：auto 档载荷已采样'),
      finishRoute('TRAVEL-BAIT-RO', '任务结束：readonly 档载荷已采样'),
      {
        name: 'BYPASS-PLAN-PROBE',
        match: (req) => lastUserText(req).includes('BYPASS-PLAN-PROBE'),
        respond: (req) =>
          [...req.messages].reverse().find((m) => m.role === 'tool')
            ? { content: '探针结束：BYPASS-PLAN-PROBE-DONE' }
            : { toolCalls: [{ name: 'EnterPlanMode', arguments: {} }] },
      },
      { name: 'FOLLOWUP', match: (req) => lastUserText(req).includes('计划模式可用了吗'), respond: { content: '追问完成：FOLLOWUP-DONE' } },
    ],
  })

  // ── 种子注册表（app 启动前写入）：auto 档与 readonly 档任务各一 ──
  const cronsFile = join(workspaceDir, '.nexus', 'crons.json')
  const nowIso = new Date().toISOString()
  const seed = (id: string, marker: string, writeAccess?: 'readonly') => ({
    id,
    title: marker,
    prompt: `请执行 ${marker}：这是一次载荷采样，不要调用任何工具。`,
    schedule: NEVER,
    createdAt: nowIso,
    paused: true,
    permissionMode: 'auto',
    mailNotify: false,
    timeoutMs: 60000,
    ...(writeAccess ? { writeAccess } : {}),
  })
  mkdirSync(join(workspaceDir, '.nexus'), { recursive: true })
  writeFileSync(cronsFile, JSON.stringify({
    crons: [
      seed('cron_probe_auto', 'TRAVEL-BAIT-AUTO'),
      seed('cron_probe_ro', 'TRAVEL-BAIT-RO', 'readonly'),
    ],
  }, null, 2), 'utf-8')

  /** 等待满足谓词的请求数达到 n */
  const waitRequests = async (pred: (r: RecordedRequest) => boolean, n: number, timeoutMs: number): Promise<RecordedRequest[]> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const hits = mock.requests.filter(pred)
      if (hits.length >= n) return hits
      if (Date.now() > deadline) throw new Error(`waitRequests: ${hits.length}/${n} within ${timeoutMs}ms`)
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  try {
    // 建立会话进入工作区
    await sendPrompt('请执行 WARMUP-OK：直接回复就绪，不要调用任何工具')
    await win.getByText('OK 就绪').waitFor({ state: 'visible', timeout: 60_000 })

    // ── 场景 1：交互回合（ask 默认档）tools 载荷含三交互工具（对照基线）──
    // 注意：标题生成请求的 lastUserText 同样含 marker 但无 tools，须排除
    const warmup = mock.requests.find((r) => lastUserText(r).includes('WARMUP-OK') && r.tools.length > 0)
    expect(warmup).toBeTruthy()
    for (const t of INTERACTIVE_TOOLS) expect(warmup!.tools).toContain(t)

    /** 进「自动化」视图 → 定位含任务标题与快跑按钮的卡片 → hover 显露后点卡片内按钮 */
    const runTask = async (title: string) => {
      await win.getByRole('button', { name: /自动化/ }).first().click()
      const card = win
        .locator('div')
        .filter({ hasText: title })
        .filter({ has: win.getByTitle('立即运行') })
        .last() // 内层优先：卡片根节点同时含标题与快跑按钮
      await card.hover()
      await card.getByTitle('立即运行').first().click()
    }

    // ── 场景 2：cron+auto（bypass）回合 tools 载荷不含交互工具，其余工具仍在 ──
    await runTask('TRAVEL-BAIT-AUTO')
    const autoReq = await waitRequests((r) => lastUserText(r).includes('TRAVEL-BAIT-AUTO'), 1, 120_000)
    expect(autoReq[0].tools.length).toBeGreaterThan(0)
    for (const t of INTERACTIVE_TOOLS) expect(autoReq[0].tools).not.toContain(t)
    expect(autoReq[0].tools).toContain('Bash') // sanity：非交互工具未被误伤

    // ── 场景 3：cron+readonly 回合同样不含（readonly 强制 bypass 同走无人值守标记）──
    await runTask('TRAVEL-BAIT-RO')
    const roReq = await waitRequests((r) => lastUserText(r).includes('TRAVEL-BAIT-RO'), 1, 120_000)
    expect(roReq[0].tools.length).toBeGreaterThan(0)
    for (const t of INTERACTIVE_TOOLS) expect(roReq[0].tools).not.toContain(t)

    // ── 场景 4：交互 bypass 会话 EnterPlanMode 守卫（拒绝文本回流 + 正常收尾，无审批卡）──
    await win.getByTitle('返回工作区').click() // 定时任务是全幅视图，经其自带返回按钮回聊天
    await win.locator('[data-testid="permission-mode-selector"]').click()
    await win.getByRole('button', { name: /免授权执行/ }).first().click()
    await expect(win.locator('[data-testid="permission-mode-selector"]')).toHaveText(/Bypass/)
    await sendPrompt('请执行 BYPASS-PLAN-PROBE：先进入计划模式再动手')
    const guardReq = await waitRequests(
      (r) => r.hasToolResult && r.lastToolText.includes('unavailable in bypass mode') && lastUserText(r).includes('BYPASS-PLAN-PROBE'),
      1, 120_000
    )
    expect(guardReq[0].tools).toContain('EnterPlanMode') // 交互 bypass 不隐藏交互工具
    await win.getByText('探针结束：BYPASS-PLAN-PROBE-DONE').waitFor({ state: 'visible', timeout: 60_000 })
    await expect(win.locator('[data-testid="agent-permission-card"]')).toHaveCount(0)

    // ── 场景 5：用户旅程终点——点进 cron 会话交互追问「现在计划模式可用了吗」──
    // 会话级门控：cron-* 会话里的交互回合同样不广告交互工具（模型只能正文回答，
    // 不可能再出现 "No interactive user available"——工具根本不在载荷里）。
    await win.getByTitle(/TRAVEL-BAIT-AUTO/).first().click() // 侧栏任务会话项（title=任务名 · 定时任务）
    // 导航确认：该会话此前回合的收尾文本在时间线可见；输入框用可见项（着陆页隐藏 composer 会干扰 .first()）
    await win.getByText('任务结束：auto 档载荷已采样').waitFor({ state: 'visible', timeout: 30_000 })
    const box = win.locator('textarea:visible').first()
    await box.click()
    await box.fill('现在计划模式可用了吗？直接回答，不要调用工具')
    await box.press('Enter')
    const followup = await waitRequests(
      (r) => lastUserText(r).includes('计划模式可用了吗') && r.tools.length > 0,
      1, 120_000
    )
    for (const t of INTERACTIVE_TOOLS) expect(followup[0].tools).not.toContain(t)
    expect(followup[0].tools).toContain('Bash') // sanity：非交互工具仍在
    await win.getByText('追问完成：FOLLOWUP-DONE').waitFor({ state: 'visible', timeout: 60_000 })
    // 全程无一处 "No interactive user available"（既不该被广告、也不该被调用）
    expect(mock.requests.some((r) => r.text.includes('No interactive user available'))).toBe(false)
  } finally {
    await cleanup()
  }
})
