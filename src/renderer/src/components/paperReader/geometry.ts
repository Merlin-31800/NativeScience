import type { Block, Box, Page, Part, Point, Quad } from '@shared/paperReader'
export type Endpoint = { page0: number; block: Block; offset: number; links?: Page['omissionLinks'] }
export const clamp = (n: number) => Math.max(0, Math.min(n, 1))
export function project(page: Page, [u, v]: Point): Point {
  const [l, b, r, t] = page.view,
    [a, c, d, e, x, y] = page.transform
  const px = l + u * (r - l),
    py = b + v * (t - b)
  return [(a * px + d * py + x) / page.width, (c * px + e * py + y) / page.height]
}
export function invert(page: Page, [i, j]: Point): Point {
  const [l, b, r, t] = page.view,
    [a, c, d, e, x, y] = page.transform
  const px = i * page.width - x,
    py = j * page.height - y,
    det = a * e - c * d
  return [clamp(((e * px - d * py) / det - l) / (r - l)), clamp(((a * py - c * px) / det - b) / (t - b))]
}
export function box([x, y]: Point, [r, t]: Point): Box {
  return [Math.min(x, r), Math.min(y, t), Math.max(x, r), Math.max(y, t)]
}
export function position(page: Page, q: Quad) {
  const [x, y, r, t] = box(project(page, q[0]), project(page, q[2]))
  return { left: x * 100 + '%', top: y * 100 + '%', width: (r - x) * 100 + '%', height: (t - y) * 100 + '%' }
}
export function hit(page: Page, [u, v]: Point, near = false): Endpoint | undefined {
  let best = near ? 1.1 : 0.12,
    block: Block | undefined,
    exact = 0
  for (const b of page.blocks) {
    const [[l, y], , [r, t]] = b.quad
    const dy = Math.max(y - v, v - t, 0) / (t - y)
    const dx =
      (Math.max(l - u, u - r, 0) * (page.view[2] - page.view[0])) / ((page.view[3] - page.view[1]) * (t - y))
    if (
      b.cell &&
      Math.min(
        (u - l) * (page.view[2] - page.view[0]),
        (r - u) * (page.view[2] - page.view[0]),
        (v - y) * (page.view[3] - page.view[1]),
        (t - v) * (page.view[3] - page.view[1]),
      ) <= 0.5
    )
      continue
    if (!dy && !dx && b.text && ++exact > 1) return
    const score = Math.hypot(dx, dy) + (b.text ? 0 : 0.1)
    if (score < best) {
      block = b
      best = score
    }
  }
  if (!block) return
  const x = (u - block.quad[0][0]) / (block.quad[2][0] - block.quad[0][0])
  const stops = block.breaks
  let offset = 0
  for (let i = 1; i < stops.length; i++) if (Math.abs(stops[i] - x) < Math.abs(stops[offset] - x)) offset = i
  return { block, page0: page.page0, offset, links: page.omissionLinks }
}
// A provisional highlight may span columns only along a verified edge.
function linked(a: Endpoint, b: Endpoint) {
  if (a.page0 !== b.page0 || a.links !== b.links) return false
  const x = a.block.blockId,
    y = b.block.blockId
  return a.links?.some(({ fromBlockId: l, toBlockId: r }) => (x === l && y === r) || (x === r && y === l))
}
function endpoint({ block, page0, offset }: Endpoint) {
  return { page0, blockId: block.blockId, offset }
}
export function selection(start: Endpoint, end: Endpoint, columns: boolean, margins: boolean): Part[] {
  const a = start.block,
    b = end.block
  if (a.cell || b.cell) {
    const from = a.cell,
      to = b.cell
    if (!from || !to || start.page0 !== end.page0 || from.tableId !== to.tableId)
      throw Error('请在同一张表内选择，或改用框选')
    const table = { kind: 'table' as const, page0: start.page0, tableId: from.tableId }
    if (from.row === to.row && from.col === to.col) return [{ ...table, row: from.row, col: from.col }]
    if (from.row !== to.row && from.col !== to.col) throw Error('请沿同一行或列拖动，或手动框选')
    const parts: Part[] = []
    const col = from.col === to.col
    const first = col ? from.row : from.col,
      last = col ? to.row : to.col
    for (let i = Math.min(first, last); i <= Math.max(first, last); i++)
      parts.push({ ...table, row: col ? i : from.row, col: col ? from.col : i })
    return parts
  }
  if (!a.text || !b.text) throw Error('请改用框选')
  // For a single page only freeze knows whether this is a column boundary
  // or an ambiguous gap. Submit the actual lock flag; never retry unlocked.
  if (!columns && a.column !== b.column && start.page0 !== end.page0)
    throw Error('已锁定起始栏，请开启续栏再选')
  if (start.page0 === end.page0 && start.links !== end.links) throw Error('页面已更新，请重新选择')
  if (!margins && (a.kind === 'margin' || b.kind === 'margin')) throw Error('请开启页眉页脚再选')
  return [{ kind: 'range', from: endpoint(start), to: endpoint(end), continueColumns: columns, margins }]
}
export function whole(page0: number, b: Block): Part {
  return b.cell
    ? { kind: 'table', page0, tableId: b.cell.tableId, row: b.cell.row, col: b.cell.col }
    : { kind: 'block', page0, blockId: b.blockId }
}

// Provisional paint only. Never derive a quote or attachment from this geometry.
export function trace(pages: Page[], a: Endpoint, b: Endpoint, columns: boolean, margins: boolean) {
  const paint: Record<number, Quad[]> = {}
  if (a.block.cell || b.block.cell) {
    const ca = a.block.cell,
      cb = b.block.cell
    if (!ca || !cb || a.page0 !== b.page0 || ca.tableId !== cb.tableId || (ca.col !== cb.col && ca.row !== cb.row))
      return paint
    const blocks = pages.find((p) => p.page0 === a.page0)?.blocks || []
    paint[a.page0] = blocks
      .filter(
        ({ cell: c }) =>
          c &&
          c.tableId === ca.tableId &&
          c.row >= Math.min(ca.row, cb.row) &&
          c.row <= Math.max(ca.row, cb.row) &&
          c.col >= Math.min(ca.col, cb.col) &&
          c.col <= Math.max(ca.col, cb.col),
      )
      .map((x) => x.quad)
    return paint
  }
  const acrossGap = linked(a, b)
  if (!columns && a.block.column !== b.block.column && !acrossGap) return paint
  const index = (p: Page, z: Endpoint) => p.blocks.findIndex((x) => x.blockId === z.block.blockId)
  const same = pages.find((p) => p.page0 === a.page0)
  if (
    a.page0 > b.page0 ||
    (a.page0 === b.page0 &&
      same &&
      (index(same, a) > index(same, b) || (a.block === b.block && a.offset > b.offset)))
  )
    [a, b] = [b, a]
  for (const p of pages) {
    if (p.page0 < a.page0 || p.page0 > b.page0) continue
    const lo = p.page0 === a.page0 ? index(p, a) : 0,
      hi = p.page0 === b.page0 ? index(p, b) : p.blocks.length - 1
    for (let i = lo; i <= hi; i++) {
      const line = p.blocks[i]
      if (
        !line?.text ||
        line.cell ||
        (acrossGap ? i !== lo && i !== hi : !columns && line.column !== a.block.column) ||
        (!margins && line.kind === 'margin')
      )
        continue
      const [[l, y], , [r, t]] = line.quad
      const x0 = i === lo && p.page0 === a.page0 ? l + (r - l) * line.breaks[a.offset] : l
      const x1 = i === hi && p.page0 === b.page0 ? l + (r - l) * line.breaks[b.offset] : r
      if (x1 > x0)
        (paint[p.page0] ??= []).push([
          [x0, y],
          [x1, y],
          [x1, t],
          [x0, t],
        ])
    }
  }
  return paint
}
