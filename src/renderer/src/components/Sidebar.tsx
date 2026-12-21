import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useDraggable } from '@dnd-kit/core'
import { useArtifactStore } from '../stores/artifactStore'
import { useScheduledTasksStore } from '../stores/scheduledTasksStore'
import { useSubagentsStore, startSubagentsPolling } from '../stores/subagentsStore'
import { useI18n } from '../i18n'
import { useDesktopText } from '../i18n/desktop'
import {
  LayoutGrid, Pin, PinOff, SquarePen, FolderOpen, Folder, Settings, ListFilter,
  Clock,
  Trash2,
  FolderInput,
  ChevronDown,
  Pencil,
  Check,
  Search,
  FileText,
  FileEdit,
  Archive,
  Briefcase,
  Bot,
  Terminal,
  Brain,
  Library,
  SlidersHorizontal,
  Globe
} from 'lucide-react'
import { SessionSummary } from '@shared/types'
import type { WorkspaceCatalog, WorkspaceRecord } from '@shared/workspaceCatalog'
import { useWorkspaceCatalog } from '../stores/workspaceCatalog'
import { ProjectWorkspaceNavigation } from './ProjectWorkspaceNavigation'
import { useWorkspaceText } from './ProjectWorkspaceText'
import { useSessionMetaStore } from '../workspace/session-meta'
import { showSideTool } from '../workspace/desktopGrid'

export interface SidebarProps {
  currentConversationId?: string
  workspace?: string
  refreshTrigger?: number
  onSelectConversation?: (id: string, title: string, projectName: string) => void
  onSelectWorkspace?: (workspace: WorkspaceRecord | null) => void
  onNewConversation?: () => void
  /** 深链打开设置:可携带 SettingsModal 的 tab id(model/memory/...) */
  onOpenSettings?: (tab?: string) => void
  onOpenTerminal?: () => void
  onDeleteConversation?: (id: string) => void
  searchRequest?: number
  workMode?: 'cowork' | 'code'
  onWorkModeChange?: (mode: 'cowork' | 'code') => void
  activeMainView?: 'workspace' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library'
  onNavigateMainView?: (view: 'workspace' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library') => void
  /** 全局审批挂起计数（sessionId → 挂起数）：任务项渲染绿色「等待确认」胶囊 */
  pendingApprovalCounts?: Record<string, number>
}

interface ProjectGroup {
  id: string
  name: string
  workspacePath: string
  isExpanded: boolean
  sessions: SessionSummary[]
}

// 自动化任务会话约定：主进程 cronSessionId 生成 cron-<entryId>（src/main/host/entry.ts）
const isCronSession = (id: string) => id.startsWith('cron-')

function getProjectNameFromPath(pathStr?: string): string {
  if (!pathStr) return 'Agent'
  const clean = pathStr.replace(/[/\\]+$/, '')
  const parts = clean.split(/[/\\]/)
  return parts[parts.length - 1] || 'Agent'
}

function groupSessions(
  sessions: SessionSummary[], path: string | undefined,
  catalog: WorkspaceCatalog | null, activeId: string | null
): ProjectGroup[] {
  const spaces = new Map(catalog?.workspaces.map(w => [w.id, w]))
  const archivedProjects = new Set(catalog?.projects.filter(p => p.archivedAt).map(p => p.id))
  const groups = new Map<string, ProjectGroup>()
  const current = activeId ? spaces.get(activeId) : undefined
  const first = current ? 'workspace:' + current.id : path || 'default'
  if (current || !spaces.size) {
    groups.set(first, {
      id: first, name: current?.name ?? getProjectNameFromPath(path),
      workspacePath: current?.path ?? path ?? '', isExpanded: true, sessions: []
    })
  }
  for (const session of sessions) {
    const id = catalog?.sessionWorkspaces[session.id] ?? session.workspaceId
    if (activeId && id !== activeId) continue
    const space = id ? spaces.get(id) : undefined
    if (space && (space.archivedAt || archivedProjects.has(space.projectId))) continue
    // Keep unassigned history path-based. Sharing a path never grants membership in a workspace.
    const key = space ? 'workspace:' + space.id : session.workspacePath || 'default'
    if (!groups.has(key)) {
      groups.set(key, {
        id: key, name: space?.name ?? getProjectNameFromPath(session.workspacePath),
        workspacePath: space?.path ?? session.workspacePath, isExpanded: true, sessions: []
      })
    }
    groups.get(key)!.sessions.push(session)
  }
  return Array.from(groups.values()).sort((a, b) =>
    a.id === first ? -1 : b.id === first ? 1 : a.name.localeCompare(b.name))
}

// ---- 可装卸导航条目:功能目录(ALL) + 默认集合(DEFAULT) + localStorage 可见性 ----
// ALL 是「功能目录」:铅笔面板里全部可勾选;DEFAULT 是未定制时的默认上栏集合,
// 后加入目录的功能(终端/模型设置/记忆)默认不上栏,由用户按需装上。
type NavId =
  | 'projects'
  | 'browserAgent'
  | 'artifacts'
  | 'scheduled'
  | 'subagents'
  | 'word'
  | 'library'
  | 'customize'
  | 'terminal'
  | 'modelSettings'
  | 'memory'
const ALL_NAV_IDS: NavId[] = [
  'projects',
  'browserAgent',
  'artifacts',
  'scheduled',
  'subagents',
  'word',
  'library',
  'customize',
  'terminal',
  'modelSettings',
  'memory'
]
const DEFAULT_NAV_IDS: NavId[] = ['projects', 'browserAgent', 'artifacts', 'scheduled', 'subagents', 'word', 'library', 'customize']
const NAV_VISIBLE_KEY = 'nexus_sidebar_nav_visible'

function loadVisibleNavIds(): NavId[] {
  try {
    const raw = localStorage.getItem(NAV_VISIBLE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      // 合法数组即尊重(含空集——用户全部卸掉后铅笔按钮仍可恢复);仅非法内容回退默认集合
      if (Array.isArray(parsed)) {
        const filtered = parsed.filter((x): x is NavId => typeof x === 'string' && (ALL_NAV_IDS as string[]).includes(x))
        // Existing installs stored the pre-AI-Browser list; surface the new entry once.
        return filtered.includes('browserAgent') ? filtered : [...filtered, 'browserAgent']
      }
    }
  } catch {}
  return DEFAULT_NAV_IDS
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentConversationId,
  workspace,
  refreshTrigger = 0,
  pendingApprovalCounts,
  onSelectConversation,
  onSelectWorkspace,
  onNewConversation,
  onOpenSettings,
  onOpenTerminal,
  onDeleteConversation,
  searchRequest,
  workMode: _workModeProp,
  onWorkModeChange: _onWorkModeChange,
  activeMainView = 'workspace',
  onNavigateMainView
}) => {
  const { t } = useI18n()
  const text = useDesktopText()
  const workspaceText = useWorkspaceText()
  const [navExpanded, setNavExpanded] = useState(true)
  const [showMore, setShowMore] = useState(false)
  const [pins, setPins] = useState<string[]>(() => {
    try {
      const ids = JSON.parse(localStorage.getItem('nexus_sidebar_pins') || '[]')
      if (Array.isArray(ids)) return ids.filter(id => typeof id === 'string')
    } catch {}
    return []
  })
  function togglePin(id: string) {
    const next = pins.includes(id) ? pins.filter(key => key !== id) : [id, ...pins]
    setPins(next)
    try { localStorage.setItem('nexus_sidebar_pins', JSON.stringify(next)) } catch {}
  }
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!searchRequest) return
    setShowFilter(true)
    search.current?.focus()
  }, [searchRequest])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [workspaceRequest, setWorkspaceRequest] = useState<{ session?: SessionSummary } | null>(null)
  const { catalog, activeWorkspaceId, refresh } = useWorkspaceCatalog()
  const projectGroups = useMemo(
    () => groupSessions(sessions, workspace, catalog, activeWorkspaceId),
    [sessions, workspace, catalog, activeWorkspaceId]
  )
  const [activeNav, setActiveNav] = useState<'projects' | 'browserAgent' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library' | 'customize' | 'terminal' | 'modelSettings' | 'memory' | null>(null)
  const [visibleNav, setVisibleNav] = useState<NavId[]>(loadVisibleNavIds)
  const [navMenuOpen, setNavMenuOpen] = useState(false)
  const navMenuRef = useRef<HTMLDivElement>(null)

  const [filterQuery, setFilterQuery] = useState<string>('')
  const [showFilter, setShowFilter] = useState<boolean>(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState<string>('')

  // 侧边栏宽度可调节 (默认由 216px 扩宽至 260px，支持 200px~500px 自由拖动并本地持久化)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('nexus_sidebar_width')
      if (saved) {
        const val = Number(saved)
        if (val >= 200 && val <= 500) return val
      }
    } catch {}
    return 260
  })

  const asideRef = useRef<HTMLElement>(null)
  const [isDragging, setIsDragging] = useState(false)
  const isResizingRef = useRef(false)
  const rafIdRef = useRef<number | null>(null)
  const currentWidthRef = useRef<number>(sidebarWidth)

  useEffect(() => {
    currentWidthRef.current = sidebarWidth
  }, [sidebarWidth])

  const handleMouseDownResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    isResizingRef.current = true
    setIsDragging(true)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!isResizingRef.current) return
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
      }
      rafIdRef.current = requestAnimationFrame(() => {
        const maxW = Math.min(500, Math.floor(window.innerWidth * 0.45))
        const nextW = Math.min(Math.max(moveEvent.clientX, 200), maxW)
        currentWidthRef.current = nextW
        if (asideRef.current) {
          asideRef.current.style.width = `${nextW}px`
        }
      })
    }

    const finishDrag = () => {
      if (!isResizingRef.current) return
      isResizingRef.current = false
      setIsDragging(false)
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', finishDrag)
      window.removeEventListener('blur', finishDrag)

      const finalW = currentWidthRef.current
      setSidebarWidth(finalW)
      try {
        localStorage.setItem('nexus_sidebar_width', String(finalW))
      } catch {}
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', finishDrag)
    window.addEventListener('blur', finishDrag)
  }, [])

  const handleStartRename = (e: React.MouseEvent, session: SessionSummary) => {
    e.stopPropagation()
    setEditingSessionId(session.id)
    setEditingTitle(session.title)
  }

  const handleSaveRename = async (id: string) => {
    const trimmed = editingTitle.trim()
    if (trimmed && trimmed !== '') {
      await window.electronAPI?.renameSession?.(id, trimmed)
      await loadSessions()
    }
    setEditingSessionId(null)
  }

  const handleCancelRename = () => {
    setEditingSessionId(null)
  }

  // 导航条目装卸:切换可见性并按注册表顺序持久化(空集也允许——铅笔按钮始终可恢复)
  const toggleNavEntry = (id: NavId) => {
    setNavExpanded(true)
    setShowMore(true)
    setVisibleNav((prev) => {
      const next = prev.includes(id)
        ? ALL_NAV_IDS.filter((x) => prev.includes(x) && x !== id)
        : ALL_NAV_IDS.filter((x) => prev.includes(x) || x === id)
      try {
        localStorage.setItem(NAV_VISIBLE_KEY, JSON.stringify(next))
      } catch {}
      return next
    })
  }

  // 装卸面板:点击面板外或 Esc 关闭
  useEffect(() => {
    if (!navMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (navMenuRef.current && !navMenuRef.current.contains(e.target as Node)) setNavMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNavMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [navMenuOpen])

  // Load real sessions from backend / local sessionStore
  // 请求序号防陈旧回写:并发两次加载时,慢返回的旧响应不得覆盖新响应(nexus-sessions-changed 与 refreshTrigger 几乎同刻触发)
  const loadSessionsSeqRef = useRef(0)
  const loadSessions = useCallback(async () => {
    const seq = ++loadSessionsSeqRef.current
    try {
      const [list] = await Promise.all([window.electronAPI?.listSessions?.(), refresh()])
      if (seq !== loadSessionsSeqRef.current) return
      if (list) setSessions(list)
    } catch (err) {
      console.error('Failed to load sessions in sidebar:', err)
    }
    void useScheduledTasksStore.getState().loadTasks(workspace)
  }, [workspace, refresh])

  useEffect(() => {
    if (!currentConversationId) return
    for (const group of projectGroups) {
      const current = group.sessions.find(session => session.id === currentConversationId)
      if (current && current.title !== 'New Conversation' && current.title !== 'New Task') {
        useSessionMetaStore.getState().setSessionTitle(current.id, current.title)
        break
      }
    }
  }, [currentConversationId, projectGroups])

  // R9: 侧栏子代理徽标(轻量轮询,挂载期常驻)
  useEffect(() => startSubagentsPolling(3000), [])

  useEffect(() => {
    loadSessions()
  }, [loadSessions, refreshTrigger])

  // 会话列表跨组件刷新 + 回合生命周期刷新：覆盖 fork、落地页首条消息、
  // 任意分屏与远程触发等入口。
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        void loadSessions()
      }, 300)
    }
    const handler = () => void loadSessions()
    window.addEventListener('nexus-sessions-changed', handler)
    const unsub = window.electronAPI?.onAgentEventBatch?.((batch) => {
      for (const item of batch) {
        if (item.event.type === 'turn_started') { schedule(); break }
        if (item.event.type === 'status_change' && ['completed', 'error'].includes(item.event.status)) { schedule(); break }
      }
    })
    return () => {
      window.removeEventListener('nexus-sessions-changed', handler)
      unsub?.()
      if (timer) clearTimeout(timer)
    }
  }, [loadSessions])

  const handleDelete = (e: React.MouseEvent, id: string) => {
    e.stopPropagation()
    if (onDeleteConversation) {
      onDeleteConversation(id)
    } else {
      window.electronAPI?.deleteSession?.(id).then(() => loadSessions())
    }
  }

  const artifactsEnabled = useArtifactStore((s) => s.enabled)
  const artifactCount = Object.keys(useArtifactStore((s) => s.artifacts)).length
  const scheduledCount = useScheduledTasksStore((s) => s.tasks.length)
  const subagentLiveCount = useSubagentsStore((s) => s.liveCount)
  // 自动化会话运行中标识：runs 由 loadTasks 拉取 + cron-run 推送实时维护
  const cronRuns = useScheduledTasksStore((s) => s.runs)
  const runningCronSessions = new Set(cronRuns.filter((r) => r.status === 'running').map((r) => r.sessionId))

  // 导航注册表:条目顺序/图标/行为单一事实来源,渲染与装卸面板共用
  const navEntries: {
    id: NavId
    icon: React.ComponentType<{ className?: string }>
    label: string
    onClick: () => void
    active: boolean
    badge?: number
    badgeLive?: boolean
  }[] = [
    {
      id: 'projects',
      icon: Archive,
      label: t.projects,
      onClick: () => {
        setActiveNav('projects')
        if (catalog) setWorkspaceRequest({})
        onNavigateMainView?.('workspace')
      },
      active: activeNav === 'projects' && activeMainView === 'workspace'
    },
    {
      id: 'browserAgent',
      icon: Globe,
      label: t.browserAgent,
      onClick: () => {
        setActiveNav('browserAgent')
        _onWorkModeChange?.('code')
        onNavigateMainView?.('workspace')
        showSideTool({ kind: 'browser_agent' })
      },
      active: activeNav === 'browserAgent' && activeMainView === 'workspace'
    },
    {
      id: 'artifacts',
      icon: FileText,
      label: t.artifacts,
      onClick: () => {
        setActiveNav('artifacts')
        onNavigateMainView?.('artifacts')
      },
      active: activeMainView === 'artifacts',
      badge: artifactCount
    },
    {
      id: 'scheduled',
      icon: Clock,
      label: t.scheduled,
      onClick: () => {
        setActiveNav('scheduled')
        onNavigateMainView?.('scheduled')
      },
      active: activeMainView === 'scheduled',
      badge: scheduledCount
    },
    {
      id: 'subagents',
      icon: Bot,
      label: t.subagents,
      onClick: () => {
        setActiveNav('subagents')
        onNavigateMainView?.('subagents')
      },
      active: activeMainView === 'subagents',
      badge: subagentLiveCount,
      badgeLive: true
    },
    {
      id: 'word',
      icon: FileEdit,
      label: t.wordDocs,
      onClick: () => {
        setActiveNav('word')
        onNavigateMainView?.('word')
      },
      active: activeMainView === 'word'
    },
    {
      id: 'library',
      icon: Library,
      label: t.library,
      onClick: () => {
        setActiveNav('library')
        onNavigateMainView?.('library')
      },
      active: activeMainView === 'library'
    },
    {
      id: 'customize',
      icon: Briefcase,
      label: t.customize,
      onClick: () => {
        setActiveNav('customize')
        onOpenSettings?.()
      },
      active: activeNav === 'customize'
    },
    {
      id: 'terminal',
      icon: Terminal,
      label: t.terminal,
      onClick: () => {
        setActiveNav('terminal')
        onOpenTerminal?.()
      },
      active: activeNav === 'terminal'
    },
    {
      id: 'modelSettings',
      icon: SlidersHorizontal,
      label: t.modelSettings,
      onClick: () => {
        setActiveNav('modelSettings')
        onOpenSettings?.('model')
      },
      active: activeNav === 'modelSettings'
    },
    {
      id: 'memory',
      icon: Brain,
      label: t.memory,
      onClick: () => {
        setActiveNav('memory')
        onOpenSettings?.('memory')
      },
      active: activeNav === 'memory'
    }
  ]

  const primary: NavId[] = ['browserAgent', 'library', 'word', 'scheduled']
  const entries = navEntries
    .filter(entry => visibleNav.includes(entry.id) && (entry.id !== 'artifacts' || artifactsEnabled))
    .sort((a, b) => (primary.includes(a.id) ? primary.indexOf(a.id) : primary.length)
      - (primary.includes(b.id) ? primary.indexOf(b.id) : primary.length))
  const pinnedIds = new Set(pins)
  const pinned = projectGroups.flatMap(group => group.sessions)
    .filter(session => pinnedIds.has(session.id))
    .sort((a, b) => pins.indexOf(a.id) - pins.indexOf(b.id))
  const groups: ProjectGroup[] = pinned.length
    ? [{ id: 'pinned', name: text('Pinned'), isExpanded: true, workspacePath: '', sessions: pinned }, ...projectGroups]
    : projectGroups

  return (
    <>
      {isDragging && (
        <div
          className="fixed inset-0 z-[9999] cursor-col-resize select-none bg-transparent"
          style={{ pointerEvents: 'auto' }}
        />
      )}
      <aside
        ref={asideRef}
        data-testid="desktop-sidebar"
        style={{ width: sidebarWidth }}
        className="ns-sidebar"
      >
        <div className="ns-brand-row">
          <button className="ns-brand" aria-expanded={navExpanded}
            title={text(navExpanded ? 'Hide navigation' : 'Show navigation')}
            onClick={() => setNavExpanded(open => !open)}>
            <b>{text('Native Science')}</b>
            <ChevronDown size={13} className={navExpanded ? '' : '-rotate-90'} />
          </button>
          <span className="flex-1" />
        <div ref={navMenuRef} className="relative z-50">
          <button
            type="button"
            data-testid="nav-customize-trigger"
            onClick={() => setNavMenuOpen((v) => !v)}
            className="ns-icon opacity-100"
            title={t.customizeNav}
          >
            <ListFilter />
          </button>
          {navMenuOpen && (
            <div
              data-testid="nav-customize-menu"
              className="absolute right-0 top-full mt-1 w-44 rounded-lg border border-[var(--border-subtle)] bg-white dark:bg-[#1a1814] shadow-lg py-1 px-1 space-y-0.5 pointer-events-auto"
            >
              <div className="px-2 py-1 text-[11px] text-[#7a7874] font-medium">{t.customizeNav}</div>
              {navEntries.map((entry) => (
                <label
                  key={entry.id}
                  className="flex items-center gap-2 px-2 py-1 rounded-md text-xs cursor-pointer hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
                >
                  <input
                    type="checkbox"
                    checked={visibleNav.includes(entry.id)}
                    onChange={() => toggleNavEntry(entry.id)}
                    data-testid={`nav-toggle-${entry.id}`}
                    className="accent-amber-600"
                  />
                  <entry.icon className="w-3.5 h-3.5 text-[#565553]" />
                  <span>{entry.label}</span>
                </label>
              ))}
            </div>
          )}
        </div>
          <button className="ns-icon" onClick={() => { setShowFilter(v => !v); setFilterQuery('') }} title={t.searchFilter}><Search /></button>
        </div>
        <button className="ns-new" onClick={() => {
          onNewConversation?.()
          onNavigateMainView?.('workspace')
          setActiveNav(null)
        }}>
          <SquarePen size={18} /><span className="truncate">{text('New chat')}</span>
        </button>
      <div className="ns-nav" hidden={!navExpanded}>
        {entries.map((entry, index) => (
            <button
              key={entry.id}
              hidden={index >= 4 && !showMore}
              type="button"
              data-testid={`nav-${entry.id}`}
              aria-current={entry.active ? 'page' : undefined}
              onClick={entry.onClick}
              className="w-full flex items-center justify-between transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                <entry.icon className="size-[18px]" />
                <span className="truncate">{entry.label}</span>
              </div>
              {entry.badge !== undefined && entry.badge > 0 && (
                <span
                  className={`text-[10px] px-1.5 py-0.2 rounded-full tabular-nums font-normal ${
                    entry.badgeLive
                      ? 'bg-sky-100 dark:bg-sky-900/60 text-sky-700 dark:text-sky-300'
                      : 'bg-neutral-200 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300'
                  }`}
                >
                  {entry.badge}
                </span>
              )}
            </button>
          ))}

        {entries.length > 4 && (
          <button type="button" data-testid="desktop-tools" aria-expanded={showMore}
            className="w-full" onClick={() => setShowMore(value => !value)}>
            <LayoutGrid />{text(showMore ? 'Show less' : 'More')}
          </button>
        )}
      </div>
      {window.electronAPI?.workspaceCatalog && window.electronAPI.workspaceAction && (
        <ProjectWorkspaceNavigation
          key={catalog?.hostId}
          path={workspace}
          request={workspaceRequest}
          pendingApprovalCounts={pendingApprovalCounts}
          onSelect={space => {
            onSelectWorkspace?.(space)
            onNavigateMainView?.('workspace')
            setActiveNav(null)
            setFilterQuery('')
          }}
        />
      )}
      {/* Optional Search / Filter input */}
      {showFilter && (
        <div className="px-3 py-1">
          <input
            type="text"
            ref={search}
            placeholder={text('Find a conversation')}
            onKeyDown={e => {
              if (e.key === 'Escape') { setShowFilter(false); setFilterQuery('') }
            }}
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            className="w-full px-2.5 py-1 text-xs bg-white dark:bg-neutral-900 border border-[var(--border-subtle)] rounded-md focus:outline-none focus:border-amber-500 text-neutral-900 dark:text-white"
            autoFocus
          />
        </div>
      )}

      {/* Tasks List */}
      <div className="ns-sessions">
        {filterQuery && !projectGroups.some(g => g.sessions.some(s => s.title.toLowerCase().includes(filterQuery.toLowerCase()))) &&
          <div className="px-2 py-3 text-xs text-neutral-500">{text('No matching chats')}</div>}
        {groups.map((group) => {
          const isPinned = group === groups[0] && pinned.length > 0
          const filteredSessions = group.sessions.filter((s) => {
            if (!isPinned && pinnedIds.has(s.id)) return false
            if (filterQuery) return s.title.toLowerCase().includes(filterQuery.toLowerCase())
            // 过滤无消息且标题为占位符的草稿，保持侧栏与 Claude Desktop 一致的干净历史
            return s.messageCount === undefined || s.messageCount > 0 || (s.title !== 'New Task' && s.title !== 'New Conversation')
          })
          // 自动化会话沉底：手动会话在前，cron 触发的会话排在同组末尾
          const orderedSessions = [
            ...filteredSessions.filter((s) => !isCronSession(s.id)),
            ...filteredSessions.filter((s) => isCronSession(s.id))
          ]

          const expanded = !!filterQuery || !collapsedGroups.has(group.id)
          if (filterQuery && !orderedSessions.length) return null
          return (
            <div key={group.id} data-pinned={isPinned}>
              {group === projectGroups[0] && <div className="ns-section">{text('Projects')}</div>}
              <button type="button" className={isPinned ? 'ns-section' : 'ns-folder'} title={group.workspacePath} aria-expanded={expanded}
                onClick={() => setCollapsedGroups(prev => {
                  const next = new Set(prev)
                  if (next.has(group.id)) next.delete(group.id)
                  else next.add(group.id)
                  return next
                })}>
                {!isPinned && (expanded ? <FolderOpen size={18} /> : <Folder size={18} />)}
                <span className="truncate">{group.name}</span>
              </button>
              {expanded && orderedSessions.map((session) => {
                const isSelected = activeMainView === 'workspace' && currentConversationId === session.id
                return (
                  <SessionRowDraggable key={session.id} sessionId={session.id} isEditing={editingSessionId === session.id}>
                    <div
                      onClick={() => {
                        // In All chats, the open chat can already have a workspace owner.
                        // Re-selecting it only exits browser zoom, preserving the current layout.
                        if (!isSelected) onSelectConversation?.(session.id, session.title, group.name)
                        onNavigateMainView?.('workspace')
                        setActiveNav(null)
                      }}
                      data-current={isSelected}
                      data-session-id={session.id}
                      className="ns-session group/item relative flex items-center justify-between cursor-pointer transition-colors"
                      title={isCronSession(session.id) ? `${session.title} · ${t.cronSession}` : session.title}
                    >
                      {editingSessionId === session.id ? (
                        <div className="flex items-center gap-1 flex-1 mr-1" onClick={(e) => e.stopPropagation()}>
                          <input
                            autoFocus
                            value={editingTitle}
                            onChange={(e) => setEditingTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleSaveRename(session.id)
                              else if (e.key === 'Escape') handleCancelRename()
                            }}
                            onBlur={() => handleSaveRename(session.id)}
                            className="w-full text-xs leading-5 bg-white dark:bg-neutral-900 border border-amber-500 rounded px-1.5 py-0.5 outline-none font-sans text-neutral-900 dark:text-white"
                          />
                          <button
                            type="button"
                            onClick={() => handleSaveRename(session.id)}
                            className="p-0.5 text-amber-600 dark:text-amber-400 hover:text-amber-700 rounded"
                            title="Save"
                          >
                            <Check className="w-3 h-3" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center gap-2 min-w-0 flex-1 mr-1">
                            {/* Claude Cowork 风格细圆圈 bullet；自动化会话用时钟图标+运行状态色区分 */}
                            {isCronSession(session.id) ? (
                              <Clock
                                data-testid="cron-session-clock"
                                className={`w-3 h-3 shrink-0 stroke-[2] ${
                                  runningCronSessions.has(session.id)
                                    ? 'text-emerald-500'
                                    : isSelected
                                      ? 'text-[#d97757]'
                                      : 'text-neutral-400 dark:text-neutral-500'
                                }`}
                              />
                            ) : null}
                            <span
                              onDoubleClick={(e) => handleStartRename(e, session)}
                              className="truncate"
                            >
                              {session.title}
                            </span>
                            {/* 一比一 ZCode taskList.permissionTag：审批挂起 → 绿色「等待确认」胶囊 */}
                            {(pendingApprovalCounts?.[session.id] ?? 0) > 0 && (
                              <span
                                data-testid="session-awaiting-badge"
                                className="ml-auto h-5 shrink-0 inline-flex items-center rounded-full bg-emerald-100 px-2 text-[12px] font-medium text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                              >
                                {t.taskAwaitingBadge ?? 'Awaiting approval'}
                                {(pendingApprovalCounts?.[session.id] ?? 0) > 1 ? ` · ${pendingApprovalCounts?.[session.id]}` : ''}
                              </span>
                            )}
                          </div>
                        </>
                      )}

                      {/* Action / Hover buttons */}
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button type="button" data-testid="session-pin"
                          title={text(isPinned ? 'Unpin' : 'Pin')}
                          className="ns-pin flex items-center p-0.5 text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
                          onClick={event => { event.stopPropagation(); togglePin(session.id) }}>
                          {isPinned ? <PinOff size={12} /> : <Pin size={12} />}
                        </button>
                        {catalog && window.electronAPI?.workspaceAction && !editingSessionId && (
                          <button type="button" className="ns-pin flex p-0.5 text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
                            aria-label={workspaceText('Move chat') + ' ' + session.title}
                            title={workspaceText('Move chat')}
                            onClick={event => {
                              event.stopPropagation()
                              setWorkspaceRequest({ session })
                            }}>
                            <FolderInput size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => handleStartRename(e, session)}
                          className="hidden group-hover/item:flex items-center justify-center p-0.5 text-neutral-400 hover:text-neutral-700 dark:hover:text-white rounded transition-colors"
                          title="Rename"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => handleDelete(e, session.id)}
                          className="hidden group-hover/item:flex items-center justify-center p-0.5 text-neutral-400 hover:text-red-500 rounded transition-colors"
                          title="Delete"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  </SessionRowDraggable>
                )
              })}
            </div>
          )
        })}
      </div>

      <footer className="ns-profile">
        <button type="button" data-testid="desktop-settings" onClick={() => onOpenSettings?.('general')} title={t.settings}>
          <span className="ns-avatar" aria-hidden="true">{text('Native Science').split(' ').map(word => word[0]).join('')}</span>
          <span className="truncate">{t.settings}</span><Settings size={16} className="ml-auto" />
        </button>
        <button type="button" className="ns-icon" title={t.terminal} onClick={onOpenTerminal}><Terminal /></button>
      </footer>

      {/* 7. 侧边栏宽度拖拽分割条 (透明触控热区由 8px 扩宽至 16px，居中对齐，零色差纯透明，极速流畅响应) */}
      <div
        onMouseDown={handleMouseDownResize}
        onDoubleClick={() => {
          setSidebarWidth(260)
          if (asideRef.current) asideRef.current.style.width = '260px'
          try {
            localStorage.setItem('nexus_sidebar_width', '260')
          } catch {}
        }}
        className="absolute -right-2 top-0 bottom-0 w-4 cursor-col-resize bg-transparent z-40 select-none"
        title={text('Drag to resize, double-click to reset')}
      />
    </aside>
  </>
  )
}

/**
 * 会话行拖拽包装(§5 左右互拖):拖出 = 作为 {kind:'target'} 落到工作区 pane。
 * 重命名态不带监听(输入框 8px 位移会误触发拖拽);拖出后原行仍在(收回语义对称)。
 */
function SessionRowDraggable({
  sessionId,
  isEditing,
  children
}: {
  sessionId: string
  isEditing: boolean
  children: React.ReactNode
}) {
  const { setNodeRef, listeners, attributes } = useDraggable({
    id: `sidebar-session:${sessionId}`,
    data: { payload: { kind: 'target' as const, target: { kind: 'chat' as const, sessionId } } }
  })
  return (
    <div
      ref={setNodeRef}
      {...(isEditing ? {} : listeners)}
      {...(isEditing ? {} : attributes)}
      className="touch-none"
    >
      {children}
    </div>
  )
}

export default Sidebar
