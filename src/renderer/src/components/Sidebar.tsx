import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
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
  Cat,
  Terminal,
  Brain,
  Library,
  SlidersHorizontal,
  Globe,
  Plus,
  Users,
  Home,
  Pause,
  Copy,
  Bell,
  BellOff
} from 'lucide-react'
import { SessionSummary } from '@shared/types'
import type { WorkspaceCatalog, WorkspaceRecord } from '@shared/workspaceCatalog'
import {
  toPresetAvatarHash,
  type CatMetaRecord,
  type GroupMetaRecord,
  type PresetAvatarId,
} from '../../../shared/catsTemplates'
import { useWorkspaceCatalog } from '../stores/workspaceCatalog'
import { ProjectWorkspaceNavigation } from './ProjectWorkspaceNavigation'
import { useWorkspaceText } from './ProjectWorkspaceText'
import { useSessionMetaStore } from '../workspace/session-meta'
import { useLayoutStore } from '../workspace/layout-store'
import { collectAllPanes } from '../workspace/layout-model'
import { useCatsText } from '../i18n/cats'
import { formatCatsError as formatCatsErrorShared } from './cats/errors'
import {
  catsApi,
  catsApprovalApi,
  catsMetaApi,
  isHumanGroupMessage,
  type CatGroup,
  type CatRecord,
  type CatsPendingApproval,
  type GroupMessage,
} from '../services/catsApi'
import { CatAvatarBadge } from './cats/CatAvatarBadge'
import { CatHandoffModal } from './cats/CatHandoffModal'
import { NewCatModal, type NewCatProjectOption } from './cats/NewCatModal'
import { NewGroupModal } from './cats/NewGroupModal'
import { projectNeedsYouItems, type NeedsYouItem } from './cats/needsYouProjection'
import type { CatsNavigationTarget } from './cats'
import { formatRelativeTime as formatRelativeTimeShared } from '../utils/format'

const INVENTORY_REFRESH_DEBOUNCE_MS = 300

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
  activeMainView?: 'workspace' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library' | 'cats'
  onNavigateMainView?: (view: 'workspace' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library' | 'cats') => void
  onNavigateCats?: (target: Omit<CatsNavigationTarget, 'key'>) => void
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

const CATS_UNREAD_KEY = 'nexus_cats_unread_ids'
const CATS_MUTED_KEY = 'nexus_cats_muted_ids'
const CATS_GROUP_UNREAD_KEY = 'nexus_cats_group_unread_ids'
const CATS_GROUP_MUTED_KEY = 'nexus_cats_group_muted_ids'

function loadIdSet(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? new Set(parsed.filter((x): x is string => typeof x === 'string'))
      : new Set()
  } catch {
    return new Set()
  }
}

function togglePersistedId(
  id: string,
  current: Set<string>,
  setter: React.Dispatch<React.SetStateAction<Set<string>>>,
  storageKey: string
): boolean {
  const next = new Set(current)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  setter(next)
  try {
    localStorage.setItem(storageKey, JSON.stringify(Array.from(next)))
    return true
  } catch {
    return false
  }
}

function formatRelativeTime(iso: string | null | undefined, isZh: boolean): string {
  return formatRelativeTimeShared(iso, { locale: isZh ? 'zh' : 'en', fallback: '' })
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
  onNavigateMainView,
  onNavigateCats
}) => {
  const { t, lang } = useI18n()
  const isZh = lang.startsWith('zh')
  const text = useDesktopText()
  const workspaceText = useWorkspaceText()
  const catsText = useCatsText()
  const formatCatsError = (error: unknown): string => formatCatsErrorShared(error, catsText)
  const hasCatsBridge = catsApi.isAvailable()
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
  const [activeNav, setActiveNav] = useState<'projects' | 'browserAgent' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library' | 'cats' | 'customize' | 'terminal' | 'modelSettings' | 'memory' | null>(null)
  const [visibleNav, setVisibleNav] = useState<NavId[]>(loadVisibleNavIds)
  const [navMenuOpen, setNavMenuOpen] = useState(false)
  const navMenuRef = useRef<HTMLDivElement>(null)

  const [filterQuery, setFilterQuery] = useState<string>('')
  const [showFilter, setShowFilter] = useState<boolean>(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState<string>('')
  const [sessionContextMenu, setSessionContextMenu] = useState<{
    session: SessionSummary
    x: number
    y: number
  } | null>(null)
  const sessionContextMenuRef = useRef<HTMLDivElement>(null)
  const [handoffSession, setHandoffSession] = useState<SessionSummary | null>(null)
  const [newCatModalOpen, setNewCatModalOpen] = useState(false)
  const [newGroupModalOpen, setNewGroupModalOpen] = useState(false)
  const [botsAddMenuOpen, setBotsAddMenuOpen] = useState(false)
  const [botsAddMenuPos, setBotsAddMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const botsAddMenuRef = useRef<HTMLDivElement>(null)
  const botsAddButtonRef = useRef<HTMLButtonElement>(null)
  const botsAddPopupRef = useRef<HTMLDivElement>(null)

  const newCatProjects = useMemo<NewCatProjectOption[]>(() => {
    const list: NewCatProjectOption[] = []
    const seen = new Set<string>()
    for (const ws of catalog?.workspaces ?? []) {
      if (ws.archivedAt || !ws.path || seen.has(ws.path)) continue
      seen.add(ws.path)
      list.push({ id: ws.id, name: ws.name, path: ws.path })
    }
    if (workspace && !seen.has(workspace)) {
      const name = workspace.split(/[\\/]/).filter(Boolean).pop() || workspace
      list.push({ id: 'current-workspace', name, path: workspace })
    }
    return list
  }, [catalog, workspace])

  const [botsExpanded, setBotsExpanded] = useState(true)
  const [botsSearchOpen, setBotsSearchOpen] = useState(false)
  const [botsSearch, setBotsSearch] = useState('')
  const [botsCats, setBotsCats] = useState<CatRecord[]>([])
  const botsCatsRef = useRef<CatRecord[]>([])
  const inventoryDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [pendingApprovals, setPendingApprovals] = useState<CatsPendingApproval[]>([])
  const [botsGroups, setBotsGroups] = useState<CatGroup[]>([])
  const [botsMetaById, setBotsMetaById] = useState<Record<string, CatMetaRecord>>({})
  const [groupMetaById, setGroupMetaById] = useState<Record<string, GroupMetaRecord>>({})
  const [botsAvatarUrls, setBotsAvatarUrls] = useState<Record<string, string>>({})
  const [groupDetailsById, setGroupDetailsById] = useState<
    Record<
      string,
      {
        title: string
        memberCatIds: string[]
        memberCount: number
        messages: GroupMessage[]
        userMessageIds: string[]
        lastMessage?: { sender: string; content: string; created_at: string }
      }
    >
  >({})
  const [catLastMsgById, setCatLastMsgById] = useState<
    Record<string, { content: string; created_at: string }>
  >({})
  const [collapsedCats, setCollapsedCats] = useState<Set<string>>(new Set())
  const [unreadCatIds, setUnreadCatIds] = useState<Set<string>>(() => loadIdSet(CATS_UNREAD_KEY))
  const [mutedCatIds, setMutedCatIds] = useState<Set<string>>(() => loadIdSet(CATS_MUTED_KEY))
  const [unreadGroupIds, setUnreadGroupIds] = useState<Set<string>>(() => loadIdSet(CATS_GROUP_UNREAD_KEY))
  const [mutedGroupIds, setMutedGroupIds] = useState<Set<string>>(() => loadIdSet(CATS_GROUP_MUTED_KEY))
  const [editingCatId, setEditingCatId] = useState<string | null>(null)
  const [editingCatName, setEditingCatName] = useState('')
  const [botContextMenu, setBotContextMenu] = useState<{
    cat: CatRecord
    x: number
    y: number
  } | null>(null)
  const botContextMenuRef = useRef<HTMLDivElement>(null)
  const [groupContextMenu, setGroupContextMenu] = useState<{
    group: CatGroup
    x: number
    y: number
  } | null>(null)
  const groupContextMenuRef = useRef<HTMLDivElement>(null)
  const [deleteConfirmCat, setDeleteConfirmCat] = useState<CatRecord | null>(null)
  const [catsBusy, setCatsBusy] = useState<'pause' | 'delete' | 'archive' | null>(null)
  const [catsFeedback, setCatsFeedback] = useState<{
    kind: 'success' | 'error'
    text: string
  } | null>(null)
  const catsFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const announceCats = useCallback((text: string, kind: 'success' | 'error' = 'success') => {
    setCatsFeedback({ kind, text })
    if (catsFeedbackTimerRef.current) clearTimeout(catsFeedbackTimerRef.current)
    catsFeedbackTimerRef.current = setTimeout(() => {
      setCatsFeedback(null)
      catsFeedbackTimerRef.current = null
    }, 4500)
  }, [])

  useEffect(() => () => {
    if (catsFeedbackTimerRef.current) clearTimeout(catsFeedbackTimerRef.current)
  }, [])

  useEffect(() => {
    if (!deleteConfirmCat) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && catsBusy !== 'delete') {
        event.preventDefault()
        setDeleteConfirmCat(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [deleteConfirmCat, catsBusy])

  const closeCatFocus = useCallback((catId: string) => {
    try {
      const store = useLayoutStore.getState()
      for (const pane of collectAllPanes(store.layout.root)) {
        for (const tab of pane.tabs) {
          if (tab.target.kind === 'cat_chat' && tab.target.catId === catId) {
            const closed = store.closeTab(tab.tabId)
            if (!closed) {
              // Last visible pane refuses close (R3 guard); retarget to a safe New Tab so focus cannot stay on a deleted Cat.
              store.retargetTab(tab.tabId, { kind: 'new_tab' })
            }
          }
        }
      }
    } catch {
      // Layout store may be unavailable in isolated Sidebar tests; deletion still succeeds.
    }
    try {
      window.dispatchEvent(new CustomEvent('cats:cat-deleted', { detail: { catId } }))
    } catch {
      // ignore environments without window
    }
  }, [])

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

  const handleSaveCatRename = async (cat: CatRecord) => {
    if (editingCatId !== cat.cat_id) return
    const trimmed = editingCatName.trim()
    setEditingCatId(null)
    if (!trimmed || trimmed === cat.display_name) return
    try {
      const res = await catsApi.updateCatConfig(cat.cat_id, {
        display_name: trimmed,
        expected_config_version: cat.config_version,
      })
      if (res?.cat) {
        setBotsCats(prev => prev.map(item => (item.cat_id === cat.cat_id ? { ...item, ...res.cat } : item)))
      }
      announceCats(isZh ? `已将 Cat 重命名为「${trimmed}」` : `Renamed Cat to "${trimmed}"`)
      window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
    } catch (err) {
      announceCats(
        `${isZh ? '重命名 Cat 失败' : 'Rename Cat failed'}：${formatCatsError(err)}`,
        'error'
      )
    }
  }

  const handleToggleCatPause = async (cat: CatRecord) => {
    if (catsBusy === 'pause') return
    if (cat.state !== 'active' && cat.state !== 'paused') return
    setBotContextMenu(null)
    setCatsBusy('pause')
    const resuming = cat.state === 'paused'
    try {
      const res = resuming
        ? await catsApi.resumeCat(cat.cat_id)
        : await catsApi.pauseCat(cat.cat_id)
      const nextState = resuming ? 'active' : 'paused'
      setBotsCats(prev =>
        prev.map(item =>
          item.cat_id === cat.cat_id
            ? (res?.cat ?? { ...item, state: nextState as CatRecord['state'] })
            : item
        )
      )
      announceCats(
        resuming
          ? (isZh ? 'Cat 已恢复' : 'Cat resumed')
          : (isZh ? 'Cat 已暂停' : 'Cat paused')
      )
      window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { catId: cat.cat_id } }))
    } catch (err) {
      announceCats(
        `${resuming ? (isZh ? '恢复 Cat 失败' : 'Resume Cat failed') : (isZh ? '暂停 Cat 失败' : 'Pause Cat failed')}：${formatCatsError(err)}`,
        'error'
      )
    } finally {
      setCatsBusy(null)
    }
  }

  const handleConfirmDeleteCat = async () => {
    const cat = deleteConfirmCat
    if (!cat || catsBusy === 'delete') return
    setCatsBusy('delete')
    try {
      await catsApi.deleteCat(cat.cat_id)
      let metaError: unknown = null
      try {
        await catsMetaApi.deleteCatMeta(cat.cat_id)
      } catch (err) {
        metaError = err
      }
      setDeleteConfirmCat(null)
      setBotsCats(prev => prev.filter(item => item.cat_id !== cat.cat_id))
      setBotsMetaById(prev => {
        if (!(cat.cat_id in prev)) return prev
        const next = { ...prev }
        delete next[cat.cat_id]
        return next
      })
      setUnreadCatIds(prev => {
        if (!prev.has(cat.cat_id)) return prev
        const next = new Set(prev)
        next.delete(cat.cat_id)
        return next
      })
      setMutedCatIds(prev => {
        if (!prev.has(cat.cat_id)) return prev
        const next = new Set(prev)
        next.delete(cat.cat_id)
        return next
      })
      closeCatFocus(cat.cat_id)
      window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { catId: cat.cat_id } }))
      if (metaError) {
        announceCats(
          `${isZh ? 'Cat 已删除，但清理元数据失败' : 'Cat deleted, but metadata cleanup failed'}：${formatCatsError(metaError)}`,
          'error'
        )
      } else {
        announceCats(isZh ? `Cat「${cat.display_name}」已删除` : `Deleted Cat "${cat.display_name}"`)
      }
    } catch (err) {
      announceCats(
        `${isZh ? '删除 Cat 失败' : 'Delete Cat failed'}：${formatCatsError(err)}`,
        'error'
      )
    } finally {
      setCatsBusy(null)
    }
  }

  const buildCatCopyPath = async (cat: CatRecord): Promise<string> => {
    let target = `cats://${cat.cat_id}`
    try {
      const res = await catsApi.listWorkspaceBindings(cat.cat_id)
      const primary = res?.bindings?.find(binding =>
        typeof binding.repo_path === 'string' && binding.repo_path.trim().length > 0
      )?.repo_path
      if (primary) target = primary
      return target
    } catch (err) {
      throw new Error(`${isZh ? '读取工作区路径失败' : 'Failed to read workspace path'}: ${formatCatsError(err)}`)
    }
  }

  const copyTextToClipboard = async (text: string) => {
    const clipboard = navigator.clipboard
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      throw new Error(isZh ? '剪贴板不可用' : 'Clipboard unavailable')
    }
    await clipboard.writeText(text)
  }

  const handleCopyCatPath = async (cat: CatRecord) => {
    setBotContextMenu(null)
    try {
      const target = await buildCatCopyPath(cat)
      await copyTextToClipboard(target)
      announceCats(isZh ? `已复制路径：${target}` : `Copied path: ${target}`)
    } catch (err) {
      announceCats(
        `${isZh ? '复制路径失败' : 'Copy path failed'}：${formatCatsError(err)}`,
        'error'
      )
    }
  }

  const handleCopyGroupId = async (groupId: string) => {
    setGroupContextMenu(null)
    try {
      await copyTextToClipboard(groupId)
      announceCats(isZh ? `已复制群组 ID：${groupId}` : `Copied group ID: ${groupId}`)
    } catch (err) {
      announceCats(
        `${isZh ? '复制群组 ID 失败' : 'Copy group ID failed'}：${formatCatsError(err)}`,
        'error'
      )
    }
  }

  const handleArchiveGroup = async (group: CatGroup) => {
    if (catsBusy === 'archive') return
    setGroupContextMenu(null)
    setCatsBusy('archive')
    try {
      await catsApi.archiveGroup(group.group_id)
      let metaError: unknown = null
      try {
        await catsMetaApi.deleteGroupMeta?.(group.group_id)
      } catch (err) {
        metaError = err
      }
      setBotsGroups(prev => prev.filter(item => item.group_id !== group.group_id))
      window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { groupId: group.group_id } }))
      if (metaError) {
        announceCats(
          `${isZh ? '群组已归档，但清理元数据失败' : 'Group archived, but metadata cleanup failed'}：${formatCatsError(metaError)}`,
          'error'
        )
      } else {
        announceCats(isZh ? `群组「${group.title}」已归档` : `Archived group "${group.title}"`)
      }
    } catch (err) {
      announceCats(
        `${isZh ? '归档群组失败' : 'Archive group failed'}：${formatCatsError(err)}`,
        'error'
      )
    } finally {
      setCatsBusy(null)
    }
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

  // "+" 菜单:点击外部或 Esc 关闭
  useEffect(() => {
    if (!botsAddMenuOpen) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        botsAddMenuRef.current?.contains(target) ||
        botsAddPopupRef.current?.contains(target)
      ) {
        return
      }
      setBotsAddMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBotsAddMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [botsAddMenuOpen])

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

  // 右键菜单（会话 / Bot / 群组）：点击外部或 Esc 关闭
  useEffect(() => {
    if (!sessionContextMenu && !botContextMenu && !groupContextMenu) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (sessionContextMenu && sessionContextMenuRef.current && !sessionContextMenuRef.current.contains(target)) {
        setSessionContextMenu(null)
      }
      if (botContextMenu && botContextMenuRef.current && !botContextMenuRef.current.contains(target)) {
        setBotContextMenu(null)
      }
      if (groupContextMenu && groupContextMenuRef.current && !groupContextMenuRef.current.contains(target)) {
        setGroupContextMenu(null)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSessionContextMenu(null)
        setBotContextMenu(null)
        setGroupContextMenu(null)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [sessionContextMenu, botContextMenu, groupContextMenu])

  // Bots / Groups 侧栏树：仅在 electronAPI.cats 桥可用时加载
  useEffect(() => {
    if (!hasCatsBridge) return
    let cancelled = false
    let pendingFullRefresh = false
    const pendingGroupIds = new Set<string>()

    const refreshGroupDetail = async (groupId: string) => {
      try {
        const [detail, userMessageIds] = await Promise.all([
          catsApi.getGroupDetail(groupId).catch(() => null),
          Promise.resolve(
            typeof catsMetaApi.listGroupUserMessages === 'function'
              ? catsMetaApi.listGroupUserMessages(groupId)
              : []
          ).catch(() => [] as string[]),
        ])
        if (cancelled || !detail) return
        const members = Array.isArray(detail.members) ? detail.members : []
        const msgs = Array.isArray(detail.messages) ? detail.messages : []
        const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined
        const catNameById = new Map(botsCatsRef.current.map(c => [c.cat_id, c.display_name]))
        setGroupDetailsById(prev => ({
          ...prev,
          [groupId]: {
            title: detail.group?.title || prev[groupId]?.title || groupId,
            memberCatIds: members.map(m => m.cat_id),
            memberCount: members.length,
            messages: msgs,
            userMessageIds: Array.isArray(userMessageIds) ? userMessageIds : [],
            lastMessage: last
              ? {
                  sender: catNameById.get(last.sender_cat_id) || last.sender_cat_id,
                  content: last.body,
                  created_at: last.created_at,
                }
              : undefined,
          },
        }))
      } catch {
        // Group detail refresh is best-effort; keep the last known snapshot.
      }
    }

    const loadBots = async () => {
      try {
        const [catsRes, groupsRes] = await Promise.all([
          catsApi.listCats(),
          catsApi.listGroups().catch(() => ({ groups: [], count: 0 })),
        ])
        if (cancelled) return
        const listedCats = Array.isArray(catsRes?.items) ? catsRes.items : []
        const listedGroups = Array.isArray(groupsRes?.groups) ? groupsRes.groups : []
        botsCatsRef.current = listedCats
        setBotsCats(listedCats)
        setBotsGroups(listedGroups)

        const catNameById = new Map(listedCats.map(c => [c.cat_id, c.display_name]))

        const metaPromise = catsMetaApi.isAvailable()
          ? (async () => {
              try {
                const [metaRows, groupMetaRows] = await Promise.all([
                  catsMetaApi.listCatMeta(),
                  catsMetaApi.listGroupMeta().catch(() => [] as GroupMetaRecord[]),
                ])
                if (cancelled) return
                const nextMeta: Record<string, CatMetaRecord> = {}
                const nextGroupMeta: Record<string, GroupMetaRecord> = {}
                const hashes = new Set<string>()
                for (const row of metaRows) {
                  nextMeta[row.cat_id] = row
                  if (row.avatar_hash && /^[a-f0-9]{64}$/.test(row.avatar_hash)) {
                    hashes.add(row.avatar_hash)
                  }
                }
                for (const row of groupMetaRows) {
                  nextGroupMeta[row.group_id] = row
                  if (row.avatar_hash && /^[a-f0-9]{64}$/.test(row.avatar_hash)) {
                    hashes.add(row.avatar_hash)
                  }
                }
                setBotsMetaById(nextMeta)
                setGroupMetaById(nextGroupMeta)
                if (hashes.size > 0) {
                  const entries = await Promise.all(
                    Array.from(hashes).map(async hash => {
                      const url = await catsMetaApi.getAvatarDataUrl(hash).catch(() => null)
                      return [hash, url] as const
                    })
                  )
                  if (!cancelled) {
                    const urls: Record<string, string> = {}
                    for (const [hash, url] of entries) {
                      if (url) urls[hash] = url
                    }
                    setBotsAvatarUrls(urls)
                  }
                }
              } catch {
                // Host metadata is non-blocking.
              }
            })()
          : Promise.resolve()

        const groupDetailsPromise = Promise.all(
          listedGroups.map(async g => {
            const [detail, userMessageIds] = await Promise.all([
              catsApi.getGroupDetail(g.group_id).catch(() => null),
              Promise.resolve(
                typeof catsMetaApi.listGroupUserMessages === 'function'
                  ? catsMetaApi.listGroupUserMessages(g.group_id)
                  : []
              ).catch(() => []),
            ])
            return [g.group_id, { g, detail, userMessageIds: Array.isArray(userMessageIds) ? userMessageIds : [] }] as const
          })
        ).then(entries => {
          if (cancelled) return
          const nextDetails: Record<
            string,
            {
              title: string
              memberCatIds: string[]
              memberCount: number
              messages: GroupMessage[]
              userMessageIds: string[]
              lastMessage?: { sender: string; content: string; created_at: string }
            }
          > = {}
          for (const [groupId, entry] of entries) {
            const { g, detail, userMessageIds } = entry
            if (!detail) continue
            const members = Array.isArray(detail.members) ? detail.members : []
            const msgs = Array.isArray(detail.messages) ? detail.messages : []
            const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined
            nextDetails[groupId] = {
              title: detail.group?.title || g.title || groupId,
              memberCatIds: members.map(m => m.cat_id),
              memberCount: members.length,
              messages: msgs,
              userMessageIds,
              lastMessage: last
                ? {
                    sender: catNameById.get(last.sender_cat_id) || last.sender_cat_id,
                    content: last.body,
                    created_at: last.created_at,
                  }
                : undefined,
            }
          }
          setGroupDetailsById(nextDetails)
        })

        const catChatsPromise = Promise.all(
          listedCats.map(async c => {
            const history = await catsApi.getChatMessages(c.cat_id).catch(() => null)
            return [c.cat_id, history] as const
          })
        ).then(entries => {
          if (cancelled) return
          const nextLastMsgs: Record<string, { content: string; created_at: string }> = {}
          for (const [catId, history] of entries) {
            const msgs = Array.isArray(history?.messages) ? history.messages : []
            if (msgs.length === 0) continue
            const last =
              [...msgs].reverse().find(m => m.content && m.content.trim().length > 0) ??
              msgs[msgs.length - 1]
            if (last) {
              nextLastMsgs[catId] = {
                content: last.content,
                created_at: last.created_at,
              }
            }
          }
          setCatLastMsgById(nextLastMsgs)
        })

        await Promise.all([metaPromise, groupDetailsPromise, catChatsPromise])
      } catch {
        // Cats sidecar may not be started yet; fail gracefully in sidebar.
      }
    }
    void loadBots()
    const onInventoryChanged = (event: Event) => {
      if (cancelled) return
      const detail = (event as CustomEvent<{ groupId?: unknown }>).detail
      const groupId =
        detail && typeof detail === 'object' && typeof detail.groupId === 'string'
          ? detail.groupId.trim()
          : ''
      if (groupId) {
        pendingGroupIds.add(groupId)
      } else {
        pendingFullRefresh = true
      }
      if (inventoryDebounceTimerRef.current !== null) {
        clearTimeout(inventoryDebounceTimerRef.current)
      }
      inventoryDebounceTimerRef.current = setTimeout(() => {
        inventoryDebounceTimerRef.current = null
        if (cancelled) return
        if (pendingFullRefresh) {
          pendingFullRefresh = false
          pendingGroupIds.clear()
          void loadBots()
          return
        }
        const groupIds = Array.from(pendingGroupIds)
        pendingGroupIds.clear()
        for (const id of groupIds) {
          void refreshGroupDetail(id)
        }
      }, INVENTORY_REFRESH_DEBOUNCE_MS)
    }
    window.addEventListener('cats:inventory-changed', onInventoryChanged)
    return () => {
      cancelled = true
      window.removeEventListener('cats:inventory-changed', onInventoryChanged)
      if (inventoryDebounceTimerRef.current !== null) {
        clearTimeout(inventoryDebounceTimerRef.current)
        inventoryDebounceTimerRef.current = null
      }
    }
  }, [hasCatsBridge, refreshTrigger, activeMainView])

  const navigateCats = useCallback(
    (target: Omit<CatsNavigationTarget, 'key'>) => {
      setActiveNav('cats')
      if (onNavigateCats) {
        onNavigateCats(target)
      } else {
        onNavigateMainView?.('cats')
      }
    },
    [onNavigateCats, onNavigateMainView]
  )

  useEffect(() => {
    if (!hasCatsBridge) {
      setPendingApprovals([])
      return
    }
    let cancelled = false
    let inFlight = false
    const refreshPending = async () => {
      if (inFlight) return
      inFlight = true
      try {
        const rows = await catsApprovalApi.listPending()
        if (!cancelled) {
          setPendingApprovals(Array.isArray(rows) ? rows : [])
        }
      } catch {
        // ignore transient bridge errors
      } finally {
        inFlight = false
      }
    }
    void refreshPending()
    const unsub = catsApprovalApi.onUpdated(payload => {
      if (cancelled) return
      if (Array.isArray(payload?.pending)) {
        setPendingApprovals(payload.pending)
      } else {
        void refreshPending()
      }
    })
    // Low-frequency safety net for missed approval events; skip while the window is hidden.
    const pollId = setInterval(() => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshPending()
    }, 20_000)
    return () => {
      cancelled = true
      clearInterval(pollId)
      unsub()
    }
  }, [hasCatsBridge, refreshTrigger])

  const botsCatsById = useMemo(
    () => new Map(botsCats.map(c => [c.cat_id, c])),
    [botsCats]
  )

  const needsYouItems = useMemo(
    () => projectNeedsYouItems(pendingApprovals, botsCatsById),
    [pendingApprovals, botsCatsById]
  )

  const latestGroupReplyByCat = useMemo(() => {
    const result = new Map<
      string,
      { groupId: string; groupTitle: string; content: string; created_at: string }
    >()
    for (const group of botsGroups) {
      const detail = groupDetailsById[group.group_id]
      if (!detail) continue
      const humanIds = new Set(detail.userMessageIds)
      for (const message of detail.messages) {
        if (!message.sender_cat_id) continue
        const summary = (message.body || '').replace(/\s+/g, ' ').trim()
        if (!summary) continue
        if (isHumanGroupMessage(message, humanIds)) continue
        const ts = Date.parse(message.created_at) || 0
        const prev = result.get(message.sender_cat_id)
        if (!prev || ts >= (Date.parse(prev.created_at) || 0)) {
          result.set(message.sender_cat_id, {
            groupId: group.group_id,
            groupTitle: detail.title || group.title || group.group_id,
            content: summary,
            created_at: message.created_at,
          })
        }
      }
    }
    return result
  }, [botsGroups, groupDetailsById])

  const needsYouCountByCatId = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of needsYouItems) {
      counts.set(item.catId, (counts.get(item.catId) ?? 0) + 1)
    }
    return counts
  }, [needsYouItems])

  const handleClickNeedsYouItem = useCallback(
    async (item: NeedsYouItem) => {
      try {
        const latestForCat = await catsApprovalApi.listPending(item.catId)
        const latestList = Array.isArray(latestForCat) ? latestForCat : []
        const stillPending = latestList.some(
          p => p.approval_id === item.requestId && p.status === 'pending'
        )
        if (stillPending) {
          navigateCats({
            view: 'cats',
            catId: item.catId,
            tab: 'chat',
            title: item.catName,
          })
          return
        }
        setPendingApprovals(prev => [
          ...prev.filter(p => p.cat_id !== item.catId),
          ...latestList,
        ])
      } catch {
        setPendingApprovals(prev =>
          prev.filter(p => !(p.run_id === item.runId && p.approval_id === item.requestId))
        )
      }
    },
    [navigateCats]
  )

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
        useLayoutStore.getState().openTab({ kind: 'browser_agent' })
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

      {hasCatsBridge && (
        <div
          data-testid="sidebar-bots-section"
          className="px-3 pt-2 pb-1.5 border-t border-[var(--border-subtle)] max-h-[42%] overflow-y-auto shrink-0"
        >
          <div className="flex items-center justify-between py-1">
            <button
              type="button"
              aria-expanded={botsExpanded}
              onClick={() => setBotsExpanded(v => !v)}
              className="flex items-center gap-1 text-[11px] font-semibold tracking-wider text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
            >
              <ChevronDown size={12} className={botsExpanded ? '' : '-rotate-90'} />
              <span>{catsText('Bots')}</span>
            </button>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                data-testid="sidebar-bots-search-toggle"
                aria-expanded={botsSearchOpen}
                title={catsText('Search bots & groups…')}
                onClick={() => {
                  setBotsSearchOpen(prev => {
                    const next = !prev
                    if (!next) setBotsSearch('')
                    return next
                  })
                }}
                className={`p-1 rounded transition-colors ${
                  botsSearchOpen
                    ? 'text-neutral-900 dark:text-white bg-neutral-100 dark:bg-neutral-800'
                    : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                }`}
              >
                <Search size={13} />
              </button>
              <div className="relative" ref={botsAddMenuRef}>
                <button
                  ref={botsAddButtonRef}
                  type="button"
                  data-testid="sidebar-bots-add"
                  title={catsText('Add Cat or Group')}
                  aria-haspopup="menu"
                  aria-expanded={botsAddMenuOpen}
                  onClick={() => {
                    setBotsAddMenuOpen(prev => {
                      const next = !prev
                      if (next) {
                        const rect = (botsAddButtonRef.current ?? botsAddMenuRef.current)?.getBoundingClientRect()
                        const hasRect = Boolean(rect && (rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0))
                        if (hasRect && rect) {
                          const maxTop = typeof window !== 'undefined' && window.innerHeight > 0
                            ? Math.max(8, window.innerHeight - 88)
                            : rect.bottom + 6
                          setBotsAddMenuPos({
                            top: Math.min(rect.bottom + 6, maxTop),
                            left: Math.max(8, rect.left - 8),
                          })
                        } else {
                          setBotsAddMenuPos({ top: 0, left: 0 })
                        }
                      }
                      return next
                    })
                  }}
                  className={`p-1 rounded transition-colors ${
                    botsAddMenuOpen
                      ? 'text-neutral-900 dark:text-white bg-neutral-100 dark:bg-neutral-800'
                      : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                  }`}
                >
                  <Plus size={13} />
                </button>
                {botsAddMenuOpen && typeof document !== 'undefined' && createPortal(
                  <div
                    ref={botsAddPopupRef}
                    data-testid="sidebar-bots-add-menu"
                    role="menu"
                    style={{ position: 'fixed', top: botsAddMenuPos.top, left: botsAddMenuPos.left }}
                    className="w-36 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 shadow-lg py-1 z-50"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="sidebar-bots-menu-new-cat"
                      onClick={() => {
                        setBotsAddMenuOpen(false)
                        setNewCatModalOpen(true)
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
                    >
                      <Bot size={13} className="shrink-0 text-neutral-500" />
                      <span>{catsText('New Cat')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="sidebar-bots-menu-new-group"
                      onClick={() => {
                        setBotsAddMenuOpen(false)
                        setNewGroupModalOpen(true)
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
                    >
                      <Users size={13} className="shrink-0 text-neutral-500" />
                      <span>{catsText('New Group')}</span>
                    </button>
                  </div>,
                  document.body
                )}
              </div>
            </div>
          </div>

          {botsExpanded && (
            <div className="space-y-1">
              {botsSearchOpen && (
                <input
                  type="text"
                  data-testid="sidebar-bots-search"
                  value={botsSearch}
                  autoFocus
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      setBotsSearchOpen(false)
                      setBotsSearch('')
                    }
                  }}
                  onChange={e => setBotsSearch(e.target.value)}
                  placeholder={catsText('Search bots & groups…')}
                  className="w-full px-2 py-1 text-xs bg-white dark:bg-neutral-900 border border-[var(--border-subtle)] rounded-md focus:outline-none focus:border-amber-500 text-neutral-900 dark:text-white"
                />
              )}
              {needsYouItems.length > 0 && (
                <div
                  data-testid="cats-needs-you-inbox"
                  className="rounded-lg border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/25 p-1.5 space-y-1"
                >
                  <div className="flex items-center justify-between px-1">
                    <span className="text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                      {catsText('Needs You')}
                    </span>
                    <span
                      data-testid="cats-needs-you-count"
                      className="inline-flex items-center justify-center min-w-[18px] h-4 px-1 rounded-full bg-amber-500 text-white text-[10px] font-semibold tabular-nums"
                    >
                      {needsYouItems.length}
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    {needsYouItems.map(item => {
                      const meta = botsMetaById[item.catId]
                      const avatarUrl =
                        meta?.avatar_hash && botsAvatarUrls[meta.avatar_hash]
                          ? botsAvatarUrls[meta.avatar_hash]
                          : undefined
                      const displayTitle =
                        item.title === 'Waiting for your answer'
                          ? catsText('Waiting for your answer')
                          : item.title
                      const kindLabel =
                        item.kind === 'question' ? catsText('Question') : catsText('Approval')
                      const kindClass =
                        item.kind === 'question'
                          ? 'bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300'
                          : 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200'

                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-testid={`cats-needs-you-item-${item.requestId}`}
                          onClick={() => void handleClickNeedsYouItem(item)}
                          className="w-full flex items-start gap-1.5 px-1.5 py-1 rounded-md text-left hover:bg-amber-100/70 dark:hover:bg-amber-900/40 transition-colors"
                        >
                          <span className="mt-0.5 shrink-0">
                            <CatAvatarBadge
                              avatarHash={meta?.avatar_hash}
                              avatarDataUrl={avatarUrl}
                              displayName={item.catName}
                              size={18}
                            />
                          </span>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-1">
                              <span className="text-[11.5px] font-medium truncate text-neutral-800 dark:text-neutral-100">
                                {item.catName}
                              </span>
                              <span
                                data-testid={`cats-needs-you-kind-${item.kind}`}
                                className={`shrink-0 px-1 py-0.2 rounded text-[10px] font-medium ${kindClass}`}
                              >
                                {kindLabel}
                              </span>
                            </div>
                            <div className="text-[11px] text-neutral-600 dark:text-neutral-300 truncate leading-tight">
                              {displayTitle}
                            </div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
              {(() => {
                const q = botsSearch.trim().toLowerCase()
                const activeGroups = botsGroups.filter(g => g.state !== 'archived')
                const visibleCats = botsCats.filter(c => c.state !== 'retired')
                const matchedGroups = q
                  ? activeGroups.filter(
                      g =>
                        (g.title || '').toLowerCase().includes(q) ||
                        g.group_id.toLowerCase().includes(q)
                    )
                  : activeGroups
                const matchedCats = q
                  ? visibleCats.filter(
                      c =>
                        c.display_name.toLowerCase().includes(q) ||
                        c.cat_id.toLowerCase().includes(q)
                    )
                  : visibleCats

                if (matchedGroups.length === 0 && matchedCats.length === 0) {
                  return (
                    <div className="px-1 py-1 text-[11px] text-neutral-400">
                      {catsText('No bots or groups')}
                    </div>
                  )
                }

                return (
                  <div className="space-y-0.5">
                    {matchedGroups.map(g => {
                      const gMeta = groupMetaById[g.group_id]
                      const gAvatarHash =
                        gMeta?.avatar_hash ??
                        (gMeta?.preset_avatar_id
                          ? toPresetAvatarHash(gMeta.preset_avatar_id as PresetAvatarId)
                          : null)
                      const gAvatarUrl = gMeta?.avatar_hash ? botsAvatarUrls[gMeta.avatar_hash] : undefined
                      const gDetail = groupDetailsById[g.group_id]
                      const memberIds = gDetail?.memberCatIds ?? []
                      const relTime = formatRelativeTime(
                        gDetail?.lastMessage?.created_at ?? g.updated_at,
                        isZh
                      )
                      const memberSummary = gDetail
                        ? isZh
                          ? `${gDetail.memberCount} 位成员`
                          : `${gDetail.memberCount} members`
                        : g.state === 'active'
                          ? isZh
                            ? '活跃'
                            : 'Active'
                          : g.state
                      const previewText = gDetail?.lastMessage
                        ? `${memberSummary} · ${gDetail.lastMessage.sender}: ${gDetail.lastMessage.content}`
                        : memberSummary
                      const groupNeedsYouCount = memberIds.reduce(
                        (sum, memberId) => sum + (needsYouCountByCatId.get(memberId) ?? 0),
                        0
                      )

                      return (
                        <button
                          key={g.group_id}
                          type="button"
                          data-testid={`sidebar-cat-group-${g.group_id}`}
                          onClick={() => navigateCats({ view: 'cats', groupId: g.group_id, title: g.title })}
                          onContextMenu={e => {
                            e.preventDefault()
                            e.stopPropagation()
                            setSessionContextMenu(null)
                            setBotContextMenu(null)
                            setGroupContextMenu({ group: g, x: e.clientX, y: e.clientY })
                          }}
                          className="w-full flex items-center gap-2 px-1.5 py-1.5 rounded-lg text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800/60 transition-colors"
                        >
                          {gAvatarHash || gAvatarUrl ? (
                            <CatAvatarBadge
                              avatarHash={gAvatarHash}
                              avatarDataUrl={gAvatarUrl}
                              displayName={g.title || g.group_id}
                              size={28}
                            />
                          ) : memberIds.length > 0 ? (
                            <span
                              data-testid={`sidebar-cat-group-cluster-${g.group_id}`}
                              className="relative w-7 h-7 shrink-0 rounded-lg bg-neutral-100 dark:bg-neutral-800/80 overflow-hidden"
                            >
                              {memberIds.slice(0, 3).map((mId, idx) => {
                                const mMeta = botsMetaById[mId]
                                const mUrl =
                                  mMeta?.avatar_hash && botsAvatarUrls[mMeta.avatar_hash]
                                    ? botsAvatarUrls[mMeta.avatar_hash]
                                    : undefined
                                const mCat = botsCats.find(c => c.cat_id === mId)
                                const posClass =
                                  memberIds.length === 1
                                    ? 'left-1.5 top-1.5'
                                    : memberIds.length === 2
                                      ? idx === 0
                                        ? 'left-0.5 top-0.5'
                                        : 'right-0.5 bottom-0.5'
                                      : idx === 0
                                        ? 'left-1.5 top-0.5'
                                        : idx === 1
                                          ? 'left-0.5 bottom-0.5'
                                          : 'right-0.5 bottom-0.5'
                                return (
                                  <span
                                    key={mId}
                                    className={`absolute ${posClass} rounded-full ring-1 ring-white dark:ring-neutral-900`}
                                  >
                                    <CatAvatarBadge
                                      avatarHash={mMeta?.avatar_hash}
                                      avatarDataUrl={mUrl}
                                      displayName={mCat?.display_name || mId}
                                      size={14}
                                    />
                                  </span>
                                )
                              })}
                            </span>
                          ) : (
                            <span className="w-7 h-7 rounded-lg bg-neutral-100 dark:bg-neutral-800 flex items-center justify-center shrink-0 text-neutral-500">
                              <Users size={14} />
                            </span>
                          )}
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="flex items-center gap-1.5 min-w-0">
                                <span className="font-medium text-[13px] truncate text-neutral-800 dark:text-neutral-200">
                                  {g.title || g.group_id}
                                </span>
                                {groupNeedsYouCount > 0 && (
                                  <span
                                    data-testid={`sidebar-cat-group-needs-you-${g.group_id}`}
                                    title={catsText('Waiting for your answer')}
                                    className="text-[10px] px-1.5 py-0.2 rounded-full font-medium tabular-nums bg-amber-100 dark:bg-amber-900/60 text-amber-700 dark:text-amber-300 shrink-0"
                                  >
                                    {groupNeedsYouCount}
                                  </span>
                                )}
                              </span>
                              <span className="flex items-center gap-1 shrink-0">
                                {mutedGroupIds.has(g.group_id) && (
                                  <BellOff
                                    data-testid={`sidebar-group-muted-${g.group_id}`}
                                    size={11}
                                    className="text-neutral-400"
                                  />
                                )}
                                {unreadGroupIds.has(g.group_id) && (
                                  <span
                                    data-testid={`sidebar-group-unread-${g.group_id}`}
                                    className="w-2 h-2 rounded-full bg-amber-500"
                                  />
                                )}
                                {relTime && (
                                  <span className="text-[11px] text-neutral-400 tabular-nums">
                                    {relTime}
                                  </span>
                                )}
                              </span>
                            </div>
                            {previewText && (
                              <div className="text-[11.5px] text-neutral-500 dark:text-neutral-400 truncate leading-tight mt-0.5">
                                {previewText}
                              </div>
                            )}
                          </div>
                        </button>
                      )
                    })}
                    {matchedCats.map(c => {
                      const meta = botsMetaById[c.cat_id]
                      const avatarUrl =
                        meta?.avatar_hash && botsAvatarUrls[meta.avatar_hash]
                          ? botsAvatarUrls[meta.avatar_hash]
                          : undefined
                      const catExpanded = !collapsedCats.has(c.cat_id)
                      const lastMsg = catLastMsgById[c.cat_id]
                      const groupReply = latestGroupReplyByCat.get(c.cat_id)
                      const mainTs = lastMsg ? Date.parse(lastMsg.created_at) || 0 : 0
                      const groupTs = groupReply ? Date.parse(groupReply.created_at) || 0 : 0
                      const useGroupPreview = Boolean(groupReply) && (!lastMsg || groupTs > mainTs)
                      const previewText = useGroupPreview && groupReply
                        ? `${groupReply.groupTitle} · ${groupReply.content}`
                        : lastMsg?.content || c.model
                      const catRelTime = formatRelativeTime(lastMsg?.created_at ?? c.updated_at, isZh)
                      const chatRelTime = lastMsg ? formatRelativeTime(lastMsg.created_at, isZh) : ''

                      return (
                        <div
                          key={c.cat_id}
                          data-testid={`sidebar-bot-cat-${c.cat_id}`}
                          onContextMenu={e => {
                            e.preventDefault()
                            e.stopPropagation()
                            setSessionContextMenu(null)
                            setGroupContextMenu(null)
                            setBotContextMenu({ cat: c, x: e.clientX, y: e.clientY })
                          }}
                        >
                          <div className={`flex items-center gap-1 px-1 py-1 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800/60 transition-colors ${c.state === 'paused' ? 'opacity-65' : ''}`}>
                            <button
                              type="button"
                              aria-expanded={catExpanded}
                              onClick={() =>
                                setCollapsedCats(prev => {
                                  const next = new Set(prev)
                                  if (next.has(c.cat_id)) next.delete(c.cat_id)
                                  else next.add(c.cat_id)
                                  return next
                                })
                              }
                              className="p-0.5 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 shrink-0"
                            >
                              <ChevronDown size={11} className={catExpanded ? '' : '-rotate-90'} />
                            </button>
                            {editingCatId === c.cat_id ? (
                              <div className="flex-1 min-w-0 flex items-center gap-1" onClick={e => e.stopPropagation()}>
                                <input
                                  data-testid={`sidebar-bot-rename-input-${c.cat_id}`}
                                  autoFocus
                                  value={editingCatName}
                                  onChange={e => setEditingCatName(e.target.value)}
                                  onKeyDown={e => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault()
                                      void handleSaveCatRename(c)
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault()
                                      setEditingCatId(null)
                                    }
                                  }}
                                  onBlur={() => void handleSaveCatRename(c)}
                                  className="w-full text-xs leading-5 bg-white dark:bg-neutral-900 border border-amber-500 rounded px-1.5 py-0.5 outline-none font-sans text-neutral-900 dark:text-white"
                                />
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => navigateCats({ view: 'cats', catId: c.cat_id, tab: 'chat', title: c.display_name })}
                                className="flex-1 min-w-0 flex items-center gap-2 text-left"
                              >
                                <CatAvatarBadge
                                  avatarHash={meta?.avatar_hash}
                                  avatarDataUrl={avatarUrl}
                                  displayName={c.display_name}
                                  size={28}
                                />
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span className="font-medium text-[13px] truncate text-neutral-800 dark:text-neutral-200">
                                      {c.display_name}
                                    </span>
                                    <span className="flex items-center gap-1 shrink-0">
                                      {(needsYouCountByCatId.get(c.cat_id) ?? 0) > 0 && (
                                        <span
                                          data-testid={`sidebar-cat-needs-you-${c.cat_id}`}
                                          className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-white text-[10px] font-semibold tabular-nums"
                                          title={catsText('Needs You')}
                                        >
                                          {needsYouCountByCatId.get(c.cat_id)}
                                        </span>
                                      )}
                                      {c.state === 'paused' && (
                                        <Pause
                                          data-testid={`sidebar-bot-paused-${c.cat_id}`}
                                          size={10}
                                          className="text-amber-500"
                                          aria-label={catsText('Paused')}
                                        />
                                      )}
                                      {mutedCatIds.has(c.cat_id) && (
                                        <BellOff
                                          data-testid={`sidebar-bot-muted-${c.cat_id}`}
                                          size={11}
                                          className="text-neutral-400"
                                        />
                                      )}
                                      {unreadCatIds.has(c.cat_id) && (
                                        <span
                                          data-testid={`sidebar-bot-unread-${c.cat_id}`}
                                          className="w-2 h-2 rounded-full bg-amber-500"
                                        />
                                      )}
                                      {catRelTime && (
                                        <span className="text-[11px] text-neutral-400 tabular-nums">
                                          {catRelTime}
                                        </span>
                                      )}
                                    </span>
                                  </div>
                                  <div
                                    data-testid={`sidebar-bot-preview-${c.cat_id}`}
                                    className="text-[11.5px] text-neutral-500 dark:text-neutral-400 truncate leading-tight mt-0.5"
                                  >
                                    {previewText}
                                  </div>
                                </div>
                              </button>
                            )}
                          </div>
                          {catExpanded && (
                            <button
                              type="button"
                              data-testid={`sidebar-bot-cat-chat-${c.cat_id}`}
                              onClick={() => navigateCats({ view: 'cats', catId: c.cat_id, tab: 'chat', title: c.display_name })}
                              className="w-full flex items-center gap-1.5 pl-8 pr-2 py-1 rounded-md text-[11.5px] text-left text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
                            >
                              <Home size={12} className="shrink-0 text-neutral-400" />
                              <span className="truncate">{isZh ? '主聊天' : 'Home Chat'}</span>
                              {chatRelTime && (
                                <span className="ml-auto text-[11px] text-neutral-400 shrink-0 tabular-nums">
                                  {chatRelTime}
                                </span>
                              )}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              })()}
            </div>
          )}
        </div>
      )}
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
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        setSessionContextMenu({ session, x: e.clientX, y: e.clientY })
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

    {sessionContextMenu && (
      <div
        ref={sessionContextMenuRef}
        data-testid="sidebar-session-context-menu"
        style={{ position: 'fixed', left: sessionContextMenu.x, top: sessionContextMenu.y }}
        className="z-[9999] min-w-[160px] rounded-lg border border-[var(--border-subtle)] bg-white dark:bg-[#1a1814] shadow-lg py-1 px-1"
      >
        <button
          type="button"
          data-testid="sidebar-handoff-to-cat"
          onClick={() => {
            setHandoffSession(sessionContextMenu.session)
            setSessionContextMenu(null)
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Cat className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Hand off to Cat...')}</span>
        </button>
      </div>
    )}

    {botContextMenu && (
      <div
        ref={botContextMenuRef}
        data-testid="sidebar-bot-context-menu"
        style={{ position: 'fixed', left: botContextMenu.x, top: botContextMenu.y }}
        className="z-[9999] min-w-[180px] rounded-lg border border-[var(--border-subtle)] bg-white dark:bg-[#1a1814] shadow-lg py-1 px-1"
      >
        <button
          type="button"
          data-testid="bot-ctx-settings"
          onClick={() => {
            const cat = botContextMenu.cat
            setBotContextMenu(null)
            // Batch O3-M: Cat 设置... 直达该 Cat 原生全屏主聊天 + 右侧边栏设置子视图。
            navigateCats({
              view: 'cats',
              catId: cat.cat_id,
              tab: 'chat',
              title: cat.display_name,
            })
            try {
              window.dispatchEvent(
                new CustomEvent('cats:open-cat-settings', {
                  detail: { catId: cat.cat_id, title: cat.display_name },
                })
              )
            } catch {
              // ignore environments without window
            }
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Settings className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Bot settings...')}</span>
        </button>
        <button
          type="button"
          data-testid="bot-ctx-rename"
          onClick={() => {
            const cat = botContextMenu.cat
            setBotContextMenu(null)
            setEditingCatId(cat.cat_id)
            setEditingCatName(cat.display_name)
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Pencil className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Rename')}</span>
        </button>
        <button
          type="button"
          data-testid="bot-ctx-toggle-pause"
          disabled={catsBusy === 'pause' || (botContextMenu.cat.state !== 'active' && botContextMenu.cat.state !== 'paused')}
          onClick={() => void handleToggleCatPause(botContextMenu.cat)}
          className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60 ${
            catsBusy === 'pause' || (botContextMenu.cat.state !== 'active' && botContextMenu.cat.state !== 'paused')
              ? 'opacity-50 cursor-not-allowed'
              : ''
          }`}
        >
          <Pause className="w-3.5 h-3.5 shrink-0" />
          <span>
            {botContextMenu.cat.state === 'paused' ? catsText('Resume bot') : catsText('Pause bot')}
          </span>
        </button>
        <button
          type="button"
          data-testid="bot-ctx-copy-path"
          onClick={() => void handleCopyCatPath(botContextMenu.cat)}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Copy className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Copy path')}</span>
        </button>
        <button
          type="button"
          data-testid="bot-ctx-toggle-unread"
          onClick={() => {
            const catId = botContextMenu.cat.cat_id
            setBotContextMenu(null)
            const persisted = togglePersistedId(catId, unreadCatIds, setUnreadCatIds, CATS_UNREAD_KEY)
            if (!persisted) {
              announceCats(
                isZh ? '未读状态保存失败，仅当前会话生效' : 'Failed to persist unread state; applied for this session only',
                'error'
              )
            }
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Bot className="w-3.5 h-3.5 shrink-0" />
          <span>
            {unreadCatIds.has(botContextMenu.cat.cat_id)
              ? catsText('Mark as read')
              : catsText('Mark as unread')}
          </span>
        </button>
        <button
          type="button"
          data-testid="bot-ctx-toggle-mute"
          onClick={() => {
            const catId = botContextMenu.cat.cat_id
            setBotContextMenu(null)
            const persisted = togglePersistedId(catId, mutedCatIds, setMutedCatIds, CATS_MUTED_KEY)
            if (!persisted) {
              announceCats(
                isZh ? '静音状态保存失败，仅当前会话生效' : 'Failed to persist mute state; applied for this session only',
                'error'
              )
            }
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          {mutedCatIds.has(botContextMenu.cat.cat_id) ? (
            <Bell className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <BellOff className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>
            {mutedCatIds.has(botContextMenu.cat.cat_id)
              ? catsText('Unmute notifications')
              : catsText('Mute notifications')}
          </span>
        </button>
        <div className="my-1 border-t border-[var(--border-subtle)]" />
        <button
          type="button"
          data-testid="bot-ctx-delete"
          onClick={() => {
            const cat = botContextMenu.cat
            setBotContextMenu(null)
            setDeleteConfirmCat(cat)
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
        >
          <Trash2 className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Delete bot')}</span>
        </button>
      </div>
    )}

    {groupContextMenu && (
      <div
        ref={groupContextMenuRef}
        data-testid="sidebar-group-context-menu"
        style={{ position: 'fixed', left: groupContextMenu.x, top: groupContextMenu.y }}
        className="z-[9999] min-w-[180px] rounded-lg border border-[var(--border-subtle)] bg-white dark:bg-[#1a1814] shadow-lg py-1 px-1"
      >
        <button
          type="button"
          data-testid="group-ctx-open"
          onClick={() => {
            const group = groupContextMenu.group
            setGroupContextMenu(null)
            navigateCats({ view: 'cats', groupId: group.group_id, title: group.title })
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Users className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Open group')}</span>
        </button>
        <button
          type="button"
          data-testid="group-ctx-copy-id"
          onClick={() => void handleCopyGroupId(groupContextMenu.group.group_id)}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Copy className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Copy group ID')}</span>
        </button>
        <button
          type="button"
          data-testid="group-ctx-toggle-unread"
          onClick={() => {
            const groupId = groupContextMenu.group.group_id
            setGroupContextMenu(null)
            const persisted = togglePersistedId(groupId, unreadGroupIds, setUnreadGroupIds, CATS_GROUP_UNREAD_KEY)
            if (!persisted) {
              announceCats(
                isZh ? '未读状态保存失败，仅当前会话生效' : 'Failed to persist unread state; applied for this session only',
                'error'
              )
            }
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <Users className="w-3.5 h-3.5 shrink-0" />
          <span>
            {unreadGroupIds.has(groupContextMenu.group.group_id)
              ? catsText('Mark as read')
              : catsText('Mark as unread')}
          </span>
        </button>
        <button
          type="button"
          data-testid="group-ctx-toggle-mute"
          onClick={() => {
            const groupId = groupContextMenu.group.group_id
            setGroupContextMenu(null)
            const persisted = togglePersistedId(groupId, mutedGroupIds, setMutedGroupIds, CATS_GROUP_MUTED_KEY)
            if (!persisted) {
              announceCats(
                isZh ? '静音状态保存失败，仅当前会话生效' : 'Failed to persist mute state; applied for this session only',
                'error'
              )
            }
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-neutral-800 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          {mutedGroupIds.has(groupContextMenu.group.group_id) ? (
            <Bell className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <BellOff className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>
            {mutedGroupIds.has(groupContextMenu.group.group_id)
              ? catsText('Unmute notifications')
              : catsText('Mute notifications')}
          </span>
        </button>
        <div className="my-1 border-t border-[var(--border-subtle)]" />
        <button
          type="button"
          data-testid="group-ctx-archive"
          disabled={catsBusy === 'archive'}
          onClick={() => void handleArchiveGroup(groupContextMenu.group)}
          className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 ${
            catsBusy === 'archive' ? 'opacity-50 cursor-not-allowed' : ''
          }`}
        >
          <Archive className="w-3.5 h-3.5 shrink-0" />
          <span>{catsText('Archive group')}</span>
        </button>
      </div>
    )}

    {handoffSession && (
      <CatHandoffModal
        session={handoffSession}
        onClose={() => setHandoffSession(null)}
        onSuccess={catId => {
          setHandoffSession(null)
          navigateCats({ view: 'cats', catId, tab: 'chat' })
        }}
      />
    )}

    {newCatModalOpen && (
      <NewCatModal
        workspace={workspace}
        availableProjects={newCatProjects}
        onClose={() => setNewCatModalOpen(false)}
        onCreated={cat => {
          setNewCatModalOpen(false)
          window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
          navigateCats({ view: 'cats', catId: cat.cat_id, tab: 'chat', title: cat.display_name })
        }}
      />
    )}

    {deleteConfirmCat && (
      <div
        data-testid="sidebar-cat-delete-confirm"
        className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/35 px-4"
        onMouseDown={event => {
          if (event.target === event.currentTarget && catsBusy !== 'delete') {
            setDeleteConfirmCat(null)
          }
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="sidebar-cat-delete-title"
          className="w-full max-w-sm rounded-xl border border-[var(--border-subtle)] bg-white dark:bg-[#1a1814] shadow-2xl p-4"
        >
          <div
            id="sidebar-cat-delete-title"
            className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            {isZh ? `确认删除 Cat「${deleteConfirmCat.display_name}」？` : `Delete Cat "${deleteConfirmCat.display_name}"?`}
          </div>
          <div className="mt-2 text-xs leading-5 text-neutral-500 dark:text-neutral-400">
            {isZh
              ? '将停用并从侧边栏移除该 Cat（后台保留审计记录）。'
              : 'This Cat will be deactivated and removed from the sidebar (audit records remain on the backend).'}
          </div>
          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="sidebar-cat-delete-cancel"
              disabled={catsBusy === 'delete'}
              onClick={() => setDeleteConfirmCat(null)}
              className="px-3 py-1.5 rounded-md text-xs text-neutral-700 dark:text-neutral-200 border border-[var(--border-subtle)] hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
            >
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              data-testid="sidebar-cat-confirm-delete"
              disabled={catsBusy === 'delete'}
              onClick={() => void handleConfirmDeleteCat()}
              className="px-3 py-1.5 rounded-md text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-60"
            >
              {catsBusy === 'delete'
                ? (isZh ? '删除中…' : 'Deleting…')
                : (isZh ? '确认删除' : 'Confirm delete')}
            </button>
          </div>
        </div>
      </div>
    )}

    {catsFeedback && (
      <div
        data-testid="sidebar-cats-feedback"
        role={catsFeedback.kind === 'error' ? 'alert' : 'status'}
        className={`fixed bottom-4 left-1/2 -translate-x-1/2 z-[10001] max-w-md rounded-lg px-3 py-2 text-xs shadow-lg border ${
          catsFeedback.kind === 'error'
            ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/80 dark:text-red-200 dark:border-red-900'
            : 'bg-neutral-900 text-white border-neutral-700 dark:bg-neutral-100 dark:text-neutral-900'
        }`}
      >
        {catsFeedback.text}
      </div>
    )}

    {newGroupModalOpen && (
      <NewGroupModal
        cats={botsCats}
        catMetaById={botsMetaById}
        avatarUrlsByHash={botsAvatarUrls}
        onClose={() => setNewGroupModalOpen(false)}
        onCreated={group => {
          setNewGroupModalOpen(false)
          window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
          navigateCats({ view: 'cats', groupId: group.group_id, title: group.title })
        }}
      />
    )}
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
