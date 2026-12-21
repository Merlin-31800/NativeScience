// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Native Science DW-001 2026-12-20: mapped comment targets and scoped body review.
/**
 * Review-tab actions: footnotes/endnotes, comments, revisions, ink
 * annotations and compare (document protection lives in ProtectDialog +
 * App.applyProtectDialog). Extracted from App.tsx; the App component passes a
 * ReviewContext built fresh per call so state never goes stale.
 */
import type { Editor } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import type { Transaction } from '@tiptap/pm/state'
import { nextNoteId, parseDocx, type CommentInfo, type NoteInfo } from '@genoffice/docx-engine'
import type { Dispatch, SetStateAction } from 'react'
import type { DocState } from './doc-state'
import {
  addCommentToRange,
  addReplyToCommentRange,
  nextCommentId,
  removeCommentMarks,
  wordRangeAtCaret,
} from './editor/comments'
import { blockTexts, compareParagraphs, type CompareEntry } from './editor/compare'
import type { Block } from '@genoffice/docx-engine'
import { pendingCommentPluginKey } from './editor/extensions'
import type { InkAnnotation } from './editor/ink'
import {
  applyRevisions,
  collectStoryRevisions,
  planBodyRevisions,
  revisionShown,
  sameStoryRevision,
  type StoryRevision,
  collectRevisions,
  showBodyRevision,
  visibleRevisions,
  type RevisionFilter,
} from './editor/revisions'
import { t } from './i18n/locale'

/** open the note text dialog; id set = editing an existing note */
export interface NotePrompt {
  kind: 'footnote' | 'endnote'
  id?: string
}

/** The App state the review actions need; built fresh per call. */
export interface ReviewContext {
  /** Display name for this document generation. Never use the temporary tool author. */
  manualAuthor?: () => string
  revisionFilter?: RevisionFilter
  storyRevisions?: () => StoryRevision[]
  currentStoryRevision?: () => StoryRevision | null
  showStoryRevision?: (target: StoryRevision) => void
  /** The host either commits the entire batch or returns false without dispatch. */
  applyStoryRevisions?: (targets: StoryRevision[], action: 'accept' | 'reject', tr?: Transaction) => boolean
  revisionsLocked?: boolean
  /** Host grants this exception only for comments-only documents outside view/loading. */
  commentsAllowed?: boolean
  editor: Editor | null
  doc: DocState | null
  dirtyRef: { current: boolean }
  setStatus: (status: string) => void
  notePrompt: NotePrompt | null
  setNotePrompt: (value: NotePrompt | null) => void
  footnotes: NoteInfo[]
  endnotes: NoteInfo[]
  setFootnotes: Dispatch<SetStateAction<NoteInfo[]>>
  setEndnotes: Dispatch<SetStateAction<NoteInfo[]>>
  setNotesDirty: (dirty: boolean) => void
  comments: CommentInfo[]
  setComments: Dispatch<SetStateAction<CommentInfo[]>>
  setCommentsDirty: (dirty: boolean) => void
  setCommentComposing: (composing: boolean) => void
  setShowComments: (show: boolean) => void
  setInkAnnotations: Dispatch<SetStateAction<InkAnnotation[]>>
  setInksDirty: (dirty: boolean) => void
  setCompareResult: (value: {
    otherName: string
    entries: CompareEntry[]
    /** the compared file's parsed blocks — kept for the revision-document export */
    otherBlocks?: Block[]
  } | null) => void
}

// ---- References: footnotes / endnotes ----

/** dialog submit: create a new note (+ caret marker) or update an existing one */
export function submitNote(ctx: ReviewContext, text: string): void {
  if (!ctx.notePrompt || !ctx.editor) return
  const { kind, id } = ctx.notePrompt
  const list = kind === 'footnote' ? ctx.footnotes : ctx.endnotes
  const setList = kind === 'footnote' ? ctx.setFootnotes : ctx.setEndnotes
  if (id !== undefined) {
    setList(list.map((n) => (n.id === id ? { ...n, text } : n)))
  } else {
    const newId = nextNoteId(list)
    setList([...list, { id: newId, text }])
    ctx.editor
      .chain()
      .focus()
      .insertContent({
        type: 'docNoteRef',
        attrs: { kind, id: newId, num: list.length + 1 },
      } as never)
      .run()
  }
  ctx.setNotesDirty(true)
}

/** delete a note, remove its in-text marker, renumber the remaining markers */
export function deleteNote(ctx: ReviewContext, kind: 'footnote' | 'endnote', id: string): void {
  const list = kind === 'footnote' ? ctx.footnotes : ctx.endnotes
  const next = list.filter((n) => n.id !== id)
  ;(kind === 'footnote' ? ctx.setFootnotes : ctx.setEndnotes)(next)
  ctx.setNotesDirty(true)
  if (!ctx.editor) return
  const editor = ctx.editor
  const tr = editor.state.tr
  const removals: Array<{ pos: number; size: number }> = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'docNoteRef' || node.attrs.kind !== kind) return
    if (String(node.attrs.id) === id) {
      removals.push({ pos, size: node.nodeSize })
    } else {
      const num = next.findIndex((n) => n.id === String(node.attrs.id)) + 1
      if (num > 0 && num !== node.attrs.num) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, num })
      }
    }
  })
  for (const { pos, size } of removals.reverse()) tr.delete(pos, pos + size)
  if (tr.docChanged) editor.view.dispatch(tr)
}

// ---- Review: comments / revisions / compare / protection ----

function canComment(ctx: ReviewContext): boolean {
  return !!ctx.editor && !ctx.editor.isDestroyed && !ctx.editor.view.composing &&
    (ctx.editor.isEditable || ctx.commentsAllowed === true)
}

/** keeps the picked range highlighted while the composer holds focus */
export function setPendingCommentRange(
  ctx: ReviewContext,
  range: { from: number; to: number } | null,
): void {
  if (!ctx.editor) return
  ctx.editor.view.dispatch(ctx.editor.state.tr.setMeta(pendingCommentPluginKey, range))
}

export function cancelNewComment(ctx: ReviewContext): void {
  ctx.setCommentComposing(false)
  setPendingCommentRange(ctx, null)
}

/** New comment: open the pane with the composer; the mark is applied on submit */
export function startNewComment(ctx: ReviewContext): void {
  const editor = ctx.editor
  if (!editor || !canComment(ctx)) return
  if (editor.state.selection.empty) {
    // Word anchors on the word under a collapsed caret rather than refusing
    const word = wordRangeAtCaret(editor)
    if (!word) {
      ctx.setStatus(t('appSelectTextToComment'))
      return
    }
    editor.commands.setTextSelection(word)
  }
  const { from, to } = editor.state.selection
  setPendingCommentRange(ctx, { from, to })
  ctx.setShowComments(true)
  ctx.setCommentComposing(true)
}

function commentAuthor(ctx: ReviewContext) {
  return ctx.manualAuthor?.()?.trim() || t('editorDefaultAuthor')
}

// Only an opaque identity enters the document. The two immutable comment lists
// live as long as the history entry, never in a copied paragraph or DOCX.
interface CommentFrame {
  previous: number | null
  before: CommentInfo[]
  after: CommentInfo[]
  setComments: ReviewContext['setComments']
  setDirty: ReviewContext['setCommentsDirty']
  dirtyRef: ReviewContext['dirtyRef']
}
const commentFrames = new WeakMap<object, CommentFrame>()
const watchingComments = new WeakSet<Editor>()
let commentSequence = 0

function watchCommentHistory(editor: Editor) {
  if (watchingComments.has(editor)) return
  watchingComments.add(editor)
  editor.on('transaction', ({ transaction }) => {
    if (!transaction.getMeta('history$')) return
    const from = transaction.before.attrs.writingComments
    const to = editor.state.doc.attrs.writingComments
    if (from === to) return
    const redo = to && commentFrames.get(to)
    const undo = from && commentFrames.get(from)
    const frame: CommentFrame | undefined =
      redo && redo.previous === (from?.id ?? null) ? redo :
      undo && undo.previous === (to?.id ?? null) ? undo : undefined
    if (!frame) return
    frame.setComments(frame === redo ? frame.after : frame.before)
    // Even undo-to-empty must supersede a save performed since this edit.
    frame.setDirty(true)
    frame.dirtyRef.current = true
  })
}

function commitComments(ctx: ReviewContext, next: CommentInfo[], pending?: Transaction): boolean {
  const editor = ctx.editor
  if (!editor || !canComment(ctx)) return false
  const tr = pending ?? editor.state.tr
  if (tr.before !== editor.state.doc) return false
  if ('writingComments' in tr.doc.attrs) {
    watchCommentHistory(editor)
    const token = { id: ++commentSequence }
    commentFrames.set(token, {
      previous: tr.doc.attrs.writingComments?.id ?? null,
      before: ctx.comments,
      after: next,
      setComments: ctx.setComments,
      setDirty: ctx.setCommentsDirty,
      dirtyRef: ctx.dirtyRef,
    })
    editor.view.dispatch(closeHistory(tr.setDocAttribute('writingComments', token)).setMeta('trackIgnore', true))
    if (editor.state.doc.attrs.writingComments !== token) return false
    editor.view.dispatch(closeHistory(editor.state.tr).setMeta('addToHistory', false))
  } else if (tr.docChanged) {
    // Minimal editor hosts without the desktop layout/history extension.
    editor.view.dispatch(tr)
    if (editor.state.doc === tr.before) return false
  }
  ctx.setComments(next)
  ctx.setCommentsDirty(true)
  ctx.dirtyRef.current = true
  return true
}

export function submitNewComment(ctx: ReviewContext, text: string): void {
  if (!ctx.editor) return
  const [target] = pendingCommentPluginKey.getState(ctx.editor.state)?.find() ?? []
  setPendingCommentRange(ctx, null)
  if (!target || !text.trim() || !addCommentAt(ctx, target, text, commentAuthor(ctx))) {
    ctx.setStatus(t('appCommentSelectionLost'))
  }
  ctx.setCommentComposing(false)
}

/** New thread on an explicit range (AI add_comment); the new id, null when the range holds no text */
export function addCommentAt(
  ctx: ReviewContext,
  range: { from: number; to: number },
  text: string,
  author: string,
  initials?: string,
): string | null {
  if (!ctx.editor || !canComment(ctx)) return null
  const id = nextCommentId(ctx.comments)
  const tr = ctx.editor.state.tr
  if (!addCommentToRange(ctx.editor, range.from, range.to, id, tr)) return null
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  if (!commitComments(ctx, [
    ...ctx.comments,
    { id, author, date: now, text, ...(initials ? { initials } : {}) },
  ], tr)) return null
  ctx.setStatus(t('appCommentAdded'))
  return id
}

/** Reply to a comment: the new entry carries parentId; the anchor shares the parent comment's range */
export function replyToComment(
  ctx: ReviewContext,
  parentId: string,
  text: string,
  author = commentAuthor(ctx),
): boolean {
  if (!ctx.editor || !canComment(ctx) || !ctx.comments.some(c => c.id === parentId && !c.parentId)) return false
  const id = nextCommentId(ctx.comments)
  const tr = ctx.editor.state.tr
  if (!addReplyToCommentRange(ctx.editor, parentId, id, tr)) {
    ctx.setStatus(t('appCommentAnchorGone'))
    return false
  }
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  if (!commitComments(ctx, [...ctx.comments, { id, author, date: now, text, parentId }], tr)) return false
  ctx.setStatus(t('appCommentReplied'))
  return true
}

/** Word: comment text edits in place; the author, date and anchor stay */
export function editComment(ctx: ReviewContext, id: string, text: string): boolean {
  if (!canComment(ctx) || !text.trim() || !ctx.comments.some(c => c.id === id && c.text !== text)) return false
  if (!commitComments(ctx, ctx.comments.map(c => c.id === id ? { ...c, text } : c))) return false
  ctx.setStatus(t('appCommentEdited'))
  return true
}

/** Resolve/reopen: the whole thread (parent + replies) gets done set together */
export function resolveComment(
  ctx: ReviewContext, id: string, done: boolean, edits?: ReadonlyMap<string, string>,
): boolean {
  if (!canComment(ctx) || !ctx.comments.some(c => c.id === id && !c.parentId)) return false
  // A reply added after resolution can have a different state from its parent.
  if (!ctx.comments.some(c => (c.id === id || c.parentId === id) && !!c.done !== done)) return true
  // Save pending margin edits with resolution in a single undoable transaction.
  const next = ctx.comments.map(c => {
    if (c.id !== id && c.parentId !== id) return c
    const text = edits?.get(c.id)?.trim()
    return text ? { ...c, done, text } : { ...c, done }
  })
  if (!commitComments(ctx, next)) return false
  ctx.setStatus(done ? t('appCommentResolvedMsg') : t('appCommentReopenedMsg'))
  return true
}

function removeComments(ctx: ReviewContext, ids: Set<string>): boolean {
  if (!ctx.editor || !ids.size) return false
  const next = ctx.comments.filter(c => !ids.has(c.id))
  return commitComments(ctx, next, removeCommentMarks(ctx.editor, ids))
}

export function deleteComment(ctx: ReviewContext, id: string): boolean {
  if (!ctx.editor || !canComment(ctx) || !ctx.comments.some(c => c.id === id)) return false
  // cascade: deleting a parent comment also deletes its replies (including their anchor marks)
  return removeComments(ctx, new Set([id, ...ctx.comments.filter(c => c.parentId === id).map(c => c.id)]))
}

/** Word CMT-08:Review > Delete > "Delete All Comments in Document"(永久,含回复) */
export function deleteAllComments(ctx: ReviewContext, resolvedOnly = false): number {
  if (!ctx.editor || !canComment(ctx) || !ctx.comments.length) return 0
  const resolved = new Set(ctx.comments.filter(c => !c.parentId && c.done).map(c => c.id))
  const ids = new Set(ctx.comments.filter(c =>
    !resolvedOnly || resolved.has(c.parentId ?? c.id)).map(c => c.id))
  return removeComments(ctx, ids) ? ids.size : 0
}

export type RevisionScope = 'next' | 'shown' | 'selection' | 'all' | { author: string }

export function handleRevision(
  ctx: ReviewContext,
  action: 'accept' | 'reject',
  scope: boolean | RevisionScope,
): void {
  const { editor, revisionFilter } = ctx
  if (!editor?.isEditable || ctx.revisionsLocked || editor.view.composing) return
  const { doc, selection: { from, to, head } } = editor.state
  const kind = typeof scope === 'boolean' ? (scope ? 'all' : 'next') : scope
  const unavailable = () => ctx.setStatus('STORY_REVIEW_UNAVAILABLE')
  const stories = ctx.storyRevisions?.() ?? (ctx.doc
    ? collectStoryRevisions(doc, ctx.doc.parsed, ctx.footnotes, ctx.endnotes) : [])
  const shownStories = stories.filter(r => revisionShown(r, revisionFilter))
  const currentStory = kind === 'next' ? ctx.currentStoryRevision?.() : null
  if (currentStory && !shownStories.some(r => sameStoryRevision(r, currentStory))) return unavailable()
  const targets = (() => {
    if (kind === 'all') return collectRevisions(doc)
    if (kind === 'shown') return revisionFilter ? visibleRevisions(doc, revisionFilter) : []
    if (kind === 'selection') return from === to ? [] : collectRevisions(doc)
      .filter(r => r.from < to && r.to > from)
      .flatMap(r => {
        // Never remove an enclosing row, block or paragraph on a partial selection.
        if (r.from >= from && r.to <= to) return [r]
        if (!['ins', 'del', 'both', 'rPrChange'].includes(r.kind)) return []
        return [{ ...r, from: Math.max(from, r.from), to: Math.min(to, r.to) }]
      })
    if (typeof kind === 'object' && kind) return collectRevisions(doc).filter(r => r.author === kind.author)
    if (kind !== 'next' || currentStory) return []
    const shown = visibleRevisions(doc, revisionFilter)
    const current = shown.find(r => head >= r.from && head <= r.to) ??
      shown.find(r => r.from > head) ?? shown[0]
    return current ? [current] : []
  })()
  const outside = kind === 'all' ? stories :
    kind === 'shown' && revisionFilter ? shownStories :
    typeof kind === 'object' && kind ? stories.filter(r => r.author === kind.author) :
    kind === 'next' && !targets.length ? (currentStory ? [currentStory] : shownStories.slice(0, 1)) : []
  if (!targets.length && !outside.length) {
    ctx.setStatus(t('appNoRevisionsToHandle'))
    return
  }
  if (outside.length) {
    if (!ctx.applyStoryRevisions || !ctx.storyRevisions || outside.some(r => !r.story.reviewSource))
      return unavailable()
    try {
      const tr = targets.length ? planBodyRevisions(editor, targets, action) : undefined
      if ((tr && !tr.docChanged) || editor.state.doc !== doc ||
          ctx.applyStoryRevisions(outside, action, tr) !== true) return unavailable()
    } catch { return unavailable() }
  } else {
    applyRevisions(editor, targets, action)
    if (editor.state.doc === doc) return
  }
  ctx.dirtyRef.current = true
  if (kind === 'all' && ctx.storyRevisions)
    ctx.setStatus(action === 'accept' ? t('appAllRevisionsAccepted') : t('appAllRevisionsRejected'))
  if (kind === 'next') {
    const rest = visibleRevisions(editor.state.doc, revisionFilter)
    const remaining = ctx.storyRevisions?.().filter(r => revisionShown(r, revisionFilter)) ?? shownStories
    const index = outside.length ? shownStories.findIndex(r => r.story.id === outside[0].story.id) : 0
    const next = targets.length ? rest.find(r => r.from >= targets[0].from) : undefined
    if (next) showBodyRevision(editor, next)
    else if (remaining[index] && ctx.showStoryRevision) ctx.showStoryRevision(remaining[index])
    else if (rest[0]) showBodyRevision(editor, rest[0])
    else if (remaining[0]) ctx.showStoryRevision?.(remaining[0])
  }
}

// ---- Draw: overlay annotations ----

export function addInk(ctx: ReviewContext, annotation: InkAnnotation): void {
  ctx.setInkAnnotations((prev) => [...prev, annotation])
  ctx.setInksDirty(true)
  ctx.dirtyRef.current = true
}

export function removeInks(ctx: ReviewContext, ids: string[]): void {
  const gone = new Set(ids)
  ctx.setInkAnnotations((prev) => prev.filter((a) => !gone.has(a.id)))
  ctx.setInksDirty(true)
  ctx.dirtyRef.current = true
}

export function clearInks(ctx: ReviewContext): void {
  ctx.setInkAnnotations([])
  ctx.setInksDirty(true)
  ctx.dirtyRef.current = true
  ctx.setStatus(t('appInksCleared'))
}

/** Compare: pick a second .docx and diff it against the open document */
export async function compareWithFile(ctx: ReviewContext): Promise<void> {
  if (!ctx.doc) return
  const other = await window.desktop.openDocx()
  if (!other) return
  // password-protected comparison target: not wired through the decrypt prompt (yet)
  if ('needsPassword' in other) {
    ctx.setStatus(t('appCompareFailed', { error: t('appDocPwdTitle') }))
    return
  }
  try {
    const otherParsed = await parseDocx(new Uint8Array(other.data))
    const entries = compareParagraphs(
      blockTexts(ctx.doc.parsed.blocks),
      blockTexts(otherParsed.blocks),
    )
    ctx.setCompareResult({ otherName: other.name, entries, otherBlocks: otherParsed.blocks })
  } catch (err) {
    ctx.setStatus(t('appCompareFailed', { error: String(err) }))
  }
}
