/**
 * 计划模式真窗截图 E2E（2026-11-07 诊断实证）。
 *
 * 背景：用户会话处于 Bypass 档时计划模式无法触发、计划卡不出现——bypass 零提示
 * 契约（AgentEngine.handleApprovalRequired 秒批不弹卡）+ EnterPlanMode bypass 守卫
 * （planModeTools，fed9b94）。本 spec 在真实窗口实证两档行为差异并截图：
 *   A  Ask 档（默认）：EnterPlanMode 静默切入（免审批）→ ExitPlanMode 经工具级
 *      checkPermissions ask（query.ts「Tool-level ask wins」，且 plan 只读硬门因
 *      ExitPlanMode ∈ READ_ONLY_TOOLS 放行）→ 计划批准卡渲染 → 批准 → 回 ask 收尾
 *   B  Bypass 档：EnterPlanMode 得守卫指引文本、全程无任何审批卡
 * 附带验证：引擎中途切 plan 不广播事件 → 渲染层档位徽章仍显示 Ask（已知差异）。
 *
 * 产物：test-results/plan-mode-screens/*.png
 *   00-ask-selector.png          Ask 档徽章基线
 *   01-ask-plan-card-full.png    计划批准卡全窗
 *   01b-ask-plan-card-closeup.png 计划批准卡特写
 *   02-ask-after-approve.png     批准后回合收尾
 *   03-bypass-guard-no-card.png  Bypass 守卫收尾（无卡）
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g plan-mode-screens
 */
import { expect, test } from '@playwright/test'
import { mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchNexus } from './helpers'
import type { MockRoute, RecordedRequest } from './mock-llm-server'

const SCREEN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-results', 'plan-mode-screens')
const CARD = '[data-testid="agent-permission-card"]'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

const PLAN_MARKDOWN = [
  '# 修复 ExportDialog 导出内容为空',
  '',
  '## 根因',
  '导出回调读取的是组件卸载后的 state 快照，拿到空数组。',
  '',
  '## 实施步骤',
  '1. `ExportDialog.tsx`：导出回调改经 ref 读取最新 state',
  '2. `exportService.ts`：空数组时提前返回并提示用户',
  '3. 补一条回归测试：导出前修改数据 → 导出内容完整',
  '',
  '## 所需权限',
  '- Bash: npm run test（跑回归测试）',
].join('\n')

function finishRoute(marker: string, reply: string): MockRoute {
  return { name: marker, match: (req) => lastUserText(req).includes(marker), respond: { content: reply } }
}

test('健壮性：跳过 EnterPlanMode 直接 ExitPlanMode 仍出计划卡（2026-11-07 用户实测烂尾回归）', async () => {
  mkdirSync(SCREEN_DIR, { recursive: true })
  const { win, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'plan-mode-direct-exit',
    routes: [
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '直接提交验收' } },
      {
        name: 'DIRECT-EXIT',
        match: (req) => lastUserText(req).includes('DIRECT-EXIT'),
        respond: (req) => {
          if (req.messages[req.messages.length - 1]?.role === 'tool') {
            return { content: '直接提交完成：DIRECT-EXIT-DONE' }
          }
          return {
            toolCalls: [
              { name: 'ExitPlanMode', arguments: { plan: '# 直接提交的计划\n\n一步：验证免 EnterPlanMode 直达审批卡。' } },
            ],
          }
        },
      },
    ],
  })
  try {
    await sendPrompt('请处理 DIRECT-EXIT：直接把计划提交给我看')
    const card = win.locator(CARD)
    await card.waitFor({ state: 'visible', timeout: 120_000 })
    await win.getByText('直接提交的计划').waitFor({ state: 'visible', timeout: 20_000 })
    await win.locator('[data-testid="approval-confirm"]').click()
    await win.getByText('DIRECT-EXIT-DONE').waitFor({ state: 'visible', timeout: 120_000 })
    await expect(card).toHaveCount(0)
  } finally {
    await cleanup()
  }
})

test('计划模式两档行为截图：Ask 档计划卡 + Bypass 守卫', async () => {
  mkdirSync(SCREEN_DIR, { recursive: true })
  const shot = (name: string) => join(SCREEN_DIR, name)

  const { win, mock, workspaceDir, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'plan-mode-screens',
    routes: [
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '计划模式验收' } },
      finishRoute('WARMUP-OK', 'OK 就绪'),
      {
        name: 'PLAN-JOURNEY',
        match: (req) => lastUserText(req).includes('PLAN-JOURNEY'),
        respond: (req) => {
          if (req.lastToolText.includes('Entered plan mode')) {
            return {
              toolCalls: [
                {
                  name: 'ExitPlanMode',
                  arguments: {
                    plan: PLAN_MARKDOWN,
                    allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }],
                  },
                },
              ],
            }
          }
          if (req.lastToolText.includes('User has approved your plan')) {
            return { content: '计划已批准，按步骤实施完成。收尾标记：PLAN-JOURNEY-DONE' }
          }
          return { toolCalls: [{ name: 'EnterPlanMode', arguments: {} }] }
        },
      },
      {
        name: 'BYPASS-PLAN-PROBE',
        match: (req) => lastUserText(req).includes('BYPASS-PLAN-PROBE'),
        respond: (req) =>
          req.lastToolText.includes('unavailable in bypass mode')
            ? { content: '收到守卫指引：bypass 档不进计划模式，直接自行决策。收尾标记：BYPASS-PLAN-DONE' }
            : { toolCalls: [{ name: 'EnterPlanMode', arguments: {} }] },
      },
    ],
  })

  try {
    // 建会话进工作区
    await sendPrompt('请执行 WARMUP-OK：直接回复就绪，不要调用任何工具')
    await win.getByText('OK 就绪').waitFor({ state: 'visible', timeout: 60_000 })

    // ── A. Ask 档：完整计划旅程 ──
    await expect(win.locator('[data-testid="permission-mode-selector"]')).toHaveText(/Ask/)
    await win.screenshot({ path: shot('00-ask-selector.png') })

    await sendPrompt('请处理 PLAN-JOURNEY：先探索再出实施计划')
    const card = win.locator(CARD)
    await card.waitFor({ state: 'visible', timeout: 120_000 })
    // 任务列表绿色「等待确认」胶囊：审批挂起即出现（一比一 ZCode taskList.permissionTag）
    const awaitingBadge = win.getByTestId('session-awaiting-badge')
    await awaitingBadge.waitFor({ state: 'visible', timeout: 15_000 })
    await win.getByText('实施步骤').waitFor({ state: 'visible', timeout: 20_000 })
    await win.screenshot({ path: shot('01-ask-plan-card-full.png') })
    await card.screenshot({ path: shot('01b-ask-plan-card-closeup.png') })

    // 一比一 ZCode：展开计划按钮 → 完整 markdown 视图
    await win.getByRole('button', { name: /展开计划/ }).click()
    await win.getByRole('button', { name: /收起计划/ }).waitFor({ state: 'visible', timeout: 10_000 })
    await card.screenshot({ path: shot('01c-ask-plan-card-expanded.png') })
    await win.getByRole('button', { name: /收起计划/ }).click()
    await win.getByRole('button', { name: /展开计划/ }).waitFor({ state: 'visible', timeout: 10_000 })

    await win.locator('[data-testid="approval-confirm"]').click()
    await win.getByText('PLAN-JOURNEY-DONE').waitFor({ state: 'visible', timeout: 120_000 })
    // 批准后胶囊消失
    await expect(awaitingBadge).toHaveCount(0)
    // 一比一 ZCode：批准后计划文件落 <ws>/.nexus/plans/plan-<sessionId>.md
    const plansDir = join(workspaceDir, '.nexus', 'plans')
    expect(readdirSync(plansDir).some((f) => f.startsWith('plan-') && f.endsWith('.md'))).toBe(true)
    await win.screenshot({ path: shot('02-ask-after-approve.png') })
    // 批准后引擎档位应已回到 ask（工具不残留 plan 态），全程无残留审批卡
    await expect(win.locator(CARD)).toHaveCount(0)

    // ── B. Bypass 档：守卫指引、无任何卡 ──
    await win.locator('[data-testid="permission-mode-selector"]').click()
    await win.getByRole('button', { name: /免授权执行/ }).first().click()
    await expect(win.locator('[data-testid="permission-mode-selector"]')).toHaveText(/Bypass/)

    await sendPrompt('请执行 BYPASS-PLAN-PROBE：先进入计划模式再动手')
    await win.getByText('BYPASS-PLAN-DONE').waitFor({ state: 'visible', timeout: 120_000 })
    await expect(win.locator(CARD)).toHaveCount(0)
    await win.screenshot({ path: shot('03-bypass-guard-no-card.png') })

    // 守卫指引确实回流过模型（mock 请求记录里有 bypass 拒绝文案）
    const guardSeen = mock.requests.some(
      (r) => r.hasToolResult && r.lastToolText.includes('unavailable in bypass mode')
    )
    expect(guardSeen).toBe(true)
  } finally {
    await cleanup()
  }
})
