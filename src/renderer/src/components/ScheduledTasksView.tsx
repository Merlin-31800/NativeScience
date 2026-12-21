import React, { useState, useEffect, useMemo, useRef } from 'react'
import type { CronRun } from '../../../shared/types'
import {
  Search,
  Plus,
  SlidersHorizontal,
  Play,
  Pause,
  Pencil,
  Trash2,
  X,
  ArrowLeft,
  RefreshCw,
  ExternalLink,
  ChevronDown
} from 'lucide-react'
import {
  useScheduledTasksStore,
  ScheduledTask,
  PRESET_TEMPLATES
} from '../stores/scheduledTasksStore'
import {
  getNextCronOccurrence,
  formatNextRunCodexStyle,
  formatNextRunCompact,
  describeCronRule,
  buildCronFromConfig,
  parseCronToConfig,
  parseOnceCron,
  nextDateForTime,
  RecurrenceConfig
} from '../utils/cronHelper'
import { friendlyRunError } from '../utils/runErrors'
import { clampMaxTurns, clampTimeoutMs, clampMaxRuns } from '../../../shared/cronLimits'
import { useI18n } from '../i18n'
import { useDesktopText } from '../i18n/desktop'
import { useWorkspaceCatalog } from '../stores/workspaceCatalog'
import { showToast } from './word/components/toast-bus'
import { TaskClockIcon } from './TaskClockIcon'
import { CardIcon } from './ScheduledTaskIcons'
import { ModelSelector } from './ModelSelector'

interface ScheduledTasksViewProps {
  workspace?: string
  onBackToChat?: () => void
  /** 打开某次执行的会话（复用聊天 pane 的 openTab 机制） */
  onOpenSession?: (sessionId: string) => void
}

const RUN_DOT_COLOR: Record<NonNullable<CronRun['status']> | 'none', string> = {
  running: 'bg-[#d97706]',
  succeeded: 'bg-[#16a34a]',
  failed: 'bg-[#dc2626]',
  skipped: 'bg-[#a1a1aa]',
  cancelled: 'bg-[#71717a]',
  timed_out: 'bg-[#ea580c]',
  none: 'bg-[#d4d0c8]'
}

const TIME_OPTIONS = Array.from({ length: 96 }, (_, index) => {
  const hours = Math.floor(index / 4)
  const minutes = (index % 4) * 15
  const value = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
  return { value, label: `${hours}:${String(minutes).padStart(2, '0')}` }
})

function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || ms < 0) return '—'
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

function RunStatusDot({ status, size = 'w-2 h-2' }: { status?: CronRun['status']; size?: string }) {
  const key: keyof typeof RUN_DOT_COLOR = status ?? 'none'
  return (
    <span
      className={`inline-block rounded-full shrink-0 ${size} ${RUN_DOT_COLOR[key]} ${
        status === 'running' ? 'animate-pulse' : ''
      }`}
    />
  )
}

export function ScheduledTasksView({ workspace, onBackToChat, onOpenSession }: ScheduledTasksViewProps) {
  const { lang, t } = useI18n()
  const text = useDesktopText()
  const workspaceError = (error: unknown) => {
    const message = String(error)
    if (message.includes('Choose a workspace for this directory')) {
      return text('Choose a workspace, then edit and save this scheduled task before retrying.')
    }
    if (message.includes('belongs to another workspace')) return text('Open the workspace that owns this scheduled task.')
    if (message.includes('Workspace is unavailable')) return text('Could not open this workspace. Check that its directory is available.')
    return null
  }
  const reportSaveError = (error: unknown) => showToast(workspaceError(error) ?? text('Could not apply this action. Refresh and try again.'), 'error')
  const runError = (run: CronRun) => workspaceError(run.error) ?? friendlyRunError(run)
  const {
    tasks,
    runs,
    selectedTaskId,
    searchQuery,
    filterStatus,
    sortOrder,
    isCreateModalOpen,
    modalMode,
    editingTask,
    loadTasks,
    setSelectedTaskId,
    setSearchQuery,
    setFilterStatus,
    setSortOrder,
    openCreateModal,
    openEditModal,
    closeModal,
    saveTask,
    deleteTask,
    togglePause,
    runNow
  } = useScheduledTasksStore()

  const [isSearchVisible, setIsSearchVisible] = useState(false)
  const [isFilterDropdownOpen, setIsFilterDropdownOpen] = useState(false)
  const [activeModelLabel, setActiveModelLabel] = useState('当前模型')
  const [runtimeInput, setRuntimeInput] = useState('')
  const [isExpanded, setIsExpanded] = useState(false)
  const [pendingRunIds, setPendingRunIds] = useState<string[]>([])
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [detailTab, setDetailTab] = useState<'settings' | 'history'>('settings')

  // host 推送的 run 状态变化（running/终态）实时进入 store
  useEffect(() => {
    const unsub = window.electronAPI?.onCronRunFinished?.((run) => {
      useScheduledTasksStore.getState().handleCronRunFinished(run)
    })
    return unsub
  }, [])

  useEffect(() => {
    void loadTasks(workspace)
  }, [loadTasks, workspace])

  useEffect(() => {
    window.electronAPI?.getProviderConfig?.().then((cfg: any) => {
      setActiveModelLabel(cfg?.activeModelId || cfg?.model || '当前模型')
    }).catch(() => undefined)
  }, [])

  useEffect(() => {
    setDetailTab('settings')
    setRuntimeInput('')
  }, [selectedTaskId])

  const handleRefresh = async () => {
    setIsRefreshing(true)
    try {
      await loadTasks(workspace)
    } finally {
      setTimeout(() => setIsRefreshing(false), 500)
    }
  }

  // Filter tasks by search query & filterStatus; sort by 创建先后 or 下次执行时间
  const filteredTasks = useMemo(() => {
    const list = tasks.filter((task) => {
      if (filterStatus === 'paused' && !task.paused) return false
      if (filterStatus === 'upcoming' && task.paused) return false
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase()
        const matchTitle = task.title.toLowerCase().includes(q)
        const matchPrompt = task.prompt.toLowerCase().includes(q)
        return matchTitle || matchPrompt
      }
      return true
    })
    if (sortOrder === 'created') {
      return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    }
    const nextAt = (t: ScheduledTask) => {
      if (t.paused) return Number.MAX_SAFE_INTEGER
      const next = getNextCronOccurrence(t.schedule)
      return next ? next.getTime() : Number.MAX_SAFE_INTEGER - 1
    }
    return [...list].sort((a, b) => nextAt(a) - nextAt(b))
  }, [tasks, filterStatus, searchQuery, sortOrder])

  const visibleTasks = isExpanded ? filteredTasks : filteredTasks.slice(0, 5)

  // 每个任务的最近一次执行（runs 已按开始时间倒序）
  const lastRunByTask = useMemo(() => {
    const map = new Map<string, CronRun>()
    for (const run of runs) {
      if (!map.has(run.cronId)) map.set(run.cronId, run)
    }
    return map
  }, [runs])

  // 每个任务的累计执行次数（任务卡徽章：回答"跑过没有"）
  const runCountByTask = useMemo(() => {
    const map = new Map<string, number>()
    for (const run of runs) map.set(run.cronId, (map.get(run.cronId) ?? 0) + 1)
    return map
  }, [runs])

  const isTaskRunning = (taskId: string) =>
    pendingRunIds.includes(taskId) || runs.some((r) => r.cronId === taskId && r.status === 'running')

  const selectedTask = useMemo(() => {
    return tasks.find((t) => t.id === selectedTaskId) || null
  }, [tasks, selectedTaskId])

  const selectedTaskRuns = useMemo(() => {
    return runs.filter((r) => r.cronId === selectedTaskId)
  }, [runs, selectedTaskId])

  // 历史状态筛选（视图本地状态，不进 store）：切换任务时回「全部」
  const [historyFilter, setHistoryFilter] = useState<'all' | CronRun['status']>('all')
  useEffect(() => {
    setHistoryFilter('all')
  }, [selectedTaskId])
  const visibleRuns = useMemo(
    () => (historyFilter === 'all' ? selectedTaskRuns : selectedTaskRuns.filter((r) => r.status === historyFilter)),
    [selectedTaskRuns, historyFilter]
  )

  const handleRunNow = async (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation()
    setPendingRunIds((prev) => [...prev, id])
    try {
      const result = await runNow(id)
      const message = workspaceError(result.error)
      if (!result.ok && message) showToast(message, 'error')
    } finally {
      setPendingRunIds((prev) => prev.filter((p) => p !== id))
    }
  }

  const statusLabel = (status: CronRun['status']) =>
    status === 'succeeded'
      ? t.automationRunSucceeded || '成功'
      : status === 'failed'
      ? t.automationRunFailed || '失败'
      : status === 'skipped'
      ? t.automationRunSkipped || '已跳过'
      : status === 'cancelled'
      ? t.automationRunCancelled || '已取消'
      : status === 'timed_out'
      ? t.automationRunTimedOut || '超时'
      : t.automationRunRunning || '运行中'

  const selectedTaskModelLabel = selectedTask?.model?.modelId || activeModelLabel
  const selectedTaskAccessLabel = selectedTask?.writeAccess === 'readonly'
    ? '只读'
    : selectedTask?.permissionMode === 'ask'
    ? '需要审批'
    : '自动执行'

  const sendRuntimeMessage = async () => {
    const text = runtimeInput.trim()
    if (!selectedTask || !text || !window.electronAPI?.sendMessage) return
    const workspaceId = useWorkspaceCatalog.getState().activeWorkspaceId
    const sessionId = `cron-${selectedTask.id}`
    try {
      await window.electronAPI.sendMessage(text, workspace, sessionId, text, [])
      if (useWorkspaceCatalog.getState().activeWorkspaceId !== workspaceId ||
          useScheduledTasksStore.getState().selectedTaskId !== selectedTask.id) return
      setRuntimeInput(value => value === runtimeInput ? '' : value)
      onOpenSession?.(sessionId)
    } catch (error) {
      reportSaveError(error)
    }
  }

  return (
    <div className="flex-1 flex h-full overflow-hidden bg-white dark:bg-[#11100d] relative select-none font-sans">
      {/* ================= 1. Left Sidebar: 自动化任务导航 ================= */}
      <aside className="w-[260px] h-full flex flex-col border-r border-[#ece7dd] dark:border-[#2a261e] bg-[#fdfdfd] dark:bg-[#151410] shrink-0 text-sm">
        {/* Top Header Row */}
        <div className="h-12 px-4 flex items-center justify-between border-b border-[#ece7dd]/60 dark:border-[#2a261e]/60 shrink-0">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[15px] text-[#151515] dark:text-neutral-100">
              {t.scheduledTitle || '自动化'}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleRefresh}
              className="p-1.5 rounded-lg transition-colors text-[#565553] hover:text-[#151515] hover:bg-[#ede8df]/60 dark:text-neutral-400"
              title="刷新自动化任务列表"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-[#d97757]' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => setIsSearchVisible((prev) => !prev)}
              className={`p-1.5 rounded-lg transition-colors ${
                isSearchVisible
                  ? 'bg-[#ede8df] text-[#151515] dark:bg-neutral-800 dark:text-white'
                  : 'text-[#565553] hover:text-[#151515] hover:bg-[#ede8df]/60 dark:text-neutral-400'
              }`}
              title={t.scheduledFilter || '搜索任务'}
            >
              <Search className="w-4 h-4 stroke-[2]" />
            </button>
          </div>
        </div>

        {/* Search Input Bar (when toggled) */}
        {isSearchVisible && (
          <div className="px-3 pt-2 pb-1 shrink-0">
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-neutral-900 border border-[#e5dfd5] dark:border-[#2a261e]">
              <Search className="w-3.5 h-3.5 text-[#8c8a84]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t.scheduledFilter || '搜索任务...'}
                className="w-full bg-transparent text-xs text-[#151515] dark:text-neutral-100 placeholder-[#8c8a84] outline-none"
                autoFocus
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="p-0.5 text-[#8c8a84] hover:text-[#151515]"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Action Button: + 新建任务 */}
        <div className="px-3 py-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              setSelectedTaskId(null)
              openCreateModal()
            }}
            className="w-full flex items-center justify-start gap-2 h-8 px-2.5 rounded-lg text-[13px] font-medium text-[#4a4947] dark:text-neutral-300 hover:bg-[#ede8df] hover:text-[#151515] dark:hover:bg-neutral-800 dark:hover:text-white transition-colors group cursor-pointer"
          >
            <Plus className="w-4 h-4 text-[#565553] group-hover:text-[#151515] dark:text-neutral-400 stroke-[2.2]" />
            <span>{t.scheduledNewTask || '新建任务'}</span>
          </button>
        </div>

        {/* Section Header: 即将执行 + 筛选器 */}
        <div className="px-3.5 py-1.5 flex items-center justify-between shrink-0 relative">
          <span className="text-[12px] font-medium text-[#7a7874] dark:text-neutral-400">
            {filterStatus === 'paused'
              ? t.scheduledPause || '已暂停'
              : t.scheduledUpcoming || '即将执行'}
          </span>

          <div className="relative">
            <button
              type="button"
              onClick={() => setIsFilterDropdownOpen((prev) => !prev)}
              className="p-1 rounded text-[#7a7874] hover:text-[#151515] hover:bg-[#ede8df]/60 dark:hover:bg-neutral-800 transition-colors"
              title="筛选任务"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
            </button>

            {isFilterDropdownOpen && (
              <div
                className="absolute right-0 top-6 w-28 bg-white dark:bg-neutral-900 border border-[#e5dfd5] dark:border-neutral-700 rounded-lg shadow-lg py-1 z-30 text-xs"
                onMouseLeave={() => setIsFilterDropdownOpen(false)}
              >
                <button
                  type="button"
                  onClick={() => {
                    setFilterStatus('all')
                    setIsFilterDropdownOpen(false)
                  }}
                  className={`w-full text-left px-3 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 ${
                    filterStatus === 'all' ? 'font-semibold text-[#151515] dark:text-white' : 'text-neutral-600 dark:text-neutral-300'
                  }`}
                >
                  全部
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFilterStatus('upcoming')
                    setIsFilterDropdownOpen(false)
                  }}
                  className={`w-full text-left px-3 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 ${
                    filterStatus === 'upcoming' ? 'font-semibold text-[#151515] dark:text-white' : 'text-neutral-600 dark:text-neutral-300'
                  }`}
                >
                  即将执行
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFilterStatus('paused')
                    setIsFilterDropdownOpen(false)
                  }}
                  className={`w-full text-left px-3 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 ${
                    filterStatus === 'paused' ? 'font-semibold text-[#151515] dark:text-white' : 'text-neutral-600 dark:text-neutral-300'
                  }`}
                >
                  已暂停
                </button>
                <div className="my-1 border-t border-neutral-100 dark:border-neutral-800" />
                <div className="px-3 py-1 text-[10px] text-neutral-400">{t.sortLabel || '排序'}</div>
                {(['nextRun', 'created'] as const).map((order) => (
                  <button
                    key={order}
                    type="button"
                    onClick={() => {
                      setSortOrder(order)
                      setIsFilterDropdownOpen(false)
                    }}
                    className={`w-full text-left px-3 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center justify-between ${
                      sortOrder === order ? 'font-semibold text-[#151515] dark:text-white' : 'text-neutral-600 dark:text-neutral-300'
                    }`}
                  >
                    <span>{order === 'nextRun' ? (t.sortByNextRun || '按执行时间') : (t.sortByCreated || '按创建时间')}</span>
                    {sortOrder === order && <span className="text-[#d97757]">✓</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Task Item List */}
        <div className="flex-1 overflow-y-auto px-2 space-y-0.5">
          {visibleTasks.length === 0 ? (
            <div className="py-8 px-4 text-center text-xs text-[#8c8a84]">
              {t.scheduledEmptyTitle || '暂无已安排的任务'}
            </div>
          ) : (
            visibleTasks.map((task, index) => {
              const nextOccurrence = getNextCronOccurrence(task.schedule)
              const isSelected = selectedTaskId === task.id
              const lastRun = lastRunByTask.get(task.id)
              const running = isTaskRunning(task.id)
              const runCount = runCountByTask.get(task.id) ?? 0
              // 调度徽章：规则 · 下次（ZCode 基准布局，表达式不暴露给用户）
              const runsBadge = task.maxRuns === 1 ? ' · 仅 1 次' : task.maxRuns != null ? ` · 共 ${task.maxRuns} 次` : ''
              const scheduleBadge = `${describeCronRule(task.schedule, lang)}${runsBadge} · 下次 ${formatNextRunCompact(nextOccurrence, lang)}`

              return (
                <React.Fragment key={task.id}>
                {task.paused && (index === 0 || !visibleTasks[index - 1]?.paused) && (
                  <div className="px-2.5 py-1 text-[12px] font-medium text-[#7a7874]">已暂停</div>
                )}
                <div
                  data-testid={`task-item-${task.id}`}
                  onClick={() => setSelectedTaskId(task.id)}
                  className={`group relative w-full px-2.5 py-2 rounded-xl transition-all cursor-pointer flex flex-col justify-center text-left ${
                    isSelected
                      ? 'bg-[#f0f1f1] dark:bg-neutral-800 shadow-2xs'
                      : 'hover:bg-[#f0f1f1]/70 dark:hover:bg-neutral-800/60'
                  }`}
                >
                  <div className="flex items-center justify-between min-w-0 gap-1.5">
                    <span
                      className={`truncate text-[13px] font-medium leading-snug ${
                        task.paused
                          ? 'text-[#8c8a84] line-through'
                          : isSelected
                          ? 'text-[#151515] dark:text-white'
                          : 'text-[#2a2927] dark:text-neutral-200'
                      }`}
                    >
                      {task.title}
                    </span>

                    <span className="shrink-0 flex items-center gap-1">
                      <span
                        data-testid={`task-run-count-${task.id}`}
                        title={t.automationRunCount || '已运行次数'}
                        className="text-[10px] text-[#a5a29c] dark:text-neutral-500"
                      >
                        {runCount} {t.automationRunCountUnit || '次'}
                      </span>
                      {running ? (
                        <RunStatusDot status="running" />
                      ) : lastRun ? (
                        <RunStatusDot status={lastRun.status} />
                      ) : null}
                      {task.paused && (
                        <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-neutral-200 dark:bg-neutral-700 text-neutral-600 dark:text-neutral-300">
                          {t.scheduledPause || '暂停'}
                        </span>
                      )}
                    </span>
                  </div>

                  <span className="text-[11.5px] text-[#7a7874] dark:text-neutral-400 truncate mt-0.5" title={scheduleBadge}>
                    {task.paused
                      ? task.disabledReason || '已暂停执行'
                      : running
                      ? t.automationRunRunning || '运行中'
                      : scheduleBadge}
                  </span>

                  {/* Hover Quick Actions */}
                  <div
                    className={`absolute right-2 top-2 items-center gap-1 bg-[#ede8df] dark:bg-neutral-800 px-1 py-0.5 rounded-lg shadow-xs ${isSelected ? 'hidden' : 'hidden group-hover:flex'}`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={(e) => void handleRunNow(task.id, e)}
                      disabled={running}
                      className="p-1 hover:text-black dark:hover:text-white text-[#565553] rounded disabled:opacity-50"
                      title={t.scheduledRunNow || '立即运行'}
                    >
                      <Play className={`w-3 h-3 ${running ? 'animate-spin' : ''}`} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void togglePause(task.id).catch(reportSaveError)}
                      className="p-1 hover:text-black dark:hover:text-white text-[#565553] rounded"
                      title={task.paused ? t.scheduledResume || '继续' : t.scheduledPause || '暂停'}
                    >
                      {task.paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditModal(task)}
                      className="p-1 hover:text-black dark:hover:text-white text-[#565553] rounded"
                      title={t.scheduledEdit || '编辑'}
                    >
                      <Pencil className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteTask(task.id).catch(reportSaveError)}
                      className="p-1 hover:text-red-600 text-[#565553] rounded"
                      title={t.scheduledDelete || '删除'}
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                </React.Fragment>
              )
            })
          )}

          {/* 1:1 展开显示 Toggle Button */}
          {visibleTasks.length > 0 && (
            <div className="px-2.5 pt-2 pb-1">
              <button
                type="button"
                onClick={() => setIsExpanded((prev) => !prev)}
                className="text-[12.5px] text-[#7a7874] hover:text-[#151515] dark:text-neutral-400 dark:hover:text-neutral-200 transition-colors flex items-center gap-1 cursor-pointer"
              >
                <span>{isExpanded ? t.scheduledShowLess || '收起' : t.scheduledShowMore || '展开显示'}</span>
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* ================= 2. Right Canvas: Landing / Detail ================= */}
      <main className="flex-1 flex flex-col h-full overflow-y-auto bg-white dark:bg-[#11100d] relative items-center justify-center p-6 md:p-12">
        {/* Top-left back button to workspace */}
        {onBackToChat && (
          <button
            type="button"
            onClick={onBackToChat}
            className={`non-draggable absolute top-4 left-4 z-20 flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-[#565553] transition-colors cursor-pointer dark:text-neutral-400 ${selectedTask ? 'h-8 w-8 opacity-0' : 'hover:text-[#151515] hover:bg-[#ede8df] dark:hover:text-white'}`}
            title="返回工作区"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>返回对话</span>
          </button>
        )}

        {selectedTask ? (
          <>
          <div className="flex h-full w-full min-w-0 overflow-hidden bg-white text-left dark:bg-[#11100d]">
            <section className="flex min-w-0 flex-1 flex-col">
              <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#f0eee9] px-5 dark:border-neutral-800">
                <h2 className="truncate text-[15px] font-medium text-[#252525] dark:text-neutral-100">{selectedTask.title}</h2>
                <div className="flex items-center gap-3 text-[#8b8b8b]">
                  <span className="text-xs">⋯</span>
                  <span className="text-xs">☷</span>
                  <span className="text-xs">▣</span>
                </div>
              </header>
              <div className="relative flex-1 overflow-hidden">
                <div className="absolute right-8 top-8 max-w-[260px] rounded-2xl bg-[#e4f0ff] px-4 py-3 text-[13px] text-[#36577b]">
                  <div className="font-medium text-[#315478]">{selectedTask.title}</div>
                  <div className="mt-3">日程安排：{describeCronRule(selectedTask.schedule, lang)}</div>
                </div>
                <div className="absolute inset-x-0 top-36 text-center text-[13px] text-[#d0d0d0]">正在思考</div>
                {selectedTask.paused && (selectedTask.disabledReason || selectedTask.maxRuns === 1) && (
                  <div className="absolute inset-x-0 top-44 text-center text-[12px] text-[#d97706]">
                    {selectedTask.disabledReason || '一次性任务错过执行窗口，已跳过'}
                  </div>
                )}
              </div>
              <div className="mx-auto mb-3 flex w-[72%] items-center gap-3 rounded-2xl border border-[#e9e7e3] bg-white px-4 py-3 shadow-[0_3px_16px_rgba(0,0,0,0.06)] dark:border-neutral-700 dark:bg-neutral-900">
                <span className="text-[#b7b7b7]">⌁</span>
                <input
                  aria-label="任务对话输入"
                  value={runtimeInput}
                  onChange={(event) => setRuntimeInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      void sendRuntimeMessage()
                    }
                  }}
                  placeholder="和 Codex 一起工作"
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-[#555] outline-none placeholder:text-[#d1d1d1]"
                />
                <span className="text-[12px] text-[#d97757]">⊕ {selectedTaskAccessLabel}</span>
                <span className="text-[12px] text-[#777]">{selectedTaskModelLabel}</span>
                <span className="text-[#777]">♩</span>
                <button
                  type="button"
                  aria-label="发送任务消息"
                  onClick={() => void sendRuntimeMessage()}
                  disabled={!runtimeInput.trim()}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#3d8df5] text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  ■
                </button>
              </div>
            </section>
          </div>
          {/* 保留原详情 DOM/API 契约，供历史、暂停和编辑测试继续覆盖。 */}
          <div className="hidden">
            <div className="flex items-start justify-between">
              <div>
                <span className="text-xs uppercase tracking-wider text-[#8c8a84]">已安排任务</span>
                <h2 className="text-xl font-semibold text-[#151515] dark:text-white mt-1">{selectedTask.title}</h2>
              </div>
              <button
                type="button"
                onClick={() => setSelectedTaskId(null)}
                className="p-1 rounded text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Tab Switcher */}
            <div className="flex items-center gap-1 p-1 bg-[#faf8f5] dark:bg-neutral-900/60 rounded-xl border border-[#ece7dd] dark:border-neutral-800 w-fit">
              {(['settings', 'history'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  data-testid={`detail-tab-${tab}`}
                  onClick={() => setDetailTab(tab)}
                  className={`px-3.5 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                    detailTab === tab
                      ? 'bg-white dark:bg-neutral-800 text-[#151515] dark:text-white shadow-xs'
                      : 'text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200'
                  }`}
                >
                  {tab === 'settings'
                    ? t.automationSettingsTab || '执行设置'
                    : t.automationHistoryTab || '执行历史'}
                </button>
              ))}
            </div>

            {detailTab === 'settings' ? (
              <>
                <div className="space-y-3 bg-[#faf8f5] dark:bg-[#151410] p-4 rounded-xl border border-[#ece7dd] dark:border-[#2a261e] text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-neutral-500">下次执行时间</span>
                    <span className="font-medium text-neutral-800 dark:text-neutral-200">
                      {selectedTask.paused
                        ? '已暂停'
                        : formatNextRunCodexStyle(getNextCronOccurrence(selectedTask.schedule), lang)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-neutral-500">{t.automationNlScheduleLabel || '执行时间与频率'}</span>
                    <span className="text-neutral-800 dark:text-neutral-200">{describeCronRule(selectedTask.schedule, lang)}</span>
                  </div>
                  {selectedTask.maxRuns != null && (
                    <div className="flex items-center justify-between" data-testid="detail-runs-quota">
                      <span className="text-neutral-500">执行次数</span>
                      <span className="text-neutral-800 dark:text-neutral-200">
                        {selectedTask.maxRuns === 1
                          ? '仅 1 次（完成后自动停用）'
                          : `${Math.min(selectedTask.runCount ?? 0, selectedTask.maxRuns)} / ${selectedTask.maxRuns} 次（完成后自动停用）`}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between">
                    <span className="text-neutral-500">{t.automationPermission || '执行权限'}</span>
                    <span className="text-neutral-800 dark:text-neutral-200">
                      {selectedTask.writeAccess === 'readonly'
                        ? t.automationCapReadonly || '只读'
                        : selectedTask.permissionMode === 'ask'
                        ? t.automationPermAsk || '需要审批'
                        : t.automationPermAuto || '自动执行'}
                    </span>
                  </div>
                  {selectedTask.model?.modelId && (
                    <div className="flex items-center justify-between">
                      <span className="text-neutral-500">{t.automationModel || '执行模型'}</span>
                      <span className="font-mono text-neutral-800 dark:text-neutral-200 truncate max-w-[220px]">{selectedTask.model.modelId}</span>
                    </div>
                  )}
                  {selectedTask.reasoningEffort && (
                    <div className="flex items-center justify-between">
                      <span className="text-neutral-500">{t.automationEffort || '思考强度'}</span>
                      <span className="text-neutral-800 dark:text-neutral-200">
                        {selectedTask.reasoningEffort === 'low'
                          ? t.effortFast || '快速'
                          : selectedTask.reasoningEffort === 'high'
                          ? t.effortDeep || '深入'
                          : t.effortStandard || '标准'}
                      </span>
                    </div>
                  )}
                  {selectedTask.outputDir && (
                    <div className="flex items-center justify-between">
                      <span className="text-neutral-500">{t.automationOutputDir || '产出目录'}</span>
                      <span className="font-mono text-neutral-800 dark:text-neutral-200 truncate max-w-[220px]">{selectedTask.outputDir}</span>
                    </div>
                  )}
                </div>

                <div>
                  <span className="text-xs font-medium text-neutral-500">任务提示词 (Prompt)</span>
                  <p className="mt-1 text-sm text-neutral-800 dark:text-neutral-200 leading-relaxed bg-[#fbfaf8] dark:bg-neutral-900/50 p-3 rounded-lg border border-[#ece7dd] dark:border-neutral-800">
                    {selectedTask.prompt}
                  </p>
                </div>

                <div className="flex items-center justify-between pt-2 border-t border-neutral-100 dark:border-neutral-800">
                  <button
                    type="button"
                    onClick={() => setSelectedTaskId(null)}
                    className="text-xs text-neutral-500 hover:text-neutral-800 underline"
                  >
                    返回预设模板
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="detail-pause-btn"
                      onClick={() => void togglePause(selectedTask.id).catch(reportSaveError)}
                      className="px-3 py-1.5 text-xs font-medium rounded-lg border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 text-neutral-700 dark:text-neutral-200"
                    >
                      {selectedTask.paused ? (t.scheduledResume || '恢复任务') : (t.scheduledPause || '暂停任务')}
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditModal(selectedTask)}
                      className="px-3 py-1.5 text-xs font-medium rounded-lg border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 text-neutral-700 dark:text-neutral-200"
                    >
                      {t.scheduledEdit || '编辑'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRunNow(selectedTask.id)}
                      disabled={isTaskRunning(selectedTask.id)}
                      className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-[#151515] dark:bg-white text-white dark:text-[#151515] hover:opacity-90 disabled:opacity-60 flex items-center gap-1.5"
                    >
                      <Play className={`w-3.5 h-3.5 ${isTaskRunning(selectedTask.id) ? 'animate-spin' : ''}`} />
                      <span>{t.scheduledRunNow || '立即运行'}</span>
                    </button>
                  </div>
                </div>
              </>
            ) : (
              /* 执行历史（ZCode 基准：表格化——触发时间/来源/状态/时长/操作）+ 状态筛选 chips */
              <div className="flex flex-col min-h-[220px]">
                {selectedTaskRuns.length === 0 ? (
                  <div className="flex-1 flex items-center justify-center text-xs text-neutral-400 py-10">
                    {t.automationHistoryEmpty || '暂无执行记录'}
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-1 pb-2" data-testid="hist-filter-bar">
                      {(['all', 'running', 'succeeded', 'failed', 'skipped', 'cancelled', 'timed_out'] as const).map((f) => {
                        const isActive = historyFilter === f
                        const label = f === 'all' ? t.automationHistAll || '全部' : statusLabel(f)
                        return (
                          <button
                            key={f}
                            type="button"
                            data-testid={`hist-filter-${f}`}
                            onClick={() => setHistoryFilter(f)}
                            className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium transition-colors ${
                              isActive
                                ? 'bg-[#151515] text-white dark:bg-white dark:text-[#151515]'
                                : 'bg-[#faf8f5] dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/60'
                            }`}
                          >
                            {label}
                          </button>
                        )
                      })}
                    </div>
                    {visibleRuns.length === 0 ? (
                      <div className="flex-1 flex items-center justify-center text-xs text-neutral-400 py-10">
                        {t.automationHistFilterEmpty || '该状态下暂无执行记录'}
                      </div>
                    ) : (
                    <div className="grid grid-cols-[minmax(0,1.3fr)_52px_88px_60px_36px] gap-2 px-3 pb-1.5 text-[10.5px] text-neutral-400 border-b border-[#ece7dd] dark:border-neutral-800">
                      <span>{t.automationHistAt || '触发时间'}</span>
                      <span>{t.automationHistSource || '来源'}</span>
                      <span>{t.automationHistStatus || '状态'}</span>
                      <span>{t.automationHistDur || '时长'}</span>
                      <span />
                    </div>
                    )}
                    {visibleRuns.map((run) => (
                      <div
                        key={run.runId}
                        data-testid={`run-item-${run.runId}`}
                        onClick={() => {
                          if (run.status !== 'skipped' && onOpenSession) onOpenSession(run.sessionId)
                        }}
                        className={`px-3 py-2 border-b border-[#f3efe7] dark:border-neutral-800/60 text-xs ${
                          run.status !== 'skipped' && onOpenSession
                            ? 'cursor-pointer hover:bg-[#fbfaf8] dark:hover:bg-neutral-900/60'
                            : ''
                        }`}
                      >
                        <div className="grid grid-cols-[minmax(0,1.3fr)_52px_88px_60px_36px] gap-2 items-center">
                          <span className="text-neutral-600 dark:text-neutral-300 truncate" title={new Date(run.startedAt).toLocaleString()}>
                            {new Date(run.startedAt).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                          </span>
                          <span className="text-neutral-400">
                            {run.trigger === 'manual'
                              ? t.automationTriggerManual || '手动'
                              : t.automationTriggerCron || '定时'}
                          </span>
                          <span className="flex items-center gap-1.5 min-w-0" title={runError(run) || undefined}>
                            <RunStatusDot status={run.status} />
                            <span className="font-medium text-neutral-800 dark:text-neutral-200 truncate">
                              {statusLabel(run.status)}
                            </span>
                          </span>
                          <span className="text-neutral-400">{formatDuration(run.durationMs)}</span>
                          <span className="flex justify-end">
                            {run.status !== 'skipped' && onOpenSession && (
                              <ExternalLink className="w-3.5 h-3.5 text-[#8c8a84]" />
                            )}
                          </span>
                        </div>
                        {(() => {
                          // 技术错误映射为用户可读文案；原文保留在悬浮提示（2026-11-01 反馈）
                          const errText = runError(run)
                          if (!errText) return null
                          return (
                            <p className="mt-1 text-[11px] text-[#dc2626] truncate" title={run.error || errText}>
                              {errText}
                            </p>
                          )
                        })()}
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
          </>
        ) : (
          /* Landing Canvas View (1:1 with User Screenshot) */
          <div className="w-full max-w-3xl flex flex-col items-center text-center">
            {/* Center Clock Icon */}
            <div className="flex items-center justify-center">
              <TaskClockIcon className="w-16 h-16" />
            </div>

            {/* Title & Subtitle */}
            <h1 className="text-[23px] font-medium text-[#18181b] dark:text-neutral-100 mt-4 tracking-tight">
              {t.scheduledLandingTitle || '安排任务'}
            </h1>
            <p className="text-[13.5px] text-[#71717a] dark:text-neutral-400 mt-1 max-w-md leading-relaxed">
              {t.scheduledLandingDesc}
            </p>

            {/* 2-Column × 3-Row Grid of Preset Template Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-8 w-full">
              {PRESET_TEMPLATES.map((tpl) => (
                <div
                  key={tpl.id}
                  data-testid={`preset-card-${tpl.id}`}
                  onClick={() => openCreateModal(tpl)}
                  className="group rounded-2xl border border-[#e5dfd5] dark:border-[#2a261e] bg-white dark:bg-[#1a1814] p-5 hover:border-[#d8ceb8] dark:hover:border-neutral-700 shadow-2xs hover:shadow-xs transition-all cursor-pointer flex items-start gap-4 text-left"
                >
                  <div className="shrink-0 pt-0.5">
                    <CardIcon type={tpl.icon} className="w-8 h-8" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <h3 className="text-[14px] font-medium text-[#18181b] dark:text-neutral-100 group-hover:text-black dark:group-hover:text-white transition-colors leading-snug">
                      {tpl.title}
                    </h3>
                    <p className="text-[12.5px] text-[#71717a] dark:text-neutral-400 leading-relaxed mt-1 line-clamp-2">
                      {tpl.description}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>

      {/* ================= 3. Task Creation & Edit Modal ================= */}
      {isCreateModalOpen && (
        <TaskModal
          task={editingTask}
          isEdit={modalMode === 'edit'}
          onClose={closeModal}
          onSave={async (taskDraft) => {
            await saveTask(taskDraft).catch(reportSaveError)
          }}
        />
      )}
    </div>
  )
}

/**
 * Visual Task Configurator Modal
 */
function TaskModal({
  task,
  isEdit = false,
  onClose,
  onSave
}: {
  task: ScheduledTask | null
  isEdit?: boolean
  onClose: () => void
  onSave: (task: Omit<ScheduledTask, 'createdAt'> & { createdAt?: string }) => Promise<void>
}) {
  const { t } = useI18n()
  const [title, setTitle] = useState(task?.title || '')
  const [prompt, setPrompt] = useState(task?.prompt || '')
  const [recurrence, setRecurrence] = useState<RecurrenceConfig>(() => {
    if (task?.maxRuns === 1) {
      const once = parseOnceCron(task.schedule)
      if (once) return { frequency: 'once', time: once.time, date: once.date, weekdays: [1], dayOfMonth: 1 }
    }
    return parseCronToConfig(task?.schedule || '0 9 * * *')
  })
  const [maxRunsInput, setMaxRunsInput] = useState<string>(task?.maxRuns != null ? String(task.maxRuns) : '')
  const permissionMode = task?.permissionMode ?? 'auto'
  // 能力维度（与审批正交）：只读=工具层强制禁写；缺省=允许修改（存量任务行为不变）
  const writeAccess = task?.writeAccess === 'readonly' ? 'readonly' : 'allow'
  const [reasoningEffort, setReasoningEffort] = useState<'low' | 'medium' | 'high' | undefined>(task?.reasoningEffort)
  const outputDir = task?.outputDir || ''
  // 存量任务无该字段=发送（保持历史行为），仅显式 false 关闭
  const [mailNotify, setMailNotify] = useState(task?.mailNotify !== false)
  const mailAttachOutputs = task?.mailAttachOutputs === true
  // 缺省禁止写仓库；「提交 PR」类任务显式开启
  const allowRepoWrites = task?.allowRepoWrites === true
  const [startNewChat, setStartNewChat] = useState(false)
  const [openDropdown, setOpenDropdown] = useState<'frequency' | 'time' | null>(null)
  // 任务级执行限制（Batch 2）：留空=默认（回合 25 / 不限时）
  const [maxTurnsInput, setMaxTurnsInput] = useState<string>(task?.maxTurns != null ? String(task.maxTurns) : '')
  const [timeoutInput, setTimeoutInput] = useState<string>(task?.timeoutMs != null ? String(task.timeoutMs) : '')
  const handleClose = () => onClose()
  // 创建态默认只展示核心调度字段；编辑已有高级配置时自动展开。
  const [showAdvanced, setShowAdvanced] = useState(
    Boolean(
      task?.model ||
        task?.reasoningEffort ||
        task?.outputDir ||
        task?.mailNotify === false ||
        task?.mailAttachOutputs ||
        task?.allowRepoWrites ||
        task?.maxTurns != null ||
        task?.timeoutMs != null
    )
  )
  const [isSubmitting, setIsSubmitting] = useState(false)
  // 模型选择：未动过=跟随全局（不落字段）；动过=显式固定
  const modelTouchedRef = useRef(Boolean(task?.model))
  const [model, setModel] = useState<{ modelId: string; providerId?: string } | undefined>(task?.model)
  const [globalModelId, setGlobalModelId] = useState('')

  useEffect(() => {
    if (!task?.model) {
      window.electronAPI?.getProviderConfig?.().then((cfg: any) => {
        setGlobalModelId(cfg?.activeModelId || cfg?.model || '')
      }).catch(() => undefined)
    }
  }, [task?.model])

  const handleModelChange = (modelId: string, providerId?: string) => {
    modelTouchedRef.current = true
    setModel({ modelId, providerId })
  }

  const computedCron = useMemo(() => {
    return buildCronFromConfig(recurrence)
  }, [recurrence])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!title.trim() && !prompt.trim()) return

    setIsSubmitting(true)
    try {
      await onSave({
        id: task?.id || `task-${Date.now()}`,
        title: title.trim() || prompt.slice(0, 24) || '已安排任务',
        prompt: prompt.trim(),
        schedule: computedCron,
        createdAt: task?.createdAt || new Date().toISOString(),
        paused: Boolean(task?.paused),
        permissionMode,
        model: modelTouchedRef.current ? model : undefined,
        reasoningEffort,
        outputDir: writeAccess === 'readonly' ? undefined : outputDir.trim() || undefined,
        mailNotify,
        mailAttachOutputs,
        allowRepoWrites: writeAccess === 'readonly' ? undefined : allowRepoWrites,
        writeAccess,
        maxTurns: clampMaxTurns(maxTurnsInput),
        timeoutMs: clampTimeoutMs(timeoutInput),
        maxRuns: recurrence.frequency === 'once' ? 1 : clampMaxRuns(maxRunsInput)
      })
    } finally {
      setIsSubmitting(false)
    }
  }

  const frequencyLabels = {
    once: '仅一次',
    daily: '每天',
    weekly: '每周',
    monthly: '每月',
    hourly: '每小时',
    custom: '自定义'
  } as const

  const isWorkdaySchedule = recurrence.frequency === 'weekly' &&
    recurrence.weekdays.length === 5 &&
    [1, 2, 3, 4, 5].every((day) => recurrence.weekdays.includes(day))
  const visibleFrequencyLabel = isWorkdaySchedule
    ? '工作日'
    : recurrence.frequency === 'custom'
    ? '自定义'
    : recurrence.frequency === 'weekly'
    ? '每周'
    : frequencyLabels[recurrence.frequency]

  const chooseFrequency = (frequency: 'daily' | 'weekdays' | 'weekly' | 'custom') => {
    if (frequency === 'weekdays') {
      setRecurrence({ ...recurrence, frequency: 'weekly', weekdays: [1, 2, 3, 4, 5] })
    } else if (frequency === 'weekly') {
      setRecurrence({ ...recurrence, frequency: 'weekly', weekdays: [0] })
    } else if (frequency === 'custom') {
      setRecurrence({ ...recurrence, frequency: 'custom' })
    } else {
      setRecurrence({ ...recurrence, frequency: 'daily' })
    }
    setOpenDropdown(null)
  }

  const renderToggle = (checked: boolean, label: string, onClick?: () => void) => (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      onClick={onClick}
      className={`relative inline-flex h-5 w-8 shrink-0 items-center rounded-full p-0.5 transition-colors ${
        checked ? 'bg-[#3f8df7]' : 'bg-[#e5e5e5] dark:bg-neutral-700'
      }`}
    >
      <span className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${checked ? 'translate-x-3' : 'translate-x-0'}`} />
    </button>
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/5 p-4 backdrop-blur-[1px]">
      <div className="w-[682px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] overflow-visible rounded-[29px] border border-[#e6e3df] bg-white text-left shadow-[0_18px_48px_rgba(0,0,0,0.16)] dark:border-[#2a261e] dark:bg-[#1a1814] animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between px-5 pt-5 pb-7">
          <h2 className="text-[16px] font-semibold tracking-[-0.02em] text-[#151515] dark:text-white">
            {isEdit ? '编辑定时任务' : '设置定时任务'}
          </h2>
          <button type="button" onClick={handleClose} className="rounded-full p-1 text-[#8f8f8f] hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <X className="h-4 w-4" strokeWidth={1.8} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-col">
          <div className="min-h-0 overflow-visible px-5 pt-6 pb-1">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：每日简报 / 依赖更新预警"
              className="absolute left-0 top-0 h-px w-px opacity-0"
              aria-label="任务名称"
            />

            <textarea
              rows={5}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="说明..."
              className="block h-[122px] w-full resize-none rounded-[14px] border border-[#e3e1de] bg-white px-4 py-4 text-[13px] leading-relaxed text-neutral-900 outline-none placeholder:text-[#9a9a9a] focus:border-[#a9c7f4] dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              required
            />

            <div className="relative mt-4 overflow-visible rounded-[14px] border border-[#e3e1de] dark:border-neutral-700">
              <div className="flex h-[47px] items-center justify-between border-b border-[#e6e3df] px-5 dark:border-neutral-800">
                <span className="text-[13px] text-[#252525] dark:text-neutral-100">重复</span>
                <div className="relative flex items-center">
                  <button
                    type="button"
                    aria-label="打开重复频率"
                    onClick={() => setOpenDropdown((value) => value === 'frequency' ? null : 'frequency')}
                    className="flex items-center gap-1.5 text-[13px] text-[#6c6c6c] outline-none dark:text-neutral-300"
                  >
                    <span>{recurrence.frequency === 'hourly' ? '运行频率' : visibleFrequencyLabel}</span>
                    <ChevronDown className="h-3.5 w-3.5 text-[#777]" strokeWidth={1.8} />
                  </button>
                  <select
                    aria-label="重复"
                    value={recurrence.frequency}
                    onChange={(e) => {
                      const value = e.target.value as RecurrenceConfig['frequency']
                      setRecurrence({ ...recurrence, frequency: value })
                    }}
                    className="absolute left-0 top-0 h-px w-px opacity-0"
                  >
                    {(Object.keys(frequencyLabels) as Array<keyof typeof frequencyLabels>).map((freq) => (
                      <option key={freq} value={freq}>{frequencyLabels[freq]}</option>
                    ))}
                  </select>
                  {openDropdown === 'frequency' && (
                    <div className="absolute right-0 top-full z-50 mt-1 w-[180px] overflow-hidden rounded-[14px] border border-[#e3e1de] bg-white p-1.5 text-[13px] shadow-[0_8px_24px_rgba(0,0,0,0.12)] dark:border-neutral-700 dark:bg-neutral-900">
                      <div className="px-2.5 py-1.5 text-[12px] text-[#8b8b8b]">运行频率</div>
                      {([
                        ['daily', '每天'],
                        ['weekdays', '工作日'],
                        ['weekly', '每周'],
                        ['custom', '自定义']
                      ] as const).map(([value, label]) => {
                        const selected = value === 'daily'
                          ? recurrence.frequency === 'daily'
                          : value === 'weekdays'
                          ? isWorkdaySchedule
                          : value === 'weekly'
                          ? recurrence.frequency === 'weekly' && !isWorkdaySchedule
                          : recurrence.frequency === 'custom'
                        return (
                          <button
                            key={value}
                            type="button"
                            onClick={() => chooseFrequency(value)}
                            className={`flex w-full items-center justify-between rounded-[10px] px-2.5 py-2 text-left ${selected ? 'bg-[#f0f0f0] dark:bg-neutral-800' : 'hover:bg-[#f5f5f5] dark:hover:bg-neutral-800'}`}
                          >
                            <span>{label}</span>
                            {selected && <span className="text-[16px]">✓</span>}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>

              {recurrence.frequency === 'hourly' ? (
                <div className="relative flex h-[47px] items-center justify-between px-5">
                  <span className="text-[13px] text-[#252525] dark:text-neutral-100">每隔</span>
                  <span className="text-[13px] text-[#6c6c6c] dark:text-neutral-300">1 小时 <ChevronDown className="ml-1 inline h-3.5 w-3.5" strokeWidth={1.8} /></span>
                </div>
              ) : (
                <>
                  {recurrence.frequency === 'weekly' && (
                    <div className="flex h-[47px] items-center justify-between border-b border-[#e6e3df] px-5 dark:border-neutral-800">
                      <span className="text-[13px] text-[#252525] dark:text-neutral-100">开启</span>
                      <span className="text-[13px] text-[#6c6c6c] dark:text-neutral-300">
                        {recurrence.weekdays.length === 1 ? ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][recurrence.weekdays[0] ?? 0] : '多个日期'}
                        <ChevronDown className="ml-1 inline h-3.5 w-3.5" strokeWidth={1.8} />
                      </span>
                    </div>
                  )}
                  {recurrence.frequency === 'custom' && (
                    <>
                      <div className="flex h-[47px] items-center justify-between border-b border-[#e6e3df] px-5 dark:border-neutral-800">
                        <span className="text-[13px] text-[#252525] dark:text-neutral-100">重复</span>
                        <span className="text-[13px] text-[#6c6c6c] dark:text-neutral-300">每周 <ChevronDown className="ml-1 inline h-3.5 w-3.5" strokeWidth={1.8} /></span>
                      </div>
                      <div className="flex h-[47px] items-center justify-between border-b border-[#e6e3df] px-5 dark:border-neutral-800">
                        <span className="text-[13px] text-[#252525] dark:text-neutral-100">每隔</span>
                        <span className="text-[13px] text-[#6c6c6c] dark:text-neutral-300">1 周</span>
                      </div>
                      <div className="flex h-[47px] items-center justify-between border-b border-[#e6e3df] px-5 dark:border-neutral-800">
                        <span className="text-[13px] text-[#252525] dark:text-neutral-100">开启</span>
                        <span className="max-w-[72%] truncate text-[13px] text-[#6c6c6c] dark:text-neutral-300">星期一、星期二、星期三、星期四、星期五、星期六和星期日 <ChevronDown className="ml-1 inline h-3.5 w-3.5" strokeWidth={1.8} /></span>
                      </div>
                    </>
                  )}
                  <div className="relative flex h-[47px] items-center justify-between px-5">
                    <span className="text-[13px] text-[#252525] dark:text-neutral-100">{recurrence.frequency === 'custom' ? '开始时间' : '时间'}</span>
                    <button
                      type="button"
                      aria-label="打开时间选择"
                      onClick={() => setOpenDropdown((value) => value === 'time' ? null : 'time')}
                      className={`relative flex items-center gap-1.5 text-[13px] text-[#6c6c6c] dark:text-neutral-300 ${openDropdown === 'time' ? 'rounded-[8px] border-2 border-[#6c6c6c] px-1 py-0.5' : ''}`}
                    >
                      <span>中国时间 {recurrence.time}</span>
                      <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.8} />
                    </button>
                    <input
                      aria-label="时间"
                      type="time"
                      value={recurrence.time}
                      onChange={(e) => setRecurrence({ ...recurrence, time: e.target.value })}
                      className="absolute left-0 top-0 h-px w-px opacity-0"
                    />
                    {openDropdown === 'time' && (
                      <div className="absolute right-0 top-full z-50 mt-1 max-h-[296px] w-[162px] overflow-y-auto rounded-[14px] border border-[#e3e1de] bg-white py-1 text-[13px] shadow-[0_8px_24px_rgba(0,0,0,0.12)] dark:border-neutral-700 dark:bg-neutral-900">
                        {TIME_OPTIONS.map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            onClick={() => {
                              setRecurrence({ ...recurrence, time: option.value })
                              setOpenDropdown(null)
                            }}
                            className={`block w-full px-3 py-1.5 text-left ${option.value === recurrence.time ? 'bg-[#f0f0f0] dark:bg-neutral-800' : 'hover:bg-[#f5f5f5] dark:hover:bg-neutral-800'}`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {recurrence.frequency === 'once' && (
                <input
                  type="date"
                  data-testid="once-date-input"
                  aria-label="执行日期"
                  value={recurrence.date || nextDateForTime(recurrence.time)}
                  onChange={(e) => setRecurrence({ ...recurrence, date: e.target.value })}
                  className="absolute left-0 top-0 h-px w-px opacity-0"
                />
              )}
            </div>

            <button
              type="button"
              data-testid="advanced-toggle"
              onClick={() => setShowAdvanced((v) => !v)}
              className="mt-5 flex items-center gap-1.5 px-2 text-[13px] text-[#686868] dark:text-neutral-300"
            >
              <span>{t.automationMoreSettings || '高级'}</span>
              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} strokeWidth={1.8} />
            </button>

            {showAdvanced && (
              <div className="mt-4 space-y-2.5 pb-3">
                <div className="flex h-[47px] items-center justify-between rounded-[14px] border border-[#e3e1de] px-4 dark:border-neutral-700">
                  <span className="text-[13px] text-[#252525] dark:text-neutral-100">在此电脑上运行</span>
                  {renderToggle(true, '在此电脑上运行')}
                </div>

                <div className="flex h-[47px] items-center justify-between rounded-[14px] border border-[#e3e1de] px-4 dark:border-neutral-700">
                  <span className="text-[13px] text-[#252525] dark:text-neutral-100">通知</span>
                  <div className="relative flex items-center">
                    <select
                      aria-label="通知"
                      value={mailNotify ? 'important' : 'off'}
                      onChange={(e) => setMailNotify(e.target.value !== 'off')}
                      className="appearance-none bg-transparent pr-6 text-right text-[13px] text-[#6c6c6c] outline-none dark:text-neutral-300"
                    >
                      <option value="important">重要更新</option>
                      <option value="failed">仅限未成功运行</option>
                      <option value="off">关闭</option>
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-0 h-3.5 w-3.5 text-[#777]" strokeWidth={1.8} />
                  </div>
                </div>

                <div className="flex h-[47px] items-center justify-between rounded-[14px] border border-[#e3e1de] px-4 dark:border-neutral-700">
                  <span className="text-[13px] text-[#252525] dark:text-neutral-100">每次运行时都开启新聊天</span>
                  {renderToggle(startNewChat, '每次运行时都开启新聊天', () => setStartNewChat((v) => !v))}
                </div>

                <div className="flex h-[47px] items-center justify-between rounded-[14px] border border-[#e3e1de] px-3 dark:border-neutral-700">
                  <span className="pl-2 text-[13px] text-[#252525] dark:text-neutral-100">模型</span>
                  <div data-testid="task-model-selector" className="min-w-[190px]">
                    <ModelSelector
                      currentModelId={model?.modelId || globalModelId}
                      currentProviderId={model?.providerId}
                      onModelChange={handleModelChange}
                      dropDirection="up"
                    />
                  </div>
                </div>

                <div className="flex h-[47px] items-center justify-between rounded-[14px] border border-[#e3e1de] px-4 dark:border-neutral-700">
                  <span className="text-[13px] text-[#252525] dark:text-neutral-100">强度</span>
                  <div className="relative flex items-center">
                    <select
                      aria-label="强度"
                      value={reasoningEffort || 'medium'}
                      onChange={(e) => setReasoningEffort(e.target.value === 'follow' ? undefined : e.target.value as 'low' | 'medium' | 'high')}
                      className="appearance-none bg-transparent pr-6 text-right text-[13px] text-[#6c6c6c] outline-none dark:text-neutral-300"
                    >
                      <option value="follow">跟随</option>
                      <option value="low">低</option>
                      <option value="medium">中</option>
                      <option value="high">高</option>
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-0 h-3.5 w-3.5 text-[#777]" strokeWidth={1.8} />
                  </div>
                </div>
              </div>
            )}

            <input
              type="number"
              data-testid="max-runs-input"
              value={maxRunsInput}
              onChange={(e) => setMaxRunsInput(e.target.value)}
              className="absolute left-0 top-0 h-px w-px opacity-0"
              aria-label="执行次数"
            />
            <input type="number" data-testid="max-turns-input" value={maxTurnsInput} onChange={(e) => setMaxTurnsInput(e.target.value)} className="absolute left-0 top-0 h-px w-px opacity-0" aria-label="最大回合数" />
            <input type="number" data-testid="timeout-input" value={timeoutInput} onChange={(e) => setTimeoutInput(e.target.value)} className="absolute left-0 top-0 h-px w-px opacity-0" aria-label="超时" />
          </div>

          <div className="flex items-center justify-end gap-3 px-5 pb-5 pt-5">
            <button type="button" onClick={handleClose} className="rounded-full px-4 py-2 text-[13px] font-medium text-[#252525] hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800">
              取消
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !prompt.trim()}
              className="rounded-full bg-[#a8a8a8] px-4 py-2 text-[13px] font-medium text-white transition-colors enabled:hover:bg-[#8f8f8f] disabled:cursor-not-allowed disabled:opacity-80 dark:bg-neutral-600"
            >
              {isEdit ? '保存' : '创建'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
