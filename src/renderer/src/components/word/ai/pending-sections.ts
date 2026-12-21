// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science DW-001: section handling adapted from 0688a850.
import type { Editor } from '@tiptap/core'
import type { Node as PmDocNode } from '@tiptap/pm/model'
import type { SectionInfo } from '@genoffice/docx-engine'
import { markDocSeen } from './tools'

// A section list queries every block in turn. Cache a single walk per immutable
// ProseMirror document, invalidating it when unsaved section boundaries change.
type Boundary = Pick<SectionInfo, 'lastBlockIndex' | 'pendingBreak' | 'sectPrXml'>
const pendingOwners = new WeakMap<PmDocNode, { boundaries: Boundary[]; owners: number[] }>()

function ownersOf(doc: PmDocNode, sections: SectionInfo[]): number[] {
  const cached = pendingOwners.get(doc)
  if (
    cached &&
    cached.boundaries.length === sections.length &&
    cached.boundaries.every((prev, i) => {
      const sec = sections[i]!
      return (
        prev.lastBlockIndex === sec.lastBlockIndex &&
        prev.pendingBreak === sec.pendingBreak &&
        prev.sectPrXml === sec.sectPrXml
      )
    })
  )
    return cached.owners

  const boundaries = sections.map(({ lastBlockIndex, pendingBreak, sectPrXml }) => ({
    lastBlockIndex,
    pendingBreak,
    sectPrXml,
  }))
  const owners: number[] = []
  let owner = 0
  let floor = 0
  doc.forEach((node) => {
    const { docxIndex, genXml } = node.attrs
    if (docxIndex != null) {
      const index = sections.findIndex((s) => docxIndex <= s.lastBlockIndex)
      owner = Math.max(index < 0 ? sections.length - 1 : index, floor)
    }
    owners.push(owner)
    // The break belongs to the earlier section. The next block may share
    // the preceding block's docxIndex when a paragraph was split with Enter.
    if (
      docxIndex == null &&
      sections[owner]?.pendingBreak &&
      typeof genXml === 'string' &&
      genXml.includes('<w:sectPr') &&
      genXml.includes(sections[owner]!.sectPrXml)
    ) {
      owner = Math.min(owner + 1, sections.length - 1)
      floor = owner
    }
  })
  pendingOwners.set(doc, { boundaries, owners })
  return owners
}

/**
 * Section owning a top-level block. Blocks are mapped by the docxIndex of the
 * nearest original block at or before them; a section-break paragraph inserted
 * this session (`pendingBreak`, its sectPr in a generated paragraph's genXml)
 * ends its section, so blocks after it belong to the following one.
 */
export function sectionIndexAtBlock(
  pmDoc: PmDocNode,
  sections: SectionInfo[],
  topIndex: number,
): number {
  const at = Math.min(topIndex, pmDoc.childCount - 1)
  if (at < 0 || !sections.length) return 0
  if (sections.some((s) => s.pendingBreak)) return ownersOf(pmDoc, sections)[at] ?? 0
  for (let i = at; i >= 0; i--) {
    const { docxIndex } = pmDoc.child(i).attrs
    if (docxIndex == null) continue
    const index = sections.findIndex((s) => docxIndex <= s.lastBlockIndex)
    return index < 0 ? sections.length - 1 : index
  }
  return 0
}

/**
 * Rewrite the sectPr of an unsaved section break in place (the generated
 * paragraph's genXml). Copies of one sectPr can sit in several break
 * paragraphs, so the paragraph is matched by the section it closes, not by
 * its XML alone. False when the paragraph is gone.
 */
export function patchPendingSectPr(
  editor: Editor,
  sections: SectionInfo[],
  index: number,
  nextXml: string,
): boolean {
  const sec = sections[index]
  if (!sec?.pendingBreak) return false
  const pmDoc = editor.state.doc
  let pos = 0
  for (let i = 0; i < pmDoc.childCount; i++) {
    const node = pmDoc.child(i)
    const genXml = node.attrs.genXml
    if (
      node.type.name === 'docProtected' &&
      typeof genXml === 'string' &&
      genXml.includes(sec.sectPrXml) &&
      sectionIndexAtBlock(pmDoc, sections, i) === index
    ) {
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(pos, undefined, {
          ...node.attrs,
          genXml: genXml.replace(sec.sectPrXml, nextXml),
        }),
      )
      markDocSeen(editor)
      return true
    }
    pos += node.nodeSize
  }
  return false
}
