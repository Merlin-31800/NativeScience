// Adapted from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { collectHeadings } from '../editor/headings'
import { useI18n } from '../i18n/locale'
import { IconClose, IconSearch } from './icons'
import { navLabels } from './nav-labels'
import { NavPageThumbs } from './NavPageThumbs'
import { foldCase } from './FindPanel'

type Tab = 'headings' | 'pages' | 'results'
const widthKey = 'aidocs.navWidth'
const limit = 500

// Search the current model only. Object boundaries consume their real ProseMirror
// offsets so selecting a hit after an inline image cannot jump into the image.
function matches(doc: PmNode, query: string) {
  const hits: Array<{ from: number; to: number; before: string; text: string; after: string }> = []
  const needle = foldCase(query)
  if (!needle) return hits
  doc.descendants((node, pos) => {
    if (hits.length >= limit) return false
    if (!node.isTextblock) return true
    let text = ''
    node.forEach((child) => {
      text += child.isText ? (child.text ?? '') : '\0'.repeat(child.nodeSize)
    })
    const folded = foldCase(text)
    for (
      let i = folded.indexOf(needle);
      i >= 0 && hits.length < limit;
      i = folded.indexOf(needle, i + needle.length)
    ) {
      const from = pos + 1 + i
      const end = i + needle.length
      hits.push({
        from,
        to: from + needle.length,
        before: text.slice(Math.max(0, i - 24), i),
        text: text.slice(i, end),
        after: text.slice(end, end + 24),
      })
    }
    return false
  })
  return hits
}

export const NavPane = memo(function NavPane({
  editor,
  doc,
  onClose,
  zoom,
  currentPage,
}: {
  editor: Editor
  doc: PmNode
  onClose: () => void
  zoom: number
  currentPage: number
}) {
  const { t, lang } = useI18n()
  const labels = navLabels(lang)
  const [width, setWidth] = useState(() => {
    const n = Number(localStorage.getItem(widthKey))
    return n >= 180 && n <= 560 ? n : 232
  })
  const drag = useRef<{ start: number; initial: number } | null>(null)
  const [tab, setTab] = useState<Tab>('headings')
  const [collapsed, setCollapsed] = useState(new Set<number>())
  const [cursor, setCursor] = useState(editor.state.selection.from)
  const [query, setQuery] = useState('')
  const [needle, setNeedle] = useState('')
  const [index, setIndex] = useState(-1)
  const headings = useMemo(() => collectHeadings(doc), [doc])
  const hits = useMemo(() => matches(doc, needle), [doc, needle])
  const hitPositions = useMemo(() => (needle ? hits.map((h) => h.from) : null), [needle, hits])
  useEffect(() => {
    const id = window.setTimeout(() => {
      setNeedle(query)
      setIndex(-1)
    }, 150)
    return () => window.clearTimeout(id)
  }, [query])
  useEffect(() => {
    const update = () => setCursor(editor.state.selection.from)
    editor.on('selectionUpdate', update)
    return () => {
      editor.off('selectionUpdate', update)
    }
  }, [editor])
  const jump = (i: number, focus: boolean) => {
    if (!hits.length || doc !== editor.state.doc || query !== needle) return
    const next = (i + hits.length) % hits.length
    const { from, to } = hits[next]
    const { view, state } = editor
    view.dispatch(state.tr.setSelection(TextSelection.create(doc, from, to)))
    const { node } = view.domAtPos(from)
    const target = node instanceof HTMLElement ? node : node.parentElement
    target?.scrollIntoView({ block: 'center' })
    if (focus) view.focus()
    setIndex(next)
  }
  const tabs = [
    ['headings', labels.TabHeadings],
    ['pages', labels.TabPages],
    ['results', labels.TabResults],
  ] as const
  let hiddenBelow = Infinity
  return (
    <aside className="nav-pane" style={{ width, maxWidth: '60%' }}>
      <div className="nav-pane-head">
        <span className="nav-pane-title">{t('appNavTitle')}</span>
        <button
          className="nav-pane-close"
          aria-label={t('appClose')}
          data-tip={t('appClose')}
          onClick={onClose}
        >
          <IconClose size={14} />
        </button>
      </div>
      <div className="nav-search">
        <IconSearch size={14} />
        <input
          className="nav-search-input"
          type="search"
          placeholder={labels.Search}
          aria-label={labels.Search}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setTab(e.target.value ? 'results' : 'headings')
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              jump(e.shiftKey ? (index < 0 ? -1 : index - 1) : index + 1, false)
            }
            if (e.key === 'Escape' && !query) onClose()
          }}
        />
        {needle && (
          <span className="nav-search-count">
            {hits.length === limit ? limit + '+' : hits.length}
          </span>
        )}
      </div>
      <div className="nav-tabs" role="tablist">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={'nav-tab' + (tab === id ? ' on' : '')}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="nav-body">
        {tab === 'headings' && (
          <div className="nav-tree" role="tree">
            {headings.map((h, i) => {
              if (h.level > hiddenBelow) return null
              const child = headings[i + 1]?.level > h.level
              const closed = child && collapsed.has(h.pos)
              hiddenBelow = closed ? h.level : Infinity
              const active = cursor > h.pos && cursor <= (headings[i + 1]?.pos ?? Infinity)
              const open = () => {
                const { state, view } = editor
                if (state.doc !== doc) return
                view.dispatch(state.tr.setSelection(TextSelection.near(doc.resolve(h.pos + 1), 1)))
                const dom = view.nodeDOM(h.pos)
                if (dom instanceof HTMLElement) dom.scrollIntoView({ block: 'start' })
                view.focus()
              }
              return (
                <div
                  key={h.pos}
                  className={'nav-row' + (active ? ' on' : '')}
                  data-tip={h.text}
                  role="treeitem"
                  tabIndex={0}
                  style={{ paddingLeft: 6 + (h.level - 1) * 14 }}
                  aria-level={h.level}
                  aria-selected={active}
                  aria-expanded={child ? !closed : undefined}
                  onClick={open}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') open()
                  }}
                >
                  <button
                    type="button"
                    className={'nav-twisty' + (!child ? ' leaf' : closed ? ' closed' : '')}
                    tabIndex={-1}
                    aria-label={closed ? labels.Expand : labels.Collapse}
                    aria-hidden={!child}
                    onClick={(e) => {
                      if (!child) return
                      e.stopPropagation()
                      const next = new Set(collapsed)
                      if (closed) next.delete(h.pos)
                      else next.add(h.pos)
                      setCollapsed(next)
                    }}
                  >
                    {child && (
                      <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden>
                        <path d="M1.5 1l4 3-4 3z" fill="currentColor" />
                      </svg>
                    )}
                  </button>
                  <span className="nav-row-text">{h.text}</span>
                </div>
              )
            })}
            {!headings.length && <div className="nav-empty">{t('appNavNoHeadings')}</div>}
          </div>
        )}
        {tab === 'pages' && (
          <NavPageThumbs
            editor={editor}
            width={width}
            zoom={zoom}
            currentPage={currentPage}
            layoutVersion={doc}
            hitPositions={hitPositions}
          />
        )}
        {tab === 'results' && (
          <div className="nav-results">
            {!hits.length && (
              <div className="nav-empty">{needle ? labels.NoResults : labels.SearchHint}</div>
            )}
            {hits.map((hit, i) => (
              <button
                key={hit.from}
                className={'nav-result' + (i === index ? ' on' : '')}
                onClick={() => jump(i, true)}
              >
                <span className="nav-result-ctx">{hit.before}</span>
                <mark>{hit.text}</mark>
                <span className="nav-result-ctx">{hit.after}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div
        className="nav-pane-resizer"
        onPointerDown={(e) => {
          drag.current = { start: e.clientX, initial: width }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (drag.current)
            setWidth(
              Math.min(560, Math.max(180, drag.current.initial + e.clientX - drag.current.start)),
            )
        }}
        onLostPointerCapture={() => {
          drag.current = null
          localStorage.setItem(widthKey, String(width))
        }}
      />
    </aside>
  )
})
