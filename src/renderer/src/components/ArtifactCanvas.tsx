import React, { useState, useMemo, useRef, useEffect } from 'react'
import {
  X,
  Code,
  Eye,
  Copy,
  Check,
  Download,
  Maximize2,
  Minimize2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Atom,
  Globe,
  Palette,
  FileText,
  FileDown,
  Sparkles,
  Upload,
  Save,
  AlertTriangle,
  Pen
} from 'lucide-react'
import { useArtifactStore } from '../stores/artifactStore'
import { MarkdownRenderer } from './MarkdownRenderer'
import { useI18n } from '../i18n'

export const ArtifactCanvas: React.FC = () => {
  const { t } = useI18n()
  const {
    artifacts,
    activeArtifactId,
    isOpen,
    viewMode,
    width,
    closeArtifact,
    setViewMode,
    setWidth,
    setVersion,
    saveArtifactEdit
  } = useArtifactStore()

  const [copied, setCopied] = useState(false)
  const [publishState, setPublishState] = useState<'idle' | 'ok' | 'fail'>('idle')
  const [publishError, setPublishError] = useState<string | null>(null)
  // 编辑草稿（自动保存到 localStorage，不产生正式版本；null = 无草稿）
  const [draft, setDraft] = useState<string | null>(null)
  const [savedTick, setSavedTick] = useState(false)
  const [sandboxError, setSandboxError] = useState<string | null>(null)
  const activeIdentifier = activeArtifactId
  const activeVersionIndex = activeArtifactId ? (artifacts[activeArtifactId]?.activeVersionIndex ?? 0) : 0
  const [isMaximized, setIsMaximized] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [showExportMenu, setShowExportMenu] = useState(false)
  const asideRef = useRef<HTMLElement>(null)
  const isResizingRef = useRef(false)
  const rafIdRef = useRef<number | null>(null)
  const currentWidthRef = useRef<number>(width)

  useEffect(() => {
    currentWidthRef.current = width
  }, [width])

  const activeArtifact = activeArtifactId ? artifacts[activeArtifactId] : null

  const content = useMemo(() => {
    if (!activeArtifact) return ''
    const idx = activeArtifact.activeVersionIndex ?? 0
    return activeArtifact.versions[idx] || ''
  }, [activeArtifact])

  const totalVersions = activeArtifact?.versions?.length || 1
  const currentVersionNum = (activeArtifact?.activeVersionIndex ?? 0) + 1

  // ===== 版本下拉：列出全部版本+时间，点击经 handleSwitchVersion（自带脏草稿确认）=====
  const [versionMenuOpen, setVersionMenuOpen] = useState(false)
  const versionMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!versionMenuOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setVersionMenuOpen(false)
    }
    const onMouse = (e: MouseEvent) => {
      if (versionMenuRef.current && !versionMenuRef.current.contains(e.target as Node)) {
        setVersionMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onMouse)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onMouse)
    }
  }, [versionMenuOpen])

  const formatVersionTime = (ts: number) => {
    const d = new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  // ===== 源码编辑：草稿持久化 / 防抖预览 / 保存与保护 =====
  const draftStorageKey = (id: string) => `nexus-artifact-draft:${id}`
  const [debouncedDraft, setDebouncedDraft] = useState<string | null>(null)

  // 防抖预览：markdown/iframe 重渲染按 300ms 合并
  useEffect(() => {
    if (draft === null) {
      setDebouncedDraft(null)
      return
    }
    const timer = setTimeout(() => setDebouncedDraft(draft), 300)
    return () => clearTimeout(timer)
  }, [draft])

  // 切换 artifact 时恢复持久化草稿（base 版本一致才恢复；保存/放弃时已清 storage）
  useEffect(() => {
    setDraft(null)
    setSandboxError(null)
    setVersionMenuOpen(false)
    if (!activeIdentifier) return
    try {
      const raw = localStorage.getItem(draftStorageKey(activeIdentifier))
      if (!raw) return
      const box = JSON.parse(raw) as { base: number; content: string }
      if (box.base === activeVersionIndex && typeof box.content === 'string') {
        setDraft(box.content)
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIdentifier])

  // 草稿自动持久化（关闭窗口/切走 artifact 不丢）
  useEffect(() => {
    if (!activeIdentifier) return
    try {
      if (draft === null) localStorage.removeItem(draftStorageKey(activeIdentifier))
      else
        localStorage.setItem(
          draftStorageKey(activeIdentifier),
          JSON.stringify({ base: activeVersionIndex, content: draft })
        )
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, activeIdentifier])

  // 关闭/刷新保护：不用 beforeunload（Electron 下会静默阻止窗口关闭且无对话框），
  // 草稿每次输入已持久化 localStorage，重启/崩溃后自动恢复，数据不丢

  // React 沙箱错误回传 → 错误条
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { source?: string; message?: string } | null
      if (d && d.source === 'nexus-react-sandbox' && d.message) {
        setSandboxError(String(d.message).slice(0, 400))
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  // 预览内容变化即清除上一轮错误
  useEffect(() => {
    setSandboxError(null)
  }, [debouncedDraft, activeIdentifier])

  const isDirty = draft !== null && draft !== (activeArtifact?.versions[activeArtifact?.activeVersionIndex ?? 0] ?? '')

  const discardDraft = () => {
    setDraft(null)
    if (activeIdentifier) {
      try {
        localStorage.removeItem(draftStorageKey(activeIdentifier))
      } catch {}
    }
  }

  const handleSaveEdit = () => {
    if (!activeArtifact || draft === null) return
    const changed = saveArtifactEdit(activeArtifact.identifier, draft)
    // 无论追加版本还是内容一致，写回后编辑基与 store 对齐，草稿即清
    discardDraft()
    if (changed) {
      setSavedTick(true)
      setTimeout(() => setSavedTick(false), 1500)
    }
  }

  // Ctrl+S / Cmd+S 保存
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && draft !== null) {
        e.preventDefault()
        handleSaveEdit()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, activeIdentifier])

  // 切版本 = 改变编辑基：脏草稿需确认
  const handleSwitchVersion = (targetIdx: number) => {
    if (!activeArtifact) return
    if (isDirty && !window.confirm(t.confirmDiscardDraft)) return
    discardDraft()
    setVersion(activeArtifact.identifier, targetIdx)
  }
  // ===== 源码编辑区结束 =====

  // 复制代码
  const handleCopy = async () => {
    if (!content) return
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(content)
      } else {
        const ta = document.createElement('textarea')
        ta.value = content
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy artifact content:', err)
    }
  }

  // 下载保存到本地
  const handleDownload = () => {
    if (!content || !activeArtifact) return
    const getExt = () => {
      switch (activeArtifact.type) {
        case 'application/vnd.ant.react':
          return 'tsx'
        case 'text/html':
          return 'html'
        case 'image/svg+xml':
          return 'svg'
        case 'text/markdown':
          return 'md'
        default:
          return activeArtifact.language || 'txt'
      }
    }
    const filename = `${activeArtifact.identifier || 'artifact'}.${getExt()}`
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    setShowExportMenu(false)
  }

  // 发布流（P1）：选市场目录 → 主进程写 pack 目录 + upsert marketplace.json
  const handlePublish = async () => {
    if (!activeArtifact || !content) return
    const dir = await window.electronAPI?.pickFolder?.()
    if (!dir) return
    const r = await window.electronAPI?.artifactsMarket?.publish({
      marketplaceDir: dir,
      pack: {
        // 包名规则 ^[a-z0-9][a-z0-9._-]{0,127}$：标识符小写、非法段折叠为 '-'、截断后再去尾符
        name:
          activeArtifact.identifier
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '-')
            .replace(/^[^a-z0-9]+/, '')
            .slice(0, 128)
            .replace(/[-.]+$/, '') || 'artifact-pack',
        version: '0.1.0',
        artifacts: [
          {
            identifier: activeArtifact.identifier,
            title: activeArtifact.title,
            type: activeArtifact.type,
            language: activeArtifact.language,
            content
          }
        ]
      }
    })
    if (r?.ok) {
      setPublishState('ok')
    } else {
      setPublishState('fail')
      setPublishError(r?.error ?? null)
    }
    setTimeout(() => setPublishState('idle'), 2500)
  }

  // 文档划词提问气泡状态
  const [selectionBubble, setSelectionBubble] = useState<{
    text: string
    x: number
    y: number
    visible: boolean
  } | null>(null)
  const markdownContainerRef = useRef<HTMLDivElement>(null)

  // 极速流畅拖动调宽 (Pointer Capture + rAF + 物理触感反馈)
  const handlePointerDownResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    isResizingRef.current = true
    setIsDragging(true)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {}
  }

  const handlePointerMoveResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isResizingRef.current) return
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
    }
    const clientX = e.clientX
    rafIdRef.current = requestAnimationFrame(() => {
      const rawWidth = window.innerWidth - clientX
      const minW = 320
      const maxW = Math.max(380, Math.floor(window.innerWidth * 0.85))
      const clamped = Math.min(Math.max(rawWidth, minW), maxW)
      currentWidthRef.current = clamped
      if (asideRef.current) {
        asideRef.current.style.width = `${clamped}px`
      }
    })
  }

  const finishPointerDrag = (e?: React.PointerEvent<HTMLDivElement>) => {
    if (!isResizingRef.current) return
    isResizingRef.current = false
    setIsDragging(false)
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    if (e) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {}
    }
    setWidth(currentWidthRef.current)
  }

  const handleDoubleClickReset = () => {
    const defaultW = Math.min(760, Math.max(520, Math.floor(window.innerWidth * 0.5)))
    currentWidthRef.current = defaultW
    if (asideRef.current) {
      asideRef.current.style.width = `${defaultW}px`
    }
    setWidth(defaultW)
  }

  // 划选文本交互处理
  const handleTextSelection = () => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !markdownContainerRef.current) {
      setSelectionBubble(null)
      return
    }

    const text = sel.toString().trim()
    if (!text || text.length < 2) {
      setSelectionBubble(null)
      return
    }

    const range = sel.getRangeAt(0)
    if (!markdownContainerRef.current.contains(range.commonAncestorContainer)) {
      setSelectionBubble(null)
      return
    }

    const rect = range.getBoundingClientRect()
    const containerRect = markdownContainerRef.current.getBoundingClientRect()

    setSelectionBubble({
      text,
      x: rect.left + rect.width / 2 - containerRect.left,
      y: rect.top - containerRect.top - 8,
      visible: true
    })
  }

  const handleAskClaudeSelectedText = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!selectionBubble?.text) return
    const textToAsk = `针对文档中的选中文本：“${selectionBubble.text.slice(0, 150)}${selectionBubble.text.length > 150 ? '...' : ''}”：`
    window.dispatchEvent(
      new CustomEvent('nexus-composer-prefill', {
        detail: { text: textToAsk }
      })
    )
    setSelectionBubble(null)
    window.getSelection()?.removeAllRanges()
  }

  const handleCopySelectedText = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!selectionBubble?.text) return
    navigator.clipboard?.writeText(selectionBubble.text)
    setSelectionBubble(null)
  }

  // 生成 React 沙箱 HTML
  const buildReactSandboxHtml = (code: string) => {
    const namedFuncMatch = code.match(/export\s+default\s+function\s+([a-zA-Z0-9_$]+)/)
    const exportName = namedFuncMatch ? namedFuncMatch[1] : ''

    let cleanCode = code
      .replace(/import\s+.*?from\s+['"].*?['"];?/g, '')
      .replace(/export\s+default\s+function/g, 'function')
      .replace(/export\s+default\s+[a-zA-Z0-9_$]+;?/g, '')
      .replace(/export\s+{[^}]*};?/g, '')

    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="https://unpkg.com/react@18/umd/react.development.js" crossorigin></script>
  <script src="https://unpkg.com/react-dom@18/umd/react-dom.development.js" crossorigin></script>
  <script src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
  <script src="https://unpkg.com/lucide@latest"></script>
  <style>
    body {
      margin: 0;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: #faf8f5;
      color: #141413;
      -webkit-font-smoothing: antialiased;
    }
    @media (prefers-color-scheme: dark) {
      body {
        background: #151411;
        color: #f5f3ee;
      }
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    // 编辑态错误反馈：编译/运行异常回传宿主画布显示错误条
    window.onerror = function (msg) {
      try { parent.postMessage({ source: 'nexus-react-sandbox', message: String(msg) }, '*'); } catch (e) {}
      return false;
    };
  </script>
  <script type="text/babel">
    window.lucideIcons = window.lucide || {};
    ${cleanCode}

    try {
      const Comp = typeof ${exportName || 'App'} !== 'undefined'
        ? ${exportName || 'App'}
        : typeof Pomodoro !== 'undefined'
        ? Pomodoro
        : null;

      if (Comp) {
        const root = ReactDOM.createRoot(document.getElementById('root'));
        root.render(React.createElement(Comp));
      } else {
        document.getElementById('root').innerHTML = '<div style="color:#b45309;padding:16px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;font-size:13px;">' +
          '未检测到导出组件。建议在组件定义前添加 <code>export default function App() { ... }</code>' +
          '</div>';
      }
    } catch (err) {
      try { parent.postMessage({ source: 'nexus-react-sandbox', message: String(err && err.message || err) }, '*'); } catch (e) {}
      document.getElementById('root').innerHTML = '<div style="color:#b91c1c;padding:16px;background:#fef2f2;border:1px solid #f87171;border-radius:10px;font-family:monospace;font-size:12.5px;line-height:1.5;">' +
        '<strong>代码解析异常:</strong><br/>' + err.message + '</div>';
    }
  </script>
</body>
</html>`
  }

  if (!isOpen || !activeArtifact) return null

  const isMarkdownDoc = activeArtifact.type === 'text/markdown'
  const isInteractiveCode =
    activeArtifact.type === 'application/vnd.ant.react' ||
    activeArtifact.type === 'text/html' ||
    activeArtifact.type === 'image/svg+xml'
  // 编辑态派生：可分栏预览的类型 + 防抖后的预览内容
  const canPreview = isMarkdownDoc || isInteractiveCode
  const previewContent = debouncedDraft ?? content

  return (
    <>
      {/* 全屏阻断层：拖拽时遮蔽所有 iframe 与子元素，防止光标脱失 */}
      {isDragging && (
        <div
          className="fixed inset-0 z-[9999] cursor-col-resize select-none bg-transparent"
          style={{ pointerEvents: 'auto' }}
        />
      )}
      <aside
        ref={asideRef}
        style={{ width: isMaximized ? '100%' : `${width}px` }}
        className={
          isMaximized
            ? 'fixed inset-0 z-50 flex flex-col bg-white dark:bg-[#141413] select-none font-sans'
            : `relative h-full flex flex-col bg-white dark:bg-[#141413] border-l border-[#ece7dd] dark:border-[#2a261e] shadow-none shrink-0 ${
                isDragging ? '' : 'transition-[width] duration-150'
              } select-none font-sans`
        }
      >
        {/* 宽度拖动把手: 1:1 对齐左侧栏，零色差纯透明，绝无任何彩色高亮或胶囊把手 */}
        {!isMaximized && (
          <div
            role="separator"
            aria-orientation="vertical"
            data-testid="artifact-resize-handle"
            onPointerDown={handlePointerDownResize}
            onPointerMove={handlePointerMoveResize}
            onPointerUp={finishPointerDrag}
            onPointerCancel={finishPointerDrag}
            onLostPointerCapture={finishPointerDrag}
            onDoubleClick={handleDoubleClickReset}
            className="absolute -left-2 top-0 bottom-0 w-4 cursor-col-resize bg-transparent z-50 select-none"
            title="拖动调整宽度，双击恢复默认"
          />
        )}

        {/* 顶部 Header: 1:1 对齐 Claude 的 Artifacts 顶栏 */}
        <div
          className="h-12 px-4 flex items-center justify-between border-b border-[#ece7dd] dark:border-[#2a261e] shrink-0 bg-white dark:bg-[#141413]"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          {/* 左侧：类型图标 + 标题 + 多版本切换 */}
          <div
            className="flex items-center gap-2.5 min-w-0 pr-2"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            {activeArtifact.type === 'application/vnd.ant.react' ? (
              <Atom className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" />
            ) : activeArtifact.type === 'text/html' ? (
              <Globe className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            ) : activeArtifact.type === 'image/svg+xml' ? (
              <Palette className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0" />
            ) : activeArtifact.type === 'text/markdown' ? (
              <FileText className="w-4 h-4 text-[#2563eb] dark:text-[#60a5fa] shrink-0" />
            ) : (
              <Code className="w-4 h-4 text-neutral-600 dark:text-neutral-400 shrink-0" />
            )}

            <div className="flex items-center gap-1 min-w-0">
              <span className="font-semibold text-sm text-[#141413] dark:text-[#f4f2ec] truncate">
                {activeArtifact.title}
              </span>
            </div>

            {/* 版本切换指示器 + 版本下拉 */}
            {totalVersions > 1 && (
              <div
                ref={versionMenuRef}
                className="relative flex items-center gap-1 ml-1 px-1.5 py-0.5 rounded-md bg-neutral-100 dark:bg-neutral-800 text-[11px] font-mono text-neutral-600 dark:text-neutral-300"
                style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              >
                <button
                  type="button"
                  disabled={currentVersionNum <= 1}
                  onClick={() => handleSwitchVersion(currentVersionNum - 2)}
                  className="hover:text-black dark:hover:text-white disabled:opacity-30 cursor-pointer"
                  title={t.previousVersion}
                >
                  <ChevronLeft className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  data-testid="version-dropdown-trigger"
                  onClick={() => setVersionMenuOpen((v) => !v)}
                  className="flex items-center gap-0.5 hover:text-black dark:hover:text-white cursor-pointer"
                  title={t.versionLabel}
                >
                  <span>{t.versionDisplay(currentVersionNum, totalVersions)}</span>
                  <ChevronDown className="w-3 h-3 opacity-60" />
                </button>
                <button
                  type="button"
                  disabled={currentVersionNum >= totalVersions}
                  onClick={() => handleSwitchVersion(currentVersionNum)}
                  className="hover:text-black dark:hover:text-white disabled:opacity-30 cursor-pointer"
                  title={t.nextVersion}
                >
                  <ChevronRight className="w-3 h-3" />
                </button>

                {versionMenuOpen && (
                  <div
                    data-testid="version-menu"
                    className="absolute top-full left-0 mt-1.5 min-w-[190px] max-h-64 overflow-y-auto rounded-xl border border-[#e5dfd5] dark:border-[#2d2922] bg-white dark:bg-[#1f1d19] shadow-xl py-1 z-[60]"
                  >
                    {activeArtifact.versions.map((_, i) => {
                      const ts = activeArtifact.versionTimestamps?.[i]
                      const isCurrent = i === (activeArtifact.activeVersionIndex ?? 0)
                      return (
                        <button
                          key={i}
                          type="button"
                          data-testid={`version-item-${i + 1}`}
                          onClick={() => {
                            setVersionMenuOpen(false)
                            handleSwitchVersion(i)
                          }}
                          className={`w-full text-left px-3 py-1.5 text-[11px] font-mono flex items-center gap-2 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors cursor-pointer ${
                            isCurrent
                              ? 'text-[#c96442] dark:text-[#d97757]'
                              : 'text-neutral-600 dark:text-neutral-300'
                          }`}
                        >
                          <span className="w-16 shrink-0">
                            {t.versionLabel} {i + 1}
                          </span>
                          <span className="text-neutral-400 dark:text-neutral-500 truncate">
                            {ts ? formatVersionTime(ts) : ''}
                          </span>
                          {isCurrent && <Check className="w-3 h-3 ml-auto shrink-0" />}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 右侧动作群：模式切换 + 1:1 黑底 [⤓ 导出] 胶囊按钮 + 缩放 + 关闭 + Windows 避让区 */}
          <div
            className="flex items-center gap-2 shrink-0"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            {/* 编辑入口：一键进入源码编辑（代码模式） */}
            {viewMode !== 'code' && (
              <button
                type="button"
                onClick={() => setViewMode('code')}
                data-testid="artifact-edit-entry"
                aria-label={t.editArtifact}
                title={t.editArtifact}
                className="flex items-center gap-1 px-2 py-1 rounded-lg text-neutral-500 hover:text-neutral-800 dark:hover:text-white hover:bg-neutral-200/50 dark:hover:bg-neutral-800 transition-colors cursor-pointer text-xs font-medium"
              >
                <Pen className="w-3.5 h-3.5" />
                <span>{t.editArtifact}</span>
              </button>
            )}

            {/* 交互/代码双模切换胶囊 (对于 Markdown 也支持 预览/源码 切换) */}
            <div
              className="flex items-center p-0.5 rounded-lg bg-neutral-200/60 dark:bg-neutral-800 text-xs font-medium mr-1"
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            >
              <button
                type="button"
                onClick={() => setViewMode('preview')}
                className={`flex items-center gap-1 px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                  viewMode === 'preview'
                    ? 'bg-white dark:bg-neutral-700 text-[#141413] dark:text-white shadow-2xs font-semibold'
                    : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                <span>{t.preview}</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('code')}
                className={`flex items-center gap-1 px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                  viewMode === 'code'
                    ? 'bg-white dark:bg-neutral-700 text-[#141413] dark:text-white shadow-2xs font-semibold'
                    : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
                }`}
              >
                <Code className="w-3.5 h-3.5" />
                <span>{t.code}</span>
              </button>
            </div>

            {/* 1:1 对齐 Claude 的黑色药丸 [⤓ 导出] 按钮 */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowExportMenu(!showExportMenu)}
                className="px-3.5 py-1.5 rounded-full bg-[#141413] hover:bg-[#2b2a26] text-white text-xs font-medium flex items-center gap-1.5 shadow-xs cursor-pointer transition-colors"
                title={t.export}
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t.export}</span>
              </button>

              {/* 导出下拉菜单 */}
              {showExportMenu && (
                <div
                  className="absolute right-0 top-full mt-1.5 w-44 rounded-xl bg-white dark:bg-[#1e1c18] border border-[#e5dfd5] dark:border-[#332f28] shadow-xl py-1 z-50 text-xs font-sans animate-in fade-in zoom-in-95 duration-100"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    onClick={handleDownload}
                    className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-[#f5f0e6] dark:hover:bg-[#29261f] text-[#141413] dark:text-[#f4f2ed] cursor-pointer"
                  >
                    <FileDown className="w-4 h-4 text-neutral-500" />
                    <span>{t.downloadFile}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleCopy()
                      setShowExportMenu(false)
                    }}
                    className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-[#f5f0e6] dark:hover:bg-[#29261f] text-[#141413] dark:text-[#f4f2ed] cursor-pointer"
                  >
                    {copied ? (
                      <Check className="w-4 h-4 text-emerald-600" />
                    ) : (
                      <Copy className="w-4 h-4 text-neutral-500" />
                    )}
                    <span>{copied ? t.copiedToClipboard : t.copyContent}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePublish()}
                    title={publishState === 'ok' ? t.publishOk : (publishError ?? t.publishToMarket)}
                    className={`w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-[#f5f0e6] dark:hover:bg-[#29261f] cursor-pointer ${
                      publishState === 'fail' ? 'text-red-600' : 'text-[#141413] dark:text-[#f4f2ed]'
                    }`}
                  >
                    {publishState === 'ok' ? (
                      <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : (
                      <Upload className="w-4 h-4 text-neutral-500 shrink-0" />
                    )}
                    <span className="truncate">
                      {publishState === 'fail' ? t.publishFail : t.publishToMarket}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {/* 全屏/窗口化切换 */}
            <button
              type="button"
              onClick={() => setIsMaximized(!isMaximized)}
              className="p-1.5 text-neutral-500 hover:text-neutral-800 dark:hover:text-white rounded-lg hover:bg-neutral-200/50 dark:hover:bg-neutral-800 transition-colors hidden sm:block cursor-pointer"
              title={isMaximized ? t.restore : t.maximize}
            >
              {isMaximized ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>

            {/* 关闭画板 */}
            <button
              type="button"
              onClick={closeArtifact}
              className="p-1.5 text-neutral-500 hover:text-neutral-800 dark:hover:text-white rounded-lg hover:bg-neutral-200/50 dark:hover:bg-neutral-800 transition-colors ml-0.5 cursor-pointer"
              title={t.closeCanvas}
            >
              <X className="w-4 h-4" />
            </button>

            {/* 留出 Windows 标题栏原生按钮避让区 */}
            <div
              className="w-32 shrink-0 pointer-events-none"
              style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
            />
          </div>
        </div>

        {/* 主画布内容区：纯白背景 */}
        <div
          className="flex-1 overflow-hidden relative bg-white dark:bg-[#141413]"
          onClick={() => setShowExportMenu(false)}
        >
          {viewMode === 'preview' ? (
            isMarkdownDoc ? (
              /* 1:1 对齐 Claude Docs: 全白通栏背景 + 优美大气的正规文档边距（无卡片双层边距与多余边框） */
              <div
                ref={markdownContainerRef}
                onMouseUp={handleTextSelection}
                className="w-full h-full overflow-y-auto bg-white dark:bg-[#141413] relative select-text"
              >
                {/* 划选文字时的 Claude 风格浮动气泡 */}
                {selectionBubble?.visible && (
                  <div
                    className="absolute z-50 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#1c1917] text-white shadow-xl border border-neutral-700/50 text-xs font-sans animate-in fade-in zoom-in-95 duration-100 select-none"
                    style={{
                      left: `${Math.max(16, selectionBubble.x - 70)}px`,
                      top: `${Math.max(8, selectionBubble.y - 36)}px`
                    }}
                  >
                    <button
                      type="button"
                      onClick={handleAskClaudeSelectedText}
                      className="flex items-center gap-1.5 hover:text-[#d97757] transition-colors cursor-pointer font-medium"
                      title={t.askClaude}
                    >
                      <Sparkles className="w-3.5 h-3.5 text-[#d97757]" />
                      <span>{t.askClaude}</span>
                    </button>
                    <span className="w-px h-3 bg-neutral-700" />
                    <button
                      type="button"
                      onClick={handleCopySelectedText}
                      className="hover:text-neutral-300 transition-colors cursor-pointer text-neutral-400 p-0.5"
                      title={t.copySelectedText}
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                <div className="max-w-[768px] mx-auto px-8 sm:px-14 py-10 sm:py-12 min-h-full">
                  <div className="font-sans text-[#0b0b0b] dark:text-[#f4f2ee]">
                    <MarkdownRenderer content={content} />
                  </div>
                </div>
              </div>
            ) : isInteractiveCode ? (
              /* React / HTML / SVG 交互沙箱 */
              <div className="w-full h-full flex flex-col">
                {activeArtifact.type === 'application/vnd.ant.react' ? (
                  <iframe
                    title="React Sandbox"
                    sandbox="allow-scripts allow-modals allow-same-origin"
                    srcDoc={buildReactSandboxHtml(content)}
                    style={{ pointerEvents: isDragging ? 'none' : 'auto' }}
                    className="w-full h-full border-none bg-white dark:bg-[#1a1814]"
                  />
                ) : activeArtifact.type === 'text/html' ? (
                  <iframe
                    title="HTML Sandbox"
                    sandbox="allow-scripts allow-modals allow-same-origin"
                    srcDoc={content}
                    style={{ pointerEvents: isDragging ? 'none' : 'auto' }}
                    className="w-full h-full border-none bg-white dark:bg-[#1a1814]"
                  />
                ) : activeArtifact.type === 'image/svg+xml' ? (
                  <div
                    className="w-full h-full flex items-center justify-center p-8 overflow-auto bg-white dark:bg-[#1a1814]"
                    dangerouslySetInnerHTML={{ __html: content }}
                  />
                ) : null}
              </div>
            ) : (
              /* 普通文本代码预览 */
              <div className="w-full h-full overflow-auto p-4 font-mono text-[13px] leading-relaxed select-text bg-[#f5f2ec] dark:bg-[#141310] text-[#1c1a17] dark:text-[#eae6de]">
                <pre className="whitespace-pre-wrap break-all font-mono">
                  <code>{content}</code>
                </pre>
              </div>
            )
          ) : (
            /* 代码源码编辑视图（统一编辑外壳：textarea + 分类型预览） */
            <div className="w-full h-full flex flex-col min-h-0 bg-white dark:bg-[#151412]">
              {/* 编辑工具条 */}
              <div className="flex items-center gap-2 px-3 py-1.5 border-b border-[#e5dfd5] dark:border-[#26221c] shrink-0 text-xs text-[#6f6e6c] dark:text-[#9e9b94]">
                {activeArtifact.isStreaming ? (
                  <span className="animate-pulse">{t.generatingStreaming}</span>
                ) : isDirty ? (
                  <>
                    <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" />
                    <span className="truncate">{t.unsavedDraft}</span>
                  </>
                ) : savedTick ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                ) : (
                  <span className="truncate opacity-80">{t.editHint}</span>
                )}
                <div className="flex-1" />
                <button
                  type="button"
                  onClick={handleSaveEdit}
                  disabled={draft === null || activeArtifact.isStreaming}
                  title={`${t.saveArtifact} (Ctrl+S)`}
                  className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#141413] dark:bg-[#d97757] text-white dark:text-[#141413] disabled:opacity-40 hover:opacity-90 text-xs font-medium cursor-pointer shrink-0"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{savedTick ? t.savedArtifact : t.saveArtifact}</span>
                </button>
              </div>

              {sandboxError && (
                <div className="px-3 py-1.5 bg-red-50 dark:bg-red-950/40 border-b border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 font-mono text-[11px] whitespace-pre-wrap max-h-24 overflow-auto shrink-0 select-text">
                  <span className="inline-flex items-center gap-1 font-semibold">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    {t.sandboxErrorTitle}
                  </span>
                  <div className="mt-0.5">{sandboxError}</div>
                </div>
              )}

              <div className={`flex flex-1 min-h-0 ${canPreview && width >= 640 ? 'flex-row' : canPreview ? 'flex-col' : ''}`}>
                <textarea
                  value={draft ?? content}
                  onChange={(e) => setDraft(e.target.value)}
                  disabled={activeArtifact.isStreaming}
                  data-testid="artifact-source-editor"
                  spellCheck={false}
                  aria-label={t.code}
                  className={`flex-1 min-h-0 min-w-0 w-full p-4 font-mono text-[13px] leading-relaxed resize-none focus:outline-none bg-transparent text-[#141413] dark:text-[#f4f2ee] select-text ${
                    canPreview && width >= 640 ? 'border-r border-[#e5dfd5] dark:border-[#26221c]' : ''
                  }`}
                />
                {canPreview && (
                  <div className="flex-1 min-h-0 min-w-0 overflow-auto bg-white dark:bg-[#151412]">
                    {activeArtifact.type === 'text/markdown' ? (
                      <div className="max-w-[768px] mx-auto px-6 py-6 font-sans text-[#0b0b0b] dark:text-[#f5f3ee]">
                        <MarkdownRenderer content={previewContent} />
                      </div>
                    ) : activeArtifact.type === 'application/vnd.ant.react' ? (
                      <iframe
                        title="React Sandbox"
                        sandbox="allow-scripts allow-modals allow-same-origin"
                        srcDoc={buildReactSandboxHtml(previewContent)}
                        className="w-full h-full border-none"
                      />
                    ) : activeArtifact.type === 'text/html' ? (
                      <iframe
                        title="HTML Sandbox"
                        sandbox="allow-scripts allow-modals allow-same-origin"
                        srcDoc={previewContent}
                        className="w-full h-full border-none"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center p-8 overflow-auto" dangerouslySetInnerHTML={{ __html: previewContent }} />
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
export default ArtifactCanvas
