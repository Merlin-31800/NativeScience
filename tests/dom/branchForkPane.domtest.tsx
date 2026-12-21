// @vitest-environment happy-dom
/**
 * ChatPane 层分支/Fork 语义不对称保护(官方 /branch vs /fork,契约见
 * docs/契约-会话分叉对齐Anthropic官方.md):
 * 之前只测 ChatTimeline 回调契约——两个 prop 接反时全绿。本文件渲染真实
 * ChatPane(经 SplitRenderer + sessionEventBus 灌事件,唯一 mock 边界 IPC):
 * - Branch:forkSession → openTab 新会话(切换语义)+ 派发 nexus-sessions-changed
 * - Fork:forkSession → 不新增 tab(留在当前)+ 派发 nexus-sessions-changed
 * - forkSession 返回 null:无任何副作用(不开 tab、不派发事件)
 */
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, screen, act, waitFor, cleanup } from '@testing-library/react'
import { SplitRenderer } from '../../src/renderer/src/workspace/SplitRenderer'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { registerBuiltinTabs } from '../../src/renderer/src/workspace/pane-content'
import { PaneHostContext } from '../../src/renderer/src/workspace/pane-host-context'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'
import { sessionEventBus } from '../../src/renderer/src/utils/sessionEventBus'
import type { AgentEvent, SessionRecord } from '@shared/types'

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

function renderTree() {
  return render(
    <PaneHostContext.Provider value={host()}>
      <SplitRenderer
        onSplit={(position, paneId) =>
          useLayoutStore.getState().splitPane(paneId, position, { target: { kind: 'new_tab' } })
        }
      />
    </PaneHostContext.Provider>
  )
}

function allTabs() {
  return collectAllPanes(useLayoutStore.getState().layout.root).flatMap((p) => p.tabs)
}

function sessionsChangedCalls(spy: ReturnType<typeof vi.spyOn>): number {
  return spy.mock.calls.filter(([e]) => e instanceof CustomEvent && e.type === 'nexus-sessions-changed').length
}

// sessionEventBus 按 (sessionId, seq) 去重且为模块级单例:跨用例必须递增 seq,否则第二个用例的 seq 1 被丢弃
let seqCounter = 0
async function seedUserMessage(sid: string, prompt: string) {
  await act(async () => {
    sessionEventBus.ingestBatch([
      { sessionId: sid, seq: ++seqCounter, event: { type: 'start_turn', prompt, turnId: 't1' } as unknown as AgentEvent }
    ])
  })
}

describe('ChatPane 分支/Fork 语义不对称', () => {
  beforeEach(() => {
    useLayoutStore.setState({ ...useLayoutStore.getInitialState(), hydrated: true })
    window.localStorage.clear()
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })
  afterEach(() => cleanup())

  it('Branch 切换过去(新 tab);Fork 留在当前(不新增 tab);两者都派发侧栏刷新事件', async () => {
    const created: SessionRecord = {
      id: 'new-branch-1',
      title: 'X (Branch 1)',
      customTitle: 'X (Branch 1)',
      workspacePath: 'D:/Agent',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      activeLeafId: null,
      messages: []
    }
    const forkSession = vi.fn(async () => created)
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent')
    ;(window as unknown as Record<string, unknown>).electronAPI = {
      forkSession,
      getSession: vi.fn(async () => null),
      listSessions: vi.fn(async () => [])
    }

    renderTree()
    const sid = (allTabs()[0].target as { sessionId: string }).sessionId
    await seedUserMessage(sid, '你好')

    // Branch:新 tab 打开分支会话(官方 "switches you into the branch")
    fireEvent.click(screen.getAllByTitle('从此处创建分支会话 (Branch)')[0])
    await waitFor(() => expect(forkSession).toHaveBeenCalledTimes(1))
    expect(forkSession.mock.calls[0][0]).toBe(sid)
    await waitFor(() =>
      expect(allTabs().some((t) => t.target.kind === 'chat' && (t.target as { sessionId: string }).sessionId === 'new-branch-1')).toBe(true)
    )
    expect(sessionsChangedCalls(dispatchSpy)).toBe(1)

    // Fork:不新增 tab(官方 "keep working here"),只刷新侧栏
    const before = allTabs().length
    fireEvent.click(screen.getAllByTitle('复制到新会话，留在当前 (Fork)')[0])
    await waitFor(() => expect(forkSession).toHaveBeenCalledTimes(2))
    // toast 为异步微任务,等待事件断言前给一轮刷新
    await waitFor(() => expect(sessionsChangedCalls(dispatchSpy)).toBe(2))
    expect(allTabs().length).toBe(before)
    dispatchSpy.mockRestore()
  })

  it('forkSession 返回 null:不开 tab、不派发事件(零副作用)', async () => {
    const forkSession = vi.fn(async () => null)
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent')
    ;(window as unknown as Record<string, unknown>).electronAPI = {
      forkSession,
      getSession: vi.fn(async () => null),
      listSessions: vi.fn(async () => [])
    }

    renderTree()
    const sid = (allTabs()[0].target as { sessionId: string }).sessionId
    await seedUserMessage(sid, 'hi')

    fireEvent.click(screen.getAllByTitle('从此处创建分支会话 (Branch)')[0])
    await waitFor(() => expect(forkSession).toHaveBeenCalledTimes(1))
    expect(allTabs().length).toBe(1)
    expect(sessionsChangedCalls(dispatchSpy)).toBe(0)
    dispatchSpy.mockRestore()
  })
})
