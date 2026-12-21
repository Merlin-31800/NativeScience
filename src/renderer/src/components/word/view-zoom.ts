// Adapted from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
// Ruler dimensions in unscaled CSS pixels, including two 2px gutters.
export const VRULER_WIDTH = 20
export const VRULER_BAR_UNIT = VRULER_WIDTH + 4

export const DOCS_ZOOM_MIN = 10
export const DOCS_ZOOM_MAX = 500
export function clampDocsZoom(z: number): number {
  return Math.min(DOCS_ZOOM_MAX, Math.max(DOCS_ZOOM_MIN, z))
}

export function fitRatio(scroller: Element, contentPx: number): number {
  const cs = getComputedStyle(scroller)
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
  const strip = parseFloat(cs.getPropertyValue('--vruler-w'))
  if (!Number.isFinite(pad)) return (scroller.clientWidth - 48) / contentPx
  if (!Number.isFinite(strip)) return (scroller.clientWidth - pad) / contentPx
  // one px for the strip's rounding up
  return (scroller.clientWidth - (pad - strip) - 1) / (contentPx + VRULER_BAR_UNIT)
}
