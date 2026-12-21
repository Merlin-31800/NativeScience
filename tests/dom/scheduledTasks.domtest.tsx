// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { ScheduledTasksView } from '../../src/renderer/src/components/ScheduledTasksView'
import { useScheduledTasksStore, ScheduledTask } from '../../src/renderer/src/stores/scheduledTasksStore'
import type { CronRun } from '../../src/shared/types'
import { setToastEmitter } from '../../src/renderer/src/components/word/components/toast-bus'
import { useWorkspaceCatalog } from '../../src/renderer/src/stores/workspaceCatalog'

describe('ScheduledTasksView component tests', () => {
  let mockTasks: ScheduledTask[] = []

  beforeEach(() => {
    mockTasks = []
    // Setup window.electronAPI mock
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      listCronTasks: vi.fn().mockImplementation(() => Promise.resolve(mockTasks)),
      saveCronTask: vi.fn().mockImplementation((task) => {
        const idx = mockTasks.findIndex((t) => t.id === task.id)
        if (idx >= 0) mockTasks[idx] = task
        else mockTasks.push(task)
        return Promise.resolve(task)
      }),
      deleteCronTask: vi.fn().mockImplementation((id) => {
        mockTasks = mockTasks.filter((t) => t.id !== id)
        return Promise.resolve(true)
      }),
      runCronTaskNow: vi.fn().mockResolvedValue({ ok: true }),
      listCronRuns: vi.fn().mockResolvedValue([]),
      onCronRunFinished: vi.fn().mockReturnValue(() => undefined),
      onCronNavigate: vi.fn().mockReturnValue(() => undefined),
      getProviderConfig: vi.fn().mockResolvedValue({ activeModelId: 'deepseek-chat', providers: [] }),
      pickFolder: vi.fn().mockResolvedValue(null)
    }

    // Reset store state
    useScheduledTasksStore.setState({
      tasks: [],
      runs: [],
      runsLoaded: false,
      selectedTaskId: null,
      searchQuery: '',
      filterStatus: 'all',
      isCreateModalOpen: false,
      modalMode: 'create',
      editingTask: null
    })
  })

  it('renders landing state with clock, heading, subtitle, and 8 preset cards', async () => {
    await act(async () => {
      render(<ScheduledTasksView />)
    })

    // Heading and Subtitle
    expect(screen.getByText('安排任务')).toBeTruthy()
    expect(screen.getByText(/Native Science 可以帮你处理持续性任务/)).toBeTruthy()

    // 8 Preset Cards
    expect(screen.getByText('AI Agent 工程实战训练')).toBeTruthy()
    expect(screen.getByText('LangGraph 流式接口变更预警')).toBeTruthy()
    expect(screen.getByText('为出行查找航班')).toBeTruthy()
    expect(screen.getByText('每日简报')).toBeTruthy()
    expect(screen.getByText('每周更新财务状况')).toBeTruthy()
    expect(screen.getByText('睡眠指导')).toBeTruthy()
    expect(screen.getByText('心跳巡检')).toBeTruthy()
    expect(screen.getByText('子代理并行调研')).toBeTruthy()
    expect(screen.getByText('代码审查')).toBeTruthy()

    // Left sidebar elements — 与 Codex 风格一致的「定时任务」
    expect(screen.getByText('定时任务')).toBeTruthy()
    expect(screen.getByText('新建任务')).toBeTruthy()
  })

  it('opens modal with prefilled data when clicking a preset card', async () => {
    await act(async () => {
      render(<ScheduledTasksView />)
    })

    // Click "LangGraph 流式接口变更预警" card via testid
    const card = screen.getByTestId('preset-card-langgraph-alerts')
    await act(async () => {
      fireEvent.click(card)
    })

    // Modal should open
    expect(screen.getByText('设置定时任务')).toBeTruthy()
    expect(screen.getByDisplayValue('LangGraph 流式接口变更预警')).toBeTruthy()
    expect(screen.getByDisplayValue(/检查 LangGraph/)).toBeTruthy()

    // 目标图默认只展示核心字段，其他选项收进高级设置
    await act(async () => {
      fireEvent.click(screen.getByTestId('advanced-toggle'))
    })

    expect(screen.getByText('在此电脑上运行')).toBeTruthy()
    expect(screen.getByLabelText('通知')).toBeTruthy()
    expect(screen.getByText('每次运行时都开启新聊天')).toBeTruthy()
    expect(screen.getByTestId('task-model-selector')).toBeTruthy()
    expect(screen.getByLabelText('强度')).toBeTruthy()

    // Cancel modal
    const cancelButton = screen.getByText('取消')
    await act(async () => {
      fireEvent.click(cancelButton)
    })

    expect(screen.queryByText('新建已安排任务')).toBeNull()
  })

  it('creates and saves a new scheduled task with chosen permission mode', async () => {
    await act(async () => {
      render(<ScheduledTasksView />)
    })

    // Click "+ 新建任务" button
    const newBtn = screen.getByText('新建任务')
    await act(async () => {
      fireEvent.click(newBtn)
    })

    expect(screen.getByText('设置定时任务')).toBeTruthy()

    // Fill title and prompt
    const titleInput = screen.getByPlaceholderText('例如：每日简报 / 依赖更新预警')
    fireEvent.change(titleInput, { target: { value: '前端构建健康巡检' } })

    const promptInput = screen.getByPlaceholderText('说明...')
    fireEvent.change(promptInput, { target: { value: '检查生产产物大小与类型健全' } })

    // Save
    const saveButton = screen.getByText('创建')
    await act(async () => {
      fireEvent.click(saveButton)
    })

    // Store should now contain the new task
    const currentTasks = useScheduledTasksStore.getState().tasks
    const saved = currentTasks.find((t) => t.title === '前端构建健康巡检')
    expect(saved).toBeTruthy()
  })

  it('keeps the draft open when the host cannot determine the workspace', async () => {
    vi.mocked(window.electronAPI!.saveCronTask!).mockRejectedValueOnce(new Error('Choose a workspace for this directory'))
    await act(async () => { render(<ScheduledTasksView />) })
    await act(async () => { fireEvent.click(screen.getByTestId('preset-card-langgraph-alerts')) })
    const emit = vi.fn()
    setToastEmitter(emit)
    try {
      await act(async () => { fireEvent.click(screen.getByText('创建')) })
      expect(emit).toHaveBeenCalledWith({ kind: 'error', text: expect.stringMatching(/选择工作区.*保存/) })
    } finally { setToastEmitter(null) }
    expect(useScheduledTasksStore.getState().tasks).toEqual([])
    expect(screen.getByDisplayValue(/检查 LangGraph/)).toBeTruthy()
  })

  it('selects a task to view details and allows pause/resume', async () => {
    const seededTask: ScheduledTask = {
      id: 'test-task-1',
      title: '日常漏洞扫描',
      prompt: '扫描依赖安全漏洞',
      schedule: '0 9 * * *',
      paused: false,
      createdAt: new Date().toISOString()
    }
    mockTasks = [seededTask]

    await act(async () => {
      render(<ScheduledTasksView />)
    })

    // Task card should be in the sidebar
    const taskCard = screen.getByTestId('task-item-test-task-1')
    expect(taskCard).toBeTruthy()

    // Click to select
    await act(async () => {
      fireEvent.click(taskCard)
    })

    // Right canvas should switch to Task Detail View (设置 tab 默认)
    expect(screen.getByText('任务提示词 (Prompt)')).toBeTruthy()
    expect(screen.getByText('扫描依赖安全漏洞')).toBeTruthy()

    // 任务卡调度徽章（ZCode 基准）：规则 · 下次 + 运行次数（0 9 * * * → 每天 09:00）
    expect(screen.getByText(/每天 09:00 · 下次/)).toBeTruthy()
    expect(screen.getByTestId('task-run-count-test-task-1').textContent).toContain('0 次')

    // Click Pause (button has data-testid="detail-pause-btn")
    const pauseBtn = screen.getByTestId('detail-pause-btn')
    expect(pauseBtn.textContent?.trim()).toBe('暂停')
    await act(async () => {
      fireEvent.click(pauseBtn)
    })

    // Task should now be paused and button should show '继续'
    expect(useScheduledTasksStore.getState().tasks.find((t) => t.id === 'test-task-1')?.paused).toBe(true)
    expect(pauseBtn.textContent?.trim()).toBe('继续')
    expect(window.electronAPI!.saveCronTask).toHaveBeenCalledWith(expect.objectContaining({ paused: true }), undefined, 'pause')
  })

  it('drops stale list replies and run events after switching to a sibling at the same path', async () => {
    const active = useWorkspaceCatalog.getState().activeWorkspaceId
    try {
      useWorkspaceCatalog.setState({ activeWorkspaceId: 'a' })
      const task = { id: 'a', workspaceId: 'a', title: 'Owned', prompt: 'test', schedule: '* * * * *', createdAt: new Date().toISOString() }
      let release!: (value: ScheduledTask[]) => void
      vi.mocked(window.electronAPI!.listCronTasks!).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      useScheduledTasksStore.setState({ tasks: [task], selectedTaskId: task.id })
      const pending = useScheduledTasksStore.getState().loadTasks('same')
      useWorkspaceCatalog.setState({ activeWorkspaceId: 'b' })
      release([task])
      await pending
      useScheduledTasksStore.getState().handleCronRunFinished({
        runId: 'old', cronId: 'a', sessionId: 'cron-a', workspaceId: 'a', trigger: 'cron', status: 'running', startedAt: task.createdAt
      })
      expect(useScheduledTasksStore.getState()).toMatchObject({ tasks: [], runs: [], selectedTaskId: null })
    } finally { useWorkspaceCatalog.setState({ activeWorkspaceId: active }) }
  })

  it('only clears the runtime draft and opens a conversation after host admission', async () => {
    mockTasks = [{ id: 'owned', title: 'Owned', prompt: 'test', schedule: '* * * * *', createdAt: new Date().toISOString() }]
    const open = vi.fn()
    const send = vi.fn().mockRejectedValueOnce(new Error('Task belongs to another workspace')).mockResolvedValueOnce({ runId: 'ok' })
    Object.assign(window.electronAPI!, { sendMessage: send })
    await act(async () => { render(<ScheduledTasksView onOpenSession={open} />) })
    await act(async () => { fireEvent.click(screen.getByTestId('task-item-owned')) })
    const input = screen.getByLabelText('任务对话输入') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'draft' } })
    await act(async () => { fireEvent.click(screen.getByLabelText('发送任务消息')) })
    expect(input.value).toBe('draft')
    expect(open).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByLabelText('发送任务消息')) })
    expect(input.value).toBe('')
    expect(open).toHaveBeenCalledWith('cron-owned')
  })

  it('shows run history with friendly error text and no error for skipped', async () => {
    const seededTask: ScheduledTask = {
      id: 'test-task-2',
      title: '每日简报任务',
      prompt: '生成每日简报',
      schedule: '0 8 * * *',
      createdAt: new Date().toISOString()
    }
    mockTasks = [seededTask]
    const runs: CronRun[] = [
      {
        runId: 'run-failed',
        cronId: 'test-task-2',
        trigger: 'cron',
        sessionId: 'cron-test-task-2',
        status: 'failed',
        startedAt: '2026-10-31T01:00:00.000Z',
        finishedAt: '2026-10-31T01:00:05.000Z',
        durationMs: 5000,
        error: 'LLM 请求超时'
      },
      {
        runId: 'run-ok',
        cronId: 'test-task-2',
        trigger: 'manual',
        sessionId: 'cron-test-task-2',
        status: 'succeeded',
        startedAt: '2026-10-30T01:00:00.000Z',
        finishedAt: '2026-10-30T01:00:10.000Z',
        durationMs: 10000
      },
      {
        runId: 'run-skipped',
        cronId: 'test-task-2',
        trigger: 'cron',
        sessionId: 'cron-test-task-2',
        status: 'skipped',
        startedAt: '2026-10-29T01:00:00.000Z',
        finishedAt: '2026-10-29T01:00:00.100Z',
        durationMs: 100,
        error: 'Session is busy'
      }
    ]
    // runs 由 loadTasks 经 listCronRuns 拉取（与真实链路一致）
    ;(window.electronAPI as any).listCronRuns = vi.fn().mockResolvedValue(runs)

    await act(async () => {
      render(<ScheduledTasksView />)
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('task-item-test-task-2'))
    })

    // 切到执行历史 tab
    await act(async () => {
      fireEvent.click(screen.getByTestId('detail-tab-history'))
    })

    // 表格化（ZCode 基准）：表头四列 + 右侧操作列
    expect(screen.getByText('触发时间')).toBeTruthy()
    expect(screen.getAllByText('来源').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('状态')).toBeTruthy()
    expect(screen.getByText('时长')).toBeTruthy()
    // 侧栏任务卡运行次数随 runs 更新（3 条记录）
    expect(screen.getByTestId('task-run-count-test-task-2').textContent).toContain('3 次')

    // 三条记录；失败/跳过来源正确
    expect(screen.getByTestId('run-item-run-failed')).toBeTruthy()
    expect(screen.getByTestId('run-item-run-ok')).toBeTruthy()
    expect(screen.getByTestId('run-item-run-skipped')).toBeTruthy()
    // '失败' 同时出现在状态筛选 chip 与 run 行，用 getAllByText 断言存在
    expect(screen.getAllByText('失败').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('定时').length).toBe(2) // failed + skipped 均为定时触发
    expect(screen.getByText('手动')).toBeTruthy()

    // 用户门槛（2026-11-01 反馈）：技术原文不直接展示，映射为可读文案
    expect(screen.getByText('连接模型服务失败或超时，请检查网络后重试')).toBeTruthy()
    expect(screen.queryByText('LLM 请求超时')).toBeNull()
    expect(screen.queryByText('Session is busy')).toBeNull()
    // skipped 不渲染错误行
    const skippedRow = screen.getByTestId('run-item-run-skipped')
    expect(skippedRow.textContent).not.toContain('busy')
  })

  it('create modal offers the compact model and effort controls', async () => {
    await act(async () => {
      render(<ScheduledTasksView />)
    })
    await act(async () => {
      fireEvent.click(screen.getByText('新建任务'))
    })

    // 高级项收进「高级设置」折叠区，展开后只显示目标图中的执行选项
    await act(async () => {
      fireEvent.click(screen.getByTestId('advanced-toggle'))
    })

    // 模型与强度控件存在，额外的输出目录不再出现在弹窗
    expect(screen.getByTestId('task-model-selector')).toBeTruthy()
    expect(screen.getByLabelText('强度')).toBeTruthy()
    expect(screen.queryByPlaceholderText(/reports\//)).toBeNull()

    const titleInput = screen.getByPlaceholderText('例如：每日简报 / 依赖更新预警')
    fireEvent.change(titleInput, { target: { value: '行情监控' } })
    const promptInput = screen.getByPlaceholderText('说明...')
    fireEvent.change(promptInput, { target: { value: '输出每日行情摘要' } })

    // 切换思考强度为「高」
    fireEvent.change(screen.getByLabelText('强度'), { target: { value: 'high' } })

    await act(async () => {
      fireEvent.click(screen.getByText('创建'))
    })

    const saved = useScheduledTasksStore.getState().tasks.find((t) => t.title === '行情监控')
    expect(saved?.reasoningEffort).toBe('high')
    expect(saved?.outputDir).toBeUndefined()
    // 未动过模型选择 → 不落 model 字段（跟随全局）
    expect(saved?.model).toBeUndefined()
  })

  it('history filter chips cover all statuses, filter correctly, and show empty state', async () => {
    mockTasks = [
      {
        id: 'task-filter',
        title: '筛选任务',
        prompt: 'p',
        schedule: '0 9 * * *',
        createdAt: new Date().toISOString()
      }
    ]
    const mk = (id: string, status: CronRun['status']): CronRun => ({
      runId: id,
      cronId: 'task-filter',
      trigger: 'cron',
      sessionId: 'cron-task-filter',
      status,
      startedAt: '2026-11-02T01:00:00.000Z'
    })
    // 覆盖 4 种状态；cancelled/timed_out 留空以验证空态
    const runs: CronRun[] = [
      mk('f-running', 'running'),
      mk('f-ok', 'succeeded'),
      mk('f-fail', 'failed'),
      mk('f-skip', 'skipped')
    ]
    ;(window.electronAPI as any).listCronRuns = vi.fn().mockResolvedValue(runs)

    await act(async () => {
      render(<ScheduledTasksView />)
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('task-item-task-filter'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('detail-tab-history'))
    })

    // 七个筛选 chips（全部 + 6 状态）
    for (const f of ['all', 'running', 'succeeded', 'failed', 'skipped', 'cancelled', 'timed_out']) {
      expect(screen.getByTestId(`hist-filter-${f}`)).toBeTruthy()
    }
    const rows = () =>
      [...document.querySelectorAll('[data-testid]')].filter((e) => e.getAttribute('data-testid')!.indexOf('run-item-') === 0).length
    expect(rows()).toBe(4) // 默认全部

    await act(async () => {
      fireEvent.click(screen.getByTestId('hist-filter-running'))
    })
    expect(screen.getByTestId('run-item-f-running')).toBeTruthy()
    expect(rows()).toBe(1)

    await act(async () => {
      fireEvent.click(screen.getByTestId('hist-filter-succeeded'))
    })
    expect(rows()).toBe(1)
    expect(screen.getByTestId('run-item-f-ok')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('hist-filter-failed'))
    })
    expect(rows()).toBe(1)

    await act(async () => {
      fireEvent.click(screen.getByTestId('hist-filter-skipped'))
    })
    expect(rows()).toBe(1)

    // 无该状态记录 → 空态文案（cancelled/timed_out 未种子）
    await act(async () => {
      fireEvent.click(screen.getByTestId('hist-filter-cancelled'))
    })
    expect(rows()).toBe(0)
    expect(screen.getByText('该状态下暂无执行记录')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId('hist-filter-timed_out'))
    })
    expect(rows()).toBe(0)

    // 回到全部 → 4 行恢复
    await act(async () => {
      fireEvent.click(screen.getByTestId('hist-filter-all'))
    })
    expect(rows()).toBe(4)
  })

  it('run history tab shows empty state when no runs', async () => {
    mockTasks = [
      {
        id: 'test-task-3',
        title: '从未执行的任务',
        prompt: 'p',
        schedule: '0 9 * * *',
        createdAt: new Date().toISOString()
      }
    ]
    useScheduledTasksStore.setState({ runs: [], runsLoaded: true })

    await act(async () => {
      render(<ScheduledTasksView />)
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('task-item-test-task-3'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('detail-tab-history'))
    })

    expect(screen.getByText('暂无执行记录')).toBeTruthy()
  })
})
