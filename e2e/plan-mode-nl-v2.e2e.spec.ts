/**
 * 计划模式自然语言旅程 v2：用户口语化输入，不带任何「规划」字样——触发与否全在
 * mock 策略层分歧（管线照真）：模糊诉求 → AskUserQuestion 追问卡（含作答回流）；
 * 复杂功能 → 模型自发 EnterPlanMode/Read/ExitPlanMode → 计划卡；琐碎修改 → 直答无卡。
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g plan-mode-nl-v2
 */
import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchNexus } from './helpers'
import type { MockRoute, RecordedRequest } from './mock-llm-server'

const SCREEN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-results', 'plan-mode-nl-v2-screens')
const CARD = '[data-testid="agent-permission-card"]'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

test('计划模式 NL v2：模糊追问 / 复杂自发进计划 / 琐碎直答', async () => {
  mkdirSync(SCREEN_DIR, { recursive: true })
  const shot = (name: string) => join(SCREEN_DIR, name)

  const { win, mock, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'plan-mode-nl-v2',
    routes: [
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '导出功能旅程' } },
      {
        name: 'NL-模糊导不出',
        match: (req) => lastUserText(req).includes('导不出来'),
        respond: (req) => {
          const last = req.messages[req.messages.length - 1]
          if (last?.role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'AskUserQuestion',
                  arguments: {
                    questions: [
                      {
                        question: '是哪个报表导不出来？',
                        header: '范围',
                        options: [
                          { label: '设置页的使用报告', description: '设置页里的导出入口' },
                          { label: '工作区的统计报表', description: '侧栏统计视图的报表' },
                        ],
                      },
                    ],
                  },
                },
              ],
            }
          }
          return { content: '明白了，是设置页的使用报告——已定位并修复导出按钮无响应的问题。' }
        },
      },
      {
        name: 'NL-导出使用报告',
        match: (req) => lastUserText(req).includes('导出使用报告'),
        respond: (req) => {
          const last = req.messages[req.messages.length - 1]
          if (last?.role !== 'tool') return { toolCalls: [{ name: 'EnterPlanMode', arguments: {} }] }
          if (req.lastToolText.includes('Entered plan mode')) {
            return { toolCalls: [{ name: 'Read', arguments: { file_path: 'notes/readme.md' } }] }
          }
          if (req.lastToolText.includes('User has approved your plan')) {
            return { content: '报告导出功能做完了：入口在设置页，产物是 Markdown，运营可以直接发。' }
          }
          return {
            toolCalls: [
              {
                name: 'ExitPlanMode',
                arguments: {
                  plan: [
                    '# 设置页「导出使用报告」实施计划',
                    '',
                    '## 实施步骤',
                    '1. 设置页新增导出入口（复用现有设置行组件）',
                    '2. 报告含会话数、工具调用次数，输出 Markdown 到 outputs/',
                    '3. 回归测试：导出文件存在且字段齐全',
                  ].join('\n'),
                },
              },
            ],
          }
        },
      },
      {
        name: 'NL-琐碎错别字',
        match: (req) => lastUserText(req).includes('帐号'),
        respond: { content: '一行文案修正，不用小题大做：把「帐号」改成「账号」就好。' },
      },
    ],
  })

  try {
    // ── ① 模糊诉求 → 追问卡（用户作答回流）──
    await sendPrompt('报表好像导不出来，帮我弄一下')
    const card = win.locator(CARD)
    await card.waitFor({ state: 'visible', timeout: 120_000 })
    await win.getByText('是哪个报表导不出来？').waitFor({ state: 'visible', timeout: 20_000 })
    await win.screenshot({ path: shot('01-ask-card-full.png') })
    await card.screenshot({ path: shot('01b-ask-card-closeup.png') })

    await win.locator('[role="option"]').filter({ hasText: '设置页的使用报告' }).first().click()
    await win.locator('[data-testid="approval-confirm"]').click()
    await win.getByText('已定位并修复导出按钮无响应').waitFor({ state: 'visible', timeout: 120_000 })
    const answeredReq = mock.requests.find((r) => r.lastToolText.includes('User has answered your questions'))
    expect(answeredReq).toBeTruthy()

    // ── ② 复杂功能（未提规划）→ 自发进计划模式 → 计划卡 ──
    await sendPrompt('设置页加一个导出使用报告的功能，运营那边要用')
    await card.waitFor({ state: 'visible', timeout: 120_000 })
    await win.getByText('实施步骤').waitFor({ state: 'visible', timeout: 20_000 })

    const nlReq = mock.requests.find((r) => lastUserText(r).includes('导出使用报告') && r.tools.length > 0)
    expect(nlReq).toBeTruthy()
    for (const t of ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']) expect(nlReq!.tools).toContain(t)

    await win.screenshot({ path: shot('02-plan-card-full.png') })
    await card.screenshot({ path: shot('02b-plan-card-closeup.png') })

    await win.locator('[data-testid="approval-confirm"]').click()
    await win.getByText('报告导出功能做完了').waitFor({ state: 'visible', timeout: 120_000 })
    await expect(card).toHaveCount(0)
    await win.screenshot({ path: shot('03-after-approve.png') })

    // ── ③ 琐碎修改 → 直答无卡 ──
    await sendPrompt('欢迎语里「帐号」写错了')
    await win.getByText('不用小题大做').waitFor({ state: 'visible', timeout: 120_000 })
    await expect(card).toHaveCount(0)
    await win.screenshot({ path: shot('04-trivial-no-card.png') })
  } finally {
    await cleanup()
  }
})
