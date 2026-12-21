// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Native Science DW-001 2026-12-20: scope navigation to active threads in this editor.
/**
 * Comment mark operations for Review → New/Delete Comment.
 *
 * The comment mark stores space-separated ids so overlapping comments share
 * one mark instance; adding/removing an id therefore rewrites the ids attr
 * per text node instead of blindly stacking marks.
 */
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import type { CommentInfo } from '@genoffice/docx-engine'
import { TRACK_IGNORE } from './revisions'

/** smallest unused numeric comment id */
export function nextCommentId(comments: CommentInfo[]): string {
  const max = comments.reduce((acc, c) => Math.max(acc, parseInt(c.id, 10) || 0), 0)
  return String(max + 1)
}

const WORD_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null

/** the word-like segment containing `off`, or the one ending exactly at it (caret right after a word) */
function wordSegmentAt(text: string, off: number): { start: number; end: number } | null {
  if (WORD_SEGMENTER) {
    let before: { start: number; end: number } | null = null
    for (const seg of WORD_SEGMENTER.segment(text)) {
      const start = seg.index
      const end = seg.index + seg.segment.length
      if (start > off) break
      if (!seg.isWordLike) continue
      if (off < end) return { start, end }
      if (end === off) before = { start, end }
    }
    return before
  }
  const isWordChar = (ch: string) => /[\p{L}\p{N}_]/u.test(ch)
  let at = off
  if ((at >= text.length || !isWordChar(text[at]!)) && at > 0 && isWordChar(text[at - 1]!)) at--
  if (at >= text.length || !isWordChar(text[at]!)) return null
  let start = at
  while (start > 0 && isWordChar(text[start - 1]!)) start--
  let end = at + 1
  while (end < text.length && isWordChar(text[end]!)) end++
  return { start, end }
}

/**
 * The word under a collapsed caret, as Word anchors a new comment when
 * nothing is selected. Null for a non-empty selection, a caret outside any
 * word, or a caret in a non-text block.
 */
export function wordRangeAtCaret(editor: Editor): { from: number; to: number } | null {
  const { $from, empty } = editor.state.selection
  if (!empty || !$from.parent.isTextblock) return null
  // NUL stands in for leaf nodes: never word-like, so offsets stay aligned
  const text = $from.parent.textBetween(0, $from.parent.content.size, '\0', '\0')
  const seg = wordSegmentAt(text, $from.parentOffset)
  if (!seg) return null
  const start = $from.start()
  return { from: start + seg.start, to: start + seg.end }
}

/** attach `id` to every text node in the current selection; false when selection is empty */
export function addCommentToSelection(editor: Editor, id: string): boolean {
  const { from, to } = editor.state.selection
  return addCommentToRange(editor, from, to, id)
}

/** attach `id` to every text node between the positions; false for an empty range */
export function addCommentToRange(editor: Editor, from: number, to: number, id: string, pending?: Transaction): boolean {
  const { state } = editor
  if (from >= to) return false
  const markType = state.schema.marks.comment
  const tr = pending ?? state.tr
  tr.setMeta(TRACK_IGNORE, true)
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return
    const start = Math.max(pos, from)
    const end = Math.min(pos + node.nodeSize, to)
    if (start >= end) return
    const existing = node.marks.find((m) => m.type === markType)
    const ids = new Set(
      String(existing?.attrs.ids ?? '')
        .split(' ')
        .filter(Boolean),
    )
    ids.add(id)
    tr.addMark(start, end, markType.create({ ids: [...ids].sort().join(' ') }))
  })
  if (!tr.docChanged) return false
  if (pending) return true
  editor.view.dispatch(tr)
  return editor.state.doc !== state.doc
}

/** strip `id` from every comment mark in the document (mark removed when it was the last id) */
export function removeCommentFromDoc(editor: Editor, id: string): void {
  const tr = removeCommentMarks(editor, new Set([id]))
  if (tr.docChanged) editor.view.dispatch(tr)
}

/** One transaction for a complete thread, including shared and cross-block anchors. */
export function removeCommentMarks(editor: Editor, victims: Set<string>): Transaction {
  const { state } = editor
  const markType = state.schema.marks.comment
  const tr = state.tr
  tr.setMeta(TRACK_IGNORE, true)
  state.doc.descendants((node, pos) => {
    if (node.isText) {
      const existing = node.marks.find((m) => m.type === markType)
      if (!existing) return
      const ids = String(existing.attrs.ids ?? '')
        .split(' ')
        .filter(Boolean)
      const remaining = ids.filter((x) => !victims.has(x))
      if (remaining.length === ids.length) return
      const from = pos
      const to = pos + node.nodeSize
      if (remaining.length === 0) tr.removeMark(from, to, markType)
      else tr.addMark(from, to, markType.create({ ids: remaining.join(' ') }))
      return
    }

    // Cross-paragraph ranges live on block attrs rather than text marks.
    // Clear both endpoints in the same transaction so a deleted comment can
    // never be serialized back as orphaned commentRangeStart/End markers.
    const starts = Array.isArray(node.attrs?.commentStarts)
      ? (node.attrs.commentStarts as string[])
      : []
    const ends = Array.isArray(node.attrs?.commentEnds) ? (node.attrs.commentEnds as string[]) : []
    if (!starts.some(id => victims.has(id)) && !ends.some(id => victims.has(id))) return
    const remainingStarts = starts.filter((value) => !victims.has(value))
    const remainingEnds = ends.filter((value) => !victims.has(value))
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      commentStarts: remainingStarts.length > 0 ? remainingStarts : null,
      commentEnds: remainingEnds.length > 0 ? remainingEnds : null,
    })
  })
  return tr
}

/** Append `newId` to every text range anchored by the `parentId` comment (Word: replies share the parent anchor) */
export function addReplyToCommentRange(editor: Editor, parentId: string, newId: string, pending?: Transaction): boolean {
  const { state } = editor
  const markType = state.schema.marks.comment
  const tr = pending ?? state.tr
  tr.setMeta(TRACK_IGNORE, true)
  let found = false
  state.doc.descendants((node, pos) => {
    if (!node.isText) {
      // Imported ranges can span paragraphs or live on a single empty paragraph.
      // Copy only the endpoints that belong to this thread, in the same transaction.
      const starts: string[] = Array.isArray(node.attrs.commentStarts) ? node.attrs.commentStarts : []
      const ends: string[] = Array.isArray(node.attrs.commentEnds) ? node.attrs.commentEnds : []
      const open = starts.includes(parentId)
      const close = ends.includes(parentId)
      if (!open && !close) return
      found = true
      tr.setNodeMarkup(pos, undefined, {
        ...node.attrs,
        ...(open ? { commentStarts: [...starts, newId] } : {}),
        ...(close ? { commentEnds: [...ends, newId] } : {}),
      })
      return
    }
    const existing = node.marks.find((m) => m.type === markType)
    if (!existing) return
    const ids = String(existing.attrs.ids ?? '')
      .split(' ')
      .filter(Boolean)
    if (!ids.includes(parentId)) return
    found = true
    const merged = [...new Set([...ids, newId])].sort()
    tr.addMark(pos, pos + node.nodeSize, markType.create({ ids: merged.join(' ') }))
  })
  if (!found || !tr.docChanged) return false
  if (pending) return true
  editor.view.dispatch(tr)
  return editor.state.doc !== state.doc
}

/** first..last doc position of every comment id, document order. Inline ranges
 *  carry the `comment` mark on text nodes; cross-paragraph ranges live on the
 *  endpoint blocks' commentStarts/commentEnds attrs — both are anchors. */
export function commentAnchors(doc: PmNode): Array<{ id: string; from: number; to: number }> {
  const map = new Map<string, { from: number; to: number }>()
  const see = (id: string, from: number, to: number) => {
    const cur = map.get(id)
    if (!cur) map.set(id, { from, to })
    else {
      cur.from = Math.min(cur.from, from)
      cur.to = Math.max(cur.to, to)
    }
  }
  doc.descendants((node, pos) => {
    if (node.isText) {
      for (const m of node.marks) {
        if (m.type.name !== 'comment') continue
        for (const id of String(m.attrs.ids ?? '').split(' ')) {
          if (id) see(id, pos, pos + node.nodeSize)
        }
      }
    } else {
      for (const id of (node.attrs?.commentStarts as string[] | null) ?? []) see(id, pos, pos + 1)
      for (const id of (node.attrs?.commentEnds as string[] | null) ?? []) see(id, pos, pos + 1)
    }
    return true
  })
  return [...map.entries()]
    .map(([id, r]) => ({ id, ...r }))
    .sort((a, b) => a.from - b.from)
}

/** Word CMT-09:Alt+R,N / Alt+R,V — move the caret to the next / previous
 *  comment anchor (wraps around, mirroring gotoRevision) and flash the anchor. */
export function gotoComment(editor: Editor, dir: 1 | -1, comments?: CommentInfo[]): boolean {
  const active = comments && new Set(comments.filter(c => !c.parentId && !c.done).map(c => c.id))
  const anchors = commentAnchors(editor.state.doc).filter(a => !active || active.has(a.id))
  if (anchors.length === 0) return false
  const ref = editor.state.selection.from
  const target =
    dir === 1
      ? (anchors.find((a) => a.from > ref) ?? anchors[0])
      : ([...anchors].reverse().find((a) => a.to <= ref && a.from < ref) ?? anchors[anchors.length - 1])
  const tr = editor.state.tr
  tr.setSelection(TextSelection.between(tr.doc.resolve(target.from), tr.doc.resolve(target.to)))
  tr.scrollIntoView()
  tr.setMeta(TRACK_IGNORE, true)
  editor.view.dispatch(tr)
  editor.view.focus()
  // flash the landed anchor like the comments panel jump does
  try {
    for (const el of editor.view.dom.querySelectorAll<HTMLElement>('.doc-comment')) {
      if ((el.dataset.commentIds ?? '').split(' ').includes(target.id)) {
        el.classList.remove('doc-comment-flash')
        // restart the CSS animation when landing on the same comment twice
        void el.offsetWidth
        el.classList.add('doc-comment-flash')
      }
    }
  } catch {
    // Ignore selection API limitations in headless test environments
  }
  return true
}
