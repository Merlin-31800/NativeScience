import type { ChatMessage, ChatAttachment } from '../../shared/types'
import type { LLMMessage } from '../agent/providers/LLMProvider'
import { imageDataUrlByteLength, loadImageInputs, MAX_TOTAL_IMAGE_BYTES } from '../host/imageAttachmentUtils'

export type JournalLifecycle = 'completed' | 'failed' | 'interrupted' | 'unverifiable'
export type JournalEndedAs = 'interrupted' | 'unverifiable'
export type ContextBoundaryReason = 'clear' | 'compact' | 'fork'

/** Journal format written by this build. Older files without a header are v1. */
export const JOURNAL_VERSION = 2
export const JOURNAL_VERSION_SUPPORTED = JOURNAL_VERSION
export const JOURNAL_READ_ONLY_CODE = 'journal_read_only'
export const JOURNAL_READ_ONLY_MESSAGE = 'Session was written by a newer Agent Host and is read-only here.'
export const INVALID_CONTEXT_BOUNDARY_CODE = 'INVALID_CONTEXT_BOUNDARY'
export const CONTEXT_BOUNDARY_REASONS: readonly ContextBoundaryReason[] = ['clear', 'compact', 'fork']
export const INTERRUPTED_MARKER = '[Interrupted: Agent Host stopped before this turn was committed.]'
export const UNVERIFIED_STATE_SUFFIX = ' (state unverified)'

export interface TurnStartOptions {
  runId: string
  userMessageId: string
  assistantMessageId: string
  timestamp: number
  remoteCommandId?: string
  remoteFingerprint?: string
  attachments?: ChatAttachment[]
  messageText?: string
}

export interface JournalSteer {
  messageId: string
  commandId?: string
  via: 'steer' | 'queue'
  answeredInTurn: boolean
}

export interface JournalTurn extends TurnStartOptions {
  parentId: string | null
  workspacePath?: string
  /** Keep the original userMessageId stable for retries of the initial submission. */
  latestSteerId?: string
  assistant?: ChatMessage
  checkpoint?: LLMMessage[]
  committed: boolean
  interrupted: boolean
  leafId?: string
  lifecycle: JournalLifecycle
  endedAs?: JournalEndedAs
  reason?: string
  contextBoundaryId?: string
  recovered?: boolean
  steers: JournalSteer[]
}

export interface JournalMetaEntry {
  type: 'journal-meta'
  journalVersion: number
  sessionId?: string
  createdAt: string
}

export interface ContextBoundaryEntry {
  type: 'context-boundary'
  sessionId: string
  boundaryId: string
  afterMessageId: string
  reason: ContextBoundaryReason
  timestamp: string
}

export interface ContextBoundaryInfo {
  boundaryId: string
  afterMessageId: string
  reason?: ContextBoundaryReason
  timestamp?: string
  sessionId?: string
}

export interface QueueOperationEntry {
  type: 'queue-operation'
  op: 'enqueue' | 'dequeue'
  sessionId?: string
  clientMessageId?: string
  payloadFingerprint?: string
  prompt?: string
  queuedAt?: number
  runId?: string
  timestamp?: string
  attachments?: ChatAttachment[]
  [key: string]: unknown
}

export interface QueuedPromptRecord {
  clientMessageId: string
  prompt: string
  payloadFingerprint: string
  queuedAt: number
  attachments?: ChatAttachment[]
  runId?: string
}

export interface TurnJournalParseResult {
  journalVersion: number
  meta?: JournalMetaEntry
  turns: Map<string, JournalTurn>
  boundaries: ContextBoundaryInfo[]
  queueOperations: QueueOperationEntry[]
}

function isLifecycle(value: unknown): value is JournalLifecycle {
  return value === 'completed' || value === 'failed' || value === 'interrupted' || value === 'unverifiable'
}

function isEndedAs(value: unknown): value is JournalEndedAs {
  return value === 'interrupted' || value === 'unverifiable'
}

function isContextBoundaryReason(value: unknown): value is ContextBoundaryReason {
  return value === 'clear' || value === 'compact' || value === 'fork'
}

/** Map a host turn reason to the journal lifecycle. Defaults preserve legacy completed/aborted semantics. */
export function lifecycleFromReason(reason: string, endedAs?: JournalEndedAs): JournalLifecycle {
  if (reason === 'completed') return 'completed'
  if (reason === 'aborted' || reason === 'cancelled') return endedAs === 'unverifiable' ? 'unverifiable' : 'interrupted'
  return endedAs === 'unverifiable' ? 'unverifiable' : 'failed'
}

/** Only the first contentful line may carry journal-meta; headers anywhere else are ignored. */
export function readJournalMeta(raw: string): JournalMetaEntry | undefined {
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line)
      if (entry && entry.type === 'journal-meta' && Number.isFinite(Number(entry.journalVersion)) && Number(entry.journalVersion) > 0) {
        return {
          type: 'journal-meta',
          journalVersion: Number(entry.journalVersion),
          ...(typeof entry.sessionId === 'string' ? { sessionId: entry.sessionId } : {}),
          createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : ''
        }
      }
    } catch {
      // A corrupt first line cannot be a version header; treat the file as legacy v1.
    }
    return undefined
  }
  return undefined
}

export function readJournalVersion(raw: string): number {
  return readJournalMeta(raw)?.journalVersion ?? 1
}

export function isJournalReadOnlyVersion(version: number): boolean {
  return version > JOURNAL_VERSION
}

export function journalReadOnlyError(): Error & { code: string } {
  return Object.assign(new Error(JOURNAL_READ_ONLY_MESSAGE), { code: JOURNAL_READ_ONLY_CODE })
}

/**
 * Pick the last context boundary anchored on the active leaf ancestry chain.
 * Boundaries whose anchor is not on the chain are ignored (fork/rollback invalidation).
 */
export function resolveContextBoundary(
  boundaries: readonly ContextBoundaryInfo[],
  ancestorIds: Iterable<string>
): ContextBoundaryInfo | undefined {
  const chain = ancestorIds instanceof Set ? ancestorIds : new Set(ancestorIds)
  for (let i = boundaries.length - 1; i >= 0; i--) {
    if (chain.has(boundaries[i].afterMessageId)) return boundaries[i]
  }
  return undefined
}

/** Derive the pending queue from append-only queue-operation entries (old Claude Code samples are ignored). */
export function pendingQueuedPrompts(raw: string): QueuedPromptRecord[] {
  return pendingQueuedPromptsFromOperations(parseTurnJournal(raw).queueOperations)
}

export function pendingQueuedPromptsFromOperations(operations: readonly QueueOperationEntry[]): QueuedPromptRecord[] {
  const pending = new Map<string, QueuedPromptRecord>()
  for (const entry of operations) {
    if (typeof entry.clientMessageId !== 'string' || !entry.clientMessageId) continue
    if (entry.op === 'enqueue') {
      if (!pending.has(entry.clientMessageId)) {
        const queuedAt = Number.isFinite(Number(entry.queuedAt)) ? Number(entry.queuedAt) : 0
        pending.set(entry.clientMessageId, {
          clientMessageId: entry.clientMessageId,
          prompt: typeof entry.prompt === 'string' ? entry.prompt : '',
          payloadFingerprint: typeof entry.payloadFingerprint === 'string' ? entry.payloadFingerprint : '',
          queuedAt,
          ...(Array.isArray(entry.attachments) && entry.attachments.length ? { attachments: entry.attachments } : {}),
          ...(typeof entry.runId === 'string' ? { runId: entry.runId } : {})
        })
      }
    } else if (entry.op === 'dequeue') {
      pending.delete(entry.clientMessageId)
    }
  }
  return [...pending.values()]
}

/** Ignore torn JSONL fragments. A checkpoint becomes usable only after its commit marker. */
export function parseTurnJournal(raw: string): TurnJournalParseResult {
  const turns = new Map<string, JournalTurn>()
  const turnsByAssistantId = new Map<string, JournalTurn>()
  const boundaries: ContextBoundaryInfo[] = []
  const queueOperations: QueueOperationEntry[] = []
  const parentByMessageId = new Map<string, string | null>()
  const boundaryCountAtStart = new Map<string, number>()
  const steerAccepted = new Map<string, Map<string, boolean>>()
  const steerCommandIds = new Map<string, Map<string, string | undefined>>()
  let meta: JournalMetaEntry | undefined
  let sawContent = false

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const firstContentLine = !sawContent
    sawContent = true
    try {
      const entry = JSON.parse(line)
      if (!entry || typeof entry !== 'object') continue
      if (entry.type === 'journal-meta') {
        if (firstContentLine && Number.isFinite(Number(entry.journalVersion)) && Number(entry.journalVersion) > 0) {
          meta = {
            type: 'journal-meta',
            journalVersion: Number(entry.journalVersion),
            ...(typeof entry.sessionId === 'string' ? { sessionId: entry.sessionId } : {}),
            createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : ''
          }
        }
        continue
      }
      if (entry.type === 'context-boundary') {
        if (typeof entry.boundaryId === 'string' && typeof entry.afterMessageId === 'string') {
          boundaries.push({
            boundaryId: entry.boundaryId,
            afterMessageId: entry.afterMessageId,
            ...(isContextBoundaryReason(entry.reason) ? { reason: entry.reason } : {}),
            ...(typeof entry.timestamp === 'string' ? { timestamp: entry.timestamp } : {}),
            ...(typeof entry.sessionId === 'string' ? { sessionId: entry.sessionId } : {})
          })
        }
        continue
      }
      if (entry.type === 'queue-operation') {
        // Old Claude Code queue samples only carry `operation`/`content`; keep them as no-op pass-through.
        if ((entry.op === 'enqueue' || entry.op === 'dequeue') && typeof entry.clientMessageId === 'string') {
          queueOperations.push({ ...entry, type: 'queue-operation', op: entry.op } as QueueOperationEntry)
        }
        continue
      }
      if (entry.type === 'turn-start' && typeof entry.runId === 'string' &&
          typeof entry.userMessageId === 'string' && typeof entry.assistantMessageId === 'string' && Number.isFinite(entry.timestamp)) {
        if (!turns.has(entry.runId)) {
          const turn: JournalTurn = {
            runId: entry.runId,
            userMessageId: entry.userMessageId,
            assistantMessageId: entry.assistantMessageId,
            timestamp: entry.timestamp,
            remoteCommandId: entry.remoteCommandId,
            remoteFingerprint: entry.remoteFingerprint,
            attachments: Array.isArray(entry.attachments) ? entry.attachments : undefined,
            ...(typeof entry.messageText === 'string' ? { messageText: entry.messageText } : {}),
            workspacePath: entry.cwd,
            parentId: entry.parentId ?? null,
            committed: false,
            interrupted: false,
            // Read-side honesty for a turn with no terminal marker: still running or crash-abandoned.
            lifecycle: 'interrupted',
            endedAs: 'unverifiable',
            steers: []
          }
          turns.set(entry.runId, turn)
          turnsByAssistantId.set(turn.assistantMessageId, turn)
          parentByMessageId.set(turn.userMessageId, entry.parentId ?? null)
          boundaryCountAtStart.set(entry.runId, boundaries.length)
        }
        continue
      }
      if (entry.type === 'user' && entry.steerRunId) {
        const turn = turns.get(entry.steerRunId)
        if (turn && typeof entry.uuid === 'string') {
          parentByMessageId.set(entry.uuid, typeof entry.parentUuid === 'string' ? entry.parentUuid : null)
          const expectedParent = turn.latestSteerId ?? turn.userMessageId
          const accepted = !turn.committed && !turn.interrupted && entry.parentUuid === expectedParent
          if (accepted) turn.latestSteerId = entry.uuid
          let acceptedMap = steerAccepted.get(turn.runId)
          if (!acceptedMap) { acceptedMap = new Map(); steerAccepted.set(turn.runId, acceptedMap) }
          acceptedMap.set(entry.uuid, acceptedMap.get(entry.uuid) === true || accepted)
          let commandMap = steerCommandIds.get(turn.runId)
          if (!commandMap) { commandMap = new Map(); steerCommandIds.set(turn.runId, commandMap) }
          commandMap.set(entry.uuid, entry.uuid.startsWith('steer_') ? entry.uuid.slice('steer_'.length) : undefined)
        }
        continue
      }
      if (entry.type === 'user' || entry.type === 'assistant') {
        if (typeof entry.uuid === 'string') {
          parentByMessageId.set(entry.uuid, typeof entry.parentUuid === 'string' ? entry.parentUuid : null)
        }
      }
      // A crash can leave the complete final assistant ahead of a missing commit marker.
      // Keep that newer text for recovery, while its checkpoint remains uncommitted.
      if (entry.type === 'assistant' && typeof entry.message?.content === 'string') {
        const turn = turnsByAssistantId.get(entry.uuid)
        if (turn && !turn.committed && !turn.interrupted) {
          const timestamp = Date.parse(entry.timestamp)
          turn.assistant = { ...entry.message, id: turn.assistantMessageId, parentId: turn.latestSteerId ?? turn.userMessageId,
            role: 'assistant', timestamp: Number.isFinite(timestamp) ? timestamp : turn.timestamp, isStreaming: false }
        }
        continue
      }
      const turn = turns.get(entry.runId)
      if (!turn) continue
      if (entry.type === 'turn-snapshot' && !turn.committed && !turn.interrupted && entry.assistant?.id === turn.assistantMessageId) {
        turn.assistant = entry.assistant
      } else if (entry.type === 'model-checkpoint' && entry.version === 1 && !turn.committed && Array.isArray(entry.messages) && entry.leafUuid === turn.assistantMessageId) {
        turn.checkpoint = entry.messages
      } else if (entry.type === 'turn-commit' && entry.leafUuid === turn.assistantMessageId && !turn.interrupted) {
        if (!turn.committed) {
          turn.committed = true
          turn.leafId = entry.leafUuid
          const lifecycle = isLifecycle(entry.lifecycle) ? entry.lifecycle : 'completed'
          turn.lifecycle = lifecycle
          const endedAs = isEndedAs(entry.endedAs)
            ? entry.endedAs
            : lifecycle === 'interrupted' ? 'interrupted' : lifecycle === 'unverifiable' ? 'unverifiable' : undefined
          if (endedAs) turn.endedAs = endedAs
          else delete turn.endedAs
          if (typeof entry.reason === 'string') turn.reason = entry.reason
          parentByMessageId.set(turn.assistantMessageId, turn.latestSteerId ?? turn.userMessageId)
        }
      } else if (entry.type === 'turn-interrupted' && !turn.committed) {
        if (!turn.interrupted) {
          turn.interrupted = true
          turn.leafId = entry.leafUuid
          const endedAs: JournalEndedAs = entry.endedAs === 'unverifiable' ? 'unverifiable' : 'interrupted'
          turn.endedAs = endedAs
          turn.lifecycle = endedAs === 'unverifiable' ? 'unverifiable' : 'interrupted'
          if (entry.recovered === true) turn.recovered = true
          if (typeof entry.reason === 'string') turn.reason = entry.reason
          parentByMessageId.set(turn.assistantMessageId, turn.latestSteerId ?? turn.userMessageId)
        }
      }
    } catch {
      // A later append is separated by a newline, so a torn fragment cannot poison later entries.
    }
  }

  for (const turn of turns.values()) {
    const anchor = parentByMessageId.has(turn.assistantMessageId)
      ? turn.assistantMessageId
      : (turn.latestSteerId ?? turn.userMessageId)
    const ancestry = new Set<string>()
    let cursor: string | null | undefined = anchor
    while (typeof cursor === 'string' && !ancestry.has(cursor)) {
      ancestry.add(cursor)
      cursor = parentByMessageId.get(cursor) ?? null
    }
    const startCount = boundaryCountAtStart.get(turn.runId) ?? boundaries.length
    const governing = boundaries.slice(0, startCount)
    const boundary = resolveContextBoundary(governing, ancestry)
    if (boundary) turn.contextBoundaryId = boundary.boundaryId

    const acceptedMap = steerAccepted.get(turn.runId)
    const commandMap = steerCommandIds.get(turn.runId)
    const seen = new Set<string>()
    if (acceptedMap && commandMap) {
      for (const [messageId, accepted] of acceptedMap) {
        seen.add(messageId)
        const commandId = commandMap.get(messageId)
        turn.steers.push({
          messageId,
          ...(commandId ? { commandId } : {}),
          via: 'steer',
          answeredInTurn: accepted && turn.committed
        })
      }
    }
    for (const entry of queueOperations) {
      if (entry.op !== 'enqueue' || entry.runId !== turn.runId || typeof entry.clientMessageId !== 'string') continue
      if (seen.has(entry.clientMessageId)) continue
      seen.add(entry.clientMessageId)
      turn.steers.push({
        messageId: entry.clientMessageId,
        commandId: entry.clientMessageId,
        via: 'queue',
        answeredInTurn: turn.committed
      })
    }
  }

  return { journalVersion: meta?.journalVersion ?? 1, meta, turns, boundaries, queueOperations }
}

export function readTurnJournal(raw: string): Map<string, JournalTurn> {
  return parseTurnJournal(raw).turns
}

export function sealInterruptedMessage(
  message: ChatMessage | undefined,
  turn: JournalTurn,
  endedAs: JournalEndedAs = 'interrupted'
): ChatMessage {
  const unverifiable = endedAs === 'unverifiable'
  const marker = unverifiable ? INTERRUPTED_MARKER + UNVERIFIED_STATE_SUFFIX : INTERRUPTED_MARKER
  const errorCode = unverifiable ? 'UNVERIFIABLE' : 'INTERRUPTED'
  const content = message?.content ? `${message.content}\n\n${marker}` : marker
  return {
    ...message,
    id: turn.assistantMessageId,
    parentId: turn.latestSteerId ?? turn.userMessageId,
    role: 'assistant',
    content,
    timestamp: message?.timestamp ?? turn.timestamp,
    isStreaming: false,
    errorCode,
    blocks: [
      ...(message?.blocks ?? []).map((block) => block.type === 'tool' && block.status === 'running'
        ? { ...block, status: 'error' as const }
        : block),
      { type: 'text', id: `${turn.assistantMessageId}_interrupted`, content: marker }
    ]
  }
}

/** Legacy or interrupted turns are represented without re-executing recorded tool calls. */
export async function transcriptToModelMessages(
  messages: ChatMessage[],
  options: { workspaceRoot?: string; allowExternalPaths?: boolean } = {}
): Promise<LLMMessage[]> {
  const result: LLMMessage[] = []
  let totalHistoryImageBytes = 0
  for (const message of messages) {
    if (message.role === 'system') continue
    const paired = message.role === 'assistant' && !message.isStreaming
      ? (message.toolCalls ?? []).filter((call) => message.toolResults?.some((toolResult) => toolResult.toolCallId === call.id))
      : []
    if (paired.length) {
      result.push({ role: 'assistant', tool_calls: paired.map((call) => ({
        id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) }
      })) })
      for (const call of paired) {
        const toolResult = message.toolResults!.find((candidate) => candidate.toolCallId === call.id)!
        result.push({
          role: 'tool',
          name: call.name,
          tool_call_id: call.id,
          content: toolResult.output ?? toolResult.error ?? '',
          ...(toolResult.content?.length ? { toolContent: toolResult.content } : {})
        })
      }
    }
    let images: LLMMessage['images'] = []
    if (message.role === 'user' && message.attachments?.length) {
      const loaded = await loadImageInputs(message.attachments, options.workspaceRoot ?? '', options.allowExternalPaths === true, MAX_TOTAL_IMAGE_BYTES - totalHistoryImageBytes)
      if (loaded.length) {
        images = loaded
        totalHistoryImageBytes += loaded.reduce((sum, image) => sum + imageDataUrlByteLength(image.dataUrl), 0)
      }
    }
    result.push({ role: message.role, content: message.content || (message.toolCalls?.length
      ? `[Recorded tool activity: ${message.toolCalls.map((call) => call.name).join(', ')}]` : ''),
      ...(images?.length ? { images } : {})
    })
  }
  return result
}