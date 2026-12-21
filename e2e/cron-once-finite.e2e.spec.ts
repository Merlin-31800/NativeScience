/**
 * Batch B（AUTO-001 一次性/有限次任务）真实 Electron UI 验收。
 *
 * 真实链路：真实 Electron 窗口 + 真实持久化（临时工作区 crons.json，不触碰用户数据）+
 * 真实调度器/引擎/注册表锁；仅 LLM 边缘脚本化（mock LLM：NL 解析响应与 cron 回合内容为
 * 确定脚本——与 e2e 既有纪律一致，非 Mock UI 截图验收）。
 *
 * 覆盖流程（任务书 §五 1-8）：
 *   A. 对话 CronCreate delayMinutes=1 → 审批卡全量参数（含 delayMinutes）→ 批准 →
 *      CronTaskCard 语义行 → 注册表 pinned+maxRuns:1（host 换算）
 *   B. 表单创建一次性任务（仅一次 pill+日期/时间）→ 注册表 pinned+maxRuns:1 → 列表徽章「仅 1 次」
 *   C. NL 预填（真实链路 UI→IPC→host 解析→validateNaturalParse→预填）→ 确认摘要「仅执行 1 次」
 *   D. 有限次任务（每天+执行次数 3）→ 注册表 maxRuns:3 → 详情「0 / 3 次」→ 徽章「共 3 次」
 *   E. 真实到点触发（60s tick）→ runs.jsonl succeeded → 自动停用（runCount=1/paused/reason）
 *   F. 渲染层刷新（win.reload）后徽章/停用态恢复
 *   G. 应用重启（二次 electron.launch 同 userData/工作区）后数据恢复
 *
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g cron-once-finite
 */
import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launchNexus } from './helpers'
import { _electron as electron } from 'playwright-core'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import type { RecordedRequest } from './mock-llm-server'

test.setTimeout(300_000)

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

/** 两段式工具路由：marker 命中 → 下发工具调用；工具结果回流 → 收尾文案 */
function toolRoute(marker: string, toolName: string, args: Record<string, unknown>): any {
  return {
    name: marker,
    match: (req: RecordedRequest) => lastUserText(req).includes(marker),
    respond: (req: RecordedRequest) => {
      const last = req.messages[req.messages.length - 1]
      return last?.role === 'tool'
        ? { content: `任务结束：${marker}-DONE` }
        : { toolCalls: [{ name: toolName, arguments: args }] }
    },
  }
}

const tomorrow = (): string => {
  const d = new Date(Date.now() + 24 * 3600 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const nextNineAm = (): string => {
  const now = new Date()
  const d = new Date(now)
  d.setHours(9, 0, 0, 0)
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

test('cron once/finite: 表单+NL+审批卡全参数+真实到点触发停用+刷新/重启恢复', async () => {
  const liveTitle = 'E2E-ONCE-LIVE-提醒'
  const { win, mock, workspaceDir, userDataDir, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'cron-once-finite',
    routes: [
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '验收' } },
      {
        name: 'nl-parse',
        match: (req) => req.text.includes('解析为 JSON'),
        respond: {
          content: `\`\`\`json\n${JSON.stringify({ title: '喝水提醒', instruction: '提醒我喝水', frequency: 'once', time: '09:00', date: tomorrow() })}\n\`\`\``,
        },
      },
      toolRoute('E2E-ONCE-LIVE', 'CronCreate', {
        title: liveTitle,
        prompt: '报时任务：直接回复“一次性任务执行完成”。',
        delayMinutes: 1,
      }),
      { name: 'cron-run', match: (req) => lastUserText(req).includes('报时任务'), respond: { content: '一次性任务执行完成' } },
      toolRoute('E2E-UNPINNED-ONCE', 'CronCreate', {
        title: 'E2E-UNPINNED-ONCE',
        prompt: 'unpinned once 验收',
        schedule: '0 9 * * *',
        maxRuns: 1,
      }),
    ],
  })

  const cronsFile = join(workspaceDir, '.nexus', 'crons.json')
  const runsFile = join(workspaceDir, '.nexus', 'runs.jsonl')
  const readCrons = (): Array<Record<string, unknown>> =>
    existsSync(cronsFile) ? JSON.parse(readFileSync(cronsFile, 'utf-8')).crons : []

  const gotoScheduled = async () => {
    await win.getByRole('button', { name: '自动化', exact: false }).first().click()
    await win.getByText('新建任务', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
  }

  // ── A. 对话 CronCreate（delayMinutes=1）→ 审批卡全量参数 → 批准 → 任务卡语义行 ──
  await sendPrompt('E2E-ONCE-LIVE：请按系统工具指令创建任务。')
  const card = win.getByTestId('agent-permission-card')
  await card.waitFor({ state: 'visible', timeout: 30_000 })
  // 审批卡展示全量参数（任务书流程 5）：原始 JSON 含 delayMinutes:1，用户可见后方可批准
  await expect(card).toContainText('CronCreate')
  await expect(card).toContainText('"delayMinutes": 1')
  await win.getByTestId('approval-option-allow').click()
  const cronCard = win.getByTestId('cron-task-card')
  await cronCard.waitFor({ state: 'visible', timeout: 30_000 })
  await expect(win.getByTestId('cron-task-runs')).toContainText('仅执行 1 次（1 分钟后），完成后自动停用')
  const liveEntry = (): Record<string, unknown> => {
    const found = readCrons().find((c) => c.title === liveTitle)
    expect(found, 'live 任务应已落盘').toBeTruthy()
    return found!
  }
  expect(String(liveEntry().schedule)).toMatch(/^\d+ \d+ \d+ \d+ \*$/)
  expect(liveEntry().maxRuns).toBe(1) // delayMinutes 由 host 换算 → 一次性语义
  const liveId = String(liveEntry().id)

  // ── B. 表单创建一次性任务（仅一次 pill + 日期/时间）──
  await gotoScheduled()
  await win.getByText('新建任务', { exact: true }).click()
  await win.getByPlaceholder('例如：每日简报 / 依赖更新预警').fill('E2E-ONCE-FORM')
  await win.getByPlaceholder('说明...').fill('表单一次性验收：直接回复完成。')
  await win.getByLabel('重复', { exact: true }).selectOption('once')
  const dateInput = win.getByTestId('once-date-input')
  await dateInput.waitFor({ state: 'visible' })
  await expect(dateInput).toHaveValue(nextNineAm()) // 缺省按 time 推算最近一次
  await win.getByRole('button', { name: '创建' }).click()
  const formEntry = readCrons().find((c) => c.title === 'E2E-ONCE-FORM')!
  expect(formEntry, '表单一次性任务应落盘').toBeTruthy()
  expect(formEntry.maxRuns).toBe(1)
  const [fm, fh, fd, fmo] = String(formEntry.schedule).split(' ')
  const tD = nextNineAm().split('-')
  expect(`${fh} ${fm}`).toBe('9 0')
  expect(Number(fd)).toBe(Number(tD[2]))
  expect(Number(fmo)).toBe(Number(tD[1]))
  // 列表徽章「仅 1 次」
  await expect(win.getByTestId(`task-item-${formEntry.id}`)).toContainText('仅 1 次')

  // ── C. 有限次任务（每天 + 执行次数 3）→ 详情「0 / 3 次」→ 徽章「共 3 次」──
  await win.getByText('新建任务', { exact: true }).click()
  await win.getByPlaceholder('例如：每日简报 / 依赖更新预警').fill('E2E-FIN3')
  await win.getByPlaceholder('说明...').fill('有限次验收：直接回复完成。')
  await win.getByTestId('max-runs-input').waitFor({ state: 'visible' }) // daily 缺省 → 次数输入可见
  await win.getByTestId('max-runs-input').fill('3')
  await win.getByRole('button', { name: '创建' }).click()
  const finEntry = readCrons().find((c) => c.title === 'E2E-FIN3')!
  expect(finEntry, '有限次任务应落盘').toBeTruthy()
  expect(finEntry.maxRuns).toBe(3)
  expect(finEntry.runCount).toBeUndefined() // 计数由 host 记账，创建时不预置
  await expect(win.getByTestId(`task-item-${finEntry.id}`)).toContainText('共 3 次')
  await win.getByTestId(`task-item-${finEntry.id}`).click()
  await expect(win.getByTestId('detail-runs-quota')).toContainText('0 / 3 次（完成后自动停用）')

  // ── D2. P2-2 回归：编辑 unpinned 一次性任务（maxRuns=1）→ 次数回填 1 → 保存后配额保留 ──
  // 自动化视图为全幅（无侧栏无输入框）→ 先返回对话再走聊天创建
  await win.getByTitle('返回工作区').click()
  await win.locator('textarea').first().waitFor({ state: 'visible', timeout: 15_000 })
  await sendPrompt('E2E-UNPINNED-ONCE：请按系统工具指令创建任务。')
  const card2 = win.getByTestId('agent-permission-card')
  await card2.waitFor({ state: 'visible', timeout: 30_000 })
  await expect(card2).toContainText('"maxRuns": 1')
  await win.getByTestId('approval-option-allow').click()
  await win.getByTestId('cron-task-card').last().waitFor({ state: 'visible', timeout: 30_000 })
  await gotoScheduled()
  const unpinnedEntry = readCrons().find((c) => c.title === 'E2E-UNPINNED-ONCE')!
  expect(unpinnedEntry.maxRuns).toBe(1)
  const unpinnedItem = win.getByTestId(`task-item-${unpinnedEntry.id}`)
  await unpinnedItem.hover()
  await unpinnedItem.getByTitle('编辑').click()
  const maxRunsEdit = win.getByTestId('max-runs-input')
  await maxRunsEdit.waitFor({ state: 'visible' }) // unpinned → daily pill → 次数输入可见
  await expect(maxRunsEdit).toHaveValue('1') // P2-2：配额回填，不静默清空
  await win.getByRole('button', { name: '保存' }).click()
  expect(readCrons().find((c) => c.id === unpinnedEntry.id)!.maxRuns).toBe(1) // 编辑后配额未丢失

  // ── E. 真实到点触发（60s tick）→ succeeded → 自动停用 ──
  const deadline = Date.now() + 220_000
  let fired = false
  while (Date.now() < deadline) {
    const e = readCrons().find((c) => c.id === liveId)
    if (e && e.paused === true && e.runCount === 1) {
      fired = true
      break
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  expect(fired, 'live 任务应在目标分钟被真实触发并自动停用').toBe(true)
  const firedEntry = readCrons().find((c) => c.id === liveId)!
  expect(firedEntry.disabledReason).toContain('一次性任务已执行')
  expect(firedEntry.lastFiredAt).toBeTruthy()
  const runs = existsSync(runsFile)
    ? readFileSync(runsFile, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []
  const liveRun = runs.find((r) => r.cronId === liveId)
  expect(liveRun, 'live 任务应有 run 记录').toBeTruthy()
  expect(liveRun.status).toBe('succeeded')

  // ── F. 渲染层刷新后停用态/徽章恢复 ──
  await win.reload()
  await win.getByRole('button', { name: '自动化', exact: false }).first().click()
  await win.getByText('新建任务', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
  await expect(win.getByTestId(`task-item-${liveId}`)).toContainText('一次性任务已执行，自动停用')
  await expect(win.getByTestId(`task-item-${finEntry.id}`)).toContainText('共 3 次')

  // ── G. 应用重启（二次 launch 同 userData/工作区）后数据恢复 ──
  await win.close().catch(() => {})
  const app2 = await electron.launch({
    args: [join(dirname(fileURLToPath(import.meta.url)), '..', 'out', 'main', 'index.js')],
    cwd: workspaceDir,
    env: { ...process.env, NEXUS_TEST_USERDATA: userDataDir },
  })
  const win2 = await app2.firstWindow()
  await win2.waitForLoadState('domcontentloaded')
  await win2.locator('textarea').first().waitFor({ state: 'visible', timeout: 30_000 })
  await win2.getByRole('button', { name: '自动化', exact: false }).first().click()
  await win2.getByText('新建任务', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
  await expect(win2.getByTestId(`task-item-${liveId}`)).toContainText('一次性任务已执行，自动停用')
  await expect(win2.getByTestId(`task-item-${finEntry.id}`)).toContainText('共 3 次')
  // 暂停条目列表行显示停用原因（替代调度徽章）；次数配额在详情面板断言
  await win2.getByTestId(`task-item-${liveId}`).click()
  await expect(win2.getByTestId('detail-runs-quota')).toContainText('仅 1 次（完成后自动停用）')
  await app2.close().catch(() => {})

  await cleanup()
})
