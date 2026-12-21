// Adapted from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import type { BlockBox, FloatSplitPatch, PageSlice } from '../pagination-types'

/** Draft keeps the printed wrapping but omits paper gaps. Locate each page's
 * first block in the continuous flow, skipping breaks with their own labels. */
export function syncDraftBreaks(
  layer: HTMLElement,
  pm: HTMLElement,
  blocks: readonly BlockBox[],
  slices: readonly PageSlice[],
  floatSplits: readonly FloatSplitPatch[],
  marginTop: number,
  factor: number,
): void {
  const layerTop = layer.getBoundingClientRect().top
  const flowTop = pm.getBoundingClientRect().top + marginTop * factor
  const tops: number[] = []
  let last = -Infinity
  for (let page = 1; page < slices.length; page++) {
    const y = slices[page].start
    // Blank sheets share their start with the page after them.
    if (Math.abs(last - y) < 0.5) continue
    const split = floatSplits.find((f) => f.cutYs.some((c) => Math.abs(c - y) < 0.5))
    const float =
      split && blocks.some((b) => b.el && b.floatTable && Math.abs(b.top - split.blockTop) < 0.5)
    const i = float ? -1 : blocks.findIndex((b) => Math.abs(b.top - y) < 0.5)
    const block = blocks[i]
    if (block?.el) {
      const prev = blocks[i - 1]
      if (
        block.breakBeforeBr ||
        block.el.classList.contains('page-break-before') ||
        (prev && (prev.section ?? 0) !== (block.section ?? 0)) ||
        prev?.el?.querySelector('br.doc-page-br')
      )
        continue
      const top = block.el.getBoundingClientRect().top
      const from = prev?.el?.getBoundingClientRect().bottom ?? top
      tops.push((Math.min(from, top) + top) / 2 - layerTop)
    } else {
      // Mid-paragraph and mid-table cuts use flow coordinates. A trailing
      // sheet without any content has no line to draw.
      if (!float && !blocks.some((b) => b.el && b.top < y && y < b.top + b.height - 0.5)) continue
      tops.push(flowTop + y * factor - layerTop)
    }
    last = y
  }
  while (layer.children.length > tops.length) layer.lastElementChild?.remove()
  tops.forEach((top, i) => {
    let rule = layer.children[i] as HTMLElement | undefined
    if (!rule) {
      rule = document.createElement('div')
      rule.className = 'draft-break'
      layer.appendChild(rule)
    }
    rule.style.top = `${top.toFixed(1)}px`
  })
}
