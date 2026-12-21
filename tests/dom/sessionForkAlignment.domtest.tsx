// @vitest-environment happy-dom
/**
 * 会话分叉对齐 Anthropic 官方文档(契约见 docs/契约-会话分叉对齐Anthropic官方.md):
 * - 官方 /branch 语义:消息级 Branch 按钮 → onBranchMessage(创建分支并切换过去)
 * - 官方 /fork 语义:消息级 Fork 按钮 → onForkCopyMessage(复制出新会话但留在当前)
 * - 用户消息与助手消息都提供两键;两键互不串扰
 * - Sidebar 监听 nexus-sessions-changed 窗口事件刷新会话列表(/fork 副本立即可见)
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, cleanup, waitFor } from '@testing-library/react'
import { ChatTimeline } from '../../src/renderer/src/components/ChatTimeline'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import type { ChatMessage, SessionSummary } from '@shared/types'

const userMsg: ChatMessage = {
  id: 'msg-user-1',
  role: 'user',
  content: '帮我实现一个功能',
  timestamp: Date.now()
}

const assistantMsg: ChatMessage = {
  id: 'msg-assistant-1',
  role: 'assistant',
  content: '好的,方案如下…',
  timestamp: Date.now()
}

describe('ChatTimeline 分支/Fork 双按钮(官方 /branch 与 /fork 语义分离)', () => {
  beforeEach(() => {
    localStorage.clear()
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })
  afterEach(() => cleanup())

  it('用户消息与助手消息各渲染 Branch 与 Fork 两键,分别触发各自回调', () => {
    const onBranchMessage = vi.fn()
    const onForkCopyMessage = vi.fn()
    render(
      <ChatTimeline
        messages={[userMsg, assistantMsg]}
        onBranchMessage={onBranchMessage}
        onForkCopyMessage={onForkCopyMessage}
      />
    )
    // 每条消息两个按钮,共 2×2
    expect(screen.getAllByTitle('从此处创建分支会话 (Branch)').length).toBe(2)
    expect(screen.getAllByTitle('复制到新会话，留在当前 (Fork)').length).toBe(2)

    fireEvent.click(screen.getAllByTitle('从此处创建分支会话 (Branch)')[0])
    expect(onBranchMessage).toHaveBeenCalledWith('msg-user-1')
    expect(onForkCopyMessage).not.toHaveBeenCalled()

    fireEvent.click(screen.getAllByTitle('复制到新会话，留在当前 (Fork)')[1])
    expect(onForkCopyMessage).toHaveBeenCalledWith('msg-assistant-1')
    expect(onBranchMessage).toHaveBeenCalledTimes(1)
  })

  it('旧命名「分叉会话 (Fork)」不再出现(术语对齐回归)', () => {
    render(<ChatTimeline messages={[userMsg]} onBranchMessage={() => {}} onForkCopyMessage={() => {}} />)
    expect(screen.queryByTitle('从此处创建分叉会话 (Fork)')).toBeNull()
  })
})

describe('Sidebar 监听 nexus-sessions-changed(/fork 副本不切 tab 时的可见性)', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })

  it('事件触发后重新拉取会话列表,新会话出现', async () => {
    let sessions: SessionSummary[] = [
      { id: 's1', title: '原会话', workspacePath: 'D:\\Agent', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 2 } as SessionSummary
    ]
    const listSessions = vi.fn(async () => sessions)
    ;(window as unknown as Record<string, unknown>).electronAPI = { listSessions }

    render(
      <Sidebar
        onNewConversation={() => {}}
        workspace="D:\\Agent"
      />
    )
    await waitFor(() => expect(screen.getByText('原会话')).toBeTruthy())
    expect(listSessions).toHaveBeenCalledTimes(1)

    // /fork 复制出新会话 → ChatPane 派发窗口事件 → 侧栏刷新
    sessions = [...sessions, { id: 's2', title: '原会话 (Branch 1)', workspacePath: 'D:\\Agent', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 2 } as SessionSummary]
    window.dispatchEvent(new CustomEvent('nexus-sessions-changed'))

    await waitFor(() => expect(screen.getByText('原会话 (Branch 1)')).toBeTruthy())
    expect(listSessions).toHaveBeenCalledTimes(2)
  })

  it('loadSessions 请求序号防陈旧回写:慢的旧响应不覆盖新响应', async () => {
    const s1: SessionSummary = { id: 's1', title: '旧列表会话', workspacePath: 'D:\\Agent', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 1 }
    const s2: SessionSummary = { id: 's2', title: '新列表会话', workspacePath: 'D:\\Agent', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 1 }
    let call = 0
    const listSessions = vi.fn(async (): Promise<SessionSummary[]> => {
      call++
      if (call === 1) {
        // 挂载触发的首次加载:慢,只含旧会话
        await new Promise((r) => setTimeout(r, 120))
        return [s1]
      }
      return [s1, s2]
    })
    ;(window as unknown as Record<string, unknown>).electronAPI = { listSessions }

    render(<Sidebar onNewConversation={() => {}} workspace="D:\\Agent" />)
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1))

    // 事件触发的第二次加载(快)先完成;随后慢的首次响应落地,不得把 s2 抹掉
    window.dispatchEvent(new CustomEvent('nexus-sessions-changed'))
    await waitFor(() => expect(screen.getByText('新列表会话')).toBeTruthy())
    await new Promise((r) => setTimeout(r, 250))
    expect(screen.getByText('新列表会话')).toBeTruthy()
  })
})
