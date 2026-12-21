import { create } from 'zustand'
import type { SubagentUiEntry } from '@shared/types'
import { useLayoutStore } from '../workspace/layout-store'
import { collectAllPanes } from '../workspace/layout-model'
import type { TabTarget } from '../workspace/layout-model'

/**
 * R9 子代理 UI 状态:跨会话聚合列表(侧栏徽标 + 主视图)+ 单代理详情轮询
 * (子代理 pane)。数据源为宿主 IPC subagents.list / subagents.detail——
 * 子代理生命周期事件目前只走模型上下文(契约 §8.3),UI 侧用轻量轮询。
 */

interface SubagentsState {
  agents: SubagentUiEntry[]
  loadFailed: boolean
  loading: boolean
  /** 活跃(running/pending)数量,侧栏徽标用。 */
  liveCount: number
  load: () => Promise<void>
}

let inFlight: Promise<void> | undefined
export const useSubagentsStore = create<SubagentsState>((set) => ({
  agents: [],
  loadFailed: false,
  loading: false,
  liveCount: 0,
  load: () => {
    if (inFlight) return inFlight
    set({ loading: true })
    inFlight = Promise.resolve().then(async () => {
      const agents = await window.electronAPI?.listSubagents?.()
      if (!agents) throw new Error('Subagents unavailable')
      const liveCount = agents.filter(a => a.status === 'running' || a.status === 'pending').length
      set({ agents, liveCount, loadFailed: false })
    }).catch(() => set({ loadFailed: true })).finally(() => {
      inFlight = undefined
      set({ loading: false })
    })
    return inFlight
  },
}))

/** 轮询器:视图挂载时启动、卸载时停止(多处挂载引用计数)。 */
let pollTimer: ReturnType<typeof setInterval> | undefined
let refCount = 0

export function startSubagentsPolling(intervalMs = 2000): () => void {
  refCount += 1
  if (!pollTimer) {
    void useSubagentsStore.getState().load()
    pollTimer = setInterval(() => void useSubagentsStore.getState().load(), intervalMs)
  }
  return () => {
    refCount -= 1
    if (refCount <= 0 && pollTimer) {
      clearInterval(pollTimer)
      pollTimer = undefined
      refCount = 0
    }
  }
}

/**
 * 在多 pane 布局中打开(或聚焦)一个子代理详情 tab——ZCode 侧栏语义：
 * 1. 已开同一子代理 → 聚焦复用(openTab 去重)；
 * 2. 已有子代理宿主 pane(含任意 subagent tab)→ 在其中新增/聚焦 tab(同侧多子代理聚合)；
 * 3. 否则在聚焦 pane 的**右侧分屏**打开——点击子代理即右侧实时看到它在做什么。
 */
export function openSubagentPane(sessionId: string, agentId: string): void {
  const store = useLayoutStore.getState()
  const target: TabTarget = { kind: 'subagent', sessionId, agentId }
  const panes = collectAllPanes(store.layout.root)

  const host = panes.find((p) => p.tabs.some((t) => t.target.kind === 'subagent'))
  if (host) {
    store.openTab(target, { paneId: host.id })
    return
  }

  const focused = panes.find((p) => p.id === store.layout.focusedPaneId) ?? panes[0]
  if (!focused || store.splitPane(focused.id, 'right', { target }) === null) {
    store.openTab(target) // 无 pane 或分屏失败兜底：当前 pane 开 tab
  }
}

/** 从工具调用/结果中解析 agent_id(spawn 结果 JSON / *_agent 参数 target)。 */
export function extractAgentIdFromToolCall(
  toolName: string,
  args: unknown,
  resultOutput?: string
): string | null {
  const name = String(toolName || '')
  if (name === 'spawn_agent' || name === 'Agent') {
    if (resultOutput) {
      const m = /"agent_id"\s*:\s*"([0-9a-f-]+)"/.exec(resultOutput)
      if (m) return m[1]
    }
    return null
  }
  if (name === 'send_message' || name === 'interrupt_agent' || name === 'close_agent') {
    const target = (args as { target?: string } | undefined)?.target
    return typeof target === 'string' && target ? target : null
  }
  if (name === 'wait_agent') {
    const targets = (args as { targets?: string[] } | undefined)?.targets
    return Array.isArray(targets) && targets.length === 1 ? targets[0] : null
  }
  return null
}

/** 当前聚焦 chat pane 的会话 id(工具行点击时定位归属会话)。 */
export function resolveFocusedChatSessionId(): string | null {
  const { layout } = useLayoutStore.getState()
  const panes = collectAllPanes(layout.root)
  const focused = panes.find((p) => p.id === layout.focusedPaneId) ?? panes[0]
  const chatTab =
    focused?.tabs.find((t) => t.target.kind === 'chat') ??
    panes.flatMap((p) => p.tabs).find((t) => t.target.kind === 'chat')
  return chatTab && chatTab.target.kind === 'chat' ? chatTab.target.sessionId : null
}
