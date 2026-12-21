/**
 * provider 流超时 + 交互回合墙钟 E2E（P0 修复验收）。
 *
 * 故障注入：mock 路由 hang:true（发头不发包，流永久挂起——复现用户实测的
 * 「深度思考 N 秒后停在正在连接分析」）。修复前：回合永久挂死；修复后：
 *   场景 1  流 idle 超时（watchdog）→ AiTimeoutError → UI 错误文案 → 可继续对话（恢复）
 *   场景 2  交互回合墙钟 → manager.abort + fail → 「执行超时」终态 → 可继续对话
 * 超时经环境变量注入短值（NEXUS_AI_IDLE_TIMEOUT_MS / NEXUS_INTERACTIVE_TURN_TIMEOUT_MS）。
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g provider-hang-timeout
 */
import { test, expect } from '@playwright/test'
import { launchNexus } from './helpers'
import type { MockRoute, RecordedRequest } from './mock-llm-server'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

// 挂起只打本会话首个带工具的 LLM 请求（出错回合的 user 消息会与后续 prompt 合并，
// 按文本匹配会误中恢复回合——改按请求序号判定）
const hangRoute = (): MockRoute => ({
  name: 'HANG-FIRST-TURN',
  match: (req, ctx) => req.tools.length > 0 && ctx.requests.filter((r) => r.tools.length > 0).length === 1,
  respond: { hang: true },
})
const recoverRoute = (marker: string, reply: string): MockRoute => ({
  name: marker,
  match: (req) => lastUserText(req).includes(marker),
  respond: { content: reply },
})

test('provider 流挂起 → watchdog idle 超时 → 错误终态且可恢复', async () => {
  process.env.NEXUS_AI_IDLE_TIMEOUT_MS = '3000'
  const { win, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'provider-hang-idle-timeout',
    routes: [
      hangRoute(),
      recoverRoute('RECOVER-OK', '恢复验证：RECOVER-OK-DONE'),
    ],
  })
  try {
    await sendPrompt('请执行 HANG-MAIN：这条请求会挂起')
    // watchdog idle 3s 触发 → AiTimeoutError 文案出现在时间线
    await win.getByText('AI request timed out').first().waitFor({ state: 'visible', timeout: 30_000 })
    // 恢复能力：同一会话继续发消息，正常路由应答
    await sendPrompt('请执行 RECOVER-OK：直接回复就绪，不要调用任何工具')
    await win.getByText('RECOVER-OK-DONE').waitFor({ state: 'visible', timeout: 60_000 })
  } finally {
    delete process.env.NEXUS_AI_IDLE_TIMEOUT_MS
    await cleanup()
  }
})

test('provider 流挂起 → 交互回合墙钟 → 「执行超时」终态且可恢复', async () => {
  // idle 保持默认 180s（watchdog 不先触发），墙钟 8s 先到 → abort + fail
  process.env.NEXUS_INTERACTIVE_TURN_TIMEOUT_MS = '8000'
  const { win, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'provider-hang-wall-clock',
    routes: [
      hangRoute(),
      recoverRoute('WALL-RECOVER-OK', '墙钟恢复验证：WALL-RECOVER-OK-DONE'),
    ],
  })
  try {
    await sendPrompt('请执行 HANG-MAIN：这条请求会挂起')
    // 墙钟 8s：manager.abort + fail → 「执行超时」文案出现在时间线
    await win.getByText('执行超时').first().waitFor({ state: 'visible', timeout: 30_000 })
    // 恢复能力
    await sendPrompt('请执行 WALL-RECOVER-OK：直接回复就绪，不要调用任何工具')
    await win.getByText('WALL-RECOVER-OK-DONE').waitFor({ state: 'visible', timeout: 60_000 })
  } finally {
    delete process.env.NEXUS_INTERACTIVE_TURN_TIMEOUT_MS
    await cleanup()
  }
})
