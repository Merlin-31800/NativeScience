import type { Node as PmNode } from '@tiptap/pm/model'
import type { Block } from '@genoffice/docx-engine'

export interface TocSourceRange {
  startBlockIndex: number
  endBlockIndex?: number
}

export function validTocSourceRange(value: unknown): value is TocSourceRange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { startBlockIndex: start, endBlockIndex: end } = value as TocSourceRange
  return Object.keys(value).every(k => k === 'startBlockIndex' || k === 'endBlockIndex') &&
    Number.isSafeInteger(start) && start >= 0 &&
    (end === undefined || (Number.isSafeInteger(end) && end >= start))
}

// Body-level markers enclose whole paragraphs. A paragraph's bookmarks attr
// serializes as a point bookmark and would give Word an empty TOC \b range.
export function newTocBookmark() {
  const [a, b] = crypto.getRandomValues(new Uint32Array(2))
  const id = a & 0x7fffffff
  const name = 'NsToc_' + id + '_' + b
  return {
    name,
    start: '<w:bookmarkStart w:id="' + id + '" w:name="' + name + '"/>',
    end: '<w:bookmarkEnd w:id="' + id + '"/>',
  }
}

// Only admit the exact fragments produced above through the genXml save guard.
export function isTocBookmarkXml(xml: string): boolean {
  return /^<w:bookmarkStart w:id="(\d{1,10})" w:name="NsToc_\1_\d{1,10}"\/>$/.test(xml) ||
    /^<w:bookmarkEnd w:id="\d{1,10}"\/>$/.test(xml)
}

/** Bounds in current PM positions. Never silently broaden a damaged bookmark
 * or an unsupported embedded bookmark to the whole document on refresh. */
export function tocSourceBounds(doc: PmNode, blocks: Block[], instr: string) {
  if (!/\\b\b/i.test(instr)) return { from: 0, to: doc.content.size }
  const switches = instr.replace(/&quot;/g, '"').match(/\\b\b/gi)
  const match = /\\b\s+(?:"([^"]+)"|([^\s\\"]+))/i.exec(instr.replace(/&quot;/g, '"'))
  if (!match || switches?.length !== 1) return null
  const name = match[1] ?? match[2]
  const original = new Map(blocks.map(b => [b.docxIndex, b.originalXml]))
  const starts: { id: string; from: number }[] = []
  const ends: { id: string; to: number }[] = []
  doc.forEach((node, pos) => {
    if (node.type.name !== 'docProtected' || !node.attrs.invisibleMarker) return
    const xml = String(node.attrs.genXml || original.get(node.attrs.docxIndex) || '').trim()
    const id = /\bw:id=["'](\d+)["']/.exec(xml)?.[1]
    if (!id) return
    if (/^<w:bookmarkStart\b/.test(xml) && /\bw:name=["']([^"']+)["']/.exec(xml)?.[1] === name)
      starts.push({ id, from: pos + node.nodeSize })
    if (/^<w:bookmarkEnd\b/.test(xml)) ends.push({ id, to: pos })
  })
  if (starts.length !== 1) return null
  const [{ from, id }] = starts
  const matching = ends.filter(end => end.id === id)
  if (matching.length !== 1 || matching[0].to <= from) return null
  return { from, to: matching[0].to }
}
