// Adapted from GenOffice Docs 0688a850 (Apache-2.0), Copyright 2026 Mainfunc, Inc.
import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { useI18n } from '../i18n/locale'
import { useModalKeys } from './modal-keys'
import { tocMarkLabels } from './mark-toc-labels'
import './mark-toc-entry.css'

type TocEntry = { text: string; id: string; level: number }
const request = 'word-mark-toc-entry'

export function requestTocMark(editor: Editor) {
  if (editor.isEditable && !editor.isDestroyed) editor.view.dom.dispatchEvent(new Event(request))
}

export function TocEntryController({ editor }: { editor: Editor }) {
  const [target, setTarget] = useState<{
    selected: string
    at: number
    doc: Editor['state']['doc']
  } | null>(null)
  useEffect(() => {
    const dom = editor.view.dom
    const open = () => {
      if (editor.isDestroyed || !editor.isEditable || editor.view.composing || !dom.isConnected)
        return
      const { doc, selection } = editor.state
      if (!(selection instanceof TextSelection) || !selection.$to.parent.inlineContent) return
      // Native keyboard extension may be one selectionchange ahead of the
      // editor transaction. Capture its range before the dialog takes focus.
      const range = dom.ownerDocument.getSelection()
      let { from, to } = selection
      if (
        range?.rangeCount === 1 &&
        !range.isCollapsed &&
        dom.contains(range.anchorNode) &&
        dom.contains(range.focusNode)
      ) {
        const part = range.getRangeAt(0)
        const a = editor.view.posAtDOM(part.startContainer, part.startOffset)
        const b = editor.view.posAtDOM(part.endContainer, part.endOffset)
        if (a >= 0 && b > a && b <= doc.content.size && doc.resolve(b).parent.inlineContent) {
          from = a
          to = b
        }
      }
      setTarget({ selected: doc.textBetween(from, to, ' ').trim(), at: to, doc })
    }
    const key = (e: KeyboardEvent) => {
      if (
        !navigator.platform.toLowerCase().includes('mac') ||
        !e.metaKey ||
        !e.altKey ||
        !e.shiftKey ||
        e.ctrlKey ||
        e.code !== 'KeyO' ||
        e.repeat ||
        e.isComposing ||
        e.defaultPrevented ||
        e.target !== dom ||
        !editor.isEditable
      )
        return
      e.preventDefault()
      open()
    }
    dom.addEventListener(request, open)
    dom.addEventListener('keydown', key, true)
    return () => {
      dom.removeEventListener(request, open)
      dom.removeEventListener('keydown', key, true)
    }
  }, [editor])
  if (!target) return null
  return (
    <MarkTocEntryDialog
      selected={target.selected}
      onClose={() => {
        setTarget(null)
        if (!editor.isDestroyed && editor.state.doc === target.doc) editor.commands.focus()
      }}
      onMark={({ text, id, level }) => {
        const entry = text.replace(/"/g, '').trim()
        if (
          !entry ||
          editor.isDestroyed ||
          !editor.isEditable ||
          !editor.view.dom.isConnected ||
          editor.state.doc !== target.doc ||
          !/^[A-Z]$/.test(id) ||
          !(level >= 1 && level <= 9)
        )
          return
        const tc = '"' + entry + '"' + (id === 'C' ? '' : ' \\f ' + id) + ' \\l ' + level
        const { tr, schema } = editor.state
        tr.insert(target.at, schema.nodes.docXeMark.create({ tc }))
        tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(target.at)))
        editor.view.dispatch(tr)
        editor.commands.focus()
      }}
    />
  )
}

const TABLE_IDS = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i))
const LEVELS = [1, 2, 3, 4, 5, 6, 7, 8, 9]

/** Word's Mark Table of Contents Entry: the entry's text, the table it is for and its level */
export function MarkTocEntryDialog({
  selected,
  onMark,
  onClose,
}: {
  /** the selected text, which the entry starts as */
  selected: string
  onMark: (entry: TocEntry) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [caption, text, id, mark] = tocMarkLabels()
  const keys = useModalKeys(onClose)
  const [entry, setEntry] = useState<TocEntry>({ text: selected, id: 'C', level: 1 })
  const set = (patch: Partial<TocEntry>) => setEntry((prev) => ({ ...prev, ...patch }))
  const ready = entry.text.trim() !== ''
  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form tco-dialog hlc-dialog mark-entry-dialog mark-toc-entry-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          if (!ready) return
          onClose()
          onMark(entry)
        }}
      >
        <h2>{caption}</h2>
        <div className="modal-row margin-row">
          <label>
            {text}
            <input
              type="text"
              name="entry"
              value={entry.text}
              autoFocus
              spellCheck={false}
              onChange={(e) => set({ text: e.target.value })}
            />
          </label>
        </div>
        <div className="modal-row margin-row">
          <label>
            {id}
            <select name="table" value={entry.id} onChange={(e) => set({ id: e.target.value })}>
              {TABLE_IDS.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('ribbonListLevel')}
            <select
              name="level"
              value={entry.level}
              onChange={(e) => set({ level: Number(e.target.value) })}
            >
              {LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="modal-actions">
          <span />
          <div className="tco-actions-right">
            <button type="button" onClick={onClose}>
              {t('ribbonCancel')}
            </button>
            <button type="submit" className="primary" disabled={!ready}>
              {mark}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
