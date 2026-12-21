import { create } from 'zustand'
import type { CronRun } from '../../../shared/types'
import { describeCronRule } from '../utils/cronHelper'
import { useWorkspaceCatalog } from './workspaceCatalog'

export interface ScheduledTask {
  id: string
  workspaceId?: string
  title: string
  prompt: string
  schedule: string
  createdAt: string
  lastFiredAt?: string
  paused?: boolean
  category?: string
  /** 无人值守权限：auto=执行回合跳过审批（默认），ask=需审批（10 分钟超时自动拒绝） */
  permissionMode?: 'auto' | 'ask'
  /** 自动暂停原因（连续失败达阈值时由 host 写入） */
  disabledReason?: string
  /** 任务专属模型；缺省=跟随全局当前模型 */
  model?: { modelId: string; providerId?: string }
  /** 思考强度；缺省=不发送该参数 */
  reasoningEffort?: 'low' | 'medium' | 'high'
  /** 产出文件存放目录（相对工作区或绝对路径） */
  outputDir?: string
  /** 邮件通知开关（run 终态推送到配置邮箱）；缺省=发送，false=该任务不发 */
  mailNotify?: boolean
  /** 结果邮件附上产出目录中本次执行生成的文件（需 outputDir） */
  mailAttachOutputs?: boolean
  /** 显式允许任务在仓库内写文件并 git 提交/推送（「提交 PR」类任务）；缺省禁止 */
  allowRepoWrites?: boolean
  /** 能力维度（与审批正交）：readonly=工具层强制禁写（含 Bash 间接写）；缺省=允许修改 */
  writeAccess?: 'readonly' | 'allow'
  /** 任务级最大执行回合数；缺省=引擎默认 25 */
  maxTurns?: number
  /** 任务级执行墙钟超时（毫秒）；缺省=不限时 */
  timeoutMs?: number
  /** 一次性/有限次（AUTO-001）：定时受理次数上限（1=一次性）；缺省=无限循环。host 记账后自动停用 */
  maxRuns?: number
  /** 已定时受理次数（host 写入，只读展示；手动触发不计） */
  runCount?: number
}

export interface PresetTemplate {
  id: string
  icon: 'laptop' | 'plane' | 'sun' | 'wallet' | 'sleep'
  title: string
  description: string
  defaultPrompt: string
  defaultSchedule: string
}

export const PRESET_TEMPLATES: PresetTemplate[] = [
  {
    id: 'agent-training',
    icon: 'laptop',
    title: 'AI Agent 工程实战训练',
    description: '每周通过一个真实工程故障场景，练习 LangGraph、SSE 与 Agent 系统设计',
    defaultPrompt: '每周通过一个真实工程故障场景，练习 LangGraph、SSE 与 Agent 系统设计，并生成详尽的技术演练题解与架构分析。',
    defaultSchedule: '0 9 * * 1' // 每周一 09:00
  },
  {
    id: 'langgraph-alerts',
    icon: 'laptop',
    title: 'LangGraph 流式接口变更预警',
    description: '当 LangGraph 或 useStream 出现重要的流式 API 兼容性变化时通知我',
    defaultPrompt: '检查 LangGraph 与 useStream 仓库及相关生态的最新 Release Notes 和 Commit，如果出现流式 API 兼容性变化或重要 Breaking Changes，整理成预警报告。',
    defaultSchedule: '0 9 * * 1-5' // 工作日 09:00
  },
  {
    id: 'travel-flights',
    icon: 'plane',
    title: '为出行查找航班',
    description: '为即将到来的旅行寻找最划算的机票。',
    defaultPrompt: '帮我为即将到来的旅行设置机票价格监测。问问我的出发地、目的地、出行日期、预算，以及多久查询一次。有合适的航班时通知我。',
    defaultSchedule: '0 10 * * 5' // 每周五 10:00
  },
  {
    id: 'daily-briefing',
    icon: 'sun',
    title: '每日简报',
    description: '个性化每日简报，聚焦你最关心的话题。',
    defaultPrompt: '帮我设置一份简洁的每日简报，涵盖我最关心的话题。汇总技术前沿动态、GitHub Trending 与当日核心待办。',
    defaultSchedule: '0 8 * * *' // 每天 08:00
  },
  {
    id: 'weekly-finance',
    icon: 'wallet',
    title: '每周更新财务状况',
    description: '回顾我最近的支出，看看有哪些需要注意的事项。',
    defaultPrompt: '回顾我最近的支出和账目记录，统计本周收支明细与预算使用比例，指出需要注意的事项与优化建议。',
    defaultSchedule: '0 20 * * 0' // 每周日 20:00
  },
  {
    id: 'sleep-guide',
    icon: 'sleep',
    title: '睡眠指导',
    description: '跟踪我的睡眠质量，帮助我改善生活习惯。',
    defaultPrompt: '跟踪我的作息与睡眠质量记录，在每晚睡前提供改善生活习惯的针对性指导与放松建议。',
    defaultSchedule: '0 22 * * *' // 每天 22:00
  },
  {
    id: 'heartbeat-patrol',
    icon: 'sun',
    title: '心跳巡检',
    description: '周期自检项目构建、磁盘与关键服务：异常详报，无事报平安。',
    defaultPrompt: '执行一次周期性心跳巡检：1) 检查当前工作区项目能否正常构建或启动；2) 检查磁盘剩余空间是否充足（低于 10% 告警）；3) 检查关键服务/进程是否存活。全部正常时用一两句话报平安；发现任何异常则详细报告现象、原因与建议。本次巡检只回复结论，不要写入任何文件。',
    defaultSchedule: '*/30 * * * *' // 每 30 分钟
  },
  {
    id: 'subagent-research',
    icon: 'laptop',
    title: '子代理并行调研',
    description: '每周一上午用子代理并行调研 3 个 GitHub 仓库，汇总一份周报。',
    defaultPrompt: '用 spawn_agent 并行启动 3 个子代理，分别调研 3 个 GitHub 仓库（默认：langchain-ai/langchain、microsoft/autogen、openai/openai-cookbook，可按我此后的说明调整），各自总结本周新增功能、重要变更与值得关注的问题；再用 wait_agent 等待全部完成后，把结果汇总成一份结构化周报。',
    defaultSchedule: '0 9 * * 1' // 每周一 09:00
  },
  {
    id: 'code-review',
    icon: 'laptop',
    title: '代码审查',
    description: '每个工作日上午只读审查最近一次提交，给出问题清单与改进建议。',
    // 审查范围限定 1 个 commit：实测 3 commit 会耗尽回合上限（2026-11-01 交接）
    defaultPrompt: '审查当前工作区项目最近 1 个 commit 的代码改动：使用 git show HEAD 只读查看，从正确性、安全性、可维护性角度给出问题清单与改进建议，直接在回复中输出审查结论。只审查这一个提交，不要展开到更早历史，不要写入任何文件。',
    defaultSchedule: '0 9 * * 1-5' // 工作日 09:00
  }
]

interface ScheduledTasksState {
  tasks: ScheduledTask[]
  /** 执行记录（全任务最新优先），由 cron:runs 拉取 + cron-run 推送实时维护 */
  runs: CronRun[]
  runsLoaded: boolean
  selectedTaskId: string | null
  searchQuery: string
  filterStatus: 'all' | 'upcoming' | 'paused'
  /** 列表排序：created=创建先后；nextRun=当天下次执行时间近者在前 */
  sortOrder: 'created' | 'nextRun'
  isCreateModalOpen: boolean
  modalMode: 'create' | 'edit'
  editingTask: ScheduledTask | null

  // Actions
  loadTasks: (workspacePath?: string) => Promise<void>
  handleCronRunFinished: (run: CronRun) => void
  setSelectedTaskId: (id: string | null) => void
  setSearchQuery: (q: string) => void
  setFilterStatus: (filter: 'all' | 'upcoming' | 'paused') => void
  setSortOrder: (order: 'created' | 'nextRun') => void
  openCreateModal: (template?: PresetTemplate) => void
  openEditModal: (task: ScheduledTask) => void
  closeModal: () => void
  saveTask: (task: Omit<ScheduledTask, 'createdAt'> & { createdAt?: string }) => Promise<ScheduledTask>
  deleteTask: (id: string) => Promise<boolean>
  togglePause: (id: string) => Promise<void>
  runNow: (id: string) => Promise<{ ok: boolean; error?: string }>
}

function mapRemoteTask(r: any): ScheduledTask {
  return {
    id: r.id || `task-${Date.now()}`,
    workspaceId: r.workspaceId,
    // P3④：无 title 的存量条目兜底改为节奏描述（不再裸 slice 丢频率词）
    title: r.title || (r.schedule ? describeCronRule(r.schedule) : '') || r.prompt?.slice(0, 30) || '已安排任务',
    prompt: r.prompt || '',
    schedule: r.schedule || '0 9 * * *',
    createdAt: r.createdAt || new Date().toISOString(),
    lastFiredAt: r.lastFiredAt,
    paused: Boolean(r.paused),
    category: r.category,
    permissionMode: r.permissionMode === 'ask' ? 'ask' : 'auto',
    disabledReason: r.disabledReason,
    model: r.model?.modelId ? { modelId: r.model.modelId, providerId: r.model.providerId } : undefined,
    reasoningEffort: r.reasoningEffort,
    outputDir: r.outputDir,
    // 布尔偏好字段透传：丢弃会让「编辑→保存」把用户已关的开关静默改回默认
    mailNotify: r.mailNotify !== false,
    mailAttachOutputs: r.mailAttachOutputs === true,
    allowRepoWrites: r.allowRepoWrites === true,
    writeAccess: r.writeAccess === 'readonly' ? 'readonly' : undefined,
    maxTurns: typeof r.maxTurns === 'number' ? r.maxTurns : undefined,
    timeoutMs: typeof r.timeoutMs === 'number' ? r.timeoutMs : undefined,
    maxRuns: typeof r.maxRuns === 'number' ? r.maxRuns : undefined,
    runCount: typeof r.runCount === 'number' ? r.runCount : undefined
  }
}

let loadGeneration = 0
export const useScheduledTasksStore = create<ScheduledTasksState>((set, get) => ({
  tasks: [],
  runs: [],
  runsLoaded: false,
  selectedTaskId: null,
  searchQuery: '',
  filterStatus: 'all',
  sortOrder: 'nextRun',
  isCreateModalOpen: false,
  modalMode: 'create',
  editingTask: null,

  loadTasks: async (workspacePath?: string) => {
    const generation = ++loadGeneration
    try {
      if (window.electronAPI?.listCronTasks) {
        const remote = await window.electronAPI.listCronTasks(workspacePath)
        if (generation !== loadGeneration) return
        if (Array.isArray(remote)) {
          set({ tasks: remote.map(mapRemoteTask) })
        }
      }
    } catch {}
    try {
      if (window.electronAPI?.listCronRuns) {
        const runs = await window.electronAPI.listCronRuns(undefined, workspacePath)
        if (generation === loadGeneration && Array.isArray(runs)) set({ runs, runsLoaded: true })
      }
    } catch {}
  },

  handleCronRunFinished: (run) => {
    const active = useWorkspaceCatalog.getState().activeWorkspaceId
    if (active && run.workspaceId && run.workspaceId !== active) return
    set((state) => {
      const others = state.runs.filter((r) => r.runId !== run.runId)
      const runs = [run, ...others].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      return { runs }
    })
    // The terminal event carries the authoritative run ledger, while the
    // task snapshot carries paused/runCount/disabledReason. Refresh both so
    // an open task detail reflects one-time/finite completion without a
    // manual window reload.
    void get().loadTasks()
  },

  setSelectedTaskId: (id) => set({ selectedTaskId: id }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setFilterStatus: (filterStatus) => set({ filterStatus }),
  setSortOrder: (sortOrder) => set({ sortOrder }),

  openCreateModal: (template) => {
    if (template) {
      const draft: ScheduledTask = {
        id: `task-${Date.now()}`,
        title: template.title,
        prompt: template.defaultPrompt,
        schedule: template.defaultSchedule,
        createdAt: new Date().toISOString(),
        permissionMode: 'auto'
      }
      set({ isCreateModalOpen: true, modalMode: 'create', editingTask: draft })
    } else {
      set({
        isCreateModalOpen: true,
        modalMode: 'create',
        editingTask: {
          id: `task-${Date.now()}`,
          title: '',
          prompt: '',
          schedule: '0 9 * * *',
          createdAt: new Date().toISOString(),
          permissionMode: 'auto'
        }
      })
    }
  },

  openEditModal: (task) => set({ isCreateModalOpen: true, modalMode: 'edit', editingTask: task }),
  closeModal: () => set({ isCreateModalOpen: false, editingTask: null }),

  saveTask: async (taskDraft) => {
    const draft: ScheduledTask = {
      ...taskDraft,
      createdAt: taskDraft.createdAt || new Date().toISOString(),
      title: taskDraft.title.trim() || '未命名自动化任务'
    }

    const saved = await window.electronAPI?.saveCronTask?.(draft)
    const task = saved?.id ? mapRemoteTask(saved) : draft
    const existing = get().tasks
    const idx = existing.findIndex((t) => t.id === task.id)
    let updated: ScheduledTask[]
    if (idx >= 0) {
      updated = [...existing]
      updated[idx] = task
    } else {
      updated = [task, ...existing]
    }

    set({ tasks: updated, isCreateModalOpen: false, editingTask: null })

    return task
  },

  deleteTask: async (id) => {
    if (await window.electronAPI?.deleteCronTask?.(id) === false) return false
    const remaining = get().tasks.filter((t) => t.id !== id)
    const selected = get().selectedTaskId === id ? null : get().selectedTaskId
    set({ tasks: remaining, selectedTaskId: selected })

    return true
  },

  togglePause: async (id) => {
    const current = get().tasks
    const target = current.find((t) => t.id === id)
    if (!target) return

    const updatedTask: ScheduledTask = { ...target, paused: !target.paused, disabledReason: undefined }
    const saved = await window.electronAPI?.saveCronTask?.(updatedTask, undefined, 'pause')
    const task = saved?.id ? mapRemoteTask(saved) : updatedTask
    set(state => ({ tasks: state.tasks.map(t => t.id === id ? task : t) }))
  },

  runNow: async (id) => {
    const target = get().tasks.find((t) => t.id === id)
    if (!target) return { ok: false, error: 'Task not found' }

    try {
      if (window.electronAPI?.runCronTaskNow) {
        const res = await window.electronAPI.runCronTaskNow(id)
        if (res?.ok) {
          const nowIso = new Date().toISOString()
          set((state) => ({ tasks: state.tasks.map((t) => (t.id === id ? { ...t, lastFiredAt: nowIso } : t)) }))
        }
        return res
      }
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) }
    }

    // Fallback in non-Electron test mode
    return { ok: true }
  }
}))

// Switching between sibling workspaces leaves the path unchanged. Clear the
// previous view immediately and discard replies that belonged to that view.
useWorkspaceCatalog.subscribe((state, previous) => {
  if (state.activeWorkspaceId === previous.activeWorkspaceId && state.catalog?.hostId === previous.catalog?.hostId) return
  loadGeneration++
  useScheduledTasksStore.setState({
    tasks: [], runs: [], runsLoaded: false, selectedTaskId: null, isCreateModalOpen: false, editingTask: null
  })
})
