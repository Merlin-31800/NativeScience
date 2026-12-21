// Native Science DW-001. Widths are in eighths of a point.
import type { CellBorder } from '@genoffice/docx-engine'

const off = { style: 'nil' },
  heavy = { style: 'single', szEighths: 12, color: '000000' },
  light = { ...heavy, szEighths: 6 }
export const tableLines = { top: heavy, bottom: heavy, left: off, right: off, insideH: off, insideV: off }
export function expected(cell: { row: number; rowspan: number }, rows: number, header: number) {
  const end = cell.row + cell.rowspan
  return {
    top: cell.row === 0 ? heavy : off,
    bottom: end === rows ? heavy : end === header ? light : off,
    left: off,
    right: off,
  }
}
export function matches(b: CellBorder | undefined, t: CellBorder) {
  if (!b) return false
  return t.style === 'nil'
    ? ['nil', 'none'].includes(b.style)
    : b.style === t.style &&
        b.szEighths === t.szEighths &&
        ['000000', 'auto'].includes(b.color ?? 'auto')
}
