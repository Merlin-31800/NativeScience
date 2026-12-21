// Native Science DW-001. Physical OOXML cells to logical addresses, without exposing cell text.
import type { CellBorder, CellBorders, TableCell, TableModel, TableBorders } from './types'

export const tableSides = ['top', 'left', 'bottom', 'right'] as const
type Side = (typeof tableSides)[number]
type Address = { row: number; col: number }
export type GridIssue = Address & { reason: string }
export interface GridBorder {
  state: 'uniform' | 'unset' | 'mixed' | 'unknown'
  source: string
  value?: CellBorder
  direct?: CellBorder
  unit: 'eighthPt'
}
export interface GridCell extends Address {
  rowspan: number
  colspan: number
  borders: Record<Side, GridBorder>
}
export interface TableGrid {
  rows: number
  cols: number
  depth: number
  headerRows: number
  cells: GridCell[]
  covered: (Address & { masterRow: number; masterCol: number })[]
  missing: Address[]
  issues: GridIssue[]
}

export function sameBorder(a?: CellBorder, b?: CellBorder) {
  return a?.style === b?.style && a?.szEighths === b?.szEighths && a?.color === b?.color
}
function resolveBorder(
  model: TableModel,
  grid: TableGrid,
  cell: GridCell,
  side: Side,
  row: number,
  col: number,
  physical: TableCell,
): GridBorder {
  const direct = physical.borders?.[side]
  const base = { unit: 'eighthPt' as const }
  if (direct)
    return { ...base, state: 'uniform', source: 'tcBorders.' + side, value: direct, direct }
  const ctx = model.borderContext
  const key: keyof TableBorders =
    (side === 'top' && row > 0) || (side === 'bottom' && row < grid.rows - 1)
      ? 'insideH'
      : (side === 'left' && col > 0) || (side === 'right' && col < grid.cols - 1)
        ? 'insideV'
        : side
  const look = model.tableLook
  const first = (look?.firstRow ?? true) && row === 0,
    last = look?.lastRow && row === grid.rows - 1
  const left = (look?.firstColumn ?? true) && cell.col === 0,
    right = look?.lastColumn && cell.col + cell.colspan === grid.cols
  const band = Math.floor((row - Number(look?.firstRow ?? true)) / (ctx?.rowBandSize || 1)) % 2
  const active = [
    'wholeTable',
    look?.bandedColumns &&
      !left &&
      !right &&
      ((cell.col - Number(look.firstColumn)) % 2 ? 'band2Vert' : 'band1Vert'),
    (look?.bandedRows ?? true) && !first && !last && (band ? 'band2Horz' : 'band1Horz'),
    left && 'firstCol',
    right && 'lastCol',
    first && 'firstRow',
    last && 'lastRow',
    first && left && 'nwCell',
    first && right && 'neCell',
    last && left && 'swCell',
    last && right && 'seCell',
  ]
  const local = ctx ? ctx.direct : model.borders
  for (const kind of ['cell', 'table'] as const) {
    if (kind === 'table') {
      const value = local?.[key]
      if (value) return { ...base, state: 'uniform', source: 'tblBorders.' + key, value }
    }
    const rules = ctx?.rules
    if (!rules) continue
    for (let i = active.length - 1; i >= 0; i--) {
      const condition = active[i]
      if (!condition) continue
      for (let j = rules.length - 1; j >= 0; j--) {
        const rule = rules[j]
        if (rule.condition !== condition) continue
        const value = kind === 'cell' ? (rule.cell?.[side] ?? rule.cell?.[key]) : rule.table?.[key]
        if (value)
          return {
            ...base,
            state: 'uniform',
            source:
              'style:' +
              rule.styleId +
              '.' +
              condition +
              '.' +
              (kind === 'cell' ? 'tcBorders.' : 'tblBorders.') +
              (kind === 'cell' && rule.cell?.[side] ? side : key),
            value,
          }
      }
    }
  }
  if (model.tblStyleId && !ctx?.styleKnown)
    return { ...base, state: 'unknown', source: 'unresolvedStyle' }
  return { ...base, state: 'unset', source: 'unset' }
}

/** Each continuation has to match the entire preceding interval. Explicit grid
 * skips remain missing. A fully covered row is valid even with zero PM children. */
export function inspectTableGrid(model: TableModel, depth = 0): TableGrid {
  const rows = model.rows.length
  const declared =
    model.borderContext?.columns ?? model.colWidthsTwips?.length ?? model.colWidthsPct?.length ?? 0
  const grid: TableGrid = {
    rows,
    cols: declared,
    depth,
    headerRows: 0,
    cells: [],
    covered: [],
    missing: [],
    issues: [...(model.borderContext?.issues ?? [])],
  }
  const issue = (row: number, col: number, reason: string) => grid.issues.push({ row, col, reason })
  const widths: number[] = []
  if (!rows) issue(0, 0, 'empty table')
  for (const [row, cells] of model.rows.entries()) {
    let col = 0
    for (const c of cells) {
      const span = c.colSpan ?? 1
      if (!Number.isSafeInteger(span) || span < 1 || span > 16384) {
        issue(row, col, 'invalid gridSpan')
        return grid
      }
      col += span
    }
    widths.push(col)
    grid.cols = Math.max(grid.cols, col)
    if (declared && col > declared) issue(row, declared, 'row exceeds tblGrid')
    if (model.repeatHeaderRows?.[row]) {
      if (grid.headerRows === row) grid.headerRows++
      else issue(row, 0, 'non-contiguous header')
    }
  }
  if (grid.cols > 16384 || grid.cols * rows > 1000000) {
    issue(0, 0, 'grid exceeds inspection limit')
    return grid
  }
  let active = new Map<number, GridCell>()
  const physical = new Map<GridCell, TableCell[]>()
  for (const [row, cells] of model.rows.entries()) {
    const next = new Map<number, GridCell>()
    let col = 0
    const gap = (at: number) => grid.missing.push({ row, col: at })
    if (!cells.length) issue(row, 0, 'empty row')
    for (const c of cells) {
      const span = c.colSpan ?? 1
      if (c.gridGap) {
        issue(row, col, 'gridBefore/gridAfter')
        for (let i = 0; i < span; i++) gap(col + i)
      } else {
        const continuation = c.vMerge === 'continue'
        let master = continuation ? active.get(col) : undefined
        if (continuation && master?.colspan !== span) {
          issue(row, col, 'unmatched vMerge continuation')
          for (let i = 0; i < span; i++) gap(col + i)
        } else {
          if (master) master.rowspan++
          else {
            master = { row, col, rowspan: 1, colspan: span, borders: {} as GridCell['borders'] }
            physical.set(master, [])
            grid.cells.push(master)
          }
          physical.get(master)!.push(c)
          if (c.vMerge) next.set(col, master)
          for (let i = continuation ? 0 : 1; i < span; i++)
            grid.covered.push({ row, col: col + i, masterRow: master.row, masterCol: master.col })
        }
      }
      col += span
    }
    if (widths[row] < grid.cols) issue(row, widths[row], 'missing cell')
    while (col < grid.cols) gap(col++)
    active = next
  }
  for (const cell of grid.cells) {
    const parts = physical.get(cell)!
    for (const side of tableSides) {
      const start = side === 'bottom' ? parts.length - 1 : 0
      const end = side === 'top' ? 1 : parts.length
      const at = (i: number) =>
        resolveBorder(
          model,
          grid,
          cell,
          side,
          cell.row + i,
          cell.col + (side === 'right' ? cell.colspan - 1 : 0),
          parts[i],
        )
      let edge = at(start)
      for (let i = start + 1; i < end; i++) {
        const b = at(i)
        if (edge.state !== b.state || !sameBorder(edge.value, b.value)) {
          edge = { state: 'mixed', source: 'verticalSegments', unit: 'eighthPt' }
          break
        }
        if (edge.source !== b.source)
          edge = { state: edge.state, value: edge.value, source: 'multiple', unit: 'eighthPt' }
      }
      cell.borders[side] = edge
    }
  }
  return grid
}

// The master displayed by PM spans the whole merge, including the last
// continuation's lower border. Retain raw physical borders on the parse model.
export function logicalTableRows(model: TableModel): TableCell[][] {
  const rows: TableCell[][] = []
  let active = new Map<number, TableCell>()
  for (const row of model.rows) {
    const masters: TableCell[] = []
    const next = new Map<number, TableCell>()
    let col = 0
    for (const cell of row) {
      if (cell.vMerge === 'continue') {
        const owner = active.get(col)
        if (owner && owner.colSpan === cell.colSpan) {
          next.set(col, owner)
          if (owner.borders || cell.borders?.bottom) {
            owner.borders = { ...owner.borders }
            if (cell.borders?.bottom) owner.borders.bottom = cell.borders.bottom
            else delete owner.borders.bottom
            if (!Object.keys(owner.borders).length) delete owner.borders
          }
        }
      } else {
        const master = cell.vMerge === 'restart' ? { ...cell } : cell
        masters.push(master)
        if (cell.vMerge === 'restart') next.set(col, master)
      }
      col += cell.colSpan ?? 1
    }
    active = next
    rows.push(masters)
  }
  return rows
}

// PM stores a vertical group once. Its bottom edge belongs to the last
// physical cell. The original sides survive until specifically changed.
function mergeContinuationBorders(
  original: TableCell,
  owner: TableCell,
  edited: TableCell,
  last: boolean,
): CellBorders | undefined {
  const borders = { ...original.borders }
  for (const side of tableSides) {
    if (sameBorder(owner.borders?.[side], edited.borders?.[side])) continue
    if (side === 'top' || (side === 'bottom' && !last)) borders[side] = { style: 'nil' }
    else borders[side] = edited.borders?.[side]
  }
  return Object.keys(borders).length ? borders : undefined
}
export function sameTableGeometry(a: TableModel, b: TableModel) {
  return (
    a.rows.length === b.rows.length &&
    a.rows.every(
      (row, r) =>
        row.length === b.rows[r].length &&
        row.every((cell, c) => {
          const other = b.rows[r][c]
          return (
            (cell.colSpan ?? 1) === (other.colSpan ?? 1) &&
            !!cell.gridGap === !!other.gridGap &&
            cell.vMerge === other.vMerge
          )
        }),
    )
  )
}
export function tableDirectBorders(current: TableBorders | undefined, original: TableModel) {
  const direct = { ...(original.borderContext ? original.borderContext.direct : original.borders) }
  for (const key of [...tableSides, 'insideH', 'insideV'] as const)
    if (!sameBorder(original.borders?.[key], current?.[key])) direct[key] = current?.[key]
  return direct
}
/** For freshly converted physical rows only. Original tables retain ownership of untouched segments. */
export function restoreContinuationBorders(current: TableModel, original: TableModel) {
  type Group = {
    edited: TableCell
    previous: TableCell
    parts: TableCell[]
    originals: TableCell[]
  }
  const owners = new Map<number, Group>()
  const groups: Group[] = []
  for (const [r, row] of current.rows.entries()) {
    let col = 0
    for (const [c, cell] of row.entries()) {
      const previous = original.rows[r][c]
      if (cell.vMerge === 'restart') {
        const group: Group = { edited: cell, previous, parts: [], originals: [] }
        owners.set(col, group)
        groups.push(group)
      } else if (cell.vMerge === 'continue') {
        const owner = owners.get(col)
        if (owner) {
          owner.parts.push(cell)
          owner.originals.push(previous)
        }
      }
      col += cell.colSpan ?? 1
    }
  }
  for (const owner of groups) {
    const last = owner.parts.length - 1
    const previous = {
      ...owner.previous,
      borders: { ...owner.previous.borders, bottom: owner.originals[last]?.borders?.bottom },
    }
    owner.parts.forEach((part, i) => {
      part.borders = mergeContinuationBorders(
        owner.originals[i],
        previous,
        owner.edited,
        i === last,
      )
    })
    if (last >= 0) {
      const unchanged = sameBorder(previous.borders.bottom, owner.edited.borders?.bottom)
      owner.edited.borders = {
        ...owner.edited.borders,
        bottom: unchanged ? owner.previous.borders?.bottom : { style: 'nil' },
      }
    }
  }
}
