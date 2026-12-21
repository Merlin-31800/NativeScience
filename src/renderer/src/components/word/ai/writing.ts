// Native Science, DW-001, 2026-12-19. GenOffice Docs (Apache-2.0),
// Copyright 2026 Mainfunc, Inc. Local authorization, review and rollback controller.
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { closeHistory, undo, redo, undoDepth } from '@tiptap/pm/history'
import type {
  WritingModelInput,
  WritingToolRequest,
  WritingReceipt,
  Anchor,
  DocRequest,
  DocRef,
  ChangeRequest,
  ChangeResult,
  DecisionRequest,
  ReviewRequest,
  HistoryRequest,
} from '@shared/docxWriting'
import { formatSelection, validateToolSelection, waitForApproval } from './tool-approval'
import type { Block, TableModel } from '@genoffice/docx-engine'
import { inspectImage, imagePage, imagePatch, layoutReceipt } from './format-image'
import { tablePage, tablePatch } from './format-tables'
import { textPatch } from './format-ops'
import { resolveCommentAnchor } from './comment-ops'
import { TRACK_IGNORE } from '../editor/revisions'
import { check, digest, freeze, parts, planRange, safeHtml, WritingError } from './writing-range'
import type { Transaction } from '@tiptap/pm/state'
import {
  snapshotRevisions,
  selectRevisionTargets,
  type RevisionBatch,
  type StoryRevision,
  type RevisionSnapshot,
} from './story-review'
import { insertBlocksAfter, isBlankDocument, parseHtmlFragment, replaceBlockRange } from './protocol'
import { executeTool, markDocSeen } from './tools'

export type WritingGeneration = WritingModelInput & { signal: AbortSignal }
const interrupted = new WeakSet<AbortSignal>()

// The UI grants one operation locally. The host separately grants the exact outgoing payload.
const pendingSends = new WeakMap<AbortSignal, () => void>()
export async function generateWriting(input: WritingGeneration): Promise<string> {
  const { signal, requestId, grantId, ref, mode, command, recipient, model, instruction, text } = input
  const recheck = pendingSends.get(signal)
  check(recheck && !signal.aborted && ['ask', 'suggest', 'execute'].includes(mode), 'GRANT_DENIED')
  pendingSends.delete(signal)
  const api = window.desktop.docxWriting
  const base = { requestId, grantId, ref }
  const payload = { ...base, mode, command, recipient, model, instruction, text }
  const cancel = () => {
    void api.cancel(base).catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    recheck()
    const grant = await api.authorize(payload)
    check(!signal.aborted, 'CANCELED')
    check(grant.requestId === requestId && grant.ok && grant.sendGrantId, 'GRANT_DENIED')
    recheck()
    const result = await api.generate({ ...payload, sendGrantId: grant.sendGrantId })
    check(!signal.aborted, 'CANCELED')
    check(
      result.requestId === requestId &&
        result.ok &&
        typeof result.text === 'string' &&
        result.text.trim(),
      'MODEL_UNAVAILABLE',
    )
    if (result.truncated === true) {
      check(command === 'write_document', 'MODEL_UNAVAILABLE')
      interrupted.add(signal)
    }
    return result.text
  } catch (e) {
    if (!signal.aborted) cancel()
    throw e
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export interface WritingContext {
  ref: DocRef | null
  grantId: string | null
  readOnly: boolean
  trackChanges: boolean
  locked: boolean
  dirty: boolean
  loading: boolean
  editRestriction?: string | null
  modifyUnlocked?: boolean
  commentsAllowed?: boolean
  trackChangesForced?: boolean
  applyWritingComment?: (
    range: { from: number; to: number },
    comment: string,
    expected: DocRef,
    turnId: string,
  ) => boolean
  storyRevisions?: () => readonly StoryRevision[]
  applyRevisionBatch?: (
    targets: RevisionBatch,
    action: 'accept' | 'reject',
    expected: DocRef,
    turnId: string,
  ) => number
  prepareWritingStoryRollback?: (
    editor: Editor,
    expected: DocRef,
    target: Node,
    tr: Transaction,
    turnId: string,
  ) => boolean
  originalImage?: (docxIndex: number) => Block | undefined
  originalParagraph?: (docxIndex: number) => Block | undefined
  originalTable?: (docxIndex: number) => TableModel | undefined
  onWritingReceipt?: (event: WritingReceipt) => void
  requestToolApproval?: (q: WritingToolRequest, signal: AbortSignal) => Promise<boolean>
  verify?: (input: DocRequest) => Promise<boolean>
  model?: string
  recipient?: string
  generate?: (input: WritingGeneration) => Promise<string>
}
type Turn = { id: string; before: Node; side: number; owner: string }
type Plan = { apply: () => void; diff: string; warnings: string[] }
type Grant = {
  input: ChangeRequest
  doc: Node
  track: boolean
  locked: boolean
  model?: string
  recipient?: string
  policy: string
  approvedTool?: boolean
  revisions?: RevisionSnapshot
  expires: number
}
type Proposal = Grant & { plan: Plan; gesture?: string; truncated?: boolean }
class State {
  constructor(read: () => WritingContext) {
    this.read = read
  }
  read: () => WritingContext
  anchors = new Map<string, { doc: Node; hash: string }>()
  grants = new Map<string, Grant>()
  proposals = new Map<string, Proposal>()
  requests = new Map<string, { hash: string; promise: Promise<ChangeResult> }>()
  stalled = new Map<string, string>()
  stopped = new Map<string, boolean>()
  running = new Map<string, AbortController>()
  turns: Turn[] = []
  rewind?: { owner: string; before: Node; after: Node; side: number; ids: string[]; version: string }
}
const states = new WeakMap<Editor, State>()
function keep<T>(map: Map<string, T>, id: string, value: T, limit = 32) {
  map.set(id, value)
  if (map.size > limit) map.delete(map.keys().next().value!)
}
export function bindWriting(editor: Editor, read: () => WritingContext) {
  const previous = states.get(editor)
  previous?.running.forEach((c) => c.abort())
  const state = new State(read)
  states.set(editor, state)
  return () => {
    if (states.get(editor) === state) states.delete(editor)
    state.running.forEach((c) => c.abort())
  }
}
function identity(ref: DocRef) {
  return [ref.workspaceId, ref.sessionId, ref.docId, ref.generation]
}
function version(ref: DocRef) {
  return digest([...identity(ref), ref.revision, ref.sideRevision, ref.diskHash])
}
export function captureAnchor(editor: Editor, ref: DocRef): Anchor | null {
  try {
    const s = states.get(editor)
    if (!s || editor.isDestroyed || editor.view.composing) return null
    const c = s.read()
    if (!c.ref || version(c.ref) !== version(ref) || c.loading) return null
    const anchor = freeze(editor)
    keep(s.anchors, anchor.selectionId, { doc: editor.state.doc, hash: digest([version(ref), anchor]) })
    return anchor
  } catch {
    return null
  }
}
function target(editor: Editor, s: State, i: ChangeRequest) {
  if (i.target.kind === 'document') {
    check(i.command !== 'replace_selection', 'NO_ANCHOR')
    return []
  }
  check(i.target.kind === 'anchor' && i.target.anchor, 'NO_ANCHOR')
  const a = i.target.anchor
  const entry = s.anchors.get(a.selectionId)
  check(
    entry && entry.doc === editor.state.doc && entry.hash === digest([version(i.ref), a]),
    'STALE_RANGE',
  )
  if (a.kind === 'cell' || a.kind === 'node') {
    check(['read_blocks', 'apply_ops'].includes(i.command), 'UNSUPPORTED_RANGE')
    checkToolAnchor(editor, i)
    if (a.kind === 'node') {
      const c = s.read()
      check(
        !c.locked &&
          !c.readOnly &&
          c.modifyUnlocked !== false &&
          c.editRestriction == null &&
          !c.trackChangesForced,
        'PROTECTED',
      )
      if (i.command === 'apply_ops') check(!c.trackChanges && editor.isEditable, 'PROTECTED')
      inspectImage(editor, i, c.originalImage)
    }
    return []
  }
  const rows = parts(entry.doc, a.from, a.to)
  if (i.command === 'replace_selection') check(rows.length === 1, 'UNSUPPORTED_RANGE')
  if (i.command === 'replace_blocks') {
    check(
      i.args.startBlockIndex === undefined || i.args.startBlockIndex === rows[0].index,
      'STALE_RANGE',
    )
    check(
      i.args.endBlockIndex === undefined || i.args.endBlockIndex === rows[rows.length - 1].index,
      'STALE_RANGE',
    )
  }
  return rows
}
function policy(c: WritingContext) {
  return digest([
    c.editRestriction,
    c.modifyUnlocked,
    c.commentsAllowed,
    c.trackChangesForced,
    c.readOnly,
  ])
}
function writesBody(i: ChangeRequest) {
  return i.command !== 'add_comment' && !['ask', 'dryRun'].includes(i.mode)
}
function current(editor: Editor, s: State, i: DocRequest, write: boolean) {
  check(!editor.isDestroyed && states.get(editor) === s, 'WRONG_DOCUMENT')
  const c = s.read()
  check(c.ref && digest(identity(i.ref)) === digest(identity(c.ref)), 'WRONG_DOCUMENT')
  check(c.grantId && i.grantId === c.grantId, 'GRANT_DENIED')
  check(version(i.ref) === version(c.ref), 'STALE_REVISION')
  check(!editor.view.composing, 'COMPOSING')
  check(!c.loading, 'LOADING')
  if (write) {
    check(c.modifyUnlocked !== false && !c.readOnly && editor.isEditable, 'PROTECTED')
    if (c.editRestriction != null || c.trackChangesForced || c.locked) {
      const request = i as Partial<ChangeRequest>
      check(
        c.editRestriction === 'trackedChanges' &&
          c.trackChangesForced &&
          c.trackChanges &&
          request.target?.kind === 'anchor' &&
          ['replace_selection', 'replace_blocks'].includes(request.command ?? '') &&
          !('action' in i) &&
          request.args?.trackChanges !== false,
        'PROTECTED',
      )
    }
  }
  return c
}
function intent(i: ChangeRequest) {
  return digest([i.requestId, version(i.ref), i.grantId, i.command, i.mode, i.target, i.args, i.runId])
}
// Only the trusted UI calls this after showing recipient, model, instruction and exact range.
export function authorizeWriting(editor: Editor, input: ChangeRequest): string {
  const s = states.get(editor)
  if (!s) return ''
  try {
    const i = structuredClone(input)
    check(i.ref.sessionId, 'NO_SESSION')
    const c = current(editor, s, i, writesBody(i))
    target(editor, s, i)
    const id = crypto.randomUUID()
    keep(s.grants, id, {
      input: i,
      policy: policy(c),
      ...(['read_revisions', 'accept_changes', 'reject_changes'].includes(i.command)
        ? { revisions: revisionSnapshot(editor, c, i.ref) }
        : {}),
      doc: editor.state.doc,
      track: c.trackChanges,
      locked: c.locked,
      model: c.model,
      recipient: c.recipient,
      expires: Date.now() + 120000,
    })
    return id
  } catch {
    return ''
  }
}
export function cancelWriting(editor: Editor, requestId: string) {
  const s = states.get(editor)
  s?.running.get(requestId)?.abort()
  s?.grants.forEach((g, key) => {
    if (g.input.requestId === requestId) s.grants.delete(key)
  })
  s?.proposals.forEach((p, key) => {
    if (p.input.requestId === requestId) s.proposals.delete(key)
  })
}
export function cancelSessionRequest(editor: Editor, sessionId: string, requestId: string) {
  const s = states.get(editor)
  check(s && sessionId && requestId && s.read().ref?.sessionId === sessionId, 'GRANT_DENIED')
  keep(s.stopped, requestId, true, 256)
  cancelWriting(editor, requestId)
}
export function writingGesture(editor: Editor, proposalId: string) {
  const p = states.get(editor)?.proposals.get(proposalId)
  return p ? (p.gesture = crypto.randomUUID()) : ''
}
function receipt(
  s: State | undefined,
  i: DocRequest,
  status: ChangeResult['status'],
  extra: Partial<ChangeResult> = {},
): ChangeResult {
  const c = s?.read()
  const changed = status === 'applied'
  return {
    status,
    ref: { ...(c?.ref ?? i.ref) },
    changed,
    dirty: changed || !!c?.dirty,
    warnings: [],
    ...extra,
  }
}
type Verify = () => Promise<WritingContext>
function request<T extends DocRequest>(
  editor: Editor,
  kind: string,
  raw: T,
  write: boolean,
  work: (s: State, i: T, verify: Verify, signal: AbortSignal) => Promise<ChangeResult>,
): Promise<ChangeResult> {
  const i = structuredClone(raw)
  const s = states.get(editor)
  const fail = (code: string) => receipt(s, i, 'failed', { code })
  if (!s || !i.requestId) return Promise.resolve(fail('GRANT_DENIED'))
  const c = s.read()
  if (!c.ref || digest(identity(c.ref)) !== digest(identity(i.ref)) || c.grantId !== i.grantId)
    return Promise.resolve(fail('WRONG_DOCUMENT'))
  const hash = digest([kind, i])
  const prev = s.requests.get(i.requestId)
  if (prev) return prev.hash === hash ? prev.promise : Promise.resolve(fail('IDEMPOTENCY_MISMATCH'))
  const ctl = new AbortController()
  s.running.set(i.requestId, ctl)
  const doc = editor.state.doc
  const verify = async () => {
    const c = current(editor, s, i, write)
    const input = { requestId: i.requestId, grantId: i.grantId, ref: i.ref }
    check(!ctl.signal.aborted, 'CANCELED')
    if (c.verify) check(await c.verify(input), 'GRANT_DENIED')
    else {
      const result = await window.desktop.docxWriting.activate({ ...input, action: 'validate' })
      check(result.ok, result.code ?? 'GRANT_DENIED')
    }
    check(!ctl.signal.aborted, 'CANCELED')
    check(editor.state.doc === doc, 'STALE_REVISION')
    return current(editor, s, i, write)
  }
  const promise = Promise.resolve()
    .then(() => work(s, i, verify, ctl.signal))
    .catch((err) =>
      fail(
        ctl.signal.aborted ? 'CANCELED' : err instanceof WritingError ? err.message : 'INVALID_INPUT',
      ),
    )
    .finally(() => s.running.delete(i.requestId))
  keep(s.requests, i.requestId, { hash, promise }, 128)
  return promise
}
function validGrant(editor: Editor, g: Grant, c: WritingContext) {
  check(g.doc === editor.state.doc, 'STALE_REVISION')
  check(
    g.expires > Date.now() &&
      c.trackChanges === g.track &&
      c.locked === g.locked &&
      policy(c) === g.policy &&
      c.model === g.model &&
      c.recipient === g.recipient,
    'GRANT_DENIED',
  )
}
// A following user keystroke or review action must start its own undo event.
function endEvent(editor: Editor) {
  editor.view.dispatch(closeHistory(editor.state.tr).setMeta('addToHistory', false))
}
function turnOwner(ref: DocRef, grantId: string) {
  return digest([identity(ref), grantId, ref.diskHash])
}
function recordTurn(
  editor: Editor,
  s: State,
  i: DocRequest & { runId?: string },
  before: Node,
  close = true,
) {
  if (close) endEvent(editor)
  const owner = turnOwner(i.ref, i.grantId)
  const id = i.runId || i.requestId
  if (!s.turns.some((t) => t.owner === owner && t.id === id)) {
    s.turns.push({ id, before, side: i.ref.sideRevision, owner })
    if (s.turns.length > 20) s.turns.shift()
  }
  s.rewind = undefined
}
function apply(editor: Editor, s: State, g: Grant, plan: Plan) {
  check(!plan.warnings.length, 'UNSAFE_ROUNDTRIP')
  const i = g.input
  const id = i.runId || i.requestId
  const before = editor.state.doc
  plan.apply()
  check(editor.state.doc !== before, 'PROTECTED')
  markDocSeen(editor)
  recordTurn(editor, s, i, before)
  return receipt(s, i, 'applied', { historyId: id, runId: id })
}
function writerPosition(editor: Editor, i: ChangeRequest) {
  check(i.target.kind === 'document', 'NO_ANCHOR')
  const index = i.args.afterBlockIndex
  if (index !== undefined) {
    check(
      typeof index === 'number' &&
        Number.isSafeInteger(index) &&
        index >= -1 &&
        index < editor.state.doc.childCount,
      'NO_ANCHOR',
    )
    return index
  }
  check(
    i.command === 'write_document' && (i.args.replaceDocument === true || isBlankDocument(editor)),
    'NO_ANCHOR',
  )
  return null
}
function writerPlan(editor: Editor, i: ChangeRequest, html: unknown, track?: { author: string }): Plan {
  const after = writerPosition(editor, i)
  safeHtml(html, true)
  const nodes = parseHtmlFragment(html, { bullet: null, ordered: null })
  check(nodes.length)
  for (const n of nodes) if (n.attrs) n.attrs.aiChanged = false
  return {
    warnings: [],
    diff: html,
    apply() {
      if (after !== null) insertBlocksAfter(editor, after, nodes, track)
      else replaceBlockRange(editor, 0, editor.state.doc.childCount - 1, nodes, track)
    },
  }
}

export function change(editor: Editor, input: ChangeRequest) {
  return request(editor, 'change', input, writesBody(input), async (s, i, verify, signal) => {
    check(['ask', 'dryRun', 'suggest', 'execute', 'edit'].includes(i.mode))
    check(i.ref.sessionId, 'NO_SESSION')
    const g = s.grants.get(i.sendGrantId ?? '')
    check(g && intent(g.input) === intent(i), 'GRANT_DENIED')
    s.grants.delete(i.sendGrantId!)
    await verify()
    check(!signal.aborted, 'CANCELED')
    const c = current(editor, s, i, writesBody(i))
    validGrant(editor, g, c)
    check(i.args.dryRun === undefined || typeof i.args.dryRun === 'boolean')
    const rows = target(editor, s, i)
    if (g.approvedTool) checkToolAnchor(editor, i)
    const picture = i.target.kind === 'anchor' && i.target.anchor.kind === 'node'
    const cell = i.target.kind === 'anchor' && i.target.anchor.kind === 'cell'
    if (i.command === 'read_blocks') {
      validateToolSelection(i, rows)
      if (i.args.includeFormatting === true)
        return receipt(s, i, 'answered', {
          text: JSON.stringify({
            ...(picture
              ? imagePage(editor, i, c.originalImage, !c.trackChanges && editor.isEditable)
              : cell
                ? tablePage(editor, i, c.originalTable)
                : formatSelection(editor, rows, i, c.originalParagraph)),
            dirty: c.dirty,
            protected: c.locked || c.readOnly,
            direction: i.target.kind === 'anchor' ? i.target.anchor.direction : undefined,
          }),
        })
    }
    const text = rows.map((r) => r.text).join('\n')
    const track = g.track ? { author: 'Nexus Agent' } : undefined
    if (i.command === 'add_comment') {
      check(
        i.mode === 'execute' &&
          c.editRestriction === 'comments' &&
          c.commentsAllowed === true &&
          c.modifyUnlocked === true &&
          !c.trackChangesForced &&
          c.applyWritingComment,
        'PROTECTED',
      )
      check(
        rows.length === 1 &&
          i.target.kind === 'anchor' &&
          i.args.blockIndex === rows[0].index &&
          i.args.text === text &&
          text &&
          typeof i.args.comment === 'string' &&
          i.args.comment.trim() &&
          (i.args.occurrence === undefined || Number.isSafeInteger(i.args.occurrence)) &&
          Object.keys(i.args).every((k) => ['text', 'comment', 'blockIndex', 'occurrence'].includes(k)),
        'INVALID_INPUT',
      )
      const a = resolveCommentAnchor(editor, {
        blockIndex: i.args.blockIndex,
        text,
        occurrence: i.args.occurrence,
      })
      check(
        !('error' in a) && a.from === i.target.anchor.from && a.to === i.target.anchor.to,
        'STALE_RANGE',
      )
      check(
        c.applyWritingComment(
          { from: a.from, to: a.to },
          i.args.comment.trim(),
          { ...i.ref },
          i.runId || i.requestId,
        ),
        'PROTECTED',
      )
      return receipt(s, i, 'applied')
    }
    if (g.revisions) {
      check(i.target.kind === 'document' && c.storyRevisions, 'GRANT_DENIED')
      if (i.command === 'read_revisions') {
        check(i.mode === 'ask' && !Object.keys(i.args).length)
        const now = revisionSnapshot(editor, c, i.ref)
        check(digest(now) === digest(g.revisions), 'STALE_RANGE')
        // No revision body or hidden paragraph may leave the editor.
        const entries = now.entries.map(({ id, area, author, type, kind, date, blockIndex }) => ({
          id,
          area,
          author,
          type,
          kind,
          date,
          blockIndex,
        }))
        return receipt(s, i, 'answered', { text: JSON.stringify({ entries }) })
      }
      check(i.mode === 'execute' || i.mode === 'dryRun')
      return resolveBatch(
        editor,
        s,
        i,
        g.revisions,
        i.args,
        i.command === 'accept_changes' ? 'accept' : 'reject',
        i.mode === 'dryRun',
      )
    }
    const writer = ['write_document', 'insert_content'].includes(i.command)
    if (i.command === 'write_document')
      check(
        ['dryRun', 'suggest', 'execute'].includes(i.mode) && !('context' in i.args),
        'INVALID_INPUT',
      )
    if (writer) {
      check(!c.locked, 'PROTECTED')
      writerPosition(editor, i)
    }
    if (i.command === 'edit_chart') {
      check(
        i.target.kind === 'document' &&
          i.mode === 'execute' &&
          !track &&
          !c.locked &&
          i.args.dryRun === undefined,
        'PROTECTED',
      )
      check(
        Number.isSafeInteger(i.args.blockIndex) &&
          (Array.isArray(i.args.series) ||
            Array.isArray(i.args.categories) ||
            typeof i.args.title === 'string'),
      )
      markDocSeen(editor)
      const result = executeTool(
        editor,
        { id: i.requestId, name: i.command, input: i.args },
        { bullet: null, ordered: null },
      )
      check(!('then' in result) && !result.isError && result.mutated && editor.state.doc !== g.doc)
      recordTurn(editor, s, i, g.doc)
      return receipt(s, i, 'applied', { historyId: i.runId ?? i.requestId })
    }
    if (i.command === 'apply_ops') {
      check(i.mode !== 'suggest' && i.mode !== 'ask')
      const ops = i.args.ops
      check(Array.isArray(ops) && (i.args.dryRun === undefined || typeof i.args.dryRun === 'boolean'))
      const dryRun = i.mode === 'dryRun' || i.args.dryRun === true
      if (i.target.kind === 'anchor') {
        validateToolSelection(i, rows)
        check(!cell || !track, 'PROTECTED')
        const anchor = i.target.anchor
        const key = digest([version(i.ref), anchor.kind, anchor.from, anchor.to, anchor.sliceHash, ops])
        const prior = s.stalled.get(key)
        if (prior && !dryRun) return receipt(s, i, 'answered', { text: prior })
        const detail = picture
          ? imagePatch(editor, i, c.dirty, c.originalImage)
          : cell
            ? tablePatch(editor, i, c.dirty, c.originalTable)
            : textPatch(editor, i, rows, c.dirty, track)
        const text = JSON.stringify(detail)
        if (detail.mutated) {
          markDocSeen(editor)
          recordTurn(editor, s, i, g.doc)
        } else if (!dryRun && ['failed', 'unverified', 'unsupported'].includes(detail.status))
          keep(s.stalled, key, text)
        return receipt(s, i, detail.mutated ? 'applied' : dryRun ? 'planned' : 'answered', {
          text,
          ...(detail.mutated ? { historyId: i.runId ?? i.requestId } : {}),
        })
      }
      check(!ops.some((op) => op?.target?.scope === 'selection'), 'NO_ANCHOR')
      const frozen = null
      markDocSeen(editor)
      const out = executeTool(
        editor,
        { name: 'apply_ops', id: i.requestId, input: { ops, dryRun } },
        { bullet: null, ordered: null },
        track,
        signal,
        frozen,
      )
      check(!('then' in out) && !out.isError)
      if (dryRun || editor.state.doc === g.doc) return receipt(s, i, 'planned')
      recordTurn(editor, s, i, g.doc)
      return receipt(s, i, 'applied', { historyId: i.runId ?? i.requestId })
    }
    check(
      writer ||
        ['replace_selection', 'replace_blocks', 'get_document_context', 'read_blocks', 'ask'].includes(
          i.command,
        ),
      'INVALID_INPUT',
    )
    if (i.mode === 'dryRun' || i.args.dryRun === true) {
      check(writer || (rows.length && ['replace_selection', 'replace_blocks'].includes(i.command)))
      if (i.args.html === undefined) {
        check(
          typeof (i.args.plan ?? i.args.instruction) === 'string' &&
            String(i.args.plan ?? i.args.instruction).trim(),
        )
        return receipt(s, i, 'planned')
      }
    }
    if (i.mode === 'ask' && !i.args.instruction) return receipt(s, i, 'answered', { text })
    check(
      writer ||
        (rows.length && ['replace_selection', 'replace_blocks'].includes(i.command)) ||
        i.mode === 'ask',
      'NO_ANCHOR',
    )
    let html = i.args.html
    if (html === undefined) {
      const instruction = i.args.instruction ?? i.args.plan
      check(typeof instruction === 'string' && instruction.trim())
      check(c.generate && c.recipient && c.model, 'MODEL_UNAVAILABLE')
      check(
        i.command === 'write_document' ||
          (rows.length === 1 && i.command === (i.mode === 'ask' ? 'ask' : 'replace_selection')),
        'UNSUPPORTED_RANGE',
      )
      const generate = c.generate
      const { requestId, ref, grantId, mode, command } = i
      check(['ask', 'suggest', 'execute'].includes(mode), 'GRANT_DENIED')
      const recheck = () => {
        check(!signal.aborted, 'CANCELED')
        validGrant(editor, g, current(editor, s, i, mode !== 'ask'))
        target(editor, s, i)
      }
      recheck()
      if (generate === generateWriting) pendingSends.set(signal, recheck)
      try {
        html = await generate({
          requestId,
          ref,
          grantId,
          mode,
          command,
          model: c.model,
          recipient: c.recipient,
          instruction,
          text,
          signal,
        })
      } finally {
        pendingSends.delete(signal)
      }
      await verify()
      check(!signal.aborted, 'CANCELED')
      validGrant(editor, g, current(editor, s, i, i.mode !== 'ask'))
      check(typeof html === 'string' && html.trim(), 'MODEL_UNAVAILABLE')
    }
    if (i.mode === 'ask') return receipt(s, i, 'answered', { text: String(html) })
    const truncated = interrupted.has(signal)
    if (truncated) {
      // Only complete blocks from the authorized fragment can be kept.
      const raw = String(html).trim()
      let end = 0
      while (raw.startsWith('<p>', end)) {
        const close = raw.indexOf('</p>', end + 3)
        if (close < 0) break
        safeHtml(raw.slice(end + 3, close))
        end = close + 4
        while (end < raw.length && /\s/.test(raw[end])) end++
      }
      check(end > 0, 'MODEL_UNAVAILABLE')
      html = raw.slice(0, end)
    }
    const plan = writer
      ? writerPlan(editor, i, html, track)
      : planRange(editor, rows, html, track, i.command === 'replace_selection')
    const { warnings, diff } = plan
    if (i.mode === 'dryRun' || i.args.dryRun === true)
      return receipt(s, i, 'planned', { warnings, diff })
    if (i.mode === 'suggest' || truncated) {
      const proposalId = crypto.randomUUID()
      keep(s.proposals, proposalId, { ...g, plan, truncated }, 10)
      return receipt(s, i, 'proposed', { proposalId, diff, warnings, truncated })
    }
    if (warnings.length) return receipt(s, i, 'failed', { code: 'UNSAFE_ROUNDTRIP', warnings, diff })
    return apply(editor, s, g, plan)
  })
}
export function decide(editor: Editor, input: DecisionRequest) {
  return request(editor, 'decide', input, false, async (s, i, verify) => {
    const p = s.proposals.get(i.proposalId)
    check(p, 'ALREADY_DECIDED')
    check(
      i.gestureId &&
        i.gestureId === p.gesture &&
        version(p.input.ref) === version(i.ref) &&
        p.input.grantId === i.grantId,
      'GRANT_DENIED',
    )
    if (i.decision === 'reject') {
      s.proposals.delete(i.proposalId)
      return receipt(s, i, 'rejected')
    }
    check(i.decision === 'accept')
    await verify()
    check(s.proposals.get(i.proposalId) === p && p.gesture === i.gestureId, 'ALREADY_DECIDED')
    validGrant(editor, p, current(editor, s, p.input, true))
    target(editor, s, p.input)
    s.proposals.delete(i.proposalId)
    return { ...apply(editor, s, p, p.plan), truncated: p.truncated }
  })
}
function revisionSnapshot(editor: Editor, c: WritingContext, ref: DocRef) {
  check(c.storyRevisions, 'UNSUPPORTED_RANGE')
  return snapshotRevisions(editor, ref, c.storyRevisions())
}

/** A missing host enumeration cannot establish an empty document. */
export function writingRevisions(editor: Editor): RevisionSnapshot | null {
  const c = states.get(editor)?.read()
  if (!c?.ref || !c.grantId || c.loading || editor.isDestroyed) return null
  try {
    return revisionSnapshot(editor, c, c.ref)
  } catch {
    return null
  }
}
function resolveBatch(
  editor: Editor,
  s: State,
  i: DocRequest & { runId?: string },
  snapshot: RevisionSnapshot,
  selector: Record<string, unknown>,
  action: 'accept' | 'reject',
  dry = false,
) {
  const c = current(editor, s, i, !dry)
  check(!c.locked, 'PROTECTED')
  check(c.storyRevisions && c.applyRevisionBatch, 'UNSUPPORTED_RANGE')
  const targets = selectRevisionTargets(editor, i.ref, c.storyRevisions(), snapshot, selector)
  const count = targets.body.length + targets.stories.length
  if (dry) return receipt(s, i, 'planned')
  const before = editor.state.doc
  const turnId = i.runId || i.requestId
  const applied = c.applyRevisionBatch(targets, action, { ...i.ref }, turnId)
  check(
    applied === count && before !== editor.state.doc,
    before === editor.state.doc ? 'STALE_RANGE' : 'OUTCOME_UNKNOWN',
  )
  // ED/FS dispatch exactly once, including the side token and any body changes.
  recordTurn(editor, s, i, before, false)
  return receipt(s, i, 'applied', { runId: turnId, historyId: turnId })
}
export function review(editor: Editor, input: ReviewRequest) {
  // Capture synchronously, before queuing validation. A reparse can replace
  // the side XML owner even when the PM body and the disk hash stay equal.
  const snapshot = writingRevisions(editor)
  return request(editor, 'review', input, true, async (s, i, verify, signal) => {
    const c = current(editor, s, i, true)
    check(!c.locked, 'PROTECTED')
    check(i.action === 'accept' || i.action === 'reject')
    check(snapshot, 'UNSUPPORTED_RANGE')
    await verify()
    check(!signal.aborted, 'CANCELED')
    return resolveBatch(editor, s, i, snapshot, i.selector, i.action)
  })
}
export function rolledBackReplies(editor: Editor): string[] {
  const s = states.get(editor)
  const r = s?.rewind
  const c = s?.read()
  return r &&
    c?.ref &&
    c.grantId &&
    r.after === editor.state.doc &&
    r.owner === turnOwner(c.ref, c.grantId) &&
    r.version === version(c.ref)
    ? [...r.ids]
    : []
}
export function history(editor: Editor, input: HistoryRequest) {
  return request(editor, 'history', input, true, async (s, i, verify, signal) => {
    await verify()
    check(!signal.aborted, 'CANCELED')
    const c = current(editor, s, i, true)
    const before = editor.state.doc
    if (i.action === 'undo' || i.action === 'redo' || i.action === 'repeat') {
      check(
        (i.action === 'undo' ? undo : redo)(editor.state, editor.view.dispatch),
        'UNSUPPORTED_RANGE',
      )
    } else {
      check(!c.locked, 'PROTECTED')
      const owner = turnOwner(i.ref, i.grantId)
      const turns = s.turns.filter((t) => t.owner === owner)
      const idx = turns.findIndex((t) => t.id === i.replyId)
      const roll = i.action === 'rollback'
      const pending = s.rewind
      check(
        roll
          ? idx >= 0
          : i.action === 'undoRollback' &&
              pending?.after === before &&
              pending.owner === owner &&
              pending.version === version(i.ref) &&
              (i.replyId === undefined || i.replyId === pending.ids[0]),
        'STALE_REVISION',
      )
      const restore = roll ? turns[idx] : pending!
      const ids = roll ? turns.slice(idx).map((t) => t.id) : pending!.ids
      const tr = closeHistory(
        editor.state.tr.replaceWith(0, before.content.size, restore.before.content),
      )
        .setMeta(TRACK_IGNORE, true)
        .setMeta('writingTurnId', ids[0])
      const changedToken = before.attrs.writingStory !== restore.before.attrs.writingStory
      check(before.attrs.writingMedia === restore.before.attrs.writingMedia, 'UNSAFE_ROUNDTRIP')
      if (changedToken || restore.side !== i.ref.sideRevision) {
        check(
          changedToken &&
            ids.length === 1 &&
            c.prepareWritingStoryRollback?.(editor, { ...i.ref }, restore.before, tr, ids[0]),
          'UNSAFE_ROUNDTRIP',
        )
        check(
          tr.doc.attrs.writingStory === restore.before.attrs.writingStory &&
            tr.doc.content.eq(restore.before.content),
          'UNSAFE_ROUNDTRIP',
        )
      }
      check(editor.state.doc === before && !signal.aborted, 'STALE_REVISION')
      check(!current(editor, s, i, true).locked, 'PROTECTED')
      editor.view.dispatch(tr)
      if (before !== editor.state.doc) {
        const after = s.read().ref
        s.rewind =
          roll && after
            ? {
                owner,
                before,
                after: editor.state.doc,
                side: i.ref.sideRevision,
                ids,
                version: version(after),
              }
            : undefined
      }
    }
    check(before !== editor.state.doc, 'PROTECTED')
    return receipt(s, i, 'applied')
  })
}

// The host supplies the session and call id. No path, grant or mode is taken from model arguments.
function checkToolAnchor(editor: Editor, i: ChangeRequest) {
  check(i.target.kind === 'anchor', 'NO_ANCHOR')
  const a = i.target.anchor,
    sel = editor.state.selection
  if (a.kind === 'cell' || a.kind === 'node') {
    const now = freeze(editor)
    check(digest({ ...now, selectionId: a.selectionId }) === digest(a), 'STALE_RANGE')
    return
  }
  check(
    sel.from === a.from &&
      sel.to === a.to &&
      (sel.anchor === a.from ? 'forward' : 'backward') === a.direction,
    'STALE_RANGE',
  )
}

type ToolDispatch = {
  sessionId: string
  requestId: string
  args: Record<string, unknown>
  approvalId?: string
  runId?: string
  writing?: { ref: DocRef; anchor: Anchor }
}

function continuation(editor: Editor, s: State, i: ChangeRequest) {
  if (i.target.kind !== 'anchor' || states.get(editor) !== s || editor.isDestroyed) return
  const { ref, grantId } = s.read()
  if (
    !ref ||
    grantId !== i.grantId ||
    digest(identity(ref)) !== digest(identity(i.ref)) ||
    ref.diskHash !== i.ref.diskHash
  )
    return
  const anchor = captureAnchor(editor, ref)
  const prev = i.target.anchor
  if (
    !anchor ||
    anchor.from !== prev.from ||
    anchor.to !== prev.to ||
    anchor.direction !== prev.direction ||
    anchor.storyId !== prev.storyId ||
    anchor.kind !== prev.kind ||
    (prev.kind === 'node' &&
      (!i.runId ||
        anchor.kind !== 'node' ||
        anchor.image.objectId !== prev.image.objectId ||
        anchor.blockIds[0] !== prev.blockIds[0] ||
        ref.revision <= i.ref.revision))
  )
    return
  return { ref: { ...ref }, anchor }
}

async function approveTool(
  editor: Editor,
  s: State,
  command: string,
  p: ToolDispatch,
  deadline: number,
) {
  check(command === 'read_blocks' || command === 'apply_ops', 'GRANT_DENIED')
  const c = s.read()
  const { ref, grantId, model, recipient, requestToolApproval } = c
  check(
    typeof p.approvalId === 'string' &&
      p.approvalId.trim() &&
      requestToolApproval &&
      ref &&
      grantId &&
      typeof model === 'string' &&
      model.trim() &&
      typeof recipient === 'string' &&
      recipient.trim() &&
      ref.sessionId === p.sessionId,
    'GRANT_DENIED',
  )
  check(!s.requests.has(p.requestId) && !s.running.has(p.requestId), 'IDEMPOTENCY_MISMATCH')
  check(typeof p.runId === 'string' && p.runId.trim(), 'GRANT_DENIED')
  check(p.writing?.ref && digest(p.writing.ref) === digest(ref), 'STALE_REVISION')
  const sent = p.writing.anchor
  check(typeof sent?.selectionId === 'string' && sent.selectionId.trim(), 'NO_ANCHOR')
  const anchor = captureAnchor(editor, ref)
  check(anchor, 'NO_ANCHOR')
  check(digest({ ...sent, selectionId: anchor.selectionId }) === digest(anchor), 'STALE_RANGE')
  const i: ChangeRequest = {
    runId: p.runId,
    requestId: p.requestId,
    grantId,
    ref: { ...ref },
    command,
    args: structuredClone(p.args),
    target: { kind: 'anchor', anchor },
    mode: command === 'read_blocks' ? 'ask' : p.args?.dryRun === true ? 'dryRun' : 'execute',
  }
  const q: WritingToolRequest = { ...i, model, recipient, approvalId: p.approvalId }
  const before = editor.state.doc,
    signature = digest([policy(c), c.locked, c.trackChanges])
  const recheck = () => {
    check(Date.now() < deadline && !s.stopped.has(i.requestId), 'CANCELED')
    const now = current(editor, s, i, writesBody(i))
    check(
      now.requestToolApproval &&
        now.model === model &&
        now.recipient === recipient &&
        digest([policy(now), now.locked, now.trackChanges]) === signature,
      'GRANT_DENIED',
    )
    check(editor.state.doc === before, 'STALE_REVISION')
    checkToolAnchor(editor, i)
    validateToolSelection(i, target(editor, s, i))
  }
  const ctl = new AbortController()
  s.running.set(i.requestId, ctl)
  const watch = () => {
    try {
      recheck()
    } catch {
      ctl.abort()
    }
  }
  editor.on('transaction', watch)
  try {
    recheck()
    await waitForApproval(ctl.signal, async () => {
      const base = { requestId: i.requestId, grantId, ref: { ...i.ref } }
      if (c.verify) check(await c.verify(base), 'GRANT_DENIED')
      else {
        const reply = await window.desktop.docxWriting.activate({ ...base, action: 'validate' })
        check(reply.ok, reply.code ?? 'GRANT_DENIED')
      }
      check(!ctl.signal.aborted, 'CANCELED')
      recheck()
      return requestToolApproval(structuredClone(q), ctl.signal)
    })
    recheck()
    const id = authorizeWriting(editor, i)
    const g = s.grants.get(id)
    check(g, 'GRANT_DENIED')
    g.approvedTool = true
    g.expires = Math.min(g.expires, deadline)
    return { i, id }
  } finally {
    editor.off('transaction', watch)
    if (s.running.get(i.requestId) === ctl) s.running.delete(i.requestId)
  }
}

export async function runWritingCommand(
  editor: Editor,
  command: string,
  payload: unknown,
  deadline = Date.now() + 55000,
) {
  const s = states.get(editor)
  const p = structuredClone(payload) as ToolDispatch
  check(
    s &&
      typeof p?.sessionId === 'string' &&
      p.sessionId &&
      typeof p.requestId === 'string' &&
      p.requestId,
    'GRANT_DENIED',
  )
  check(s.read().ref?.sessionId === p.sessionId, 'GRANT_DENIED')
  check(Date.now() < deadline && !s.stopped.has(p.requestId), 'CANCELED')
  const fresh = 'approvalId' in p
  const timer = setTimeout(() => cancelWriting(editor, p.requestId), Math.max(0, deadline - Date.now()))
  let local = ''
  const report = (code?: string, result?: Record<string, unknown>) => {
    if (!p.runId || !p.writing?.ref || !['read_blocks', 'apply_ops'].includes(command)) return
    try {
      const c = s.read()
      if (!c.ref || digest(identity(p.writing.ref)) !== digest(identity(c.ref))) return
      c.onWritingReceipt?.({
        type: 'result',
        runId: p.runId,
        ref: { ...p.writing.ref },
        requestId: p.requestId,
        command,
        mode: command === 'read_blocks' ? 'ask' : p.args?.dryRun === true ? 'dryRun' : 'execute',
        ...(code ? { code } : { result }),
      })
    } catch {
      /* Receipt observers cannot undo a committed transaction. */
    }
  }
  try {
    let i: ChangeRequest
    if (fresh) {
      const approved = await approveTool(editor, s, command, p, deadline)
      local = approved.id
      i = approved.i
    } else {
      check(
        !s.read().requestToolApproval || !['read_blocks', 'apply_ops'].includes(command),
        'GRANT_DENIED',
      )
      const matches = [...s.grants].filter(
        ([, g]) =>
          !g.approvedTool && g.input.requestId === p.requestId && g.input.ref.sessionId === p.sessionId,
      )
      check(matches.length === 1, 'GRANT_DENIED')
      const [id, g] = matches[0]
      i = g.input
      check(i.command === command && digest(p.args) === digest(i.args), 'GRANT_DENIED')
      local = id
    }
    check(Date.now() < deadline && !s.stopped.has(p.requestId), 'CANCELED')
    const depth = undoDepth(editor.state)
    const result = await change(editor, { ...i, sendGrantId: local })
    check(result.status !== 'failed', result.code)
    if (command === 'apply_ops' && result.text) {
      const owner = turnOwner(i.ref, i.grantId)
      const canUndo = !!(
        result.changed &&
        p.runId &&
        i.runId === p.runId &&
        result.historyId === i.runId &&
        undoDepth(editor.state) > depth &&
        s.turns.some((t) => t.owner === owner && t.id === i.runId)
      )
      report(undefined, {
        ...JSON.parse(result.text),
        canUndo,
        ...(canUndo ? { rollbackId: i.runId } : {}),
      })
    }
    if (command === 'read_blocks') {
      const formatted =
        p.args.includeFormatting === true && result.text ? JSON.parse(result.text) : undefined
      report(undefined, {
        status: 'answered',
        ...(i.target.kind === 'anchor' && i.target.anchor.kind === 'node' && formatted?.image
          ? { image: layoutReceipt(formatted.image) }
          : {}),
        total: formatted?.total ?? result.text?.length ?? 0,
        truncated: formatted?.truncated ?? false,
        mutated: false,
        dirty: result.dirty,
        saved: false,
      })
    }
    const nextWriting =
      fresh && result.changed && command === 'apply_ops' ? continuation(editor, s, i) : undefined
    return {
      summary: result.status,
      mutated: result.changed,
      output:
        command === 'apply_ops' && !fresh && !i.runId && result.status !== 'answered'
          ? result.status
          : (result.text ?? result.status),
      ...(nextWriting ? { nextWriting } : {}),
    }
  } catch (err) {
    report(err instanceof WritingError ? err.message : 'INVALID_INPUT')
    throw err
  } finally {
    clearTimeout(timer)
    if (local) s.grants.delete(local)
    if (fresh) keep(s.stopped, p.requestId, true, 256)
    if (local && ['read_blocks', 'get_document_context', 'read_revisions'].includes(command))
      s.requests.delete(p.requestId)
  }
}
