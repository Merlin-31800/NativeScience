import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  AgentEvent,
  FileTreeNode,
  ModelProvider,
  ReasoningEffort,
  PermissionMode,
  SessionSummary,
  normalizePermissionMode
} from '@shared/types'
import { shouldAutoApproveOnDesktop } from '@shared/approvalQueue'
import { DesktopTitlebar } from './components/DesktopTitlebar'
import { BrowserDock } from './components/BrowserDock'
import { Sidebar } from './components/Sidebar'
import { TerminalView } from './components/TerminalView'
import { SettingsModal } from './components/SettingsModal'
import { ArtifactsModal } from './components/ArtifactsModal'
import { ArtifactsGalleryView } from './components/ArtifactsGalleryView'
import { ScheduledTasksView } from './components/ScheduledTasksView'
import { SubagentsView } from './components/SubagentsView'
import { WordWorkbenchView } from './components/WordWorkbenchView'
import { LibraryView } from './components/LibraryView'
import { CatsWorkbench, type CatsNavigationTarget } from './components/cats'
import { CatRightSidebar } from './components/cats/CatRightSidebar'
import { ToastHost } from './components/word/components/toast'
import { RightAuxiliaryBar } from './components/RightAuxiliaryBar'
import { ArtifactCanvas } from './components/ArtifactCanvas'
import { useArtifactStore } from './stores/artifactStore'
import { I18nProvider } from './i18n'
import { useDesktopText } from './i18n/desktop'
import { showToast } from './components/word/components/toast-bus'
import { useWorkspaceCatalog } from './stores/workspaceCatalog'
import type { WorkspaceRecord } from '@shared/workspaceCatalog'
import {
  useLayoutStore, switchWorkspaceLayout
} from './workspace/layout-store'
import { SplitRenderer } from './workspace/SplitRenderer'
import { registerBuiltinTabs } from './workspace/pane-content'

// 注册内置 tab kind(必须在模块加载期执行:注册表驱动标题/内容/落地页卡片。
// 回归教训:此前该调用被误删,所有 tab 标题回退 "Untitled" 且 pane 内容渲染为空)
registerBuiltinTabs()

// R4: pending Cat settings signals expire after 10s so a delayed sidebar mount
// can never surprise-open the settings view much later.
const CAT_SETTINGS_PENDING_TTL_MS = 10_000
import { PaneHostContext } from './workspace/pane-host-context'
import { sessionEventBus } from './utils/sessionEventBus'
import { collectAllPanes, visibleWordTab } from './workspace/layout-model'
import { installFrameProbe, uninstallFrameProbe } from './utils/perfProbe'
import { WorkspaceDnd, SidebarDropZone } from './workspace/WorkspaceDnd'
import { useLinkageStore } from './workspace/linkage-store'
import { useScheduledTasksStore } from './stores/scheduledTasksStore'
import { normalizeKeyPath } from '@shared/paths'

// 多 pane 工作台(计划 §8.1/§10 阶段一):
// - chat 状态全部下沉到 ChatPane(每 pane 独立 useReducer + sessionEventBus 按 sessionId 投递)
// - App 保留:布局开关、provider 配置、Sidebar、Word dock、全局副作用(自动批准 responder/
//   文件刷新去抖/Word 联动雏形)、批量事件管道接线
// - RightAuxiliaryBar/TerminalView 原样保留(阶段三才退役 word dock)

/** 全局自动批准 responder(§8.1:bypass 模式下 pane 收回也不丢审批) */
function installAutoApprover(permissionModeRef: React.RefObject<PermissionMode>) {
  return sessionEventBusSubscribe((event) => {
    if (event.type === 'approval_required' && shouldAutoApproveOnDesktop(permissionModeRef.current, event.request)) {
      window.electronAPI?.respondApproval?.(event.request.id, true)
    }
  })
}

/** 批量通道 → 总线(传输层单订阅点) */
function installEventBatchPipe() {
  return sessionEventBusSubscribeRaw((batch) => sessionEventBus.ingestBatch(batch))
}

function sessionEventBusSubscribe(fn: (e: AgentEvent) => void) {
  return window.electronAPI?.onAgentEvent?.(fn) ?? (() => {})
}
function sessionEventBusSubscribeRaw(
  fn: (batch: Array<{ sessionId: string; seq: number; event: AgentEvent }>) => void
) {
  return window.electronAPI?.onAgentEventBatch?.(fn) ?? (() => {})
}

export default function App() {
  const t = useDesktopText()
  const layoutKey = useLayoutStore(s => s.layoutKey)
  const workspaceId = useLayoutStore(s => s.workspaceId) ?? undefined
  const workspaceCatalog = useWorkspaceCatalog(s => s.catalog)
  const selection = useRef(0)
  const [workspace, setWorkspace] = useState<string>('')
  const [, setFiles] = useState<FileTreeNode[]>([])

  const [isWordDrawerOpen, setIsWordDrawerOpen] = useState<boolean>(false)
  // 设置弹窗深链目标 tab(侧栏「模型设置/记忆管理」入口):key 强制重挂载让 initialTab 每次生效
  const [settingsOpenTab, setSettingsOpenTab] = useState<string>('model')
  const [currentModelId, setCurrentModelId] = useState<string>('deepseek-chat')
  const [currentProviderId, setCurrentProviderId] = useState<string>('deepseek')
  const [providers, setProviders] = useState<ModelProvider[]>([])
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | undefined>(undefined)

  const [, setCurrentProject] = useState<string>('Agent')
  const [sidebarRefreshTrigger, setSidebarRefreshTrigger] = useState<number>(0)
  const catsNavKeyRef = useRef(0)
  const catsSettingsSeqRef = useRef(0)
  const [catsNavTarget, setCatsNavTarget] = useState<CatsNavigationTarget | undefined>(undefined)
  const [pendingCatSettings, setPendingCatSettings] = useState<{ catId: string; key: number } | null>(null)
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('nexus_sidebar_open') !== 'false'
    } catch {
      return true
    }
  })
  const [catsRightSidebarOpen, setCatsRightSidebarOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('nexus_cat_right_sidebar_open') === 'true'
    } catch {
      return false
    }
  })
  const [workMode, setWorkMode] = useState<'cowork' | 'code'>('cowork')
  const [compact,setCompact] = useState(()=>window.innerWidth < 1080)
  useEffect(()=>{
    const resize = ()=>setCompact(window.innerWidth < 1080)
    window.addEventListener('resize',resize)
    return ()=>window.removeEventListener('resize',resize)
  },[])
  const toolsOpen = workMode==='code' && isWordDrawerOpen
  const reserveForTools = compact && toolsOpen
  const showSidebar = isSidebarOpen && !reserveForTools
  const [browserOpen, setBrowserOpen] = useState(false)
  const [browserExpanded, setBrowserExpanded] = useState(false)
  const browserVisible = browserOpen && !toolsOpen
  const [searchRequest, setSearchRequest] = useState(0)
  const [mainView, setCurrentView] = useState<'workspace' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library' | 'cats'>('workspace')
  const setMainView = useCallback((view: typeof mainView) => {
    setBrowserExpanded(false)
    setCurrentView(view)
  }, [])

  // Artifacts 总开关：关闭时画布与视图入口全部隐藏
  const artifactsEnabled = useArtifactStore((s) => s.enabled)
  useEffect(() => {
    if (!artifactsEnabled && mainView === 'artifacts') setMainView('workspace')
  }, [artifactsEnabled, mainView])

  // 布局 hydration 门(§4.4:hydrate 完成前不渲染布局,防默认布局闪现)
  const hydrated = useLayoutStore((s) => s.hydrated)
  const [sessionReady, setSessionReady] = useState(false)
  const setHydrated = useLayoutStore((s) => s.setHydrated)
  const bootstrapSession = useLayoutStore((s) => s.bootstrapSession)
  const openTab = useLayoutStore((s) => s.openTab)

  const catsAvailableProjects = useMemo(() => {
    const list: Array<{ id: string; name: string; path: string }> = []
    const seen = new Set<string>()
    for (const ws of workspaceCatalog?.workspaces ?? []) {
      if (ws.archivedAt || !ws.path || seen.has(ws.path)) continue
      seen.add(ws.path)
      list.push({ id: ws.id, name: ws.name, path: ws.path })
    }
    if (workspace && !seen.has(workspace)) {
      const name = workspace.split(/[\\/]/).filter(Boolean).pop() || workspace
      list.push({ id: 'current-workspace', name, path: workspace })
    }
    return list
  }, [workspaceCatalog, workspace])

  const handleNavigateCats = useCallback((target: Omit<CatsNavigationTarget, 'key'>) => {
    // Batch O3-M: group/cat routes always open the native full-screen chat tabs.
    // The legacy 7-tab CatsWorkbench config/groups views are no longer reachable.
    if (target.groupId) {
      setMainView('workspace')
      openTab({ kind: 'cat_group_chat', groupId: target.groupId, title: target.title })
      return
    }
    if (target.catId && !target.openNewCat) {
      setMainView('workspace')
      openTab({ kind: 'cat_chat', catId: target.catId, title: target.title })
      return
    }
    catsNavKeyRef.current += 1
    setCatsNavTarget({ ...target, key: catsNavKeyRef.current })
    setMainView('cats')
  }, [openTab, setMainView])

  useEffect(() => {
    const groupHandler = (event: Event) => {
      const detail = (event as CustomEvent<{ groupId?: string; title?: string }>).detail
      if (!detail?.groupId) return
      handleNavigateCats({ view: 'cats', groupId: detail.groupId, title: detail.title })
    }
    const catChatHandler = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: string; title?: string }>).detail
      if (!detail?.catId) return
      handleNavigateCats({
        view: 'cats',
        tab: 'chat',
        catId: detail.catId,
        title: detail.title,
      })
    }
    window.addEventListener('cats:open-group-chat', groupHandler)
    window.addEventListener('cats:open-cat-chat', catChatHandler)
    return () => {
      window.removeEventListener('cats:open-group-chat', groupHandler)
      window.removeEventListener('cats:open-cat-chat', catChatHandler)
    }
  }, [handleNavigateCats])

  // Batch O3-M: direct "Cat 设置..." signal → open that Cat's full-screen chat tab,
  // auto-expand the right sidebar, and ask CatRightSidebar to enter `< Cat / 设置`.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: string; title?: string; fromApp?: boolean }>).detail
      if (!detail?.catId || detail.fromApp) return
      setMainView('workspace')
      openTab({ kind: 'cat_chat', catId: detail.catId, title: detail.title })
      setCatsRightSidebarOpen(true)
      catsSettingsSeqRef.current += 1
      setPendingCatSettings({ catId: detail.catId, key: catsSettingsSeqRef.current })
    }
    window.addEventListener('cats:open-cat-settings', handler)
    return () => window.removeEventListener('cats:open-cat-settings', handler)
  }, [openTab, setMainView])

  // 派生"聚焦会话"(Sidebar 高亮/Word 绑定/breadcrumb 过渡期用)
  const layout = useLayoutStore((s) => s.layout)
  const focusedSessionId = React.useMemo(() => {
    for (const p of collectAllPanes(layout.root)) {
      if (p.id === layout.focusedPaneId) {
        const focused = p.tabs.find((t) => t.tabId === p.focusedTabId)
        if (focused && focused.target.kind === 'chat') return focused.target.sessionId
      }
    }
    return null
  }, [layout])

  const focusedCatChat = React.useMemo(() => {
    for (const p of collectAllPanes(layout.root)) {
      if (p.id === layout.focusedPaneId) {
        const focused = p.tabs.find((t) => t.tabId === p.focusedTabId)
        if (focused && focused.target.kind === 'cat_chat') return focused.target
      }
    }
    return null
  }, [layout])

  // Re-dispatch only after the Cat chat has focus and the right sidebar is mounted,
  // so the settings signal cannot be dropped during the same render tick.
  useEffect(() => {
    if (!pendingCatSettings) return
    if (mainView !== 'workspace' || !catsRightSidebarOpen || !focusedCatChat) return
    if (focusedCatChat.catId !== pendingCatSettings.catId) return
    window.dispatchEvent(
      new CustomEvent('cats:open-cat-settings', {
        detail: { catId: pendingCatSettings.catId, fromApp: true, key: pendingCatSettings.key },
      })
    )
    setPendingCatSettings(null)
  }, [pendingCatSettings, mainView, catsRightSidebarOpen, focusedCatChat])

  // R4: 10s TTL — discard stale pending settings requests if the sidebar never mounts.
  useEffect(() => {
    if (!pendingCatSettings) return
    const pendingKey = pendingCatSettings.key
    const timer = window.setTimeout(() => {
      setPendingCatSettings(prev => (prev?.key === pendingKey ? null : prev))
    }, CAT_SETTINGS_PENDING_TTL_MS)
    return () => window.clearTimeout(timer)
  }, [pendingCatSettings])

  const workspaceRef = useRef<string>('')
  workspaceRef.current = workspace

  const focusedSessionIdRef = useRef<string>('')
  focusedSessionIdRef.current = focusedSessionId ?? ''

  const [isTerminalOpen, setIsTerminalOpen] = useState<boolean>(false)
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false)
  const [hostStatus, setHostStatus] = useState<{ available: boolean; message?: string } | null>(null)

  // 宿主可用性(fail-loud):启动失败时降级横幅可见,发送消息触发惰性重试
  useEffect(() => {
    return window.electronAPI?.onAgentHostStatus?.(status => setHostStatus(status))
  }, [])

  // AI Browser：任务开始时切到多 pane 视图，聚焦已有 agent pane，否则右侧分屏新开。
  useEffect(() => {
    const off = window.electronAPI?.browser?.onStarted?.(() => {
      setWorkMode('code')
      const store = useLayoutStore.getState()
      const panes = collectAllPanes(store.layout.root)
      const existing = panes
        .flatMap(pane => pane.tabs.map(tab => ({ paneId: pane.id, tab })))
        .find(({ tab }) => tab.target.kind === 'browser_agent')
      if (existing) {
        store.selectTab(existing.paneId, existing.tab.tabId)
        return
      }
      const focusedPaneId = store.layout.focusedPaneId ?? panes[0]?.id
      const split = focusedPaneId
        ? store.splitPane(focusedPaneId, 'right', { target: { kind: 'browser_agent' } })
        : null
      if (!split) store.openTab({ kind: 'browser_agent' })
    })
    return () => off?.()
  }, [])

  // Permission Mode(三模式;全局语义 → SessionManager 默认值)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => {
    return normalizePermissionMode(localStorage.getItem('nexus_permission_mode'))
  })
  const permissionModeRef = useRef<PermissionMode>(permissionMode)

  useEffect(() => {
    permissionModeRef.current = permissionMode
    window.electronAPI?.setPermissionMode?.(permissionMode)
  }, [permissionMode])

  // 任务列表「等待确认」胶囊：全局审批挂起计数（一比一 ZCode taskList.permissionTag：
  // pendingInteractions 汇总投影；响应经 ChatPane 广播递减，回合终止清零）
  const [pendingApprovalCounts, setPendingApprovalCounts] = useState<Record<string, number>>({})
  useEffect(() => {
    const offBatch = window.electronAPI?.onAgentEventBatch?.((batch) => {
      setPendingApprovalCounts((prev) => {
        let next: Record<string, number> | null = null
        for (const { sessionId, event } of batch) {
          if (event.type === 'approval_required') {
            next = next ?? { ...prev }
            next[sessionId] = (next[sessionId] ?? 0) + 1
          } else if (event.type === 'status_change' && ['completed', 'error', 'idle'].includes(event.status)) {
            if (next?.[sessionId] !== undefined || prev[sessionId] !== undefined) {
              next = next ?? { ...prev }
              delete next[sessionId]
            }
          }
        }
        return next ?? prev
      })
    })
    const onResponded = (e: Event) => {
      const respondedSessionId = (e as CustomEvent<string>).detail
      setPendingApprovalCounts((prev) => {
        const cur = prev[respondedSessionId] ?? 0
        if (cur <= 1) {
          const { [respondedSessionId]: _drop, ...rest } = prev
          return rest
        }
        return { ...prev, [respondedSessionId]: cur - 1 }
      })
    }
    window.addEventListener('nexus:approval-responded', onResponded)
    return () => {
      offBatch?.()
      window.removeEventListener('nexus:approval-responded', onResponded)
    }
  }, [])

  const handlePermissionModeChange = useCallback((mode: PermissionMode) => {
    setPermissionMode(mode)
    permissionModeRef.current = mode
    localStorage.setItem('nexus_permission_mode', mode)
    window.electronAPI?.setPermissionMode?.(mode)
  }, [])

  // —— 全局文件刷新(300ms trailing 去抖,§8.1 副作用三分)——
  const filesDirtyRef = useRef(false)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refreshFiles = useCallback(async (dir?: string) => {
    const targetDir = dir || workspaceRef.current
    if (!targetDir) return
    try {
      const tree = await window.electronAPI?.readWorkspaceFiles?.(targetDir)
      if (tree && workspaceRef.current === targetDir) setFiles(tree)
    } catch (e) {
      console.error('Failed to refresh files:', e)
    }
  }, [])
  const notifyFilesDirty = useCallback(() => {
    filesDirtyRef.current = true
    if (refreshTimerRef.current) return
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null
      if (filesDirtyRef.current) {
        filesDirtyRef.current = false
        void refreshFiles()
        setSidebarRefreshTrigger((v) => v + 1)
      }
    }, 300)
  }, [refreshFiles])

  const getProjectName = (pathStr?: string): string => {
    if (!pathStr) return 'Agent'
    const clean = pathStr.replace(/[/\\]+$/, '')
    const parts = clean.split(/[/\\]/)
    return parts[parts.length - 1] || 'Agent'
  }

  // —— 启动:workspace 检测 + 布局迁移 + 事件管道 ——

  // 旧 localStorage → 布局 store 迁移(hydrate 后;首次 persist 落盘成功才删旧 key,§4.4/R9)
  const migrateLegacyRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    const offPipe = installEventBatchPipe()
    const offApprover = installAutoApprover(permissionModeRef)
    // 性能钩子(dev only,§8.3):帧探针供 Playwright 读取验收口径
    let probe: ReturnType<typeof installFrameProbe> | null = null
    if (import.meta.env.DEV || localStorage.getItem('nexus_perf_probe') === '1') probe = installFrameProbe()
    return () => {
      offPipe?.()
      offApprover?.()
      if (probe) uninstallFrameProbe()
    }
  }, [])

  useEffect(() => {
    if (hydrated) return
    const stop = useLayoutStore.persist.onFinishHydration(() => {
      setHydrated()
    })
    // 已完成 hydrate 的情况(persist 同步完成时可能错过事件)
    if (useLayoutStore.persist.hasHydrated()) setHydrated()
    return () => stop()
  }, [hydrated, setHydrated])

  useEffect(() => {
    if (!hydrated) return
    // 旧会话↔文档映射 → lastTouch(§6.5 迁移)
    useLinkageStore.getState().bootstrapFromLegacy()
    // docs:file-changed(FileChangeHub)→ 联动:角标 + 跟随
    const offChanged = window.docsApi?.onWordFileChanged?.(({ filePath }: { filePath: string }) => {
      const link = useLinkageStore.getState()
      link.markUpdated(filePath)
    })
    return () => {
      offChanged?.()
    }
  }, [hydrated])

  const switchToWorkspace = useCallback(async (space: WorkspaceRecord | null, sessionId?: string) => {
    const state = useWorkspaceCatalog.getState()
    if (!state.catalog || !window.electronAPI?.activateWorkspace) return
    const revision = ++selection.current
    const previous = useLayoutStore.getState().workspaceId
    const next = space?.id ?? null
    state.select(next)
    try {
      const folder = await window.electronAPI.activateWorkspace(next)
      if (revision !== selection.current) return
      const sessions = space ? await window.electronAPI.listSessions?.(folder, space.id) : undefined
      if (revision !== selection.current) return
      const allowed = sessions ? new Set(sessions.map(s => s.id)) : undefined
      workspaceRef.current = folder
      setWorkspace(folder)
      setCurrentProject(space?.name ?? getProjectName(folder))
      setIsTerminalOpen(false)
      setBrowserOpen(false)
      setBrowserExpanded(false)
      switchWorkspaceLayout(state.catalog.hostId, next, allowed)
      if (!next) {
        const layout = useLayoutStore.getState()
        for (const pane of collectAllPanes(layout.layout.root)) {
          for (const tab of pane.tabs) {
            if (tab.target.kind==='chat' && tab.target.sessionId==='__boot__') {
              layout.retargetTab(tab.tabId,{kind:'new_tab'})
            }
          }
        }
      }
      if (sessionId && (!allowed || allowed.has(sessionId))) openTab({kind:'chat',sessionId})
      setMainView('workspace')
      setSidebarRefreshTrigger(v=>v+1)
      void refreshFiles(folder)
    } catch (error) {
      if (revision !== selection.current) return
      console.error('Workspace selection failed',error)
      const restore = previous && state.catalog.workspaces.some(w=>w.id===previous && !w.archivedAt) ? previous : null
      state.select(restore)
      await window.electronAPI.activateWorkspace(restore).catch(()=>undefined)
      if (space && sessionId) {
        setIsSidebarOpen(true)
        requestAnimationFrame(()=> {
          if (revision === selection.current) window.dispatchEvent(new CustomEvent('nexus-workspace-history',{detail:{workspaceId:space.id,sessionId}}))
        })
        return
      }
      showToast(t('Could not open this workspace. Check that its directory is available.'),'error')
    }
  }, [openTab,refreshFiles,setMainView,t])

  // Session moves can invalidate a visible tab without switching the directory.
  useEffect(() => {
    const update = () => {
      const scope = useLayoutStore.getState().workspaceId
      if (!scope) return
      const state = useWorkspaceCatalog.getState()
      if (!state.catalog) return
      const host = state.catalog.hostId
      void window.electronAPI?.listSessions?.(workspaceRef.current,scope).then(list=>{
        if (useLayoutStore.getState().workspaceId === scope) switchWorkspaceLayout(host,scope,new Set(list.map(s=>s.id)))
      }).catch(error=>console.error('Workspace refresh failed',error))
    }
    const focusSource = () => {
      setWorkMode('code')
      setBrowserExpanded(false)
      setIsWordDrawerOpen(true)
    }
    window.addEventListener('nexus-sessions-changed',update)
    window.addEventListener('nexus-source-focus',focusSource)
    return () => {
      window.removeEventListener('nexus-sessions-changed',update)
      window.removeEventListener('nexus-source-focus',focusSource)
    }
  }, [])

  // Initial layout restoration is scoped to the connected host.
  useEffect(() => {
    if (!hydrated) return
    let cancelled = false
    void (async () => {
      let folder: string | null = null
      let folderResolved = false
      // 本轮启动内为当前 folder 拉取的会话列表：boot 选会话与空白会话落地页共享，避免重复 IPC。
      let startupSessions: SessionSummary[] | null = null
      let startupSessionsLoaded = false
      let createdBlankSessionId: string | null = null
      const resolveDefaultFolder = async (): Promise<string | null> => {
        if (folderResolved) return folder
        folderResolved = true
        try {
          folder = (await window.electronAPI?.getCurrentWorkspace?.()) ?? null
        } catch {}
        return folder
      }
      const loadStartupSessions = async (): Promise<SessionSummary[]> => {
        if (startupSessionsLoaded) return startupSessions ?? []
        startupSessionsLoaded = true
        startupSessions = folder ? (await window.electronAPI?.listSessions?.(folder)) || [] : []
        return startupSessions
      }

      await useWorkspaceCatalog.getState().refresh()
      if (cancelled || selection.current) return
      const state = useWorkspaceCatalog.getState()
      const restored = state.catalog?.workspaces.find(w=>w.id===state.activeWorkspaceId)
      if (restored && state.catalog && window.electronAPI?.activateWorkspace) {
        try {
          const path = await window.electronAPI.activateWorkspace(restored.id)
          const sessions = await window.electronAPI.listSessions?.(path,restored.id)
          if (cancelled || selection.current) return
          setWorkspace(path)
          workspaceRef.current = path
          setCurrentProject(restored.name)
          switchWorkspaceLayout(state.catalog.hostId,restored.id,new Set(sessions?.map(s=>s.id)))
          void refreshFiles(path)
          setSidebarRefreshTrigger(v=>v+1)
          return
        } catch {
          if (cancelled || selection.current) return
          state.select(null)
          try {
            folder = await window.electronAPI.activateWorkspace(null)
            folderResolved = true
          } catch {
            folder = await resolveDefaultFolder()
          }
        }
      }
      // 仅在未命中 restored（或 activateWorkspace(restored.id) 失败回退）时才按需取默认工作区。
      if (!folderResolved) folder = await resolveDefaultFolder()
      if (state.catalog) switchWorkspaceLayout(state.catalog.hostId,null)
      if (folder) {
        workspaceRef.current = folder
        setWorkspace(folder)
        void refreshFiles(folder)
        setCurrentProject(getProjectName(folder))
      }

      // 1) 恢复持久化布局里的会话 tab(重启恢复)
      const st = useLayoutStore.getState()
      const persistedSessions = collectAllPanes(st.layout.root)
        .flatMap((p) => p.tabs)
        .filter((t) => t.target.kind === 'chat')
        .map((t) => (t.target as { sessionId: string }).sessionId)
      const hasBoot = persistedSessions.includes('__boot__')
      const realSessions = persistedSessions.filter((id) => id !== '__boot__' && id !== '')

      // 2) 旧 key 迁移:__boot__ 占位 → 上次活动会话
      let legacyId: string | null = null
      try {
        legacyId = localStorage.getItem('nexus_active_session_id')
      } catch {}

      let bootTarget = legacyId
      if (!bootTarget && realSessions.length === 0) {
        // 无持久化、无旧 key → 找/建一个会话
        try {
          const sessions = await loadStartupSessions()
          if (sessions.length > 0) bootTarget = sessions[0].id
          else if (folder) {
            const created = await window.electronAPI?.createSession?.('New Conversation', folder)
            bootTarget = created?.id ?? null
            createdBlankSessionId = created?.id ?? null
          }
        } catch (e) {
          console.error('Failed to initialize session:', e)
        }
      }

      if (cancelled || selection.current) return
      if (hasBoot && bootTarget) {
        bootstrapSession(bootTarget)
      } else if (!hasBoot && realSessions.length === 0 && bootTarget) {
        openTab({ kind: 'chat', sessionId: bootTarget })
      }

      // 3) 首次 persist 落盘成功后删旧 key(只读保留一版);落盘由 zustand persist 自动发生
      if (legacyId) {
        setTimeout(() => {
          try {
            localStorage.removeItem('nexus_active_session_id')
          } catch {}
        }, 1500)
      }
      migrateLegacyRef.current = null

      // 启动默认展示 You're here! 落地页（对齐 Claude Desktop 初次开启状态）
      // 复用本轮启动已拉取/新建的会话列表，不再对同一 folder 第二次调用 listSessions。
      try {
        const emptyId = createdBlankSessionId
          ?? (await loadStartupSessions()).find((s) => s.messageCount === 0)?.id
          ?? null
        if (emptyId && !cancelled && !selection.current) {
          openTab({ kind: 'chat', sessionId: emptyId })
        }
      } catch {}
    })().finally(() => {
      // Never accept input in the transient __boot__ chat.
      if (!cancelled) setSessionReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [hydrated, bootstrapSession, openTab, refreshFiles])

  // Provider 配置装载
  useEffect(() => {
    window.electronAPI?.getProviderConfig?.().then((config) => {
      if (config) {
        if (config.providers) setProviders(config.providers)
        if (config.activeModelId) setCurrentModelId(config.activeModelId)
        else if ((config as { model?: string }).model) setCurrentModelId((config as { model?: string }).model!)
        if (config.activeProviderId) setCurrentProviderId(config.activeProviderId)
        const configuredEffort = config.reasoningEffort
        setReasoningEffort(
          configuredEffort === 'low' || configuredEffort === 'medium' || configuredEffort === 'high'
            ? configuredEffort
            : undefined,
        )
      }
    })
  }, [])

  // Word 联动雏形:焦点会话绑定文档 + drawer 开关(阶段三迁 pane)
  useEffect(() => {
    const handleWordFileOpened = (e: Event) => {
      const detail = (e as CustomEvent<{ filePath: string }>).detail
      const selected = focusedSessionIdRef.current
      const tab = visibleWordTab(useLayoutStore.getState().layout)
      if (tab?.target.kind!=='word' || !detail?.filePath || normalizeKeyPath(tab.target.path)!==normalizeKeyPath(detail.filePath)) return
      if (detail?.filePath && selected && selected !== '__boot__') {
        import('./components/word/persistence').then(({ setSessionWordDoc }) => {
          setSessionWordDoc(selected, detail.filePath)
        })
      }
    }
    const handleWordFocus = () => {
      setIsWordDrawerOpen(true)
      try {
        localStorage.setItem('nexus_word_drawer_open', 'true')
      } catch {}
    }
    window.addEventListener('nexus-word-file-opened', handleWordFileOpened)
    window.addEventListener('nexus-word-focus', handleWordFocus)
    return () => {
      window.removeEventListener('nexus-word-file-opened', handleWordFileOpened)
      window.removeEventListener('nexus-word-focus', handleWordFocus)
    }
  }, [])

  // Word 编辑器"问 AI":反向路由(§6.4)——lastTouch[path] 优先,聚焦该会话 pane 并发送;
  // 无记忆 → 聚焦会话兜底;发送后写 lastTouch(发送后记忆)
  useEffect(() => {
    const handleWordAskAi = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (!detail) return
      const { instruction, filePath } = detail
      const promptText = filePath
        ? `请对 Word 文档（${filePath}）执行以下修改：${instruction}`
        : `请执行：${instruction}`
      const link = useLinkageStore.getState()
      const previous = filePath ? link.lastTouch[normalizeKeyPath(filePath)] : undefined
      const current = useLayoutStore.getState().workspaceId
      const owners = useWorkspaceCatalog.getState().catalog?.sessionWorkspaces
      const expected = current ?? owners?.[focusedSessionIdRef.current]
      const remembered = previous && (previous===focusedSessionIdRef.current || (expected && owners?.[previous]===expected)) ? previous : undefined
      const target = remembered || focusedSessionIdRef.current
      if (!target || target==='__boot__') return
      if (remembered) {
        // 聚焦被记忆的会话 pane(去重:已开则只聚焦)
        useLayoutStore.getState().openTab({ kind: 'chat', sessionId: target })
      }
      void window.electronAPI?.sendMessage?.(promptText, workspaceRef.current || undefined, target)
      if (filePath) link.setLastTouch(filePath, target)
    }
    window.addEventListener('nexus-word-ask-ai', handleWordAskAi)
    return () => window.removeEventListener('nexus-word-ask-ai', handleWordAskAi)
  }, [])

  // 系统通知点击 / 聊天内任务卡「去定时任务」→ 跳转自动化视图并选中对应任务
  const gotoScheduledTask = useCallback((target: string | { cronId: string }) => {
    const cronId = typeof target === 'string' ? target : target.cronId
    setMainView('scheduled')
    const store = useScheduledTasksStore.getState()
    store.setSelectedTaskId(cronId)
    void store.loadTasks()
  }, [])
  useEffect(() => {
    const unsub = window.electronAPI?.onCronNavigate?.(gotoScheduledTask)
    const onEvent = (e: Event) => gotoScheduledTask((e as CustomEvent<{ cronId: string }>).detail.cronId)
    window.addEventListener('nexus-cron-navigate', onEvent)
    return () => {
      unsub?.()
      window.removeEventListener('nexus-cron-navigate', onEvent)
    }
  }, [gotoScheduledTask])

  const handleSelectConversation = useCallback(
    (id: string, _title: string, projectName: string) => {
      const state = useWorkspaceCatalog.getState()
      const owner = state.catalog?.sessionWorkspaces[id]
      if (owner && owner !== useLayoutStore.getState().workspaceId) {
        const target = state.catalog?.workspaces.find(w=>w.id===owner && !w.archivedAt)
        if (target) { void switchToWorkspace(target,id); return }
      }
      setMainView('workspace')
      setCurrentProject(projectName)
      openTab({ kind: 'chat', sessionId: id }) // 去重:已开则只聚焦(S2 openTabInLayout)
    },
    [openTab, setMainView, switchToWorkspace]
  )

  const handleNewConversation = useCallback(async () => {
    try {
      setMainView('workspace')
      const start = selection.current
      const scope = useLayoutStore.getState().workspaceId ?? undefined
      const sessions = workspaceRef.current ? (await window.electronAPI?.listSessions?.(workspaceRef.current,scope)) || [] : []
      if (start !== selection.current) return
      const existingEmpty = sessions.find((s) => s.messageCount === 0)
      if (existingEmpty) {
        openTab({ kind: 'chat', sessionId: existingEmpty.id })
      } else {
        const newSess = await window.electronAPI?.createSession?.('New Task', workspaceRef.current,scope)
        if (newSess && start === selection.current) {
          openTab({ kind: 'chat', sessionId: newSess.id })
        }
      }
      setSidebarRefreshTrigger((prev) => prev + 1)
    } catch (err) {
      console.error('Failed to handle new conversation:', err)
      showToast(t('Choose a workspace to start a new chat.'),'error')
    }
  }, [openTab, setSidebarRefreshTrigger, setMainView,t])

  // 分割语义(§5.4 + "打开标签页"落地页):新格子先显示内容选择卡,点卡决定变成什么。
  // 同步瞬时、不急切创建会话;创建失败无副作用。
  const handleSplitPane = useCallback((position: 'left' | 'right' | 'top' | 'bottom', paneId: string) => {
    useLayoutStore.getState().splitPane(paneId, position, { target: { kind: 'new_tab' } })
  }, [])

  // 快捷键(§5.4 最小集):Ctrl+\ 右侧分割、Ctrl+Shift+\ 下方分割、Ctrl+W 关 tab、Ctrl+] 重开最近产物
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.altKey && (e.key === '\\' || e.code === 'Backslash')) {
        e.preventDefault()
        const focused = useLayoutStore.getState().layout.focusedPaneId
        if (focused) void handleSplitPane(e.shiftKey ? 'bottom' : 'right', focused)
        return
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'w' || e.key === 'W')) {
        e.preventDefault()
        const st = useLayoutStore.getState()
        const pane = collectAllPanes(st.layout.root).find((p) => p.id === st.layout.focusedPaneId)
        if (pane?.focusedTabId) st.closeTab(pane.focusedTabId) // R3 守门:最后可见 pane 拒绝
        return
      }
      // Ctrl+] 重开最近 artifact（输入焦点在文本框时不触发；列表模态自身有 Esc/Enter 键位，不叠加）
      if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === ']' || e.code === 'BracketRight')) {
        const st = useArtifactStore.getState()
        if (!st.enabled || st.isGalleryOpen) return
        const target = e.target as HTMLElement | null
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
        e.preventDefault()
        st.reopenLast()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleSplitPane])

  const handleDeleteConversation = useCallback(
    async (id: string) => {
      try {
        await window.electronAPI?.deleteSession?.(id)
        // 关掉布局里该会话的所有 tab(R3 守门保护最后可见 pane)
        const st = useLayoutStore.getState()
        for (const p of collectAllPanes(st.layout.root)) {
          for (const t of p.tabs) {
            if (t.target.kind === 'chat' && t.target.sessionId === id) {
              st.closeTab(t.tabId)
            }
          }
        }
        setSidebarRefreshTrigger((prev) => prev + 1)
      } catch (err) {
        console.error('Failed to delete conversation:', err)
      }
    },
    [setSidebarRefreshTrigger]
  )

  const handleModelChange = useCallback((modelId: string, providerId?: string) => {
    setCurrentModelId(modelId)
    if (providerId) setCurrentProviderId(providerId)
    window.electronAPI?.switchModel?.(modelId, providerId)
  }, [])

  const handleEffortChange = useCallback((effort: ReasoningEffort | undefined) => {
    setReasoningEffort(effort)
    window.electronAPI?.setReasoningEffort?.(effort)
  }, [])

  const handleChangeWorkspace = useCallback(async () => {
    try {
      const folder = await window.electronAPI?.selectWorkspaceFolder?.()
      if (folder) {
        const state = useWorkspaceCatalog.getState()
        if (state.catalog && window.electronAPI?.workspaceAction) {
          const catalog = await state.apply({type:'project.add',root:folder})
          const project = catalog.projects.find(p=>p.root===folder && !p.archivedAt)
          if (project) {
            let space = catalog.workspaces.find(w=>w.projectId===project.id && w.isolation==='local' && !w.archivedAt)
            if (!space) {
              const requestId = crypto.randomUUID()
              const next = await state.apply({type:'workspace.create',projectId:project.id,requestId})
              space = next.workspaces.find(w=>w.requestId===requestId)
            }
            if (space) { await switchToWorkspace(space); return }
          }
        }
        setWorkspace(folder)
        setCurrentProject(getProjectName(folder))
        void refreshFiles(folder)
      }
    } catch (err) {
      console.error('Failed to select workspace folder:', err)
    }
  }, [refreshFiles,switchToWorkspace])

  const toggleSidebar = useCallback(() => {
    if (reserveForTools) {
      setIsWordDrawerOpen(false)
      setIsSidebarOpen(true)
    } else setIsSidebarOpen(previous => !previous)
  }, [reserveForTools])
  const toggleCatsRightSidebar = useCallback(() => {
    setCatsRightSidebarOpen(previous => !previous)
  }, [])
  const handleCatDeleted = useCallback((catId: string) => {
    const store = useLayoutStore.getState()
    for (const pane of collectAllPanes(store.layout.root)) {
      for (const tab of pane.tabs) {
        if (tab.target.kind === 'cat_chat' && tab.target.catId === catId) {
          const closed = store.closeTab(tab.tabId)
          if (!closed) store.retargetTab(tab.tabId, { kind: 'new_tab' })
        }
      }
    }
    setCatsRightSidebarOpen(false)
  }, [])
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: unknown }>).detail
      if (detail && typeof detail.catId === 'string' && detail.catId) {
        handleCatDeleted(detail.catId)
      }
    }
    window.addEventListener('cats:cat-deleted', handler)
    return () => window.removeEventListener('cats:cat-deleted', handler)
  }, [handleCatDeleted])
  useEffect(() => {
    try { localStorage.setItem('nexus_cat_right_sidebar_open', String(catsRightSidebarOpen)) } catch {}
  }, [catsRightSidebarOpen])
  const findConversation = useCallback(() => {
    if (reserveForTools) setIsWordDrawerOpen(false)
    setIsSidebarOpen(true)
    setSearchRequest(n => n + 1)
  }, [reserveForTools])
  useEffect(() => {
    try { localStorage.setItem('nexus_sidebar_open', String(isSidebarOpen)) } catch {}
  }, [isSidebarOpen])
  useEffect(() => {
    function keydown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.repeat || !e.ctrlKey || e.altKey || e.shiftKey || isSettingsOpen) return
      const target = e.target as HTMLElement
      if (target.isContentEditable || target.closest?.('[data-word-container], .xterm, [role="dialog"]')) return
      if (e.key.toLowerCase() === 'b') {
        e.preventDefault()
        toggleSidebar()
      } else if (e.key.toLowerCase() === 'k') {
        e.preventDefault()
        findConversation()
      } else if (e.key.toLowerCase() === 'l' && mainView === 'workspace' && focusedCatChat) {
        e.preventDefault()
        toggleCatsRightSidebar()
      }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [toggleSidebar, findConversation, isSettingsOpen, mainView, focusedCatChat, toggleCatsRightSidebar])

  const toggleBrowser = useCallback(() => {
    setBrowserExpanded(false)
    if (toolsOpen) setIsWordDrawerOpen(false)
    setBrowserOpen(open => toolsOpen || !open)
  }, [toolsOpen])
  const openSettings = (tab = 'general') => {
    setSettingsOpenTab(tab)
    setIsSettingsOpen(true)
  }

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ tab?: string }>).detail
      openSettings(detail?.tab || 'model')
    }
    window.addEventListener('nexus:open-settings', handler)
    return () => window.removeEventListener('nexus:open-settings', handler)
  }, [])

  // —— 渲染 ——
  const hostValue = React.useMemo(
    () => ({
      workspace,
      workspaceId,
      onToggleBrowser: browserVisible ? undefined : toggleBrowser,
      providers,
      currentModelId,
      currentProviderId,
      onModelChange: handleModelChange,
      reasoningEffort,
      onReasoningEffortChange: handleEffortChange,
      onChangeWorkspace: handleChangeWorkspace,
      permissionMode,
      onPermissionModeChange: handlePermissionModeChange,
      onOpenSettings: () => setIsSettingsOpen(true),
      onRequestWordDrawer: () => setIsWordDrawerOpen(true),
      notifyFilesDirty,
      workMode
    }),
    [
      workspace,
      workspaceId,
      browserVisible,
      toggleBrowser,
      providers,
      currentModelId,
      currentProviderId,
      handleModelChange,
      reasoningEffort,
      handleEffortChange,
      handleChangeWorkspace,
      permissionMode,
      handlePermissionModeChange,
      notifyFilesDirty,
      workMode
    ]
  )

  return (
    <I18nProvider>
      <div className="ns-shell font-sans">
        <DesktopTitlebar expanded={showSidebar} toggleSidebar={toggleSidebar}
          newChat={() => void handleNewConversation()} workspace={handleChangeWorkspace}
          settings={openSettings} browser={() => { setMainView('workspace'); toggleBrowser() }}
          terminal={() => setIsTerminalOpen(true)} find={findConversation}
          word={() => { setWorkMode('code'); setIsWordDrawerOpen(v => !v) }}
          showWorkspace={() => setMainView('workspace')}
          catsSidebarAvailable={Boolean(focusedCatChat) && mainView === 'workspace'}
          catsSidebarOpen={catsRightSidebarOpen}
          onToggleCatsSidebar={toggleCatsRightSidebar} />
      {/* Main Workspace Body(统一拖拽域:Sidebar 与 SplitRenderer 同域互拖) */}
      <WorkspaceDnd>
        <div className="flex flex-1 min-h-0 w-full overflow-hidden relative">
          <SidebarDropZone>
            {showSidebar && (
              <Sidebar
                currentConversationId={focusedSessionId ?? ''}
                searchRequest={searchRequest}
                workspace={workspace}
                refreshTrigger={sidebarRefreshTrigger}
                onSelectConversation={handleSelectConversation}
                onSelectWorkspace={space => void switchToWorkspace(space)}
                onNewConversation={() => void handleNewConversation()}
                onDeleteConversation={(id) => void handleDeleteConversation(id)}
                onOpenSettings={openSettings}
                onOpenTerminal={() => setIsTerminalOpen(true)}
                workMode={workMode}
                pendingApprovalCounts={pendingApprovalCounts}
                onWorkModeChange={setWorkMode}
                activeMainView={mainView}
                onNavigateMainView={setMainView}
                onNavigateCats={handleNavigateCats}
              />
            )}
          </SidebarDropZone>

          {/* Right Main Column: Top Bar + SplitRenderer / Content */}
          <div className="ns-surface" data-testid="desktop-surface" data-view={mainView} data-split={browserVisible && mainView === 'workspace'}>
           <div className="ns-primary" hidden={browserVisible && browserExpanded && mainView === 'workspace'}>
            {hostStatus && !hostStatus.available && (
              <div className="flex items-center gap-2 px-4 py-1.5 bg-amber-50 border-b border-amber-200 text-amber-800 text-xs">
                <span className="font-medium">Agent 宿主不可用(降级模式)</span>
                <span className="truncate text-amber-700">{hostStatus.message || '启动失败'}</span>
                <span className="ml-auto shrink-0 text-amber-600">发送消息时将自动重试</span>
              </div>
            )}

            {/* Center: 多 pane 工作台 或 Artifacts 全幅展厅 或 定时任务全幅工作区 */}
            <main className="flex-1 flex flex-col h-full overflow-hidden bg-white dark:bg-[#11100d] relative">
              {mainView === 'artifacts' ? (
                <ArtifactsGalleryView onBackToChat={() => setMainView('workspace')} />
              ) : mainView === 'scheduled' ? (
                <ScheduledTasksView
                  workspace={workspace}
                  onBackToChat={() => setMainView('workspace')}
                  onOpenSession={(sessionId) => {
                    setMainView('workspace')
                    openTab({ kind: 'chat', sessionId })
                  }}
                />
              ) : mainView === 'subagents' ? (
                <SubagentsView onBackToChat={() => setMainView('workspace')} />
              ) : mainView === 'word' ? (
                <WordWorkbenchView onBackToChat={() => setMainView('workspace')} />
              ) : mainView === 'library' ? (
                <LibraryView onBackToChat={() => setMainView('workspace')} />
              ) : mainView === 'cats' ? (
                <CatsWorkbench navigationTarget={catsNavTarget} availableProjects={catsAvailableProjects} />
              ) : hydrated && sessionReady ? (
                <PaneHostContext.Provider value={hostValue}>
                  <SplitRenderer
                    key={layoutKey}
                    onCreateChat={() => void handleNewConversation()}
                    onSplit={(position, paneId) => void handleSplitPane(position, paneId)}
                  />
                </PaneHostContext.Provider>
              ) : (
                <div className="flex-1" aria-busy="true" data-testid="layout-hydrating" />
              )}
              {/* Bottom Embedded Terminal Drawer */}
              <TerminalView workspace={workspace} workspaceId={workspaceId} isOpen={isTerminalOpen} onClose={() => setIsTerminalOpen(false)} />
              {/* 全局 toast 宿主(唯一实例):ChatPane 分支/Fork 反馈等经 showToast 触发。
                  word 子应用原有实例已移除——模块级 emitter 单槽,双实例会"最后挂载者胜",
                  word 宿主隐藏时 toast 会落进不可见容器。 */}
              <ToastHost />
            </main>
           </div>
          <BrowserDock open={browserVisible && mainView === 'workspace'} expanded={browserExpanded}
             onHide={toggleBrowser} onExpand={() => setBrowserExpanded(v => !v)} />
          </div>

          {focusedCatChat && mainView === 'workspace' && catsRightSidebarOpen && (
            <CatRightSidebar
              catId={focusedCatChat.catId}
              onClose={toggleCatsRightSidebar}
              onDeleted={handleCatDeleted}
              settingsRequestKey={
                pendingCatSettings?.catId === focusedCatChat.catId ? pendingCatSettings.key : undefined
              }
            />
          )}

          <RightAuxiliaryBar
            workspace={workspace}
            onNavigate={setMainView}
            isOpen={toolsOpen}
            onClose={() => {
              setIsWordDrawerOpen(false)
              try {
                localStorage.setItem('nexus_word_drawer_open', 'false')
              } catch {}
            }}
            onOpenTerminal={() => setIsTerminalOpen(true)}
          />

          {/* 交互式产物画板 (Claude-style Artifact Canvas)
              仅在对话工作区与 Artifacts 视图显示：切到自动化/子代理等无关视图时隐藏，
              store 状态保留，切回即恢复 */}
          {(mainView === 'workspace' || mainView === 'artifacts') && artifactsEnabled && <ArtifactCanvas />}
        </div>
      </WorkspaceDnd>

      <ArtifactsModal />

      <SettingsModal
        key={settingsOpenTab}
        isOpen={isSettingsOpen}
        initialTab={settingsOpenTab}
        onClose={() => setIsSettingsOpen(false)}
        onConfigUpdated={(cfg) => {
          if (cfg.providers) setProviders(cfg.providers)
          if (cfg.activeModelId) setCurrentModelId(cfg.activeModelId)
          if (cfg.activeProviderId) setCurrentProviderId(cfg.activeProviderId)
        }}
      />
    </div>
  </I18nProvider>
)
}
