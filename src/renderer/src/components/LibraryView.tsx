import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  FileType,
  Folder,
  FolderOpen,
  FolderPlus,
  Library as LibraryIcon,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import { MarkdownRenderer } from './MarkdownRenderer'
const Reader = React.lazy(() => import('./paperReader/Reader'))
import {
  decodeLibraryApiError,
  isLibraryTextExt,
  type LibraryEntry,
  type LibraryNewFileKind
} from '@shared/library'
import { hasUnsavedWordChanges, closeWordOwner } from '../workspace/wordHost'
import { addRecentWordFile } from './word/persistence'
import { useDesktopText } from '../i18n/desktop'

/**
 * 资料库全幅主视图(侧栏「资料库」入口):
 * 左侧文件夹树(懒加载)+ 右侧当前文件夹列表;双击打开——
 * - markdown/文本 → 应用内编辑器(textarea + md 预览 + Ctrl+S 保存,乐观并发);
 * - word(.docx) → 嵌入全局单例 Word 编辑器(wordHost,同 WordWorkbenchView 语义);
 * - 带 paper:v1 的 PDF → 独立阅读工作台，仅交由主进程授权和读取。
 * - 其他类型及旧版 preload → 存放 + 在文件管理器中显示。
 * 增删改查:新建文件夹/Word/Markdown/文本、导入、重命名(inline)、移动到…、删除(回收站)。
 * 文案与 WordWorkbenchView/ScheduledTasksView 一致使用中文。
 */

interface LibraryViewProps {
  onBackToChat: () => void
}

interface TextDocState {
  path: string
  name: string
  draft: string
  saved: string
  updatedAt: string
  bytes: number
}

interface WordDocState {
  path: string
  name: string
  abs: string
}

interface InfoDocState extends LibraryEntry {}

const DEFAULT_NAMES: Record<LibraryNewFileKind, string> = {
  word: '未命名文档.docx',
  markdown: '未命名文档.md',
  text: '未命名文本.txt'
}

function parentDir(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx < 0 ? '' : relPath.slice(0, idx)
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return iso
  }
}

function EntryIcon({ entry, className = 'w-4 h-4' }: { entry: LibraryEntry; className?: string }) {
  if (entry.kind === 'folder') return <Folder className={`${className} text-amber-500`} />
  if (entry.ext === 'docx') return <FileType className={`${className} text-blue-500`} />
  if (entry.ext === 'md' || entry.ext === 'markdown') return <FileText className={`${className} text-emerald-500`} />
  return <FileText className={`${className} text-neutral-400`} />
}

// ---- 文件夹树(nav 导航 / pick 移动目标选择 两种模式共用) ----

interface TreeHandlers {
  expanded: Set<string>
  listings: Record<string, LibraryEntry[]>
  currentDir: string
  pickTarget: string | null
  onToggle: (path: string) => void
  onSelect: (path: string) => void
}

const FolderTreeNode: React.FC<{ entry: LibraryEntry | null; depth: number; tree: TreeHandlers; pickMode: boolean }> = ({
  entry, depth, tree, pickMode
}) => {
  const path = entry ? entry.path : ''
  const name = entry ? entry.name : '资料库'
  const isOpen = tree.expanded.has(path)
  const isActive = pickMode ? tree.pickTarget === path : tree.currentDir === path
  const folders = (tree.listings[path] ?? []).filter(e => e.kind === 'folder')
  const children = entry && !folders.length && !isOpen ? [] : folders

  const handleClick = () => {
    if (pickMode) {
      tree.onSelect(path)
      return
    }
    tree.onSelect(path)
    if (!isOpen) tree.onToggle(path)
  }
  const handleChevron = (e: React.MouseEvent) => {
    e.stopPropagation()
    tree.onToggle(path)
  }

  return (
    <div>
      <div
        data-testid={entry ? `library-tree-${path}` : 'library-tree-root'}
        onClick={handleClick}
        className={`group flex items-center gap-1 h-6 rounded-md pr-1.5 cursor-pointer text-[13px] transition-colors ${
          isActive
            ? 'bg-[#ede8df] dark:bg-neutral-800 text-[#151515] dark:text-white'
            : 'text-[#4a4947] dark:text-neutral-300 hover:bg-[#f0ebe3] dark:hover:bg-neutral-800/60'
        }`}
        style={{ paddingLeft: depth * 14 + 2 }}
      >
        <span
          onClick={handleChevron}
          className={`shrink-0 w-4 h-4 flex items-center justify-center rounded hover:bg-black/5 dark:hover:bg-white/10 ${
            children.length || isOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-40'
          }`}
        >
          {isOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        </span>
        {isActive ? (
          <FolderOpen className="w-3.5 h-3.5 shrink-0 text-amber-500" />
        ) : (
          <Folder className="w-3.5 h-3.5 shrink-0 text-amber-500" />
        )}
        <span className="truncate" title={name}>{name}</span>
      </div>
      {isOpen && (
        <div>
          {children.map(child => (
            <FolderTreeNode key={child.path} entry={child} depth={depth + 1} tree={tree} pickMode={pickMode} />
          ))}
          {!children.length && <div className="text-[11px] text-neutral-400 pl-8 h-5 leading-5">(空)</div>}
        </div>
      )}
    </div>
  )
}

export function LibraryView({ onBackToChat }: LibraryViewProps) {
  const t = useDesktopText()
  // 目录数据:listings 按文件夹路径缓存单层列表;expanded 控制树展开(懒加载)
  const [listings, setListings] = useState<Record<string, LibraryEntry[]>>({})
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [currentDir, setCurrentDir] = useState('')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [notice, setNotice] = useState<{ kind: 'error' | 'info'; text: string } | null>(null)
  const [renaming, setRenaming] = useState<{ path: string; draft: string } | null>(null)
  const [moveState, setMoveState] = useState<{ entry: LibraryEntry } | null>(null)
  const [pickTarget, setPickTarget] = useState<string | null>(null)

  // 打开的文档:三态互斥(文本编辑 / Word 嵌入 / 不支持类型的详情卡)
  const [textDoc, setTextDoc] = useState<TextDocState | null>(null)
  const [preview, setPreview] = useState(false)
  const [saving, setSaving] = useState(false)
  const [wordDoc, setWordDoc] = useState<WordDocState | null>(null)
  const [infoDoc, setInfoDoc] = useState<InfoDocState | null>(null)
  const [paper, setPaper] = useState<LibraryEntry>()
  const opener = useRef<HTMLElement | null>(null)
  const wordContainerRef = useRef<HTMLDivElement>(null)
  // inline 重命名提交幂等守卫:Enter 与 blur 在 React 提交前相继触发时只提交一次
  const renameCommittedRef = useRef<string | null>(null)

  const showError = useCallback((e: unknown) => {
    const err = decodeLibraryApiError(e)
    setNotice({ kind: 'error', text: err.message || String(e) })
  }, [])

  const refresh = useCallback(async (dir: string) => {
    try {
      const entries = await window.electronAPI?.libraryList?.(dir)
      if (entries) setListings(prev => ({ ...prev, [dir]: entries }))
    } catch (e) {
      showError(e)
    }
  }, [showError])

  useEffect(() => { void refresh(currentDir) }, [currentDir, refresh])

  const pruneListings = useCallback((prefix: string) => {
    setListings(prev => {
      const next: Record<string, LibraryEntry[]> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (k === prefix || k.startsWith(prefix + '/')) continue
        next[k] = v
      }
      return next
    })
  }, [])

  /** 条目改名/移动后:清理旧子树缓存、重映射所有引用旧路径的状态并刷新父列表。 */
  const applyRelocation = useCallback((oldPath: string, newPath: string) => {
    const remap = (p: string) =>
      p === oldPath ? newPath : p.startsWith(oldPath + '/') ? newPath + p.slice(oldPath.length) : p
    pruneListings(oldPath)
    setCurrentDir(remap)
    setSelectedPath(sel => (sel ? remap(sel) : sel))
    setExpanded(prev => new Set([...prev].map(remap)))
    setTextDoc(d => (d ? { ...d, path: remap(d.path), name: remap(d.path).split('/').pop() ?? d.name } : d))
    setWordDoc(d => (d ? { ...d, path: remap(d.path), name: remap(d.path).split('/').pop() ?? d.name } : d))
    setInfoDoc(d => (d ? { ...d, path: remap(d.path), name: remap(d.path).split('/').pop() ?? d.name } : d))
    // Word 嵌入按绝对路径打开:重定位后异步刷新 abs,防止编辑器仍按旧路径保存、在旧位置重建文件
    void (async () => {
      try {
        const abs = await window.electronAPI?.libraryAbsPath?.(newPath)
        if (abs) setWordDoc(d => (d && d.path === newPath ? { ...d, abs } : d))
      } catch { /* 重定位目标非打开中的 Word 文档时忽略 */ }
    })()
    void refresh(parentDir(newPath))
    // 展开中的子树缓存已被 prune:重新拉取,避免改名后一直显示"(空)"
    if ([...expanded].some(k => k === newPath || k.startsWith(newPath + '/'))) void refresh(newPath)
  }, [pruneListings, refresh, expanded])

  const [activeWordName, setActiveWordName] = useState('')
  useEffect(() => {
    setActiveWordName('')
    const update = (event: Event) => {
      const path = (event as CustomEvent<{ filePath?: string }>).detail?.filePath
      if (!path || !wordContainerRef.current?.querySelector('[data-word-host]')) return
      setActiveWordName(path.split(/[\\/]/).pop() ?? '')
      addRecentWordFile(path)
    }
    window.addEventListener('nexus-word-file-opened', update)
    return () => window.removeEventListener('nexus-word-file-opened', update)
  }, [wordDoc?.abs])

  const libraryPick = useRef(0)
  const allowWordExit = useCallback(() => {
    if (!wordContainerRef.current?.querySelector('[data-word-host]') || !hasUnsavedWordChanges()) return true
    setNotice({ kind: 'error', text: t('Save the open Word document before switching documents.') })
    return false
  }, [t])
  const changesActivePath = (path: string) =>
    !!wordDoc && (wordDoc.path === path || wordDoc.path.startsWith(path + '/'))
  useEffect(() => {
    const el = wordContainerRef.current
    if (!el || !wordDoc) return
    const closed = () => { ++libraryPick.current; setWordDoc(null) }
    el.addEventListener('word-owner-closed', closed)
    return () => el.removeEventListener('word-owner-closed', closed)
  }, [wordDoc])
  const closeWord = async () => {
    if (!allowWordExit()) return
    const token = ++libraryPick.current
    if (!(await closeWordOwner('library')) || token !== libraryPick.current) return
    setWordDoc(null)
  }
  useEffect(() => () => { ++libraryPick.current }, [])

  // ---- 打开文档 ----

  const openEntry = useCallback(async (entry: LibraryEntry) => {
    if (entry.kind === 'folder') {
      setCurrentDir(entry.path)
      setExpanded(prev => new Set(prev).add(entry.path))
      void refresh(entry.path)
      return
    }
    const id = ++libraryPick.current
    if (!allowWordExit()) return
    if (entry.ext.toLowerCase() === 'pdf' && window.electronAPI?.paperReader) {
      setPaper(entry)
      return
    }
    if (entry.ext === 'docx') {
      try {
        const abs = await window.electronAPI?.libraryAbsPath?.(entry.path)
        if (!abs || id !== libraryPick.current || !allowWordExit()) return
        setTextDoc(null)
        setInfoDoc(null)
        setWordDoc({ path: entry.path, name: entry.name, abs })
      } catch (e) { showError(e) }
      return
    }
    if (isLibraryTextExt(entry.ext)) {
      try {
        const content = await window.electronAPI?.libraryRead?.(entry.path)
        if (!content || id !== libraryPick.current || !allowWordExit()) return
        setWordDoc(null)
        setInfoDoc(null)
        setTextDoc({ path: entry.path, name: entry.name, draft: content.content, saved: content.content, updatedAt: content.updatedAt, bytes: content.bytes })
        setPreview(false)
      } catch (e) { showError(e) }
      return
    }
    setWordDoc(null)
    setTextDoc(null)
    setInfoDoc(entry)
  }, [refresh, showError, allowWordExit])

  // Word 单例宿主:打开时 acquire 进容器并加载文件,离开/关闭时隐藏(保活,语义同 WordWorkbenchView)
  useEffect(() => {
    if (!wordDoc) return
    let cancelled = false
    const el = wordContainerRef.current
    if (!el) return
    let release: (() => void) | undefined
    void (async () => {
      const wordHost = await import('../workspace/wordHost')
      if (cancelled) return
      release = () => wordHost.hideWordHost(el)
      const result = await wordHost.openWordPath(wordDoc.abs, el, 'library')
      if (cancelled || result === 'cancelled') return
      if (result === 'ready') {
        if (wordHost.getWordCurrentPath() === wordDoc.abs) addRecentWordFile(wordDoc.abs)
        return
      }
      setNotice({
        kind: 'error',
        text: result === 'dirty'
          ? t('Save the open Word document before switching documents.')
          : t('This Word document could not be opened.')
      })
      setWordDoc(null)
    })()
    return () => {
      cancelled = true
      release?.()
    }
  }, [wordDoc?.path, wordDoc?.abs])

  // ---- 文本编辑器 ----

  const dirty = textDoc ? textDoc.draft !== textDoc.saved : false

  const saveText = useCallback(async () => {
    if (!textDoc || saving) return
    setSaving(true)
    try {
      const result = await window.electronAPI?.libraryWrite?.({
        path: textDoc.path,
        content: textDoc.draft,
        expectedUpdatedAt: textDoc.updatedAt,
        expectedBytes: textDoc.bytes
      })
      if (result) {
        setTextDoc(prev => (prev ? { ...prev, saved: result.content, updatedAt: result.updatedAt, bytes: result.bytes } : prev))
        void refresh(parentDir(textDoc.path))
      }
    } catch (e) { showError(e) } finally { setSaving(false) }
  }, [textDoc, saving, refresh, showError])

  const closeTextDoc = () => {
    if (dirty && !window.confirm('有未保存的修改,确定关闭?')) return
    setTextDoc(null)
  }

  // ---- 增删改 ----

  const startCreate = async (kind: 'folder' | LibraryNewFileKind) => {
    try {
      if (kind === 'folder') {
        const entry = await window.electronAPI?.libraryCreateFolder?.(currentDir, '新建文件夹')
        if (!entry) return
        await refresh(currentDir)
        setExpanded(prev => new Set(prev).add(currentDir))
        setSelectedPath(entry.path)
        setRenaming({ path: entry.path, draft: entry.name })
      } else {
        const entry = await window.electronAPI?.libraryCreateFile?.(currentDir, DEFAULT_NAMES[kind], kind)
        if (!entry) return
        await refresh(currentDir)
        setExpanded(prev => new Set(prev).add(currentDir))
        setSelectedPath(entry.path)
        setRenaming({ path: entry.path, draft: entry.name })
      }
    } catch (e) { showError(e) }
  }

  const commitRename = async () => {
    if (!renaming) return
    const { path, draft } = renaming
    if (renameCommittedRef.current === path) return
    renameCommittedRef.current = path
    const trimmed = draft.trim()
    setRenaming(null)
    if (!trimmed) return
    const current = (listings[currentDir] ?? []).find(e => e.path === path)
    if (!current) {
      // 列表刷新竞态下找不到条目:不静默丢弃用户的输入,提示重试
      setNotice({ kind: 'error', text: '列表已发生变化,请重新选择后再重命名' })
      return
    }
    if (current.name === trimmed || (changesActivePath(path) && !allowWordExit())) return
    try {
      const entry = await window.electronAPI?.libraryRename?.(path, trimmed)
      if (entry) {
        // 打开中的文本文件被改成非文本扩展:编辑器已无法保存,关闭并提示
        const newExt = entry.name.includes('.') ? entry.name.split('.').pop()!.toLowerCase() : ''
        if (textDoc?.path === path && !isLibraryTextExt(newExt)) {
          setTextDoc(null)
          setNotice({ kind: 'info', text: `「${entry.name}」已不是可编辑的文本类型,编辑器已关闭` })
        }
        applyRelocation(path, entry.path)
      }
    } catch (e) {
      showError(e)
      void refresh(currentDir)
    }
  }

  const deleteFlow = async (entry: LibraryEntry, opts?: { permanent?: boolean }) => {
    // 命中正在编辑且有未保存修改的文档时,在确认文案中明示将丢弃草稿
    const dirtyDocHit = !!textDoc && textDoc.draft !== textDoc.saved &&
      (textDoc.path === entry.path || entry.kind === 'folder' && textDoc.path.startsWith(entry.path + '/'))
    const dirtySuffix = dirtyDocHit ? '\n注意:该文档正在编辑且有未保存的修改,删除后将一并丢弃。' : ''
    const message = opts?.permanent
      ? `系统回收站不可用。确定永久删除${entry.kind === 'folder' ? `文件夹「${entry.name}」及其全部内容` : `「${entry.name}」`}吗?此操作不可恢复。${dirtySuffix}`
      : entry.kind === 'folder'
        ? `删除文件夹「${entry.name}」及其全部内容?删除后可在系统回收站找回。${dirtySuffix}`
        : `删除文件「${entry.name}」?删除后可在系统回收站找回。${dirtySuffix}`
    if (!window.confirm(message) || (changesActivePath(entry.path) && !allowWordExit())) return
    try {
      await window.electronAPI?.libraryDelete?.(entry.path, opts?.permanent === true)
      pruneListings(entry.path)
      setExpanded(prev => new Set([...prev].filter(k => k !== entry.path && !k.startsWith(entry.path + '/'))))
      if (selectedPath && (selectedPath === entry.path || selectedPath.startsWith(entry.path + '/'))) setSelectedPath(null)
      if (currentDir === entry.path || currentDir.startsWith(entry.path + '/')) setCurrentDir(parentDir(entry.path))
      if (textDoc && (textDoc.path === entry.path || textDoc.path.startsWith(entry.path + '/'))) setTextDoc(null)
      if (wordDoc && (wordDoc.path === entry.path || wordDoc.path.startsWith(entry.path + '/'))) setWordDoc(null)
      if (infoDoc && (infoDoc.path === entry.path || infoDoc.path.startsWith(entry.path + '/'))) setInfoDoc(null)
      void refresh(parentDir(entry.path))
    } catch (e) {
      // 回收站不可用(503):不静默永久删除,交还用户二次确认
      const err = decodeLibraryApiError(e)
      if (err.status === 503 && opts?.permanent !== true) {
        void deleteFlow(entry, { permanent: true })
        return
      }
      showError(e)
    }
  }

  const importFlow = async () => {
    try {
      const result = await window.electronAPI?.libraryImport?.(currentDir)
      if (!result) return
      if (result.imported.length) {
        await refresh(currentDir)
        setSelectedPath(result.imported[result.imported.length - 1].path)
      }
      if (result.skipped.length) setNotice({ kind: 'info', text: `已跳过 ${result.skipped.length} 个无法导入的项目(目录、隐藏文件或超出单次上限 200 个)` })
    } catch (e) { showError(e) }
  }

  const openMoveModal = (entry: LibraryEntry) => {
    // pickTarget 是移动目标的单一数据源(树节点 pick 模式更新它,confirmMove 读它);
    // 打开时未选择任何目标,确认按钮禁用直至用户点选
    setPickTarget(null)
    setMoveState({ entry })
  }

  const confirmMove = async () => {
    if (!moveState || pickTarget === null) return
    const { entry } = moveState
    if (changesActivePath(entry.path) && !allowWordExit()) return
    const target = pickTarget
    setMoveState(null)
    if (target === parentDir(entry.path)) {
      setNotice({ kind: 'info', text: '该条目已在此文件夹中' })
      return
    }
    try {
      const result = await window.electronAPI?.libraryMove?.(entry.path, target)
      if (result) {
        applyRelocation(entry.path, result.path)
        void refresh(target)
      }
    } catch (e) { showError(e) }
  }

  const revealEntry = async (path: string) => {
    try { await window.electronAPI?.libraryReveal?.(path) } catch (e) { showError(e) }
  }

  // ---- 渲染 ----

  const allEntries = listings[currentDir] ?? []
  const visibleEntries = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return q ? allEntries.filter(e => e.name.toLowerCase().includes(q)) : allEntries
  }, [allEntries, filter])

  const crumbs = currentDir ? currentDir.split('/') : []

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white dark:bg-[#11100d] text-[#1f1d19] dark:text-[#faf8f5]" data-testid="library-view">
      {paper && <React.Suspense fallback={<span role="status">正在加载阅读器…</span>}>
        <Reader key={paper.path} entry={paper} close={() => {
          setPaper(undefined)
          // The modal makes the library inert until React commits its removal.
          requestAnimationFrame(() => {
            if (opener.current?.isConnected) opener.current.focus()
            else document.querySelector<HTMLInputElement>('[data-testid="library-search-input"]')?.focus()
          })
        }} />
      </React.Suspense>}
      {/* 工具条 */}
      <div className="h-9 shrink-0 flex items-center gap-1 px-2 border-b border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#151410] select-none">
        <button
          type="button"
          data-testid="library-back"
          onClick={onBackToChat}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
          title="返回对话"
        >
          <ArrowLeft className="w-3.5 h-3.5" /> 返回
        </button>
        <div className="w-px h-4 bg-neutral-200 dark:bg-neutral-700 mx-1" />
        <div className="flex items-center gap-0.5 text-xs min-w-0 overflow-hidden" data-testid="library-breadcrumb">
          <button
            type="button"
            data-testid="library-crumb-root"
            onClick={() => setCurrentDir('')}
            className={`px-1.5 py-0.5 rounded truncate ${currentDir === '' ? 'text-[#1f1d19] dark:text-white font-medium' : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}
          >
            资料库
          </button>
          {crumbs.map((seg, i) => (
            <span key={i} className="flex items-center gap-0.5 min-w-0">
              <span className="text-neutral-400">/</span>
              <button
                type="button"
                data-testid={`library-crumb-${i}`}
                onClick={() => setCurrentDir(crumbs.slice(0, i + 1).join('/'))}
                className={`px-1.5 py-0.5 rounded truncate ${i === crumbs.length - 1 ? 'text-[#1f1d19] dark:text-white font-medium' : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}
                title={seg}
              >
                {seg}
              </button>
            </span>
          ))}
        </div>
        <div className="flex-1" />
        <div className="relative flex items-center">
          <Search className="w-3 h-3 absolute left-2 text-neutral-400 pointer-events-none" />
          <input
            data-testid="library-search-input"
            value={filter}
            onChange={e => setFilter(e.target.value)}
            placeholder="筛选当前文件夹"
            className="w-40 h-6 pl-7 pr-2 rounded-md text-xs bg-white dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 outline-none focus:border-neutral-400 dark:focus:border-neutral-500"
          />
        </div>
        <button
          type="button"
          data-testid="library-new-folder"
          onClick={() => void startCreate('folder')}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
          title="在当前文件夹新建子文件夹"
        >
          <FolderPlus className="w-3.5 h-3.5" /> 新建文件夹
        </button>
        <button
          type="button"
          data-testid="library-new-word"
          onClick={() => void startCreate('word')}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
          title="新建 Word 文档(.docx)"
        >
          <FileType className="w-3.5 h-3.5" /> Word
        </button>
        <button
          type="button"
          data-testid="library-new-md"
          onClick={() => void startCreate('markdown')}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
          title="新建 Markdown 文档(.md)"
        >
          <FileText className="w-3.5 h-3.5" /> Markdown
        </button>
        <button
          type="button"
          data-testid="library-new-text"
          onClick={() => void startCreate('text')}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
          title="新建纯文本文件(.txt)"
        >
          <FileText className="w-3.5 h-3.5" /> 文本
        </button>
        <button
          type="button"
          data-testid="library-import"
          onClick={() => void importFlow()}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
          title="从磁盘选择文件复制到当前文件夹"
        >
          <Upload className="w-3.5 h-3.5" /> 导入
        </button>
        <button
          type="button"
          data-testid="library-refresh"
          onClick={() => { void refresh(currentDir); void refresh('') }}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
          title="刷新"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {notice && (
        <div
          data-testid={notice.kind === 'error' ? 'library-error' : 'library-info'}
          className={`flex items-center gap-2 px-3 py-1.5 border-b text-xs ${
            notice.kind === 'error'
              ? 'bg-amber-50 border-amber-200 text-amber-800'
              : 'bg-sky-50 border-sky-200 text-sky-800'
          }`}
        >
          <span className="truncate">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className={`ml-auto shrink-0 ${notice.kind === 'error' ? 'hover:text-amber-950' : 'hover:text-sky-950'}`}
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0">
        {/* 左:文件夹树 */}
        <div className="w-56 shrink-0 border-r border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#151410] overflow-y-auto py-2 px-1.5">
          <div className="flex items-center gap-1.5 px-2 pb-1.5 text-[11px] font-medium text-neutral-400 uppercase tracking-wide">
            <LibraryIcon className="w-3 h-3" /> 资料库
          </div>
          <FolderTreeNode
            entry={null}
            depth={0}
            pickMode={false}
            tree={{
              expanded,
              listings,
              currentDir,
              pickTarget: null,
              onToggle: path => setExpanded(prev => {
                const next = new Set(prev)
                if (next.has(path)) next.delete(path)
                else {
                  next.add(path)
                  if (!(path in listings)) void refresh(path)
                }
                return next
              }),
              onSelect: path => { if (path !== currentDir) setCurrentDir(path) }
            }}
          />
        </div>

        {/* 右:文件夹列表 或 打开的文档 */}
        <div className="flex-1 min-w-0 flex flex-col bg-white dark:bg-[#171613]">
          {textDoc ? (
            <div className="flex-1 flex flex-col min-h-0" data-testid="library-editor">
              <div className="h-9 shrink-0 flex items-center gap-1.5 px-3 border-b border-neutral-200 dark:border-neutral-800">
                <button
                  type="button"
                  data-testid="library-editor-close"
                  onClick={closeTextDoc}
                  className="p-1 rounded-md text-neutral-500 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
                  title="关闭编辑器"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
                <span className="text-xs font-medium truncate max-w-[30%]" title={textDoc.path}>{textDoc.name}</span>
                {dirty && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 shrink-0">未保存</span>}
                <div className="flex-1" />
                {(textDoc.path.toLowerCase().endsWith('.md') || textDoc.path.toLowerCase().endsWith('.markdown')) && (
                  <button
                    type="button"
                    data-testid="library-editor-preview"
                    onClick={() => setPreview(p => !p)}
                    className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
                    title={preview ? '返回编辑' : '预览 Markdown'}
                  >
                    {preview ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    {preview ? '编辑' : '预览'}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="library-editor-save"
                  onClick={() => void saveText()}
                  disabled={!dirty || saving}
                  className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-white bg-[#1f1d19] dark:bg-neutral-200 dark:text-neutral-900 disabled:opacity-40 disabled:cursor-not-allowed"
                  title="保存 (Ctrl+S)"
                >
                  <Save className="w-3.5 h-3.5" /> {saving ? '保存中…' : '保存'}
                </button>
              </div>
              {preview ? (
                <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 text-sm" data-testid="library-editor-preview-body">
                  <MarkdownRenderer content={textDoc.draft} />
                </div>
              ) : (
                <textarea
                  data-testid="library-editor-textarea"
                  value={textDoc.draft}
                  onChange={e => setTextDoc(prev => (prev ? { ...prev, draft: e.target.value } : prev))}
                  onKeyDown={e => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault()
                      void saveText()
                    }
                  }}
                  spellCheck={false}
                  className="flex-1 min-h-0 resize-none outline-none px-6 py-4 font-mono text-[13px] leading-relaxed bg-transparent"
                />
              )}
              <div className="h-7 shrink-0 flex items-center gap-3 px-3 border-t border-neutral-200 dark:border-neutral-800 text-[11px] text-neutral-400">
                <span>{formatBytes(textDoc.bytes)}</span>
                <span>更新于 {formatTime(textDoc.updatedAt)}</span>
              </div>
            </div>
          ) : wordDoc ? (
            <div className="flex-1 flex flex-col min-h-0" data-testid="library-word">
              <div className="h-9 shrink-0 flex items-center gap-1.5 px-3 border-b border-neutral-200 dark:border-neutral-800">
                <button
                  type="button"
                  data-testid="library-word-close"
                  onClick={closeWord}
                  className="p-1 rounded-md text-neutral-500 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
                  title="关闭 Word 文档"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
                <span className="text-xs font-medium truncate max-w-[40%]" title={activeWordName || wordDoc.path}>{activeWordName || wordDoc.name}</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 shrink-0">Word 编辑器</span>
              </div>
              <div ref={wordContainerRef} className="flex-1 min-h-0" data-word-container="library" data-testid="library-word-container" />
            </div>
          ) : infoDoc ? (
            <div className="flex-1 flex flex-col min-h-0" data-testid="library-unsupported">
              <div className="h-9 shrink-0 flex items-center gap-1.5 px-3 border-b border-neutral-200 dark:border-neutral-800">
                <button
                  type="button"
                  onClick={() => setInfoDoc(null)}
                  className="p-1 rounded-md text-neutral-500 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
                  title="关闭"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
                <span className="text-xs font-medium truncate max-w-[40%]" title={infoDoc.path}>{infoDoc.name}</span>
              </div>
              <div className="flex-1 flex flex-col items-center justify-center gap-3 text-neutral-500 px-6">
                <EntryIcon entry={infoDoc} className="w-10 h-10" />
                <div className="text-sm">「{infoDoc.name}」已存放在资料库中({formatBytes(infoDoc.bytes)})</div>
                <div className="text-xs text-neutral-400">
                  {infoDoc.ext.toLowerCase() === 'pdf' ? '阅读服务不可用，请更新后重试' : '该类型暂不支持应用内编辑,可在文件管理器中查看'}
                </div>
                <button
                  type="button"
                  data-testid="library-unsupported-reveal"
                  onClick={() => void revealEntry(infoDoc.path)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs text-neutral-700 dark:text-neutral-200 border border-neutral-300 dark:border-neutral-600 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <FolderOpen className="w-3.5 h-3.5" /> 在文件管理器中显示
                </button>
              </div>
            </div>
          ) : (
            <div className="flex-1 min-h-0 overflow-y-auto" data-testid="library-list">
              {visibleEntries.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center gap-2 text-neutral-400 text-sm" data-testid="library-empty">
                  <LibraryIcon className="w-8 h-8" />
                  <div>{filter ? '没有匹配的条目' : '此文件夹为空'}</div>
                  {!filter && (
                    <div className="text-xs text-neutral-400">
                      使用工具栏「新建文件夹 / Word / Markdown / 文本」或「导入」添加文件
                    </div>
                  )}
                </div>
              ) : (
                <table className="w-full text-[13px]">
                  <thead>
                    <tr className="text-left text-[11px] text-neutral-400 border-b border-neutral-200 dark:border-neutral-800">
                      <th className="font-normal py-1.5 pl-3">名称</th>
                      <th className="font-normal w-20">大小</th>
                      <th className="font-normal w-40">修改时间</th>
                      <th className="font-normal w-24 text-right pr-2">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleEntries.map(entry => {
                      const isRenamingThis = renaming?.path === entry.path
                      return (
                        <tr
                          key={entry.path}
                          data-testid={`library-entry-${entry.name}`}
                          onClick={() => setSelectedPath(entry.path)}
                          tabIndex={0}
                          onKeyDown={e => {
                            if (e.target !== e.currentTarget || e.key !== 'Enter' || e.repeat || isRenamingThis) return
                            opener.current = e.currentTarget
                            void openEntry(entry)
                          }}
                          onDoubleClick={e => {
                            if (isRenamingThis || (e.target as Element).closest('button,input')) return
                            opener.current = e.currentTarget
                            e.currentTarget.focus()
                            void openEntry(entry)
                          }}
                          className={`group border-b border-neutral-100 dark:border-neutral-800/60 cursor-default transition-colors ${
                            selectedPath === entry.path
                              ? 'bg-[#f5f1ea] dark:bg-neutral-800/60'
                              : 'hover:bg-neutral-50 dark:hover:bg-neutral-800/30'
                          }`}
                        >
                          <td className="py-1.5 pl-3 max-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <EntryIcon entry={entry} className="w-4 h-4 shrink-0" />
                              {isRenamingThis ? (
                                <input
                                  data-testid="library-rename-input"
                                  autoFocus
                                  value={renaming.draft}
                                  onChange={e => setRenaming(prev => (prev ? { ...prev, draft: e.target.value } : prev))}
                                  onClick={e => e.stopPropagation()}
                                  onBlur={() => void commitRename()}
                                  onKeyDown={e => {
                                    e.stopPropagation()
                                    if (e.key === 'Enter') void commitRename()
                                    if (e.key === 'Escape') setRenaming(null)
                                  }}
                                  className="flex-1 min-w-0 h-6 px-1.5 rounded border border-amber-400 bg-white dark:bg-neutral-900 text-[13px] outline-none"
                                />
                              ) : (
                                <span className="truncate" title={entry.name}>{entry.name}</span>
                              )}
                              {entry.kind === 'folder' && (
                                <span className="shrink-0 text-[10px] px-1 rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-400">文件夹</span>
                              )}
                            </div>
                          </td>
                          <td className="text-neutral-500 dark:text-neutral-400 whitespace-nowrap">
                            {entry.kind === 'folder' ? '—' : formatBytes(entry.bytes)}
                          </td>
                          <td className="text-neutral-500 dark:text-neutral-400 whitespace-nowrap text-xs">
                            {formatTime(entry.updatedAt)}
                          </td>
                          <td className="pr-2">
                            <div className="flex items-center justify-end gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                              {entry.kind === 'file' && entry.ext.toLowerCase() === 'pdf' && (
                                <button
                                  type="button"
                                  data-testid={`library-reveal-${entry.name}`}
                                  onClick={e => { e.stopPropagation(); void revealEntry(entry.path) }}
                                  className="p-1 rounded text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
                                  title="在文件管理器中显示"
                                >
                                  <Search className="w-3.5 h-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                data-testid={`library-rename-${entry.name}`}
                                onClick={e => { e.stopPropagation(); renameCommittedRef.current = null; setRenaming({ path: entry.path, draft: entry.name }) }}
                                className="p-1 rounded text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
                                title="重命名"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                data-testid={`library-move-${entry.name}`}
                                onClick={e => { e.stopPropagation(); openMoveModal(entry) }}
                                className="p-1 rounded text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/60"
                                title="移动到…"
                              >
                                <FolderOpen className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                data-testid={`library-delete-${entry.name}`}
                                onClick={e => { e.stopPropagation(); void deleteFlow(entry) }}
                                className="p-1 rounded text-neutral-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30"
                                title="删除(移入回收站)"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 移动到… 弹窗 */}
      {moveState && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
          data-testid="library-move-modal"
          onClick={() => setMoveState(null)}
        >
          <div
            className="w-96 max-h-[70vh] flex flex-col rounded-xl bg-white dark:bg-[#1d1c18] border border-neutral-200 dark:border-neutral-700 shadow-xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-4 py-3 text-sm font-medium border-b border-neutral-200 dark:border-neutral-800">
              移动「{moveState.entry.name}」到…
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2">
              <FolderTreeNode
                entry={null}
                depth={0}
                pickMode
                tree={{
                  expanded,
                  listings,
                  currentDir: '',
                  pickTarget,
                  onToggle: path => setExpanded(prev => {
                    const next = new Set(prev)
                    if (next.has(path)) next.delete(path)
                    else {
                      next.add(path)
                      if (!(path in listings)) void refresh(path)
                    }
                    return next
                  }),
                  onSelect: path => setPickTarget(path)
                }}
              />
            </div>
            <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-neutral-200 dark:border-neutral-800">
              <button
                type="button"
                onClick={() => setMoveState(null)}
                className="px-3 py-1.5 rounded-md text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="library-move-confirm"
                onClick={() => void confirmMove()}
                disabled={
                  pickTarget === null ||
                  pickTarget === parentDir(moveState.entry.path) ||
                  (moveState.entry.kind === 'folder' &&
                    (pickTarget === moveState.entry.path || pickTarget.startsWith(moveState.entry.path + '/')))
                }
                className="px-3 py-1.5 rounded-md text-xs text-white bg-[#1f1d19] dark:bg-neutral-200 dark:text-neutral-900 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                移动到此处
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default LibraryView
