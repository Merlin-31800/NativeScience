/**
 * 计划模式自然语言用户旅程 E2E：模拟真实用户在聊天框输入自然语言触发计划模式。
 * 真实 NL 输入（无人工标记）→ 真实 Agent 会话（mock LLM 按语义分阶段下发工具调用）→
 * 真实工具执行（Read 探索）→ 真实计划批准卡 → 批准收尾。对照：琐碎 NL 请求不出计划卡。
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g plan-mode-nl-journey
 */
import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchNexus } from './helpers'
import type { MockRoute, RecordedRequest } from './mock-llm-server'

const SCREEN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-results', 'plan-mode-nl-screens')
const CARD = '[data-testid="agent-permission-card"]'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

const PLAN_MARKDOWN = [
  '# 设置页「导出使用报告」实施计划',
  '',
  '## 现状',
  '工作区已有 notes/readme.md 等文档目录，报告数据源可直接复用现有统计模块。',
  '',
  '## 实施步骤',
  '1. 设置页新增「导出使用报告」入口（复用现有设置行组件）',
  '2. 报告内容：会话数、工具调用次数、崩溃计数，输出 Markdown 文件到 outputs/',
  '3. 回归测试：导出文件存在且字段齐全',
].join('\n')

test('计划模式自然语言旅程：NL 请求出计划卡 + 琐碎请求不出卡', async () => {
  mkdirSync(SCREEN_DIR, { recursive: true })
  const shot = (name: string) => join(SCREEN_DIR, name)

  const { win, mock, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'plan-mode-nl-journey',
    routes: [
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '导出功能规划' } },
      {
        name: 'NL-导出使用报告',
        match: (req) => lastUserText(req).includes('导出使用报告'),
        respond: (req) => {
          const last = req.messages[req.messages.length - 1]
          if (last?.role !== 'tool') return { toolCalls: [{ name: 'EnterPlanMode', arguments: {} }] }
          if (req.lastToolText.includes('Entered plan mode')) {
            // 计划模式内探索：真实读取工作区文件（相对路径由工具侧解析）
            return { toolCalls: [{ name: 'Read', arguments: { file_path: 'notes/readme.md' } }] }
          }
          if (req.lastToolText.includes('User has approved your plan')) {
            return { content: '导出功能已按计划实施完成：入口已挂到设置页，报告含会话数与工具调用统计。' }
          }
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
        },
      },
      {
        name: 'NL-琐碎错别字',
        match: (req) => lastUserText(req).includes('错别字'),
        respond: { content: '这是一行文案修正，不需要走计划模式：把「帐号」改成「账号」即可。' },
      },
    ],
  })

  try {
    // ── 主旅程：用户用自然语言要求先规划再动手 ──
    await sendPrompt('我想给设置页加一个「导出使用报告」的功能，先帮我规划一下再动手')
    const card = win.locator(CARD)
    await card.waitFor({ state: 'visible', timeout: 120_000 })
    await win.getByText('实施步骤').waitFor({ state: 'visible', timeout: 20_000 })

    // NL 触发回合的 tools 载荷必须广告计划工具（触发前提）
    const nlReq = mock.requests.find(
      (r) => lastUserText(r).includes('导出使用报告') && r.tools.length > 0
    )
    expect(nlReq).toBeTruthy()
    for (const t of ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']) expect(nlReq!.tools).toContain(t)
    // 计划模式内的 Read 探索真实执行过（文件内容回流到模型请求）
    expect(mock.requests.some((r) => r.lastToolText.includes('notes'))).toBe(true)

    await win.screenshot({ path: shot('01-nl-plan-card-full.png') })
    await card.screenshot({ path: shot('01b-nl-plan-card-closeup.png') })

    await win.locator('[data-testid="approval-confirm"]').click()
    await win.getByText('导出功能已按计划实施完成').waitFor({ state: 'visible', timeout: 120_000 })
    await expect(win.locator(CARD)).toHaveCount(0)
    await win.screenshot({ path: shot('02-nl-after-approve.png') })

    // ── 对照：琐碎 NL 请求不出计划卡 ──
    await sendPrompt('欢迎语里有个错别字，帐号的帐写错了')
    await win.getByText('不需要走计划模式').waitFor({ state: 'visible', timeout: 120_000 })
    await expect(win.locator(CARD)).toHaveCount(0)
    await win.screenshot({ path: shot('03-trivial-no-card.png') })
  } finally {
    await cleanup()
  }
})
