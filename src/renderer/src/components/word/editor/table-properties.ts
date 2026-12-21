import type { Node as PmNode } from '@tiptap/pm/model'
import type { Command, EditorState, Transaction } from '@tiptap/pm/state'
import { canFormatTable, validTableRows } from './table-ops'
import { isInTable, selectedRect } from '@tiptap/pm/tables'
import type { TableAutoFitMode, TableLook } from '@genoffice/docx-engine'

interface SelectedTable {
  node: PmNode
  pos: number
  tableStart: number
  rect: ReturnType<typeof selectedRect>
}

function selectedTable(state: EditorState): SelectedTable | null {
  if (!isInTable(state)) return null
  try {
    const rect = selectedRect(state)
    const pos = rect.tableStart - 1
    const node = state.doc.nodeAt(pos)
    return node?.type.name === 'docTable' ? { node, pos, tableStart: rect.tableStart, rect } : null
  } catch {
    return null
  }
}

export function updateSelectedTableAttrs(patch: Record<string, unknown>): Command {
  return (state, dispatch) => {
    const selected = selectedTable(state)
    if (!selected) return false
    dispatch?.(
      state.tr.setNodeMarkup(selected.pos, undefined, {
        ...selected.node.attrs,
        ...patch,
      }),
    )
    return true
  }
}

function fixedGridWidths(table: PmNode, columnCount: number, contentWidthPx: number): number[] {
  const firstRow = table.firstChild
  const explicit: number[] = []
  firstRow?.forEach((cell) => {
    const widths = cell.attrs.colwidth as number[] | null
    if (widths?.length) explicit.push(...widths)
  })
  if (explicit.length === columnCount && explicit.every((width) => width > 0)) return explicit
  const pct = table.attrs.colWidthsPct as number[] | null
  if (pct?.length === columnCount) {
    const total = pct.reduce((sum, width) => sum + Math.max(0, width), 0) || 100
    return pct.map((width) =>
      Math.max(24, Math.round((Math.max(0, width) / total) * contentWidthPx)),
    )
  }
  return Array.from({ length: columnCount }, () =>
    Math.max(24, Math.floor(contentWidthPx / Math.max(1, columnCount))),
  )
}

/**
 * Word's AutoFit modes:
 * - contents: auto layout with no preferred table width
 * - window: auto layout with a 100% preferred width
 * - fixed: fixed layout using the current grid
 */
export function setTableAutoFit(mode: TableAutoFitMode, contentWidthPx: number): Command {
  return (state, dispatch) => {
    const selected = selectedTable(state)
    if (!selected) return false
    let tr: Transaction = state.tr
    const { node: table, rect, tableStart } = selected
    const tablePatch: Record<string, unknown> = {
      tblAutoFit: mode,
      tblAutoFitEdited: true,
    }

    if (mode === 'contents') {
      tablePatch.widthPx = null
      tablePatch.widthPct = null
      tablePatch.colWidthsPct = null
      table.descendants((node, pos) => {
        if (node.type.name !== 'docTableCell' && node.type.name !== 'docTableHeader') return
        if (node.attrs.colwidth) {
          tr = tr.setNodeMarkup(tableStart + pos, undefined, { ...node.attrs, colwidth: null })
        }
      })
    } else if (mode === 'window') {
      tablePatch.widthPx = null
      tablePatch.widthPct = 100
    } else {
      const widths = fixedGridWidths(table, rect.map.width, contentWidthPx)
      const total = widths.reduce((sum, width) => sum + width, 0)
      tablePatch.widthPx = total
      tablePatch.widthPct = null
      tablePatch.colWidthsPct = widths.map((width) => (width / total) * 100)
      table.descendants((node, pos) => {
        if (node.type.name !== 'docTableCell' && node.type.name !== 'docTableHeader') return
        try {
          const cell = rect.map.findCell(pos)
          tr = tr.setNodeMarkup(tableStart + pos, undefined, {
            ...node.attrs,
            colwidth: widths.slice(cell.left, cell.right),
          })
        } catch {
          // A malformed grid should not prevent the table-level mode switch.
        }
      })
    }

    tr = tr.setNodeMarkup(selected.pos, undefined, { ...table.attrs, ...tablePatch })
    dispatch?.(tr)
    return true
  }
}

export interface RepeatHeaderState {
  enabled: boolean
  active: boolean
}

export function repeatHeaderState(state: EditorState): RepeatHeaderState {
  const selected = selectedTable(state)
  if (!selected || selected.rect.top !== 0) return { enabled: false, active: false }
  let active = true
  for (let row = 0; row < selected.rect.bottom; row++) {
    if (!selected.node.child(row).attrs.repeatHeader) active = false
  }
  return { enabled: true, active }
}

/** Toggle the selected leading row(s) as repeating table headers. */
export function toggleRepeatHeaderRows(): Command {
  return (state, dispatch) => {
    const selected = selectedTable(state)
    if (!selected || selected.rect.top !== 0) return false
    const active = repeatHeaderState(state).active
    let tr = state.tr
    selected.node.forEach((row, offset, index) => {
      if (index >= selected.rect.bottom) return
      tr = tr.setNodeMarkup(selected.tableStart + offset, undefined, {
        ...row.attrs,
        repeatHeader: !active,
        repeatHeaderEdited: true,
      })
    })
    dispatch?.(tr)
    return true
  }
}

export function setTableLookOption(key: keyof TableLook, value: boolean): Command {
  return (state, dispatch) => {
    const selected = selectedTable(state)
    if (!selected) return false
    const current = (selected.node.attrs.tblLook as TableLook | null) ?? {
      firstRow: true,
      lastRow: false,
      firstColumn: true,
      lastColumn: false,
      bandedRows: true,
      bandedColumns: false,
    }
    dispatch?.(
      state.tr.setNodeMarkup(selected.pos, undefined, {
        ...selected.node.attrs,
        tblLook: { ...current, [key]: value },
        tblLookEdited: true,
      }),
    )
    return true
  }
}

/** Like GenOffice's Clear in Table Styles, remove the selected table's
 * style, shading and rules in one undo step. Never descend into a nested
 * table or touch a run's own bold, colour or other formatting. */
export const clearTableStyle: Command = (state, dispatch) => {
  const hit = selectedTable(state)
  if (!hit || !canFormatTable(state)) return false
  const { node, pos, tableStart, rect: { map } } = hit
  if (!validTableRows(node) || map.problems?.length || node.attrs.blockRevision) return false
  const tr = state.tr
  for (const offset of new Set(map.map)) {
    const cell = node.nodeAt(offset)
    if (!cell || cell.attrs.cellRevision || node.child(map.findCell(offset).top).attrs.rowRevision)
      return false
    if (cell.attrs.gridGap) continue
    if (cell.attrs.fill || cell.attrs.bold || cell.attrs.color || cell.attrs.borders) {
      tr.setNodeMarkup(tableStart + offset, undefined, {
        ...cell.attrs, fill: null, borders: {}, bold: false, color: null,
      })
    }
  }
  if (!tr.docChanged && !node.attrs.tblStyleId && !node.attrs.borders) return true
  tr.setNodeMarkup(pos, undefined, {
    ...node.attrs, tblStyleId: null, borders: {}, tblStyleCleared: true,
  })
  dispatch?.(tr)
  return true
}

export interface TablePreset {
  headerFill: string | null
  band1Fill: string | null
  band2Fill: string | null
  borderColor: string
  kind?: 'threeLine' | 'standard'
}

/** Apply a self-contained visual preset without depending on styles.xml. */
export function applyTablePreset(preset: TablePreset): Command {
  return (state, dispatch) => {
    const selected = selectedTable(state)
    if (!selected) return false
    let tr = state.tr
    if (preset.kind === 'threeLine') {
      // DW-001 FMT-03. Header depth is the contiguous run of repeating rows.
      // A spanning cell draws only at the lower edge of its last logical row.
      const { node, pos, tableStart, rect: { map } } = selected
      if (!canFormatTable(state) || !validTableRows(node) || pos < 0 || state.doc.resolve(pos).depth ||
          map.problems?.length || !map.width || map.map.includes(0)) return false
      let headerRows = 0
      while (headerRows < node.childCount && node.child(headerRows).attrs.repeatHeader) headerRows++
      if (!headerRows) headerRows = 1
      const none = { style: 'none' }
      const outer = { style: 'single', szEighths: 12, color: '000000' }
      const inner = { style: 'single', szEighths: 6, color: '000000' }
      const edges = (from: number, end: number) => ({
        top: from === 0 ? outer : none,
        bottom: end === map.height ? outer : end === headerRows ? inner : none,
        left: none, right: none,
      })
      type Line = { style: string; szEighths?: number; color?: string }
      const update = (at: number, n: PmNode, target: Record<string, Line>) => {
        const old = n.attrs.borders ?? {}
        const changed = Object.entries(target).some(([key, line]) => {
          const prev = old[key]
          return line.style === 'none' ? prev?.style !== 'none' && prev?.style !== 'nil'
            : prev?.style !== line.style || prev.szEighths !== line.szEighths || prev.color !== line.color
        })
        if (changed) tr.setNodeMarkup(at, undefined, { ...n.attrs, borders: { ...old, ...target } })
      }
      for (const offset of new Set(map.map)) {
        const cell = node.nodeAt(offset)
        const loc = map.findCell(offset)
        if (!cell || cell.attrs.gridGap || cell.attrs.cellRevision || node.child(loc.top).attrs.rowRevision ||
            loc.top < headerRows && loc.bottom > headerRows) return false
        update(tableStart + offset, cell, edges(loc.top, loc.bottom))
      }
      update(pos, node, { ...edges(0, map.height), insideH: none, insideV: none })
      if (!canFormatTable(state)) return false
      if (tr.docChanged) dispatch?.(tr)
      return true
    } else {
      const border = { style: 'single', szEighths: 4, color: preset.borderColor }
      const borders = { top: border, right: border, bottom: border, left: border }
      selected.node.forEach((row, rowOffset, rowIndex) => {
        row.forEach((cell, cellOffset) => {
          const fill =
            rowIndex === 0
              ? preset.headerFill
              : rowIndex % 2 === 0
                ? preset.band2Fill
                : preset.band1Fill
          tr = tr.setNodeMarkup(selected.tableStart + rowOffset + 1 + cellOffset, undefined, {
            ...cell.attrs,
            fill,
            borders,
          })
        })
      })
    }

    tr = tr.setNodeMarkup(selected.pos, undefined, {
      ...selected.node.attrs,
      // Direct formatting is portable even when the source document has no
      // matching table style definition.
      tblStyleId: null,
    })
    dispatch?.(tr)
    return true
  }
}

