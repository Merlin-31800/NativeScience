// GenOffice Docs 0688a850 · Copyright 2026 Mainfunc, Inc. · Apache-2.0
// Native Science DW-001 RB: adapted keyboard, menu and command handling. See third-party/GenOffice-0688a850.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Command } from '@tiptap/pm/state'
import { insertRowsOrColumns } from '../editor/table-ops'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import {
  CellSelection,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  mergeCells,
  selectedRect,
  splitCell,
} from '@tiptap/pm/tables'
import { platformShortcuts } from '@genoffice/i18n'
import { Dropdown, isSymbolFontFamily, type DropdownOption } from '@genoffice/ui'
import { useI18n, type StringKey } from '../i18n/locale'
import { fontFamiliesFor, isEastAsianFontName } from '../font-list'
import { useSystemFontFamilies } from '../system-fonts'
import { cssFontFamily, textHasCjk } from '../line-metrics'
import { effectiveSizeHalfPoints } from '../editor/text-style-resolve'
import { recalcTableFormulas } from '../editor/table-formula'
import { FONT_SIZES, PT_TO_CHINESE_FONT_SIZE } from '../font-sizes'
import { menuKey } from '../shortcuts'
import { REVIEW_MENU_LABELS, pasteFromClipboard, PasteSpecial, setParaAttrs, activeParaAttrs } from './ribbon-tabs'
import { wordRangeAtCaret } from '../editor/comments'
import { applyRevisions, visibleRevisions, type RevisionFilter } from '../editor/revisions'
import { setCellNineAlign } from '../editor/cell-nine-align'
import { runUiOps } from '../ai/ops'
import { setSelectionAlign } from '../editor/direction'
import { IconSparkle } from './icons'
import { useModalKeys } from './modal-keys'

/**
 * Editor context menu (right click in the document body):
 * Cut/Copy/Paste · Font… · Paragraph… · Synonyms · Translate · Hyperlink… · New Comment.
 */

export interface ContextMenuState {
  x: number
  y: number
  /** src of the picture under the pointer, when the click landed on one */
  imageSrc?: string | null
  toc?: { at: number; doc: Editor['state']['doc'] }
}

interface EditorContextMenuProps {
  section?: { pageWidth: number; marginLeft: number; marginRight: number } | null
  editor: Editor
  menu: ContextMenuState
  onClose: () => void
  onFontDialog: () => void
  onParagraphDialog: () => void
  onLink: () => void
  onNewComment: () => void
  onViewImage: (src: string) => void
  onSaveImageAs: (src: string) => void
  onAiPreset: (instruction: string) => void
  /** List items: restart numbering / continue numbering (shown when the cursor is on a docListItem) */
  onRestartNumbering?: () => void
  onContinueNumbering?: () => void
  /** F9 update fields (shown when the cursor is on an inline field) */
  onUpdateFields?: () => void
  onUpdateToc?: (at: number) => void
  /** DW-001: the host can revoke access while a menu is still on screen. */
  revisions?: {
    filter: RevisionFilter
    any: boolean
    canApply: () => boolean
    onAll: (action: 'accept' | 'reject') => void
  } | null
}

/** target languages mirrored from the Review → Translate dropdown; the localized label also goes into the LLM prompt */
const TRANSLATE_TARGETS: Array<{ labelKey: StringKey }> = [
  { labelKey: 'appLangEnglish' },
  { labelKey: 'appLangSimplifiedChinese' },
  { labelKey: 'appLangJapanese' },
  { labelKey: 'appLangKorean' },
  { labelKey: 'appLangFrench' },
  { labelKey: 'appLangGerman' },
  { labelKey: 'appLangSpanish' },
]

const MENU_WIDTH = 240

// GenOffice Docs 0688a850 floating-z-order.ts:149. Both menus drop the
// old anchor on return to inline. A repeated choice must not create history.
export function setSelectedWrap(editor: Editor, wrap: string | null) {
  if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return
  const sel = editor.state.selection
  if (!(sel instanceof NodeSelection) || sel.node.type.name !== 'docProtected') return
  const attrs = sel.node.attrs
  const clear = wrap === null &&
    [attrs.imagePosH, attrs.imagePosV, attrs.imageOffsetXEmu, attrs.imageOffsetYEmu].some(v => v != null)
  if ((attrs.imageWrap ?? null) !== wrap || clear) {
    const placement = clear
      ? { imagePosH: null, imagePosV: null, imageOffsetXEmu: null, imageOffsetYEmu: null }
      : {}
    editor.commands.updateAttributes('docProtected', { imageWrap: wrap, ...placement })
  }
  editor.view.focus()
}

export function EditorContextMenu({
  section,
  editor,
  menu,
  onClose,
  onFontDialog,
  onParagraphDialog,
  onLink,
  onNewComment,
  onViewImage,
  onSaveImageAs,
  onAiPreset,
  onRestartNumbering,
  onContinueNumbering,
  onUpdateFields,
  onUpdateToc,
  revisions,
}: EditorContextMenuProps) {
  const { t, lang } = useI18n()
  const [special, setSpecial] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const [submenu, setSubmenu] = useState<string | null>(null)

  const { from, to } = editor.state.selection
  const hasSelection = from !== to
  const canComment = hasSelection || wordRangeAtCaret(editor) !== null
  const canEdit = editor.isEditable
  const columnLimit = section ? (section.pageWidth - section.marginLeft - section.marginRight) / 15 : 0
  const canInsertTablePart = (where: Parameters<typeof insertRowsOrColumns>[1]) =>
    canEdit && !editor.isDestroyed && editor.isEditable && !editor.view.composing &&
    !editor.storage.trackChanges?.enabled && (where === 'above' || where === 'below' || (Number.isFinite(columnLimit) && columnLimit > 0))
  // Freeze the authority and pointer target together for this menu lifetime.
  // A later render must never authorize an action on a different document.
  const captureReview = () => {
    if (typeof revisions?.canApply !== 'function' || !revisions.filter || menu.imageSrc ||
        editor.isDestroyed || !editor.isEditable) return { menu, grant: null }
    const doc = editor.state.doc
    const filter = { ...revisions.filter, hiddenAuthors: [...revisions.filter.hiddenAuthors] }
    const hit = editor.view.posAtCoords({ left: menu.x, top: menu.y })
    const target = hit && visibleRevisions(doc, filter).find(r => r.from <= hit.pos && hit.pos < r.to)
    return { menu, grant: { ...revisions, editor, doc, filter, target } }
  }
  const [snapshot, setSnapshot] = useState(captureReview)
  if (menu !== snapshot.menu) setSnapshot(captureReview())
  const grant = snapshot.grant
  useLayoutEffect(() => {
    // Loading another document can remove just the revision rows. Retire the
    // entire old menu so a click cannot land on a different command instead.
    if (grant && snapshot.menu === menu &&
        (!revisions || grant.editor !== editor || editor.isDestroyed || grant.doc !== editor.state.doc))
      onClose()
  }, [editor, editor.state.doc, grant, menu, onClose, revisions, snapshot.menu])
  const decide = (action: 'accept' | 'reject', all: boolean) => {
    if (!grant || snapshot.menu !== menu || !revisions || grant.editor !== editor ||
        editor.isDestroyed || !editor.isEditable || editor.view.composing ||
        editor.state.doc !== grant.doc || grant.canApply() !== true) return
    if (all) {
      if (grant.any) grant.onAll?.(action)
    } else if (grant.target) {
      applyRevisions(editor, [grant.target], action)
      editor.view.focus()
    }
  }
  const selectedText = hasSelection ? editor.state.doc.textBetween(from, to, ' ').trim() : ''
  // Synonyms targets a word / short phrase, not long selections
  const synonymText = selectedText.length > 0 && selectedText.length <= 20 ? selectedText : ''

  // Spelling suggestions at cursor
  const caretWordRange = wordRangeAtCaret(editor)
  const targetWordRange = hasSelection ? { from, to } : caretWordRange
  const targetWord = targetWordRange
    ? editor.state.doc.textBetween(targetWordRange.from, targetWordRange.to).trim()
    : ''

  const [spellSuggestions, setSpellSuggestions] = useState<string[]>([])

  useEffect(() => {
    if (!targetWord || targetWord.length < 2 || !/^[A-Za-z'-]+$/.test(targetWord)) {
      setSpellSuggestions([])
      return
    }
    try {
      const suggestions = (window.desktop as any)?.getWordSuggestions?.(targetWord)
      if (suggestions && suggestions.length > 0) {
        setSpellSuggestions(suggestions.slice(0, 5))
        return
      }
    } catch {}

    const COMMON_TYPOS: Record<string, string[]> = {
      teh: ['the'],
      recieve: ['receive'],
      seperate: ['separate'],
      occured: ['occurred'],
      untill: ['until'],
      definately: ['definitely'],
      goverment: ['government'],
      truely: ['truly'],
      beleive: ['believe'],
      wierd: ['weird'],
      accomodate: ['accommodate'],
      wich: ['which', 'witch'],
      thier: ['their', 'there'],
      adress: ['address'],
      wrok: ['work'],
      helo: ['hello', 'help'],
      docment: ['document'],
    }
    const lower = targetWord.toLowerCase()
    if (COMMON_TYPOS[lower]) {
      const isUpper = targetWord[0] === targetWord[0].toUpperCase() && targetWord[0] !== lower[0]
      setSpellSuggestions(
        COMMON_TYPOS[lower].map((s) => (isUpper ? s[0].toUpperCase() + s.slice(1) : s))
      )
    } else {
      setSpellSuggestions([])
    }
  }, [targetWord])

  const applySpellCorrection = (correction: string) => {
    if (!targetWordRange) return
    editor.chain().focus().setTextSelection(targetWordRange).insertContent(correction).run()
  }

  // Place both levels in viewport coordinates. A tall table menu scrolls,
  // while its fixed child can flip to the left and remains keyboard reachable.
  useLayoutEffect(() => {
    const root = ref.current
    if (!root || special) return
    const place = () => {
      const host = root.closest('[data-word-host]')?.getBoundingClientRect()
      const left = Math.max(0, host?.left ?? 0) + 6
      const right = Math.min(innerWidth, host?.right ?? innerWidth) - 6
      const top = Math.max(0, host?.top ?? 0) + 6
      const bottom = Math.min(innerHeight, host?.bottom ?? innerHeight) - 6
      const position = (panel: HTMLElement, x: number, y: number, flip?: number) => {
        panel.style.position = 'fixed'
        panel.style.boxSizing = 'border-box'
        panel.style.maxHeight = Math.max(0, bottom - top) + 'px'
        panel.style.maxWidth = Math.max(0, right - left) + 'px'
        panel.style.minWidth = Math.min(flip == null ? MENU_WIDTH : 150, right - left) + 'px'
        panel.style.overflow = 'auto'
        const box = panel.getBoundingClientRect()
        const start = flip != null && x + box.width > right ? flip - box.width : x
        panel.style.left = Math.max(left, Math.min(start, right - box.width)) + 'px'
        panel.style.top = Math.max(top, Math.min(y, bottom - box.height)) + 'px'
      }
      position(root, menu.x, menu.y)
      const child = root.querySelector<HTMLElement>('.ctx-submenu')
      const parent = child?.parentElement?.getBoundingClientRect()
      if (child && parent) position(child, parent.right - 4, parent.top - 5, parent.left + 4)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(root)
    root.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      root.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
    }
  }, [menu, special, submenu])

  useLayoutEffect(() => {
    if (special) return
    setSubmenu(null)
    ref.current?.focus({ preventScroll: true })
  }, [menu, special])

  useEffect(() => {
    if (special) return
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', onClose)
    // shell tab-strip presses never reach this document; the preload relays
    // them (app:chrome-pressed) so the menu still dismisses
    const offChrome = window.desktop?.onChromePressed?.(onClose)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', onClose)
      offChrome?.()
    }
  }, [onClose, special])

  const run = (action: () => void) => () => {
    onClose()
    action()
  }

  // ---- table section (shown when the cursor is inside a table, Word parity) ----
  // the move handle selects the whole table as a NodeSelection, which isInTable
  // does not treat as "inside" — the menu must still offer the table commands then
  const tableSelected =
    editor.state.selection instanceof NodeSelection &&
    editor.state.selection.node.type.name === 'docTable'
  const inTable = isInTable(editor.state) || tableSelected
  /** cell commands can't run on a whole-table NodeSelection: drop the caret into the first cell */
  const enterFirstCell = () => {
    const sel = editor.state.selection
    if (sel instanceof NodeSelection && sel.node.type.name === 'docTable') {
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(sel.from + 1))),
      )
    }
  }
  const runTable = (command: Command) => {
    if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return
    editor.view.focus()
    enterFirstCell()
    command(editor.state, editor.view.dispatch)
  }
  /** anchor cell of the current selection (top-left of a multi-cell selection) */
  const anchorCellPos = (): number | null => {
    if (!inTable) return null
    enterFirstCell()
    const rect = selectedRect(editor.state)
    return rect.tableStart + rect.map.map[rect.top * rect.map.width + rect.left]
  }
  const selectRowOrColumn = (kind: 'row' | 'column') => {
    const pos = anchorCellPos()
    if (pos === null) return
    const $cell = editor.state.doc.resolve(pos)
    const selection =
      kind === 'row' ? CellSelection.rowSelection($cell) : CellSelection.colSelection($cell)
    editor.view.focus()
    editor.view.dispatch(editor.state.tr.setSelection(selection))
  }
  const selectWholeTable = () => {
    const { $from } = editor.state.selection
    for (let depth = $from.depth; depth >= 1; depth--) {
      if ($from.node(depth).type.name === 'docTable') {
        editor.view.focus()
        editor.view.dispatch(
          editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, $from.before(depth))),
        )
        return
      }
    }
  }

  const protAttrs = editor.getAttributes('docProtected')
  const isImage = protAttrs?.blockType === 'image'
  const isFloating =
    isImage ||
    (Array.isArray(protAttrs?.textboxes) && (protAttrs.textboxes as unknown[]).length > 0)
  const currentWrap = (protAttrs?.imageWrap as string | null) ?? null
  // Stacking order among overlapping floating pictures. z-order only has a
  // visible effect on floating (front/behind) images, so the menu enables it
  // there; a bring-forward on an inline image also floats it (Word parity).
  const currentZOrder = Number((protAttrs?.imageZOrder as number | null) ?? 0)
  const isFloatingWrap = currentWrap === 'front' || currentWrap === 'behind'
  const setZOrder = (z: number) => {
    const attrs: Record<string, unknown> = { imageZOrder: z }
    // an inline image has no paint order; floating it (in front) makes the
    // reorder meaningful, matching Word's "Bring to Front" on an inline picture
    if (!isFloatingWrap) attrs.imageWrap = 'front'
    editor.chain().focus().updateAttributes('docProtected', attrs).run()
  }
  /** z-order of every floating anchor in the document (Word's to-front/to-back are document-global) */
  const floatingZOrders = (): number[] => {
    const zs: number[] = [currentZOrder]
    editor.state.doc.descendants((n) => {
      if (
        n.type.name === 'docProtected' &&
        (n.attrs.imageWrap === 'front' || n.attrs.imageWrap === 'behind')
      )
        zs.push(Number(n.attrs.imageZOrder ?? 0))
    })
    return zs
  }
  const bringToFront = () => setZOrder(Math.max(...floatingZOrders()) + 1)
  const sendToBack = () => setZOrder(Math.min(...floatingZOrders()) - 1)
  const bringForward = () => setZOrder(currentZOrder + 1)
  const sendBackward = () => setZOrder(currentZOrder - 1)

  const clipboard = (action: 'cut' | 'copy' | 'paste') => {
    if (editor.isDestroyed || editor.view.composing || (action !== 'copy' && !editor.isEditable)) return
    if (action === 'paste') return void pasteFromClipboard(editor)
    if (editor.state.selection.empty) return
    editor.view.focus()
    document.execCommand(action)
  }

  const dismiss = () => {
    onClose()
    if (!editor.isDestroyed && editor.view.dom.isConnected) editor.view.focus()
  }

  const focusChild = (button: HTMLButtonElement) => {
    const key = button.dataset.submenu
    if (!key || button.disabled) return
    setSubmenu(key)
    requestAnimationFrame(() => {
      if (!button.isConnected) return
      button.parentElement?.querySelector<HTMLButtonElement>('.ctx-submenu button:enabled')?.focus()
    })
  }

  const item = (
    label: string,
    opts: {
      key?: string
      disabled?: boolean
      onClick?: () => void
      submenuKey?: string
      ai?: boolean
      className?: string
    },
  ) => (
    <button
      className={opts.className ? `ctx-item ${opts.className}` : 'ctx-item'}
      role="menuitem"
      data-submenu={opts.submenuKey}
      aria-haspopup={opts.submenuKey ? 'menu' : undefined}
      aria-expanded={opts.submenuKey ? submenu === opts.submenuKey : undefined}
      disabled={opts.disabled}
      data-tip={opts.ai ? t('appAiBadgeTip') : undefined}
      onMouseEnter={() => setSubmenu(opts.disabled ? null : opts.submenuKey ?? null)}
      onClick={opts.submenuKey ? (event) => focusChild(event.currentTarget) : opts.onClick}
    >
      <span className="ctx-label">{label}</span>
      {opts.ai && (
        <span className="copilot-badge copilot-badge-menu">
          <IconSparkle size={10} />
        </span>
      )}
      {opts.key && <span className="ctx-key">{platformShortcuts(opts.key)}</span>}
      {opts.submenuKey && <span className="ctx-arrow">›</span>}
    </button>
  )

  if (special) return <PasteSpecial editor={editor} onClose={onClose} />
  return (
    <div
      ref={ref}
      className="ctx-menu"
      tabIndex={-1}
      role="menu"
      onKeyDown={(event) => {
        const target = event.target
        if (!(target instanceof HTMLElement)) return
        const child = target.closest<HTMLElement>('.ctx-submenu')
        const panel = child ?? event.currentTarget
        const closeLevel = () => {
          if (!child) return dismiss()
          child.parentElement?.querySelector<HTMLButtonElement>('button[data-submenu]')?.focus()
          setSubmenu(null)
        }
        if (event.key === 'Tab') {
          event.preventDefault()
          dismiss()
          return
        }
        if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.nativeEvent.isComposing) {
          if (event.key === 'ArrowLeft' && child) {
            event.preventDefault()
            closeLevel()
            return
          }
          if (event.key === 'ArrowRight' && target instanceof HTMLButtonElement) {
            event.preventDefault()
            focusChild(target)
            return
          }
        }
        const items = Array.from(panel.querySelectorAll<HTMLButtonElement>(
          ':scope > button, :scope > .ctx-item-wrap > button',
        ))
        menuKey(event, target, items, closeLevel)
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Word-style Top Spelling Suggestions */}
      {spellSuggestions.length > 0 && canEdit && (
        <>
          <div style={{ padding: '4px 14px', fontSize: 11, color: 'var(--text-dim)', fontWeight: 600 }}>
            拼写建议 (Spelling)
          </div>
          {spellSuggestions.map((sug) =>
            item(sug, {
              className: 'ctx-spelling-suggestion',
              onClick: run(() => applySpellCorrection(sug)),
            })
          )}
          <div className="ctx-sep" />
        </>
      )}

      {menu.imageSrc && (
        <>
          {item(t('appViewImage'), { onClick: run(() => onViewImage(menu.imageSrc!)) })}
          {item(t('appSaveImageAs'), { onClick: run(() => onSaveImageAs(menu.imageSrc!)) })}
          <div className="ctx-sep" />
        </>
      )}
      {item(t('appCut'), {
        key: '⌘X',
        disabled: !hasSelection || !canEdit,
        onClick: run(() => void clipboard('cut')),
      })}
      {item(t('appCopy'), {
        key: '⌘C',
        disabled: !hasSelection,
        onClick: run(() => void clipboard('copy')),
      })}
      {item(t('appPaste'), {
        key: '⌘V',
        disabled: !canEdit,
        onClick: run(() => void clipboard('paste')),
      })}
      {!menu.imageSrc && !inTable && item(lang.startsWith('zh') ? '选择性粘贴…' : 'Paste Special…', {
        disabled: !canEdit,
        onClick: () => setSpecial(true),
      })}
      {item(t('appPastePlain'), {
        disabled: !canEdit,
        onClick: run(() => void pasteFromClipboard(editor, 'text')),
      })}
      <div className="ctx-sep" />
      {item(t('appFontMenu'), { key: '⌘D', disabled: !canEdit, onClick: run(onFontDialog) })}
      {item(t('appParagraphMenu'), { key: '⌥⌘M', disabled: !canEdit, onClick: run(onParagraphDialog) })}
      {!menu.imageSrc && menu.toc && (
        <>
          <div className="ctx-sep" />
          {item(t('ribbonTocUpdate'), {
            disabled: !canEdit || !onUpdateToc || editor.state.doc !== menu.toc.doc,
            onClick: run(() => {
              const target = menu.toc
              if (!target || editor.isDestroyed || !editor.isEditable || editor.view.composing ||
                  editor.state.doc !== target.doc) return
              onUpdateToc?.(target.at)
            }),
          })}
        </>
      )}
      {inTable && (
        <>
          <div className="ctx-sep" />
          <div className="ctx-item-wrap" onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setSubmenu(null) }}>
            {item(t('ribbonInsert'), { submenuKey: 'tableInsert', disabled: !canEdit })}
            {submenu === 'tableInsert' && canEdit && (
              <div className="ctx-submenu" role="menu">
                {(
                  [
                    ['ribbonInsertAbove', 'above'],
                    ['ribbonInsertBelow', 'below'],
                    ['ribbonInsertLeft', 'left'],
                    ['ribbonInsertRight', 'right'],
                  ] as const
                ).map(([labelKey, where]) => (
                  <button
                    key={labelKey}
                    className="ctx-item"
                    disabled={!canInsertTablePart(where)}
                    onClick={run(() => {
                      if (canInsertTablePart(where)) runTable(insertRowsOrColumns(1, where, columnLimit))
                    })}
                  >
                    <span className="ctx-label">{t(labelKey)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="ctx-item-wrap" onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setSubmenu(null) }}>
            {item(t('ribbonTableDeleteMenu'), { submenuKey: 'tableDelete', disabled: !canEdit })}
            {submenu === 'tableDelete' && canEdit && (
              <div className="ctx-submenu" role="menu">
                {(
                  [
                    ['ribbonDeleteRow', deleteRow],
                    ['ribbonDeleteColumn', deleteColumn],
                    ['ribbonDeleteTable', deleteTable],
                  ] as Array<[StringKey, Command]>
                ).map(([labelKey, command]) => (
                  <button
                    key={labelKey}
                    className="ctx-item"
                    onClick={run(() => runTable(command))}
                  >
                    <span className="ctx-label">{t(labelKey)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="ctx-item-wrap" onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setSubmenu(null) }}>
            {item(t('ribbonSelect'), { submenuKey: 'tableSelect' })}
            {submenu === 'tableSelect' && (
              <div className="ctx-submenu" role="menu">
                <button className="ctx-item" onClick={run(() => selectRowOrColumn('row'))}>
                  <span className="ctx-label">{t('ribbonSelectRow')}</span>
                </button>
                <button className="ctx-item" onClick={run(() => selectRowOrColumn('column'))}>
                  <span className="ctx-label">{t('ribbonSelectColumn')}</span>
                </button>
                <button className="ctx-item" onClick={run(selectWholeTable)}>
                  <span className="ctx-label">{t('ribbonSelectTable')}</span>
                </button>
              </div>
            )}
          </div>
          {item(t('ribbonMergeCells'), {
            disabled: !canEdit || !mergeCells(editor.state),
            onClick: run(() => runTable(mergeCells)),
          })}
          {item(t('ribbonSplitCells'), {
            disabled: !canEdit || !splitCell(editor.state),
            onClick: run(() => runTable(splitCell)),
          })}
          <div className="ctx-item-wrap">
            {item(REVIEW_MENU_LABELS[lang].cell, {
              submenuKey: 'tableAlign',
              disabled: !canEdit || tableSelected || !!editor.storage.trackChanges?.enabled,
            })}
            {submenu === 'tableAlign' && canEdit && !tableSelected && (
              <div className="ctx-submenu" role="menu">
                {(['top', 'center', 'bottom'] as const).map(v =>
                  (['left', 'center', 'right'] as const).map(h => (
                    <button className="ctx-item" role="menuitem" key={v + h}
                      onClick={run(() => {
                        if (setCellNineAlign(editor, { v, h }) === 'ok') editor.view.focus()
                      })}>
                      <span className="ctx-label">
                        {t(v === 'top' ? 'ribbonAlignTop' : v === 'center' ? 'ribbonAlignMiddle' : 'ribbonAlignBottom')}
                        {' + '}
                        {t(h === 'left' ? 'appAlignLeft' : h === 'center' ? 'appAlignCenter' : 'appAlignRight')}
                      </span>
                    </button>
                  )),
                )}
              </div>
            )}
          </div>
          {canEdit && (
            <>
              {item(t('appTableRecalc'), {
                onClick: run(() => {
                  recalcTableFormulas(editor)
                }),
              })}
            </>
          )}
        </>
      )}
      {editor.isActive('instrField') && onUpdateFields && (
        <>
          <div className="ctx-sep" />
          {item(t('appUpdateField'), { key: 'F9', disabled: !canEdit, onClick: run(() => onUpdateFields()) })}
        </>
      )}
      {canEdit && revisions && grant?.target && (
        <>
          <div className="ctx-sep" />
          {item(t('appAcceptRevision'), { onClick: run(() => decide('accept', false)) })}
          {item(t('appRejectRevision'), { onClick: run(() => decide('reject', false)) })}
        </>
      )}
      {canEdit && revisions && grant?.any && (
        <>
          <div className="ctx-sep" />
          {item(t('ribbonAcceptAll'), { onClick: run(() => decide('accept', true)) })}
          {item(t('ribbonRejectAll'), { onClick: run(() => decide('reject', true)) })}
        </>
      )}
      {editor.isActive('docListItem') && !!editor.getAttributes('docListItem').numId && (
        <>
          <div className="ctx-sep" />
          {item(t('appRestartNumbering'), {
            disabled: !canEdit || !onRestartNumbering,
            onClick: run(() => onRestartNumbering?.()),
          })}
          {item(t('appContinueNumbering'), {
            disabled: !canEdit || !onContinueNumbering,
            onClick: run(() => onContinueNumbering?.()),
          })}
        </>
      )}
      <div className="ctx-sep" />
      {item(t('appSynonyms'), {
        disabled: !synonymText,
        ai: true,
        onClick: run(() => onAiPreset(t('appSynonymsPrompt', { text: synonymText }))),
      })}
      <div className="ctx-item-wrap" onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setSubmenu(null) }}>
        {item(t('appTranslate'), { disabled: !hasSelection, submenuKey: 'translate', ai: true })}
        {submenu === 'translate' && hasSelection && (
          <div className="ctx-submenu" role="menu">
            {TRANSLATE_TARGETS.map((target) => (
              <button
                key={target.labelKey}
                className="ctx-item"
                onClick={run(() =>
                  onAiPreset(
                    t('appTranslateSelectionPrompt', {
                      lang: t(target.labelKey),
                      text: selectedText,
                    }),
                  ),
                )}
              >
                <span className="ctx-label">
                  {t('appTranslateTo', { lang: t(target.labelKey) })}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      {isFloating && canEdit && (
        <>
          <div className="ctx-sep" />
          <div className="ctx-item-wrap" onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setSubmenu(null) }}>
            {item(t('appWrapTextMenu'), { submenuKey: 'wrap' })}
            {submenu === 'wrap' && (
              <div className="ctx-submenu" role="menu">
                {WRAP_OPTIONS.map((opt) => (
                  <button
                    key={String(opt.value)}
                    className="ctx-item"
                    onClick={run(() => setSelectedWrap(editor, opt.value))}
                  >
                    <span className="ctx-label">
                      {currentWrap === opt.value ? '✓ ' : ''}
                      {t(opt.labelKey)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="ctx-item-wrap" onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setSubmenu(null) }}>
            {item(t('appArrangeMenu'), { submenuKey: 'arrange' })}
            {submenu === 'arrange' && (
              <div className="ctx-submenu" role="menu">
                <button className="ctx-item" onClick={run(bringToFront)}>
                  <span className="ctx-label">{t('appBringToFront')}</span>
                </button>
                <button className="ctx-item" onClick={run(bringForward)}>
                  <span className="ctx-label">{t('appBringForward')}</span>
                </button>
                <button className="ctx-item" onClick={run(sendBackward)}>
                  <span className="ctx-label">{t('appSendBackward')}</span>
                </button>
                <button className="ctx-item" onClick={run(sendToBack)}>
                  <span className="ctx-label">{t('appSendToBack')}</span>
                </button>
              </div>
            )}
          </div>
        </>
      )}
      <div className="ctx-sep" />
      {item(t('appHyperlinkMenu'), { key: '⌘K', disabled: !canEdit, onClick: run(onLink) })}
      {item(t('appNewComment'), { disabled: !canComment, onClick: run(onNewComment) })}
    </div>
  )
}

/** Wrap options from Word's image context menu (inline/square/top-bottom/behind text/in front of text); shared with the Picture Format tab */
export const WRAP_OPTIONS: Array<{ labelKey: StringKey; value: string | null }> = [
  { labelKey: 'appWrapInline', value: null },
  { labelKey: 'appWrapSquareLeft', value: 'square-left' },
  { labelKey: 'appWrapSquareRight', value: 'square-right' },
  { labelKey: 'appWrapTopBottom', value: 'topBottom' },
  { labelKey: 'appWrapBehind', value: 'behind' },
  { labelKey: 'appWrapFront', value: 'front' },
]

/* ================= Font dialog ================= */


const FONT_STYLES: Array<{ key: string; nameKey: StringKey }> = [
  { key: 'regular', nameKey: 'appFontRegular' },
  { key: 'italic', nameKey: 'appFontItalic' },
  { key: 'bold', nameKey: 'appFontBold' },
  { key: 'boldItalic', nameKey: 'appFontBoldItalic' },
]

export function FontDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const { t, lang } = useI18n()
  const modalKeys = useModalKeys(onClose)
  const fontFamilies = fontFamiliesFor(lang)
  const { families: systemFontFamilies, load: loadSystemFonts } = useSystemFontFamilies()
  // the dialog opens from a click, so activation is still live here
  useEffect(() => loadSystemFonts(), [loadSystemFonts])
  const textAttrs = editor.getAttributes('docTextStyle')
  const initialStyle = editor.isActive('bold')
    ? editor.isActive('italic')
      ? 'boldItalic'
      : 'bold'
    : editor.isActive('italic')
      ? 'italic'
      : 'regular'

  const [font, setFont] = useState(
    (textAttrs.font as string | null) ?? (textAttrs.fontAscii as string | null) ?? '',
  )
  const [size, setSize] = useState(
    textAttrs.sizeHalfPoints ? Number(textAttrs.sizeHalfPoints) / 2 : 11,
  )
  const [style, setStyle] = useState<string>(initialStyle)
  const [color, setColor] = useState(`#${(textAttrs.color as string | null) ?? '000000'}`)
  // the input has no "unset" state: an untouched swatch keeps the run's colour as it was
  const [colorTouched, setColorTouched] = useState(false)
  const [underline, setUnderline] = useState(editor.isActive('underline'))
  const [strike, setStrike] = useState(editor.isActive('strike'))
  const [vertAlign, setVertAlign] = useState<string>((textAttrs.vertAlign as string | null) ?? '')

  const apply = () => {
    if (!editor.isEditable) {
      onClose()
      return
    }
    let chain = editor
      .chain()
      .focus()
      .setMark('docTextStyle', {
        color: colorTouched
          ? color.replace('#', '').toUpperCase()
          : ((textAttrs.color as string | null) ?? null),
        sizeHalfPoints: Math.round(size * 2),
        // picks target only their script's rFonts slot; the other slot survives
        ...(!font
          ? { font: null, fontAscii: null }
          : isEastAsianFontName(font)
            ? { font }
            : { fontAscii: font }),
        highlight: textAttrs.highlight ?? null,
        vertAlign: vertAlign || null,
      })
    const wantBold = style === 'bold' || style === 'boldItalic'
    const wantItalic = style === 'italic' || style === 'boldItalic'
    chain = wantBold ? chain.setMark('bold') : chain.unsetMark('bold')
    chain = wantItalic ? chain.setMark('italic') : chain.unsetMark('italic')
    chain = underline ? chain.setMark('underline') : chain.unsetMark('underline')
    chain = strike ? chain.setMark('strike') : chain.unsetMark('strike')
    chain.run()
    onClose()
  }

  return (
    <div
      className="modal-backdrop"
      ref={modalKeys.ref}
      onKeyDown={modalKeys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal">
        <h2>{t('appFontDialogTitle')}</h2>
        <div className="font-dialog-row">
          <label>
            {t('appFontFamilyLabel')}
            <Dropdown
              value={font}
              ariaLabel={t('appFontFamilyLabel')}
              options={[
                { value: '', label: t('appDefaultBodyFont') } as DropdownOption,
                ...fontFamilies.map((f): DropdownOption => ({
                  value: f,
                  label: f,
                  render: <span style={{ fontFamily: cssFontFamily(f) }}>{f}</span>,
                })),
                ...systemFontFamilies.map((f): DropdownOption => ({
                  value: f,
                  label: f,
                  render: (
                    // symbol fonts would render their own name as pictographs
                    <span
                      style={{
                        fontFamily: isSymbolFontFamily(f) ? undefined : cssFontFamily(f),
                      }}
                    >
                      {f}
                    </span>
                  ),
                })),
                ...(font && !fontFamilies.includes(font) && !systemFontFamilies.includes(font)
                  ? [{ value: font, label: font } as DropdownOption]
                  : []),
              ]}
              onPick={setFont}
            />
          </label>
          <label>
            {t('appFontStyleLabel')}
            <Dropdown
              value={style}
              ariaLabel={t('appFontStyleLabel')}
              options={FONT_STYLES.map((s) => ({ value: s.key, label: t(s.nameKey) }))}
              onPick={setStyle}
            />
          </label>
          <label>
            {t('appFontSizeLabel')}
            <Dropdown
              value={String(size)}
              ariaLabel={t('appFontSizeLabel')}
              options={[
                ...(!FONT_SIZES.includes(size) ? [String(size)] : []),
                ...FONT_SIZES.map(String),
              ].map((s) => {
                const ptNum = Number(s)
                const zh =
                  lang == null || lang.startsWith('zh')
                    ? PT_TO_CHINESE_FONT_SIZE[ptNum]
                    : undefined
                return { value: s, label: zh ? `${zh} (${s})` : s }
              })}
              onPick={(v) => setSize(Number(v))}
            />
          </label>
        </div>
        <div className="font-dialog-row">
          <label>
            {t('appFontColor')}
            <input
              type="color"
              className="font-color-input"
              value={color}
              onChange={(e) => {
                setColor(e.target.value)
                setColorTouched(true)
              }}
            />
          </label>
          <label className="font-check">
            <input
              type="checkbox"
              checked={underline}
              onChange={(e) => setUnderline(e.target.checked)}
            />
            {t('appUnderline')}
          </label>
          <label className="font-check">
            <input type="checkbox" checked={strike} onChange={(e) => setStrike(e.target.checked)} />
            {t('appStrikethrough')}
          </label>
          <label className="font-check">
            <input
              type="checkbox"
              checked={vertAlign === 'superscript'}
              onChange={(e) => setVertAlign(e.target.checked ? 'superscript' : '')}
            />
            {t('appSuperscript')}
          </label>
          <label className="font-check">
            <input
              type="checkbox"
              checked={vertAlign === 'subscript'}
              onChange={(e) => setVertAlign(e.target.checked ? 'subscript' : '')}
            />
            {t('appSubscript')}
          </label>
        </div>
        <div
          className="font-preview"
          style={{
            fontFamily: font ? cssFontFamily(font) : undefined,
            fontSize: `${Math.min(size, 28)}pt`,
            fontWeight: style === 'bold' || style === 'boldItalic' ? 600 : 400,
            fontStyle: style === 'italic' || style === 'boldItalic' ? 'italic' : 'normal',
            color,
            textDecoration:
              [underline ? 'underline' : '', strike ? 'line-through' : ''].join(' ').trim() ||
              undefined,
          }}
        >
          {t('appFontPreviewSample')}
        </div>
        <div className="modal-actions">
          <button className="btn-ghost" onClick={onClose}>
            {t('appCancel')}
          </button>
          <button className="btn-primary" onClick={apply}>
            {t('appOk')}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ================= Paragraph dialog ================= */

const PT_PER_TWIP = 1 / 20

type AlignValue = 'left' | 'center' | 'right' | 'justify'

/** visual alignment values; setSelectionAlign resolves them per paragraph direction */
const ALIGN_OPTIONS: Array<{ key: AlignValue; nameKey: StringKey }> = [
  { key: 'left', nameKey: 'appAlignLeft' },
  { key: 'center', nameKey: 'appAlignCenter' },
  { key: 'right', nameKey: 'appAlignRight' },
  { key: 'justify', nameKey: 'appAlignJustify' },
]

const LINE_SPACINGS: Array<{ value: number; nameKey: StringKey }> = [
  { value: 1, nameKey: 'appLineSingle' },
  { value: 1.15, nameKey: 'appLine115' },
  { value: 1.5, nameKey: 'appLine15' },
  { value: 2, nameKey: 'appLineDouble' },
  { value: 2.5, nameKey: 'appLine25' },
  { value: 3, nameKey: 'appLineTriple' },
]

/** outline level shown for the paragraph at the caret (0 = body text); a style-bound
 *  heading level and a list item are displayed but not editable here, like Word */
function outlineLevelOf(editor: Editor): { level: number; editable: boolean } {
  if (editor.isActive('docListItem')) return { level: 0, editable: false }
  if (!editor.isActive('docHeading')) return { level: 0, editable: true }
  const a = editor.getAttributes('docHeading')
  const level = Math.min(Math.max(Number(a.level) || 1, 1), 9)
  return { level, editable: a.outlineOnly === true }
}

function selectionHasCjkText(editor: Editor): boolean {
  const { from, to, empty } = editor.state.selection
  const text = empty
    ? (editor.state.doc.resolve(from).parent.textContent ?? '')
    : editor.state.doc.textBetween(from, to, ' ', ' ')
  return textHasCjk(text.slice(0, 4000))
}

export function ParagraphDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const { t } = useI18n()
  const modalKeys = useModalKeys(onClose)
  const [attrs] = useState(() => activeParaAttrs(editor))
  const [initOutline] = useState(() => outlineLevelOf(editor))
  const [outline, setOutline] = useState(initOutline.level)
  // unset align means "start": visually left in LTR, right in RTL (same as the ribbon)
  const initAlign = (attrs.align as AlignValue | null) ?? (attrs.bidi === true ? 'right' : 'left')
  const [align, setAlign] = useState<AlignValue>(initAlign)
  // Line spacing rule: multiples are the preset select values; 'atLeast'/'exact'
  // take a pt value (w:spacing w:lineRule + w:line, already modeled by parse/save)
  const rawTwips = Number(attrs.lineRawTwips) || 0
  const initRule =
    attrs.lineRule === 'exact' || attrs.lineRule === 'atLeast' ? (attrs.lineRule as string) : ''
  const initMultiple =
    Number(attrs.lineSpacing) || (attrs.lineRule === 'auto' && rawTwips ? rawTwips / 240 : 1)
  const [lineRule, setLineRule] = useState<string>(initRule)
  const [lineSpacing, setLineSpacing] = useState<number>(Math.round(initMultiple * 100) / 100)
  const [linePt, setLinePt] = useState<number>(rawTwips ? Math.round(rawTwips / 2) / 10 : 12)
  const twipsToPt = (v: unknown) => Math.round((Number(v) || 0) * PT_PER_TWIP)
  const [indentLeft, setIndentLeft] = useState(twipsToPt(attrs.indentLeft))
  const [indentRight, setIndentRight] = useState(twipsToPt(attrs.indentRight))
  const firstLine = Number(attrs.indentFirstLine) || 0
  const [special, setSpecial] = useState(
    firstLine < 0 ? 'hanging' : firstLine > 0 ? 'firstLine' : 'none',
  )
  const [indentBy, setIndentBy] = useState(Math.abs(firstLine) * PT_PER_TWIP)
  const [spaceBefore, setSpaceBefore] = useState(twipsToPt(attrs.spaceBefore))
  const [spaceAfter, setSpaceAfter] = useState(twipsToPt(attrs.spaceAfter))
  // 中文版式 (Word paragraph dialog): null = Word default on
  const [autoSpaceDE, setAutoSpaceDE] = useState<boolean>(attrs.autoSpaceDE !== false)
  const [autoSpaceDN, setAutoSpaceDN] = useState<boolean>(attrs.autoSpaceDN !== false)

  const apply = () => {
    if (!editor.isEditable) {
      onClose()
      return
    }
    const ptToTwips = (pt: number) => (pt > 0 ? Math.round(pt / PT_PER_TWIP) : null)
    const spacing =
      lineRule === 'exact' || lineRule === 'atLeast'
        ? { lineSpacing: null, lineRule, lineRawTwips: Math.max(20, Math.round(linePt * 20)) }
        : {
            lineSpacing: lineSpacing === 1 ? null : lineSpacing,
            lineRule: null,
            lineRawTwips: null,
          }
    // align goes through setSelectionAlign so each paragraph resolves the
    // visual value against its own direction (null = start side)
    if (align !== initAlign) setSelectionAlign(editor, align)
    // An outline-only edit must not overwrite inherited spacing, signed indents,
    // or the individual paragraphs' settings in a mixed selection.
    const patch: Record<string, unknown> = {}
    if (
      lineRule !== initRule ||
      (lineRule ? linePt !== Math.round(rawTwips / 2) / 10
        : lineSpacing !== Math.round(initMultiple * 100) / 100)
    ) Object.assign(patch, spacing)
    if (indentLeft !== twipsToPt(attrs.indentLeft)) patch.indentLeft = ptToTwips(indentLeft)
    if (indentRight !== twipsToPt(attrs.indentRight)) patch.indentRight = ptToTwips(indentRight)
    const nextFirstLine = special === 'none' ? 0
      : Math.round(indentBy / PT_PER_TWIP) * (special === 'hanging' ? -1 : 1)
    if (nextFirstLine !== firstLine) patch.indentFirstLine = nextFirstLine || null
    if (spaceBefore !== twipsToPt(attrs.spaceBefore)) patch.spaceBefore = ptToTwips(spaceBefore)
    if (spaceAfter !== twipsToPt(attrs.spaceAfter)) patch.spaceAfter = ptToTwips(spaceAfter)
    if (autoSpaceDE !== (attrs.autoSpaceDE !== false)) patch.autoSpaceDE = autoSpaceDE ? null : false
    if (autoSpaceDN !== (attrs.autoSpaceDN !== false)) patch.autoSpaceDN = autoSpaceDN ? null : false
    if (Object.keys(patch).length) setParaAttrs(editor, patch)
    if (initOutline.editable && outline !== initOutline.level)
      runUiOps(editor, [{ op: 'setOutlineLevel', target: { scope: 'selection' }, level: outline }])
    onClose()
  }

  const numInput = (label: string, value: number, set: (v: number) => void) => (
    <label>
      {label}
      <span className="para-num">
        <input
          type="number"
          min={0}
          max={400}
          value={value}
          onChange={(e) => set(Math.max(0, Number(e.target.value) || 0))}
        />
        <span className="para-unit">pt</span>
      </span>
    </label>
  )

  return (
    <div
      className="modal-backdrop"
      ref={modalKeys.ref}
      onKeyDown={modalKeys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal">
        <h2>{t('appParagraph')}</h2>
        <div className="font-dialog-row">
          <label>
            {t('appAlignment')}
            <Dropdown
              value={align}
              ariaLabel={t('appAlignment')}
              options={ALIGN_OPTIONS.map((o) => ({ value: o.key, label: t(o.nameKey) }))}
              onPick={setAlign}
            />
          </label>
          <label>
            {t('appLineSpacingLabel')}
            <Dropdown
              value={lineRule || String(lineSpacing)}
              ariaLabel={t('appLineSpacingLabel')}
              options={[
                ...(!lineRule && !LINE_SPACINGS.some((s) => s.value === lineSpacing)
                  ? [
                      {
                        value: String(lineSpacing),
                        label: t('appLineMultiple', { n: lineSpacing }),
                      },
                    ]
                  : []),
                ...LINE_SPACINGS.map((s) => ({ value: String(s.value), label: t(s.nameKey) })),
                { value: 'atLeast', label: t('appLineAtLeast') },
                { value: 'exact', label: t('appLineExactly') },
              ]}
              onPick={(v) => {
                if (v === 'exact' || v === 'atLeast') {
                  setLineRule(v)
                } else {
                  setLineRule('')
                  setLineSpacing(Number(v))
                }
              }}
            />
          </label>
          {lineRule === 'exact' || lineRule === 'atLeast' ? (
            <label>
              {t('appLineValue')}
              <span className="para-num">
                <input
                  type="number"
                  min={1}
                  max={1584}
                  step={0.5}
                  value={linePt}
                  onChange={(e) => setLinePt(Math.max(0, Number(e.target.value) || 0))}
                />
                <span className="para-unit">pt</span>
              </span>
            </label>
          ) : (
            <label>
              {t('appLineValue')}
              <span className="para-num">
                <input
                  type="number"
                  min={0.06}
                  max={132}
                  step={0.05}
                  value={lineSpacing}
                  onChange={(e) => setLineSpacing(Math.max(0.06, Number(e.target.value) || 1))}
                />
                <span className="para-unit">×</span>
              </span>
            </label>
          )}
        </div>
        <div className="font-dialog-row">
          {numInput(t('appIndentLeft'), indentLeft, setIndentLeft)}
          {numInput(t('appIndentRight'), indentRight, setIndentRight)}
          <label>
            {t('appParaOutlineLevel')}
            <Dropdown
              value={String(outline)}
              ariaLabel={t('appParaOutlineLevel')}
              disabled={!initOutline.editable}
              options={[
                { value: '0', label: t('appParaOutlineBody') },
                ...Array.from({ length: 9 }, (_, i) => ({
                  value: String(i + 1),
                  label: t('appParaOutlineLevelN', { n: i + 1 }),
                })),
              ]}
              onPick={(v) => setOutline(Number(v))}
            />
          </label>
        </div>
        <div className="font-dialog-row">
          <label>
            {t('appParaSpecial')}
            <Dropdown
              value={special}
              ariaLabel={t('appParaSpecial')}
              options={[
                { value: 'none', label: t('appParaSpecialNone') },
                { value: 'firstLine', label: t('appParaSpecialFirstLine') },
                { value: 'hanging', label: t('appParaSpecialHanging') },
              ]}
              onPick={(v) => {
                setSpecial(v)
                if (v !== 'none' && !indentBy) {
                  // Two CJK characters or half an inch, resolved to the local point-based field.
                  setIndentBy(selectionHasCjkText(editor) ? (effectiveSizeHalfPoints(editor) ?? 20) : 36)
                }
              }}
            />
          </label>
          <label>
            {t('appParaBy')}
            <span className="para-num">
              <input
                type="number"
                min={0}
                step={0.05}
                disabled={special === 'none'}
                value={special === 'none' ? 0 : indentBy}
                onChange={(e) => setIndentBy(Math.max(0, Number(e.target.value) || 0))}
              />
              <span className="para-unit">pt</span>
            </span>
          </label>
        </div>
        <div className="font-dialog-row">
          {numInput(t('appSpaceBefore'), spaceBefore, setSpaceBefore)}
          {numInput(t('appSpaceAfter'), spaceAfter, setSpaceAfter)}
        </div>
        <div className="font-dialog-row">
          <label className="modal-check">
            <input
              type="checkbox"
              checked={autoSpaceDE}
              onChange={(e) => setAutoSpaceDE(e.target.checked)}
            />
            {t('appAutoSpaceDE')}
          </label>
          <label className="modal-check">
            <input
              type="checkbox"
              checked={autoSpaceDN}
              onChange={(e) => setAutoSpaceDN(e.target.checked)}
            />
            {t('appAutoSpaceDN')}
          </label>
        </div>
        <div className="modal-actions">
          <button className="btn-ghost" onClick={onClose}>
            {t('appCancel')}
          </button>
          <button className="btn-primary" onClick={apply}>
            {t('appOk')}
          </button>
        </div>
      </div>
    </div>
  )
}
