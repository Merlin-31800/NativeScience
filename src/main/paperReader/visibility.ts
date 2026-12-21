import type { Box } from '../../shared/paperReader'

type Ops = { fnArray: number[]; argsArray: any[] }
type Matrix = [number, number, number, number, number, number]
type State = {
  matrix: Matrix
  clip?: Box
  uncertain: boolean
  alpha: number
  lineWidth: number
  strokeAlpha: number
}
const intersect = (a: Box, b: Box): Box => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
]
const overlaps = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
const contains = (a: Box, b: Box) => a[0] <= b[0] && b[2] <= a[2] && a[1] <= b[1] && b[3] <= a[3]
function transform([a, b, c, d, e, f]: Matrix, [g, h, i, j, k, l]: number[]): Matrix {
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f]
}
function bounds([a, b, c, d, e, f]: Matrix, [l, y, r, t]: number[]): Box {
  const xs = [a * l, a * r],
    ys = [c * y, c * t],
    u = [b * l, b * r],
    v = [d * y, d * t]
  return [
    e + Math.min(...xs) + Math.min(...ys),
    f + Math.min(...u) + Math.min(...v),
    e + Math.max(...xs) + Math.max(...ys),
    f + Math.max(...u) + Math.max(...v),
  ]
}

// Work in unrotated user space, independent of the requested thumbnail scale.
// Only a proven rectangular clip can admit text. A later potentially opaque
// overlap removes that run even if only one character might have changed.
export function visibility(list: Ops, O: Record<string, number>) {
  let state: State = {
    matrix: [1, 0, 0, 1, 0, 0],
    uncertain: false,
    alpha: 1,
    lineWidth: 1,
    strokeAlpha: 1,
  }
  const stack: State[] = [],
    clips = new Map<number, Box | null>(),
    covers: { at: number; box: Box }[] = []
  let path: Box | undefined,
    rectangle = false,
    pending = false,
    textClip = false,
    mode = 0
  const modes: number[] = []
  const fills = [O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]
  const ends = [...fills, O.stroke, O.closeStroke, O.endPath]
  const images = [
    O.paintImageXObject,
    O.paintImageMaskXObject,
    O.paintInlineImageXObject,
    O.paintSolidColorImageMask,
  ]
  const axis = () => {
    const [a, b, c, d] = state.matrix
    return (!b && !c) || (!a && !d)
  }
  const clip = (box: Box, known: boolean) => {
    state.clip = state.clip ? intersect(state.clip, box) : box
    state.uncertain ||= !known || !box.every(Number.isFinite)
  }
  const cover = (box: Box, at: number, alpha = state.alpha) => {
    if (alpha <= 0) return
    if (state.clip) box = intersect(state.clip, box)
    if (box[0] < box[2] && box[1] < box[3]) covers.push({ at, box })
  }
  for (let i = 0; i < list.fnArray.length; i++) {
    const op = list.fnArray[i],
      args = list.argsArray[i]
    if (op === O.save || op === O.paintFormXObjectBegin) {
      stack.push({ ...state })
      modes.push(mode)
      if (op === O.paintFormXObjectBegin) {
        if (args[0]) state.matrix = transform(state.matrix, args[0])
        if (args[1]) clip(bounds(state.matrix, args[1]), axis())
      }
    } else if (op === O.restore || op === O.paintFormXObjectEnd) {
      state = stack.pop() ?? state
      mode = modes.pop() ?? mode
    } else if (op === O.transform) state.matrix = transform(state.matrix, args)
    else if (op === O.setLineWidth) state.lineWidth = args[0]
    else if (op === O.setTextRenderingMode) mode = args[0]
    else if (op === O.setGState) {
      for (const [key, val] of args[0]) {
        if (key === 'ca') state.alpha = val
        if (key === 'CA') state.strokeAlpha = val
        if (key === 'LW') state.lineWidth = val
        if (key === 'SMask' && val) state.uncertain = true
      }
    } else if (op === O.showText) {
      if (state.uncertain) clips.set(i, null)
      else if (state.clip) clips.set(i, state.clip)
      textClip ||= !!(mode & 4)
    } else if (op === O.endText && textClip) {
      state.uncertain = true
      textClip = false
    } else if (op === O.constructPath) {
      const [ops, coords, extent] = args
      rectangle = !path && axis() && ops.length === 1 && ops[0] === O.rectangle
      const [x, y, w, h] = coords
      // PDF.js path extents can omit Bezier controls.
      const limits = extent.slice()
      if (ops.some((op: number) => op === O.curveTo || op === O.curveTo2 || op === O.curveTo3)) {
        for (let k = 0; k < coords.length; k += 2) {
          limits[0] = Math.min(limits[0], coords[k])
          limits[1] = Math.min(limits[1], coords[k + 1])
          limits[2] = Math.max(limits[2], coords[k])
          limits[3] = Math.max(limits[3], coords[k + 1])
        }
      }
      const box = bounds(state.matrix, rectangle ? [x, y, x + w, y + h] : limits)
      path = path
        ? [
            Math.min(path[0], box[0]),
            Math.min(path[1], box[1]),
            Math.max(path[2], box[2]),
            Math.max(path[3], box[3]),
          ]
        : box
    } else if (op === O.clip || op === O.eoClip) pending = true
    else if (ends.includes(op)) {
      if (path && fills.includes(op)) cover(path, i)
      if (path && (op === O.stroke || op === O.closeStroke || fills.slice(2).includes(op))) {
        const [a, b, c, d] = state.matrix
        const pad = (state.lineWidth * Math.max(Math.hypot(a, c), Math.hypot(b, d))) / 2
        // A broad stroke may mask a full line. A thin table outline's
        // bounding box alone is not evidence of an opaque interior.
        if (pad >= 2) cover([path[0] - pad, path[1] - pad, path[2] + pad, path[3] + pad], i, state.strokeAlpha)
      }
      if (pending) {
        if (path) clip(path, rectangle)
        else state.uncertain = true
      }
      path = undefined
      pending = false
    } else if (images.includes(op)) cover(bounds(state.matrix, [0, 0, 1, 1]), i)
    else if (op === O.shadingFill) cover(state.clip ?? [-Infinity, -Infinity, Infinity, Infinity], i)
  }
  let budget = 2000000
  return (box: Box, first?: number, last?: number) => {
    if (first === undefined && clips.size) return false
    if (first !== undefined && clips.size) {
      for (let j = first; j <= (last ?? first); j++) {
        if (!clips.has(j)) continue
        const region = clips.get(j)
        if (!region || !contains(region, box)) return false
      }
    }
    for (let j = covers.length - 1; j >= 0; j--) {
      if (covers[j].at <= (first ?? -1)) break
      if (--budget < 0 || overlaps(covers[j].box, box)) return false
    }
    return true
  }
}
