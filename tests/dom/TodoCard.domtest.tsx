// @vitest-environment happy-dom
/**
 * 任务清单卡片 + 事件链(1:1 cc TodoWrite,契约见 docs/契约-TodoWrite对齐Claude官方.md):
 * - reducer:todo_updated 事件写入 ChatState.todos
 * - TodoCard:三态渲染(⬜/🔄/✅)、in_progress 显示 activeForm、进度 x/y、空列表不渲染
 * - ChatPane e2e(真实 SplitRenderer + sessionEventBus):todo_updated 事件 → 面板出现;
 *   空列表(状态源显式清空)→ 面板消失
 */
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, act, cleanup, waitFor } from '@testing-library/react'
import { TodoCard } from '../../src/renderer/src/components/TodoCard'
import { chatReducer, createInitialChatState } from '@shared/chatReducer'
import type { TodoItem, AgentEvent } from '@shared/types'
import { SplitRenderer } from '../../src/renderer/src/workspace/SplitRenderer'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { registerBuiltinTabs } from '../../src/renderer/src/workspace/pane-content'
import { PaneHostContext } from '../../src/renderer/src/workspace/pane-host-context'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'
import { sessionEventBus } from '../../src/renderer/src/utils/sessionEventBus'

registerBuiltinTabs()

const SAMPLE: TodoItem[] = [
  { content: 'Inspect codebase', status: 'completed', activeForm: 'Inspecting codebase' },
  { content: 'Run test suite', status: 'in_progress', activeForm: 'Running test suite' },
  { content: 'Update docs', status: 'pending', activeForm: 'Updating docs' },
]

describe('chatReducer todo_updated', () => {
  it('事件写入 ChatState.todos;空数组清空(可选字段,旧分支返回不带 todos 不丢)', () => {
    let state = createInitialChatState()
    state = chatReducer(state, { type: 'todo_updated', todos: SAMPLE })
    expect(state.todos).toEqual(SAMPLE)
    state = chatReducer(state, { type: 'todo_updated', todos: [] })
    expect(state.todos).toEqual([])
  })

  it('回归:回合末尾 turn_snapshot(对象字面量分支)不得抹掉已设置的清单(真链路 GUI E2E 抓到)', () => {
    let state = createInitialChatState()
    state = chatReducer(state, { type: 'todo_updated', todos: SAMPLE })
    state = chatReducer(state, {
      type: 'turn_snapshot',
      runId: 'r1',
      message: { id: 'a1', role: 'assistant', content: 'done', timestamp: Date.now() },
    })
    expect(state.todos).toEqual(SAMPLE)
    // 其他字面量分支同样保留
    state = chatReducer(state, { type: 'status_change', status: 'completed' })
    expect(state.todos).toEqual(SAMPLE)
    // 显式 clear 仍清空
    state = chatReducer(state, { type: 'clear' })
    expect(state.todos).toBeUndefined()
  })
})

describe('TodoCard 像素级对齐样式(1:1 ZCode 双层卡)', () => {
  afterEach(() => cleanup())

  it('无大外框:状态行(✻+计时)+左对齐窄清单卡;原始顺序;空心环/虚线圈/勾选三态', () => {
    render(<TodoCard todos={SAMPLE} />)
    const outer = screen.getByTestId('todo-card')
    // 无大外框:根容器不含边框类(只有清单卡有边框)
    expect(outer.className).not.toContain('border')
    expect(outer.querySelector('[data-testid="todo-card-list"]')).toBeTruthy()

    // 原始顺序:completed(0) → in_progress(1) → pending(2),不排序
    const completed = screen.getByTestId('todo-item-0')
    expect(completed.getAttribute('data-status')).toBe('completed')
    // 完成=圆形底 + 勾选图标
    expect(completed.querySelector('svg')).toBeTruthy()
    expect(completed.querySelector('[data-testid="todo-complete-icon"]')?.className).toContain('rounded-full')
    expect(screen.getByTestId('todo-complete-check').querySelector('path')?.getAttribute('d')).toBe('M3 6.5 5 8.5 9 4.5')
    expect(screen.getByTestId('todo-complete-check').querySelector('path')?.getAttribute('stroke-width')).toBe('1.8')

    const inProgress = screen.getByTestId('todo-item-1')
    expect(inProgress.getAttribute('data-status')).toBe('in_progress')
    expect(inProgress.textContent).toContain('Running test suite') // activeForm 替代 content
    // 进行中图标:任务自身状态优先，默认 status='idle' 也必须旋转
    const ring = screen.getByTestId('todo-in_progress-icon')
    expect(ring.querySelector('circle')?.getAttribute('stroke')).toBe('#c8c8c8')
    expect(ring.className).toContain('animate-spin')

    const pending = screen.getByTestId('todo-item-2')
    expect(pending.getAttribute('data-status')).toBe('pending')
    expect(pending.textContent).toContain('Update docs')
    // 待办=点划圆圈
    expect(screen.getByTestId('todo-pending-icon').querySelector('circle')?.getAttribute('stroke-dasharray')).toBe('3 3.4')
    expect(screen.getByTestId('todo-pending-icon').querySelector('circle')?.getAttribute('stroke')).toBe('#a5a5a5')
    expect(screen.getByTestId('todo-pending-icon').querySelector('circle')?.getAttribute('stroke-width')).toBe('1.75')
    expect(screen.getByTestId('todo-pending-icon').className).toContain('w-5')
    expect(screen.getByTestId('todo-pending-icon').className).toContain('h-5')

    // 状态行:珊瑚 ✻ + "Nm Ns" 计时(一直显示)
    const header = screen.getByTestId('todo-card-header')
    expect(header.textContent).toContain('✻')
    expect(header.querySelector('span')?.className).toContain('text-[#111111]')
    expect(screen.getByTestId('todo-card-timer').textContent).toMatch(/^\d+m \d+s$/)
    // 清单卡:圆角细边框 + 比正文窄(样例实测 ≈92%)+ 左对齐(无 mx-auto)
    const list = screen.getByTestId('todo-card-list')
    expect(list.className).toContain('rounded-[15px]')
    expect(list.className).toContain('border')
    expect(list.className).toContain('w-[92%]')
    expect(list.className).toContain('max-w-[62rem]')
    expect(list.className).not.toContain('mx-auto')
    // 条目字号/字重/间距(参考图)
    expect(screen.getByTestId('todo-item-0').className).toContain('text-[16px]')
    expect(screen.getByTestId('todo-item-0').className).toContain('font-medium')
    expect(screen.getByTestId('todo-item-0').className).toContain('gap-2.5')
  })

  it('进行中圆环:任务仍为 in_progress 时持续旋转,不等待父级状态事件', () => {
    const { rerender } = render(<TodoCard todos={SAMPLE} status="tool_executing" />)
    const spinning = screen.getByTestId('todo-in_progress-icon')
    expect(spinning?.className).toContain('animate-spin')
    expect(spinning.querySelector('circle')?.getAttribute('stroke-dasharray')).toBe('34 16')

    rerender(<TodoCard todos={SAMPLE} status="completed" />)
    const frozen = screen.getByTestId('todo-in_progress-icon')
    expect(frozen?.className).toContain('animate-spin')
    expect(frozen.querySelector('circle')?.getAttribute('stroke-dasharray')).toBe('34 16')

    rerender(<TodoCard todos={SAMPLE.map(todo => ({ ...todo, status: todo.status === 'in_progress' ? 'completed' : todo.status }))} status="completed" />)
    expect(screen.queryByTestId('todo-in_progress-icon')).toBeNull()
    expect(screen.getByTestId('todo-item-1').querySelector('[data-testid="todo-complete-icon"]')).toBeTruthy()
  })

  it('空列表不渲染(状态源清空后面板消失)', () => {
    const { container } = render(<TodoCard todos={[]} />)
    expect(container.querySelector('[data-testid="todo-card"]')).toBeNull()
  })

  it('实时更新:单项完成后保留清单并显示勾选,其余状态继续可见', () => {
    const { rerender } = render(<TodoCard todos={[
      { content: 'First task', status: 'in_progress', activeForm: 'Doing first task' },
      { content: 'Second task', status: 'pending', activeForm: 'Doing second task' },
    ]} status="tool_executing" />)

    rerender(<TodoCard todos={[
      { content: 'First task', status: 'completed', activeForm: 'Doing first task' },
      { content: 'Second task', status: 'in_progress', activeForm: 'Doing second task' },
    ]} status="tool_executing" />)

    expect(screen.getByTestId('todo-card')).toBeTruthy()
    expect(screen.getByTestId('todo-item-0').querySelector('svg')).toBeTruthy()
    expect(screen.getByTestId('todo-item-1').textContent).toContain('Doing second task')
  })
})

describe('TodoCard 运行中 / 结束两态', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('运行中:data-running=true 且 ✻ 脉动;结束(completed):✻ 停转', () => {
    const { rerender } = render(<TodoCard todos={SAMPLE} status="tool_executing" />)
    expect(screen.getByTestId('todo-card').getAttribute('data-running')).toBe('true')
    expect(screen.getByTestId('todo-card-header').querySelector('span')?.className).toContain('animate-pulse')

    rerender(<TodoCard todos={SAMPLE} status="completed" />)
    expect(screen.getByTestId('todo-card').getAttribute('data-running')).toBe('false')
    expect(screen.getByTestId('todo-card-header').querySelector('span')?.className).not.toContain('animate-pulse')
  })

  it('运行中计时逐秒走动(假定时器)', () => {
    vi.useFakeTimers()
    render(<TodoCard todos={SAMPLE} status="thinking" />)
    expect(screen.getByTestId('todo-card-timer').textContent).toBe('0m 0s')
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.getByTestId('todo-card-timer').textContent).toBe('0m 3s')
  })

  it('结束后计时定格:时间不再增长', () => {
    vi.useFakeTimers()
    render(<TodoCard todos={SAMPLE} status="completed" />)
    const before = screen.getByTestId('todo-card-timer').textContent
    act(() => { vi.advanceTimersByTime(5000) })
    expect(screen.getByTestId('todo-card-timer').textContent).toBe(before)
  })

  it('新一次运行开始(终态→运行中)计时归零', () => {
    vi.useFakeTimers()
    const { rerender } = render(<TodoCard todos={SAMPLE} status="tool_executing" />)
    act(() => { vi.advanceTimersByTime(4000) })
    expect(screen.getByTestId('todo-card-timer').textContent).toBe('0m 4s')

    rerender(<TodoCard todos={SAMPLE} status="completed" />)
    rerender(<TodoCard todos={SAMPLE} status="thinking" />)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByTestId('todo-card-timer').textContent).toBe('0m 1s')
  })
})

describe('ChatPane e2e:todo_updated 事件 → 实时面板', () => {
  beforeEach(() => {
    useLayoutStore.setState({ ...useLayoutStore.getInitialState(), hydrated: true })
    window.localStorage.clear()
    ;(window as unknown as Record<string, unknown>).electronAPI = {
      getSession: vi.fn(async () => null),
      listSessions: vi.fn(async () => [])
    }
  })
  afterEach(() => cleanup())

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

  it('清单事件后面板出现;空列表事件后面板消失', async () => {
    render(
      <PaneHostContext.Provider value={host()}>
        <SplitRenderer onSplit={() => {}} />
      </PaneHostContext.Provider>
    )
    const sid = (collectAllPanes(useLayoutStore.getState().layout.root)[0].tabs[0].target as { sessionId: string }).sessionId
    expect(screen.queryByTestId('todo-card')).toBeNull()

    await act(async () => {
      sessionEventBus.ingestBatch([
        { sessionId: sid, seq: 1, event: { type: 'todo_updated', todos: SAMPLE } as unknown as AgentEvent }
      ])
    })
    await waitFor(() => expect(screen.getByTestId('todo-card')).toBeTruthy())
    expect(screen.getByTestId('todo-item-1').textContent).toContain('Running test suite')

    // Pane remount must recover the latest task snapshot without waiting for
    // another tool call.
    cleanup()
    render(
      <PaneHostContext.Provider value={host()}>
        <SplitRenderer onSplit={() => {}} />
      </PaneHostContext.Provider>
    )
    await waitFor(() => expect(screen.getByTestId('todo-card')).toBeTruthy())
    expect(screen.getByTestId('todo-item-1').textContent).toContain('Running test suite')

    // 状态源显式发空列表 → 面板消失
    await act(async () => {
      sessionEventBus.ingestBatch([
        { sessionId: sid, seq: 2, event: { type: 'todo_updated', todos: [] } as unknown as AgentEvent }
      ])
    })
    await waitFor(() => expect(screen.queryByTestId('todo-card')).toBeNull())
  })
})
