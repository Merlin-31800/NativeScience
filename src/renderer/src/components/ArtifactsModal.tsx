import React, { useState, useMemo, useEffect, useCallback } from 'react'
import {
  X,
  Search,
  Atom,
  Globe,
  Palette,
  FileText,
  Code,
  Trash2,
  PackageOpen,
  Sparkles
} from 'lucide-react'
import { useArtifactStore, type ArtifactData } from '../stores/artifactStore'
import { useI18n } from '../i18n'

// 会话边界：模块加载时刻之后有更新的产物归入「本次会话」分组
const SESSION_START = Date.now()

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function getTypeMeta(type: string, language?: string) {
  switch (type) {
    case 'application/vnd.ant.react':
      return {
        icon: <Atom className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" />,
        label: 'React Component',
        badgeBg: 'bg-cyan-50 dark:bg-cyan-950/40 text-cyan-700 dark:text-cyan-300 border-cyan-200 dark:border-cyan-800'
      }
    case 'text/html':
      return {
        icon: <Globe className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />,
        label: 'HTML5 App',
        badgeBg: 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
      }
    case 'image/svg+xml':
      return {
        icon: <Palette className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0" />,
        label: 'SVG Graphic',
        badgeBg: 'bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800'
      }
    case 'text/markdown':
      return {
        icon: <FileText className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />,
        label: 'Document',
        badgeBg: 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
      }
    default:
      return {
        icon: <Code className="w-4 h-4 text-neutral-600 dark:text-neutral-400 shrink-0" />,
        label: language ? language.toUpperCase() : 'Code',
        badgeBg: 'bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 border-neutral-200 dark:border-neutral-700'
      }
  }
}

/**
 * 键盘优先的产物列表模态（/artifacts、画廊工具栏按钮打开）：
 * ↑↓ 选择 · Enter 打开画布 · C 复制当前版内容 · D 删除 · F 打开并切换画布宽度 · Esc 关闭
 */
export const ArtifactsModal: React.FC = () => {
  const artifacts = useArtifactStore((s) => s.artifacts)
  const isGalleryOpen = useArtifactStore((s) => s.isGalleryOpen)
  const closeGallery = useArtifactStore((s) => s.closeGallery)
  const openArtifact = useArtifactStore((s) => s.openArtifact)
  const deleteArtifact = useArtifactStore((s) => s.deleteArtifact)
  const setWidth = useArtifactStore((s) => s.setWidth)
  const canvasWidth = useArtifactStore((s) => s.width)
  const { t } = useI18n()

  const [searchQuery, setSearchQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)

  const artifactList = useMemo(() => {
    const list = Object.values(artifacts)
    // 按最后更新时间倒序排列
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    if (!searchQuery.trim()) return list
    const q = searchQuery.toLowerCase()
    return list.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.identifier.toLowerCase().includes(q) ||
        a.type.toLowerCase().includes(q)
    )
  }, [artifacts, searchQuery])

  const { currentGroup, earlierGroup } = useMemo(() => {
    const cur: ArtifactData[] = []
    const ear: ArtifactData[] = []
    for (const a of artifactList) (a.updatedAt >= SESSION_START ? cur : ear).push(a)
    return { currentGroup: cur, earlierGroup: ear }
  }, [artifactList])

  // 选择序号按「本次会话在前、更早在后」的渲染顺序扁平化
  const rows = useMemo(() => [...currentGroup, ...earlierGroup], [currentGroup, earlierGroup])

  useEffect(() => {
    if (isGalleryOpen) {
      setSearchQuery('')
      setSelectedIndex(0)
    }
  }, [isGalleryOpen])

  useEffect(() => {
    setSelectedIndex(0)
  }, [searchQuery])

  useEffect(() => {
    if (selectedIndex >= rows.length) setSelectedIndex(Math.max(0, rows.length - 1))
  }, [selectedIndex, rows.length])

  const openArt = useCallback(
    (identifier: string) => {
      openArtifact(identifier)
      closeGallery()
    },
    [openArtifact, closeGallery]
  )

  const copyArt = useCallback((art: ArtifactData) => {
    const content = art.versions[art.activeVersionIndex] || ''
    try {
      navigator.clipboard?.writeText(content)?.catch(() => {})
    } catch {}
  }, [])

  const removeArt = useCallback(
    (art: ArtifactData) => {
      if (window.confirm(t.artifactDeleteConfirm.replace('{title}', art.title))) {
        deleteArtifact(art.identifier)
      }
    },
    [t, deleteArtifact]
  )

  const toggleWide = useCallback(
    (identifier: string) => {
      openArtifact(identifier)
      setWidth(canvasWidth > 700 ? 520 : Math.floor(window.innerWidth * 0.8))
      closeGallery()
    },
    [openArtifact, setWidth, canvasWidth, closeGallery]
  )

  const handleKey = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeGallery()
        return
      }
      // 搜索框聚焦时不抢字母键位（c/d/f 会误触发删除）
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (rows.length === 0) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedIndex((i) => Math.min(i + 1, rows.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedIndex((i) => Math.max(i - 1, 0))
        return
      }
      const art = rows[selectedIndex]
      if (!art) return
      if (e.key === 'Enter') {
        e.preventDefault()
        openArt(art.identifier)
        return
      }
      const k = e.key.toLowerCase()
      if (k === 'c') {
        e.preventDefault()
        copyArt(art)
      } else if (k === 'd') {
        e.preventDefault()
        removeArt(art)
      } else if (k === 'f') {
        e.preventDefault()
        toggleWide(art.identifier)
      }
    },
    [rows, selectedIndex, closeGallery, openArt, copyArt, removeArt, toggleWide]
  )

  useEffect(() => {
    if (!isGalleryOpen) return
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [isGalleryOpen, handleKey])

  if (!isGalleryOpen) return null

  const renderGroup = (label: string, group: ArtifactData[], offset: number) => {
    if (group.length === 0) return null
    return (
      <div key={label} className="mb-4">
        <div className="px-1 pb-1.5 text-[11px] font-medium text-neutral-400 dark:text-neutral-500 uppercase tracking-wide">
          {label}
        </div>
        <div className="space-y-1">
          {group.map((art, i) => {
            const meta = getTypeMeta(art.type, art.language)
            const globalIdx = offset + i
            const selected = globalIdx === selectedIndex
            return (
              <div
                key={art.identifier}
                data-testid="artifact-row"
                data-identifier={art.identifier}
                data-selected={selected || undefined}
                onClick={() => openArt(art.identifier)}
                className={`group flex items-center gap-3 px-3 py-2 rounded-xl cursor-pointer border transition-colors ${
                  selected
                    ? 'bg-white dark:bg-[#26221c] border-[#c96442]/50 dark:border-[#d97757]/50 shadow-xs'
                    : 'bg-white/60 dark:bg-[#1f1d19]/60 border-transparent hover:bg-white dark:hover:bg-[#26221c] hover:border-[#e5dfd5] dark:hover:border-[#2d2922]'
                }`}
              >
                <div className="w-7 h-7 rounded-lg bg-[#faf8f5] dark:bg-[#27241e] border border-[#ece5db] dark:border-[#38332a] flex items-center justify-center shrink-0">
                  {meta.icon}
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`text-sm font-medium truncate ${
                        selected
                          ? 'text-[#c96442] dark:text-[#d97757]'
                          : 'text-[#1a1916] dark:text-[#f4f2ed]'
                      }`}
                    >
                      {art.title}
                    </span>
                    {art.versions.length > 1 && (
                      <span className="shrink-0 text-[10px] px-1.5 py-px rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-500 font-mono">
                        v{(art.activeVersionIndex ?? 0) + 1}/{art.versions.length}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-neutral-400 dark:text-neutral-500 truncate font-mono">
                    {art.identifier}
                  </div>
                </div>

                <span className={`shrink-0 text-[10.5px] px-2 py-0.5 rounded border font-mono ${meta.badgeBg}`}>
                  {meta.label}
                </span>

                <span className="shrink-0 text-[11px] text-neutral-400 dark:text-neutral-500 font-mono w-24 text-right">
                  {formatTime(art.updatedAt || art.createdAt)}
                </span>

                <button
                  type="button"
                  data-testid="artifact-row-delete"
                  onClick={(e) => {
                    e.stopPropagation()
                    removeArt(art)
                  }}
                  className="shrink-0 opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 text-neutral-400 hover:text-red-600 dark:hover:text-red-400 rounded transition-all"
                  title={t.artifactDelete}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs select-none">
      <div
        className="w-full max-w-3xl max-h-[85vh] flex flex-col bg-white dark:bg-[#181613] rounded-2xl border border-[#e5dfd5] dark:border-[#2d2922] shadow-2xl overflow-hidden font-sans animate-in fade-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="h-14 px-6 flex items-center justify-between border-b border-[#e8e2d8] dark:border-[#27231c] shrink-0 bg-white/70 dark:bg-[#1f1d19]/70 backdrop-blur-md">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-lg bg-[#f0eae1] dark:bg-[#2b2721] flex items-center justify-center text-[#c96442] dark:text-[#d97757]">
              <Sparkles className="w-4 h-4" />
            </div>
            <h2 className="text-base font-semibold text-[#1a1916] dark:text-[#f5f3ee]">
              {t.artifactsLibrary}
            </h2>
            <span className="text-xs px-2 py-0.5 rounded-full bg-neutral-200/70 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 font-mono">
              {Object.keys(artifacts).length}
            </span>
          </div>

          <button
            type="button"
            onClick={closeGallery}
            className="p-1.5 text-neutral-400 hover:text-neutral-700 dark:hover:text-white rounded-lg hover:bg-neutral-200/50 dark:hover:bg-neutral-800 transition-colors cursor-pointer"
            title="Esc"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search Bar */}
        {Object.keys(artifacts).length > 0 && (
          <div className="px-6 py-3 border-b border-[#ece6dc] dark:border-[#26221c] bg-[#fdfcfb] dark:bg-[#151411]">
            <div className="relative flex items-center">
              <Search className="w-4 h-4 text-neutral-400 absolute left-3 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                autoFocus
                placeholder={t.artifactsSearchPlaceholder}
                className="w-full pl-9 pr-3 py-1.5 text-xs rounded-xl bg-white dark:bg-[#1e1c18] border border-[#e2dcd2] dark:border-[#332f28] text-neutral-800 dark:text-neutral-100 placeholder-neutral-400 focus:outline-none focus:border-[#c96442] transition-colors"
              />
            </div>
          </div>
        )}

        {/* Body: Row List or Empty State */}
        <div className="flex-1 overflow-y-auto p-4">
          {rows.length === 0 ? (
            <div className="py-16 flex flex-col items-center justify-center text-center">
              <div className="w-14 h-14 rounded-2xl bg-[#ede7dc] dark:bg-[#25221b] border border-[#ded7cb] dark:border-[#332e25] flex items-center justify-center text-neutral-400 mb-4 shadow-2xs">
                <PackageOpen className="w-7 h-7" />
              </div>
              <h3 className="text-sm font-semibold text-[#1a1916] dark:text-[#f5f3ee] mb-1">
                {searchQuery ? t.artifactsSearchEmpty : t.artifactsEmpty}
              </h3>
              <p className="text-xs text-neutral-500 dark:text-neutral-400 max-w-sm leading-relaxed">
                {searchQuery ? t.artifactsSearchEmptyHint : t.artifactsEmptyHint}
              </p>
            </div>
          ) : (
            <>
              {renderGroup(t.artifactGroupCurrent, currentGroup, 0)}
              {renderGroup(t.artifactGroupEarlier, earlierGroup, currentGroup.length)}
              <div className="px-1 pt-1 text-[10.5px] text-neutral-400 dark:text-neutral-500 font-mono border-t border-[#ece6dc] dark:border-[#26221c]">
                {t.artifactKeysHint}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
