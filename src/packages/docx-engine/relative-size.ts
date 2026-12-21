// GenOffice © 2026 Mainfunc, Inc. Apache-2.0 (0688a850). Modified by Native Science for DW-001 page setup.
import type { SectionSettings } from './types'

/** what a relative width is a share of (wp14:sizeRelH relativeFrom) */
export const REL_SIZE_FROM_H = [
  'margin',
  'page',
  'leftMargin',
  'rightMargin',
  'insideMargin',
  'outsideMargin',
] as const

/** what a relative height is a share of (wp14:sizeRelV relativeFrom) */
export const REL_SIZE_FROM_V = [
  'margin',
  'page',
  'topMargin',
  'bottomMargin',
  'insideMargin',
  'outsideMargin',
] as const

export type RelSizeFrom = (typeof REL_SIZE_FROM_H)[number] | (typeof REL_SIZE_FROM_V)[number]

/** a side of a drawing sized as a share of the page: percent (40 is 40%) of `from` */
export interface RelSize {
  from: RelSizeFrom
  pct: number
}

/** wp14:sizeRelH / wp14:sizeRelV of a drawing; a side Word sizes absolutely (pct 0) is absent */
export interface DrawingRelSize {
  w?: RelSize
  h?: RelSize
}

const UNITS_PER_PCT = 1000

const relRe = (axis: 'H' | 'V') =>
  new RegExp(
    `<wp14:sizeRel${axis}\\b[^>]*\\brelativeFrom="(\\w+)"[^>]*>\\s*` +
      `<wp14:pct(?:Width|Height)>\\s*(-?\\d+)\\s*</wp14:pct(?:Width|Height)>\\s*</wp14:sizeRel${axis}>`,
  )

function sideOf(xml: string, axis: 'H' | 'V'): RelSize | undefined {
  const m = relRe(axis).exec(xml)
  const units = m ? parseInt(m[2], 10) : 0
  const known: readonly string[] = axis === 'H' ? REL_SIZE_FROM_H : REL_SIZE_FROM_V
  if (!m || !(units > 0) || !known.includes(m[1])) return undefined
  return { from: m[1] as RelSizeFrom, pct: units / UNITS_PER_PCT }
}

/** the relative size a wp:anchor / wp:inline states; undefined when both sides are absolute */
export function drawingRelSizeOf(drawingXml: string): DrawingRelSize | undefined {
  if (!drawingXml.includes('<wp14:sizeRel')) return undefined
  const w = sideOf(drawingXml, 'H')
  const h = sideOf(drawingXml, 'V')
  return w || h ? { ...(w ? { w } : {}), ...(h ? { h } : {}) } : undefined
}

/** the length (twips) a relative size is a share of, on a page of the section */
export function relSizeBaseTwips(
  section: SectionSettings,
  axis: 'H' | 'V',
  from: RelSizeFrom,
): number {
  const s = section
  if (axis === 'H') {
    if (from === 'page') return s.pageWidth
    if (from === 'leftMargin' || from === 'insideMargin') return s.marginLeft
    if (from === 'rightMargin' || from === 'outsideMargin') return s.marginRight
    return s.pageWidth - s.marginLeft - s.marginRight
  }
  if (from === 'page') return s.pageHeight
  if (from === 'topMargin' || from === 'insideMargin') return s.marginTop
  if (from === 'bottomMargin' || from === 'outsideMargin') return s.marginBottom
  return s.pageHeight - s.marginTop - s.marginBottom
}

/** the size (twips) a relative side works out to in the section */
export const relSizeTwips = (section: SectionSettings, axis: 'H' | 'V', rel: RelSize): number =>
  Math.max(0, (relSizeBaseTwips(section, axis, rel.from) * rel.pct) / 100)
