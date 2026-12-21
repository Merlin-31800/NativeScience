// Adapted from GenOffice Docs 0688a850, editor/table-row-drag.ts and table-resize-cursor.ts.
// Copyright 2026 Mainfunc, Inc. Apache-2.0. Native Science DW-001 checks table
// access throughout the gesture and commits the whole adjustment in one step.
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { columnResizingPluginKey } from '@tiptap/pm/tables'
import { closeHistory } from '@tiptap/pm/history'
import type { Node as PmNode } from '@tiptap/pm/model'
import { canFormatTable } from './table-ops'
import type { BorderLine } from './border-metrics'

type RenderHeight = (
  twips: number,
  cells: (Record<string, BorderLine> | null)[],
  row: PmNode,
) => string
type DragState = { hover: number } | { pos: number; px: number } | null
const key = new PluginKey<DragState>('docTableRowDrag')

/** the cell that holds `el`, as a document position */
function cellPosAt(view: EditorView, el: Element): number | null {
  const cell = el.closest('td,th')
  if (!cell || !view.dom.contains(cell)) return null
  try {
    const $pos = view.state.doc.resolve(view.posAtDOM(cell, 0))
    for (let depth = $pos.depth; depth > 0; depth--) {
      const role = $pos.node(depth).type.spec.tableRole
      if (role === 'cell' || role === 'header_cell') return $pos.before(depth)
    }
  } catch {
    // the cell left the document under the pointer
  }
  return null
}

/** pointer distance from a row's bottom border that arms the drag (screen px) */
const EDGE_PX = 4
const MIN_ROW_PX = 4

interface RowTarget {
  tr: HTMLTableRowElement
  /** absolute pos of the docTableRow node */
  pos: number
}

function columnHandleLive(view: EditorView): boolean {
  const state = columnResizingPluginKey.getState(view.state) as
    | { activeHandle: number; dragging: unknown }
    | undefined
  return !!state && (state.activeHandle >= 0 || !!state.dragging)
}

/** the row whose bottom border lies under the pointer (page-gap rows are not rows) */
export function rowBorderAt(view: EditorView, event: MouseEvent): RowTarget | null {
  const el = event.target instanceof Element ? event.target : null
  const cell = el?.closest('td,th')
  const table = cell?.closest('table.doc-table')
  if (!cell || !(table instanceof HTMLTableElement) || !view.dom.contains(table)) return null
  // rows stand in order down the page, so only the ones around the pointer's
  // own are read: a box per row of the table on every move stalled long tables
  const rows = table.rows
  const own = cell.closest('tr')
  if (!(own instanceof HTMLTableRowElement) || rows[own.rowIndex] !== own) return null
  const bottomOf = (tr: HTMLTableRowElement) => {
    const r = tr.getBoundingClientRect()
    return r.height === 0 && r.bottom === 0 ? null : r.bottom
  }
  let first = own.rowIndex
  for (let i = first - 1; i >= 0; i--) {
    const bottom = bottomOf(rows[i])
    if (bottom === null) continue
    if (bottom < event.clientY - EDGE_PX) break
    first = i
  }
  let hit: HTMLTableRowElement | null = null
  for (let i = first; i < rows.length; i++) {
    const bottom = bottomOf(rows[i])
    if (bottom === null) continue
    if (bottom > event.clientY + EDGE_PX) break
    if (bottom < event.clientY - EDGE_PX || rows[i].classList.contains('page-gap-table')) continue
    hit = rows[i]
    break
  }
  if (!hit) return null
  let pos: number
  try {
    pos = view.posAtDOM(hit, 0)
  } catch {
    return null
  }
  const $pos = view.state.doc.resolve(pos)
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name !== 'docTableRow') continue
    const rowPos = $pos.before(depth)
    // a nested-table row or a paginated repeat-header clone resolves to the
    // enclosing model row, whose DOM is a different element
    return view.nodeDOM(rowPos) === hit ? { tr: hit, pos: rowPos } : null
  }
  return null
}

/** the new w:trHeight for a row drawn `startPx` tall after a pointer delta of `deltaPx` */
export function draggedRowHeightTwips(startPx: number, deltaPx: number): number {
  return Math.round(Math.max(MIN_ROW_PX, startPx + deltaPx) * 15)
}

/**
 * What the paginator put in a row: the page gap inside a row split over two
 * pages and the fill under its last fragment. They are the page's, and stored
 * in w:trHeight they would stay in the row for good.
 */
export function rowPageExtraPx(tr: HTMLTableRowElement): number {
  let gaps = 0
  for (const cell of Array.from(tr.cells)) {
    let inCell = 0
    cell.querySelectorAll<HTMLElement>('.page-gap-inline').forEach((gap) => {
      if (!gap.parentElement?.closest('.page-gap-inline')) inCell += gap.offsetHeight
    })
    gaps = Math.max(gaps, inCell)
  }
  const fill = parseFloat(tr.dataset.splitExtra ?? '')
  return gaps + (fill > 0 ? fill : 0)
}

/** a row's painted height without the paginator's part */
export function ownRowHeight(tr: HTMLTableRowElement): number {
  const own = tr.offsetHeight - rowPageExtraPx(tr)
  return own > 0 ? own : tr.offsetHeight
}

// The row renderer adds a collapsed gridline to the stored height. Probe its
// zero-height expression on this row so that the final border follows the mouse.
function chromePx(tr: HTMLTableRowElement, row: PmNode, height: RenderHeight): number {
  const cell = tr.cells[0]
  if (!cell) return 0
  const borders: (Record<string, BorderLine> | null)[] = []
  row.forEach((c) => {
    if (!c.attrs.gridGap) borders.push(c.attrs.borders)
  })
  const probe = tr.ownerDocument.createElement('div')
  probe.style.cssText = 'position:absolute;visibility:hidden;' + height(0, borders, row)
  cell.appendChild(probe)
  const value = parseFloat(getComputedStyle(probe).height)
  probe.remove()
  return value > 0.5 ? value : 0
}

// Fixed rows clip content to a separate inner box. Resize that box as well,
// otherwise shrinking is blocked until the file is saved and opened again.
function eachClip(
  row: PmNode,
  twips: number,
  set: (cell: PmNode, offset: number, h: number) => void,
) {
  if (row.attrs.heightRule !== 'exact' || !row.attrs.heightTwips) return
  const diff = twips - row.attrs.heightTwips
  row.forEach((cell, offset) => {
    const clip = cell.attrs.clipHeightTwips
    if (typeof clip === 'number') set(cell, offset, Math.max(0, clip + diff))
  })
}

function decorate(state: import('@tiptap/pm/state').EditorState): DecorationSet {
  const drag = key.getState(state)
  if (!drag) return DecorationSet.empty
  const pos = 'hover' in drag ? drag.hover : drag.pos
  const target = state.doc.nodeAt(pos)
  if (!target) return DecorationSet.empty
  if ('hover' in drag)
    return DecorationSet.create(state.doc, [
      Decoration.node(pos, pos + target.nodeSize, { class: 'row-resize-zone' }),
    ])
  const decorations = [
    Decoration.node(pos, pos + target.nodeSize, {
      class: 'doc-row-height-preview',
      style: `--doc-preview-height:${drag.px.toFixed(1)}px`,
    }),
  ]
  eachClip(target, Math.round(drag.px * 15), (cell, offset, h) => {
    const from = pos + 1 + offset
    decorations.push(
      Decoration.node(from, from + cell.nodeSize, {
        class: 'doc-row-clip-preview',
        style: `--doc-preview-clip:${(h / 15).toFixed(1)}px`,
      }),
    )
  })
  return DecorationSet.create(state.doc, decorations)
}

export function tableRowDrag(height: RenderHeight): Plugin {
  let teardown: (() => void) | null = null

  function begin(view: EditorView, event: MouseEvent) {
    if (
      teardown ||
      event.button !== 0 ||
      !view.editable ||
      columnHandleLive(view) ||
      !canFormatTable(view.state)
    )
      return false
    const target = rowBorderAt(view, event)
    if (!target) return false
    const { tr, pos } = target
    const initial = view.state.doc
    const row = initial.nodeAt(pos)
    const win = view.dom.ownerDocument.defaultView
    if (!row || !win || !tr.offsetHeight) return false
    const start = ownRowHeight(tr)
    const scale = tr.getBoundingClientRect().height / tr.offsetHeight
    if (!(scale > 0)) return false
    const cover = view.dom.ownerDocument.createElement('div')
    cover.className = 'doc-row-resize-cover'
    cover.contentEditable = 'false'
    view.dom.ownerDocument.body.appendChild(cover)
    const active = () =>
      !view.isDestroyed && view.editable && view.state.doc === initial && canFormatTable(view.state)
    const cleanup = (destroy = false) => {
      win.removeEventListener('mousemove', move, true)
      win.removeEventListener('mouseup', finish, true)
      win.removeEventListener('keydown', cancel, true)
      win.removeEventListener('blur', abort)
      cover.remove()
      teardown = null
      if (!destroy && !view.isDestroyed) view.dispatch(view.state.tr.setMeta(key, null))
    }
    function abort() {
      cleanup()
    }
    function cancel(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      abort()
    }
    const move = (e: MouseEvent) => {
      if (!active() || !e.buttons) return abort()
      const px = Math.max(MIN_ROW_PX, start + (e.clientY - event.clientY) / scale)
      view.dispatch(view.state.tr.setMeta(key, { pos, px }))
    }
    const finish = (e: MouseEvent) => {
      cleanup()
      const delta = (e.clientY - event.clientY) / scale
      if (!active() || Math.abs(delta) < 0.5) return
      const live = view.nodeDOM(pos)
      if (!(live instanceof HTMLTableRowElement)) return
      const heightTwips = Math.max(
        15,
        draggedRowHeightTwips(start, delta) - Math.round(chromePx(live, row, height) * 15),
      )
      const heightRule = row.attrs.heightRule === 'exact' ? 'exact' : 'atLeast'
      const change = closeHistory(view.state.tr)
      change.setNodeMarkup(pos, undefined, { ...row.attrs, heightTwips, heightRule })
      eachClip(row, heightTwips, (cell, offset, clipHeightTwips) => {
        change.setNodeMarkup(pos + 1 + offset, undefined, { ...cell.attrs, clipHeightTwips })
      })
      view.dispatch(change)
    }
    teardown = () => cleanup(true)
    win.addEventListener('mousemove', move, true)
    win.addEventListener('mouseup', finish, true)
    win.addEventListener('keydown', cancel, true)
    win.addEventListener('blur', abort)
    event.preventDefault()
    return true
  }

  return new Plugin<DragState>({
    key,
    state: {
      init: () => null,
      apply(tr, prev) {
        const meta = tr.getMeta(key) as DragState | undefined
        return tr.docChanged ? null : meta === undefined ? prev : meta
      },
    },
    view(view) {
      const hover = (e?: MouseEvent) => {
        if (teardown) return
        const armed =
          e &&
          !e.buttons &&
          view.editable &&
          !columnHandleLive(view) &&
          canFormatTable(view.state) &&
          rowBorderAt(view, e)
        const pos = armed ? cellPosAt(view, e.target as Element) : null
        const prev = key.getState(view.state)
        if (pos === (prev && 'hover' in prev ? prev.hover : null)) return
        view.dispatch(view.state.tr.setMeta(key, pos == null ? null : { hover: pos }))
      }
      const leave = () => hover()
      view.dom.addEventListener('mousemove', hover)
      view.dom.addEventListener('mouseleave', leave)
      return {
        destroy() {
          teardown?.()
          view.dom.removeEventListener('mousemove', hover)
          view.dom.removeEventListener('mouseleave', leave)
        },
      }
    },
    props: { decorations: decorate, handleDOMEvents: { mousedown: begin } },
  })
}
