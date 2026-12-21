/**
 * 场景 A：正常业务链路。
 * 用户在聊天输入自然语言任务 → 主 Agent（真实 query 循环）执行 spawn_agent 调度 →
 * 子代理（真实独立 query 循环 + 角色工具面）真实执行 list_directory（临时工作区）
 * → 真实工具结果回流子代理 LLM 请求 → wait_agent 真实收割 → 父 Agent 总结 →
 * SSE 事件流经真实 IPC 到前端渲染。
 *
 * 唯一 Mock：LLM Provider（本地脚本化 SSE 服务）。断言铁证：子代理第 2 次请求的
 * messages 中包含真实目录列表（预埋文件名），前端最终文本完整渲染。
 */
import { test, expect } from '@playwright/test'
import { launchNexus, MARKER_ALPHA, MARKER_BETA, openSubagentsView } from './helpers'
import { extractAgentId } from './mock-llm-server'

const TASK_A = 'TASK-A-9137 请调用子代理检索并分析当前项目的目录结构，找出核心模块，并总结各模块之间的关系。'
const SUBTASK_A = 'SUBTASK-A-9521 列出当前目录全部文件，指出哪些是核心模块文件并给出一句关系总结。'

test.describe('场景 A：正常业务链路', () => {
  let launched: Awaited<ReturnType<typeof launchNexus>> | undefined

  test.afterEach(async () => {
    await launched?.cleanup()
    launched = undefined
  })

  test('主 Agent 调度子代理 → 子代理真实执行工具 → SSE 结果回传并渲染', async () => {
    test.setTimeout(180_000)
    // 路由按内容标记区分角色：父回合请求含 TASK-A（+工具结果演进），子代理请求
    // 只含 SUBTASK-A（子代理上下文隔离，看不到 TASK-A）；首轮 [user] 单消息请求是
    // 会话标题生成等辅助调用，走兜底路由。
    launched = await launchNexus({
      titleForLog: 'scenario-A-happy-path',
      routes: [
        {
          name: 'P1: 主 Agent 决定 spawn_agent(explore)',
          match: (r) =>
            r.messages[0]?.role === 'system' && r.text.includes('TASK-A-9137') && !r.hasToolResult,
          respond: {
            toolCalls: [
              {
                id: 'call_spawn_a',
                name: 'spawn_agent',
                arguments: { message: SUBTASK_A, agent_type: 'explore', task_name: 'e2e-explore' },
              },
            ],
          },
        },
        {
          name: 'P2: 主 Agent 看到 spawn 结果后 wait_agent 收割',
          match: (r) => /"status":"(pending|running)"/.test(r.lastToolText),
          respond: (r) => ({
            toolCalls: [
              {
                id: 'call_wait_a',
                name: 'wait_agent',
                arguments: { targets: [extractAgentId(r)].filter(Boolean), timeout_ms: 60000 },
              },
            ],
          }),
        },
        {
          name: 'P3: 收割到子代理真实结果，输出最终总结',
          match: (r) => r.lastToolText.includes('EXPLORE-A-DONE'),
          respond: {
            content: 'FINAL-OK-7719 子代理已检索目录：核心模块为 alpha-e2e.txt 与 beta-e2e.txt，均归属于 notes 之外的项目根。',
          },
        },
        {
          name: 'S1: 子代理首轮调用 list_directory（延迟制造运行窗口）',
          match: (r) => !r.hasToolResult && r.text.includes('SUBTASK-A-9521') && !r.text.includes('TASK-A-9137'),
          respond: {
            delayMs: 1500,
            toolCalls: [{ id: 'call_listdir_a', name: 'list_directory', arguments: { dirPath: '.' } }],
          },
        },
        {
          name: 'S2: 子代理拿到真实目录列表后收尾',
          match: (r) => r.hasToolResult && r.text.includes('SUBTASK-A-9521') && !r.text.includes('TASK-A-9137'),
          respond: { content: 'EXPLORE-A-DONE: 已获取目录列表。' },
        },
        {
          name: '兜底: 标题生成/记忆抽取等辅助请求',
          match: () => true,
          respond: { content: 'Session' },
        },
      ],
    })
    const { win, mock, sendPrompt } = launched

    // 1-2. 用户真实输入并发送
    await sendPrompt(TASK_A)

    // 3. 铁证①：子代理真实执行了工具——它的下一次 LLM 请求携带真实 list_directory
    //    输出（预埋文件名只能来自真实文件系统遍历，而非预设文本）
    const subReqWithToolResult = await mock.waitForRequest(
      (r) =>
        r.hasToolResult && r.text.includes('SUBTASK-A-9521') && r.text.includes('alpha-e2e.txt'),
      120_000
    )
    expect(subReqWithToolResult.text).toContain('Directory:')
    expect(subReqWithToolResult.text).toContain('alpha-e2e.txt')
    expect(subReqWithToolResult.text).toContain('beta-e2e.txt')

    // 4. 铁证②：主 Agent 确实调度——spawn 工具结果（agent_id/status pending）出现在
    //    父 Agent 的下一次请求中
    const spawnDispatch = await mock.waitForRequest(
      (r) => r.text.includes('TASK-A-9137') && /"status":"(pending|running)"/.test(r.text),
      60_000
    )
    const agentId = extractAgentId(spawnDispatch)
    expect(agentId).toBeTruthy()

    // 5. 铁证③：SSE 流式响应真实发生且完成（父/子全部请求有帧且有 DONE）
    const p3 = await mock.waitForRequest(
      (r) => r.text.includes('TASK-A-9137') && r.text.includes('EXPLORE-A-DONE'),
      60_000
    )
    expect(p3.text).toContain('"timed_out":false')
    for (const r of mock.requests) {
      expect(r.servedFrames).toBeGreaterThan(0)
      expect(r.finished).toBe(true)
    }

    // 6. 前端真实渲染最终结果（DOM 可见 = 事件流已到达渲染层）
    await expect(win.getByText('FINAL-OK-7719', { exact: false }).first()).toBeVisible({ timeout: 60_000 })

    // 7. 子代理视图：该子代理进入「已结束」分区且状态为已完成
    await openSubagentsView(win)
    const finished = win.getByTestId('desktop-surface').locator('section').filter({
      has: win.getByRole('heading', { level: 3, name: '已结束', exact: true }),
    })
    const row = finished.getByRole('button', { name: /e2e-explore/ })
    await expect(row).toBeVisible()
    await expect(row.getByText(agentId!.slice(0, 8), { exact: true })).toBeVisible()
    await expect(row.getByText('主机子代理', { exact: true })).toBeVisible()
    await expect(row.getByText('已完成')).toBeVisible()
  })
})
