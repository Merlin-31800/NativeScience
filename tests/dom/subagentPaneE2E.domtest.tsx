// @vitest-environment happy-dom
/**
 * 子代理右分屏交互 E2E(ZCode 侧栏语义)——渲染层全链路,唯一 mock 边界是
 * Electron IPC(window.electronAPI):
 *
 *   链路 A(聊天流): sessionEventBus 真实事件(含 agentTool 真实输出格式
 *     `[Subagent … Response (completed)]:…\n[subagent] {"agent_id":…}`)
 *     → chat reducer → ChatPane/ChatTimeline/ActionStepRow 真实解析 agent_id
 *     → 点击"子代理"按钮 → openSubagentPane → layout 真实右侧分屏
 *     → tab-registry → SubagentPane 真实轮询 detail 渲染实时对话。
 *
 *   链路 B(侧栏): SubagentsView 轮询 listSubagents → 点击列表项 → 同一
 *     分屏链路;第二个子代理聚合同一宿主 pane;重复点击去重聚焦。
 */
import React from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, fireEvent, screen, act, waitFor, within } from '@testing-library/react'
import { SplitRenderer } from '../../src/renderer/src/workspace/SplitRenderer'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { registerBuiltinTabs } from '../../src/renderer/src/workspace/pane-content'
import { PaneHostContext } from '../../src/renderer/src/workspace/pane-host-context'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'
import { sessionEventBus } from '../../src/renderer/src/utils/sessionEventBus'
import { SubagentsView } from '../../src/renderer/src/components/SubagentsView'
import { useSubagentsStore } from '../../src/renderer/src/stores/subagentsStore'
import type { AgentEvent, SubagentUiDetail, SubagentUiEntry } from '../../../src/shared/types'

registerBuiltinTabs()

function host() {
  const value = {
    workspace: 'D:/Agent',
    providers: [],
    currentModelId: 'm',
    currentProviderId: 'p',
    onModelChange: () => {},
    permissionMode: 'bypass' as const,
    onPermissionModeChange: () => {},
    onOpenSettings: () => {},
    onRequestWordDrawer: () => {},
    notifyFilesDirty: () => {}
  }
  return value as React.ComponentProps<typeof PaneHostContext.Provider>['value']
}

function renderTree(extra?: React.ReactNode) {
  return render(
    <PaneHostContext.Provider value={host()}>
      {extra}
      <SplitRenderer
        onSplit={(position, paneId) =>
          useLayoutStore.getState().splitPane(paneId, position, { target: { kind: 'new_tab' } })
        }
      />
    </PaneHostContext.Provider>
  )
}

function subagentHostPane() {
  return collectAllPanes(useLayoutStore.getState().layout.root).find((p) =>
    p.tabs.some((t) => t.target.kind === 'subagent')
  )!
}

beforeEach(() => {
  useLayoutStore.setState({ ...useLayoutStore.getInitialState(), hydrated: true })
  useSubagentsStore.setState({ agents: [], liveCount: 0 })
  window.localStorage.clear()
})

describe('E2E 聊天流:Agent 工具行 → 右侧分屏实时对话', () => {
  it('点击工具行"子代理"按钮:agentTool 真实输出被解析,右分屏打开并轮询渲染子代理对话', async () => {
    const agentId = 'e2eaaaa-1111-2222-3333-444444444444'
    const detail: SubagentUiDetail = {
      agent_id: agentId,
      agent_type: 'Explore',
      task_name: '扫描布局实现',
      status: 'running',
      created_at: Date.now(),
      messages: [
        { role: 'user', content: '读取 layout-model.ts' },
        { role: 'assistant', content: '正在读取文件…' }
      ]
    }
    const subagentDetail = vi.fn(async () => detail)
    ;(window as any).electronAPI = { ...(window as any).electronAPI, subagentDetail }

    renderTree()
    const p0 = collectAllPanes(useLayoutStore.getState().layout.root)[0]
    const sidA = (p0.tabs[0].target as { sessionId: string }).sessionId

    // 灌入真实事件流;工具结果使用 agentTool 的真实输出格式(含 [subagent] 元数据行)
    await act(async () => {
      sessionEventBus.ingestBatch([
        { sessionId: sidA, seq: 1, event: { type: 'start_turn', prompt: '派个子代理', turnId: 't1' } as unknown as AgentEvent },
        {
          sessionId: sidA,
          seq: 2,
          event: {
            type: 'tool_call_start',
            toolCall: { id: 'call_1', name: 'Agent', arguments: { subagent_type: 'Explore', prompt: '扫描布局实现' } }
          }
        },
        {
          sessionId: sidA,
          seq: 3,
          event: {
            type: 'tool_call_complete',
            result: {
              toolCallId: 'call_1',
              name: 'Agent',
              output: `[Subagent Explore Response (completed)]:\n扫描完成\n[subagent] {"agent_id": "${agentId}", "status": "completed"}`,
              isError: false
            }
          }
        },
        { sessionId: sidA, seq: 4, event: { type: 'status_change', status: 'completed' } }
      ])
      await new Promise((r) => setTimeout(r, 100))
    })

    // 工具行出现"子代理"直达入口(agentTool 输出被 ActionStepRow 真实解析出 agent_id)
    const btn = await screen.findByTitle('查看子代理详情(多 pane)')
    fireEvent.click(btn)

    // 布局:右分屏,子代理 tab 归属当前聚焦 chat 会话,焦点落右 pane
    const panes = collectAllPanes(useLayoutStore.getState().layout.root)
    expect(panes.length).toBe(2)
    const hostPane = subagentHostPane()
    const target = hostPane.tabs[0].target as { kind: string; sessionId: string; agentId: string }
    expect(target).toMatchObject({ kind: 'subagent', sessionId: sidA, agentId })
    expect(useLayoutStore.getState().layout.focusedPaneId).toBe(hostPane.id)

    // tab chip 标题来自注册表(子代理 + id 前缀)
    expect(screen.getByTestId(`tab-${hostPane.tabs[0].tabId}`).textContent).toContain('子代理')

    // SubagentPane 真实挂载并轮询 host detail → 渲染子代理实时对话时间线
    await waitFor(() => expect(screen.getByText('正在读取文件…')).toBeTruthy())
    expect(subagentDetail).toHaveBeenCalledWith(sidA, agentId)
    expect(screen.getByText('扫描布局实现')).toBeTruthy() // 头部任务名
  })
})

describe('E2E 侧栏:子代理列表 → 右侧分屏 / 聚合 / 去重', () => {
  const A = 'aaaaaaaa-0000-0000-0000-000000000001'
  const B = 'bbbbbbbb-0000-0000-0000-000000000002'

  function entry(agentId: string, task: string): SubagentUiEntry {
    return { agent_id: agentId, agent_type: 'general-purpose', task_name: task, status: 'running', created_at: Date.now(), session_id: 'sess-list' }
  }

  function detailOf(agentId: string, task: string, doing: string): SubagentUiDetail {
    return {
      agent_id: agentId,
      agent_type: 'general-purpose',
      task_name: task,
      status: 'running',
      created_at: Date.now(),
      messages: [
        { role: 'user', content: `${task} 请开始` },
        { role: 'assistant', content: doing }
      ]
    }
  }

  function mockIpc(entries: SubagentUiEntry[], details: Record<string, SubagentUiDetail>) {
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      listSubagents: async () => entries,
      subagentDetail: async (_sid: string, agentId: string) => details[agentId] ?? null
    }
  }

  it('点击列表项 → 右侧分屏实时对话;第二个子代理聚合同面板;重复点击去重聚焦', async () => {
    mockIpc(
      [entry(A, '任务A'), entry(B, '任务B')],
      { [A]: detailOf(A, '任务A', 'A 正在分析布局'), [B]: detailOf(B, '任务B', 'B 正在跑测试') }
    )
    renderTree(
      <div data-testid="subagents-sidebar">
        <SubagentsView onBackToChat={() => {}} />
      </div>
    )
    // 列表项点击要限定在侧栏容器内查询——打开详情后 pane 头部也会显示同名任务
    const sidebar = () => within(screen.getByTestId('subagents-sidebar'))

    // 轮询首轮加载出列表
    fireEvent.click(await sidebar().findByText('任务A'))

    // 右分屏 + SubagentPane 实时对话
    expect(collectAllPanes(useLayoutStore.getState().layout.root).length).toBe(2)
    await waitFor(() => expect(screen.getByText('A 正在分析布局')).toBeTruthy())

    // 第二个子代理:复用同一宿主 pane 追加 tab,不再分屏
    fireEvent.click(sidebar().getByText('任务B'))
    expect(collectAllPanes(useLayoutStore.getState().layout.root).length).toBe(2)
    const hostPane = subagentHostPane()
    expect(hostPane.tabs.filter((t) => t.target.kind === 'subagent').length).toBe(2)
    await waitFor(() => expect(screen.getByText('B 正在跑测试')).toBeTruthy())

    // 同一子代理重复点击:去重聚焦,不新增 tab
    fireEvent.click(sidebar().getByText('任务A'))
    expect(collectAllPanes(useLayoutStore.getState().layout.root).length).toBe(2)
    expect(subagentHostPane().tabs.length).toBe(2)
    const tabOfA = subagentHostPane().tabs.find(
      (t) => t.target.kind === 'subagent' && (t.target as { agentId: string }).agentId === A
    )!
    expect(subagentHostPane().focusedTabId).toBe(tabOfA.tabId)
  })
})
