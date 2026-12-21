// Native Science DW-001. GenOffice Docs 0688a850, Apache-2.0, Copyright 2026 Mainfunc, Inc.
// Change only border attributes at verified master positions. Continuations belong to DX.
import type { Editor } from '@tiptap/core'
import { tableDirectBorders, type TableModel, type CellBorder } from '@genoffice/docx-engine'
import type { ChangeRequest } from '@shared/docxWriting'
import { closeHistory } from '@tiptap/pm/history'
import { inspectPmTable } from '../editor/convert'
import { expected, matches, tableLines } from './three-line-borders'
import { checkedGrid } from './table-ops'
import { formatId, page, value } from './format-values'
import { formatResult } from './format-ops'
import { check } from './writing-range'

type Grid = ReturnType<typeof inspectPmTable>
type Source = (index: number) => TableModel | undefined
const sides = ['top', 'bottom', 'left', 'right'] as const
function inspect(editor: Editor, i: ChangeRequest, original?: Source) {
  check(i.target.kind === 'anchor' && i.target.anchor.kind === 'cell', 'NO_ANCHOR')
  const { from, to } = i.target.anchor
  const doc = editor.state.doc
  check(
    Number.isSafeInteger(from) && from >= 0 && from < doc.content.size && doc.resolve(from).depth === 0,
    'STALE_RANGE',
  )
  const table = doc.nodeAt(from)
  check(table?.type.name === 'docTable' && from + table.nodeSize === to, 'STALE_RANGE')
  const index = table.attrs.docxIndex
  const src = Number.isSafeInteger(index) && index >= 0 ? original?.(index) : undefined
  const grid = inspectPmTable(table.toJSON(), src)
  return { grid, table, from, index, src, blockIndex: doc.resolve(from).index() }
}
export function tablePage(editor: Editor, i: ChangeRequest, original?: Source) {
  const { grid, table, blockIndex, src } = inspect(editor, i, original)
  const direct = src ? tableDirectBorders(table.attrs.borders, src) : undefined
  const borders = Object.fromEntries(
    ([...sides, 'insideH', 'insideV'] as const).map((k) => {
      const edge = table.attrs.borders?.[k] ?? null
      const local = direct?.[k] ?? null
      return [
        k,
        {
          value: edge,
          unit: 'eighthPt',
          direct: local,
          source: !src ? 'unknown' : local ? 'tblBorders.' + k : edge ? 'inherited' : 'unset',
          status: !src ? 'unknown' : edge ? 'uniform' : 'unset',
        },
      ]
    }),
  )
  const fields = (i.args.fields ?? ['table', 'borders']) as string[]
  const { rows, cols, depth, headerRows, issues } = grid
  const meta = page(i, Math.max(1, rows * cols))
  const visible = (c: { row: number; col: number }) =>
    c.row * cols + c.col >= meta.offset && c.row * cols + c.col < meta.offset + meta.limit
  const cells = grid.cells.filter(visible).map(({ borders, ...cell }) => {
    const edges = Object.fromEntries(
      sides.map((k) => {
        const e = borders[k]
        return [k, { ...e, status: e.state, value: e.value ?? null, direct: e.direct ?? null }]
      }),
    )
    return fields.includes('borders') ? { ...cell, borders: edges } : cell
  })
  return {
    ...meta,
    text: '',
    runs: [],
    fontSizePt: null,
    fontSizeStatus: 'unknown',
    restricted: ['cellText', 'physicalPage'],
    table: {
      blockIndex,
      rows,
      cols,
      depth,
      headerRows,
      headerRange: headerRows ? [0, headerRows - 1] : null,
      styleId: table.attrs.tblStyleId,
      ...(fields.includes('borders') ? { borders } : {}),
      cells,
      covered: grid.covered.filter(visible),
      missing: grid.missing.filter(visible),
      issues: issues.slice(0, 64),
      issueCount: issues.length,
    },
  }
}
export function tablePatch(editor: Editor, i: ChangeRequest, dirty: boolean, original?: Source) {
  const { table, from, grid, src, blockIndex, index } = inspect(editor, i, original)
  const { headerRows: header } = (i.args.ops as { headerRows: number }[])[0]
  const objectId = formatId(i)
  const dry = i.mode === 'dryRun' || i.args.dryRun === true
  const count = (g: Grid) =>
    g.cells.reduce((n, c) => {
      const wanted = expected(c, g.rows, header)
      return (
        n +
        sides.filter((k) => c.borders[k].state !== 'uniform' || !matches(c.borders[k].value, wanted[k]))
          .length
      )
    }, 0)
  const bad = grid.issues[0] ?? grid.missing[0]
  const cross = grid.cells.find((c) => c.row < header && c.row + c.rowspan > header)
  const tableDelta = (borders: Record<string, CellBorder> | null) =>
    Object.entries(tableLines).filter(([k, b]) => !matches(borders?.[k], b)).length
  const matched = grid.cells.length * 4 + Object.keys(tableLines).length
  const base = { op: 'setThreeLineTable', field: 'borders', objectId, blockIndex, matched, changed: 0 }
  const target = {
    ...value('threeLine', 'eighthPt', 'requested', 'threeLine'),
    top: 12,
    header: 6,
    bottom: 12,
    headerRows: header,
  }
  const describe = (g: Grid, borders: Record<string, CellBorder> | null) => {
    const tableEdges = tableDelta(borders)
    const differentEdges = count(g) + tableEdges
    const complete =
      !differentEdges &&
      !g.issues.length &&
      !g.missing.length &&
      !cross &&
      header < g.rows &&
      (!g.headerRows || g.headerRows === header)
    return {
      ...value(complete ? 'threeLine' : 'grid', 'eighthPt', 'effective'),
      differentEdges,
      tableEdges,
      ...(complete ? { top: 12, header: 6, bottom: 12, headerRows: header } : {}),
    }
  }
  const previous = describe(grid, table.attrs.borders)
  const problem =
    bad || cross || header >= grid.rows || (grid.headerRows > 0 && grid.headerRows !== header)
  if (problem || !src || !Number.isSafeInteger(index)) {
    const where = bad ?? cross
    return formatResult(
      [
        {
          ...base,
          target,
          before: previous,
          actual: previous,
          status: 'unsupported',
          reason: problem ? 'INVALID_GRID' : 'UNSUPPORTED_RANGE',
          row: where?.row ?? header,
          col: where?.col ?? 0,
          detail:
            grid.issues[0]?.reason ??
            (cross ? 'CROSSES_HEADER' : problem ? 'HEADER_RANGE' : 'NO_ORIGINAL'),
        },
      ],
      false,
      dirty,
      'unsupported',
    )
  }
  // A continuation row can have no master cells, so check it separately.
  table.forEach((row) => check(!row.attrs.rowRevision, 'PROTECTED'))
  const map = checkedGrid(table)
  check(
    map.width === grid.cols && map.height === grid.rows && map.map.length === grid.cols * grid.rows,
    'INVALID_GRID',
  )
  const doc = editor.state.doc
  const tr = editor.state.tr
  const tableDifferent = previous.tableEdges > 0
  if (tableDifferent) tr.setNodeAttribute(from, 'borders', { ...table.attrs.borders, ...tableLines })
  const changed = previous.differentEdges
  for (const c of grid.cells) {
    const pos = map.map[c.row * grid.cols + c.col]
    const rect = map.findCell(pos)
    check(
      rect.top === c.row &&
        rect.left === c.col &&
        rect.right === c.col + c.colspan &&
        rect.bottom === c.row + c.rowspan,
      'INVALID_GRID',
    )
    const master = table.nodeAt(pos)
    check(master && !master.attrs.gridGap && !master.attrs.cellRevision, 'PROTECTED')
    const wanted = expected(c, grid.rows, header)
    const delta = sides.some(
      (k) => c.borders[k].state !== 'uniform' || !matches(c.borders[k].value, wanted[k]),
    )
    if (delta) tr.setNodeAttribute(from + pos + 1, 'borders', { ...master.attrs.borders, ...wanted })
  }
  const need = tableDifferent || changed > 0
  if (!dry && need) {
    const planned = tr.doc.nodeAt(from)!
    const plan = inspectPmTable(planned.toJSON(), src)
    check(
      !plan.issues.length &&
        !plan.missing.length &&
        !count(plan) &&
        plan.cells.length === grid.cells.length,
      'UNSAFE_ROUNDTRIP',
    )
    check(editor.state.doc === doc, 'STALE_REVISION')
    editor.view.dispatch(
      closeHistory(tr)
        .setMeta('writingTurnId', i.runId ?? i.requestId)
        .setMeta('docsOps', { source: 'ai', ops: ['setThreeLineTable'] }),
    )
  }
  const mutated = editor.state.doc !== doc
  const after = inspect(editor, i, (id) => (id === index ? src : undefined))
  const left = count(after.grid)
  const ok =
    !left &&
    !after.grid.issues.length &&
    !after.grid.missing.length &&
    after.grid.cells.length === grid.cells.length &&
    Object.entries(tableLines).every(([k, b]) => matches(after.table.attrs.borders?.[k], b))
  const status = dry
    ? 'preview'
    : !ok
      ? 'unverified'
      : !need
        ? 'already'
        : mutated
          ? 'verified'
          : 'failed'
  const actual = describe(after.grid, after.table.attrs.borders)
  const reason = dry
    ? 'DRY_RUN'
    : !ok
      ? 'UNVERIFIED'
      : !need
        ? 'ALREADY_MATCHES'
        : mutated
          ? null
          : 'NO_CHANGE'
  return formatResult(
    [{ ...base, before: previous, target, actual, changed: mutated ? changed : 0, status, reason }],
    mutated,
    dirty,
    status,
  )
}
