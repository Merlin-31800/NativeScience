import React, { useState, useRef, useEffect, useCallback } from 'react'
import { collectAllPanes } from '../workspace/layout-model'
import { showSideTool } from '../workspace/desktopGrid'
import { useLayoutStore } from '../workspace/layout-store'
import { SourceFilePanel, type SourceSelection } from './SourceFilePanel'
import { useSourceText } from './SourceFileText'
import { GitChangesPanel } from './GitChangesPanel'
import { useGitChangesText } from './GitChangesText'
import {
  FileText,
  Bot,
  Terminal as TerminalIcon,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  GitCompare,
  CheckCircle2,
  Clock,
  X,
  Maximize2,
  Minimize2
} from 'lucide-react'

// Word Editor dependencies
import { installScreenTips } from '@genoffice/ui'

// Styles for Word Editor
import '@genoffice/ui/tokens.css'
import '@genoffice/ui/screentip.css'
import '@genoffice/ui/color-picker.css'
import '@genoffice/ui/dropdown.css'
import '@genoffice/ui/ribbon-collapse.css'
import '@genoffice/ui/markdown.css'
import '@genoffice/ui/ai-panel-prefs.css'
import '@genoffice/ui/ai-scope-quote.css'
import '@genoffice/ui/image-viewer.css'
import './word/styles.css'
import './word/fonts/fonts.css'

export interface SubagentItem {
  id: string
  name: string
  role: string
  status: string
  duration?: string
}

export interface ArtifactItem {
  id: string
  title: string
  type: string
  path?: string
}

export interface RightAuxiliaryBarProps {
  workspace?: string
  isOpen: boolean
  onClose: () => void
  onOpenTerminal?: () => void
  onNavigate?: (destination:'artifacts'|'subagents') => void
  activeSubagents?: SubagentItem[]
  artifacts?: ArtifactItem[]
}

type AuxiliaryTab = 'word' | 'overview' | 'files' | 'changes'
const DEFAULT_WIDTH = 760
const MIN_WIDTH = 420
const STORAGE_KEY = 'nexus_auxiliary_bar_width'

export const RightAuxiliaryBar: React.FC<RightAuxiliaryBarProps> = ({
  workspace = '',
  isOpen,
  onClose,
  onOpenTerminal,
  onNavigate,
  activeSubagents = [],
  artifacts = []
}) => {
  const fileText = useSourceText()
  const t = useGitChangesText()
  const workspaceId = useLayoutStore(state => state.workspaceId) ?? undefined
  const [selection, setSelection] = useState<SourceSelection>()
  useEffect(() => { setSelection(undefined) }, [workspace, workspaceId])
  const [activeTab, setActiveTab] = useState<AuxiliaryTab>(() => {
    try {
      const saved = localStorage.getItem('nexus_auxiliary_active_tab')
      if (saved === 'word' || saved === 'overview' || (saved === 'files' && window.electronAPI?.sourceFiles) ||
        (saved === 'changes' && window.electronAPI?.workspaceGit)) return saved
    } catch {}
    return 'word'
  })

  const handleTabChange = useCallback((tab: AuxiliaryTab) => {
    setActiveTab(tab)
    try {
      localStorage.setItem('nexus_auxiliary_active_tab', tab)
    } catch {}
  }, [])

  /** Word 文档标签:直接弹出「打开 Word 文档」选择框,选定后打开/聚焦工作区文档窗格 */
  const openWordDoc = useCallback(async () => {
    let path: string | null = null
    try {
      path = (await window.desktop?.pickDocxPath?.()) ?? null
    } catch {
      /* 桥不可用(如纯浏览器实例):静默 */
    }
    if (!path) return
    try {
      const { addRecentWordFile } = await import(
        '../components/word/persistence'
      )
      addRecentWordFile(path)
    } catch {
      /* 最近列表失败不阻断打开 */
    }
    const store = useLayoutStore.getState()
    for (const pane of collectAllPanes(store.layout.root)) {
      const tab = pane.tabs.find((t) => t.target.kind === 'word')
      if (tab) {
        store.retargetTab(tab.tabId, { kind: 'word', path })
        store.selectTab(pane.id, tab.tabId)
        store.focusPane(pane.id)
        return
      }
    }
    showSideTool({ kind: 'word', path })
  }, [])

  /** 仅聚焦已打开的文档窗格(不弹框;面板说明区的备用入口) */
  const openOrFocusWordPane = useCallback(() => {
    const store = useLayoutStore.getState()
    for (const pane of collectAllPanes(store.layout.root)) {
      const tab = pane.tabs.find((t) => t.target.kind === 'word')
      if (tab && !pane.hidden) {
        store.selectTab(pane.id, tab.tabId)
        store.focusPane(pane.id)
        return
      }
    }
    showSideTool({ kind: 'word', path: '' })
  }, [])

  // Load persisted width from localStorage or fallback to default
  const [width, setWidth] = useState<number>(() => {    try {
      const saved = localStorage.getItem(STORAGE_KEY)
      if (saved) {
        const val = parseInt(saved, 10)
        if (!isNaN(val) && val >= MIN_WIDTH) return val
      }
    } catch {}
    return DEFAULT_WIDTH
  })

  const [isMaximized, setIsMaximized] = useState<boolean>(false)
  const [isDragging, setIsDragging] = useState<boolean>(false)

  const asideRef = useRef<HTMLElement>(null)
  const dragStartXRef = useRef<number>(0)
  const dragStartWidthRef = useRef<number>(DEFAULT_WIDTH)
  const currentWidthRef = useRef<number>(width)
  const rafIdRef = useRef<number | null>(null)

  useEffect(() => {
    currentWidthRef.current = width
  }, [width])

  useEffect(() => {
    try {
      installScreenTips()
    } catch {
      // ignore
    }
  }, [])

  // High-performance drag handle: direct DOM manipulation + requestAnimationFrame (0 React re-renders during mousemove)
  // 拖宽收尾必须可重入:mouseup 在窗口外释放/窗口失活/组件卸载时都不会送达,
  // 残留的 is-sidebar-resizing 三件套(class+全屏遮罩+pointer-events:none)会让
  // 编辑器整体不可交互(Word 对齐 P0-A2,见 docs/Word对齐-1比1链路对比.md)
  const stopDragRef = useRef<(() => void) | null>(null)
  useEffect(() => () => stopDragRef.current?.(), [])

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()

    setIsDragging(true)
    document.body.classList.add('is-sidebar-resizing')
    ;(window as unknown as { __isSidebarResizing?: boolean }).__isSidebarResizing = true
    window.dispatchEvent(new CustomEvent('sidebar-resize-start'))
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    dragStartXRef.current = e.clientX
    const initialWidth = asideRef.current ? asideRef.current.offsetWidth : currentWidthRef.current
    dragStartWidthRef.current = initialWidth
    currentWidthRef.current = initialWidth

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
      }
      rafIdRef.current = requestAnimationFrame(() => {
        const delta = dragStartXRef.current - moveEvent.clientX
        const maxWidth = Math.max(MIN_WIDTH, window.innerWidth - 320)
        const nextWidth = Math.max(MIN_WIDTH, Math.min(maxWidth, dragStartWidthRef.current + delta))
        currentWidthRef.current = nextWidth
        if (asideRef.current) {
          asideRef.current.style.width = `${nextWidth}px`
        }
      })
    }

    const finishDrag = () => {
      stopDragRef.current = null
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
      setIsDragging(false)
      document.body.classList.remove('is-sidebar-resizing')
      ;(window as unknown as { __isSidebarResizing?: boolean }).__isSidebarResizing = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''

      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', finishDrag)
      window.removeEventListener('blur', finishDrag)

      const finalWidth = currentWidthRef.current
      setWidth(finalWidth)
      window.dispatchEvent(new CustomEvent('sidebar-resize-end', { detail: { width: finalWidth } }))
      try {
        localStorage.setItem(STORAGE_KEY, String(finalWidth))
      } catch {}
    }
    stopDragRef.current = finishDrag

    window.addEventListener('mousemove', handleMouseMove, { passive: true })
    window.addEventListener('mouseup', finishDrag)
    window.addEventListener('blur', finishDrag)
  }, [])

  // Accordion states for overview tab
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    subagents: true,
    artifacts: true
  })

  const toggleSection = (section: string) => {
    setOpenSections((prev) => ({ ...prev, [section]: !prev[section] }))
  }

  useEffect(() => {
    const handleFocus = () => handleTabChange('word')
    const showFiles = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.workspace && detail.workspace !== workspace) return
      if (detail?.workspaceId !== undefined && detail.workspaceId !== workspaceId) return
      if (detail?.tab === 'changes' && window.electronAPI?.workspaceGit) return handleTabChange('changes')
      setSelection(detail?.path ? { workspace, workspaceId, path: detail.path, line: detail.line, directory: !!detail.directory } : undefined)
      handleTabChange('files')
    }
    window.addEventListener('nexus-word-focus', handleFocus)
    window.addEventListener('nexus-source-focus', showFiles)
    return () => {
      window.removeEventListener('nexus-word-focus', handleFocus)
      window.removeEventListener('nexus-source-focus', showFiles)
    }
  }, [handleTabChange, workspace, workspaceId])

  const computedWidth = isMaximized ? '100%' : `${width}px`

  // Keep unsaved drafts mounted when the sidebar is collapsed or another tab is selected.
  const visitedTools = useRef(false)
  if (isOpen && (activeTab === 'files' || activeTab === 'changes')) visitedTools.current = true
  if (!isOpen && !visitedTools.current) return null

  return (
    <>
      {/* Global transparent overlay during drag to prevent any DOM event hijacking */}
      {isDragging && (
        <div
          className="fixed inset-0 z-[9999] cursor-col-resize select-none bg-transparent"
          style={{ pointerEvents: 'auto' }}
        />
      )}

      <aside
        ref={asideRef}
        className="ns-aux relative shrink-0 h-full border-l border-[var(--border-subtle)] flex flex-col z-20"
        data-maximized={isMaximized}
        style={{
          width: computedWidth,
          display: isOpen ? 'flex' : 'none'
        }}
        aria-label={t('Workspace tools')}
      >
        {/* Draggable left border handle: 1:1 对齐左侧边栏，纯透明零色差 */}
        {!isMaximized && (
          <div
            onMouseDown={handleMouseDown}
            className="absolute -left-2 top-0 bottom-0 w-4 cursor-col-resize bg-transparent z-50 select-none"
            title={t('Resize sidebar')}
          />
        )}

        {/* Top Header Controls (1:1 Antigravity Tabs) */}
        <div className="ns-aux-heading h-9 border-b border-[var(--border-subtle)] flex items-center justify-between px-3 shrink-0 bg-[var(--bg-sidebar)]">
          {/* Left Tabs: [Word 文档] & [概览 & 审查] */}
          <div className="ns-aux-tabs flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                handleTabChange('word')
                void openWordDoc()
              }}
              aria-pressed={activeTab==='word'}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-[13px] font-[430] transition-colors ${
                activeTab === 'word'
                  ? 'bg-white text-blue-600 shadow-2xs border border-neutral-200/60'
                  : 'text-neutral-500 hover:text-neutral-800 hover:bg-neutral-100/60'
              }`}
            >
              <FileText className="w-3.5 h-3.5 text-blue-600" />
              <span>{t('Word documents')}</span>
            </button>

            <button
              type="button"
              onClick={() => handleTabChange('overview')}
              aria-pressed={activeTab==='overview'}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-[13px] font-[430] transition-colors ${
                activeTab === 'overview'
                  ? 'bg-white text-neutral-800 shadow-2xs border border-neutral-200/60'
                  : 'text-neutral-500 hover:text-neutral-800 hover:bg-neutral-100/60'
              }`}
            >
              <Bot className="w-3.5 h-3.5" />
              <span>{t('Overview')}</span>
            </button>
            {window.electronAPI?.sourceFiles && <button
              type="button"
              onClick={() => handleTabChange('files')}
              aria-pressed={activeTab === 'files'}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded text-[13px] text-neutral-500 hover:bg-neutral-100/60 aria-pressed:bg-white aria-pressed:text-blue-600"
            >
              <FileCode2 className="w-3.5 h-3.5" />
              <span>{fileText('Files')}</span>
            </button>}
            {window.electronAPI?.workspaceGit && <button
              type="button"
              data-testid="git-changes-tab"
              onClick={() => handleTabChange('changes')}
              aria-pressed={activeTab === 'changes'}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded text-[13px] text-neutral-500 hover:bg-neutral-100/60 aria-pressed:bg-white aria-pressed:text-blue-600"
            >
              <GitCompare className="w-3.5 h-3.5" />
              <span>{t('Changes')}</span>
            </button>}
          </div>

          {/* Right Window Controls: Maximize/Restore & Close */}
          <div className="flex items-center gap-1 text-neutral-400">
            <button
              type="button"
              onClick={() => setIsMaximized(!isMaximized)}
              className="p-1 rounded hover:bg-neutral-200/60 text-neutral-500 hover:text-neutral-800 transition-colors"
              title={isMaximized ? t('Restore sidebar') : t('Maximize sidebar')}
            >
              {isMaximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded hover:bg-neutral-200/60 text-neutral-500 hover:text-red-600 transition-colors"
              title={t('Close sidebar')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {window.electronAPI?.sourceFiles && <SourceFilePanel
          workspace={workspace} workspaceId={workspaceId} active={isOpen && activeTab === 'files'} selection={selection}
        />}
        {window.electronAPI?.workspaceGit && <GitChangesPanel
          workspace={workspace} workspaceId={workspaceId} active={isOpen && activeTab === 'changes'}
        />}

        {/* 🌟 Tab 1: Word 编辑器宿主(阶段三 §6.4:单实例,在工作区窗格)。
            点标签即打开/聚焦文档窗格;此处保留快捷入口与说明。 */}
        <div
          className={`flex-1 flex flex-col items-center justify-center gap-3 text-neutral-400 bg-white ${
            activeTab === 'word' ? '' : 'hidden'
          } ${isDragging ? 'pointer-events-none select-none' : ''}`}
        >
          <FileText className="w-10 h-10 text-neutral-300" />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void openWordDoc()}
              className="px-4 py-1.5 rounded text-[13px] text-white bg-blue-600 hover:bg-blue-500 transition-colors"
            >
              {t('Open a Word document')}
            </button>
            <button
              type="button"
              onClick={openOrFocusWordPane}
              className="px-3 py-1.5 rounded text-[13px] text-neutral-600 border border-neutral-200 hover:bg-neutral-100 transition-colors"
              title={t('Focus the document pane')}
            >
              {t('Focus the document pane')}
            </button>
          </div>
          <div className="text-xs text-neutral-300 max-w-xs text-center">
            {t('You can create a document from the document toolbar.')}
          </div>
        </div>

        {/* 🌟 Tab 2: Antigravity 侧边栏概览 (Subagents, Files Changed, Artifacts, Skills) */}
        <div
          className={`flex-1 overflow-y-auto divide-y divide-neutral-100 py-1 ${
            activeTab === 'overview' ? '' : 'hidden'
          } ${isDragging ? 'pointer-events-none select-none' : ''}`}
        >
          <div className="flex items-center gap-2 px-3 py-3 text-[13px]">
            <FileCode2 size={15}/>
            <span className="truncate font-medium" title={workspace}>{workspace || t('Workspace tools')}</span>
          </div>
          {window.electronAPI?.sourceFiles && <button type="button" className="flex items-center w-full px-3 py-2 gap-2 text-[13px] hover:bg-[var(--ns-hover)]" onClick={()=>handleTabChange('files')}>
            <FileCode2 size={14}/>{fileText('Files')}<ChevronRight className="ml-auto" size={14}/>
          </button>}
          {onNavigate && (['subagents','artifacts'] as const).map(destination=>
            <button type="button" key={destination} className="flex items-center w-full px-3 py-2 gap-2 text-[13px] hover:bg-[var(--ns-hover)]"
              onClick={()=>{onClose();onNavigate(destination)}}>
              {destination==='subagents' ? <Bot size={14}/> : <FileText size={14}/>}
              {destination==='subagents' ? t('Subagents') : t('Artifacts')}
              <ChevronRight className="ml-auto" size={14}/>
            </button>)}
          {/* Section: Subagents */}
          <div className="py-1" hidden={!activeSubagents.length}>
            <button
              type="button"
              onClick={() => toggleSection('subagents')}
              className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-neutral-50 text-neutral-600 transition-colors"
            >
              <div className="flex items-center gap-1.5 text-[13px] font-[430] text-neutral-700">
                {openSections.subagents ? (
                  <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-400" />
                )}
                <span>{t('Subagents')}</span>
                <span className="text-[11px] text-neutral-400 font-normal">
                  {activeSubagents.length}
                </span>
              </div>
            </button>

            {openSections.subagents && (
              <div className="px-3 pb-2 pt-0.5 space-y-1.5">
                {activeSubagents.map((agent) => (
                  <div
                    key={agent.id}
                    className="p-2 rounded-lg bg-neutral-50/80 border border-neutral-200/60 text-xs"
                  >
                    <div className="flex items-center justify-between mb-0.5">
                      <span className="font-medium text-neutral-800 truncate">{agent.name}</span>
                      <span className="flex items-center gap-1 text-[10px] text-emerald-600 font-medium shrink-0">
                        <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                        {agent.status}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-neutral-400">
                      <span>{agent.role}</span>
                      {agent.duration && (
                        <span className="flex items-center gap-0.5">
                          <Clock className="w-2.5 h-2.5" />
                          {agent.duration}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {window.electronAPI?.workspaceGit && <button
            type="button" data-testid="git-overview-link"
            onClick={() => handleTabChange('changes')}
            className="flex w-full items-center gap-2 px-3 py-2 text-[13px] hover:bg-neutral-100/60"
          >
            <GitCompare className="w-3.5 h-3.5" />
            <span>{t('View Git changes')}</span>
            <ChevronRight className="ml-auto w-3.5 h-3.5" />
          </button>}

          {/* Section: Artifacts */}
          <div className="py-1" hidden={!artifacts.length}>
            <button
              type="button"
              onClick={() => toggleSection('artifacts')}
              className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-neutral-50 text-neutral-600 transition-colors"
            >
              <div className="flex items-center gap-1.5 text-[13px] font-[430] text-neutral-700">
                {openSections.artifacts ? (
                  <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-400" />
                )}
                <span>{t('Artifacts')}</span>
                <span className="text-[11px] text-neutral-400 font-normal">
                  {artifacts.length}
                </span>
              </div>
            </button>

            {openSections.artifacts && (
              <div className="px-3 pb-2 pt-1 space-y-1">
                {artifacts.map((art) => (
                  <div
                    key={art.id}
                    onClick={() => handleTabChange('word')}
                    className="flex items-center justify-between py-1 px-2 rounded-md hover:bg-neutral-100/70 text-xs text-neutral-700 cursor-pointer group"
                    title={t('Open a Word document')}
                  >
                    <div className="flex items-center gap-2 truncate">
                      <FileText className="w-3.5 h-3.5 text-neutral-400 group-hover:text-blue-600 transition-colors shrink-0" />
                      <span className="truncate font-medium">{art.title}</span>
                    </div>
                    <ExternalLink className="w-3 h-3 text-neutral-300 opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Section: Terminals */}
          <div className="py-1">
            <button
              type="button"
              onClick={()=>{onClose();onOpenTerminal?.()}}
              className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-neutral-50 text-neutral-600 transition-colors"
            >
              <div className="flex items-center gap-1.5 text-[13px] font-[430] text-neutral-700">
                <TerminalIcon className="w-3.5 h-3.5 text-neutral-400" />
                <span>{t('Open terminal')}</span>
              </div>
              <ChevronRight size={14}/>
            </button>
          </div>
        </div>
      </aside>
    </>
  )
}

export default RightAuxiliaryBar
