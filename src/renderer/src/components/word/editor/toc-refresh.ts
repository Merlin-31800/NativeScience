import type { Block } from '@genoffice/docx-engine'
import { titleRanges, tocLevels } from './title-toc'
import { tocSourceBounds } from './toc-source'
import type { Node as PmNode } from '@tiptap/pm/model'
import type { Transaction } from '@tiptap/pm/state'

import type { HeadingRef } from './headings'

/**
 * Backfill tocLine fieldDisplay pages from freshly measured heading pages.
 *
 * `displays` is aligned with `headings` (document order): one formatted page
 * string per heading, or undefined when the heading was not measured
 * (unmeasured entries keep their tocLine untouched instead of shifting later
 * pages up). The caller formats via the owning section's pgNumType, so
 * Roman/letter/dashed numbers survive the refresh. Duplicate titles keep
 * their own entries — the Nth tocLine with a title takes the Nth same-titled
 * heading's page (extras reuse the last one, matching a stale TOC with more
 * lines than headings).
 *
 * Returns true when `tr` gained at least one node update.
 */
export function applyTocPageDisplays(
  doc: PmNode,
  tr: Transaction,
  headings: HeadingRef[],
  displays: Array<string | undefined>,
  blocks?: Block[],
): boolean {
  if (!headings.length) return false
  function pagesFor(instr: string) {
    const bounds = tocSourceBounds(doc, blocks ?? [], instr)
    const levels = tocLevels(instr)
    const pages = new Map<string, Array<string | undefined>>()
    if (bounds) headings.forEach((h, i) => {
      if (h.pos < bounds.from || h.pos >= bounds.to || h.level < levels.from || h.level > levels.to) return
      const key = h.text.trim()
      const list = pages.get(key)
      if (list) list.push(displays[i])
      else pages.set(key, [displays[i]])
    })
    return { pages, seen: new Map<string, number>() }
  }
  // Duplicate heading titles must resolve within this field's own source range.
  const all = pagesFor('')
  const fields = titleRanges(doc, blocks ?? [], true).map(range => ({
    ...range,
    lookup: range.locked || /\\[ac]\b/i.test(range.instr) ? null : pagesFor(range.instr),
  }))
  let changed = false
  let fieldIndex = 0
  doc.forEach((node, offset) => {
    if (node.type.name !== 'docProtected') return
    const field = node.attrs.fieldDisplay as {
      kind?: string
      left?: string
      right?: string
    } | null
    if (field?.kind !== 'tocLine') return
    if (node.attrs.genXml && !/<w:pStyle w:val="TOC\d"/.test(node.attrs.genXml)) return
    const key = (field.left ?? '').trim()
    while (fields[fieldIndex]?.to <= offset) fieldIndex++
    const range = fields[fieldIndex]
    const lookup = range && range.from <= offset ? range.lookup : all
    if (!lookup) return
    const { pages, seen } = lookup
    const list = pages.get(key)
    if (!list) return
    const nth = seen.get(key) ?? 0
    seen.set(key, nth + 1)
    const right = list[Math.min(nth, list.length - 1)]
    if (right === undefined || (field.right ?? '') === right) return
    tr.setNodeMarkup(offset, undefined, {
      ...node.attrs,
      fieldDisplay: { ...field, right },
    })
    changed = true
  })
  return changed
}
