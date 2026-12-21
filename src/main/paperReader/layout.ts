import type { Block, Box, Frame, Point, Quad } from '../../shared/paperReader'
import type { TextContent } from 'pdfjs-dist/types/src/display/api'
import { fail, graphemes } from './common'
import { glyphIndex } from './glyphs'
export function quad([x, y, r, t]: Box): Quad {
  if (![x, y, r, t].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) || x >= r || y >= t) fail('INVALID')
  return [
    [x, y],
    [r, y],
    [r, t],
    [x, t],
  ]
}
export function normalized([l, b, r, t]: Box, x: number, y: number): Point {
  return [(x - l) / (r - l), (y - b) / (t - b)]
}
type Ops = { fnArray: number[]; argsArray: any[] }
type Edge = { at: number; lo: number; hi: number }
type Ink = {
  vertical: Edge[]
  horizontal: Edge[]
  images: Quad[]
  otherPath: boolean
}
function graphics(view: Box, list: Ops, O: Record<string, number>): Ink {
  const vertical: Edge[] = [],
    horizontal: Edge[] = [],
    images: Quad[] = []
  let otherPath = false
  let m = [1, 0, 0, 1, 0, 0]
  const stack: number[][] = []
  const xy = (x: number, y: number) => normalized(view, m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
  // Only stroked paths establish table boundaries. Clips and painted
  // backgrounds must never manufacture selectable cells.
  let vStart = 0,
    hStart = 0
  const line = ([x, y]: Point, [u, v]: Point) => {
    if (Math.abs(x - u) < 0.0001 && Math.abs(y - v) > 0.009)
      vertical.push({ at: x, lo: Math.min(y, v), hi: Math.max(y, v) })
    else if (Math.abs(y - v) < 0.0001 && Math.abs(x - u) > 0.02)
      horizontal.push({ at: y, lo: Math.min(x, u), hi: Math.max(x, u) })
    else otherPath = true
  }
  for (let i = 0; i < list.fnArray.length; i++) {
    const f = list.fnArray[i],
      a = list.argsArray[i]
    if (f === O.save) stack.push(m)
    if (f === O.restore) m = stack.pop() ?? m
    if (f === O.transform) {
      const [x, y, z, w, h, k] = m,
        [p, q, r, s, t, u] = a
      m = [x * p + z * q, y * p + w * q, x * r + z * s, y * r + w * s, x * t + z * u + h, y * t + w * u + k]
    }
    if ([O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject].includes(f)) {
      const pts = [xy(0, 0), xy(1, 0), xy(1, 1), xy(0, 1)]
      const xs = pts.map((p) => p[0]),
        ys = pts.map((p) => p[1])
      const box: Box = [
        Math.max(0, Math.min(...xs)),
        Math.max(0, Math.min(...ys)),
        Math.min(1, Math.max(...xs)),
        Math.min(1, Math.max(...ys)),
      ]
      if (box[2] > box[0] && box[3] > box[1]) images.push(quad(box))
    }
    if (
      [O.stroke, O.closeStroke, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke].includes(f)
    ) {
      vStart = vertical.length
      hStart = horizontal.length
    } else if ([O.endPath, O.fill, O.eoFill].includes(f)) {
      vertical.length = vStart
      horizontal.length = hStart
    }
    if (f !== O.constructPath) continue
    let j = 0,
      prev: Point | undefined
    for (const op of a[0]) {
      const p = xy(a[1][j], a[1][j + 1])
      if (op === O.rectangle) {
        const [x, y, w, h] = a[1].slice(j, j + 4),
          q = xy(x + w, y),
          r = xy(x + w, y + h),
          s = xy(x, y + h)
        line(p, q)
        line(q, r)
        line(r, s)
        line(s, p)
        j += 4
      } else if (op === O.moveTo || op === O.lineTo) {
        if (prev && op === O.lineTo) line(prev, p)
        prev = p
        j += 2
      } else if (op !== O.closePath) {
        otherPath = true
        break
      }
    }
  }
  vertical.length = vStart
  horizontal.length = hStart
  return { vertical, horizontal, images, otherPath }
}
const left = (b: Block) => b.quad[0][0],
  right = (b: Block) => b.quad[1][0],
  mid = (b: Block) => (b.quad[0][1] + b.quad[2][1]) / 2
const order = (a: Block, b: Block) => (Math.abs(mid(a) - mid(b)) < 0.004 ? left(a) - left(b) : mid(b) - mid(a))
const unique = (a: number[]) => a.sort((x, y) => x - y).filter((v, i) => !i || v - a[i - 1] > 0.002)
function tables(lines: Block[], { horizontal: H, vertical: V }: Ink, omissions: Point[]) {
  if (H.length + V.length > 1000) return
  const spans = new Set<string>()
  for (const edge of H) {
    const edges = H.filter((e) => Math.abs(e.lo - edge.lo) < 0.002 && Math.abs(e.hi - edge.hi) < 0.002)
    if (edges.length < 3) continue
    const top = Math.max(...edges.map((e) => e.at)),
      bottom = Math.min(...edges.map((e) => e.at))
    if (edge.at !== top || spans.has(String(edge.lo) + top)) continue
    spans.add(String(edge.lo) + top)
    const vs = V.filter((e) => e.at >= edge.lo - 0.002 && e.at <= edge.hi + 0.002 && e.hi > bottom && e.lo < top)
    const xs = unique(vs.map((e) => e.at)),
      ys = unique(
        H.filter((e) => e.at >= bottom && e.at <= top && e.lo >= edge.lo - 0.002 && e.hi <= edge.hi + 0.002).map(
          (e) => e.at,
        ),
      ).reverse()
    if (xs.length < 3 || xs.length > 32 || ys.length > 150 || xs[0] < 0 || xs.at(-1)! > 1 || bottom < 0 || top > 1)
      continue
    // A recovered cell would join its runs and erase any missing evidence.
    if (omissions.some(([x, y]) => x > xs[0] && x < xs.at(-1)! && y > bottom && y < top)) continue
    const cells: Block[] = [],
      taken = new Set<string>()
    const tableId = 'grid' + spans.size
    const vertical = (r: number, c: number) =>
      vs.some((e) => Math.abs(e.at - xs[c]) < 0.002 && e.lo <= ys[r + 1] + 0.002 && e.hi >= ys[r] - 0.002)
    const horizontal = (r: number, c: number) =>
      H.some((e) => Math.abs(e.at - ys[r]) < 0.002 && e.lo <= xs[c] + 0.002 && e.hi >= xs[c + 1] - 0.002)
    let valid = true
    for (let r = 0; r < ys.length - 1; r++)
      for (let c = 0; c < xs.length - 1; c++) {
        if (taken.has(r + ':' + c)) continue
        let end = c + 1,
          last = r + 1
        while (end < xs.length - 1 && !vertical(r, end)) end++
        while (last < ys.length - 1 && !horizontal(last, c)) last++
        for (let y = r; y < last; y++)
          for (let x = c; x < end; x++) {
            if (
              vertical(y, x) !== (x === c) ||
              horizontal(y, x) !== (y === r) ||
              !vertical(y, end) ||
              !horizontal(last, x)
            )
              valid = false
            taken.add(y + ':' + x)
          }
        const content = lines
          .filter(
            (b) =>
              !b.cell &&
              mid(b) < ys[r] &&
              mid(b) > ys[last] &&
              left(b) >= xs[c] &&
              right(b) <= xs[end] &&
              b.quad[0][1] >= ys[last] &&
              b.quad[2][1] <= ys[r],
          )
          .sort(order)
        const text = content.map((b) => b.text).join(' ')
        cells.push({
          blockId: tableId + '.' + r + '.' + c,
          column: 0,
          kind: 'cell',
          text,
          quad: quad([xs[c], ys[last], xs[end], ys[r]]),
          // The selectable cell is the entire rectangle. A single native run
          // still has caret positions within that rectangle, including padding.
          breaks:
            content.length === 1
              ? content[0].breaks.map(
                  (stop) =>
                    (left(content[0]) - xs[c] + stop * (right(content[0]) - left(content[0]))) / (xs[end] - xs[c]),
                )
              : [],
          confidence: 'grid',
          cell: {
            tableId,
            row: r,
            col: c,
            rowSpan: last - r,
            colSpan: end - c,
            headers: [],
            rowLabel: '',
            unit: '',
            footnotes: [],
          },
        })
      }
    const inside = lines.filter(
      (b) => b.quad[0][1] < top && b.quad[2][1] > bottom && right(b) > xs[0] && left(b) < xs.at(-1)!,
    )
    if (
      !valid ||
      inside.length < 2 ||
      inside.some(
        (b) =>
          b.cell ||
          !cells.some(
            (c) =>
              b.quad[2][1] <= c.quad[2][1] &&
              b.quad[0][1] >= c.quad[0][1] &&
              left(b) >= left(c) &&
              right(b) <= right(c),
          ),
      )
    )
      continue
    const notes = lines
      .filter((b) => mid(b) <= bottom && mid(b) > bottom - 0.06 && /^(?:注|note|[*†])/i.test(b.text))
      .map((b) => b.text)
    for (const b of cells) {
      const k = b.cell!
      const above = cells.filter(
        (a) => a.cell!.row < k.row && a.cell!.col <= k.col && a.cell!.col + a.cell!.colSpan > k.col,
      )
      k.headers = above
        .filter(
          (a) => a.cell!.row === 0 || a.cell!.colSpan > 1 || (above[0]?.cell!.colSpan! > 1 && a.cell!.row === 1),
        )
        .map((a) => a.text)
      k.rowLabel =
        cells.find((a) => a.cell!.col === 0 && a.cell!.row <= k.row && a.cell!.row + a.cell!.rowSpan > k.row)
          ?.text ?? ''
      const units = new Set(k.headers.flatMap((h) => h.match(/°[CF]|℃|%|\b(?:kg|mg|mm|ms|cm|kPa|Hz|mL)\b/g) ?? []))
      const compound = k.headers.some((h) => /[\/／·⁻²³^]|\bper\b|每/i.test(h))
      k.unit = !compound && units.size === 1 ? [...units][0] : ''
      k.footnotes = notes
    }
    lines.splice(0, lines.length, ...lines.filter((b) => !inside.includes(b)), ...cells)
  }
}
// Find gutters between neighbouring runs on the same baseline. Use the
// intersection of overlapping whitespace bands instead of splitting at 50%.
function columns(blocks: Block[]) {
  const body = blocks.filter((b) => b.kind === 'text' || b.kind === 'caption').sort((a, b) => mid(b) - mid(a))
  const gaps: { lo: number; hi: number }[] = []
  for (let i = 0; i < body.length; ) {
    const base = body[i],
      row: Block[] = []
    const tolerance = Math.min(0.01, (base.quad[2][1] - base.quad[0][1]) * 0.5)
    while (i < body.length && Math.abs(mid(body[i]) - mid(base)) <= tolerance) row.push(body[i++])
    row.sort((a, b) => left(a) - left(b))
    let edge = right(row[0])
    for (const b of row.slice(1)) {
      if (left(b) - edge >= 0.035) gaps.push({ lo: edge, hi: left(b) })
      edge = Math.max(edge, right(b))
    }
  }
  const bands: { lo: number; hi: number }[] = []
  for (const gap of gaps.sort((a, b) => a.hi - a.lo - (b.hi - b.lo))) {
    const overlap = bands.filter((b) => Math.min(gap.hi, b.hi) - Math.max(gap.lo, b.lo) > 0.012)
    if (!overlap.length) bands.push({ ...gap })
    else if (overlap.length === 1) {
      overlap[0].lo = Math.max(overlap[0].lo, gap.lo)
      overlap[0].hi = Math.min(overlap[0].hi, gap.hi)
    }
  }
  if (!bands.length && body.some((b) => right(b) <= 0.5) && body.some((b) => left(b) >= 0.5))
    bands.push({ lo: 0.5, hi: 0.5 })
  if (!bands.length) return false
  const cuts = bands.map((b) => (b.lo + b.hi) / 2).sort((a, b) => a - b)
  let uncertain = false
  for (const b of body) {
    if (cuts.some((x) => left(b) < x && x < right(b))) {
      uncertain = true
      continue
    }
    b.column = 1 + cuts.filter((x) => x <= left(b)).length
  }
  return uncertain
}
export type Line = {
  block: Block
  operators: number[]
  blocked: Set<number>
  ordinal: number
  gapFrom?: { block: Block; count: number }
}
export function nativeLines(frame: Frame, content: TextContent, list: Ops, O: Record<string, number>) {
  const lines: Line[] = [],
    omissions: Point[] = [],
    positions = glyphIndex(content, list, O)
  let length = 0,
    ordinal = 0,
    uncertain = false
  for (const item of content.items) {
    if (!('str' in item) || !item.str.trim()) continue
    ordinal++
    if ((length += item.str.length) > 60000 || lines.length >= 2500 || omissions.length >= 8192) fail('LIMIT')
    const [a, b, c, d, x, y] = item.transform,
      style = content.styles[item.fontName]
    const h = Math.hypot(c, d),
      w = item.width
    // Missing metrics are NaN for some non-embedded and Type3 fonts.
    // A fixed-pitch em box reserves a quarter of the line for descenders.
    const mono = style?.fontFamily === 'monospace'
    const descent = Number.isFinite(style?.descent) ? style.descent : mono ? -0.25 : -0.2
    const ascent = Number.isFinite(style?.ascent) ? style.ascent : mono ? 0.75 : 0.85
    const operators: number[] = [],
      blocked = new Set<number>()
    const stops = positions(item, [x, y + h * descent, x + w, y + h * ascent], operators, blocked)
    if (stops === null || !h || !w || a <= 0 || Math.abs(b) > 0.001 || Math.abs(c) > 0.001 || item.dir !== 'ltr') {
      uncertain = true
      if (stops === null && w > 0 && h > 0)
        omissions.push(normalized(frame.view, x + w / 2, y + (h * (ascent + descent)) / 2))
      continue
    }
    const [l, low] = normalized(frame.view, x, y + h * descent),
      [r, high] = normalized(frame.view, x + w, y + h * ascent)
    if (l < 0 || low < 0 || r > 1 || high > 1 || l >= r || low >= high) {
      uncertain = true
      continue
    }
    const kind = /^(?:Fig(?:ure)?\.?\s*\d|图\s*\d)/i.test(item.str)
      ? 'caption'
      : low > 0.94 || high < 0.06
        ? 'margin'
        : 'text'
    lines.push({
      operators,
      blocked,
      ordinal,
      block: {
        kind,
        blockId: 'b' + lines.length,
        column: 0,
        text: item.str,
        quad: quad([l, low, r, high]),
        breaks: stops ?? [],
        confidence: 'estimated',
      },
    })
  }
  return { lines, uncertain, omissions }
}

export function layoutPage(
  frame: Frame,
  content: TextContent,
  list: Ops,
  O: Record<string, number>,
  native = nativeLines(frame, content, list, O),
) {
  const blocks = native.lines.map((l) => l.block),
    ink = graphics(frame.view, list, O)
  let uncertain = native.uncertain
  tables(blocks, ink, native.omissions)
  // Count a stroke as covered only if its whole length is a recovered table border.
  if (list.fnArray.includes(O.stroke)) {
    const cells = blocks.filter((b) => b.cell)
    const covered = (e: Edge, axis: 0 | 1) => {
      const along = axis === 0 ? 1 : 0
      const touching = cells
        .filter((b) => [b.quad[0][axis], b.quad[2][axis]].some((at) => Math.abs(at - e.at) < 0.002))
        .sort((a, b) => a.quad[0][along] - b.quad[0][along])
      let end = e.lo
      for (const b of touching) if (b.quad[0][along] <= end + 0.002) end = Math.max(end, b.quad[2][along])
      return end >= e.hi - 0.002
    }
    uncertain ||=
      ink.otherPath ||
      !cells.length ||
      ink.vertical.some((e) => !covered(e, 0)) ||
      ink.horizontal.some((e) => !covered(e, 1))
  }
  const uncertainColumns = columns(blocks)
  uncertain ||= uncertainColumns
  for (const b of blocks) {
    if (b.breaks.length) continue
    const gs = graphemes(b.text)
    const weights = gs.map((s) =>
      /^\s$/.test(s)
        ? 0.33
        : /^[il.,!|']$/.test(s)
          ? 0.28
          : /^[MW@]$/.test(s)
            ? 0.9
            : /^[\x00-\x7f]$/.test(s)
              ? 0.55
              : 1,
    )
    const sum = weights.reduce((a, b) => a + b, 0)
    let pos = 0
    b.breaks = [0, ...weights.map((n) => (pos += n) / sum)]
  }
  for (const q of ink.images)
    blocks.push({
      blockId: 'img' + blocks.length,
      kind: 'figure',
      column: 0,
      quad: q,
      text: '',
      breaks: [0],
      confidence: 'region',
    })
  if (blocks.length > 3000 || JSON.stringify(blocks).length > 3000000) fail('LIMIT')
  // A verified text-flow edge can still be invalidated by the final layout.
  // Never infer a link from whitespace, column membership or page state.
  const omissionLinks: { fromBlockId: string; toBlockId: string }[] = []
  const final = new Set(blocks)
  for (const { block: b, gapFrom } of native.lines) {
    if (!gapFrom) continue
    const a = gapFrom.block
    if (!final.has(a) || !final.has(b) || a.kind !== 'text' || b.kind !== 'text') continue
    const y = mid(a)
    // Another partially painted or unmappable item may have disappeared
    // from the public blocks too. It must not be mistaken for verified ink loss.
    const count = native.omissions.reduce(
      (n, [x, v]) => n + Number(left(a) < x && x < right(b) && a.quad[0][1] <= v && v <= a.quad[2][1]),
      0,
    )
    if (count !== gapFrom.count) continue
    if (ink.vertical.some((e) => e.lo <= y && y <= e.hi && left(a) < e.at && e.at < right(b))) continue
    if (
      blocks.some(
        (other) =>
          other !== a &&
          other !== b &&
          left(other) < right(b) &&
          right(other) > left(a) &&
          other.quad[0][1] < y &&
          y < other.quad[2][1],
      )
    )
      continue
    omissionLinks.push({ fromBlockId: a.blockId, toBlockId: b.blockId })
  }
  return {
    blocks: blocks.sort((a, b) => a.column - b.column || order(a, b)),
    omissionLinks,
    uncertain,
  }
}
