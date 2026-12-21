// Adapted from GenOffice Docs 0688a850 editor/toc-update.ts (Apache-2.0).
// Copyright 2026 Mainfunc, Inc. Native Science uses local block anchors.
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { generateTocFieldXml, type Block, type TocEntry } from '@genoffice/docx-engine'
import { t } from '../i18n/locale'
import { tocSourceBounds } from './toc-source'
import { collectHeadings } from './headings'

interface TitleRange {
  from: number
  to: number
  instr: string
  keepPageBreak: boolean
  locked: boolean
}

/** Only replace complete protected field regions. Nested PAGEREF fields
 * close their own depth and do not unlock or terminate the enclosing field. */
export function titleRanges(doc: PmNode, blocks: Block[], includeCaptions = false): TitleRange[] {
  const original = new Map(blocks.map(b => [b.docxIndex, b.originalXml]))
  const ranges: TitleRange[] = []
  let active: TitleRange | undefined
  let depth = 0
  doc.forEach((node, pos) => {
    if (node.type.name !== 'docProtected') {
      active = undefined
      return
    }
    const xml = String(node.attrs.genXml || node.attrs.linkXml || original.get(node.attrs.docxIndex) || '')
    if (!active) {
      const field = /<w:instrText\b[^>]*>(\s*TOC(?:\s|\\)[^<]*)<\/w:instrText>/i.exec(xml)
      if (!field || (!includeCaptions && /\\[ac](?=[\s"']|&quot;)/i.test(field[1]))) return
      const head = xml.lastIndexOf('<w:fldChar', field.index)
      const tag = xml.slice(head).match(/^<w:fldChar\b[^>]*>/)?.[0] ?? ''
      if (!/\bw:fldCharType\s*=\s*["']begin["']/.test(tag)) return
      depth = 0
      active = {
        from: pos, to: pos, instr: field[1], keepPageBreak: false,
        locked: /\bw:fldLock\s*=\s*["'](?:1|true|on)["']/i.test(tag),
      }
    }
    depth += (xml.match(/\bw:fldCharType\s*=\s*["']begin["']/g) ?? []).length
    depth -= (xml.match(/\bw:fldCharType\s*=\s*["']end["']/g) ?? []).length
    if (depth <= 0) {
      if (!depth) ranges.push({ ...active, to: pos + node.nodeSize,
        keepPageBreak: /<w:br\s[^>]*w:type=["']page["']/.test(xml) })
      active = undefined
    }
  })
  return ranges
}

export function tocLevels(instr: string): { from: number; to: number } {
  const levels = /\\o\s+["']?([1-9])(?:\s*-\s*([1-9]))?/i.exec(instr.replace(/&quot;/g, '"'))
  const from = Number(levels?.[1] ?? 1)
  const to = Number(levels?.[2] ?? levels?.[1] ?? 9)
  return { from, to }
}

function entriesFor(editor: Editor, headingPages?: () => number[] | null, instr = '', blocks: Block[] = []): TocEntry[] {
  const bounds = tocSourceBounds(editor.state.doc, blocks, instr)
  if (!bounds) return []
  const headings = collectHeadings(editor.state.doc)
  const pages = headingPages?.()
  const { from, to } = tocLevels(instr)
  return headings.flatMap(({ text, level, pos }, i) =>
    pos >= bounds.from && pos < bounds.to && level >= from && level <= to
      ? [{ text, level, pageNo: pages?.length === headings.length ? pages[i] : undefined }]
      : [],
  )
}

/** Only resolve unanchored links inside a scoped TOC. undefined retains
 * the existing whole-document fallback for fields without a range. */
export function scopedTocTarget(editor: Editor, blocks: Block[], line: HTMLElement): Element | null | undefined {
  const doc = editor.state.doc
  let at = -1
  doc.forEach((node, pos) => {
    if (node.attrs.fieldDisplay?.kind === 'tocLine' && editor.view.nodeDOM(pos)?.contains(line)) at = pos
  })
  if (at < 0) return undefined
  const range = titleRanges(doc, blocks).find(r => r.from <= at && at < r.to)
  if (!range || !/\\b\b/i.test(range.instr)) return undefined
  const bounds = tocSourceBounds(doc, blocks, range.instr)
  const title = (line.dataset.tocTitle ?? '').trim()
  if (!bounds || !title) return null
  let occurrence = 0
  doc.nodesBetween(range.from, at, node => {
    if (node.attrs.fieldDisplay?.left?.trim() === title) occurrence++
    return false
  })
  const { from, to } = tocLevels(range.instr)
  const heading = collectHeadings(doc).filter(h =>
    h.pos >= bounds.from && h.pos < bounds.to && h.level >= from && h.level <= to && h.text.trim() === title,
  )[occurrence]
  const target = heading && editor.view.nodeDOM(heading.pos)
  return target instanceof Element ? target : null
}

function nodesFor(entries: TocEntry[], instr?: string): Record<string, unknown>[] {
  return generateTocFieldXml(entries).map((xml, i) => ({
    type: 'docProtected',
    attrs: {
      docxIndex: null,
      blockType: 'passthrough',
      label: t('ribbonTocFieldLabel'),
      styleId: 'TOC' + entries[i].level,
      genXml: i === 0 && instr
        ? xml.replace(/(<w:instrText\b[^>]*>)[^<]*/, (_, open) => open + instr)
        : xml,
      fieldDisplay: {
        kind: 'tocLine',
        left: entries[i].text,
        right: String(entries[i].pageNo ?? ''),
        level: entries[i].level,
      },
    },
  }))
}

function withLevels(levels: number, instr = ' TOC \\h \\z \\u '): string {
  const option = ' \\o "1-' + Math.min(9, Math.max(1, Math.round(levels) || 1)) + '"'
  const existing = /\s*\\o\s+(?:"[1-9](?:-[1-9])?"|&quot;[1-9](?:-[1-9])?&quot;|[1-9](?:-[1-9])?)/i
  return existing.test(instr) ? instr.replace(existing, option) : instr.replace(/TOC/i, 'TOC' + option)
}

export function insertToc(editor: Editor, headingPages?: () => number[] | null, levels?: number): boolean {
  if (!editor.isEditable) return false
  const instr = levels ? withLevels(levels) : undefined
  const entries = entriesFor(editor, headingPages, instr)
  if (!entries.length) {
    window.alert(t('ribbonTocNoHeadings'))
    return false
  }
  return editor.chain().focus().insertContent(nodesFor(entries, instr) as never).run()
}

export function updateTocField(
  editor: Editor, blocks: Block[], headingPages?: () => number[] | null, at?: number, levels?: number,
): boolean {
  if (!editor.isEditable) return false
  const range = titleRanges(editor.state.doc, blocks).find(
    r => at === undefined || (r.from <= at && at < r.to),
  )
  if (!range) {
    if (at === undefined) window.alert(t('ribbonTocNotFound'))
    return false
  }
  if (range.locked) return false
  const instr = levels ? withLevels(levels, range.instr) : range.instr
  const entries = entriesFor(editor, headingPages, instr, blocks)
  if (!entries.length) {
    window.alert(t('ribbonTocNoHeadings'))
    return false
  }
  const nodes = nodesFor(entries, instr)
  if (range.keepPageBreak) {
    nodes.push({
      type: 'docProtected',
      attrs: {
        docxIndex: null,
        blockType: 'passthrough',
        label: t('ribbonPageBreak'),
        genXml: '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
        fieldDisplay: { kind: 'pageBreak' },
      },
    })
  }
  return editor.chain().focus().insertContentAt(
    { from: range.from, to: range.to }, nodes as never,
  ).run()
}
