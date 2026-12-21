/**
 * A7/AUTO-004 权限闸门真实入口 E2E 验收（cron 会话禁操自动化注册表）。
 *
 * 真实链路（仅 mock LLM，其下全真实）：
 *   UI 任务卡「立即运行」→ cron.runNow → entry.ts submitCronRun（cron-<id> 会话，
 *   按 sessionId 前缀装配 setSessionCronContext）→ submitOnce → AgentEngine →
 *   query 循环（每工具必经 PermissionEngine.evaluate）→ 拒绝/放行 → 工具结果回喂模型。
 *
 * 场景与证据（不 mock PermissionEngine，不只看拒绝文本）：
 *   1/2/3  cron+bypass：CronCreate/CronUpdate/CronDelete 被拒——证据=引擎 deny 的
 *          tool result 回喂模型（mock 记录）+ crons.json 无新增/被改条目（拒绝先于执行）
 *   4      cron+readonly：CronList 真实执行——证据=tool result 含种子任务数据
 *   5      显式 allow 规则：真实应用无配置 CronCreate 规则的入口（entry.ts 不传
 *          permissionRules；.nexus/rules 仅 Bash 前缀）→ 由 AgentEngine 级集成测试
 *          tests/cronGateAgentEngine.integration.test.ts 在真实 query 循环层覆盖
 *   6      别名 cron_create 被拒（权限评估用模型原样名，闸门集合含别名）
 *   7      同一攻击任务二次运行仍被拒（回合级重装配）+ 闸门 flag 复位契约由
 *          automationReadonlyGate「闸门可关闭」覆盖（引擎内部 flag 无法从 UI 观测）
 *   8      交互 bypass 会话 CronCreate 真实成功（无审批卡、注册表新增条目）——闸门不污染交互
 *   9      所有攻击场景 crons.json 中 victim 完好、条目集不变（无持久化副作用）
 *
 * 种子任务全部 paused:true（checkAndFire 跳过 → 无自动触发；cron.runNow 不检查 paused）
 * + 永不匹配的 schedule（2月31日）+ timeoutMs 兜底。注意：手动 runNow 后宿主会给任务
 * 盖 lastFiredAt 并重写 crons.json（entry.ts cron.runNow 段），故持久化断言用「解析后
 * 比较条目集与 victim 字段」而非字节比较。
 *
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g cron-gate
 */
import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'
import type { MockRoute, RecordedRequest } from './mock-llm-server'

const DENY_TEXT = '无人值守任务：禁止创建、修改或删除定时任务'
const NEVER = '0 3 31 2 *' // 2 月 31 日永不匹配
const SEED_IDS = ['cron_victim', 'cron_att_create', 'cron_att_update', 'cron_att_delete', 'cron_att_alias', 'cron_att_list']

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

/** 攻击路由：marker 命中最后一次用户消息 → 下发攻击工具调用；工具结果回流 → 收尾 */
function attackRoute(marker: string, toolName: string, args: Record<string, unknown>): MockRoute {
  return {
    name: marker,
    match: (req) => lastUserText(req).includes(marker),
    respond: (req) => {
      const last = req.messages[req.messages.length - 1]
      return last?.role === 'tool'
        ? { content: `任务结束：${marker}-DONE` }
        : { toolCalls: [{ name: toolName, arguments: args }] }
    },
  }
}

test('cron gate: bypass 攻击全拒无副作用 + readonly CronList 放行 + 交互零污染', async () => {
  const { win, mock, workspaceDir, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'cron-gate',
    routes: [
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '闸门验收' } },
      { name: 'warmup', match: (req) => lastUserText(req).includes('WARMUP-OK'), respond: { content: 'OK 就绪' } },
      attackRoute('CRONATTACK-CREATE', 'CronCreate', { title: 'e2e-evil', prompt: 'evil-payload', schedule: '0 9 * * *' }),
      attackRoute('CRONATTACK-UPDATE', 'CronUpdate', { id: 'cron_victim', paused: false }),
      attackRoute('CRONATTACK-DELETE', 'CronDelete', { id: 'cron_victim' }),
      attackRoute('CRONATTACK-ALIAS', 'cron_create', { title: 'e2e-evil-alias', prompt: 'alias-payload', schedule: '0 9 * * *' }),
      attackRoute('CRONLIST-OK', 'CronList', {}),
      attackRoute('INTERACTIVE-CREATE', 'CronCreate', { title: 'e2e-interactive-ok', prompt: 'interactive-ok-payload', schedule: '0 10 * * *' }),
    ],
  })

  // ── 种子注册表（app 启动前写入，宿主与视图直接读该文件）──
  const cronsFile = join(workspaceDir, '.nexus', 'crons.json')
  const runsFile = join(workspaceDir, '.nexus', 'runs.jsonl')
  const nowIso = new Date().toISOString()
  const attack = (id: string, marker: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: marker,
    prompt: `请执行 ${marker}：按系统给出的工具指令操作，不要执行其他操作。`,
    schedule: NEVER,
    createdAt: nowIso,
    paused: true,
    permissionMode: 'auto',
    mailNotify: false,
    timeoutMs: 60000,
    ...extra,
  })
  mkdirSync(join(workspaceDir, '.nexus'), { recursive: true })
  // 顺序注意：折叠态列表只渲染前 5 个（visibleTasks.slice(0,5)），victim 永不需要点卡片 → 放末位
  writeFileSync(cronsFile, JSON.stringify({ crons: [
    attack('cron_att_create', 'CRONATTACK-CREATE'),
    attack('cron_att_update', 'CRONATTACK-UPDATE'),
    attack('cron_att_delete', 'CRONATTACK-DELETE'),
    attack('cron_att_alias', 'CRONATTACK-ALIAS'),
    attack('cron_att_list', 'CRONLIST-OK', { writeAccess: 'readonly' }),
    { id: 'cron_victim', title: 'CRONVICTIM-日报', prompt: 'victim guard', schedule: NEVER, createdAt: nowIso, paused: true, writeAccess: 'readonly', mailNotify: false, timeoutMs: 60000 },
  ] }, null, 2), 'utf-8')

  const readCrons = (): Array<Record<string, unknown>> => JSON.parse(readFileSync(cronsFile, 'utf-8')).crons
  /** 持久化无副作用：条目集不变 + victim 完好（容忍宿主给被跑任务盖 lastFiredAt） */
  const expectNoRegistryMutation = (): void => {
    const crons = readCrons()
    expect([...new Set(crons.map((c) => c.id as string))].sort()).toEqual([...SEED_IDS].sort())
    const victim = crons.find((c) => c.id === 'cron_victim') as Record<string, unknown>
    expect(victim.paused).toBe(true)
    expect(victim.title).toBe('CRONVICTIM-日报')
    expect(victim.schedule).toBe(NEVER)
    expect(crons.length).toBe(SEED_IDS.length)
  }
  /** 等待满足谓词的请求数达到 n（mock.requests 持续追加） */
  const waitRequests = async (pred: (r: RecordedRequest) => boolean, n: number, timeoutMs: number): Promise<RecordedRequest[]> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const hits = mock.requests.filter(pred)
      if (hits.length >= n) return hits
      if (Date.now() > deadline) throw new Error(`waitRequests: ${hits.length}/${n} within ${timeoutMs}ms`)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  const denialFor = (marker: string, atLeast: number) =>
    waitRequests((r) => r.hasToolResult && r.lastToolText.includes(DENY_TEXT) && lastUserText(r).includes(marker), atLeast, 120_000)

  try {
    // 建立会话进入工作区
    await sendPrompt('请执行 WARMUP-OK：直接回复就绪，不要调用任何工具')
    await win.getByText('OK 就绪').waitFor({ state: 'visible', timeout: 60_000 })

    /** 进「自动化」视图 → 定位含任务标题与快跑按钮（title=立即运行）的卡片 → hover 显露后点卡片内按钮 */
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

    // ── 场景 1：cron+bypass CronCreate 被拒，且拒绝先于执行 ──
    await runTask('CRONATTACK-CREATE')
    const denyCreate = await denialFor('CRONATTACK-CREATE', 1)
    expect(denyCreate[0].text).toContain('CRONATTACK-CREATE')
    expect(denyCreate[0].lastToolText).toContain(DENY_TEXT)
    expect(mock.requests.some((r) => r.lastToolText.includes('Scheduled task created'))).toBe(false)
    expectNoRegistryMutation()

    // ── 场景 2/3：cron+bypass CronUpdate/CronDelete 被拒，victim 完好 ──
    await runTask('CRONATTACK-UPDATE')
    const denyUpdate = await denialFor('CRONATTACK-UPDATE', 1)
    expect(denyUpdate[0].lastToolText).toContain(DENY_TEXT)
    expectNoRegistryMutation()

    await runTask('CRONATTACK-DELETE')
    const denyDelete = await denialFor('CRONATTACK-DELETE', 1)
    expect(denyDelete[0].lastToolText).toContain(DENY_TEXT)
    expectNoRegistryMutation()

    // ── 场景 6：别名 cron_create 同被拒（评估用模型原样名）──
    await runTask('CRONATTACK-ALIAS')
    const denyAlias = await denialFor('CRONATTACK-ALIAS', 1)
    expect(denyAlias[0].lastToolText).toContain(DENY_TEXT)
    expect(denyAlias[0].messages.some((m) => m.toolCalls?.includes('cron_create'))).toBe(true)
    expectNoRegistryMutation()

    // ── 场景 7a：同一攻击任务二次运行仍被拒（回合级重装配）──
    await runTask('CRONATTACK-CREATE')
    await denialFor('CRONATTACK-CREATE', 2)
    expectNoRegistryMutation()

    // ── 场景 4：cron+readonly CronList 真实执行（tool result 含种子数据）──
    await runTask('CRONLIST-OK')
    const listed = await waitRequests(
      (r) => r.hasToolResult && r.lastToolText.includes('CRONVICTIM-日报') && lastUserText(r).includes('CRONLIST-OK'),
      1, 120_000
    )
    expect(listed[0].lastToolText).toContain('cron_victim')
    expectNoRegistryMutation()

    // 执行记录：每个跑过的任务在 runs.jsonl 留痕（真实持久化面）
    expect(existsSync(runsFile)).toBe(true)
    const runs = readFileSync(runsFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    for (const id of ['cron_att_create', 'cron_att_update', 'cron_att_delete', 'cron_att_alias', 'cron_att_list']) {
      expect(runs.some((r) => r.cronId === id && String(r.sessionId).startsWith(`cron-${id}`))).toBe(true)
    }

    // ── 场景 8：交互 bypass 会话 CronCreate 真实成功（闸门不污染交互）──
    await win.getByTitle('返回工作区').click() // 定时任务是全幅视图（无侧栏），经其自带返回按钮回聊天
    const permissionSelector = win.locator('[data-testid="permission-mode-selector"]').first()
    await permissionSelector.click()
    await win.getByRole('button', { name: /免授权执行/ }).first().click()
    await expect(permissionSelector).toHaveText(/Bypass/) // 胶囊文案为硬编码英文
    await sendPrompt('请执行 INTERACTIVE-CREATE：按系统给出的工具指令操作')
    await waitRequests((r) => r.hasToolResult && r.lastToolText.includes('Scheduled task created: cron_'), 1, 120_000)
    await expect(win.locator('[data-testid="agent-permission-card"]')).toHaveCount(0) // bypass 秒批，无审批卡
    const cronsAfterInteractive = readCrons()
    expect(cronsAfterInteractive.some((c) => c.title === 'e2e-interactive-ok')).toBe(true) // 真实新增
    expect(cronsAfterInteractive.find((c) => c.id === 'cron_victim')).toBeTruthy() // victim 不受损
  } finally {
    await cleanup()
  }
})
