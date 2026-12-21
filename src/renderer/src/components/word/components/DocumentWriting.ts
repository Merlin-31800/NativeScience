// Native Science DW-001. 2026-12-20: guard the opening lease and exact selection
// throughout consent. No grant or model credentials are stored in the DOM.
import { isPictureWrap, type PictureWrap } from '@shared/docxSelectionImage'
import type { Editor } from '@tiptap/core'
import type { Anchor, ChangeRequest, DocRef, WritingReceipt, WritingToolRequest } from '@shared/docxWriting'
import { digest, freeze, parts } from '../ai/writing-range'
import { inspectImage } from '../ai/format-image'
import { validateToolSelection } from '../ai/tool-approval'
import {
  authorizeWriting, bindWriting, cancelWriting, captureAnchor, change, decide,
  generateWriting, history, review, writingGesture, writingRevisions, type WritingContext,
} from '../ai/writing'
import { selectRevisionTargets } from '../ai/story-review'

type Read = () => WritingContext
type Frozen = {
  ref: DocRef
  anchor: Anchor
  text: string
  tracking: boolean
}
const readers = new WeakMap<Editor, Read>()
const selected = new WeakMap<Editor, Frozen>()
const grants = new WeakMap<Frozen, string>()
const documents = new WeakMap<Frozen, Editor['state']['doc']>()
type Stage = (instruction: string, selectionId: string) => boolean
const panels = new WeakMap<Editor, Stage>()
export function connectWritingPanel(editor: Editor, stage: Stage) {
  panels.set(editor, stage)
  return () => {
    if (panels.get(editor) === stage) panels.delete(editor)
  }
}

export function writingAvailability(editor: Editor) {
  const c = readers.get(editor)?.()
  if (!c?.ref?.sessionId) return 'NO_SESSION'
  if (!c.grantId || c.loading || c.readOnly || c.locked || editor.isDestroyed || !editor.isEditable)
    return 'GRANT_DENIED'
  return c.model?.trim() && c.recipient?.trim() && c.generate === generateWriting
    ? 'READY' : 'MODEL_UNAVAILABLE'
}

export function stageQuestion(editor: Editor, instruction: string, selectionId?: string) {
  const stage = panels.get(editor)
  if (!stage || !selectionId || documentSelection(editor)?.anchor.selectionId !== selectionId ||
      writingAvailability(editor) !== 'READY') return false
  return stage(instruction, selectionId)
}

// Never map a blurred browser range back into the model. When the user can
// see a native editor selection, both endpoints (including direction) must agree.
export function selectionMatchesDOM(editor: Editor) {
  if (editor.isDestroyed || !editor.view.dom.isConnected) return false
  const { view, state } = editor
  const sel = view.dom.ownerDocument.getSelection()
  if (!sel?.anchorNode || !sel.focusNode || !view.dom.contains(sel.anchorNode) ||
      !view.dom.contains(sel.focusNode)) return false
  try {
    return view.posAtDOM(sel.anchorNode, sel.anchorOffset) === state.selection.anchor &&
      view.posAtDOM(sel.focusNode, sel.focusOffset) === state.selection.head
  } catch { return false }
}
const sameVersion = (a: DocRef, b: DocRef) =>
  a.docId === b.docId && a.workspaceId === b.workspaceId && a.sessionId === b.sessionId &&
  a.generation === b.generation && a.revision === b.revision && a.sideRevision === b.sideRevision &&
  a.diskHash === b.diskHash

/** Mount once per open generation. Moving the editor DOM does not end its lease. */
export function bindDocumentWriting(editor: Editor, read: Read) {
  approvals.get(editor)?.cancel()
  clearWritingReceipts(editor)
  const lease = () => read()
  selected.delete(editor)
  const unbind = bindWriting(editor, lease)
  readers.set(editor, lease)
  return () => {
    if (readers.get(editor) === lease) {
      approvals.get(editor)?.cancel()
      clearWritingReceipts(editor)
      readers.delete(editor)
      selected.delete(editor)
    }
    unbind()
  }
}

/** Called in capture phase, prior to a ribbon or floating button taking focus. */
export function captureDocumentSelection(editor: Editor) {
  selected.delete(editor)
  const context = readers.get(editor)?.()
  if (!context?.ref || !context.grantId || context.loading || editor.isDestroyed ||
      editor.view.composing || editor.state.selection.empty || !selectionMatchesDOM(editor)) return null
  const ref = { ...context.ref }
  const anchor = captureAnchor(editor, ref)
  if (anchor?.kind !== 'text') return null
  const text = editor.state.doc.textBetween(anchor.from, anchor.to, '\n')
  if (!text) return null
  const frozen = { ref, anchor, text, tracking: context.trackChanges }
  documents.set(frozen, editor.state.doc)
  grants.set(frozen, context.grantId)
  selected.set(editor, frozen)
  return frozen
}

export function documentSelection(editor: Editor) {
  const item = selected.get(editor)
  const current = readers.get(editor)?.()
  return item && current?.ref && !current.loading && !editor.isDestroyed &&
    !editor.view.composing && editor.view.dom.isConnected && current.grantId === grants.get(item) &&
    editor.state.doc === documents.get(item) && sameVersion(current.ref, item.ref) &&
    editor.state.selection.from === item.anchor.from && editor.state.selection.to === item.anchor.to &&
    editor.state.selection.anchor === (item.anchor.direction === 'forward' ? item.anchor.from : item.anchor.to) &&
    current.trackChanges === item.tracking ? item : null
}

function credentials(editor: Editor) {
  const current = readers.get(editor)?.()
  if (!current?.ref || !current.grantId || current.loading || editor.isDestroyed ||
      !editor.view.dom.isConnected || editor.view.composing) throw new Error('WRONG_DOCUMENT')
  return { ref: { ...current.ref }, grantId: current.grantId, requestId: crypto.randomUUID() }
}

/** A preview is inert. An explicit click must match the previewed text and destination. */
export function prepareSelection(editor: Editor, instruction: string, mode: ChangeRequest['mode']) {
  const item = documentSelection(editor)
  const c = readers.get(editor)?.()
  if (!item || !c?.ref?.sessionId || !instruction.trim() || item.anchor.blockIds.length !== 1)
    return null
  if (mode !== 'dryRun' && (writingAvailability(editor) !== 'READY' ||
      !['ask', 'suggest', 'execute'].includes(mode))) return null
  const request: ChangeRequest = {
    ...credentials(editor), mode, command: mode === 'ask' ? 'ask' : 'replace_selection',
    args: { instruction }, target: { kind: 'anchor', anchor: item.anchor },
  }
  return consent(editor, request, item, () => documentSelection(editor) === item)
}

/** Explicit append only. Never include the document, selection, or a fallback replace flag. */
export function prepareAppend(editor: Editor, instruction: string) {
  const read = readers.get(editor)
  const c = read?.()
  if (!c || !instruction.trim() || writingAvailability(editor) !== 'READY' ||
      c.locked || editor.view.composing || !editor.view.dom.isConnected) return null
  const doc = editor.state.doc
  const afterBlockIndex = doc.childCount - 1
  if (afterBlockIndex < 0) return null
  const request: ChangeRequest = {
    ...credentials(editor), mode: 'suggest', command: 'write_document',
    args: { instruction, afterBlockIndex }, target: { kind: 'document' },
  }
  return consent(editor, request, undefined, () =>
    readers.get(editor) === read && editor.state.doc === doc)
}

function consent(editor: Editor, request: ChangeRequest, item: Frozen | undefined, valid: () => boolean) {
  const { model, recipient, trackChanges: tracking } = readers.get(editor)!()
  const { mode } = request
  let consumed = false
  const expires = Date.now() + 120000
  const isCurrent = () => {
    const latest = readers.get(editor)?.()
    return Date.now() < expires && !editor.isDestroyed && !editor.view.composing &&
      editor.view.dom.isConnected && !!latest?.ref && !latest.loading &&
      sameVersion(latest.ref, request.ref) && latest.grantId === request.grantId &&
      latest.trackChanges === tracking && latest.model === model &&
      latest.recipient === recipient && valid()
  }
  return {
    text: item?.text ?? '', instruction: String(request.args.instruction), mode, model, recipient, isCurrent,
    from: item?.anchor.from, to: item?.anchor.to, tracking, append: !item,
    after: item ? undefined : Number(request.args.afterBlockIndex) + 1,
    cancel: () => {
      consumed = true
      cancelWriting(editor, request.requestId)
    },
    async confirm(event: Event) {
      if (consumed || !event.isTrusted || !isCurrent() ||
          (mode !== 'dryRun' && writingAvailability(editor) !== 'READY'))
        throw new Error('GRANT_DENIED')
      consumed = true
      const sendGrantId = authorizeWriting(editor, request)
      if (!sendGrantId) throw new Error('GRANT_DENIED')
      return change(editor, { ...request, sendGrantId })
    },
  }
}

export function decideSuggestion(editor: Editor, event: Event, proposalId: string, decision: 'accept' | 'reject') {
  if (!event.isTrusted) throw new Error('GRANT_DENIED')
  const gestureId = writingGesture(editor, proposalId)
  if (!gestureId) throw new Error('GRANT_DENIED')
  return decide(editor, { ...credentials(editor), proposalId, decision, gestureId })
}

/** Freeze the lease as well as the displayed snapshot. A refreshed grant must
 * never be paired with a decision from the previous panel. */
export function displayedRevisions(editor: Editor) {
  const lease = readers.get(editor)
  const current = lease?.()
  const snapshot = writingRevisions(editor)
  if (!lease || !snapshot || !current?.grantId) return null
  const grantId = current.grantId
  return {
    entries: snapshot.entries,
    available: !!snapshot.ref.sessionId && !!current.applyRevisionBatch && !current.locked && !current.readOnly,
    decide(event: Event, action: 'accept' | 'reject', id?: string) {
      if (!event.isTrusted || readers.get(editor) !== lease) throw new Error('GRANT_DENIED')
      const c = lease()
      if (!c.ref?.sessionId || !sameVersion(c.ref, snapshot.ref) || c.grantId !== grantId ||
          !c.storyRevisions || !c.applyRevisionBatch || c.loading || c.readOnly || c.locked ||
          editor.isDestroyed || !editor.view.dom.isConnected || editor.view.composing)
        throw new Error('STALE_REVISION')
      const selector = id === undefined ? { all: true } : { ids: [id] }
      selectRevisionTargets(editor, snapshot.ref, c.storyRevisions(), snapshot, selector)
      return review(editor, { requestId: crypto.randomUUID(), grantId, ref: snapshot.ref, action, selector })
    },
  }
}

// DW-001 FMT-02. ED routes only the owning chat turn. Receipts are read-only
// evidence, never authorization, a save request or an editable selection.
export type ReceiptStatus = 'verified' | 'already' | 'preview' | 'partial' | 'unverified' |
  'failed' | 'rejected' | 'stale' | 'unsupported' | 'unmatched' | 'stopped' | 'read'
type ImageSize = { widthEmu: number; heightEmu: number }
type ImageReadback = ImageSize & {
  widthCm: number; heightCm: number
  wrap: PictureWrap
  align: string | null
  relativeFromH: 'column' | null
  relativeFromV: 'paragraph' | null
  aspectSource: 'drawingExtent'
}
// The local read receipt is narrower than the tool output. Never retain arbitrary
// drawing attributes, media, text, or unrecognised strings in the dock.
function imageReadback(input: unknown): ImageReadback | undefined {
  if (!input || typeof input !== 'object') return
  const { widthEmu, heightEmu, widthCm, heightCm, unit, wrap, align,
    relativeFromH, relativeFromV, aspectSource } = input as Record<string, unknown>
  if (!count(widthEmu) || !count(heightEmu) || unit !== 'cm' ||
      typeof widthEmu !== 'number' || typeof heightEmu !== 'number' ||
      widthCm !== widthEmu / 360000 || heightCm !== heightEmu / 360000 ||
      !isPictureWrap(wrap) ||
      (align !== null && align !== 'left' && align !== 'center' && align !== 'right') ||
      (relativeFromH !== null && relativeFromH !== 'column') ||
      (relativeFromV !== null && relativeFromV !== 'paragraph') ||
      aspectSource !== 'drawingExtent') return
  return { widthEmu, heightEmu, widthCm, heightCm, wrap, align, relativeFromH, relativeFromV, aspectSource }
}
export type ReceiptItem = {
  call: string
  command: string
  save: ReceiptRun['save']
  unit?: string
  countUnit?: string
  total?: number
  truncated?: boolean
  image?: ImageReadback
  block?: number
  row?: number
  col?: number
  detail?: string
  objectId?: string
  field?: string
  before?: unknown
  source?: unknown
  target?: unknown
  actual?: unknown
  matched?: number
  changed?: number
  skipped?: number
  reason?: string
  status: ReceiptStatus
}
export type ReceiptRun = {
  id: string
  items: ReceiptItem[]
  end?: Exclude<WritingReceipt['type'], 'result'>
  reason?: string
  save: 'unknown' | 'saved' | 'dirty' | 'clean'
  stopRetry: boolean
  unconfirmedEdit?: boolean
  partial?: boolean
  recordedUndo?: boolean
}
type ReceiptStore = {
  ref: DocRef
  grant: string
  runs: Set<string>
  calls: Set<string>
  current: ReceiptRun
}
const receipts = new WeakMap<Editor, ReceiptStore>()
const listeners = new WeakMap<Editor, Set<() => void>>()

export function watchWritingReceipts(editor: Editor, update: () => void) {
  const subs = listeners.get(editor) ?? new Set()
  listeners.set(editor, subs)
  subs.add(update)
  return () => { subs.delete(update) }
}
function clearWritingReceipts(editor: Editor) {
  if (receipts.delete(editor)) listeners.get(editor)?.forEach(update => update())
}
function sameOwner(a: DocRef, b: DocRef) {
  return !!a.sessionId && a.sessionId === b.sessionId && a.workspaceId === b.workspaceId &&
    a.docId === b.docId && a.generation === b.generation
}
export function writingReceiptRun(editor: Editor) {
  const store = receipts.get(editor)
  const c = store && readers.get(editor)?.()
  return store && c?.ref && !editor.isDestroyed && sameOwner(c.ref, store.ref) &&
    c.grantId === store.grant ? store.current : undefined
}
const count = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : undefined
const label = (x: unknown) => typeof x === 'string' && x.trim() ? x : undefined
function agrees(actual: unknown, target: unknown) {
  if (actual == null || target == null) return false
  if (typeof actual !== 'object' || typeof target !== 'object') return actual === target
  if (!('value' in actual) || !('value' in target)) return false
  if ('status' in actual && actual.status !== 'uniform') return false
  if (target.value === 'threeLine') {
    const lines = actual as Record<string, unknown>
    const wanted = target as Record<string, unknown>
    if (lines.differentEdges !== 0 ||
        ['top', 'header', 'bottom', 'headerRows'].some(k => !count(wanted[k]) || lines[k] !== wanted[k]))
      return false
  }
  return actual.value != null && target.value != null && digest(actual.value) === digest(target.value) &&
    ('unit' in actual ? actual.unit : undefined) === ('unit' in target ? target.unit : undefined)
}
function outcome(value: unknown, row: ReceiptItem, event: WritingReceipt): ReceiptStatus {
  const code = event.code || row.reason || ''
  if (/STALE|WRONG_DOCUMENT|NO_ANCHOR|EXPIRED/.test(code)) return 'stale'
  if (/DENIED|PROTECTED|READ_ONLY|NO_SESSION|REVOKED|LOCKED|NO_PERMISSION|NOT_AUTHORIZED/.test(code))
    return 'rejected'
  if (/CANCEL|STOPPED/.test(code)) return 'stopped'
  if (/UNSUPPORTED/.test(code)) return 'unsupported'
  if (/NO_MATCH|NOT_FOUND|UNMATCHED/.test(code)) return 'unmatched'
  if (code === 'UNVERIFIED') return 'unverified'
  if (event.code) return 'failed'
  switch (value) {
    case 'failed': case 'unsupported': case 'partial': case 'rejected':
    case 'stopped': case 'stale': return value
  }
  if (event.command === 'read_blocks')
    return value === 'answered' ? 'read' : 'unverified'
  if (row.matched === 0) return 'unmatched'
  if (event.mode === 'dryRun' || value === 'preview') return 'preview'
  if (event.mode !== 'execute' || !row.matched || !agrees(row.actual, row.target))
    return 'unverified'
  if (value === 'already' && agrees(row.before, row.target) && row.changed === 0) return 'already'
  if (value === 'verified' && row.changed && row.changed <= row.matched &&
      event.result?.mutated === true) return 'verified'
  return 'unverified'
}
function receiptRows(event: WritingReceipt): ReceiptItem[] {
  const result = event.result
  const entries = Array.isArray(result?.items) && result.items.length ? result.items : [result]
  const save = result?.dirty === true ? 'dirty' : result?.saved === true ? 'saved' :
    result?.dirty === false ? 'clean' : 'unknown'
  return entries.map(entry => {
    const item = entry && typeof entry === 'object' ? entry : {}
    const row: ReceiptItem = {
      call: event.requestId, command: event.command, save, field: label(item.field) ?? label(item.op),
      unit: label(item.unit), countUnit: label(item.countUnit),
      total: count(item.total), truncated: typeof item.truncated === 'boolean' ? item.truncated : undefined,
      block: count(item.blockIndex), row: count(item.row), col: count(item.col), detail: label(item.detail),
      objectId: label(item.objectId), before: structuredClone(item.before), source: structuredClone(item.source),
      target: structuredClone(item.target), actual: structuredClone(item.actual), matched: count(item.matched),
      changed: count(item.changed), skipped: count(item.skipped),
      reason: label(item.reason) ?? event.code ?? label(result?.reason), status: 'unverified',
    }
    row.status = outcome(item.status, row, event)
    if (row.status === 'read' && 'image' in item) {
      row.image = imageReadback(item.image)
      if (!row.image) {
        row.status = 'unverified'
        row.reason = 'INCOMPLETE_EVIDENCE'
      }
    }
    if (row.status === 'unverified' && !row.reason)
      row.reason = !result ? 'NO_RECEIPT' : event.command === 'read_blocks' ? 'UNKNOWN_READ_STATUS' :
        row.actual == null ? 'NO_READBACK' :
        !agrees(row.actual, row.target) ? 'VALUE_MISMATCH' : 'INCOMPLETE_EVIDENCE'
    return row
  })
}

/** Only the host's bound TL and MX callbacks call this. No subscription to chat text. */
export function recordWritingReceipt(editor: Editor, event: WritingReceipt) {
  const c = readers.get(editor)?.()
  if (!c?.ref || !c.grantId || !event?.ref || !sameOwner(c.ref, event.ref) ||
      !label(event.runId) || !label(event.requestId) || !label(event.command) ||
      !['result','completed','stopped','failed'].includes(event.type) ||
      editor.isDestroyed || !editor.view.dom.isConnected || !editor.view.dom.getClientRects().length)
    return false
  let store = receipts.get(editor)
  if (store && (store.grant !== c.grantId || !sameOwner(store.ref, c.ref))) return false
  if (!store || store.current.id !== event.runId) {
    if (store?.runs.has(event.runId)) return false
    const runs = store?.runs ?? new Set<string>()
    runs.add(event.runId)
    store = { ref: { ...c.ref }, grant: c.grantId, runs, calls: new Set(),
      current: { id: event.runId, items: [], save: 'unknown', stopRetry: false } }
    receipts.set(editor, store)
  }
  const run = store.current
  if (run.end) return false
  if (event.type === 'result') {
    if (store.calls.has(event.requestId)) return false
    const rows = receiptRows(event)
    store.calls.add(event.requestId)
    const r = event.result
    const save = rows[0].save === 'unknown' && !r?.mutated ? run.save : rows[0].save
    const partial = r?.status === 'partial'
    const unconfirmedEdit = r?.mutated === true && (partial || rows.some(row =>
      row.status === 'unverified' || row.status === 'partial' || row.status === 'failed'))
    store.current = {
      ...run, items: [...run.items, ...rows], save, stopRetry: run.stopRetry || r?.stop === true,
      unconfirmedEdit: run.unconfirmedEdit || unconfirmedEdit,
      partial: run.partial || partial,
      // This is evidence at receipt time only. Never offer rollback on its strength.
      recordedUndo: r?.mutated === true
        ? r.canUndo === true && r.rollbackId === run.id : run.recordedUndo,
    }
  } else {
    const missing = event.command !== 'turn' && !store.calls.has(event.requestId)
    store.current = { ...run, end: event.type, reason: event.code,
      items: missing ? [...run.items, ...receiptRows({ ...event, result: undefined })] : run.items }
  }
  listeners.get(editor)?.forEach(update => update())
  return true
}

// WR11. Only TL can resume the pending tool. The dialog neither issues a
// grant nor runs a command. Never put approvalId or the grant in React state.
export type ToolPreview = {
  table: boolean
  image?: ImageSize & { block: number; objectId: string }
  command: 'read_blocks' | 'apply_ops'
  mode: 'ask' | 'dryRun' | 'execute'
  runId: string
  requestId: string
  model: string
  recipient: string
  session: string
  docId: string
  generation: number
  revision: number
  sideRevision: number
  from: number
  to: number
  direction: Anchor['direction']
  text: string
  parameters: string
  tracking: boolean
  isCurrent: () => boolean
  cancel: () => void
  confirm: (event: Event) => void
}
type ToolPanel = {
  show: (preview: ToolPreview) => boolean
  dismiss: (result: 'approved' | 'cancelled' | 'stale' | 'denied') => void
}
const toolPanels = new WeakMap<Editor, ToolPanel>()
const approvals = new WeakMap<Editor, ToolPreview>()

export function connectToolPanel(editor: Editor, panel: ToolPanel) {
  approvals.get(editor)?.cancel()
  toolPanels.set(editor, panel)
  return () => {
    if (toolPanels.get(editor) !== panel) return
    toolPanels.delete(editor)
    approvals.get(editor)?.cancel()
  }
}

export async function confirmWritingTool(
  editor: Editor, q: WritingToolRequest, signal: AbortSignal,
): Promise<boolean> {
  const panel = toolPanels.get(editor)
  const lease = readers.get(editor)
  if (!panel || !lease || approvals.has(editor) || signal.aborted || editor.isDestroyed) return false
  try {
    const { ref, mode, command, target, args } = q
    if (!ref.sessionId || !q.runId?.trim() || !q.requestId || !q.approvalId || !q.grantId ||
        !q.model?.trim() || !q.recipient?.trim() || !window.desktop.docxWriting.approveTool ||
        target.kind !== 'anchor' || target.anchor.storyId !== 'body' ||
        (target.anchor.kind !== 'text' && target.anchor.kind !== 'cell' && target.anchor.kind !== 'node') ||
        (command !== 'read_blocks' && command !== 'apply_ops') ||
        (mode !== 'ask' && mode !== 'dryRun' && mode !== 'execute')) return false
    const { doc, selection } = editor.state
    const { from, to, direction, selectionId } = target.anchor
    const table = target.anchor.kind === 'cell'
    // TL alone freezes the original drawing or complete table. Neither is a text range.
    if (!selectionId?.trim() || digest({ ...freeze(editor), selectionId }) !== digest(target.anchor)) return false
    const rows = target.anchor.kind === 'text' ? parts(doc, from, to) : []
    validateToolSelection(q, rows)
    const image = target.anchor.kind === 'node'
      ? { ...target.anchor.image, block: doc.resolve(from).index() } : undefined
    if (image) inspectImage(editor, q, lease().originalImage)
    if (command === 'apply_ops' && (mode === 'ask' || (mode === 'dryRun') !== (args.dryRun === true)))
      return false
    const { runId } = q
    const tracking = lease().trackChanges
    const wire = JSON.stringify(q)
    const expires = Date.now() + 55000
    const isCurrent = () => {
      try {
        if (signal.aborted || Date.now() >= expires || readers.get(editor) !== lease ||
            toolPanels.get(editor) !== panel || editor.isDestroyed || editor.view.composing ||
            !editor.view.dom.isConnected || !editor.view.dom.getClientRects().length ||
            editor.state.doc !== doc || JSON.stringify(q) !== wire) return false
        const c = lease()
        if (image && (c.modifyUnlocked === false || c.editRestriction != null || c.trackChangesForced ||
            (command === 'apply_ops' && c.trackChanges))) return false
        return !!c.ref && sameVersion(c.ref, ref) && c.grantId === q.grantId && !c.loading &&
          c.trackChanges === tracking && c.model === q.model && c.recipient === q.recipient &&
          !c.locked && !c.readOnly && editor.isEditable &&
          selection.eq(editor.state.selection)
      } catch { return false }
    }
    if (!isCurrent()) { panel.dismiss('stale'); return false }
    return new Promise<boolean>(resolve => {
      let settled = false, confirming = false
      const cancel = () => finish('cancelled')
      const finish = (result: Parameters<ToolPanel['dismiss']>[0]) => {
        if (settled) return
        settled = true
        clearInterval(timer)
        signal.removeEventListener('abort', cancel)
        approvals.delete(editor)
        resolve(result === 'approved')
        if (toolPanels.get(editor) === panel) panel.dismiss(result)
      }
      const timer = window.setInterval(() => { if (!isCurrent()) finish('stale') }, 200)
      const preview: ToolPreview = {
        command, mode, runId, table, image, requestId: q.requestId, model: q.model, recipient: q.recipient,
        session: ref.sessionId!, docId: ref.docId, generation: ref.generation,
        revision: ref.revision, sideRevision: ref.sideRevision, from, to, direction,
        text: rows.map(row => row.text).join('\n'), parameters: JSON.stringify(args, null, 2),
        tracking, isCurrent, cancel,
        async confirm(event) {
          if (settled || confirming || !event.isTrusted || event.type !== 'click') return
          if (!isCurrent()) return finish('stale')
          confirming = true
          try {
            const reply = await window.desktop.docxWriting.approveTool(q)
            if (settled) return
            if (!isCurrent()) return finish('stale')
            finish(reply?.ok === true && reply.requestId === preview.requestId ? 'approved' : 'denied')
          } catch { finish('denied') }
        },
      }
      approvals.set(editor, preview)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        if (!panel.show(preview)) cancel()
      } catch { finish('denied') }
    })
  } catch { return false }
}

export function rollbackTurn(editor: Editor, replyId: string, undo: boolean) {
  return history(editor, {
    ...credentials(editor), action: undo ? 'undoRollback' : 'rollback', replyId,
  })
}
