// Document-level table edits use an explicit block. The selected-table protocol
// has separate grants, request validation and readback in format-tables.ts.
import type { CellBorder } from '@genoffice/docx-engine'
import type { Op, OpDef, RunEnv } from './ops'
import type { TableHit, TableOpHelpers } from './table-ops'
import { expected, matches, tableLines } from './three-line-borders'

export function tableLayoutOp(
  helpers: TableOpHelpers,
  resolve: (op: Op, env: RunEnv) => TableHit | null,
): OpDef {
  return {
    name: 'setTableLayout',
    signature:
      '{ op: "setTableLayout", target: {blockIndexes:[N]}, headerRows?: positive integer, threeLine?: true, repeatHeader?: boolean, cantSplit?: boolean }  // N is one 0-based body table block. Give headerRows for 1.5/0.75/1.5pt rules and/or repeating headers. cantSplit controls all rows.',
    keys: ['headerRows', 'threeLine', 'repeatHeader', 'cantSplit'],
    target: 'required',
    validate(op, where) {
      const shape = helpers.validateShape(op, this, where)
      if (shape) return shape
      const target = op.target!
      if (
        target.blockIndexes?.length !== 1 ||
        !Number.isSafeInteger(target.blockIndexes[0]) ||
        (target.nodeType !== undefined && target.nodeType !== 'table') ||
        Object.keys(target).some((key) => key !== 'blockIndexes' && key !== 'nodeType')
      )
        return where + ': specify exactly one table block'
      if (op.threeLine !== undefined && op.threeLine !== true)
        return where + ': threeLine accepts only true'
      for (const k of ['repeatHeader', 'cantSplit'])
        if (op[k] !== undefined && typeof op[k] !== 'boolean')
          return where + ': expected boolean ' + k
      if (op.threeLine || op.repeatHeader) {
        if (!Number.isSafeInteger(op.headerRows) || Number(op.headerRows) < 1)
          return where + ': supply a positive integer headerRows'
      } else if (op.headerRows !== undefined)
        return where + ': headerRows needs threeLine or repeatHeader'
      if (!op.threeLine && op.repeatHeader === undefined && op.cantSplit === undefined)
        return where + ': no layout change requested'
      return null
    },
    apply(op, env) {
      const hit = resolve(op, env)
      if (!hit) throw new Error('setTableLayout: no table at this block')
      const { node: table, pos, map } = hit
      const header = Number(op.headerRows ?? 0)
      if (header >= map.height) throw new Error('setTableLayout: leave at least one body row')
      if (table.attrs.blockRevision) throw new Error('setTableLayout: table under revision')
      const { tr } = env
      const start = tr.steps.length
      const patchEdges = (at: number, edges: Record<string, CellBorder>) => {
        const borders = tr.doc.nodeAt(at)!.attrs.borders
        if (Object.entries(edges).some(([key, edge]) => !matches(borders?.[key], edge)))
          tr.setNodeAttribute(at, 'borders', { ...borders, ...edges })
      }
      if (op.threeLine) patchEdges(pos, tableLines)
      table.forEach((row, offset, i) => {
        const rowPos = pos + 1 + offset
        const { rowRevision, rawTrPr, cantSplit, repeatHeader } = row.attrs
        if (rowRevision || /<w:trPrChange\b/.test(rawTrPr ?? ''))
          throw new Error('setTableLayout: row under revision')
        const wantHeader = op.repeatHeader === true && i < header
        const changeHeader = op.repeatHeader !== undefined && !!repeatHeader !== wantHeader
        const split =
          typeof op.cantSplit === 'boolean' && !!cantSplit !== op.cantSplit
            ? op.cantSplit
            : undefined
        if (changeHeader || split !== undefined) {
          tr.setNodeMarkup(rowPos, undefined, {
            ...row.attrs,
            ...(changeHeader ? { repeatHeader: wantHeader, repeatHeaderEdited: true } : {}),
            ...(split !== undefined ? { cantSplit: split } : {}),
          })
        }
        row.forEach((cell, at) => {
          if (cell.attrs.cellRevision) throw new Error('setTableLayout: cell under revision')
          const rowspan = Number(cell.attrs.rowspan)
          if (i < header && i + rowspan > header)
            throw new Error('setTableLayout: merged cell straddles the header')
          if (op.threeLine)
            patchEdges(rowPos + 1 + at, expected({ row: i, rowspan }, map.height, header))
        })
      })
      const changed = Number(tr.steps.length > start)
      if (changed) helpers.markChanged(tr, pos, env.ctx)
      return { op: op.op, matched: 1, changed, skippedProtected: 0 }
    },
  }
}
