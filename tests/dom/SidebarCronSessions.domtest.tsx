// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { DndContext } from '@dnd-kit/core'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import { useScheduledTasksStore } from '../../src/renderer/src/stores/scheduledTasksStore'
import type { CronRun, SessionSummary } from '../../src/shared/types'

const manualSession: SessionSummary = {
  id: 'sess-manual',
  title: '手动排查构建失败',
  workspacePath: 'D:\\demo',
  createdAt: 1,
  updatedAt: 2,
  messageCount: 2
}

const cronSession: SessionSummary = {
  id: 'cron-task-abc',
  title: '每日音乐新闻邮件自动化',
  workspacePath: 'D:\\demo',
  createdAt: 1,
  // updatedAt 晚于手动会话：若按时间排会浮到最前，用「手动在前」断言沉底逻辑
  updatedAt: 99,
  messageCount: 5
}

function mockElectronAPI(sessions: SessionSummary[]) {
  ;(window as unknown as { electronAPI: unknown }).electronAPI = {
    listSessions: vi.fn().mockResolvedValue(sessions),
    onAgentEventBatch: vi.fn().mockReturnValue(() => undefined),
    listSubagents: vi.fn().mockResolvedValue([])
  }
}

const runningRun: CronRun = {
  runId: 'run-1',
  cronId: 'task-abc',
  trigger: 'cron',
  sessionId: 'cron-task-abc',
  status: 'running',
  startedAt: new Date().toISOString()
}

describe('Sidebar 自动化任务会话区分', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useScheduledTasksStore.setState({ tasks: [], runs: [], runsLoaded: true })
  })

  async function renderSidebar() {
    const view = render(
      <DndContext>
        <Sidebar workspace="D:\\demo" />
      </DndContext>
    )
    await waitFor(() => expect(screen.getByText('每日音乐新闻邮件自动化')).toBeTruthy())
    return view
  }

  it('cron 会话渲染时钟图标（运行中为绿色），手动会话保留圆点', async () => {
    useScheduledTasksStore.setState({ runs: [runningRun] })
    mockElectronAPI([manualSession, cronSession])
    const { container } = await renderSidebar()

    const clocks = container.querySelectorAll('[data-testid="cron-session-clock"]')
    expect(clocks.length).toBe(1)
    // 运行中 → emerald 高亮（ZCode 约定：绿点=运行中）
    expect(clocks[0].className).toContain('text-emerald-500')

    // 手动会话行不含时钟图标（时钟只出现在 cron 行）
    const manualRow = screen.getByText('手动排查构建失败').closest('.group\\/item')
    expect(manualRow?.querySelector('[data-testid="cron-session-clock"]')).toBeNull()
  })

  it('自动化会话沉底：手动会话在前，cron 会话排同组末尾', async () => {
    mockElectronAPI([cronSession, manualSession])
    const { container } = await renderSidebar()

    const text = container.textContent || ''
    expect(text.indexOf('手动排查构建失败')).toBeGreaterThan(-1)
    expect(text.indexOf('手动排查构建失败')).toBeLessThan(text.indexOf('每日音乐新闻邮件自动化'))
  })

  it('cron 会话 tooltip 带「自动化任务会话」标识，非运行态时钟为中性色', async () => {
    const finishedRun: CronRun = { ...runningRun, status: 'succeeded', finishedAt: new Date().toISOString() }
    useScheduledTasksStore.setState({ runs: [finishedRun] })
    mockElectronAPI([manualSession, cronSession])
    const { container } = await renderSidebar()

    const clock = container.querySelector('[data-testid="cron-session-clock"]') as SVGElement
    expect(clock.className).not.toContain('text-emerald-500')

    const row = screen.getByText('每日音乐新闻邮件自动化').closest('.group\\/item') as HTMLElement
    expect(row.getAttribute('title')).toContain('自动化任务会话')
  })
})
