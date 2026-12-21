import React, { useState, useEffect, useRef, useCallback } from 'react'
import {
  AgentEvent,
  FileTreeNode,
  ModelProvider,
  ReasoningEffort,
  PermissionMode,
  normalizePermissionMode
} from '@shared/types'
import { shouldAutoApproveOnDesktop } from '@shared/approvalQueue'
import { DesktopTitlebar } from './components/DesktopTitlebar'
import { Sidebar } from './components/Sidebar'
import { SettingsModal } from './components/SettingsModal'
import { ArtifactsModal } from './components/ArtifactsModal'
import { ArtifactsGalleryView } from './components/ArtifactsGalleryView'
import { ScheduledTasksView } from './components/ScheduledTasksView'
import { SubagentsView } from './components/SubagentsView'
import { hasUnsavedWordChanges, boundWordSession, activeWordTab } from './workspace/wordHost'
import { WordWorkbenchView } from './components/WordWorkbenchView'
import { LibraryView } from './components/LibraryView'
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
import { DesktopPanes } from './workspace/DesktopPanes'
import { addDesktopPane, migrateDesktopGrid, showMainChat, showSideTool, toggleMaximize } from './workspace/desktopGrid'
import { registerBuiltinTabs } from './workspace/pane-content'

// 注册内置 tab kind(必须在模块加载期执行:注册表驱动标题/内容/落地页卡片。
// 回归教训:此前该调用被误删,所有 tab 标题回退 "Untitled" 且 pane 内容渲染为空)
registerBuiltinTabs()
import { PaneHostContext } from './workspace/pane-host-context'
import { sessionEventBus } from './utils/sessionEventBus'
import { collectAllPanes } from './workspace/layout-model'
import { installFrameProbe, uninstallFrameProbe } from './utils/perfProbe'
import { WorkspaceDnd, SidebarDropZone } from './workspace/WorkspaceDnd'
import { useLinkageStore } from './workspace/linkage-store'
import { useScheduledTasksStore } from './stores/scheduledTasksStore'
import { normalizeKeyPath } from '@shared/paths'

// 多 pane 工作台(计划 §8.1/§10 阶段一):
// - chat 状态全部下沉到 ChatPane(每 pane 独立 useReducer + sessionEventBus 按 sessionId 投递)
// - App 保留:布局开关、provider 配置、Sidebar、Word dock、全局副作用(自动批准 responder/
//   文件刷新去抖/Word 联动雏形)、批量事件管道接线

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
  const selection = useRef(0)
  const [workspace, setWorkspace] = useState<string>('')
  const [, setFiles] = useState<FileTreeNode[]>([])

  const [isWordDrawerOpen, setIsWordDrawerOpen] = useState<boolean>(false)
  // 设置弹窗深链目标 tab(侧栏「模型设置/记忆管理」入口):key 强制重挂载让 initialTab 每次生效
  const [settingsOpenTab, setSettingsOpenTab] = useState<string>('model')
  const [currentModelId, setCurrentModelId] = useState<string>('')
  const [currentProviderId, setCurrentProviderId] = useState<string>('')
  const [providers, setProviders] = useState<ModelProvider[]>([])
  const reasoningEffort = providers.find(p => p.id === currentProviderId)?.models.find(m => m.id === currentModelId)?.reasoningEffort

  const [, setCurrentProject] = useState<string>('Agent')
  const [sidebarRefreshTrigger, setSidebarRefreshTrigger] = useState<number>(0)
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('nexus_sidebar_open') !== 'false'
    } catch {
      return true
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
  const [searchRequest, setSearchRequest] = useState(0)
  const [mainView, setCurrentView] = useState<'workspace' | 'artifacts' | 'scheduled' | 'subagents' | 'word' | 'library'>('workspace')
  const currentView = useRef(mainView)
  currentView.current = mainView
  const mayLeaveWord = useCallback(() => {
    if (!hasUnsavedWordChanges()) return true
    showToast(t('Save the open Word document before switching documents.'), 'error')
    return false
  }, [t])
  const setMainView = useCallback((view: typeof mainView) => {
    if (view !== currentView.current && document.querySelector('[data-word-container] [data-word-host]') &&
        !mayLeaveWord()) return
    if (view !== 'workspace') useLayoutStore.setState({maximized:null})
    setCurrentView(view)
  }, [mayLeaveWord])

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
  const layout = useLayoutStore(s => s.layout)
  const maximized = useLayoutStore(s => s.maximized)
  const panes = collectAllPanes(layout.root)
  const primary = panes[0]
  const mainTarget = primary.tabs.find(t => t.tabId === primary.focusedTabId)?.target
  const focusedSessionId = mainTarget?.kind === 'chat' ? mainTarget.sessionId : null
  React.useLayoutEffect(() => { if (hydrated && sessionReady) migrateDesktopGrid() }, [hydrated,sessionReady,layout])

  const workspaceRef = useRef<string>('')
  workspaceRef.current = workspace


  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false)
  const [hostStatus, setHostStatus] = useState<{ available: boolean; message?: string } | null>(null)

  // 宿主可用性(fail-loud):启动失败时降级横幅可见,发送消息触发惰性重试
  useEffect(() => {
    return window.electronAPI?.onAgentHostStatus?.(status => setHostStatus(status))
  }, [])

  useEffect(() => {
    const off = window.electronAPI?.browser?.onStarted?.(() => {
      setWorkMode('code')
      setMainView('workspace')
      showSideTool({ kind: 'browser_agent' })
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
    if (!mayLeaveWord()) return
    const revision = ++selection.current
    const previous = useLayoutStore.getState().workspaceId
    const next = space?.id ?? null
    state.select(next)
    try {
      const folder = await window.electronAPI.activateWorkspace(next)
      if (revision !== selection.current) return
      const sessions = space ? await window.electronAPI.listSessions?.(folder, space.id) : undefined
      if (revision !== selection.current) return
      if (!mayLeaveWord()) {
        state.select(previous)
        await window.electronAPI.activateWorkspace(previous).catch(() => undefined)
        return
      }
      const allowed = sessions ? new Set(sessions.map(s => s.id)) : undefined
      workspaceRef.current = folder
      setWorkspace(folder)
      setCurrentProject(space?.name ?? getProjectName(folder))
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
      if (sessionId && (!allowed || allowed.has(sessionId))) showMainChat(sessionId)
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
  }, [refreshFiles,setMainView,t,mayLeaveWord])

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
    const focusSource = (event: Event) => {
      const detail = (event as CustomEvent).detail
      const store = useLayoutStore.getState()
      if (detail?.workspace && detail.workspace !== workspaceRef.current) return
      if (detail?.workspaceId !== undefined && detail.workspaceId !== (store.workspaceId ?? undefined)) return
      setMainView('workspace')
      setIsWordDrawerOpen(false)
      showSideTool(detail?.tab === 'changes' ? { kind: 'changes' } : {
        kind: 'files', path: detail?.path, line: detail?.line, directory: !!detail?.directory
      })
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
      try {
        folder = (await window.electronAPI?.getCurrentWorkspace?.()) ?? null
      } catch {}
      if (cancelled) return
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
          folder = await window.electronAPI.activateWorkspace(null).catch(()=>folder)
        }
      }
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
          const sessions = folder ? (await window.electronAPI?.listSessions?.(folder)) || [] : []
          if (sessions.length > 0) bootTarget = sessions[0].id
          else if (folder) {
            const created = await window.electronAPI?.createSession?.('New Conversation', folder)
            bootTarget = created?.id ?? null
          }
        } catch (e) {
          console.error('Failed to initialize session:', e)
        }
      }

      if (cancelled || selection.current) return
      if (hasBoot && bootTarget) {
        bootstrapSession(bootTarget)
      } else if (!hasBoot && realSessions.length === 0 && bootTarget) {
        showMainChat(bootTarget)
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
      try {
        const sessions = folder ? (await window.electronAPI?.listSessions?.(folder)) || [] : []
        const empty = sessions.find((s) => s.messageCount === 0)
        if (empty && !realSessions.length && !cancelled && !selection.current) {
          showMainChat(empty.id)
        }
      } catch {}
    })().finally(() => {
      // Never accept input in the transient __boot__ chat.
      if (!cancelled) setSessionReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [hydrated, bootstrapSession, refreshFiles])

  // Provider 配置装载
  useEffect(() => {
    window.electronAPI?.getProviderConfig?.().then((config) => {
      if (config) {
        if (config.providers) setProviders(config.providers)
        if (config.activeModelId) setCurrentModelId(config.activeModelId)
        else if ((config as { model?: string }).model) setCurrentModelId((config as { model?: string }).model!)
        if (config.activeProviderId) setCurrentProviderId(config.activeProviderId)
      }
    })
  }, [])

  // Word 联动雏形:焦点会话绑定文档 + drawer 开关(阶段三迁 pane)
  useEffect(() => {
    const handleWordFileOpened = (e: Event) => {
      const detail = (e as CustomEvent<{ filePath: string }>).detail
      const selected = boundWordSession()
      const tab = activeWordTab(useLayoutStore.getState())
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
    // The pane owns opening, parsing and committing the requested path. A focus
    // request cannot mark a path as opened or retarget an existing lease.
    const offWordFocus = window.electronAPI?.onWordFocus?.(({ filePath }) => {
      if (!filePath || !/\.docx$/i.test(filePath) || !mayLeaveWord()) return
      const store = useLayoutStore.getState()
      if (!store.hydrated) return
      setMainView('workspace')
      store.openTab({ kind: 'word', path: filePath })
    })
    window.addEventListener('nexus-word-file-opened', handleWordFileOpened)
    window.addEventListener('nexus-word-focus', handleWordFocus)
    return () => {
      offWordFocus?.()
      window.removeEventListener('nexus-word-file-opened', handleWordFileOpened)
      window.removeEventListener('nexus-word-focus', handleWordFocus)
    }
  }, [mayLeaveWord, setMainView])

  // DW-001: no implicit lastTouch/chat fallback for document-scoped requests.
  // A policy-checked R8 adapter must own the target, permission and terminal result.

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
        // On initial launch the default folder has a layout but no explicit
        // workspace selection. Its sessions already have a catalog owner.
        const sameFolder = !useLayoutStore.getState().workspaceId && workspaceRef.current &&
          state.catalog?.workspaces.filter(w => !w.archivedAt && w.path === workspaceRef.current)
        const inDefaultFolder = sameFolder && sameFolder.length === 1 && sameFolder[0].id === owner
        if (target && !inDefaultFolder) { void switchToWorkspace(target,id); return }
      }
      setMainView('workspace')
      setCurrentProject(projectName)
      showMainChat(id)
    },
    [setMainView, switchToWorkspace]
  )

  const handleNewConversation = useCallback(async () => {
    try {
      setMainView('workspace')
      const start = selection.current
      const scope = useLayoutStore.getState().workspaceId ?? undefined
      const sessions = workspaceRef.current ? (await window.electronAPI?.listSessions?.(workspaceRef.current,scope)) || [] : []
      if (start !== selection.current) return
      const sideChats = new Set(collectAllPanes(useLayoutStore.getState().layout.root).slice(1)
        .flatMap(p => p.tabs).flatMap(t => t.target.kind === 'chat' ? [t.target.sessionId] : []))
      const existingEmpty = sessions.find(s => s.messageCount === 0 && !sideChats.has(s.id))
      if (existingEmpty) {
        showMainChat(existingEmpty.id)
      } else {
        const newSess = await window.electronAPI?.createSession?.('New Task', workspaceRef.current,scope)
        if (newSess && start === selection.current) {
          showMainChat(newSess.id)
        }
      }
      setSidebarRefreshTrigger((prev) => prev + 1)
    } catch (err) {
      console.error('Failed to handle new conversation:', err)
      showToast(t('Choose a workspace to start a new chat.'),'error')
    }
  }, [setSidebarRefreshTrigger, setMainView,t])

  // 快捷键(§5.4 最小集):Ctrl+\ 右侧分割、Ctrl+Shift+\ 下方分割、Ctrl+W 关 tab、Ctrl+] 重开最近产物
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (mainView !== 'workspace' || isSettingsOpen || e.defaultPrevented || e.isComposing) return
      if (e.key === 'Escape' && useLayoutStore.getState().maximized) {
        toggleMaximize()
        return
      }
      if (e.ctrlKey && !e.altKey && (e.key === '\\' || e.code === 'Backslash')) {
        e.preventDefault()
        addDesktopPane(e.shiftKey)
        return
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'w' || e.key === 'W')) {
        e.preventDefault()
        const st = useLayoutStore.getState()
        const pane = collectAllPanes(st.layout.root).find((p) => p.id === st.layout.focusedPaneId)
        if (pane?.tabs.some(tab => tab.tabId === pane.focusedTabId && tab.target.kind === 'word') &&
            !mayLeaveWord()) return
        if (pane?.focusedTabId && pane !== collectAllPanes(st.layout.root)[0]) st.closeTab(pane.focusedTabId)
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
  }, [mainView, isSettingsOpen, mayLeaveWord])

  const handleDeleteConversation = useCallback(
    async (id: string) => {
      try {
        await window.electronAPI?.deleteSession?.(id)
        // 关掉布局里该会话的所有 tab(R3 守门保护最后可见 pane)
        const st = useLayoutStore.getState()
        for (const p of collectAllPanes(st.layout.root)) {
          for (const t of p.tabs) {
            if (t.target.kind === 'chat' && t.target.sessionId === id) {
              if (p === collectAllPanes(st.layout.root)[0] && p.tabs.length === 1) {
                st.retargetTab(t.tabId, { kind: 'new_tab' })
              } else st.closeTab(t.tabId)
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
  }, [])

  const handleEffortChange = useCallback(async (effort?: ReasoningEffort) => {
    if (await window.electronAPI?.setReasoningEffort?.(effort) === false) return
    setProviders(list => list.map(p => p.id !== currentProviderId ? p : {...p,
      models:p.models.map(m => m.id !== currentModelId ? m : {...m,reasoningEffort:effort})}))
  }, [currentProviderId,currentModelId])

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
      }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [toggleSidebar, findConversation, isSettingsOpen])

  const openTool = (kind: 'terminal' | 'browser') => {
    setMainView('workspace')
    setIsWordDrawerOpen(false)
    showSideTool({ kind })
  }
  const openSettings = (tab = 'general') => {
    setSettingsOpenTab(tab)
    setIsSettingsOpen(true)
  }

  // —— 渲染 ——
  const hostValue = React.useMemo(
    () => ({
      workspace,
      workspaceId,
      providers,
      currentModelId,
      currentProviderId,
      onModelChange: handleModelChange,
      reasoningEffort,
      onReasoningEffortChange: handleEffortChange,
      onChangeWorkspace: handleChangeWorkspace,
      permissionMode,
      onPermissionModeChange: handlePermissionModeChange,
      onOpenSettings: () => openSettings('model'),
      onRequestWordDrawer: () => setIsWordDrawerOpen(true),
      notifyFilesDirty,
      workMode
    }),
    [
      workspace,
      workspaceId,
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
          settings={openSettings} browser={() => openTool('browser')}
          terminal={() => openTool('terminal')} find={findConversation}
          word={() => { setWorkMode('code'); setIsWordDrawerOpen(v => !v) }}
          showWorkspace={() => setMainView('workspace')} />
      {/* Main Workspace Body(统一拖拽域:Sidebar 与 SplitRenderer 同域互拖) */}
      <WorkspaceDnd desktop>
        <div className="flex flex-1 min-h-0 w-full overflow-hidden relative">
          <SidebarDropZone hidden={!!maximized}>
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
                onOpenTerminal={() => openTool('terminal')}
                workMode={workMode}
                pendingApprovalCounts={pendingApprovalCounts}
                onWorkModeChange={setWorkMode}
                activeMainView={mainView}
                onNavigateMainView={setMainView}
              />
            )}
          </SidebarDropZone>

          {/* Right Main Column: Top Bar + SplitRenderer / Content */}
          <div className="ns-surface" data-testid="desktop-surface" data-view={mainView} data-split={panes.length > 1 && mainView === 'workspace'}>
           <div className="ns-primary">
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
                    showMainChat(sessionId)
                  }}
                />
              ) : mainView === 'subagents' ? (
                <SubagentsView onBackToChat={() => setMainView('workspace')} />
              ) : mainView === 'word' ? (
                <WordWorkbenchView onBackToChat={() => setMainView('workspace')} />
              ) : mainView === 'library' ? (
                <LibraryView onBackToChat={() => setMainView('workspace')} />
              ) : hydrated && sessionReady ? (
                <PaneHostContext.Provider value={hostValue}>
                  <DesktopPanes key={layoutKey} onNewChat={() => void handleNewConversation()}
                    onAdd={() => { setIsWordDrawerOpen(false); addDesktopPane() }} />
                </PaneHostContext.Provider>
              ) : (
                <div className="flex-1" aria-busy="true" data-testid="layout-hydrating" />
              )}
              {/* 全局 toast 宿主(唯一实例):ChatPane 分支/Fork 反馈等经 showToast 触发。
                  word 子应用原有实例已移除——模块级 emitter 单槽,双实例会"最后挂载者胜",
                  word 宿主隐藏时 toast 会落进不可见容器。 */}
              <ToastHost />
            </main>
           </div>
          </div>

          <RightAuxiliaryBar
            workspace={workspace}
            onNavigate={setMainView}
            isOpen={toolsOpen && !maximized}
            onClose={() => {
              setIsWordDrawerOpen(false)
              try {
                localStorage.setItem('nexus_word_drawer_open', 'false')
              } catch {}
            }}
            onOpenTerminal={() => openTool('terminal')}
          />

          {/* 交互式产物画板 (Claude-style Artifact Canvas)
              仅在对话工作区与 Artifacts 视图显示：切到自动化/子代理等无关视图时隐藏，
              store 状态保留，切回即恢复 */}
          {!maximized && (mainView === 'workspace' || mainView === 'artifacts') && artifactsEnabled && <ArtifactCanvas />}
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
          setCurrentModelId(cfg.activeModelId ?? '')
          setCurrentProviderId(cfg.activeProviderId ?? '')
        }}
      />
    </div>
  </I18nProvider>
)
}
