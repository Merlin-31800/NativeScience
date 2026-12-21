// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science DW-001: adapt context statistics from GenOffice 0688a850 to the local editor schema.
import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'

/** ProseMirror positions of a top-level child index range */
export function blockRangePositions(
  editor: Editor,
  startIndex: number,
  endIndex: number,
): { from: number; to: number } {
  const doc = editor.state.doc
  let from = 0
  let to = 0
  let index = 0
  doc.forEach((node, offset) => {
    if (index === startIndex) from = offset
    if (index === endIndex) to = offset + node.nodeSize
    index++
  })
  return { from, to }
}

// ---- tracked deletions (pending revisions are not current content) ----

const hasDelMark = (node: ProseMirrorNode) => node.marks.some((m) => m.type.name === 'del')

/** block text as it reads once pending tracked deletions are applied (textContent minus del runs) */
export function liveText(
  node: ProseMirrorNode,
  options?: { blockSeparator: string; leafText: (leaf: ProseMirrorNode) => string },
): string {
  if ((node.attrs?.blockRevision as { kind?: string } | null)?.kind === 'del') return ''
  let out = ''
  let firstTextblock = true
  const walk = (child: ProseMirrorNode): void => {
    if (hasDelMark(child)) return
    if (child.isText) out += child.text ?? ''
    else if (child.isLeaf) out += options?.leafText(child) ?? child.type.spec.leafText?.(child) ?? ''
    else {
      // Statistics separate cell paragraphs. Previews and matching keep their original text.
      if (options && child.isTextblock) {
        if (!firstTextblock) out += options.blockSeparator
        firstTextblock = false
      }
      child.forEach(walk)
    }
  }
  node.forEach(walk)
  return out
}

/**
 * The whole block is a pending deletion revision (struck through in the editor).
 * Checked structurally, not by text length: atom leaves (inline formulas, ruby)
 * carry no textContent, so a live formula must still count as live content.
 */
export function isTrackedDeleted(node: ProseMirrorNode): boolean {
  if ((node.attrs?.blockRevision as { kind?: string } | null)?.kind === 'del') return true
  let hasContent = false
  let hasLive = false
  node.descendants((child) => {
    if (child.isText || (child.isInline && child.isLeaf)) {
      hasContent = true
      if (!hasDelMark(child)) hasLive = true
    }
  })
  return hasContent && !hasLive
}

// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// DW-001: keep media indexing consistent with read_blocks and local visibility rules.
export function isWithheldPicture(node: ProseMirrorNode): boolean {
  return !!(
    node.attrs.hidden ||
    node.attrs.vanish ||
    node.attrs.redact ||
    node.marks.some(
      (m) =>
        m.type.name === 'del' ||
        m.type.name === 'redaction' ||
        m.attrs.hidden ||
        m.attrs.vanish ||
        m.attrs.redacted,
    )
  )
}

/** Visible pictures in document order. The I in doc:B.I indexes this list. */
export function shownPictures(
  block: ProseMirrorNode,
): Array<{ node: ProseMirrorNode; offset: number }> {
  const out: Array<{ node: ProseMirrorNode; offset: number }> = []
  // A deleted row/cell can still contain unmarked live runs. These must
  // never shift the picture indices shared by reading, editing and rewrites.
  const withheld = (n: ProseMirrorNode) =>
    isWithheldPicture(n) || n.attrs.redacted ||
    ['rowRevision', 'cellRevision', 'blockRevision'].some(k => n.attrs[k]?.kind === 'del')
  if (withheld(block)) return out
  block.descendants((node, offset) => {
    if (withheld(node)) return false
    if (node.type.name === 'docInlineImage' && !node.attrs.rule)
      out.push({ node, offset })
  })
  return out
}

/** a paragraph that holds one picture and nothing else: what a picture alone on its line is */
export function isPictureParagraph(node: ProseMirrorNode): boolean {
  return (
    node.type.name === 'docParagraph' && node.childCount === 1 && shownPictures(node).length === 1
  )
}
