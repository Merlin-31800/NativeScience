import { randomUUID } from 'node:crypto'
import type {
  Block,
  Fragment,
  Frame,
  Identity,
  Page,
  Part,
  Point,
  RequestFor,
  Snapshot,
} from '../../shared/paperReader'
import { fail, Fault, graphemes, omissionMarker } from './common'
import { quad } from './layout'
// Internal only. Never include withheld content or its geometry in IPC / journal frames.
type Gaps = { omissions?: Point[] }
export type ParsedPage = Page & Gaps
export type Sheet = Frame & Pick<Page, 'blocks' | 'state' | 'omissionLinks'> & Gaps
export class ColumnLock extends Fault {
  constructor() {
    super('AMBIGUOUS')
  }
}
export function sheet({
  page0,
  label,
  mediaBox,
  cropBox,
  view,
  userUnit,
  rotate,
  blocks,
  state,
  omissions,
  omissionLinks,
}: ParsedPage): Sheet {
  return { page0, label, mediaBox, cropBox, view, userUnit, rotate, blocks, state, omissions, omissionLinks }
}

// Coordinates can veto a join, but only an internal verified edge can permit it.
function interrupted(page: Sheet, x: Pick<Block, 'quad'>, y: Pick<Block, 'quad'>) {
  if (!page.omissions?.length) return false
  const [a, b] = x.quad[0][0] < y.quad[0][0] ? [x.quad, y.quad] : [y.quad, x.quad]
  const low = Math.max(a[0][1], b[0][1]),
    high = Math.min(a[2][1], b[2][1])
  return (
    low < high &&
    a[2][0] < b[0][0] &&
    page.omissions.some(([u, v]) => a[2][0] < u && u < b[0][0] && low <= v && v <= high)
  )
}

// Follow only consecutively linked neighbours, never the intervening
// contents of other columns in the page's column-major storage order.
function linkedRange(page: Sheet, first: Block, last: Block) {
  if (first === last || !page.omissionLinks?.length) return
  const next = new Map(page.omissionLinks.map((edge) => [edge.fromBlockId, edge.toBlockId]))
  const selected = [first]
  for (const block of page.blocks) {
    if (block.blockId !== next.get(selected.at(-1)!.blockId)) continue
    selected.push(block)
    if (block === last) return selected
  }
}
export function hit(page: Sheet, { u, v }: RequestFor<'hit'>) {
  const matches = page.blocks.filter(({ quad: q }) => u >= q[0][0] && u <= q[2][0] && v >= q[0][1] && v <= q[2][1])
  // At a painted rule the neighbouring cell is not unambiguously determined.
  const [l, bottom, r, top] = page.view
  if (
    matches.some(
      ({ cell, quad: q }) =>
        cell &&
        Math.min(
          (u - q[0][0]) * (r - l),
          (q[2][0] - u) * (r - l),
          (v - q[0][1]) * (top - bottom),
          (q[2][1] - v) * (top - bottom),
        ) <= 0.5,
    )
  )
    fail('AMBIGUOUS')
  const text = matches.filter((b) => b.text)
  const candidates = text.length ? text : matches
  if (candidates.length !== 1) fail('AMBIGUOUS')
  const { blockId, breaks, quad: q } = candidates[0]
  const x = (u - q[0][0]) / (q[1][0] - q[0][0])
  let offset = 0
  for (let i = 1; i < breaks.length; i++) if (Math.abs(breaks[i] - x) < Math.abs(breaks[offset] - x)) offset = i
  return { page0: page.page0, blockId, offset }
}
export function freeze(
  identity: Identity,
  get: (page0: number) => Sheet,
  parts: Part[],
  separator: string,
): Snapshot {
  const fragments: Fragment[] = []
  const gaps: NonNullable<Snapshot['omissions']> = []
  let tsv: string | undefined,
    length = 0
  const add = (page: Sheet, block: Block, start = 0, end = block.breaks.length - 1, sep = separator) => {
    const { blocks, state, omissions, omissionLinks, ...frame } = page
    const { breaks, ...rest } = block
    const gs = graphemes(block.text)
    if (start < 0 || end > gs.length || start > end || (start === end && gs.length)) fail('INVALID')
    if ((start > 0 && breaks[start] === breaks[start - 1]) || (end > 0 && breaks[end] === breaks[end - 1]))
      fail('AMBIGUOUS')
    const text = gs.slice(start, end).join('')
    if ((length += text.length) > 64000 || fragments.length >= 512) fail('LIMIT')
    if (start || end !== gs.length) {
      const [[x, y], [r], [, t]] = block.quad
      rest.quad = quad([x + (r - x) * breaks[start], y, x + (r - x) * breaks[end], t])
    }
    // Crossing columns or supplying multiple explicit parts must not turn
    // an omitted run on this line into an apparent word space.
    const previous = fragments.at(-1)
    if (previous?.frame.page0 === page.page0 && previous.text && text) {
      if (omissionLinks?.some((e) => e.fromBlockId === previous.blockId && e.toBlockId === block.blockId)) {
        gaps.push({ beforeFragment: fragments.length })
        sep = omissionMarker
      } else if (interrupted(page, previous, rest)) fail('AMBIGUOUS')
    }
    fragments.push({
      ...rest,
      text,
      start,
      end,
      frame,
      before: gs.slice(Math.max(0, start - 16), start).join(''),
      after: gs.slice(end, end + 16).join(''),
      source: text ? 'native' : 'area',
      separator: fragments.length ? sep : '',
    })
  }
  for (const part of parts) {
    if (part.kind === 'range') {
      let { from, to } = part
      if (Math.abs(from.page0 - to.page0) > 31) fail('LIMIT')
      const find = (p: typeof from) => get(p.page0).blocks.findIndex((b) => b.blockId === p.blockId)
      if (find(from) < 0 || find(to) < 0) fail('NOT_READY')
      if (
        from.page0 > to.page0 ||
        (from.page0 === to.page0 &&
          (find(from) > find(to) || (find(from) === find(to) && from.offset > to.offset)))
      )
        [from, to] = [to, from]
      const first = get(from.page0).blocks[find(from)],
        last = get(to.page0).blocks[find(to)]
      for (const p of [first, last])
        if (p.kind === 'cell' || !p.text || (p.kind === 'margin' && !part.margins)) fail('AMBIGUOUS')
      if (from.offset >= first.breaks.length || to.offset >= last.breaks.length) fail('INVALID')
      const page = get(from.page0)
      const linked = from.page0 === to.page0 && linkedRange(page, first, last)
      if (linked) {
        const before = fragments.length
        for (const b of linked) {
          const start = b === first ? from.offset : 0,
            end = b === last ? to.offset : b.breaks.length - 1
          if (start < end) add(page, b, start, end)
        }
        if (fragments.length === before) fail('NOT_READY')
        continue
      }
      if (from.page0 === to.page0 && interrupted(page, first, last)) fail('AMBIGUOUS')
      if (first.column !== last.column && !part.continueColumns) throw new ColumnLock()
      for (let i = from.page0; i <= to.page0; i++) {
        const page = get(i)
        const selected = page.blocks.slice(
          i === from.page0 ? find(from) : 0,
          i === to.page0 ? find(to) + 1 : undefined,
        )
        const before = fragments.length
        for (const b of selected) {
          if (
            !b.text ||
            b.cell ||
            (b.kind === 'margin' && !part.margins) ||
            (!part.continueColumns && b.column !== first.column)
          )
            continue
          const start = i === from.page0 && b === first ? from.offset : 0,
            end = i === to.page0 && b === last ? to.offset : b.breaks.length - 1
          if (start < end) add(page, b, start, end)
        }
        if (before === fragments.length) fail('NOT_READY')
      }
      continue
    }
    const page = get(part.page0)
    if (part.kind === 'region') {
      const q = quad(part.rect)
      add(page, {
        blockId: 'area',
        quad: q,
        kind: 'region',
        confidence: 'region',
        text: '',
        column: 0,
        breaks: [0],
      })
    } else if (part.kind === 'block') {
      const b = page.blocks.find((b) => b.blockId === part.blockId) ?? fail('NOT_READY')
      add(page, b)
    } else {
      const cells = page.blocks.filter((b) => b.cell?.tableId === part.tableId)
      if (!cells.length) fail('NOT_READY')
      const rows = Math.max(...cells.map((b) => b.cell!.row + b.cell!.rowSpan)),
        cols = Math.max(...cells.map((b) => b.cell!.col + b.cell!.colSpan))
      if ((part.row ?? 0) >= rows || (part.col ?? 0) >= cols) fail('INVALID')
      const output: string[][] = []
      const seen = new Set<Block>()
      for (let r = part.row ?? 0; r < (part.row === undefined ? rows : part.row + 1); r++) {
        const row: string[] = []
        for (let c = part.col ?? 0; c < (part.col === undefined ? cols : part.col + 1); c++) {
          const b =
            cells.find(
              ({ cell: k }) => k && k.row <= r && k.row + k.rowSpan > r && k.col <= c && k.col + k.colSpan > c,
            ) ?? fail('AMBIGUOUS')
          if (!seen.has(b)) {
            add(page, b, 0, undefined, row.length ? '\t' : '\n')
            seen.add(b)
          }
          row.push(b.cell!.row === r && b.cell!.col === c ? b.text.replace(/[\t\r\n]/g, ' ') : '')
        }
        output.push(row)
      }
      if (parts.length === 1) tsv = output.map((row) => row.join('\t')).join('\n')
    }
  }
  const raw = fragments.map((f) => f.separator + f.text).join('')
  if (raw.length > 67000) fail('LIMIT')
  const snap = {
    ...identity,
    snapshotId: randomUUID(),
    parts,
    separator,
    raw,
    ...(tsv === undefined ? {} : { tsv }),
    fragments,
    ...(gaps.length ? { omissions: gaps } : {}),
    joined: raw.replace(/([a-z])-\n(?=[a-z])/gi, '$1'),
  }
  if (JSON.stringify(snap).length > 500000) fail('LIMIT')
  return snap
}
