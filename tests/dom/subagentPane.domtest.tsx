// @vitest-environment happy-dom
/**
 * 子代理详情打开逻辑（ZCode 侧栏语义）：
 * 1. 首次打开 → 聚焦 pane 右侧分屏，右 pane 承载 subagent tab；
 * 2. 第二个子代理 → 复用同一宿主 pane 追加 tab（不再分屏）；
 * 3. 同一子代理重复打开 → 去重聚焦（不新增 tab）。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'
import { openSubagentPane } from '../../src/renderer/src/stores/subagentsStore'

function resetLayout() {
  const st = useLayoutStore.getState()
  st.setHydrated()
  useLayoutStore.setState({ ...st.resetLayout(), hydrated: true } as any)
}

function subagentTabs() {
  const panes = collectAllPanes(useLayoutStore.getState().layout.root)
  return panes.map((p) => ({
    paneId: p.id,
    tabs: p.tabs.filter((t) => t.target.kind === 'subagent'),
  }))
}

describe('openSubagentPane（ZCode 右侧面板语义）', () => {
  beforeEach(() => {
    resetLayout()
  })

  it('首次打开：右侧分屏承载 subagent tab', () => {
    openSubagentPane('sess-1', 'agent-a')
    const panes = collectAllPanes(useLayoutStore.getState().layout.root)
    expect(panes.length).toBe(2) // 左原内容 + 右子代理
    const hosts = subagentTabs().filter((h) => h.tabs.length > 0)
    expect(hosts.length).toBe(1)
    expect(hosts[0].tabs[0].target).toMatchObject({ kind: 'subagent', agentId: 'agent-a' })
    // 右侧 pane 获得焦点
    expect(useLayoutStore.getState().layout.focusedPaneId).toBe(hosts[0].paneId)
  })

  it('第二个子代理：复用宿主 pane 追加 tab，不再分屏', () => {
    openSubagentPane('sess-1', 'agent-a')
    openSubagentPane('sess-1', 'agent-b')
    const panes = collectAllPanes(useLayoutStore.getState().layout.root)
    expect(panes.length).toBe(2) // 仍是两个 pane
    const hosts = subagentTabs().filter((h) => h.tabs.length > 0)
    expect(hosts.length).toBe(1)
    expect(hosts[0].tabs.length).toBe(2)
  })

  it('同一子代理重复打开：去重聚焦不新增 tab', () => {
    openSubagentPane('sess-1', 'agent-a')
    openSubagentPane('sess-1', 'agent-a')
    const hosts = subagentTabs().filter((h) => h.tabs.length > 0)
    expect(hosts.length).toBe(1)
    expect(hosts[0].tabs.length).toBe(1)
  })
})
