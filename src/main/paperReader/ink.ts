import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/types/src/display/api'
import type { Box, Point } from '../../shared/paperReader'
import { graphemes } from './common'
import { quad, type Line } from './layout'

type Ops = { fnArray: number[]; argsArray: any[] }
type Surface = { context: CanvasRenderingContext2D }
type Factory = { create(w: number, h: number): Surface; destroy(s: Surface): void }
type Candidate = { lines: Line[]; uncertain: boolean; omissions: Point[] }
type Span = { line: Line; start: number; end: number; box: Box; valid: boolean; invisible?: boolean }
type Layer = { operators: Set<number>; spans: Span[] }
const overlaps = (a: Box, b: Box) => a[0] < b[2] + 1 && a[2] + 1 > b[0] && a[1] < b[3] + 1 && a[3] + 1 > b[1]

// PDF.js 4.10.38 caches separate display and getOperatorList streams. Check
// correspondence before replay. Only the isolated worker owns this page.
function displayState(page: PDFPageProxy, ops: Ops, show: number) {
  const states = (
    page as unknown as {
      _intentStates: Map<string, { displayReadyCapability?: unknown; operatorList: Ops & { lastChunk: boolean } }>
    }
  )._intentStates
  const ready = [...states.values()].filter((s) => s.displayReadyCapability && s.operatorList.lastChunk)
  if (ready.length !== 1) return
  const list = ready[0].operatorList
  if (list.fnArray.length !== ops.fnArray.length) return
  for (let i = 0; i < list.fnArray.length; i++) {
    if (list.fnArray[i] !== ops.fnArray[i]) return
    if (list.fnArray[i] !== show) continue
    const a = list.argsArray[i][0],
      b = ops.argsArray[i][0]
    if (
      a.length !== b.length ||
      a.some((g: any, j: number) =>
        typeof g === 'number' ? g !== b[j] : g.unicode !== b[j].unicode || g.width !== b[j].width,
      )
    )
      return
  }
  return ready[0]
}

// Insert invisible optional-content scopes around selected text draws only.
// ShowText still advances the text matrix (including Type3 and TJ). The
// original display list, annotation policy and all other paint stay intact.
function without(original: Ops, operators: Set<number>, O: Record<string, number>, marker: object) {
  const fnArray: number[] = [],
    argsArray: any[] = []
  for (let i = 0; i < original.fnArray.length; i++) {
    const mute = operators.has(i)
    if (mute) {
      fnArray.push(O.beginMarkedContentProps)
      argsArray.push(['OC', marker])
    }
    fnArray.push(original.fnArray[i])
    argsArray.push(original.argsArray[i])
    if (mute) {
      fnArray.push(O.endMarkedContent)
      argsArray.push(null)
    }
  }
  return { ...original, fnArray, argsArray }
}

function plan(lines: Line[], width: number, height: number) {
  const spans: Span[] = [],
    groups = new Map<number, Span[]>()
  for (const line of lines) {
    const { block, operators } = line
    const [[l, y], [r], [, t]] = block.quad
    if (
      !operators.length ||
      block.breaks.length !== operators.length + 1 ||
      !Array.from(operators).every(Number.isInteger)
    )
      continue
    // An entire line must fit before admitting it. Never keep a truncated
    // prefix just because the work budget ran out.
    const count = operators.reduce((n, op, i) => n + Number(i === 0 || op !== operators[i - 1]), 0)
    if (spans.length + count > 8192) continue
    for (let start = 0, end = 0; start < operators.length; start = end) {
      const operator = operators[start]
      while (end < operators.length && operators[end] === operator) end++
      const box: Box = [
        (l + (r - l) * block.breaks[start]) * width,
        (1 - t) * height,
        (l + (r - l) * block.breaks[end]) * width,
        (1 - y) * height,
      ]
      const span = { line, start, end, box, valid: false }
      spans.push(span)
      if (!groups.has(operator)) groups.set(operator, [])
      groups.get(operator)!.push(span)
    }
  }
  // Neighbouring or superposed text must not supply another run's ink.
  // At most three disjoint sets, irrespective of page text density.
  const layers: Layer[] = Array.from({ length: 3 }, () => ({ operators: new Set(), spans: [] }))
  let budget = 4000000
  for (const [op, group] of groups) {
    if (budget <= 0) break
    // Multiple items originating in one draw cannot be muted independently.
    if (
      group.some((a, i) => {
        for (let j = 0; j < i; j++) if (--budget < 0 || overlaps(a.box, group[j].box)) return true
        return false
      })
    )
      continue
    const layer = layers.find((layer) =>
      group.every((a) => !layer.spans.some((b) => --budget < 0 || overlaps(a.box, b.box))),
    )
    if (!layer) continue
    layer.operators.add(op)
    layer.spans.push(...group)
  }
  return { layers: layers.filter((l) => l.spans.length), spans }
}

function retain(native: Candidate, spans: Span[], ops: Ops, O: Record<string, number>) {
  const kept: Line[] = []
  // Adjacent source items must be in the same uninterrupted text flow.
  // A positioning reset, unsupported item or untested span breaks the chain.
  let previous: Line | undefined,
    gap = 0,
    ordinal = 0,
    edge = 0
  const resets = new Set([
    O.beginText,
    O.endText,
    O.moveText,
    O.setLeadingMoveText,
    O.setTextMatrix,
    O.nextLine,
    O.transform,
    O.paintFormXObjectBegin,
    O.paintFormXObjectEnd,
  ])
  const accept = (line: Line) => {
    if (previous && gap) {
      const a = previous.block.quad,
        b = line.block.quad
      const first = previous.operators.at(-1)!,
        last = line.operators[0]
      if (
        first <= last &&
        a[2][0] < b[0][0] &&
        edge <= b[0][0] + 1e-9 &&
        Math.abs(a[0][1] - b[0][1]) < 1e-6 &&
        Math.abs(a[2][1] - b[2][1]) < 1e-6 &&
        !ops.fnArray.slice(first + 1, last).some((op) => resets.has(op))
      )
        line.gapFrom = { block: previous.block, count: gap }
    }
    kept.push(line)
    previous = line
    edge = line.block.quad[2][0]
    gap = 0
  }
  const byLine = new Map<Line, Span[]>()
  for (const s of spans) {
    if (!byLine.has(s.line)) byLine.set(s.line, [])
    byLine.get(s.line)!.push(s)
  }
  for (const line of native.lines) {
    if (line.ordinal !== ordinal + 1) previous = undefined
    ordinal = line.ordinal
    const parts = byLine.get(line)
    if (parts?.length && parts.every((s) => s.valid)) {
      accept(line)
      continue
    }
    native.uncertain = true
    const b = line.block
    const [[l, y], [r], [, t]] = b.quad
    if (!parts) {
      previous = undefined
      native.omissions.push([(l + r) / 2, (y + t) / 2])
      continue
    }
    const gs = graphemes(b.text)
    let visiblePart = 0
    for (const { start, end, valid, invisible } of parts) {
      const text = gs.slice(start, end).join(''),
        a = b.breaks[start],
        z = b.breaks[end]
      if (!text.trim()) continue
      if (z <= a) {
        previous = undefined
        continue
      }
      if (!valid || kept.length >= 2500) {
        if (
          invisible &&
          previous &&
          edge <= l + (r - l) * a + 1e-9 &&
          Math.abs(previous.block.quad[0][1] - y) < 1e-6 &&
          Math.abs(previous.block.quad[2][1] - t) < 1e-6
        ) {
          gap++
          edge = l + (r - l) * z
        } else previous = undefined
        native.omissions.push([l + ((r - l) * (a + z)) / 2, (y + t) / 2])
        continue
      }
      accept({
        ...line,
        operators: line.operators.slice(start, end),
        block: {
          ...b,
          kind: b.kind === 'caption' ? 'text' : b.kind,
          blockId: b.blockId + '.v' + visiblePart++,
          text,
          quad: quad([l + (r - l) * a, y, l + (r - l) * z, t]),
          breaks: b.breaks.slice(start, end + 1).map((n) => (n - a) / (z - a)),
        },
      })
    }
  }
  native.lines = kept
}

export async function verifyInk(
  page: PDFPageProxy,
  pdf: PDFDocumentProxy,
  ops: Ops,
  O: Record<string, number>,
  annotationMode: number,
  native: Candidate,
  factory: Factory,
) {
  let surface: Surface | undefined
  try {
    const state = displayState(page, ops, O.showText)
    if (!state) throw Error('display list mismatch')
    // Use a fixed proof viewport across every zoom / rotation, cropped to
    // the text envelope. Only one temporary canvas is live per parser.
    const unit = page.getViewport({ scale: 1, rotation: 0 })
    const scale = Math.min(
      1.5,
      Math.sqrt(1000000 / (unit.width * unit.height)),
      4096 / Math.max(unit.width, unit.height),
    )
    const viewport = page.getViewport({ scale, rotation: 0 })
    const { width, height } = viewport
    const { layers, spans } = plan(native.lines, width, height)
    if (!layers.length) return retain(native, spans, ops, O)
    let x0 = width,
      y0 = height,
      x1 = 0,
      y1 = 0
    for (const {
      box: [l, t, r, b],
    } of spans) {
      x0 = Math.min(x0, l)
      y0 = Math.min(y0, t)
      x1 = Math.max(x1, r)
      y1 = Math.max(y1, b)
    }
    x0 = Math.max(0, Math.floor(x0) - 2)
    y0 = Math.max(0, Math.floor(y0) - 2)
    const w = Math.ceil(x1) + 2 - x0,
      h = Math.ceil(y1) + 2 - y0
    if (!(w > 0 && h > 0 && w * h <= 1050000)) throw Error('proof budget')
    surface = factory.create(w, h)
    const ctx = surface.context
    const draw = async (config?: ReturnType<PDFDocumentProxy['getOptionalContentConfig']>) => {
      await page.render({
        canvasContext: ctx,
        viewport,
        annotationMode,
        transform: [1, 0, 0, 1, -x0, -y0],
        optionalContentConfigPromise: config,
      }).promise
      return ctx.getImageData(0, 0, w, h).data
    }
    const full = await draw()
    const original = state.operatorList
    const marker = {}
    const config = await pdf.getOptionalContentConfig()
    const hidden = {
      renderingIntent: config.renderingIntent,
      isVisible: (g: object) => g !== marker && config.isVisible(g),
    } as typeof config
    let budget = 4000000
    const symbols = new Map<Line, string[]>()
    for (const layer of layers) {
      if (budget <= 0) break
      let muted: Uint8ClampedArray
      try {
        state.operatorList = { ...original, ...without(original, layer.operators, O, marker) }
        muted = await draw(Promise.resolve(hidden))
      } finally {
        state.operatorList = original
      }
      for (const span of layer.spans) {
        const { line, start, end, box } = span
        if (budget <= 0) break
        const b = line.block,
          gs = symbols.get(line) ?? graphemes(b.text)
        symbols.set(line, gs)
        const [[left], [right]] = b.quad
        const top = Math.max(0, Math.ceil(box[1] - y0 - 0.5)),
          bottom = Math.min(h, Math.ceil(box[3] - y0 - 0.5))
        const pixel = (index: number) => Math.ceil((left + (right - left) * b.breaks[index]) * width - x0 - 0.5)
        let seen = false,
          all = true,
          tested = false
        for (let i = start; i < end; i++) {
          if (!gs[i].trim() || b.breaks[i] === b.breaks[i + 1]) continue
          const l = pixel(i),
            r = pixel(i + 1)
          if (r <= l || bottom <= top || budget <= 0) {
            all = false
            tested = false
            break
          }
          tested = true
          let changed = false
          for (let y = top; y < bottom && !changed && budget > 0; y++) {
            for (let x = l; x < r; x++) {
              if (--budget < 0) break
              const j = (y * w + x) * 4
              if (full[j] !== muted[j] || full[j + 1] !== muted[j + 1] || full[j + 2] !== muted[j + 2]) {
                changed = true
                break
              }
            }
          }
          all &&= changed
          seen ||= changed
          if (!all && seen) break
        }
        span.valid = all && seen && !line.blocked.has(line.operators[start])
        // No contribution anywhere is stronger than a failed positive
        // check. Partial paint and exhausted budgets never authorize a gap.
        span.invisible = tested && !seen && budget > 0
      }
    }
    retain(native, spans, ops, O)
  } catch {
    // Incompatible PDF.js internals or failed check: keep the page image only.
    native.lines = []
    native.uncertain = true
  } finally {
    if (surface) factory.destroy(surface)
  }
}
