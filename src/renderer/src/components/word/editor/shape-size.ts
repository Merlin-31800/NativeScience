// GenOffice © 2026 Mainfunc, Inc. Apache-2.0 (0688a850). Modified by Native Science for DW-001 page setup.
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import {
  relSizeTwips,
  type RelSize,
  type SectionSettings,
  type TextboxDisplay,
} from '@genoffice/docx-engine'

const TWIPS_PER_PX = 15
const MIN_SIDE_PX = 1

/** the px a relative side comes to on a page of the section */
export const relSidePx = (section: SectionSettings, axis: 'H' | 'V', rel: RelSize): number =>
  Math.max(MIN_SIDE_PX, Math.round(relSizeTwips(section, axis, rel) / TWIPS_PER_PX))

/** the boxes of a node resized to the shares they state, on a page of the section; null when none moves */
export function boxesFittedToSection(
  node: PmNode,
  section: SectionSettings,
): TextboxDisplay[] | null {
  const boxes = node.attrs.textboxes as TextboxDisplay[] | null
  if (!Array.isArray(boxes) || !boxes.some((box) => box.sizeRel)) return null
  let moved = false
  const next = boxes.map((box) => {
    if (
      !box.sizeRel ||
      box.lineVert ||
      box.lineDiag ||
      (box.prst ?? '').startsWith('line') ||
      !(box.widthPx && box.widthPx > 0)
    )
      return box
    const w = box.sizeRel.w ? relSidePx(section, 'H', box.sizeRel.w) : null
    // a shape as tall as its text keeps following the text
    const h = box.sizeRel.h && box.heightPx ? relSidePx(section, 'V', box.sizeRel.h) : null
    if ((w === null || w === box.widthPx) && (h === null || h === box.heightPx)) return box
    moved = true
    return {
      ...box,
      ...(w !== null ? { widthPx: w } : {}),
      ...(h !== null ? { heightPx: h, minHeightPx: h } : {}),
    }
  })
  return moved ? next : null
}

/** the lengths of a section a relative size can be a share of, as one comparable value */
export const pageGeometryKey = (s: SectionSettings | null | undefined): string =>
  s
    ? [s.pageWidth, s.pageHeight, s.marginTop, s.marginRight, s.marginBottom, s.marginLeft].join()
    : ''

/**
 * Shapes sized as a share of the page take the size the page now gives them.
 * `sectionAt` names the section of a top-level block, or null to leave its
 * shapes alone. The step is not one of the user's: undoing the page setup
 * runs it again.
 */
export function fitRelativeShapes(
  editor: Editor,
  sectionAt: (topIndex: number) => SectionSettings | null,
): boolean {
  const { state, view } = editor
  const tr = state.tr
  state.doc.forEach((top, offset, topIndex) => {
    let section: SectionSettings | null | undefined
    const fit = (node: PmNode, pos: number) => {
      if (node.type.name !== 'docProtected') return
      section ??= sectionAt(topIndex)
      const textboxes = section && boxesFittedToSection(node, section)
      if (textboxes) tr.setNodeMarkup(pos, undefined, { ...node.attrs, textboxes })
    }
    fit(top, offset)
    top.descendants((node, pos) => fit(node, offset + 1 + pos))
  })
  if (!tr.docChanged) return false
  view.dispatch(tr.setMeta('addToHistory', false))
  return true
}
