/**
 * 场景 C：执行状态与前端渲染一致性 + 会话/子代理持久化设计验证。
 * - 运行中：子代理视图出现「运行中」分区与该行（轮询通道，符合现有设计）
 * - 完成后：行转入「已结束」，详情 pane 展示真实转录
 * - 应用重启（同一 userData）：子代理列表与转录从磁盘只读还原（R10 O2 链路）
 * 预期行为以项目实际设计为准：状态经 1.5-3s 轮询更新，非实时推送。
 */
import { test, expect } from '@playwright/test'
import { _electron as electron } from 'playwright-core'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchNexus, openSubagentsView, backToChat, type LaunchedApp } from './helpers'
import { extractAgentId } from './mock-llm-server'

const TASK_C = 'TASK-C-8811 请调用子代理检索并分析当前项目的目录结构并总结。'

test.describe('场景 C：执行状态与前端渲染', () => {
  let launched: LaunchedApp | undefined

  test.afterEach(async () => {
    await launched?.cleanup()
    launched = undefined
  })

  test('运行中/已结束状态一致，重启后子代理列表与转录从磁盘还原', async () => {
    test.setTimeout(240_000)
    launched = await launchNexus({
      titleForLog: 'scenario-C-ui-state',
      routes: [
        {
          name: 'P1: spawn_agent(explore)',
          match: (r) => r.messages[0]?.role === 'system' && r.text.includes('TASK-C-8811') && !r.hasToolResult,
          respond: {
            toolCalls: [
              {
                id: 'call_spawn_c',
                name: 'spawn_agent',
                arguments: {
                  message: 'SUBTASK-C-8812 列出当前目录文件并总结（UI 状态观察任务）。',
                  agent_type: 'explore',
                  task_name: 'e2e-uistate',
                },
              },
            ],
          },
        },
        {
          name: 'S1: 子代理首轮（延迟 6s 制造「运行中」观察窗口）',
          match: (r) => !r.hasToolResult && r.text.includes('SUBTASK-C-8812') && !r.text.includes('TASK-C-8811'),
          respond: {
            delayMs: 6000,
            toolCalls: [{ id: 'call_listdir_c', name: 'list_directory', arguments: { dirPath: '.' } }],
          },
        },
        {
          name: 'S2: 子代理收尾',
          match: (r) => r.hasToolResult && r.text.includes('SUBTASK-C-8812') && !r.text.includes('TASK-C-8811'),
          respond: { content: 'EXPLORE-C-DONE: 目录列表已获取。' },
        },
        {
          name: 'P2: wait_agent 收割',
          match: (r) => /"status":"(pending|running)"/.test(r.lastToolText),
          respond: (r) => ({
            toolCalls: [
              {
                id: 'call_wait_c',
                name: 'wait_agent',
                arguments: { targets: [extractAgentId(r)].filter(Boolean), timeout_ms: 60000 },
              },
            ],
          }),
        },
        {
          name: 'P3: 最终总结',
          match: (r) => r.lastToolText.includes('EXPLORE-C-DONE'),
          respond: { content: 'FINAL-C-8821 子代理检索完成：目录结构已分析。' },
        },
      ],
    })
    const { app, win, sendPrompt, userDataDir, workspaceDir } = launched

    await sendPrompt(TASK_C)

    // ① 提交后运行期：子代理视图出现「运行中」分区与该行（6s 窗口内轮询可见）
    await openSubagentsView(win)
    const row = win.getByRole('button', { name: /e2e-uistate/ }).first()
    await expect(row).toBeVisible()
    await expect(row.getByText('运行中')).toBeVisible({ timeout: 10_000 })

    await expect(row.getByText('已完成')).toBeVisible({ timeout: 15_000 })
    // ③ 从聊天流的子代理工具行打开详情 pane（用户真实路径），断言真实转录渲染
    await backToChat(win)
    await expect(win.getByText('FINAL-C-8821', { exact: false }).first()).toBeVisible({ timeout: 60_000 })
    await win.getByTitle('查看子代理详情(多 pane)').first().click()
    await expect(win.getByText('EXPLORE-C-DONE', { exact: false }).first()).toBeVisible({ timeout: 15_000 })

    // ④ 应用重启（同一 userData；引擎不存在 → 磁盘只读还原，R10 O2 链路）
    await app.close()
    const app2 = await electron.launch({
      // 重启后引擎不存在，必须用绝对路径指向构建产物（同 helpers，cwd=临时工作区）
      args: [join(dirname(fileURLToPath(import.meta.url)), '..', 'out', 'main', 'index.js')],
      cwd: workspaceDir,
      env: { ...process.env, NEXUS_TEST_USERDATA: userDataDir },
    })
    try {
      const win2 = await app2.firstWindow()
      await win2.waitForLoadState('domcontentloaded')
      await win2.locator('textarea').first().waitFor({ state: 'visible', timeout: 30_000 })
      await openSubagentsView(win2)
      const restoredRow = win2.getByRole('button', { name: /e2e-uistate/ }).first()
      await expect(restoredRow).toBeVisible({ timeout: 20_000 })
      await expect(restoredRow.getByText('已完成')).toBeVisible()
      // 回到聊天（会话恢复含子代理工具行），从工具行打开 pane——引擎已不存在，
      // 详情经磁盘转录只读还原（R10 O2 链路）
      await backToChat(win2)
      await win2.getByTitle('查看子代理详情(多 pane)').first().click()
      await expect(win2.getByText('EXPLORE-C-DONE', { exact: false }).first()).toBeVisible({ timeout: 20_000 })
    } finally {
      await app2.close().catch(() => {})
    }
  })
})
