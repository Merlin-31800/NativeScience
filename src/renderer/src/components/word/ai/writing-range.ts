// Native Science DW-001, 2026-12-19. Uses GenOffice Docs' Apache-2.0 PM protocol.
// GenOffice Copyright 2026 Mainfunc, Inc. Changes: frozen, bounded multi-range edits.
import type { Editor } from '@tiptap/core'
import { Mark, type Node } from '@tiptap/pm/model'
import { CellSelection, TableMap } from '@tiptap/pm/tables'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { closeHistory } from '@tiptap/pm/history'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { Anchor } from '@shared/docxWriting'
import { appendInlineReplacement, parseInlineFragment, type AiTrack } from './protocol'
import { TRACK_IGNORE } from '../editor/revisions'

export function digest(value: unknown) {
  // Zod and IPC can reorder object keys. Array order and primitive types are significant.
  const wire = JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
  return bytesToHex(sha256(new TextEncoder().encode(wire)))
}
export class WritingError extends Error {}
export function check(ok: unknown, code = 'INVALID_INPUT'): asserts ok {
  if (!ok) throw new WritingError(code)
}
type Part = { from: number; to: number; index: number; old: Node[]; text: string }
export function parts(doc: Node, from: number, to: number) {
  const a = doc.resolve(from),
    b = doc.resolve(to)
  check(a.depth === 1 && b.depth === 1 && to - from <= 100000, 'UNSUPPORTED_RANGE')
  const rows: Part[] = []
  doc.nodesBetween(from, to, (block, pos, parent, index) => {
    if (parent !== doc) return false
    check(block.isTextblock && !block.attrs.blockRevision, 'UNSUPPORTED_RANGE')
    const start = Math.max(from, pos + 1),
      end = Math.min(to, pos + block.nodeSize - 1)
    const old: Node[] = []
    block.content.cut(start - pos - 1, end - pos - 1).forEach((n) => {
      check(
        n.isText &&
          n.marks.every(
            (m) =>
              !m.attrs.vanish &&
              !m.attrs.hidden &&
              !m.attrs.redacted &&
              !/(^ins$|^del$|change|comment|link|hidden|redact|field|move|vanish)/i.test(m.type.name),
          ),
        'PROTECTED',
      )
      old.push(n)
    })
    const text = old.map((n) => n.text).join('')
    check(
      start < end && text.length === end - start && !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(text),
      'UNSUPPORTED_RANGE',
    )
    rows.push({ from: start, to: end, index, old, text })
    return false
  })
  check(rows.length, 'NO_ANCHOR')
  return rows
}
export function freeze(editor: Editor): Anchor {
  const { selection, doc } = editor.state
  if (
    selection instanceof NodeSelection &&
    selection.node.type.name === 'docProtected' &&
    selection.node.attrs.blockType === 'image'
  ) {
    const { from, to, node } = selection
    const p = node.attrs
    const id = p.docxIndex
    const drawing = String(p.imageDrawingId ?? '')
    check(
      from >= 0 && to === from + 1 && selection.$from.depth === 0 && node === doc.nodeAt(from),
      'NO_ANCHOR',
    )
    check(
      Number.isSafeInteger(id) &&
        id >= 0 &&
        /^\d+$/.test(drawing) &&
        !!p.imageDataUrl &&
        !p.imageReplace &&
        !p.brokenImage,
      'NO_ANCHOR',
    )
    check(!p.blockRevision && !p.imageAnchorLocked && !p.invisibleMarker, 'PROTECTED')
    check(
      !p.imageLeadingText &&
        !p.textboxes?.length &&
        !p.strayRuns?.length &&
        !p.imageRotDeg &&
        (p.imageWrap == null || /^(?:(?:square|tight|through)-(?:left|right)|topBottom|behind|front)$/.test(p.imageWrap)) &&
        p.imageRelH == null &&
        p.imagePosH == null &&
        p.imagePosV == null &&
        p.imageRelV == null &&
        p.imageOffsetXEmu == null &&
        (p.imageOffsetYEmu == null || p.imageOffsetYEmu === 0),
      'UNSUPPORTED_RANGE',
    )
    let matches = 0
    doc.forEach((n) => {
      if (n.attrs.docxIndex === id || String(n.attrs.imageDrawingId ?? '') === drawing) matches++
    })
    check(matches === 1, 'STALE_RANGE')
    const emu = (px: unknown) => {
      check(typeof px === 'number' && Number.isFinite(px) && px > 0, 'UNSUPPORTED_RANGE')
      const n = Math.round(px * 9525)
      check(Number.isSafeInteger(n) && n > 0, 'UNSUPPORTED_RANGE')
      return n
    }
    const index = selection.$from.index()
    // DocRef plus this stable drawing address binds a generation. Dimensions are mutable.
    const objectId = digest(['body', 'image', id, drawing, index, from])
    const blockIds = [index + '-image-' + objectId]
    const image = { objectId, widthEmu: emu(p.imageWidthPx), heightEmu: emu(p.imageHeightPx) }
    return {
      selectionId: crypto.randomUUID(),
      storyId: 'body',
      direction: 'forward',
      kind: 'node',
      from,
      to,
      blockIds,
      image,
      sliceHash: digest([blockIds, image, node.toJSON()]),
    }
  }
  if (
    selection instanceof CellSelection ||
    (selection instanceof NodeSelection && selection.node.type.name === 'docTable')
  ) {
    const cell = selection instanceof CellSelection
    const from = cell ? selection.$anchorCell.before(-1) : selection.from
    check(from >= 0 && from < doc.content.size && doc.resolve(from).depth === 0, 'STALE_RANGE')
    const table = doc.nodeAt(from)
    check(table?.type.name === 'docTable' && !table.attrs.blockRevision, 'UNSUPPORTED_RANGE')
    const to = from + table.nodeSize
    if (cell) {
      const map = TableMap.get(table)
      const selected = new Set<number>()
      selection.forEachCell((_cell, pos) => {
        selected.add(pos - from - 1)
      })
      check(
        map.map.every((p) => !p || selected.has(p)),
        'UNSUPPORTED_RANGE',
      )
    }
    const index = doc.resolve(from).index()
    const blockIds = [
      index + '-' + digest([table.attrs.docxIndex ?? null, table.childCount, table.nodeSize]),
    ]
    return {
      selectionId: crypto.randomUUID(),
      storyId: 'body',
      kind: 'cell',
      from,
      to,
      direction: cell && selection.$anchorCell.pos > selection.$headCell.pos ? 'backward' : 'forward',
      blockIds,
      sliceHash: digest([blockIds, table.toJSON()]),
    }
  }
  check(selection instanceof TextSelection && !selection.empty, 'NO_ANCHOR')
  const { from, to, anchor } = selection
  const rows = parts(doc, from, to)
  const blockIds = rows.map((row) => row.index + '-' + digest(doc.child(row.index).attrs))
  return {
    selectionId: crypto.randomUUID(),
    storyId: 'body',
    kind: 'text',
    from,
    to,
    direction: anchor === from ? 'forward' : 'backward',
    blockIds,
    sliceHash: digest([blockIds, doc.slice(from, to, true).toJSON()]),
  }
}

// Reject resource-bearing elements and block escapes before invoking DOMParser.
export function safeHtml(html: unknown, block = false): asserts html is string {
  check(typeof html === 'string' && html.trim() && html.length <= 100000)
  const tags = block
    ? /<\/?(?:p|h[1-6]|b|strong|i|em|s|u|sup|sub|ul|ol|li|blockquote|table|tr|td|th)>/gi
    : /<\/?(?:b|strong|i|em|s|u|sup|sub)>/gi
  check(
    !html.replace(tags, '').includes('<') &&
      !html.includes('\0') &&
      !/\x60\x60\x60|^\s*[\[{]\s*"/.test(html),
  )
}
function material(text: string) {
  return (
    text.match(
      /\[[^\]\n]+\]|[+\-−±]?\d+(?:[.,]\d+)*(?:\s*(?:[a-zA-Zµμ°%‰Ω]+(?:[\/^²³][a-zA-Z0-9]*)*))?|[=≠≤≥±×÷%‰°µμΩ]/gu,
    ) ?? []
  )
}
function mapped(editor: Editor, p: Part, raw: string, warnings: Set<string>) {
  safeHtml(raw)
  const parsed = parseInlineFragment(raw)
  check(parsed.length && parsed.every((n) => n.type === 'text' && n.text))
  const plain = parsed.map((n) => n.text).join('')
  if (digest(material(plain)) !== digest(material(p.text))) warnings.add('NUMBER_UNIT_OR_CITATION')
  const explicit = parsed.some((n) => n.marks?.length)
  const first = p.old[0].marks
  const mixed = p.old.some((n) => !Mark.sameSet(first, n.marks))
  if (mixed && !explicit) {
    let pos = 0
    const runs: Node[] = []
    for (const n of p.old) {
      const end = pos + n.nodeSize
      const text = plain.slice(pos, end)
      if (!text || plain.length !== p.text.length || /[\uD800-\uDBFF]$/.test(text)) {
        warnings.add('UNMAPPED_FORMAT')
        return [editor.schema.text(plain)]
      }
      runs.push(editor.schema.text(text, n.marks))
      pos = end
    }
    return runs
  }
  return parsed.map((n) => {
    let marks = explicit
      ? first.filter((m) => !['bold', 'italic', 'strike', 'underline'].includes(m.type.name))
      : first
    for (const mark of n.marks ?? []) marks = editor.schema.markFromJSON(mark).addToSet(marks)
    return editor.schema.text(n.text!, marks)
  })
}

export function planRange(
  editor: Editor,
  rows: Part[],
  html: unknown,
  track?: AiTrack,
  highlight = false,
) {
  check(typeof html === 'string' && html.trim() && html.length <= 100000)
  const chunks = html.trim().startsWith('<p>')
    ? html
        .trim()
        .split(/<\/p>\s*<p>/)
        .map((s, i, a) => {
          if (i === 0) s = s.slice(3)
          if (i === a.length - 1) {
            check(s.endsWith('</p>'))
            s = s.slice(0, -4)
          }
          return s
        })
    : html.split(/\r?\n/)
  check(chunks.length === rows.length, 'UNSUPPORTED_RANGE')
  const warnings = new Set<string>()
  const edits = rows.map((row, i) => ({ ...row, nodes: mapped(editor, row, chunks[i], warnings) }))
  const diff = JSON.stringify(
    edits.map((e) => ({
      before: e.text,
      after: e.nodes.map((n) => n.text).join(''),
      styles: [e.old, e.nodes].map((ns) =>
        ns.map((n) => [n.nodeSize, n.marks.map((m) => m.type.name)]),
      ),
    })),
  )
  return {
    diff,
    warnings: [...warnings],
    apply() {
      const tr = closeHistory(editor.state.tr).setMeta(TRACK_IGNORE, true)
      for (const edit of edits.slice().reverse())
        appendInlineReplacement(editor, tr, edit.from, edit.to, edit.nodes, track, highlight)
      editor.view.dispatch(tr)
    },
  }
}
