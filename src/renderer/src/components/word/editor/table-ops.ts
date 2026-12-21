// Adapted from GenOffice Docs 0688a850 editor/table-ops.ts:504.
// Copyright 2026 Mainfunc, Inc. Apache-2.0. Native Science DW-001 changes:
// validate the live table, preserve edge gaps and reflow before a single dispatch.
import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, type Command, type Transaction } from '@tiptap/pm/state'
import { addColumn, addRow, isInTable, selectedRect, TableMap } from '@tiptap/pm/tables'
import {
  checkedGrid, columnWidthsPx, copyCellFormatting, insertColumnAt, insertRowAt, pctOf, reflowColumns,
} from '../ai/table-ops'

// A Command is often called with only (state, dispatch). Read the current editor's
// protection at both ends of the operation, even without an EditorView argument.
const tableAccess = new PluginKey<() => boolean>('docTableAccess')
export function tableAccessPlugin(allowed: () => boolean) {
  return new Plugin({
    key: tableAccess,
    filterTransaction: validContinuations,
    state: { init: () => allowed, apply: (_tr, current) => current },
  })
}

export function canFormatTable(state: import('@tiptap/pm/state').EditorState) {
  return tableAccess.getState(state)?.() === true
}

// Recheck only transactions that can affect table shape. Typing in an
// existing text block and changing marks require no grid or document walk.
function validContinuations(tr: Transaction): boolean {
  if (!tr.docChanged) return true
  const touched = new Set<Node>()
  const inspect = (from: number, to: number) => {
    tr.doc.nodesBetween(from, to, node => {
      if (node.type.name === 'docTable') touched.add(node)
      return false
    })
  }
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i]
    const shape = step as { from?: number; to?: number; pos?: number; slice?: { content: { childCount: number; firstChild?: Node | null } } }
    if (shape.from !== undefined && shape.to !== undefined) {
      const doc = tr.docs[i]
      const start = doc.resolve(shape.from)
      if (start.parent.isTextblock && start.sameParent(doc.resolve(shape.to)) &&
          (!shape.slice || !shape.slice.content.childCount ||
           (shape.slice.content.childCount === 1 && shape.slice.content.firstChild?.isInline))) continue
    }
    if (tr.steps.length > 64) {
      inspect(0, tr.doc.content.size)
      break
    }
    const rest = tr.mapping.slice(i + 1)
    tr.mapping.maps[i].forEach((_a, _b, from, to) => inspect(rest.map(from, -1), rest.map(to, 1)))
    if (typeof shape.pos === 'number') {
      const pos = rest.map(shape.pos)
      if (pos < tr.doc.content.size) inspect(pos, pos + 1)
    }
  }
  for (const table of touched) if (!validTableRows(table)) return false
  return true
}

/** The serialized signature comes from DX tableStructureSignature on import.
 * Require the same original row/column spans as well as a complete live map.
 * A bare empty row must never acquire cells through automatic table repair. */
export function validTableRows(table: Node): boolean {
  if (table.type.name !== 'docTable' || !table.childCount) return false
  const empty: number[] = []
  table.forEach((row, _pos, r) => { if (!row.childCount) empty.push(r) })
  if (!empty.length) return true
  if (empty[0] === 0 || !Number.isSafeInteger(table.attrs.docxIndex) || table.attrs.docxIndex < 0 ||
      typeof table.attrs.originalStructure !== 'string') return false
  try {
    const { rows } = JSON.parse(table.attrs.originalStructure)
    if (!Array.isArray(rows) || rows.length !== table.childCount) return false
    for (let r = 0; r < rows.length; r++) {
      const original = rows[r], row = table.child(r)
      // Five row properties precede the per-master cell tuples in the DX signature.
      if (!Array.isArray(original) || original.length !== row.childCount + 5) return false
      for (let c = 0; c < row.childCount; c++) {
        const cell = row.child(c), src = original[c + 5]
        if (!Array.isArray(src) || src[0] !== cell.type.name ||
            src[1] !== cell.attrs.colspan || src[2] !== cell.attrs.rowspan) return false
      }
    }
    const map = checkedGrid(table)
    for (const row of empty) {
      for (let c = 0; c < map.width; c++) {
        const at = row * map.width + c
        if (map.map[at] <= 0 || map.map[at] !== map.map[at - map.width]) return false
      }
    }
    return true
  } catch { return false }
}

function grid(table: Node) {
  if (table.type.name !== 'docTable' || !table.childCount) return null
  let gaps = false, invalid = false, headerRows = 0
  table.forEach((row, _pos, r) => {
    if (!row.childCount || row.attrs.rowRevision) invalid = true
    if (row.attrs.repeatHeader) {
      if (headerRows !== r) invalid = true
      headerRows++
    }
    let real = 0
    row.forEach((cell, _offset, c) => {
      const { gridGap, colspan, rowspan, colwidth, cellRevision } = cell.attrs
      if (cellRevision || !Number.isSafeInteger(colspan) || colspan < 1 || colspan > 16384 ||
          !Number.isSafeInteger(rowspan) || rowspan < 1 || rowspan + r > table.childCount ||
          (colwidth != null && (!Array.isArray(colwidth) || colwidth.length !== colspan ||
            colwidth.some(w => !Number.isFinite(w) || w <= 0)))) invalid = true
      if (!gridGap) real++
      else {
        gaps = true
        if (rowspan !== 1 || (c !== 0 && c !== row.childCount - 1) || cell.textContent) invalid = true
      }
    })
    if (!real) invalid = true
  })
  if (invalid) return null
  // checkedGrid intentionally rejects holes for automated tools. For manual
  // operations only, a complete PM grid may have explicit gridBefore/After cells.
  const map = gaps ? TableMap.get(table) : checkedGrid(table)
  if (!map.width || map.width > 16384 || map.problems?.length || map.map.includes(0)) return null
  return { map, gaps, headerRows }
}

export function insertRowsOrColumns(
  count: number,
  where: 'above' | 'below' | 'left' | 'right',
  maxWidthPx: number,
): Command {
  return (state, dispatch) => {
    const allowed = tableAccess.getState(state)
    if (!allowed?.() || !Number.isSafeInteger(count) || count < 1 || count > 100 ||
        ((where === 'left' || where === 'right') && (!Number.isFinite(maxWidthPx) || maxWidthPx <= 0)) ||
        !['above', 'below', 'left', 'right'].includes(where)) return false
    let tr: Transaction
    try {
      if (!isInTable(state)) return false
      const rect = selectedRect(state)
      const { tableStart, table } = rect
      const pos = tableStart - 1
      if (pos < 0 || state.doc.resolve(pos).depth || state.doc.nodeAt(pos) !== table) return false
      const before = grid(table)
      if (!before || rect.top < 0 || rect.left < 0 || rect.bottom > before.map.height ||
          rect.right > before.map.width || rect.right <= rect.left || rect.bottom <= rect.top) return false
      const { map, gaps } = before
      const rows = where === 'above' || where === 'below'
      const at = rect[where === 'above' ? 'top' : where === 'below' ? 'bottom' : where]
      const ref = where === 'above' || where === 'left' ? at : at - 1
      if (!rows && map.width + count > 16384) return false
      const widths = columnWidthsPx(table, map)
      tr = state.tr
      // The PM primitive maps through all pending steps. Use it only for the
      // single, validated manual insertion that preserves the existing edge gaps.
      if (gaps) {
        if (count !== 1) return false
        if (!rows) {
          for (let r = 0; r < map.height; r++) {
            const left = map.map[r * map.width], right = map.map[(r + 1) * map.width - 1]
            if ((table.nodeAt(left)?.attrs.gridGap && at < map.findCell(left).right) ||
                (table.nodeAt(right)?.attrs.gridGap && at > map.findCell(right).left)) return false
          }
          addColumn(tr, rect, at)
        } else addRow(tr, rect, at)
      } else {
        for (let i = 0; i < count; i++) {
          if (rows) insertRowAt(tr, pos, at)
          else insertColumnAt(tr, pos, at + i)
        }
      }
      if (rows) {
        copyCellFormatting(tr, pos, r => r.top >= at && r.top < at + count && r.bottom === r.top + 1,
          r => [where === 'above' ? at + count : at - 1, r.left])
        const attrs = table.child(ref).attrs
        const expanded = tr.doc.nodeAt(pos)!
        const expandedGrid = TableMap.get(expanded)
        expanded.forEach((row, offset, i) => {
          if (i < at || i >= at + count) return
          // Only the inserted cells inherit grid widths. A row operation must
          // not normalize the table or change any pre-existing width.
          if (widths) row.forEach((cell, delta) => {
            const atCell = offset + 1 + delta
            const rect = expandedGrid.findCell(atCell)
            tr.setNodeMarkup(tableStart + atCell, undefined, {
              ...cell.attrs, colwidth: widths.slice(rect.left, rect.right),
            })
          })
          tr.setNodeMarkup(tableStart + offset, undefined, { ...row.attrs,
            repeatHeader: at < before.headerRows, repeatHeaderEdited: true,
            heightTwips: attrs.heightTwips, heightRule: attrs.heightRule,
            cantSplit: attrs.cantSplit, cantSplitEdited: !!attrs.cantSplit })
        })
      } else {
        copyCellFormatting(tr, pos, r => r.left >= at && r.left < at + count && r.right === r.left + 1,
          r => [r.top, where === 'left' ? at + count : at - 1])
        const pct = pctOf(table, map, widths)
        if (pct.some(w => !Number.isFinite(w) || w <= 0)) return false
        pct.splice(at, 0, ...Array(count).fill(pct[ref]))
        widths?.splice(at, 0, ...Array(count).fill(widths[ref]))
        const total = widths?.reduce((sum, w) => sum + w, 0) ?? 0
        const fitted = widths && total > maxWidthPx ? widths.map(w => w * maxWidthPx / total) : widths
        reflowColumns(tr, pos, fitted, pct)
      }
      const next = tr.doc.nodeAt(pos)
      const after = next && grid(next)
      if (!next || !after || next.textContent !== table.textContent ||
          after.map.height !== map.height + (rows ? count : 0) ||
          after.map.width !== map.width + (rows ? 0 : count)) return false
      next.check()
    } catch {
      return false
    }
    if (!allowed() || !tr.docChanged) return false
    dispatch?.(tr)
    return true
  }
}
