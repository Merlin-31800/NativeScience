/**
 * DrawingML picture transform (pic a:xfrm rot / flipH / flipV) as CSS.
 * Flips mirror the source and rot turns the result; CSS applies functions
 * right-to-left, so the scale sits last.
 */
export function pictureTransformFns(
  rotDeg: number | null | undefined,
  flipH?: boolean | null,
  flipV?: boolean | null,
): string[] {
  const fns: string[] = []
  if (rotDeg) fns.push(`rotate(${Number(rotDeg)}deg)`)
  if (flipH) fns.push('scaleX(-1)')
  if (flipV) fns.push('scaleY(-1)')
  return fns
}

/**
 * Word turns a picture about the centre of its unrotated wp:extent and lets
 * the flow reserve the rotated bounding box. For a quarter turn that box is
 * the extent with its sides swapped: the visual sticks out (w-h)/2 above and
 * below the extent box and tucks in by the same amount left and right.
 * Returns that half-difference (0 for anything but 90°/270°).
 */
export function quarterTurnInsetPx(
  widthPx: number,
  heightPx: number,
  rotDeg: number | null | undefined,
): number {
  const rot = ((Math.round(Number(rotDeg ?? 0)) % 360) + 360) % 360
  if (rot !== 90 && rot !== 270) return 0
  if (!(widthPx > 0) || !(heightPx > 0)) return 0
  return (widthPx - heightPx) / 2
}

/** margins that grow an in-flow picture's layout box to its quarter-turned bounding box */
export function quarterTurnMarginCss(inset: number): string {
  if (!inset) return ''
  return `margin:${inset.toFixed(1)}px ${(-inset).toFixed(1)}px`
}

const SIDES = ['top', 'right', 'bottom', 'left'] as const
const SIDE_INSET: Record<(typeof SIDES)[number], 1 | -1> = {
  top: 1,
  bottom: 1,
  left: -1,
  right: -1,
}

/**
 * Same footprint growth for a box that already carries positioning margins
 * (`;`-separated declarations): each side's inset folds into the declared
 * value instead of replacing it, so posOffset lifts and indents survive.
 */
export function foldQuarterTurnMargins(inset: number, declarations: string): string {
  const decls = declarations.split(';').filter(Boolean)
  if (!inset) return decls.join(';')
  const rest: string[] = []
  const margins: Record<string, string> = {}
  for (const decl of decls) {
    const m = /^margin-(top|right|bottom|left):(.+)$/.exec(decl.trim())
    if (m) margins[m[1]] = m[2].trim()
    else rest.push(decl)
  }
  for (const side of SIDES) {
    const add = SIDE_INSET[side] * inset
    const prior = margins[side]
    if (prior === undefined) margins[side] = `${add.toFixed(1)}px`
    else if (/^-?\d+(?:\.\d+)?px$/.test(prior))
      margins[side] = `${(parseFloat(prior) + add).toFixed(1)}px`
    else {
      const inner = /^calc\((.*)\)$/.exec(prior)?.[1] ?? prior
      margins[side] = `calc(${inner} + ${add.toFixed(1)}px)`
    }
  }
  return [...rest, ...SIDES.map((side) => `margin-${side}:${margins[side]}`)].join(';')
}

// GenOffice Docs 0688a850, Apache-2.0. Copyright 2026 Mainfunc, Inc.
// Adapted from picture-crop.ts and image-rotation.ts for run pictures whose
// original XML remains intact. A group has separate crops for each child.
function cropShare(tag: string, attr: string, vml: boolean): number {
  const value = new RegExp('\\s' + attr + '\\s*=\\s*["\']([^"\']*)["\']').exec(tag)?.[1]
  const m = /^(-?\d*\.?\d+)([f%]?)$/.exec(value?.trim() ?? '')
  if (!m || (!vml && m[2] === 'f')) return 0
  const scale = m[2] === '%' ? 100 : m[2] === 'f' ? 65536 : vml ? 1 : 100000
  const result = Number(m[1]) / scale
  return Number.isFinite(result) ? result : 0
}

/** Paint the visible source window, never changing the picture's line footprint. */
export function runPicturePaintDecls(xml: string): string[] {
  if (!xml || /<(?:wpg:wgp|wpc:wpc|v:group)[\s/>]/.test(xml)) return []
  const blip = xml.indexOf('<a:blip')
  const vml = blip < 0
  const source = vml ? xml : xml.slice(blip)
  const crop = (vml ? /<v:imagedata\b[^>]*>/ : /<a:srcRect\b[^>]*>/).exec(source)?.[0]
  const sides = vml ? ['croptop', 'cropright', 'cropbottom', 'cropleft'] : ['t', 'r', 'b', 'l']
  let inset = crop ? sides.map((key) => cropShare(crop, key, vml)) : []
  const hidden = ['object-fit:none', 'object-position:-100000px -100000px']
  if (inset.some(Boolean)) {
    if (inset[0] + inset[2] >= 1 || inset[1] + inset[3] >= 1) return hidden
  } else {
    const fill = !vml && /<a:fillRect\b[^>]*>/.exec(source)?.[0]
    if (!fill) return []
    // A fill rectangle places the entire source inside an inset target.
    // Invert that transform to get the equivalent source window.
    const [t, r, b, l] = sides.map((key) => cropShare(fill, key, false))
    if (!(t || r || b || l)) return []
    const w = 1 - l - r
    const h = 1 - t - b
    if (w <= 0 || h <= 0) return hidden
    inset = [-t / h, -r / w, -b / h, -l / w]
  }
  const box = inset.map((v) => Number((v * 100).toFixed(3)) + '%').join(' ')
  return ['object-view-box:inset(' + box + ')', 'object-fit:fill']
}
