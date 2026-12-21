// DW-001 v1. Only main issues grants. Renderer-supplied references are claims, not authority.
export const DOCX_WRITING_CHANNELS = {
  open: 'docs:writing:open',
  save: 'docs:writing:save',
  relocate: 'docs:writing:relocate',
  menu: 'docs:writing:menu',
  confirmClose: 'docs:writing:confirm-close',
  status: 'docs:writing:status',
  recovery: 'docs:writing:recovery',
  activate: 'docs:writing:activate',
  bindSession: 'docs:writing:bind-session',
  unlock: 'docs:writing:unlock',
  model: 'docs:writing:model',
  approveTool: 'docs:writing:approve-tool',
  receipt: 'docs:writing:receipt',
  authorize: 'docs:writing:authorize',
  generate: 'docs:writing:generate',
  cancel: 'docs:writing:cancel'
} as const

// User text can literally be "selection" (e.g. findReplace). Only explicit
// selection fields and targets require a live selection grant.
export function requestsWordSelection(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false
  return Object.entries(input).some(([key, value]) =>
    key === 'selection' ||
    ((key === 'scope' || key === 'target' || key === 'anchor') && value === 'selection') ||
    requestsWordSelection(value),
  )
}

export type DocRef = {
  docId: string
  workspaceId: string
  sessionId: string | null
  generation: number
  revision: number
  sideRevision: number
  diskHash: string | null
}
export type Anchor = {
  selectionId: string
  from: number
  to: number
  blockIds: string[]
  sliceHash: string
} & (
  | {
    kind: 'node'
    storyId: 'body'
    direction: 'forward'
    // Frozen drawing identity and current size only. Never a media reference.
    image: { objectId: string, widthEmu: number, heightEmu: number }
  }
  | { kind: 'text' | 'cell' | 'caret', storyId: string, direction: 'forward' | 'backward', image?: never }
)
export type WritingTurn = { ref: DocRef, grantId: string, anchor: Anchor }
export type DocRequest = { requestId: string, ref: DocRef, grantId: string }
export type ChangeRequest = DocRequest & {
  mode: 'edit' | 'ask' | 'suggest' | 'dryRun' | 'execute'
  command: string
  target: { kind: 'anchor', anchor: Anchor } |
          { kind: 'blocks', ids: string[] } | { kind: 'document' }
  args: Record<string, unknown>
  runId?: string
  sendGrantId?: string
}
export type WritingToolRequest = ChangeRequest & {
  approvalId: string
  model: string
  recipient: string
}
export type WritingReceipt = {
  type: 'result' | 'stopped' | 'completed' | 'failed'
  runId: string
  ref: DocRef
  requestId: string
  command: string
  mode: ChangeRequest['mode']
  code?: string
  // Structured results stay in the editor. The one-way main IPC never carries this field.
  result?: Record<string, unknown>
}
export type DecisionRequest = DocRequest & {
  proposalId: string, decision: 'accept' | 'reject', gestureId: string
}
export type HistoryRequest = DocRequest & {
  action: 'undo' | 'redo' | 'repeat' | 'rollback' | 'undoRollback'
  replyId?: string
}
export type ReviewRequest = DocRequest & {
  action: 'accept' | 'reject', selector: Record<string, unknown>
}
export type ChangeResult = {
  status: 'answered' | 'planned' | 'proposed' | 'applied' | 'rejected' | 'failed'
  ref: DocRef, changed: boolean, dirty: boolean, warnings: string[]
  code?: string, proposalId?: string, diff?: string, text?: string
  runId?: string, truncated?: boolean, historyId?: string
}
export type SaveOptions = {
  mode: 'save' | 'saveNew' | 'saveAs' | 'saveTo' | 'auto'
  requestId: string
  targetGrant?: string
  targetBase?: 'absent' | { fileId: string, hash: string }
  overwrite?: boolean
}
export type SaveRequest = DocRequest & SaveOptions & {
  expectedRevision: number, expectedSideRevision: number
  expectedDiskHash: string | null, defaultName: string, data: ArrayBuffer
}
export type RelocateRequest = DocRequest & { action: 'move' | 'rename', name?: string }
export type UnlockRequest = DocRequest & { kind: 'modify' | 'restriction', password: string }
export type UnlockResult = { ok: boolean, code?: string, readOnly?: boolean }
export const WRITING_MENU_COMMANDS = [
  'new', 'open', 'open-path', 'file-close', 'save', 'save-as',
  'file-new-from-template', 'file-move', 'file-rename',
  'file-always-read-only', 'file-reduce-size', 'file-properties', 'edit-select-data'
] as const
export type WritingMenuCommand = typeof WRITING_MENU_COMMANDS[number]
export type WritingMenuRequest = {
  section: 'file' | 'edit'
  doc: DocRequest | null
  dirty: boolean
  canSelectData: boolean
  readOnlyRecommended?: boolean
}
export type SavedCommit = {
  committedRevision: number, committedSideRevision: number
  diskHash: string, targetId: string, path: string, grantId: string
}
export type SaveResult =
  | { status: 'saved', ok: true, ref: DocRef, commit: SavedCommit, dirtyRemaining: false }
  | { status: 'incomplete', ok: false, ref: DocRef, commit: SavedCommit, dirtyRemaining: true }
  | { status: 'canceled' | 'conflict' | 'failed' | 'unknown', ok: false,
      ref: DocRef, code: string, dirtyRemaining: boolean, retryable: boolean }
export type OpenRequest = {
  requestId: string, workspaceId: string, sessionId: string | null
  mode: 'new' | 'pick' | 'path' | 'reopen' | 'template'
  path?: string, grantId?: string
  challengeId?: string, password?: string, cancelChallenge?: boolean
}
export type OpenResult =
  | { ok: true, ref: DocRef, grantId: string, path: string | null, name: string,
      data: ArrayBuffer, encrypted: boolean, recovered: boolean, readOnly: boolean }
  | { ok: false, code: string, challengeId?: string }
export type RecoveryRequest = DocRequest & {
  action: 'write' | 'check' | 'restore' | 'discard', data?: ArrayBuffer
}
export type RecoveryResult = {
  ok: boolean, code?: string, available?: boolean, conflict?: boolean, data?: ArrayBuffer, updatedAt?: number
}
export type ActivateRequest = DocRequest & {
  action: 'activate' | 'release' | 'validate' | 'view' | 'edit'
}
export type ActivateResult = { ok: boolean, code?: string, expiresAt?: number }
export type BindSessionRequest = DocRequest & { sessionId: string }
export type BindSessionResult =
  | { ok: true, ref: DocRef, grantId: string, expiresAt: number }
  | { ok: false, code: string }

// WR/TL keep PM anchors locally. write_document requires text === '' and sends only the instruction.
export type WritingModelInput = DocRequest & {
  mode: ChangeRequest['mode']
  command: string
  model: string
  recipient: string
  instruction: string
  text: string
}
export type WritingGenerateInput = WritingModelInput & { sendGrantId: string }
export type WritingReply<T extends object = object> =
  | ({ requestId: string, ok: true, code?: never } & T)
  | ({ requestId: string, ok: false, code: string } & { [K in keyof T]?: never })

export interface DocxWritingApi {
  bindSession(input: BindSessionRequest): Promise<BindSessionResult>
  approveTool(input: WritingToolRequest): Promise<WritingReply>
  unlock(input: UnlockRequest): Promise<UnlockResult>
  menu(input: WritingMenuRequest): Promise<{ ok: boolean, code?: string }>
  confirmClose(input: DocRequest): Promise<'save' | 'discard' | 'cancel'>
  model(input: DocRequest): Promise<WritingReply<{ model: string, recipient: string }>>
  authorize(input: WritingModelInput): Promise<WritingReply<{ sendGrantId: string }>>
  generate(input: WritingGenerateInput): Promise<WritingReply<{ text: string, truncated?: boolean }>>
  cancel(input: DocRequest): Promise<WritingReply>
  activate(input: ActivateRequest): Promise<ActivateResult>
  open(input: OpenRequest): Promise<OpenResult>
  save(input: SaveRequest): Promise<SaveResult>
  relocate(input: RelocateRequest): Promise<SaveResult>
  status(input: DocRequest): Promise<SaveResult>
  recovery(input: RecoveryRequest): Promise<RecoveryResult>
}
