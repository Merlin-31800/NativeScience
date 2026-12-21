// Derived from GenOffice Docs 0688a850 (Copyright 2026 Mainfunc, Inc., Apache-2.0).
// Modified for Native Science DW-001. 2026-12-20: restore focus and stage
// selection questions through document-bound consent only. Includes C1 Esc handling.
/**
 * Floating "Ask AI" entry on a text selection, plus the anchored popover that
 * captures one instruction — sent immediately (a normal selection-scoped run)
 * or queued as an anchored edit. Clicking a queued anchor in the document
 * re-opens the same popover in edit mode.
 *
 * Mounted at the app root with fixed positioning; ProseMirror's coordsAtPos
 * already speaks viewport coordinates. Positions refresh while the document
 * scrolls; outside clicks commit non-empty text into the queue (it stays
 * editable there) instead of discarding it.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useImeEnterGuard } from './ime-enter'
import {
  captureDocumentSelection, documentSelection, selectionMatchesDOM, stageQuestion, writingAvailability,
} from './DocumentWriting'
import type { Editor } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import { CellSelection } from '@tiptap/pm/tables'
import { useI18n, type StringKey } from '../i18n/locale'
import { AI_QUEUE_ANCHOR_CLICK, queueAnchorRange } from '../editor/ai-queue-anchors'
import { setInactiveSelectionShown } from '../editor/inactive-selection'
import {
  EDIT_INSTRUCTION_MAX,
  EDIT_QUEUE_MAX,
  truncate,
  type DocsEditQueueItem,
} from '../ai/edit-queue'

interface AnchorRect {
  left: number
  top: number
  right: number
  bottom: number
}

interface Props {
  editor: Editor
  queueFull: boolean
  getItem: (qid: string) => DocsEditQueueItem | undefined
  /** anchor the current selection and append to the queue */
  onQueueAdd: (text: string) => void
  onQueueUpdate: (qid: string, text: string) => void
  onQueueRemove: (qid: string) => void
}

type OpenState = { mode: 'new' } | { mode: 'edit'; qid: string }

const WIDTH = 340
const GAP = 8
const EDGE = 8
const EST_HEIGHT = 150

type SelectionKind = 'image' | 'chart' | 'table' | 'text'

/** Suggestions match what the AI can actually do to the selected element */
const CHIP_KEYS: Record<SelectionKind, StringKey[]> = {
  image: ['aiChipReplaceImage', 'aiChipRegenImage', 'aiChipImageCaption'],
  chart: ['aiChipChartData', 'aiChipChartTitle'],
  table: ['aiChipTableEdit', 'aiChipPolish', 'aiChipFixGrammar'],
  text: ['aiChipPolish', 'aiChipShorten', 'aiChipExpand', 'aiChipFixGrammar'],
}

function selectionKind(editor: Editor): SelectionKind {
  const sel = editor.state.selection
  if (sel instanceof CellSelection) return 'table'
  if (sel instanceof NodeSelection) {
    if (sel.node.type.name === 'docTable') return 'table'
    if (sel.node.type.name === 'docInlineImage' && !sel.node.attrs.rule) return 'image'
    if (sel.node.type.name === 'docProtected') {
      // native docx charts are passthrough blocks + chartDisplay; AI/UI-created ones are blockType 'chart'
      if (sel.node.attrs.chartDisplay) return 'chart'
      const blockType = sel.node.attrs.blockType as string
      if (blockType === 'image') return 'image'
      if (blockType === 'chart') return 'chart'
      if (blockType === 'table') return 'table'
    }
  }
  return 'text'
}

/** viewport rect of a PM position range */
function rangeRect(editor: Editor, from: number, to: number): AnchorRect | null {
  try {
    const a = editor.view.coordsAtPos(from)
    const b = editor.view.coordsAtPos(to)
    return {
      left: Math.min(a.left, b.left),
      top: Math.min(a.top, b.top),
      right: Math.max(a.right, b.right),
      bottom: Math.max(a.bottom, b.bottom),
    }
  } catch {
    return null // positions can be transiently unmappable mid-transaction
  }
}

export function AiAskPopover({
  editor,
  queueFull,
  getItem,
  onQueueAdd,
  onQueueUpdate,
  onQueueRemove,
}: Props): React.JSX.Element | null {
  const { t } = useI18n()
  const showAskTrigger = true // shell has no showAiAskTrigger preference yet
  const [trigger, setTrigger] = useState<{ left: number; top: number } | null>(null)
  const [open, setOpen] = useState<OpenState | null>(null)
  const [kind, setKind] = useState<SelectionKind>('text')
  const [text, setText] = useState('')
  const [rect, setRect] = useState<AnchorRect | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const ime = useImeEnterGuard()
  const origin = useRef<{
    doc: typeof editor.state.doc; from: number; to: number; anchor: number; selectionId?: string
  } | null>(null)
  const matchesSelection = () => {
    const state = editor.state
    return !!origin.current && origin.current.doc === state.doc &&
      origin.current.from === state.selection.from && origin.current.to === state.selection.to &&
      origin.current.anchor === state.selection.anchor && !editor.isDestroyed &&
      !editor.view.composing && editor.isEditable && editor.view.dom.isConnected
  }

  const openRef = useRef(open)
  openRef.current = open
  const textRef = useRef(text)
  textRef.current = text
  const queueFullRef = useRef(queueFull)
  queueFullRef.current = queueFull

  const anchorRect = useCallback((): AnchorRect | null => {
    const state = openRef.current
    if (!state) return null
    if (state.mode === 'edit') {
      const range = queueAnchorRange(editor.state, state.qid)
      return range ? rangeRect(editor, range.from, range.to) : null
    }
    const range = origin.current
    return range && matchesSelection() ? rangeRect(editor, range.from, range.to) : null
  }, [editor])

  // floating trigger follows the live selection while the editor is focused
  useEffect(() => {
    const update = () => {
      if (openRef.current) {
        setTrigger(null)
        return
      }
      if (!showAskTrigger) {
        setTrigger(null)
        return
      }
      const { empty, to } = editor.state.selection
      if (empty || !editor.isFocused || editor.view.composing) {
        setTrigger(null)
        return
      }
      const c = rangeRect(editor, to, to)
      if (!c) {
        setTrigger(null)
        return
      }
      setTrigger({ left: c.right + 6, top: c.bottom + 4 })
    }
    const hide = () => setTrigger(null)
    editor.on('selectionUpdate', update)
    editor.on('focus', update)
    editor.on('blur', hide)
    const scroller = editor.view.dom.closest('.editor-scroll')
    scroller?.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    // Recompute on every re-subscribe, in particular when the setting is
    // toggled: turning it off clears a stale position, and turning it back on
    // must not resurrect that position without a fresh selection event.
    update()
    return () => {
      editor.off('selectionUpdate', update)
      editor.off('focus', update)
      editor.off('blur', hide)
      scroller?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [editor, showAskTrigger, open])

  // clicking a queued anchor in the document re-opens the popover on that item
  useEffect(() => {
    const onAnchorClick = (e: Event) => {
      const qid = (e as CustomEvent<{ qid: string }>).detail?.qid
      const item = qid ? getItem(qid) : undefined
      if (!item || !editor.view.hasFocus() || !queueAnchorRange(editor.state, item.qid)) return
      setText(item.instruction)
      setOpen({ mode: 'edit', qid: item.qid })
      setTrigger(null)
    }
    window.addEventListener(AI_QUEUE_ANCHOR_CLICK, onAnchorClick)
    return () => window.removeEventListener(AI_QUEUE_ANCHOR_CLICK, onAnchorClick)
  }, [editor, getItem])

  // popover position follows scroll/resize; a vanished anchor closes it
  useLayoutEffect(() => {
    if (!open) return
    const update = () => setRect(anchorRect())
    update()
    const scroller = editor.view.dom.closest('.editor-scroll')
    scroller?.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      scroller?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [open, anchorRect, editor])

  // First open needs a layout pass to obtain rect before the input mounts.
  // Key by the opening, not the coordinates: scroll and resize must not
  // select a draft again or steal focus from a chip or keyboard control.
  const focusedOpening = useRef<OpenState | null>(null)
  useLayoutEffect(() => {
    const input = inputRef.current
    if (!open || !rect || !input?.isConnected || focusedOpening.current === open) return
    focusedOpening.current = open
    input.focus({ preventScroll: true })
    input.select()
  }, [open, rect])

  const close = useCallback(() => {
    openRef.current = null
    setRect(null)
    setOpen(null)
    setText('')
    setInactiveSelectionShown(editor, false)
  }, [editor])

  const dismiss = () => {
    const restore = open?.mode === 'edit' || matchesSelection()
    close()
    if (restore) queueMicrotask(() => {
      if (!editor.isDestroyed && editor.view.dom.isConnected && !openRef.current)
        editor.view.focus()
    })
  }

  useEffect(() => {
    if (!open) return
    const invalidate = () => {
      if (open.mode === 'new' ? !matchesSelection() : !queueAnchorRange(editor.state, open.qid)) close()
    }
    editor.on('transaction', invalidate)
    return () => { editor.off('transaction', invalidate) }
  }, [editor, open, close])

  /** outside click keeps whatever was typed: a new note lands in the queue, an edit is saved */
  const commitOrClose = useCallback(() => {
    const state = openRef.current
    const value = textRef.current.trim()
    if (state && value) {
      if (state.mode === 'edit') onQueueUpdate(state.qid, value)
      else if (!queueFullRef.current && matchesSelection()) onQueueAdd(value)
    }
    close()
  }, [onQueueAdd, onQueueUpdate, close])

  // Turning the switch off also dismisses a popover opened from the chip, but
  // keeps whatever was typed (same as an outside click). Editing an existing
  // queue anchor is a separate, explicit action and stays open.
  useEffect(() => {
    if (!showAskTrigger && openRef.current?.mode === 'new') commitOrClose()
  }, [showAskTrigger, commitOrClose])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (boxRef.current?.contains(e.target as Node)) return
      commitOrClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, commitOrClose])

  // the input takes the DOM selection with it: keep the targeted range visible while the popover is open
  const openFromSelection = () => {
    const { from, to, empty } = editor.state.selection
    if (editor.view.composing || !editor.isEditable || empty) return
    if (selectionKind(editor) === 'text' && !selectionMatchesDOM(editor)) return
    const item = documentSelection(editor) ?? captureDocumentSelection(editor)
    origin.current = { doc: editor.state.doc, from, to, anchor: editor.state.selection.anchor,
      selectionId: item?.anchor.selectionId }
    setText('')
    setKind(selectionKind(editor))
    setOpen({ mode: 'new' })
    setTrigger(null)
    setInactiveSelectionShown(editor, true)
  }

  const canSubmit = text.trim().length > 0 && (open?.mode === 'edit' || matchesSelection())
  const editItem = open?.mode === 'edit' ? getItem(open.qid) : undefined
  const ready = writingAvailability(editor) === 'READY' && !!origin.current?.selectionId

  const excerpt = (() => {
    if (!open) return ''
    if (open.mode === 'edit') {
      const range = queueAnchorRange(editor.state, open.qid)
      return range
        ? editor.state.doc.textBetween(range.from, range.to, ' ', ' ')
        : (editItem?.capturedText ?? '')
    }
    const { from, to } = editor.state.selection
    return editor.state.doc.textBetween(from, to, ' ', ' ')
  })()
    .replace(/\s+/g, ' ')
    .trim()

  let box: React.JSX.Element | null = null
  if (open && rect) {
    const height = boxRef.current?.offsetHeight ?? EST_HEIGHT
    const below = rect.bottom + GAP
    const above = rect.top - GAP - height
    const top =
      below + height <= window.innerHeight - EDGE
        ? below
        : above >= EDGE
          ? above
          : Math.max(EDGE, window.innerHeight - EDGE - height)
    const left = Math.min(
      Math.max(EDGE, (rect.left + rect.right) / 2 - WIDTH / 2),
      Math.max(EDGE, window.innerWidth - WIDTH - EDGE),
    )
    box = (
      <div
        ref={boxRef}
        className="ai-ask-pop"
        style={{ left, top, width: WIDTH }}
        role="dialog"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            e.stopPropagation()
            dismiss()
          }
        }}
      >
        <button
          type="button"
          className="ai-ask-pop-close"
          data-tip={t('appClose')}
          aria-label={t('appClose')}
          onClick={dismiss}
        >
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" aria-hidden>
            <path
              d="M6 6l12 12M18 6L6 18"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
        </button>
        <div className="ai-ask-pop-title">
          {t(open.mode === 'edit' ? 'aiAskEditTitle' : 'aiAskTitle')}
        </div>
        {excerpt && <div className="ai-ask-pop-sub">{truncate(excerpt, 60)}</div>}
        <input
          ref={inputRef}
          className="ai-ask-pop-input"
          value={text}
          maxLength={EDIT_INSTRUCTION_MAX}
          placeholder={t('aiAskPlaceholder')}
          onChange={(e) => setText(e.target.value)}
          onCompositionStart={ime.handleCompositionStart}
          onCompositionEnd={ime.handleCompositionEnd}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !ime.isImeConfirm(e.nativeEvent)) {
              e.preventDefault()
              if (!canSubmit) return
              if (open.mode === 'edit') {
                onQueueUpdate(open.qid, text.trim())
                close()
              } else if (ready && stageQuestion(editor, text.trim(), origin.current?.selectionId)) {
                close()
              } else if (!ready && !queueFull && matchesSelection()) {
                onQueueAdd(text.trim())
                close()
              }
            }
          }}
        />
        {open.mode === 'new' && (
          <div className="ai-ask-pop-chips">
            {CHIP_KEYS[kind].map((key) => (
              <button
                key={key}
                className="ai-ask-chip"
                // filling rather than submitting: the shorthand almost always wants a qualifier
                onClick={() => {
                  setText(t(key))
                  inputRef.current?.focus()
                }}
              >
                {t(key)}
              </button>
            ))}
          </div>
        )}
        <div className="ai-ask-pop-foot">
          {open.mode === 'edit' ? (
            <>
              <button
                className="ai-ask-cancel"
                onClick={() => {
                  onQueueRemove(open.qid)
                  close()
                }}
              >
                {t('ribbonGroupDelete')}
              </button>
              <button
                className="ai-ask-confirm"
                disabled={!canSubmit}
                onClick={() => {
                  onQueueUpdate(open.qid, text.trim())
                  close()
                }}
              >
                {t('aiAskUpdate')}
              </button>
            </>
          ) : (
            <>
              <button
                className="ai-ask-cancel"
                disabled={!canSubmit || !ready}
                onClick={() => {
                  if (stageQuestion(editor, text.trim(), origin.current?.selectionId)) close()
                }}
              >
                {t('aiAskSendNow')}
              </button>
              <button
                className="ai-ask-confirm"
                disabled={!canSubmit || queueFull}
                data-tip={queueFull ? t('aiQueueFullNotice', { max: EDIT_QUEUE_MAX }) : undefined}
                onClick={() => {
                  if (matchesSelection()) onQueueAdd(text.trim())
                  close()
                }}
              >
                {t('aiAskQueue')}
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <>
      {trigger && !open && showAskTrigger && (
        <button
          ref={triggerRef}
          className="ai-ask-trigger"
          style={{ left: trigger.left, top: trigger.top }}
          // keep the editor focused and the selection alive
          onMouseDown={(e) => e.preventDefault()}
          onClick={openFromSelection}
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden>
            <path
              d="M12 3l1.7 4.6L18 9.3l-4.3 1.7L12 15.6l-1.7-4.6L6 9.3l4.3-1.7L12 3zM19 15l.85 2.3L22 18.15l-2.15.85L19 21.3l-.85-2.3-2.15-.85 2.15-.85L19 15z"
              fill="currentColor"
            />
          </svg>
          {t('aiAskBtn')}
        </button>
      )}
      {box}
    </>
  )
}
