/**
 * 场景 B1：子代理网络/LLM 挂起 → 超时识别 → 按现有设计降级（无重试机制，如实验证）。
 * 故障注入点：Mock LLM 对子代理请求发头不发包（流挂起）——这是用户允许的
 * 「模拟网络超时」边界。其余链路真实：wait_agent 的 [10s,1h] clamp 超时、
 * interrupt_agent 中止、终态 interrupted、前端失败态渲染全部走真实代码。
 */
import { test, expect } from '@playwright/test'
import { launchNexus, openSubagentsView } from './helpers'
import { extractAgentId } from './mock-llm-server'

const TASK_B1 = 'HANG-TASK-4112 请调用子代理执行一个长任务（模拟远端无响应）。'

test.describe('场景 B1：子代理挂起与超时降级', () => {
  let launched: Awaited<ReturnType<typeof launchNexus>> | undefined

  test.afterEach(async () => {
    await launched?.cleanup()
    launched = undefined
  })

  test('子代理流挂起 → wait_agent 超时 → 主 Agent 中止 → 前端展示已中断', async () => {
    test.setTimeout(180_000)
    launched = await launchNexus({
      titleForLog: 'scenario-B1-timeout',
      routes: [
        {
          name: 'P1: spawn_agent(general)',
          match: (r) => r.messages[0]?.role === 'system' && r.text.includes('HANG-TASK-4112') && !r.hasToolResult,
          respond: {
            toolCalls: [
              {
                id: 'call_spawn_b1',
                name: 'spawn_agent',
                arguments: { message: 'HANG-SUBTASK-4113 持续等待即可，不要执行任何工具。', agent_type: 'general', task_name: 'e2e-hang' },
              },
            ],
          },
        },
        {
          name: 'S1: 子代理请求流挂起（故障注入：网络/LLM 无响应）',
          match: (r) => !r.hasToolResult && r.text.includes('HANG-SUBTASK-4113') && !r.text.includes('HANG-TASK-4112'),
          respond: { hang: true },
        },
        {
          name: 'P2: 主 Agent wait_agent 等待（clamp 后最小 10s 超时）',
          match: (r) => /"status":"(pending|running)"/.test(r.lastToolText),
          respond: (r) => ({
            toolCalls: [
              {
                id: 'call_wait_b1',
                name: 'wait_agent',
                arguments: { targets: [extractAgentId(r)].filter(Boolean), timeout_ms: 10000 },
              },
            ],
          }),
        },
        {
          name: 'P3: 超时确认后 interrupt_agent 中止',
          match: (r) => r.lastToolText.includes('"timed_out":true'),
          respond: (r) => ({
            toolCalls: [
              {
                id: 'call_intr_b1',
                name: 'interrupt_agent',
                arguments: { target: extractAgentId(r) },
              },
            ],
          }),
        },
        {
          name: 'P4: 中止确认，向用户如实说明',
          match: (r) => r.lastToolText.includes('"status":"interrupted"'),
          respond: { content: 'TIMEOUT-HANDLED-5152 子代理执行超时无响应，系统已中断该任务，未产生结果。' },
        },
      ],
    })
    const { win, mock, sendPrompt } = launched

    await sendPrompt(TASK_B1)

    // 铁证①：wait_agent 真实超时——父 Agent 收到 timed_out:true（10s clamp 生效）
    const timedOut = await mock.waitForRequest((r) => r.text.includes('"timed_out":true'), 90_000)
    expect(timedOut.hasToolResult).toBe(true)

    // 铁证②：interrupt_agent 真实中止——interrupt 快照 status=interrupted 回到父请求
    await mock.waitForRequest((r) => r.text.includes('"status":"interrupted"'), 30_000)

    // 前端如实展示降级说明，而非伪造成功
    await expect(win.getByText('TIMEOUT-HANDLED-5152', { exact: false }).first()).toBeVisible({ timeout: 60_000 })

    // 子代理视图：状态收敛为「已中断」（现有设计：无自动重试，中止即终态）
    await openSubagentsView(win)
    const row = win.getByRole('button', { name: /e2e-hang/ }).first()
    await expect(row).toBeVisible()
    await expect(row.getByText('已中断')).toBeVisible()
  })
})
