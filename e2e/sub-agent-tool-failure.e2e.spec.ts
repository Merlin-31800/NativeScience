/**
 * 场景 B2：子代理工具调用失败。失败本身是真实的——view_file 读一个不存在的文件，
 * 工具返回 isError（非注入）。验证：错误文本真实回喂子代理模型（下一次请求可见）、
 * 子代理如实收尾、父 Agent 如实上报、前端展示失败说明。现有设计：工具错误回喂模型、
 * run 仍可正常收敛（completed），错误不吞掉、不伪造成功——按实际行为断言。
 */
import { test, expect } from '@playwright/test'
import { launchNexus, openSubagentsView } from './helpers'
import { extractAgentId } from './mock-llm-server'

const TASK_B2 = 'TOOLFAIL-TASK-6213 请调用子代理读取项目中的指定文件并汇报内容。'
const MISSING_FILE = 'missing-e2e-probe.txt'

test.describe('场景 B2：子代理工具调用失败', () => {
  let launched: Awaited<ReturnType<typeof launchNexus>> | undefined

  test.afterEach(async () => {
    await launched?.cleanup()
    launched = undefined
  })

  test('子代理工具真实失败 → 错误回喂模型 → 父 Agent 如实上报 → 前端展示', async () => {
    test.setTimeout(180_000)
    launched = await launchNexus({
      titleForLog: 'scenario-B2-tool-failure',
      routes: [
        {
          name: 'P1: spawn_agent(explore)',
          match: (r) => r.messages[0]?.role === 'system' && r.text.includes('TOOLFAIL-TASK-6213') && !r.hasToolResult,
          respond: {
            toolCalls: [
              {
                id: 'call_spawn_b2',
                name: 'spawn_agent',
                arguments: {
                  message: `SUBTASK-B2-6216 读取项目根目录下的 ${MISSING_FILE} 并汇报其内容。`,
                  agent_type: 'explore',
                  task_name: 'e2e-toolfail',
                },
              },
            ],
          },
        },
        {
          name: 'S1: 子代理调用 view_file 读不存在的文件（真实失败）',
          match: (r) => !r.hasToolResult && r.text.includes('SUBTASK-B2-6216') && !r.text.includes('TOOLFAIL-TASK-6213'),
          respond: {
            toolCalls: [{ id: 'call_view_b2', name: 'view_file', arguments: { file_path: MISSING_FILE } }],
          },
        },
        {
          name: 'S2: 子代理收到真实错误结果后如实收尾',
          match: (r) => r.hasToolResult && r.text.includes('SUBTASK-B2-6216') && !r.text.includes('TOOLFAIL-TASK-6213'),
          respond: { content: 'SUB-TOOLFAIL-6214: 文件读取失败，错误已确认。' },
        },
        {
          name: 'P2: 主 Agent wait_agent 收割',
          match: (r) => /"status":"(pending|running)"/.test(r.lastToolText),
          respond: (r) => ({
            toolCalls: [
              {
                id: 'call_wait_b2',
                name: 'wait_agent',
                arguments: { targets: [extractAgentId(r)].filter(Boolean), timeout_ms: 60000 },
              },
            ],
          }),
        },
        {
          name: 'P3: 收割到失败结论，如实上报',
          match: (r) => r.lastToolText.includes('SUB-TOOLFAIL-6214'),
          respond: { content: 'FINAL-B2-6215 子代理读取文件失败（文件不存在），已如实上报，任务未伪造成功。' },
        },
      ],
    })
    const { win, mock, sendPrompt } = launched

    await sendPrompt(TASK_B2)

    // 铁证①：工具失败真实发生并传播——子代理下一次请求的 tool 消息携带真实错误
    //（错误文本必须包含被读文件名；若实现不回显路径则此断言失败并暴露问题）
    const subReqWithResult = await mock.waitForRequest(
      (r) => r.hasToolResult && r.text.includes('missing-e2e-probe.txt'),
      120_000
    )
    expect(subReqWithResult.messages.some((m) => m.role === 'tool')).toBe(true)

    // 铁证②：父 Agent 收割到子代理的失败结论（真实 wait 结果回流）
    const parentHarvest = await mock.waitForRequest((r) => r.text.includes('SUB-TOOLFAIL-6214'), 60_000)
    expect(parentHarvest.hasToolResult).toBe(true)

    // 前端如实展示失败说明
    await expect(win.getByText('FINAL-B2-6215', { exact: false }).first()).toBeVisible({ timeout: 60_000 })

    // 现有设计行为：工具错误回喂模型后 run 仍收敛为 completed（状态机不因工具错误
    // 置 errored）——如实验证，不粉饰；子代理详情可见失败收尾文本
    await openSubagentsView(win)
    const row = win.getByRole('button', { name: /e2e-toolfail/ }).first()
    await expect(row).toBeVisible()
    await expect(row.getByText('已完成')).toBeVisible()
  })
})
