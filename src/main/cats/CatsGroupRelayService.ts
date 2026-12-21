import { createHash } from 'node:crypto'
import {
  neutralizeUpstreamMentions,
  resolveGroupRepliers,
  resolveInlineMentionIds,
  stripReplyQuotePrefix,
  truncateGroupBody,
} from '../../shared/catsMentions'
import {
  buildGroupVisitPrompt,
  parseReplyQuotedAnnotation,
  serializeRoomHistory,
} from '../../shared/catsQuotedFence'
import { buildGroupContextWindow, type GroupContextMessage } from './groupContextWindow'
import {
  HostMetaError,
  type CatsHostMetaStore,
  type GroupTurnStepRecord,
  type PendingGroupOperation,
  type RecoverGroupStateReport,
} from './CatsHostMetaStore'
import {
  classifyOperationId,
  generateOperationId,
  nextOperationIdTimestamp,
  type FollowUps,
  type GroupRelayMode,
  type GroupRelayPrefs,
  type GroupTurnMemberSnapshot,
  type GroupTurnRecord,
  type ReplyMode,
  type SetGroupRelayPrefsInput,
  type StartGroupTurnInput,
  type StartMentionsTurnInput,
} from '../../shared/catsRelay'

/**
 * Batch F3: relay-local extension so callers can pass a durable idempotency
 * operationId without touching the shared catsRelay contract.
 */
export interface StartGroupTurnWithOperationInput extends StartGroupTurnInput {
  operationId?: string
}
export interface StartMentionsTurnWithOperationInput extends StartMentionsTurnInput {
  operationId?: string
}

const MAX_RELAY_STEPS = 8
const MAX_MENTIONS_SAFETY_CAP = 32
/** Hard safety cap for chained bot-to-bot @mentions inside one GroupTurn. */
const MAX_CHAIN_DEPTH = 8
/** External operationId cap: keeps composite `<turnId>:<step>:<catId>` keys within DB ID limits. */
export const MAX_GROUP_TURN_OPERATION_ID_LENGTH = 128
/** Per-Cat visit cap inside one GroupTurn so rework loops stay bounded. */
export const MAX_PER_CAT_VISITS = 2
/**
 * Default per-step idle timeout: the max gap between observable run progress
 * before a step is considered stalled (default 180_000 ms).
 */
export const DEFAULT_STEP_IDLE_TIMEOUT_MS = 180_000
/**
 * Default per-step hard cap regardless of progress (default 600_000 ms). Keeps
 * a forever-streaming run from occupying a relay step indefinitely.
 */
export const DEFAULT_STEP_HARD_TIMEOUT_MS = 600_000
/** Legacy per-step timeout alias kept for constructor compatibility. */
const DEFAULT_STEP_TIMEOUT_MS = DEFAULT_STEP_IDLE_TIMEOUT_MS
/** Hard anti-zombie cap for a whole GroupTurn (unless caller passes explicit deadlineMs). */
const DEFAULT_MAX_TURN_DURATION_MS = 30 * 60_000
// First poll happens immediately; subsequent polls back off 10ms → 20ms → 40ms → 80ms cap
// (instead of sleeping before the first poll and waiting 25ms even for fast replies).
// Batch P7 P2-5: single-step waits longer than 5s relax the cap to 200ms so long
// DeepSeek runs do not hammer IPC/CPU; an explicit maxPollIntervalMs is still respected.
const DEFAULT_POLL_INTERVAL_MS = 10
const DEFAULT_MAX_POLL_INTERVAL_MS = 80
const LONG_TASK_POLL_THRESHOLD_MS = 5_000
const LONG_TASK_MAX_POLL_INTERVAL_MS = 200
const POLL_BACKOFF_FACTOR = 2

const TERMINAL_RUN_STATUSES = new Set([
  'completed',
  'failed',
  'interrupted',
  'cancelled',
  'canceled',
  'cancel_requested',
  'succeeded',
  'success',
  'error',
  'done',
])

export interface CatsApiClientRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  body?: unknown
  headers?: Record<string, string>
}

export interface CatsApiClientResponse<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: { code: string; message: string }
}

export interface CatsApiClient {
  request<T = unknown>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>>
}

interface CatsListPayload {
  items?: Array<{
    cat_id: string
    display_name?: string
    state?: string
  }>
}

interface GroupDetailPayload {
  group?: {
    group_id: string
    state?: string
  }
  members?: Array<{
    cat_id: string
    state?: string
  }>
  /** Batch REL-2: room history echoed by GET /api/cats/groups/:id when available. */
  messages?: GroupContextMessage[]
}

interface TokenUsagePayload {
  total_tokens?: number
  input_tokens?: number
  output_tokens?: number
  prompt_tokens?: number
  completion_tokens?: number
  /** AgentHost RunTraceStore normalizes provider usage into input/output/cacheRead/cacheWrite. */
  input?: number
  output?: number
}

interface HostTraceEntryPayload {
  run_id?: string
  usage?: TokenUsagePayload
}

interface HostTracesPayload {
  traces?: Record<string, HostTraceEntryPayload> | HostTraceEntryPayload[]
}

interface ChatMessagePayload {
  message_id?: string
  role?: string
  run_id?: string | null
  status?: string
  content?: string
  usage?: TokenUsagePayload
  updated_at?: string
  created_at?: string
}

interface ChatRunPayload {
  run_id?: string
  status?: string
  error_message?: string | null
  usage?: TokenUsagePayload
  updated_at?: string
}

interface SendChatPayload {
  assistant_message?: ChatMessagePayload
  run?: ChatRunPayload
  usage?: TokenUsagePayload
}

interface ChatHistoryPayload {
  messages?: ChatMessagePayload[]
  active_run?: ChatRunPayload | null
  updated_at?: string
}

interface ActiveStepControl {
  catId: string
  runId?: string
  abortController: AbortController
  /** CATS-008: at-most-one best-effort cancel request per active step. */
  cancelSent?: boolean
}

interface StepTimeoutState {
  idleDeadlineAt: number
  hardDeadlineAt: number
  hardTurnDeadlineAt: number
  idleTimeoutMs: number
}

/** P0C §4.5: context_json persisted in group_pending; judgePending requires `messageText`. */
interface PendingTurnContext {
  messageText: string
  senderCatId?: string
  isHumanTrigger?: boolean
  relayMode?: GroupRelayMode
  followUps?: FollowUps
  roomMessages?: GroupContextMessage[]
}

interface ParsedSteerMessage {
  messageId: string
  text: string
}

/** §4.5 strict operationId mode (canonical `<ms>-<hex32>` only). */
function isStrictOperationIdMode(): boolean {
  return process.env.CATS_RELAY_STRICT_OPERATION_ID === '1'
}

/**
 * R-05 escape hatch: `CATS_RELAY_AMBIGUOUS_POST=legacy_release` restores the pre-P4
 * release-claim-and-fail behaviour. Default is ambiguous (never release, mark
 * indeterminate + interrupted with `group_delivery_unverifiable`).
 */
function isLegacyAmbiguousPostRelease(): boolean {
  return process.env.CATS_RELAY_AMBIGUOUS_POST === 'legacy_release'
}

/**
 * §4.13 R-05 / R-18: 4xx validation/permission/membership rejections are proven-definitive
 * (upstream validates before the write transaction), so the claim may be released and the
 * step/turn marked failed. 408/429/5xx/network-throw/missing-status are ambiguous.
 */
function isDefinitivePostReject(status: number | undefined): boolean {
  if (typeof status !== 'number' || !Number.isFinite(status)) return false
  return status >= 400 && status < 500 && status !== 408 && status !== 429
}

function parseSteerMessagesJson(raw: string | null | undefined): ParsedSteerMessage[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: ParsedSteerMessage[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const messageId =
        typeof record.messageId === 'string'
          ? record.messageId
          : typeof record.message_id === 'string'
            ? record.message_id
            : ''
      const text =
        typeof record.text === 'string'
          ? record.text
          : typeof record.body === 'string'
            ? record.body
            : ''
      if (!messageId && !text) continue
      out.push({ messageId, text })
    }
    return out
  } catch {
    return []
  }
}

/**
 * P4_RELAY G1-b: read the durable consumed-steer set from `answered_in_turn_json`
 * (P0C shape `[{messageId, via}]`, tolerating legacy plain-string ids). Corrupt or
 * missing cells yield an empty set — read-only audit, never throws.
 */
function parseAnsweredMessageIdsJson(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry) {
        out.push(entry)
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const messageId = (entry as Record<string, unknown>).messageId
        if (typeof messageId === 'string' && messageId) out.push(messageId)
      }
    }
    return out
  } catch {
    return []
  }
}

function mapLegacyModeToReplyMode(mode: GroupRelayMode): ReplyMode {
  return mode === 'all_bots' ? { kind: 'all' } : { kind: 'mentions' }
}

function isTerminalRunStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return TERMINAL_RUN_STATUSES.has(status.toLowerCase())
}

function nonNegativeFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Prefer real provider/run token usage over the character estimate.
 *
 * Accepted shapes:
 * - OpenAI/DeepSeek style: `total_tokens`, or `input_tokens|prompt_tokens` + `output_tokens|completion_tokens`.
 * - AgentHost trace style (`/api/cats/:catId/host-traces` using `run_traces.usage_json`):
 *   `input` + `output` (sidecar-normalized keys alongside `cacheRead`/`cacheWrite`/`requests`).
 *
 * Batch P7 note on the P6 discrepancy: the Cats v12 `/chat` and `/chat/messages` API
 * responses have no `usage` column, so in P6 this function always fell through to the
 * estimate below (`group_turns.tokens_used = 5,596`), while AgentHost `run_traces` recorded
 * the real provider usage across all runs (`1,843,456 input + 106,102 output` across 23
 * runs / 96 requests, including Cat Mail and handoff-triggered runs). The estimation formula is:
 *
 *   fallback = Math.max(100, Math.ceil((promptText.length + replyText.length) / 4))
 *
 * It only counts JS string characters of the relay prompt and final reply, ignoring system
 * prompts, full group context, tool schemas/tool calls, thinking, retries, and other runs, so
 * it must be treated as a rough lower bound and never as a billable token count.
 */
function extractExplicitStepTokens(candidates: Array<TokenUsagePayload | undefined>): number | null {
  for (const usage of candidates) {
    if (!usage || typeof usage !== 'object') continue
    const total = nonNegativeFiniteNumber(usage.total_tokens)
    if (total !== null) {
      return Math.ceil(total)
    }
    const inTok =
      nonNegativeFiniteNumber(usage.input_tokens) ??
      nonNegativeFiniteNumber(usage.prompt_tokens) ??
      nonNegativeFiniteNumber(usage.input)
    const outTok =
      nonNegativeFiniteNumber(usage.output_tokens) ??
      nonNegativeFiniteNumber(usage.completion_tokens) ??
      nonNegativeFiniteNumber(usage.output)
    if (inTok !== null || outTok !== null) {
      return Math.ceil((inTok ?? 0) + (outTok ?? 0))
    }
  }
  return null
}

function estimateStepTokens(promptText: string, replyText: string): number {
  return Math.max(100, Math.ceil((promptText.length + replyText.length) / 4))
}

export { stripReplyQuotePrefix }

/**
 * Resolve `@cat_id` and `@display_name` mentions in `messageText` against active members.
 * Preserves first-mention order, deduplicates by `cat_id`, and caps at `maxSteps`.
 */
export function resolveMentionsFromText(
  messageText: string,
  members: GroupTurnMemberSnapshot[],
  maxSteps: number
): string[] {
  return resolveInlineMentionIds(
    messageText,
    members.map(member => ({ catId: member.cat_id, displayName: member.display_name })),
    maxSteps
  )
}

/**
 * Resolve relay targets for `mentions_only` from BOTH the explicit composer mentions
 * (`input.mentions`, accepting `cat_id` / `display_name` with optional leading `@`)
 * and inline `@` mentions in `messageText`.
 *
 * Order: explicit mentions first (matching the Cats backend's `_normalise_mentions`,
 * which also consumes the `mentions` argument before body mentions), then inline text
 * mentions. Duplicates are removed keeping first-seen order, `senderCatId` is excluded
 * for non-human triggers (a bot may not relay to itself), and the result is capped at
 * `maxSteps` AFTER exclusion so a self-mention never consumes a relay slot. Human
 * triggers (`options.isHumanTrigger === true`) do NOT exclude `senderCatId`, because
 * the composer's pseudo-sender is only a display/send attribution and a human may
 * explicitly @mention any member regardless of member join order.
 */
export interface ResolveMentionTargetsOptions {
  isHumanTrigger?: boolean
}

export function resolveMentionTargets(
  explicitMentions: readonly string[] | undefined,
  messageText: string,
  members: GroupTurnMemberSnapshot[],
  maxSteps: number,
  senderCatId?: string,
  options?: ResolveMentionTargetsOptions
): string[] {
  if (maxSteps <= 0 || members.length === 0) return []

  const excludeSender = options?.isHumanTrigger !== true
  const senderLower =
    excludeSender && typeof senderCatId === 'string' ? senderCatId.trim().toLowerCase() : ''
  const byCatId = new Map<string, string>()
  const byDisplayName = new Map<string, string>()
  for (const member of members) {
    if (!member.cat_id) continue
    byCatId.set(member.cat_id.toLowerCase(), member.cat_id)
    const displayName = typeof member.display_name === 'string' ? member.display_name.trim().toLowerCase() : ''
    if (displayName && !byDisplayName.has(displayName)) {
      byDisplayName.set(displayName, member.cat_id)
    }
  }

  const seen = new Set<string>()
  const resolved: string[] = []
  const add = (catId: string): boolean => {
    if (!catId) return false
    if (senderLower && catId.toLowerCase() === senderLower) return false
    if (seen.has(catId)) return false
    seen.add(catId)
    resolved.push(catId)
    return resolved.length >= maxSteps
  }

  if (Array.isArray(explicitMentions)) {
    for (const raw of explicitMentions) {
      if (typeof raw !== 'string') continue
      const token = raw.trim().replace(/^@+/, '').trim().toLowerCase()
      if (!token) continue
      const catId = byCatId.get(token) ?? byDisplayName.get(token)
      if (catId && add(catId)) return resolved
    }
  }

  if (resolved.length >= maxSteps) return resolved

  // Ask the inline resolver for one extra slot when the sender may appear in text,
  // so filtering the sender cannot starve the final target list below maxSteps.
  const textLimit = maxSteps + (senderLower ? 1 : 0)
  const inlineTargets = resolveMentionsFromText(messageText, members, textLimit)
  for (const catId of inlineTargets) {
    if (resolved.length >= maxSteps) break
    add(catId)
  }

  return resolved
}

/**
 * Body written back to the upstream group timeline for a relay reply.
 * Upstream `groups.post_message` auto-creates a `group_mention` run (an independent
 * read_only model session that can 409 / double-bill against the relay's own session)
 * whenever the body contains an exact `@<active member cat_id>` token, and rejects
 * bodies over 64KiB with HTTP 422. Relay is the sole group-chat decision maker, so the
 * posted copy is defused + clamped while the raw `replyText` stays untouched for local
 * transcript/context and chain-mention parsing.
 */
export function prepareGroupReplyBodyForUpstream(
  replyText: string,
  memberCatIds: readonly string[]
): string {
  return truncateGroupBody(neutralizeUpstreamMentions(replyText, memberCatIds))
}

export class CatsGroupRelayService {
  private readonly metaStore: CatsHostMetaStore
  private readonly apiClient: CatsApiClient
  private readonly pollIntervalMs: number
  private readonly maxPollIntervalMs: number
  private readonly hasExplicitMaxPollIntervalMs: boolean
  private readonly defaultStepIdleTimeoutMs: number
  private readonly defaultStepHardTimeoutMs: number
  private readonly maxTurnDurationMs: number
  private readonly onTurnUpdated?: (turn: GroupTurnRecord) => void
  private readonly catLeases = new Map<string, Promise<void>>()
  private readonly runningTurns = new Map<string, Promise<void>>()
  private readonly activeSteps = new Map<string, ActiveStepControl>()
  private disposed = false
  /** §2.5 monotonic clock guard for generated operationIds. */
  private lastOperationIdMs: number | null = null

  constructor(options: {
    metaStore: CatsHostMetaStore
    apiClient: CatsApiClient
    pollIntervalMs?: number
    maxPollIntervalMs?: number
    /** Per-step idle timeout refreshed by observable run progress (default 180_000 ms). */
    idleTimeoutMs?: number
    /** Alias for `idleTimeoutMs`. */
    stepIdleTimeoutMs?: number
    /** Per-step absolute hard cap regardless of progress (default 600_000 ms). */
    hardTimeoutMs?: number
    /** Alias for `hardTimeoutMs`. */
    stepHardTimeoutMs?: number
    /**
     * Legacy per-step timeout kept for old tests/callers. When explicitly passed
     * it acts as the baseline for both `idleTimeoutMs` and `hardTimeoutMs`.
     */
    stepTimeoutMs?: number
    /** Whole-turn anti-zombie hard cap (default 30 min). */
    maxTurnDurationMs?: number
    /** @deprecated legacy alias used as fallback for `stepTimeoutMs`. */
    defaultDeadlineMs?: number
    /** Push callback invoked on every GroupTurn state transition. */
    onTurnUpdated?: (turn: GroupTurnRecord) => void
  }) {
    this.metaStore = options.metaStore
    this.apiClient = options.apiClient
    this.onTurnUpdated = options.onTurnUpdated
    const initialPollMs =
      typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS
    const hasExplicitMaxPollIntervalMs =
      typeof options.maxPollIntervalMs === 'number' &&
      Number.isFinite(options.maxPollIntervalMs) &&
      options.maxPollIntervalMs > 0
    const configuredMax = hasExplicitMaxPollIntervalMs
      ? (options.maxPollIntervalMs as number)
      : DEFAULT_MAX_POLL_INTERVAL_MS
    this.hasExplicitMaxPollIntervalMs = hasExplicitMaxPollIntervalMs
    this.pollIntervalMs = initialPollMs
    this.maxPollIntervalMs = Math.max(initialPollMs, configuredMax)
    const rawStepTimeout = options.stepTimeoutMs ?? options.defaultDeadlineMs
    const rawIdleTimeout =
      options.idleTimeoutMs ??
      options.stepIdleTimeoutMs ??
      rawStepTimeout ??
      DEFAULT_STEP_TIMEOUT_MS
    const rawHardTimeout =
      options.hardTimeoutMs ??
      options.stepHardTimeoutMs ??
      rawStepTimeout ??
      DEFAULT_STEP_HARD_TIMEOUT_MS
    const parsedIdleTimeout =
      typeof rawIdleTimeout === 'number' && Number.isFinite(rawIdleTimeout) && rawIdleTimeout > 0
        ? rawIdleTimeout
        : DEFAULT_STEP_IDLE_TIMEOUT_MS
    const parsedHardTimeout =
      typeof rawHardTimeout === 'number' && Number.isFinite(rawHardTimeout) && rawHardTimeout > 0
        ? rawHardTimeout
        : DEFAULT_STEP_HARD_TIMEOUT_MS
    this.defaultStepIdleTimeoutMs = parsedIdleTimeout
    this.defaultStepHardTimeoutMs = parsedHardTimeout
    this.maxTurnDurationMs =
      typeof options.maxTurnDurationMs === 'number' && Number.isFinite(options.maxTurnDurationMs) && options.maxTurnDurationMs > 0
        ? options.maxTurnDurationMs
        : DEFAULT_MAX_TURN_DURATION_MS
  }

  getPrefs(groupId: string): GroupRelayPrefs {
    return this.metaStore.getGroupRelayPrefs(groupId)
  }

  private emitTurnUpdated(turn: GroupTurnRecord | null | undefined): void {
    if (!turn || !this.onTurnUpdated) return
    try {
      this.onTurnUpdated(turn)
    } catch {
      // Push callback failures must never break relay state transitions.
    }
  }

  private finishGroupTurnAndNotify(
    turnId: string,
    status: GroupTurnRecord['status'],
    error: string | null = null,
    expectedCancelEpoch?: number,
    tokensUsed?: number
  ): GroupTurnRecord | null {
    // §4.5: terminal turn writes go through finishGroupTurnRecorded so the pending row
    // and reply-order transaction are updated atomically.
    this.metaStore.finishGroupTurnRecorded(turnId, status, error, {
      expectedCancelEpoch,
      tokensUsed,
    })
    const updated = this.metaStore.getGroupTurn(turnId)
    this.emitTurnUpdated(updated)
    return updated
  }

  private updateGroupTurnStepAndNotify(
    turnId: string,
    expectedCancelEpoch: number,
    currentStep: number,
    status?: GroupTurnRecord['status'],
    tokensUsed?: number
  ): GroupTurnRecord | null {
    const updated = this.metaStore.updateGroupTurnStep(
      turnId,
      expectedCancelEpoch,
      currentStep,
      status,
      tokensUsed
    )
    this.emitTurnUpdated(updated)
    return updated
  }

  setPrefs(input: SetGroupRelayPrefsInput): GroupRelayPrefs {
    return this.metaStore.setGroupRelayPrefs(input)
  }

  listTurns(groupId: string, limit?: number): GroupTurnRecord[] {
    return this.metaStore.listGroupTurns(groupId, limit)
  }

  getTurn(turnId: string): GroupTurnRecord | null {
    return this.metaStore.getGroupTurn(turnId)
  }

  /** Read-only durable step journal for a turn (F3; no UI/preload changes). */
  getTurnSteps(turnId: string): GroupTurnStepRecord[] {
    return this.metaStore.listTurnSteps(turnId)
  }

  async waitForTurn(turnId: string): Promise<GroupTurnRecord | null> {
    const running = this.runningTurns.get(turnId)
    if (running) {
      await running
    }
    return this.metaStore.getGroupTurn(turnId)
  }

  async startMentionsTurn(input: StartMentionsTurnWithOperationInput): Promise<GroupTurnRecord> {
    if (input.relayMode === 'off') {
      throw this.relayOffError('relay_mode off cannot start a mentions turn')
    }
    return this.startGroupTurn({
      ...input,
      relayMode: input.relayMode ?? 'mentions_only',
    })
  }

  private relayOffError(message: string): Error {
    const err = new Error(message) as Error & { code?: string }
    err.code = 'relay_mode_off'
    return err
  }

  async startGroupTurn(input: StartGroupTurnWithOperationInput): Promise<GroupTurnRecord> {
    if (this.disposed) {
      throw new Error('CatsGroupRelayService has been disposed')
    }
    const groupId = input.groupId?.trim()
    const triggerMessageId = input.triggerMessageId?.trim()
    const messageText = typeof input.messageText === 'string' ? input.messageText : ''
    if (!groupId) throw new Error('groupId is required')
    if (!triggerMessageId) throw new Error('triggerMessageId is required')

    // §4.4/§4.5 operationId classification + strict mode + monotonic generation.
    const rawOperationId = (input as { operationId?: unknown }).operationId
    let operationId: string
    let operationKind: 'orca' | 'legacy'
    if (rawOperationId === undefined) {
      this.lastOperationIdMs = nextOperationIdTimestamp(Date.now(), this.lastOperationIdMs)
      operationId = generateOperationId(this.lastOperationIdMs)
      operationKind = 'orca'
    } else {
      const classified = classifyOperationId(rawOperationId, { strict: isStrictOperationIdMode() })
      if (!classified.ok) {
        throw new HostMetaError(
          'group_operation_id_invalid',
          { operationId: typeof rawOperationId === 'string' ? rawOperationId.slice(0, 200) : rawOperationId },
          'group_operation_id_invalid: operationId must be <=128 printable ASCII chars (canonical <ms>-<hex32> in strict mode)'
        )
      }
      operationId = classified.value
      operationKind = classified.kind
    }

    this.metaStore.assertWritable()

    // §4.5 idempotency fast-path with cross-group conflict detection.
    const existingByOperation = this.metaStore.findTurnByOperation(operationId)
    if (existingByOperation) {
      if (existingByOperation.group_id !== groupId) {
        throw new HostMetaError(
          'group_operation_conflict',
          { operationId, existingGroupId: existingByOperation.group_id, groupId },
          'group_operation_conflict: operationId is already bound to another group'
        )
      }
      return existingByOperation
    }
    const existingOperationRow = this.metaStore.findGroupOperation(operationId)
    if (existingOperationRow && existingOperationRow.group_id !== groupId) {
      throw new HostMetaError(
        'group_operation_conflict',
        { operationId, existingGroupId: existingOperationRow.group_id, groupId },
        'group_operation_conflict: operationId is already bound to another group'
      )
    }
    const existing = this.metaStore.getGroupTurnByTriggerMessageId(triggerMessageId)
    if (existing) {
      if (existing.group_id !== groupId) {
        throw new HostMetaError(
          'group_operation_conflict',
          { operationId, triggerMessageId, existingGroupId: existing.group_id, groupId },
          'group_operation_conflict: trigger message is already bound to another group'
        )
      }
      // R-03: same trigger replayed with a different message text is a conflict.
      if (existing.message_text && messageText && existing.message_text !== messageText) {
        throw new HostMetaError(
          'group_operation_conflict',
          { operationId, triggerMessageId, groupId },
          'group_operation_conflict: trigger message already recorded with different text'
        )
      }
      if (existingOperationRow && existingOperationRow.turn_id && existingOperationRow.turn_id !== existing.turn_id) {
        throw new HostMetaError(
          'group_operation_conflict',
          { operationId, triggerMessageId, groupId },
          'group_operation_conflict: operationId is bound to a different turn'
        )
      }
      // I-04: same trigger with a new operationId binds the new op to the original turn.
      this.metaStore.bindGroupOperation(operationId, groupId, triggerMessageId, existing.turn_id, operationKind)
      return this.metaStore.getGroupTurn(existing.turn_id) ?? existing
    }

    const prefs = this.metaStore.getGroupRelayPrefs(groupId)
    // Batch F11/F1-02: persisted `off` is a hard gate. An explicit input.relayMode must
    // never override the group's stored off preference.
    if (prefs.relay_mode === 'off') {
      throw this.relayOffError('relay_mode off cannot start a group turn')
    }
    const effectiveMode: GroupRelayMode = input.relayMode ?? prefs.relay_mode
    if (effectiveMode === 'off') {
      throw this.relayOffError('relay_mode off cannot start a group turn')
    }
    const followUps: FollowUps = input.followUps === 'steer' ? 'steer' : 'queue'
    const replyMode: ReplyMode = input.replyMode ?? mapLegacyModeToReplyMode(effectiveMode)

    const [detailRes, catsRes] = await Promise.all([
      this.apiClient.request<GroupDetailPayload>({
        method: 'GET',
        path: `/api/cats/groups/${encodeURIComponent(groupId)}`,
      }),
      this.apiClient.request<CatsListPayload>({
        method: 'GET',
        path: '/api/cats',
      }),
    ])

    if (!detailRes.ok || !detailRes.data) {
      throw new Error(detailRes.error?.message ?? `Failed to load group ${groupId} (HTTP ${detailRes.status})`)
    }
    if (!catsRes.ok || !catsRes.data) {
      throw new Error(catsRes.error?.message ?? `Failed to load cats list (HTTP ${catsRes.status})`)
    }

    const catsById = new Map<string, { display_name: string; state: string }>()
    for (const cat of catsRes.data.items ?? []) {
      if (cat?.cat_id) {
        catsById.set(cat.cat_id, {
          display_name: typeof cat.display_name === 'string' && cat.display_name.trim() ? cat.display_name : cat.cat_id,
          state: typeof cat.state === 'string' ? cat.state : 'active',
        })
      }
    }

    const seenMembers = new Set<string>()
    const memberSnapshot: GroupTurnMemberSnapshot[] = []
    for (const member of detailRes.data.members ?? []) {
      if (!member?.cat_id || member.state !== 'active' || seenMembers.has(member.cat_id)) continue
      const catInfo = catsById.get(member.cat_id)
      if (!catInfo || catInfo.state !== 'active') continue
      seenMembers.add(member.cat_id)
      memberSnapshot.push({
        cat_id: member.cat_id,
        display_name: catInfo.display_name,
        state: catInfo.state,
      })
    }

    const requestedMax = input.maxSteps ?? prefs.max_steps ?? MAX_RELAY_STEPS
    const hasExplicitMentionOverride =
      typeof input.maxSteps === 'number' &&
      Number.isFinite(input.maxSteps) &&
      input.maxSteps !== prefs.max_steps
    const effectiveMaxSteps =
      effectiveMode === 'mentions_only'
        ? hasExplicitMentionOverride
          ? Math.max(1, Math.min(Math.floor(input.maxSteps!), MAX_MENTIONS_SAFETY_CAP))
          : Math.max(1, Math.min(Math.max(memberSnapshot.length, prefs.max_steps), MAX_MENTIONS_SAFETY_CAP))
        : Math.max(1, Math.min(Math.floor(requestedMax), MAX_RELAY_STEPS))
    const senderCatId = typeof input.senderCatId === 'string' ? input.senderCatId.trim() : ''
    // P0C §4.8: unified mention parser (masked zones, ambiguity/unavailable errors,
    // @everyone, replyMode fallback, non-human sender exclusion, hard cap 8).
    const { targets: targetCatIds, mentionedIds } = resolveGroupRepliers({
      text: messageText,
      explicitMentions: input.mentions,
      members: memberSnapshot,
      senderCatId: senderCatId || undefined,
      isHumanTrigger: input.isHumanTrigger === true,
      replyMode,
      maxSteps: effectiveMaxSteps,
    })

    const rawBudget = input.tokenBudget !== undefined ? input.tokenBudget : prefs.token_budget
    const effectiveTokenBudget =
      typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : null

    // Explicit `deadlineMs` keeps the legacy whole-turn cap contract (so callers/tests
    // passing a small value still time out deterministically). Otherwise the stored
    // deadline is only the 30 min anti-zombie hard cap; actual step enforcement uses
    // per-step deadlines renewed right before every Cat step starts.
    const explicitDeadlineMs =
      typeof input.deadlineMs === 'number' && Number.isFinite(input.deadlineMs) && input.deadlineMs > 0
        ? input.deadlineMs
        : null
    const overallDeadlineMs = explicitDeadlineMs ?? this.maxTurnDurationMs
    const deadlineAt = new Date(Date.now() + overallDeadlineMs).toISOString()

    // §4.9: followUps='steer' tries to bind this follow-up onto an in-flight step first.
    let steerFallbackReason: string | null = null
    if (followUps === 'steer' && targetCatIds.length > 0) {
      const bound = this.tryBindSteerToActiveStep(groupId, targetCatIds, triggerMessageId, messageText)
      if (bound.boundTurn) {
        return bound.boundTurn
      }
      steerFallbackReason = bound.fallbackReason ?? 'no_active_turn'
    }

    const roomMessagesForContext = Array.isArray(detailRes.data.messages)
      ? detailRes.data.messages.filter(
          (message): message is GroupContextMessage => Boolean(message) && typeof message === 'object'
        )
      : []
    const pendingContext: PendingTurnContext = {
      messageText,
      ...(senderCatId ? { senderCatId } : {}),
      ...(input.isHumanTrigger === true ? { isHumanTrigger: true } : {}),
      relayMode: effectiveMode,
      followUps: 'queue',
      ...(roomMessagesForContext.length > 0 ? { roomMessages: roomMessagesForContext } : {}),
    }

    // §4.5: single recorded transaction (turn + group_operations + group_pending).
    // The turn_id equals the operationId (stable idempotency key, 128-char bounded ID).
    const { turn, created } = this.metaStore.createGroupTurnRecorded({
      turnId: operationId,
      operationId,
      operationKind,
      groupId,
      triggerMessageId,
      messageText,
      relayMode: effectiveMode,
      replyMode,
      followUps: 'queue',
      memberSnapshot,
      targetCatIds,
      mentionedIds,
      maxSteps: effectiveMaxSteps,
      tokenBudget: effectiveTokenBudget,
      status: targetCatIds.length === 0 ? 'completed' : 'running',
      deadlineAt,
      context: pendingContext,
    })

    if (!created) {
      // Concurrent race: the other caller owns execution (and emitted creation).
      return turn
    }
    if (steerFallbackReason) {
      this.metaStore.markSteerFallback(turn.turn_id, steerFallbackReason)
    }
    // Ensure the pending row exists even if createGroupTurnRecorded skipped it.
    if (targetCatIds.length > 0 && this.metaStore.getPendingContext(operationId) === null) {
      this.metaStore.insertPendingGroupOperation(operationId, groupId, turn.turn_id, JSON.stringify(pendingContext))
    }
    const resolvedTurn = this.metaStore.getGroupTurn(turn.turn_id) ?? turn
    this.emitTurnUpdated(resolvedTurn)
    if (resolvedTurn.target_cat_ids.length === 0) {
      return resolvedTurn
    }
    this.startTurnExecution(
      resolvedTurn.turn_id,
      messageText,
      detailRes.data.messages,
      senderCatId || undefined
    )
    return resolvedTurn
  }

  /**
   * §4.9: find an in-flight step of `catId` inside a running turn of `groupId` that can
   * still accept a steer message (state prepared/run_started/run_completed, before
   * post_pending/posted), honoring deadline and token budget.
   */
  private findActiveSteerCandidate(
    groupId: string,
    catId: string,
    nowMs: number
  ): { turn: GroupTurnRecord; stepIndex: number | null; posting: boolean } | null {
    const turns = this.metaStore
      .listGroupTurns(groupId, 100)
      .filter(turn => turn.status === 'running')
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
    for (const turn of turns) {
      const deadlineMs = Date.parse(turn.deadline_at)
      if (Number.isFinite(deadlineMs) && deadlineMs <= nowMs) continue
      const budget = turn.token_budget ?? null
      if (budget !== null && (turn.tokens_used ?? 0) >= budget) continue
      const steps = this.metaStore.listTurnSteps(turn.turn_id).filter(step => step.cat_id === catId)
      const posting = steps.some(step => step.state === 'post_pending' || step.state === 'posted')
      const steerable = steps
        .filter(
          step =>
            step.state === 'prepared' || step.state === 'run_started' || step.state === 'run_completed'
        )
        .sort((a, b) => a.step_index - b.step_index)
      if (steerable.length === 0) {
        if (posting) return { turn, stepIndex: null, posting: true }
        continue
      }
      return { turn, stepIndex: steerable[0].step_index, posting }
    }
    return null
  }

  private tryBindSteerToActiveStep(
    groupId: string,
    targetCatIds: string[],
    messageId: string,
    messageText: string
  ): { boundTurn: GroupTurnRecord | null; fallbackReason: string | null } {
    const nowMs = Date.now()
    let sawPosting = false
    for (const catId of targetCatIds) {
      const candidate = this.findActiveSteerCandidate(groupId, catId, nowMs)
      if (!candidate) continue
      if (candidate.posting) sawPosting = true
      if (candidate.stepIndex === null) continue
      const step = this.metaStore.getTurnStep(candidate.turn.turn_id, candidate.stepIndex)
      const existing = parseSteerMessagesJson(step?.steer_messages_json)
      if (!existing.some(entry => entry.messageId === messageId)) {
        const appended = this.metaStore.appendSteerToActiveStep(
          groupId,
          catId,
          candidate.turn.turn_id,
          candidate.stepIndex,
          {
            messageId,
            text: messageText.slice(0, 16 * 1024),
            receivedAtMs: nowMs,
            via: 'steer',
          }
        )
        if (!appended) {
          sawPosting = true
          continue
        }
      }
      const boundTurn = this.metaStore.getGroupTurn(candidate.turn.turn_id) ?? candidate.turn
      return { boundTurn, fallbackReason: null }
    }
    return { boundTurn: null, fallbackReason: sawPosting ? 'already_posting' : 'no_active_turn' }
  }

  private startTurnExecution(
    turnId: string,
    messageText: string,
    initialRoomMessages?: GroupContextMessage[],
    senderCatId?: string
  ): void {
    if (this.runningTurns.has(turnId)) return
    const execPromise = this.executeTurn(turnId, messageText, initialRoomMessages, senderCatId).finally(() => {
      this.runningTurns.delete(turnId)
      this.activeSteps.delete(turnId)
    })
    this.runningTurns.set(turnId, execPromise)
  }

  private parsePendingContext(raw: string | null | undefined): PendingTurnContext | null {
    if (typeof raw !== 'string' || !raw.trim()) return null
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      return parsed as PendingTurnContext
    } catch {
      return null
    }
  }

  /**
   * §4.7: resume turns the store recovery judged as `launch` (pending row with only
   * prepared/posted steps). Returns the turn ids whose execution was (re)scheduled.
   * Steps already `posted` are skipped inside executeTurn, so no reply is ever re-POSTed.
   */
  async resumeLaunchedGroupTurns(
    report?:
      | (Pick<RecoverGroupStateReport, 'launch'> & Partial<Pick<RecoverGroupStateReport, 'changedTurnIds'>>)
      | PendingGroupOperation[]
  ): Promise<string[]> {
    if (this.disposed) return []
    let launch: PendingGroupOperation[]
    let changedTurnIds: string[] = []
    const groupIds: string[] = []
    if (Array.isArray(report)) {
      launch = report
    } else if (report) {
      launch = report.launch ?? []
      changedTurnIds = Array.isArray(report.changedTurnIds) ? report.changedTurnIds : []
    } else {
      const fresh = this.metaStore.recoverGroupState()
      launch = fresh.launch
      changedTurnIds = fresh.changedTurnIds
    }
    for (const pending of launch) {
      if (pending && typeof pending.group_id === 'string' && pending.group_id) groupIds.push(pending.group_id)
    }
    // P4_RELAY G3: turns recovered as `interrupted` (e.g. unverifiable delivery) may
    // still hold unconsumed steer messages; convert them to queued turns idempotently
    // before resuming launchable turns. Best-effort: never blocks the launch loop.
    this.rescueInterruptedTurnSteers({ changedTurnIds, groupIds })
    const launched: string[] = []
    for (const pending of launch) {
      if (!pending || typeof pending.operation_id !== 'string') continue
      if (this.metaStore.judgePending(pending) !== 'launch') continue
      const turnId = pending.turn_id ?? pending.operation_id
      const turn = this.metaStore.getGroupTurn(turnId)
      if (!turn || this.runningTurns.has(turn.turn_id)) continue
      if (turn.status !== 'running' && turn.status !== 'pending') continue
      const context = (pending.context ?? this.parsePendingContext(pending.context_json)) as
        | PendingTurnContext
        | null
      const messageText =
        context && typeof context.messageText === 'string'
          ? context.messageText
          : (turn.message_text ?? '')
      const roomMessages =
        context && Array.isArray(context.roomMessages)
          ? context.roomMessages.filter(
              (message): message is GroupContextMessage => Boolean(message) && typeof message === 'object'
            )
          : undefined
      this.startTurnExecution(turn.turn_id, messageText, roomMessages, context?.senderCatId)
      launched.push(turn.turn_id)
    }
    return launched
  }

  /** §4.7 convenience: run store startup recovery, then schedule every `launch` verdict. */
  async recoverGroupStateAndResume(): Promise<RecoverGroupStateReport> {
    const report = this.metaStore.recoverGroupState()
    // Pass the full report so resumeLaunchedGroupTurns can also rescue steers on
    // turns flipped to `interrupted` by this recovery pass (changedTurnIds).
    await this.resumeLaunchedGroupTurns(report)
    return report
  }

  /**
   * CATS-008: best-effort cancellation of the underlying Cat run. Never throws
   * and never masks the original timeout/cancel error; failures only warn.
   */
  private async cancelRunBestEffort(
    stepControl: ActiveStepControl | undefined,
    catId: string,
    runId: string | undefined,
    reason: string
  ): Promise<void> {
    if (!runId) return
    if (stepControl?.cancelSent) return
    if (stepControl) stepControl.cancelSent = true
    try {
      const res = await this.apiClient.request({
        method: 'POST',
        path: `/api/cats/${encodeURIComponent(catId)}/runs/${encodeURIComponent(runId)}/cancel`,
        body: { reason },
      })
      if (!res.ok) {
        console.warn(
          `[cats-group-relay] cancel run rejected cat=${catId} run=${runId} status=${res.status}`
        )
      }
    } catch (err) {
      console.warn(
        `[cats-group-relay] cancel run failed cat=${catId} run=${runId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }
  }

  cancelTurn(turnId: string): GroupTurnRecord | null {
    const cancelled = this.metaStore.cancelGroupTurn(turnId)
    if (cancelled) this.emitTurnUpdated(cancelled)
    const active = this.activeSteps.get(turnId)
    if (active) {
      active.abortController.abort()
      if (active.runId) {
        void this.cancelRunBestEffort(active, active.catId, active.runId, 'GroupTurn cancelled')
      }
    }
    return cancelled
  }

  cancelGroupTurns(groupId: string): GroupTurnRecord[] {
    const cancelledTurns = this.metaStore.cancelGroupTurnsByGroup(groupId)
    for (const turn of cancelledTurns) this.emitTurnUpdated(turn)
    for (const turn of cancelledTurns) {
      const active = this.activeSteps.get(turn.turn_id)
      if (active) {
        active.abortController.abort()
        if (active.runId) {
          void this.cancelRunBestEffort(active, active.catId, active.runId, 'GroupTurn cancelled')
        }
      }
    }
    return cancelledTurns
  }

  dispose(): void {
    this.disposed = true
    for (const active of this.activeSteps.values()) {
      active.abortController.abort()
      if (active.runId) {
        void this.cancelRunBestEffort(active, active.catId, active.runId, 'GroupTurn cancelled')
      }
    }
    this.activeSteps.clear()
  }

  private async acquireCatLease(catId: string): Promise<() => void> {
    const prev = this.catLeases.get(catId) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>(resolve => {
      release = resolve
    })
    const tail = prev.then(() => next)
    this.catLeases.set(catId, tail)
    await prev
    return () => {
      release()
      if (this.catLeases.get(catId) === tail) {
        this.catLeases.delete(catId)
      }
    }
  }

  private isTurnAborted(
    turnId: string,
    expectedCancelEpoch: number,
    stepTimeout: StepTimeoutState | null = null
  ): { aborted: boolean; reason?: 'cancelled' | 'timed_out' } {
    if (this.disposed) return { aborted: true, reason: 'cancelled' }
    const latest = this.metaStore.getGroupTurn(turnId)
    if (!latest || latest.status === 'cancelled' || latest.cancel_epoch !== expectedCancelEpoch) {
      return { aborted: true, reason: 'cancelled' }
    }
    const hardDeadlineAt = Date.parse(latest.deadline_at)
    let effectiveDeadlineAt = Number.isFinite(hardDeadlineAt) ? hardDeadlineAt : Number.POSITIVE_INFINITY
    if (stepTimeout) {
      if (Number.isFinite(stepTimeout.idleDeadlineAt)) {
        effectiveDeadlineAt = Math.min(effectiveDeadlineAt, stepTimeout.idleDeadlineAt)
      }
      if (Number.isFinite(stepTimeout.hardDeadlineAt)) {
        effectiveDeadlineAt = Math.min(effectiveDeadlineAt, stepTimeout.hardDeadlineAt)
      }
      if (Number.isFinite(stepTimeout.hardTurnDeadlineAt)) {
        effectiveDeadlineAt = Math.min(effectiveDeadlineAt, stepTimeout.hardTurnDeadlineAt)
      }
    }
    if (Number.isFinite(effectiveDeadlineAt) && Date.now() > effectiveDeadlineAt) {
      return { aborted: true, reason: 'timed_out' }
    }
    return { aborted: false }
  }

  private async executeTurn(
    turnId: string,
    messageText: string,
    initialRoomMessages?: GroupContextMessage[],
    senderCatId?: string
  ): Promise<void> {
    const initial = this.metaStore.getGroupTurn(turnId)
    if (!initial || (initial.status !== 'running' && initial.status !== 'pending')) return
    const expectedEpoch = initial.cancel_epoch
    const displayByCatId = new Map(initial.member_snapshot.map(m => [m.cat_id, m.display_name]))
    // Member snapshot cat_ids used to defuse upstream `@cat_id` auto-dispatch tokens on write-back.
    const activeMemberCatIds = initial.member_snapshot.map(m => m.cat_id)
    const tokenBudget = initial.token_budget ?? null
    let tokensUsed = initial.tokens_used ?? 0
    const maxSteps = Math.max(1, Math.min(initial.max_steps, MAX_CHAIN_DEPTH))
    const queue = initial.target_cat_ids.slice(0, maxSteps)
    // Per-edge dedup (source message id :: target Cat id) replaces per-Cat dedup so a
    // later message can legitimately re-route to an already-visited Cat (rework loop),
    // while each Cat is still bounded to MAX_PER_CAT_VISITS visits per turn.
    const seenEdges = new Set<string>()
    const plannedVisits = new Map<string, number>()
    for (const catId of queue) {
      seenEdges.add(`${initial.trigger_message_id}::${catId}`)
      plannedVisits.set(catId, (plannedVisits.get(catId) ?? 0) + 1)
    }
    const visitOrdinal = new Map<string, number>()
    let stepIndex = 0
    const parsedHardTurnDeadlineAt = Date.parse(initial.deadline_at)
    const hardTurnDeadlineAt = Number.isFinite(parsedHardTurnDeadlineAt)
      ? parsedHardTurnDeadlineAt
      : Number.POSITIVE_INFINITY
    const transcript: string[] = [`[User]: ${messageText}`]
    // Batch REL-2: keep a mutable room timeline when the group detail response
    // includes history so each Cat gets Orca's 40-message / per-Cat incremental
    // / 16KB per-message / 24KB JSON context window. Older fake APIs without
    // `messages` keep the legacy transcript fallback.
    const roomMessages: GroupContextMessage[] = Array.isArray(initialRoomMessages)
      ? initialRoomMessages
          .filter((message): message is GroupContextMessage => Boolean(message) && typeof message === 'object')
          .map(message => ({ ...message }))
      : []
    const useRoomContextWindow = roomMessages.length > 0
    // §4.9: steer messages already consumed into a prompt during this execution.
    const consumedSteerMessageIds = new Set<string>()
    const senderLabel = senderCatId
      ? (displayByCatId.get(senderCatId) ?? `cat:${senderCatId}`)
      : 'human'

    const appendChainedTargets = (
      replyBody: string,
      sourceCatId: string,
      edgeMessageId: string,
      atStepIndex: number
    ): void => {
      // Batch P4 bounded rework loop: edge dedup by posted reply message id + target,
      // with MAX_PER_CAT_VISITS=2 and maxSteps/MAX_CHAIN_DEPTH total limits.
      // Chain-only in mentions_only: all_bots is a broadcast where each active member
      // must speak exactly once, even if a reply text politely @mentions a peer.
      if (initial.relay_mode !== 'mentions_only') return
      const chainedTargets = resolveMentionsFromText(
        replyBody,
        initial.member_snapshot,
        Math.min(maxSteps, MAX_CHAIN_DEPTH)
      )
      for (const nextCatId of chainedTargets) {
        if (nextCatId === sourceCatId) continue
        const edgeKey = `${edgeMessageId}::${nextCatId}`
        if (seenEdges.has(edgeKey)) continue
        const plannedVisitCount = plannedVisits.get(nextCatId) ?? 0
        if (plannedVisitCount >= MAX_PER_CAT_VISITS) continue
        if (atStepIndex + queue.length >= maxSteps) break
        if (atStepIndex + queue.length >= MAX_CHAIN_DEPTH) break
        seenEdges.add(edgeKey)
        queue.push(nextCatId)
        plannedVisits.set(nextCatId, plannedVisitCount + 1)
      }
    }

    while (queue.length > 0 && stepIndex < maxSteps) {
      const preCheck = this.isTurnAborted(turnId, expectedEpoch)
      if (preCheck.aborted) {
        if (preCheck.reason === 'timed_out') {
          this.finishGroupTurnAndNotify(turnId, 'timed_out', 'GroupTurn deadline exceeded', expectedEpoch, tokensUsed)
        }
        return
      }

      if (tokenBudget !== null && tokenBudget > 0 && tokensUsed >= tokenBudget) {
        this.finishGroupTurnAndNotify(
          turnId,
          'budget_exceeded',
          `Token budget exceeded (${tokensUsed}/${tokenBudget})`,
          expectedEpoch,
          tokensUsed
        )
        return
      }

      const targetCatId = queue.shift() as string
      const nextStepIndex = stepIndex + 1
      const displayName = displayByCatId.get(targetCatId) ?? targetCatId
      let release: (() => void) | null = null
      try {
        // §4.5: transactionized step begin — allocates reply_order + reply intent on first
        // open and returns the existing step (prepared/posted/...) on recovery replay.
        // F3: the prepared row is durable before any model call; operation_key is the
        // bounded default `<turnId>:<step>:<catId>` / hashed form.
        const step = this.metaStore.beginTurnStepRecorded(turnId, nextStepIndex, targetCatId)
        if (step.turn_id !== turnId || step.step_index !== nextStepIndex || step.cat_id !== targetCatId) {
          throw new Error(
            `Group step operation key collision for ${turnId}:${nextStepIndex}:${targetCatId}`
          )
        }
        stepIndex = nextStepIndex
        const operationKey = step.operation_key

        // §4.7 resume: a step already committed as posted is NEVER re-run or re-POSTed.
        if (step.state === 'posted') {
          const postedBody = step.reply_text ?? ''
          if (postedBody) {
            transcript.push(`[${displayName}]: ${postedBody}`)
            if (useRoomContextWindow) {
              roomMessages.push({
                message_id: step.posted_message_id ?? undefined,
                group_id: initial.group_id,
                sender_cat_id: targetCatId,
                sender_role: 'cat',
                body: postedBody,
                parent_message_id: initial.trigger_message_id,
                created_at: new Date().toISOString(),
              })
            }
            appendChainedTargets(
              postedBody,
              targetCatId,
              step.posted_message_id ?? `${turnId}:reply:${stepIndex}`,
              stepIndex
            )
          }
          continue
        }
        if (step.state === 'failed' || step.state === 'indeterminate') {
          // Never silently retry a terminal non-posted step on a resumed turn.
          this.finishGroupTurnAndNotify(
            turnId,
            step.state === 'indeterminate' ? 'interrupted' : 'failed',
            step.error ?? 'GroupTurn step already terminal',
            expectedEpoch,
            tokensUsed
          )
          return
        }

        const visit = (visitOrdinal.get(targetCatId) ?? 0) + 1
        visitOrdinal.set(targetCatId, visit)
        release = await this.acquireCatLease(targetCatId)
        // CATS-008: split the old single 180s step deadline into an idle
        // heartbeat deadline refreshed by observable run progress, plus an
        // absolute per-step hard cap. The whole-turn anti-zombie deadline is
        // still enforced by isTurnAborted via the stored deadline_at.
        const stepStartedAtMs = Date.now()
        const stepTimeoutState: StepTimeoutState = {
          idleDeadlineAt: stepStartedAtMs + this.defaultStepIdleTimeoutMs,
          hardDeadlineAt: stepStartedAtMs + this.defaultStepHardTimeoutMs,
          hardTurnDeadlineAt,
          idleTimeoutMs: this.defaultStepIdleTimeoutMs,
        }
        const postLeaseCheck = this.isTurnAborted(turnId, expectedEpoch, stepTimeoutState)
        if (postLeaseCheck.aborted) {
          this.metaStore.markStepFailed(
            turnId,
            stepIndex,
            postLeaseCheck.reason === 'timed_out' ? 'GroupTurn deadline exceeded' : 'GroupTurn cancelled'
          )
          if (postLeaseCheck.reason === 'timed_out') {
            this.finishGroupTurnAndNotify(turnId, 'timed_out', 'GroupTurn deadline exceeded', expectedEpoch, tokensUsed)
          }
          return
        }

        const abortController = new AbortController()
        const stepControl: ActiveStepControl = { catId: targetCatId, abortController }
        this.activeSteps.set(turnId, stepControl)

        // §4.10 prompt v2: dynamic-fence quoted room history + quoted sender message +
        // any unconsumed steer messages as unquoted "Original human instruction" segments.
        const roomWindow = useRoomContextWindow
          ? buildGroupContextWindow({ messages: roomMessages, catId: targetCatId })
          : transcript.slice(-12)
        const roomHistoryJson = serializeRoomHistory(roomWindow)
        const steerMessages = this.collectPendingSteerMessages(
          turnId,
          targetCatId,
          stepIndex,
          consumedSteerMessageIds
        )
        for (const steer of steerMessages) {
          if (steer.messageId) consumedSteerMessageIds.add(steer.messageId)
        }
        const prompt = buildGroupVisitPrompt({
          groupId: initial.group_id,
          catDisplayName: displayName,
          roomHistoryJson,
          senderLabel,
          messageText,
          messageId: initial.trigger_message_id,
          steerMessages: steerMessages.map(steer => ({ messageId: steer.messageId, text: steer.text })),
        })
        // P4_RELAY G1-a: persist prompt v2 audit metadata {promptVersion, quoted, fenceWidth}.
        // Audit-only: failures are logged and swallowed inside the helper.
        this.recordStepPromptMetaSafe(turnId, stepIndex, prompt)
        const consumedSteerIdsHere = steerMessages
          .map(steer => steer.messageId)
          .filter((messageId): messageId is string => Boolean(messageId))

        // F3: persist run_started BEFORE invoking the model so a crash during the
        // /chat request is treated as possibly-in-flight (never silently retried).
        this.metaStore.markStepState(turnId, stepIndex, 'run_started', { runId: null })
        // P4_RELAY G1-b: persist the steer ids injected into THIS step's prompt as
        // answered_in_turn_json (after run_started; a corrupt audit cell only warns and
        // is skipped — it must never block posting / turn settlement).
        if (consumedSteerIdsHere.length > 0) {
          this.markSteerAnsweredSafe(turnId, targetCatId, stepIndex, consumedSteerIdsHere)
        }
        // Journal persistence is local bookkeeping; reset the step timeout baseline
        // right before the model request so it never eats into the model/poll budget.
        const modelStartedAtMs = Date.now()
        stepTimeoutState.idleDeadlineAt = modelStartedAtMs + this.defaultStepIdleTimeoutMs
        stepTimeoutState.hardDeadlineAt = modelStartedAtMs + this.defaultStepHardTimeoutMs
        const chatRes = await this.apiClient.request<SendChatPayload>({
          method: 'POST',
          path: `/api/cats/${encodeURIComponent(targetCatId)}/chat`,
          body: {
            content: prompt.text,
            client_message_id:
              visit === 1 ? `relay-${turnId}-${targetCatId}` : `relay-${turnId}-${targetCatId}-v${visit}`,
            session_scope: `group:${initial.group_id}`,
          },
        })

        const postChatCheck = this.isTurnAborted(turnId, expectedEpoch, stepTimeoutState)
        if (postChatCheck.aborted) {
          this.metaStore.markStepFailed(
            turnId,
            stepIndex,
            postChatCheck.reason === 'timed_out' ? 'GroupTurn deadline exceeded' : 'GroupTurn cancelled'
          )
          const runId = chatRes.data?.run?.run_id
          if (runId) {
            await this.cancelRunBestEffort(
              stepControl,
              targetCatId,
              runId,
              postChatCheck.reason === 'timed_out' ? 'GroupTurn timed out' : 'GroupTurn cancelled'
            )
          }
          if (postChatCheck.reason === 'timed_out') {
            this.finishGroupTurnAndNotify(
              turnId,
              'timed_out',
              'GroupTurn deadline exceeded',
              expectedEpoch,
              tokensUsed
            )
          }
          return
        }

        if (!chatRes.ok || !chatRes.data) {
          const errMsg = chatRes.error?.message ?? `Cat ${targetCatId} chat failed (HTTP ${chatRes.status})`
          this.metaStore.markStepFailed(turnId, stepIndex, errMsg)
          this.finishGroupTurnAndNotify(turnId, 'failed', errMsg, expectedEpoch)
          return
        }

        const run = chatRes.data.run
        if (run?.run_id) {
          stepControl.runId = run.run_id
          this.metaStore.markStepState(turnId, stepIndex, 'run_started', { runId: run.run_id })
        }

        let rawReplyText = typeof chatRes.data.assistant_message?.content === 'string'
          ? chatRes.data.assistant_message.content
          : ''
        let polledUsage: TokenUsagePayload | undefined

        if (run?.status && !isTerminalRunStatus(run.status)) {
          const awaited = await this.waitForChatRun(
            turnId,
            expectedEpoch,
            targetCatId,
            run.run_id ?? '',
            stepTimeoutState,
            abortController.signal
          )
          if (awaited.aborted) {
            this.metaStore.markStepFailed(
              turnId,
              stepIndex,
              awaited.reason === 'timed_out' ? 'GroupTurn deadline exceeded' : 'GroupTurn cancelled'
            )
            await this.cancelRunBestEffort(
              stepControl,
              targetCatId,
              run.run_id,
              awaited.reason === 'timed_out' ? 'GroupTurn timed out' : 'GroupTurn cancelled'
            )
            if (awaited.reason === 'timed_out') {
              this.finishGroupTurnAndNotify(turnId, 'timed_out', 'GroupTurn deadline exceeded', expectedEpoch, tokensUsed)
            }
            return
          }
          if (awaited.error) {
            this.metaStore.markStepFailed(turnId, stepIndex, awaited.error)
            this.finishGroupTurnAndNotify(turnId, 'failed', awaited.error, expectedEpoch, tokensUsed)
            return
          }
          rawReplyText = awaited.content
          polledUsage = awaited.usage
        } else if (run?.status && (run.status.toLowerCase() === 'failed' || run.status.toLowerCase() === 'error')) {
          const runError = run.error_message ?? `Cat ${targetCatId} run failed`
          this.metaStore.markStepFailed(turnId, stepIndex, runError)
          this.finishGroupTurnAndNotify(
            turnId,
            'failed',
            runError,
            expectedEpoch,
            tokensUsed
          )
          return
        }

        // §4.10: strip the optional trailing `quoted:[[s,e],…]` annotation from the model
        // reply. Invalid ranges are dropped (body still posted); valid non-empty ranges
        // are persisted via commitPostedReplyRecorded(replyQuotedJson).
        const annotation = parseReplyQuotedAnnotation(rawReplyText)
        if (!annotation.valid) {
          console.warn(`[cats-group-relay] discarding invalid quoted annotation turn=${turnId} step=${stepIndex}`)
        }
        const replyBody = annotation.body.trim()
        const replyQuotedJson =
          annotation.valid && annotation.quoted.length > 0 ? JSON.stringify(annotation.quoted) : null

        let stepTokens = extractExplicitStepTokens([
          chatRes.data.usage,
          run?.usage,
          chatRes.data.assistant_message?.usage,
          polledUsage,
        ])
        if (stepTokens === null && run?.run_id) {
          // Real Cats /chat + /chat/messages payloads currently omit usage; read the
          // host-side trace for this run id to accumulate real provider usage instead
          // of silently falling back to a character-count estimate.
          stepTokens = await this.fetchHostRunTokens(targetCatId, run.run_id)
        }
        tokensUsed += stepTokens ?? estimateStepTokens(prompt.text, rawReplyText)

        const replyHash = replyBody
          ? createHash('sha256').update(replyBody, 'utf8').digest('hex')
          : null
        // F3: durable journal — record the completed model output before posting.
        this.metaStore.markStepState(turnId, stepIndex, 'run_completed', {
          runId: run?.run_id ?? null,
          replyText: replyBody || null,
          replyHash,
        })

        if (replyBody) {
          // Hard anti-recursion invariant: bot reply is posted to the group timeline
          // and NEVER invokes startGroupTurn / startMentionsTurn.
          // F3: commit post_pending + reply payload BEFORE the outbound POST so a crash
          // in this window recovers as indeterminate and is never auto-reposted.
          this.metaStore.markStepState(turnId, stepIndex, 'post_pending', {
            runId: run?.run_id ?? null,
            replyText: replyBody,
            replyHash,
          })
          // G6: stable operation key (step_index + cat_id). If already claimed
          // (e.g. replayed step after restart), skip the POST to avoid duplicates.
          if (!this.metaStore.claimGroupDispatch(operationKey, turnId, targetCatId)) {
            this.metaStore.markStepIndeterminate(
              turnId,
              stepIndex,
              'Duplicate dispatch claim skipped; upstream delivery state is unknown'
            )
            this.metaStore.markTurnUnverifiableRecorded(turnId)
            this.emitTurnUpdated(this.metaStore.getGroupTurn(turnId))
            console.warn(
              `[cats-group-relay] duplicate group dispatch skipped operationKey=${operationKey}`
            )
            // P4_RELAY G3: an interrupted/unverifiable turn must not silently drop
            // unconsumed steer messages; defer them to queued turns (idempotent).
            this.deferUnconsumedSteerMessagesSafe(initial, consumedSteerMessageIds, roomMessages)
            return
          }
          let postRes: CatsApiClientResponse<{ message?: { message_id?: string } }> | null = null
          let postThrownMessage: string | null = null
          try {
            postRes = await this.apiClient.request<{ message?: { message_id?: string } }>({
              method: 'POST',
              path: `/api/cats/groups/${encodeURIComponent(initial.group_id)}/messages`,
              body: {
                sender_cat_id: targetCatId,
                // Defused + clamped only for upstream; local transcript/context and the
                // chain-mention scan below keep consuming the raw replyBody.
                body: prepareGroupReplyBodyForUpstream(replyBody, activeMemberCatIds),
                // §3.2-1: exact key set {sender_cat_id, body, broadcast} — no mention list.
                broadcast: false,
              },
            })
          } catch (err) {
            postThrownMessage = err instanceof Error ? err.message : String(err)
          }
          const postedMessageId =
            !postThrownMessage && postRes && postRes.ok
              ? typeof postRes.data?.message?.message_id === 'string' && postRes.data.message.message_id.trim()
                ? postRes.data.message.message_id.trim()
                : null
              : null

          if (postedMessageId) {
            // §4.5: atomic post commit — group_posted_replies (reply_tie + reply_order),
            // step -> posted, group_operations -> posted, reply intent ended_at,
            // group_dispatch_log.message_id.
            this.metaStore.commitPostedReplyRecorded({
              operationKey,
              messageId: postedMessageId,
              groupId: initial.group_id,
              turnId,
              catId: targetCatId,
              stepIndex,
              excerpt: replyBody.length > 500 ? replyBody.slice(0, 500) : replyBody,
              replyQuotedJson,
            })
            this.metaStore.markGroupDispatchDoneRecorded(operationKey, postedMessageId)
            try {
              this.metaStore.recordGroupMessageDuration({
                groupId: initial.group_id,
                messageId: postedMessageId,
                catId: targetCatId,
                durationMs: Math.max(0, Date.now() - stepStartedAtMs),
                runId: run?.run_id ?? null,
              })
            } catch {
              // Duration metadata is best-effort and must never fail the relay turn.
            }
            transcript.push(`[${displayName}]: ${replyBody}`)
            if (useRoomContextWindow) {
              roomMessages.push({
                message_id: postedMessageId,
                group_id: initial.group_id,
                sender_cat_id: targetCatId,
                sender_role: 'cat',
                body: replyBody,
                parent_message_id: initial.trigger_message_id,
                created_at: new Date().toISOString(),
              })
            }
            appendChainedTargets(replyBody, targetCatId, postedMessageId, stepIndex)
          } else if (!postThrownMessage && postRes && !postRes.ok && isDefinitivePostReject(postRes.status)) {
            // §4.13 R-05/R-18: definitive 4xx rejection — upstream never persisted anything,
            // so release the claim, fail the step, fail the turn; a new operation may retry.
            this.metaStore.releaseGroupDispatch(operationKey)
            const errMsg =
              postRes.error?.message ?? `Failed to post reply for ${targetCatId} (HTTP ${postRes.status})`
            this.metaStore.markStepFailed(turnId, stepIndex, errMsg)
            this.finishGroupTurnAndNotify(turnId, 'failed', errMsg, expectedEpoch, tokensUsed)
            return
          } else if (isLegacyAmbiguousPostRelease()) {
            // R-05 escape hatch only (CATS_RELAY_AMBIGUOUS_POST=legacy_release).
            this.metaStore.releaseGroupDispatch(operationKey)
            const errMsg = postThrownMessage
              ? `Failed to post reply for ${targetCatId}: ${postThrownMessage}`
              : postRes && !postRes.ok
                ? (postRes.error?.message ?? `Failed to post reply for ${targetCatId} (HTTP ${postRes.status})`)
                : `Failed to post reply for ${targetCatId}: response missing message_id`
            this.metaStore.markStepFailed(turnId, stepIndex, errMsg)
            this.finishGroupTurnAndNotify(turnId, 'failed', errMsg, expectedEpoch, tokensUsed)
            return
          } else {
            // §4.13 R-05: network throw / HTTP error / 200-without-message_id is AMBIGUOUS —
            // upstream may have persisted the reply. Never release the claim, never re-POST:
            // mark the step indeterminate and the turn interrupted/unverifiable.
            const errMsg = postThrownMessage
              ? `Failed to post reply for ${targetCatId}: ${postThrownMessage}`
              : postRes && !postRes.ok
                ? (postRes.error?.message ?? `Failed to post reply for ${targetCatId} (HTTP ${postRes.status})`)
                : `Failed to post reply for ${targetCatId}: response missing message_id`
            this.metaStore.markStepIndeterminate(turnId, stepIndex, errMsg)
            this.metaStore.markTurnUnverifiableRecorded(turnId, errMsg)
            this.emitTurnUpdated(this.metaStore.getGroupTurn(turnId))
            // P4_RELAY G3: ambiguous POST ends the turn interrupted/unverifiable; any
            // steer message that was bound to this step but never injected into its
            // prompt becomes a fresh queued turn instead of being lost.
            this.deferUnconsumedSteerMessagesSafe(initial, consumedSteerMessageIds, roomMessages)
            return
          }
        } else {
          this.metaStore.markStepFailed(turnId, stepIndex, 'Empty assistant reply; nothing posted')
        }

        this.updateGroupTurnStepAndNotify(turnId, expectedEpoch, stepIndex, undefined, tokensUsed)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        try {
          this.metaStore.markStepFailed(turnId, stepIndex, errMsg)
        } catch (metaErr) {
          console.warn(
            `[cats-group-relay] failed to journal step failure turn=${turnId} step=${stepIndex}: ${
              metaErr instanceof Error ? metaErr.message : String(metaErr)
            }`
          )
        }
        this.finishGroupTurnAndNotify(turnId, 'failed', errMsg, expectedEpoch, tokensUsed)
        return
      } finally {
        this.activeSteps.delete(turnId)
        release?.()
      }
    }

    const finalCheck = this.isTurnAborted(turnId, expectedEpoch)
    if (!finalCheck.aborted) {
      // §4.9: unconsumed steer messages (e.g. appended while the Cat was already running
      // its last visit) are deferred to fresh queued turns before the turn finishes.
      this.deferUnconsumedSteerMessages(initial, consumedSteerMessageIds, roomMessages)
      this.finishGroupTurnAndNotify(turnId, 'completed', null, expectedEpoch, tokensUsed)
    } else if (finalCheck.reason === 'timed_out') {
      this.finishGroupTurnAndNotify(turnId, 'timed_out', 'GroupTurn deadline exceeded', expectedEpoch, tokensUsed)
    }
  }

  /** Steer messages recorded on steps of `catId` (up to `throughStepIndex`) not yet consumed. */
  private collectPendingSteerMessages(
    turnId: string,
    catId: string,
    throughStepIndex: number,
    consumed: Set<string>
  ): ParsedSteerMessage[] {
    const steps = this.metaStore.listTurnSteps(turnId)
    // P4_RELAY G1-b: ids in answered_in_turn_json (any step of this turn) are durably
    // consumed — never re-inject them after a restart or a later visit of the same turn.
    const answered = new Set<string>()
    for (const step of steps) {
      for (const messageId of parseAnsweredMessageIdsJson(step.answered_in_turn_json)) answered.add(messageId)
    }
    const out: ParsedSteerMessage[] = []
    for (const step of steps) {
      if (step.cat_id !== catId || step.step_index > throughStepIndex) continue
      for (const steer of parseSteerMessagesJson(step.steer_messages_json)) {
        if (!steer.messageId || consumed.has(steer.messageId) || answered.has(steer.messageId)) continue
        out.push(steer)
      }
    }
    return out
  }

  /**
   * P4_RELAY G1-a: persist `prompt_meta_json` ({promptVersion, quoted, fenceWidth}).
   * Audit-only: any failure (read-only store, invalid id, DB error) is logged and
   * swallowed so it never blocks the step or the turn.
   */
  private recordStepPromptMetaSafe(
    turnId: string,
    stepIndex: number,
    prompt: { promptVersion: number; quoted: Array<[number, number]>; fenceWidth: number }
  ): void {
    try {
      const promptMetaJson = JSON.stringify({
        promptVersion: prompt.promptVersion,
        quoted: prompt.quoted,
        fenceWidth: prompt.fenceWidth,
      })
      this.metaStore.recordStepPromptMeta(turnId, stepIndex, promptMetaJson)
    } catch (err) {
      console.warn(
        `[cats-group-relay] failed to persist prompt meta turn=${turnId} step=${stepIndex}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }
  }

  /**
   * P4_RELAY G1-b: persist consumed steer ids into `answered_in_turn_json`.
   * `group_turn_step_answered_corrupt` (or any other audit write failure) is logged
   * and swallowed: a corrupt audit cell must never abort posting / turn settlement.
   */
  private markSteerAnsweredSafe(
    turnId: string,
    catId: string,
    stepIndex: number,
    messageIds: string[]
  ): void {
    try {
      this.metaStore.markSteerAnsweredInTurn(turnId, catId, stepIndex, messageIds)
    } catch (err) {
      console.warn(
        `[cats-group-relay] failed to persist steer answered audit turn=${turnId} step=${stepIndex} cat=${catId}: ${
          err instanceof Error ? err.message : String(err)
        }${err instanceof HostMetaError ? ` code=${err.code}` : ''}`
      )
    }
  }

  private deferUnconsumedSteerMessagesSafe(
    initial: GroupTurnRecord,
    consumed: Set<string>,
    roomMessages: GroupContextMessage[]
  ): void {
    try {
      this.deferUnconsumedSteerMessages(initial, consumed, roomMessages)
    } catch (err) {
      console.warn(
        `[cats-group-relay] failed to defer unconsumed steer messages turn=${initial.turn_id}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }
  }

  /**
   * P4_RELAY G3 recovery: scan turns recovered as `interrupted` (unverifiable delivery,
   * legacy interrupted turns, live interrupted ends) for steer messages that were never
   * consumed and turn each one idempotently into a fresh queued turn.
   * - Idempotent across repeated calls / restarts: `trigger_message_id` uniqueness keeps
   *   one turn per steer message id; an existing turn owning the trigger is untouched.
   * - Never re-POSTs: only new queued turns are created; posted steps are not re-run and
   *   the interrupted turn itself is never re-dispatched.
   * - Read-only store or relay_mode 'off' -> no-op with a log line.
   * Returns the ids of newly created queued turns.
   */
  rescueInterruptedTurnSteers(hint?: { changedTurnIds?: string[]; groupIds?: string[] }): string[] {
    const createdTurnIds: string[] = []
    if (this.disposed) return createdTurnIds
    try {
      if (this.metaStore.isReadOnly()) return createdTurnIds
      const candidateTurnIds = new Set<string>()
      const groupIds = new Set<string>()
      for (const groupId of hint?.groupIds ?? []) {
        if (typeof groupId === 'string' && groupId) groupIds.add(groupId)
      }
      for (const turnId of hint?.changedTurnIds ?? []) {
        if (typeof turnId === 'string' && turnId) candidateTurnIds.add(turnId)
      }
      try {
        for (const group of this.metaStore.listGroupMeta()) {
          if (group && typeof group.group_id === 'string' && group.group_id) groupIds.add(group.group_id)
        }
      } catch {
        // Best-effort hint only; group_operations below is authoritative for relay turns.
      }
      try {
        for (const op of this.metaStore.listGroupOperations()) {
          if (op && typeof op.group_id === 'string' && op.group_id) groupIds.add(op.group_id)
        }
      } catch (err) {
        console.warn(
          `[cats-group-relay] steer rescue could not enumerate group operations: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      }
      for (const groupId of groupIds) {
        let turns: GroupTurnRecord[] = []
        try {
          turns = this.metaStore.listGroupTurns(groupId, 100)
        } catch {
          continue
        }
        for (const turn of turns) {
          if (turn && turn.status === 'interrupted') candidateTurnIds.add(turn.turn_id)
        }
      }
      for (const turnId of candidateTurnIds) {
        let turn: GroupTurnRecord | null = null
        try {
          turn = this.metaStore.getGroupTurn(turnId)
        } catch {
          continue
        }
        if (!turn || turn.status !== 'interrupted') continue
        try {
          const rescued = this.deferUnconsumedSteerMessages(turn, new Set<string>(), [])
          for (const id of rescued) createdTurnIds.push(id)
        } catch (err) {
          console.warn(
            `[cats-group-relay] failed to rescue steer messages for interrupted turn=${turnId}: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        }
      }
    } catch (err) {
      console.warn(
        `[cats-group-relay] steer rescue scan failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
    return createdTurnIds
  }

  /**
   * §4.9 deferred_to_queue: one-time conversion of leftover steer messages into queued
   * turns (bounded: one new turn per steer message id, skipped if a turn already owns
   * that trigger message id). Durable `answered_in_turn_json` ids always count as
   * consumed, so neither the normal completion path nor the G3 recovery scan re-delivers
   * a steer that was already injected into a prompt. Returns created queued turn ids.
   */
  private deferUnconsumedSteerMessages(
    initial: GroupTurnRecord,
    consumed: Set<string>,
    roomMessages: GroupContextMessage[]
  ): string[] {
    const createdTurnIds: string[] = []
    if (this.metaStore.getGroupRelayPrefs(initial.group_id).relay_mode === 'off') {
      console.warn(`[cats-group-relay] skip steer deferral turn=${initial.turn_id}: relay_mode off`)
      return createdTurnIds
    }
    let steps: GroupTurnStepRecord[]
    try {
      steps = this.metaStore.listTurnSteps(initial.turn_id)
    } catch {
      return createdTurnIds
    }
    const consumedIds = new Set<string>(consumed)
    for (const step of steps) {
      for (const messageId of parseAnsweredMessageIdsJson(step.answered_in_turn_json)) consumedIds.add(messageId)
    }
    const seen = new Set<string>()
    for (const step of steps) {
      for (const steer of parseSteerMessagesJson(step.steer_messages_json)) {
        if (!steer.messageId || consumedIds.has(steer.messageId) || seen.has(steer.messageId)) continue
        seen.add(steer.messageId)
        try {
          const createdTurn = this.createDeferredSteerTurn(initial, step.cat_id, steer, roomMessages)
          if (createdTurn) createdTurnIds.push(createdTurn.turn_id)
        } catch (err) {
          console.warn(
            `[cats-group-relay] failed to defer steer message ${steer.messageId}: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        }
      }
    }
    return createdTurnIds
  }

  /** Create + start one queued turn for a leftover steer message (idempotent by trigger id). */
  private createDeferredSteerTurn(
    initial: GroupTurnRecord,
    catId: string,
    steer: ParsedSteerMessage,
    roomMessages: GroupContextMessage[]
  ): GroupTurnRecord | null {
    if (!steer.messageId) return null
    // trigger_message_id uniqueness is the idempotency guard: a steer is converted once.
    if (this.metaStore.getGroupTurnByTriggerMessageId(steer.messageId)) return null
    this.lastOperationIdMs = nextOperationIdTimestamp(Date.now(), this.lastOperationIdMs)
    const opId = generateOperationId(this.lastOperationIdMs)
    const replyMode = initial.reply_mode ?? mapLegacyModeToReplyMode(initial.relay_mode)
    const context: PendingTurnContext = {
      messageText: steer.text,
      relayMode: initial.relay_mode,
      followUps: 'queue',
      ...(roomMessages.length > 0 ? { roomMessages: roomMessages.slice(-40) } : {}),
    }
    const { turn, created } = this.metaStore.createGroupTurnRecorded({
      operationId: opId,
      operationKind: 'orca',
      groupId: initial.group_id,
      triggerMessageId: steer.messageId,
      messageText: steer.text,
      relayMode: initial.relay_mode,
      replyMode,
      followUps: 'queue',
      memberSnapshot: initial.member_snapshot,
      targetCatIds: [catId],
      mentionedIds: [catId],
      maxSteps: 1,
      tokenBudget: initial.token_budget ?? null,
      status: 'running',
      deadlineAt: new Date(Date.now() + this.maxTurnDurationMs).toISOString(),
      context,
    })
    if (!created) return null
    this.metaStore.markSteerFallback(turn.turn_id, 'deferred_to_queue')
    const settled = this.metaStore.getGroupTurn(turn.turn_id) ?? turn
    this.emitTurnUpdated(settled)
    this.startTurnExecution(settled.turn_id, steer.text, roomMessages)
    return settled
  }

  /**
   * Sleep for a poll interval, waking immediately (returning false) when the step is aborted.
   * Cleans up the abort listener in both timeout and abort paths to avoid listener accumulation.
   */
  private waitForPollDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const onAbort = () => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        resolve(false)
      }
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      }, delayMs)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async fetchHostRunTokens(catId: string, runId: string): Promise<number | null> {
    if (!runId) return null
    try {
      const res = await this.apiClient.request<HostTracesPayload>({
        method: 'GET',
        path: `/api/cats/${encodeURIComponent(catId)}/host-traces`,
      })
      if (!res.ok || !res.data) return null
      const traces = res.data.traces
      let entry: HostTraceEntryPayload | undefined
      if (Array.isArray(traces)) {
        entry = traces.find(item => item && item.run_id === runId)
      } else if (traces && typeof traces === 'object') {
        entry = traces[runId]
      }
      const usage = entry?.usage
      if (!usage || typeof usage !== 'object') return null
      const tokens = extractExplicitStepTokens([usage])
      return tokens !== null && tokens > 0 ? tokens : null
    } catch {
      return null
    }
  }

  private async waitForChatRun(
    turnId: string,
    expectedEpoch: number,
    catId: string,
    runId: string,
    stepTimeout: StepTimeoutState,
    signal: AbortSignal
  ): Promise<{ aborted: boolean; reason?: 'cancelled' | 'timed_out'; content: string; error?: string; usage?: TokenUsagePayload }> {
    const waitStartedAt = Date.now()
    let pollDelayMs = this.pollIntervalMs
    let immediatePoll = true
    let lastProgressKey: string | null = null

    const refreshIdleDeadline = (): void => {
      const hardCap = Math.min(
        Number.isFinite(stepTimeout.hardDeadlineAt)
          ? stepTimeout.hardDeadlineAt
          : Number.POSITIVE_INFINITY,
        Number.isFinite(stepTimeout.hardTurnDeadlineAt)
          ? stepTimeout.hardTurnDeadlineAt
          : Number.POSITIVE_INFINITY
      )
      stepTimeout.idleDeadlineAt = Math.min(hardCap, Date.now() + stepTimeout.idleTimeoutMs)
    }

    while (true) {
      const check = this.isTurnAborted(turnId, expectedEpoch, stepTimeout)
      if (check.aborted || signal.aborted) {
        return { aborted: true, reason: check.reason ?? 'cancelled', content: '' }
      }

      let timedOutAtDeadline = false
      if (immediatePoll) {
        immediatePoll = false
      } else {
        // Never sleep past the nearest idle/hard deadline so a stalled run is
        // reported promptly even when the poll backoff interval is large.
        const finiteDeadlines = [
          stepTimeout.idleDeadlineAt,
          stepTimeout.hardDeadlineAt,
          stepTimeout.hardTurnDeadlineAt,
        ].filter(value => Number.isFinite(value))
        const nearestDeadlineAt =
          finiteDeadlines.length > 0 ? Math.min(...finiteDeadlines) : Number.POSITIVE_INFINITY
        // Leave a small guard so one final progress poll happens BEFORE the
        // idle/hard deadline instead of sleeping exactly onto it and timing out
        // an actively streaming run without observing its latest progress.
        const remainingMs = Number.isFinite(nearestDeadlineAt)
          ? Math.max(1, nearestDeadlineAt - Date.now() - 10)
          : pollDelayMs
        const slept = await this.waitForPollDelay(Math.min(pollDelayMs, remainingMs), signal)
        const afterSleepCheck = this.isTurnAborted(turnId, expectedEpoch, stepTimeout)
        timedOutAtDeadline = afterSleepCheck.aborted && afterSleepCheck.reason === 'timed_out'
        if (!slept || signal.aborted || (afterSleepCheck.aborted && !timedOutAtDeadline)) {
          return { aborted: true, reason: afterSleepCheck.reason ?? 'cancelled', content: '' }
        }
        const waitElapsedMs = Date.now() - waitStartedAt
        const effectiveMaxPollIntervalMs = this.hasExplicitMaxPollIntervalMs
          ? this.maxPollIntervalMs
          : waitElapsedMs >= LONG_TASK_POLL_THRESHOLD_MS
            ? Math.max(LONG_TASK_MAX_POLL_INTERVAL_MS, this.pollIntervalMs)
            : this.maxPollIntervalMs
        pollDelayMs = Math.min(effectiveMaxPollIntervalMs, pollDelayMs * POLL_BACKOFF_FACTOR)
      }

      const histRes = await this.apiClient.request<ChatHistoryPayload>({
        method: 'GET',
        path: `/api/cats/${encodeURIComponent(catId)}/chat/messages`,
      })
      if (!histRes.ok || !histRes.data) {
        return {
          aborted: false,
          content: '',
          error: histRes.error?.message ?? `Failed to poll chat messages for ${catId}`,
        }
      }

      const data = histRes.data
      const messages = data.messages ?? []
      const activeRun = data.active_run
      const matching = [...messages]
        .reverse()
        .find(m => m.role === 'assistant' && (!runId || m.run_id === runId))
      const matchingActiveRun =
        activeRun && (!runId || activeRun.run_id === runId) ? activeRun : null

      // CATS-008: observable progress = message count, assistant text length,
      // run/assistant status, or updated_at changes. Any real progress renews
      // the idle deadline, bounded by the per-step and per-turn hard caps.
      const progressKey = [
        messages.length,
        typeof matching?.content === 'string' ? `${matching.content.length}:${matching.content}` : '',
        matchingActiveRun?.status ?? '',
        matching?.status ?? '',
        matchingActiveRun?.updated_at ?? '',
        data.updated_at ?? '',
        matching?.updated_at ?? '',
      ].join('|')
      const hardCapAt = Math.min(stepTimeout.hardDeadlineAt, stepTimeout.hardTurnDeadlineAt)
      const pastHardCap = Date.now() > hardCapAt
      let recoveredFromIdleOvershoot = false
      if (lastProgressKey !== null && progressKey !== lastProgressKey) {
        if (!pastHardCap) {
          refreshIdleDeadline()
          recoveredFromIdleOvershoot = timedOutAtDeadline
        }
      }
      lastProgressKey = progressKey

      // Prefer a terminal result observed in this poll over a timeout that
      // fired at (or just before) the same instant, so a nearly-finished reply
      // is not discarded.
      if (matchingActiveRun && !isTerminalRunStatus(matchingActiveRun.status)) {
        if (timedOutAtDeadline && !recoveredFromIdleOvershoot) {
          return { aborted: true, reason: 'timed_out', content: '' }
        }
        const postPollCheck = this.isTurnAborted(turnId, expectedEpoch, stepTimeout)
        if (postPollCheck.aborted || signal.aborted) {
          return { aborted: true, reason: postPollCheck.reason ?? 'cancelled', content: '' }
        }
        continue
      }

      if (matching?.status === 'failed') {
        return { aborted: false, content: '', error: `Cat ${catId} assistant reply failed` }
      }
      const content = typeof matching?.content === 'string' ? matching.content.trim() : ''
      return { aborted: false, content, usage: matching?.usage ?? activeRun?.usage }
    }
  }
}
