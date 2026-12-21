import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import {
  BUILT_IN_CAT_TEMPLATES,
  DEFAULT_CAT_NOTIFICATION_PREFS,
  DEFAULT_CAT_PREFERENCES,
  assertTemplateHasNoEscalation,
  type CatMetaRecord,
  type CatNotificationPrefs,
  type CatPreferences,
  type CatStaleAfterDays,
  type CatWhoCanAsk,
  type CatsEffortLevel,
  type CatsTemplatesListResponse,
  type CustomCatTemplate,
  type GroupMetaRecord,
  type ReconcileOrphansResult,
  type SaveCustomTemplateInput,
  type UpdateCatPreferencesInput,
  type UploadAvatarBytesInput,
  type UploadAvatarInput,
  type UploadAvatarResult,
  type UpsertCatMetaInput,
  type UpsertGroupMetaInput,
} from '../../shared/catsTemplates'
import type {
  FollowUps,
  GroupRelayMode,
  GroupRelayPrefs,
  GroupTurnMemberSnapshot,
  GroupTurnRecord,
  GroupTurnStatus,
  ReplyMode,
  SetGroupRelayPrefsInput,
} from '../../shared/catsRelay'
import type {
  CatsAutomationPersistedState,
  CatsAutomationRunFinishPatch,
  CatsAutomationRunRecord,
  CatsAutomationRunStartInput,
  CatsAutomationRunStatus,
  CatsAutomationRunTriggerKind,
} from './CatsAutomationRunner'
import {
  MAX_START_ATTEMPTS,
  REPEAT_SKIP_EVENT_KEYS_LIMIT,
  canonicalizeAutomationRunStatus,
  planRepeatSkipFold,
  type CanonicalAutomationRunStatus,
} from '../../shared/automationPolicy'
import { isPermissionChoice, type PermissionChoice } from '../../shared/permissionModes'

const MAX_AVATAR_BYTES = 2 * 1024 * 1024 // 2 MB
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const AVATAR_FILE_RE = /^([a-f0-9]{64})\.(png|jpg|webp)$/
const VALID_EFFORTS = new Set<CatsEffortLevel>(['low', 'medium', 'high', 'max'])
const DEFAULT_RELAY_STEPS = 4
const MAX_RELAY_STEPS = 8
const VALID_RELAY_MODES = new Set<GroupRelayMode>(['off', 'mentions_only', 'all_bots'])
// Runtime validation deliberately accepts `interrupted` (G6 startup recovery)
// even though the shared renderer-facing union stays unchanged for zero-renderer diff.
const VALID_TURN_STATUSES = new Set<string>([
  'pending',
  'running',
  'completed',
  'cancelled',
  'failed',
  'timed_out',
  'budget_exceeded',
  'interrupted',
])

// Batch C3: automation run ledger (automation_runs table, Orca parity).
const VALID_LEGACY_AUTOMATION_RUN_STATUSES = new Set<string>([
  'running',
  'completed',
  'failed',
  'timeout',
  'skipped',
  'cancelled',
])
const VALID_AUTOMATION_RUN_STATUSES = new Set<string>([
  'running',
  'completed',
  'failed',
  'timeout',
  'skipped',
  'cancelled',
  // P0B canonical statuses (new writes) remain readable through the legacy getters.
  'pending',
  'dispatching',
  'dispatched',
  'dispatch_failed',
  'skipped_precheck',
  'skipped_missed',
  'skipped_unavailable',
  'skipped_needs_interactive_auth',
])
// Legacy terminal statuses are kept for old callers/tests; canonical terminal statuses
// are the new write vocabulary. `pending/dispatching/dispatched` are never terminal.
const VALID_AUTOMATION_RUN_TERMINAL_STATUSES = new Set<string>([
  'completed',
  'failed',
  'timeout',
  'skipped',
  'cancelled',
  'dispatch_failed',
  'skipped_precheck',
  'skipped_missed',
  'skipped_unavailable',
  'skipped_needs_interactive_auth',
])
const ACTIVE_AUTOMATION_RUN_STATUSES = new Set<string>(['running', 'pending', 'dispatching', 'dispatched'])
const DEFAULT_AUTOMATION_GRACE_MINUTES = 720
const VALID_AUTOMATION_RUN_TRIGGER_KINDS = new Set<string>(['schedule', 'event', 'manual'])
const DEFAULT_AUTOMATION_RUN_LIMIT = 20
const MAX_AUTOMATION_RUN_LIMIT = 100
const MAX_AUTOMATION_RUN_ERROR_CODE_LEN = 100
const MAX_AUTOMATION_RUN_ERROR_MESSAGE_LEN = 1000
const DEFAULT_AUTOMATION_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

// Batch F3: durable per-step journal for group relay turns.
export type GroupTurnStepState =
  | 'prepared'
  | 'run_started'
  | 'run_completed'
  | 'post_pending'
  | 'posted'
  | 'failed'
  | 'indeterminate'

const VALID_GROUP_TURN_STEP_STATES = new Set<string>([
  'prepared',
  'run_started',
  'run_completed',
  'post_pending',
  'posted',
  'failed',
  'indeterminate',
])

const TERMINAL_GROUP_TURN_STEP_STATES = new Set<string>(['posted', 'failed', 'indeterminate'])

export interface GroupTurnStepRecord {
  turn_id: string
  step_index: number
  cat_id: string
  operation_key: string
  state: GroupTurnStepState
  run_id: string | null
  reply_text: string | null
  reply_hash: string | null
  posted_message_id: string | null
  error: string | null
  updated_at: number
  // P0C W3 additive optional fields (all nullable / defaulted at the DB layer).
  reply_order?: number | null
  reply_tie?: number | null
  steer_messages_json?: string | null
  answered_in_turn_json?: string | null
  reply_quoted_json?: string | null
  prompt_meta_json?: string | null
}

// —— P0C W3: group reply intents / posted replies / operations / pending ——

export const REPLY_ORDER_HARD_MAX = 8_640_000_000_000_000 // Orca ODe = 864e13
export const REPLY_ORDER_REBASE_AT = 4_320_000_000_000_000 // Orca QMn

export function isSafeOrderValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= REPLY_ORDER_HARD_MAX
}

export interface ReplyOrderSqlDb {
  exec(sql: string): void
  prepare(sql: string): {
    run(...values: unknown[]): unknown
    get(...values: unknown[]): Record<string, unknown> | undefined
    all(...values: unknown[]): Array<Record<string, unknown>>
  }
}

export interface GroupReplyIntentRow {
  reply_order: number
  group_id: string
  turn_id: string
  step_index: number
  session_id: string
  after_sequence: number | null
  ended_at: number
  created_at: string
}

export interface GroupPostedReplyRow {
  reply_tie: number
  id: number | null
  operation_key: string
  message_id: string
  group_id: string
  turn_id: string
  cat_id: string
  step_index: number
  reply_order: number | null
  outcome: 'posted' | 'indeterminate'
  turn_excerpt: string | null
  reply_quoted_json: string | null
  created_at: string
}

export type GroupOperationKind = 'orca' | 'legacy'
export type GroupOperationState = 'bound' | 'posted' | 'indeterminate' | 'orphan'

export interface GroupOperationRow {
  operation_id: string
  group_id: string
  trigger_message_id: string
  turn_id: string | null
  message_id: string | null
  operation_id_kind: GroupOperationKind
  state: GroupOperationState
  created_at: string
  updated_at: string
}

export interface PendingGroupOperation {
  operation_id: string
  group_id: string
  turn_id: string | null
  context_json: string
  created_at: string
  updated_at: string
  /** Parsed context_json (null when corrupt). Never throws. */
  context: Record<string, unknown> | null
}

export type PendingVerdict = 'settled' | 'strand' | 'launch' | 'unverifiable'

export interface RecoverGroupStateReport {
  settled: number
  strand: number
  unverifiable: number
  launch: PendingGroupOperation[]
  legacyRecovered: number
  changedTurnIds: string[]
}

export interface CreateGroupTurnRecordedInput {
  turnId?: string
  operationId: string
  operationKind?: GroupOperationKind
  groupId: string
  triggerMessageId: string
  messageText?: string | null
  relayMode: GroupRelayMode
  replyMode?: ReplyMode | null
  followUps?: FollowUps
  memberSnapshot: GroupTurnMemberSnapshot[]
  targetCatIds: string[]
  mentionedIds?: string[]
  maxSteps: number
  tokenBudget?: number | null
  status?: GroupTurnStatus
  error?: string | null
  deadlineAt: string
  context?: unknown
  contextJson?: string
}

export interface CommitPostedReplyRecordedInput {
  operationKey: string
  messageId: string
  groupId: string
  turnId: string
  catId: string
  stepIndex: number
  excerpt?: string | null
  replyQuotedJson?: string | null
  outcome?: 'posted' | 'indeterminate'
  nowMs?: number
}

export interface CommitPostedReplyRecordedResult {
  replyTie: number
  created: boolean
  posted: GroupPostedReplyRow
}

export interface GroupSteerMessage {
  messageId?: string
  message_id?: string
  text?: string
  body?: string
  via?: string
  createdAtMs?: number
  [key: string]: unknown
}

const VALID_GROUP_OPERATION_KINDS = new Set<string>(['orca', 'legacy'])
const VALID_GROUP_OPERATION_STATES = new Set<string>(['bound', 'posted', 'indeterminate', 'orphan'])
const VALID_STEER_FALLBACK_REASONS = new Set<string>([
  'no_active_turn',
  'already_posting',
  'relay_off',
  'deferred_to_queue',
])
const GROUP_PENDING_ORPHAN_ERROR =
  'Host restarted while group step was in flight; delivery state requires manual confirmation.'

const REPLY_ORDER_OPERATION_ID_RE = /^[1-9][0-9]{12,15}-[0-9a-f]{32}$/

export interface BeginTurnStepInput {
  turnId: string
  stepIndex: number
  catId: string
  operationKey?: string
  runId?: string | null
}

export interface MarkStepStatePatch {
  runId?: string | null
  replyText?: string | null
  replyHash?: string | null
  postedMessageId?: string | null
  error?: string | null
}

export interface ListAutomationRunsFilter {
  automationId?: string
  catId?: string
  limit?: number
}

// —— P0B Phase 3: canonical automation run/runtime records ——

export interface AutomationRunFullRecord {
  runId: string
  automationId: string
  catId: string
  triggerKind: CatsAutomationRunTriggerKind
  occurrenceAtMs: number | null
  /** Read-time canonicalized status (legacy aliases mapped, never throws). */
  status: CanonicalAutomationRunStatus
  /** Raw persisted status string (DB is never rewritten on read). */
  rawStatus: string
  httpStatus: number | null
  errorCode: string | null
  errorMessage: string | null
  startedAtMs: number
  finishedAtMs: number | null
  durationMs: number | null
  attemptNo: number
  scheduledForMs: number | null
  createdAtMs: number | null
  launchedAtMs: number | null
  dispatchedAtMs: number | null
  retryOfRunId: string | null
  retryableStartFailure: boolean
  idempotencyKey: string | null
  skipReason: string | null
  errorParams: Record<string, unknown> | null
  // snake_case aliases mirroring the persisted columns (handy for spec/runner call sites).
  run_id: string
  automation_id: string
  cat_id: string
  scheduled_for_ms: number | null
  occurrence_at_ms: number | null
  attempt_no: number
}

export interface AutomationRunFinishPatch {
  status: CatsAutomationRunStatus | CanonicalAutomationRunStatus
  httpStatus?: number | null
  errorCode?: string | null
  errorMessage?: string | null
  finishedAtMs?: number
  durationMs?: number
  attemptNo?: number
  retryableStartFailure?: boolean | number
  skipReason?: string | null
  errorParams?: Record<string, unknown> | null
  dispatchedAtMs?: number | null
  launchedAtMs?: number | null
}

export interface AutomationRuntimeFullRecord {
  automationId: string
  catId: string
  failureCount: number
  pausedUntilMs: number | null
  failurePaused: boolean
  lastTriggeredAtMs: number | null
  lastOccurrenceMs: number | null
  missedGraceMinutes: number
  pendingRunId: string | null
  pendingScheduledForMs: number | null
  pendingHeldSpreadMs: number
  pendingRetryDueMs: number | null
  retryAttempt: number
  retryDueMs: number | null
  repeatSkipReason: string | null
  repeatSkipFoldId: number | null
  onceSettledMs: number | null
  scheduleFingerprint: string | null
  lastDefinedNextRunAtMs: number | null
  wakeGateUntilMs: number | null
  updatedAt: string
}

export interface AutomationRuntimeFullInput {
  automationId?: string
  automation_id?: string
  catId?: string
  cat_id?: string
  failureCount?: number
  failure_count?: number
  pausedUntilMs?: number | null
  paused_until_ms?: number | null
  failurePaused?: boolean
  failure_paused?: boolean
  lastTriggeredAtMs?: number | null
  last_triggered_at_ms?: number | null
  lastOccurrenceMs?: number | null
  last_occurrence_ms?: number | null
  missedGraceMinutes?: number
  missed_grace_minutes?: number
  pendingRunId?: string | null
  pending_run_id?: string | null
  pendingScheduledForMs?: number | null
  pending_scheduled_for_ms?: number | null
  pendingHeldSpreadMs?: number
  pending_held_spread_ms?: number
  pendingRetryDueMs?: number | null
  pending_retry_due_ms?: number | null
  retryAttempt?: number
  retry_attempt?: number
  retryDueMs?: number | null
  retry_due_ms?: number | null
  repeatSkipReason?: string | null
  repeat_skip_reason?: string | null
  repeatSkipFoldId?: number | null
  repeat_skip_fold_id?: number | null
  onceSettledMs?: number | null
  once_settled_ms?: number | null
  scheduleFingerprint?: string | null
  schedule_fingerprint?: string | null
  lastDefinedNextRunAtMs?: number | null
  last_defined_next_run_at_ms?: number | null
  wakeGateUntilMs?: number | null
  wake_gate_until_ms?: number | null
}

export interface CreatePendingAutomationRunInput {
  automationId?: string
  automation_id?: string
  catId?: string
  cat_id?: string
  triggerKind?: CatsAutomationRunTriggerKind
  trigger_kind?: CatsAutomationRunTriggerKind
  scheduledForMs?: number
  scheduled_for_ms?: number
  attemptNo?: number
  attempt_no?: number
  createdAtMs?: number
  created_at_ms?: number
  idempotencyKey?: string | null
  idempotency_key?: string | null
  retryOfRunId?: string | null
  retry_of_run_id?: string | null
  occurrenceAtMs?: number | null
  occurrence_at_ms?: number | null
  runId?: string
  /** Accepted for spec parity; pending rows are always written with status='pending'. */
  status?: 'pending'
}

export type CreatePendingAutomationRunResult = AutomationRunFullRecord & { created: boolean }

export interface StrandPendingAutomationRunOptions {
  nowMs?: number
  reason?: string
  errorCode?: string | null
}

export type AutomationSkipLedgerStatus =
  | 'skipped_precheck'
  | 'skipped_missed'
  | 'skipped_unavailable'
  | 'skipped_needs_interactive_auth'

export interface RecordSkipFoldInput {
  automationId?: string
  automation_id?: string
  catId?: string
  cat_id?: string
  reasonKey?: string
  reason_key?: string
  scheduledForMs?: number
  scheduled_for_ms?: number
  eventKey?: string
  event_key?: string
  nowMs?: number
  now_ms?: number
  status?: AutomationSkipLedgerStatus
}

export interface AutomationSkipFoldRecord {
  foldId: number
  automationId: string
  catId: string
  reasonKey: string
  firstOccurrenceMs: number
  lastOccurrenceMs: number
  occurrenceCount: number
  eventKeys: string[]
  ledgerRunId: string | null
  createdAtMs: number
  updatedAtMs: number
  // snake_case aliases mirroring the table columns.
  fold_id: number
  occurrence_count: number
  last_occurrence_ms: number
  event_keys_json: string
  ledger_run_id: string | null
}

export interface RecordSkipFoldResult {
  fold: AutomationSkipFoldRecord
  foldId: number
  occurrenceCount: number
  created: boolean
  ledgerRunId: string | null
  ledgerRun: AutomationRunFullRecord | null
  /** Alias of `ledgerRun` for callers that read the spec as "fold/ledger". */
  ledger: AutomationRunFullRecord | null
}

// —— P0D WP2: acts_for / permission settings / tidy state ——

export type ActsForValue = 'owner' | 'anyone' | `member:${string}`

export interface BotConversationActsForRecord {
  sessionId: string
  catId: string
  actsFor: string
  triggeredBy: string | null
  listHolder: string | null
  source: string
  createdAt: number
  updatedAt: number
  generation: number
}

export interface UpsertActsForInput {
  sessionId?: string
  session_id?: string
  catId?: string
  cat_id?: string
  actsFor?: string
  acts_for?: string
  triggeredBy?: string | null
  triggered_by?: string | null
  listHolder?: string | null
  list_holder?: string | null
  source?: string
  nowMs?: number
  /** Backfill mode: keep an existing row untouched (idempotent, no overwrite). */
  ignoreExisting?: boolean
}

export interface UpsertActsForOptions {
  triggeredBy?: string | null
  listHolder?: string | null
  source?: string
  nowMs?: number
  ignoreExisting?: boolean
}

export interface PermissionSettings {
  agentPermissionDefault: PermissionChoice
  agentPermissionOverrides: Record<string, PermissionChoice>
}

export interface PermissionSettingsInput {
  agentPermissionDefault?: PermissionChoice
  /** Value `"default"` removes an override (P0D B1e). */
  agentPermissionOverrides?: Record<string, PermissionChoice | 'default'> | null
}

export interface TidyStateRecord {
  catId: string
  throughMs: number | null
  offeredAtMs: number | null
  checkedAtMs: number | null
  runs: Array<Record<string, unknown>>
  updatedAtMs: number
}

export interface SetTidyStateInput {
  catId: string
  throughMs?: number | null
  offeredAtMs?: number | null
  checkedAtMs?: number | null
  runs?: Array<Record<string, unknown>>
  nowMs?: number
}

type DetectedImageType = {
  ext: 'png' | 'jpg' | 'webp'
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
}

interface Statement {
  run(...values: unknown[]): { changes: number }
  get(...values: unknown[]): Record<string, unknown> | undefined
  all(...values: unknown[]): Array<Record<string, unknown>>
}

interface SQLiteDatabase {
  exec(sql: string): void
  pragma(sql: string): unknown
  prepare(sql: string): Statement
  transaction<T extends unknown[], R>(body: (...args: T) => R): (...args: T) => R
  close(): void
}

function nowIso(): string {
  return new Date().toISOString()
}

function validateId(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw new Error(`${label} must be a string`)
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\0')) {
    throw new Error(`${label} is invalid`)
  }
  return trimmed
}

function finiteIntOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isFinite(asNumber) ? Math.trunc(asNumber) : null
  }
  return null
}

function validateStepIndex(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 10_000) {
    throw new Error('step_index is invalid')
  }
  return raw
}

function validateStepState(raw: unknown): GroupTurnStepState {
  if (typeof raw !== 'string' || !VALID_GROUP_TURN_STEP_STATES.has(raw)) {
    throw new Error('step state is invalid')
  }
  return raw as GroupTurnStepState
}

/**
 * Batch F11/F3-01: durable composite step operation key bounded to the 200-char DB ID
 * limit. Normal keys keep the readable `<turnId>:<step>:<catId>` form; over-long keys
 * keep a readable turn prefix + step + sha256 digest of the full raw key so uniqueness
 * and stability survive truncation.
 */
export const MAX_GROUP_TURN_STEP_OPERATION_KEY_LENGTH = 200
export function buildGroupTurnStepOperationKey(
  turnId: string,
  stepIndex: number,
  catId: string
): string {
  const raw = `${turnId}:${stepIndex}:${catId}`
  if (raw.length <= MAX_GROUP_TURN_STEP_OPERATION_KEY_LENGTH) return raw
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex')
  const suffix = `:${stepIndex}:${digest}`
  const maxPrefix = Math.max(0, MAX_GROUP_TURN_STEP_OPERATION_KEY_LENGTH - suffix.length)
  return `${turnId.slice(0, maxPrefix)}${suffix}`
}

function defaultStepOperationKey(turnId: string, stepIndex: number, catId: string): string {
  return buildGroupTurnStepOperationKey(turnId, stepIndex, catId)
}

function normalizeNullableText(value: unknown, maxLen = 1000): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

function normalizeReplyText(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  return value
}

function normalizeReplyHash(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > 128 ? trimmed.slice(0, 128) : trimmed
}

function cleanRunText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, maxLen)
}

function rowToAutomationRun(row: Record<string, unknown>): CatsAutomationRunRecord {
  const rawStatus = typeof row.status === 'string' ? row.status : ''
  // Legacy getters preserve old status strings verbatim (C3 compatibility) and pass
  // canonical P0B statuses through; only truly unknown values collapse to 'failed'.
  const status: CatsAutomationRunStatus = VALID_AUTOMATION_RUN_STATUSES.has(rawStatus)
    ? (rawStatus as CatsAutomationRunStatus)
    : 'failed'
  const rawTrigger = typeof row.trigger_kind === 'string' ? row.trigger_kind : ''
  const triggerKind: CatsAutomationRunTriggerKind = VALID_AUTOMATION_RUN_TRIGGER_KINDS.has(rawTrigger)
    ? (rawTrigger as CatsAutomationRunTriggerKind)
    : 'schedule'
  return {
    runId: String(row.run_id ?? ''),
    automationId: String(row.automation_id ?? ''),
    catId: String(row.cat_id ?? ''),
    triggerKind,
    occurrenceAtMs: finiteIntOrNull(row.occurrence_at_ms),
    status,
    httpStatus: finiteIntOrNull(row.http_status),
    errorCode: typeof row.error_code === 'string' ? row.error_code : null,
    errorMessage: typeof row.error_message === 'string' ? row.error_message : null,
    startedAtMs: finiteIntOrNull(row.started_at_ms) ?? 0,
    finishedAtMs: finiteIntOrNull(row.finished_at_ms),
    durationMs: finiteIntOrNull(row.duration_ms),
  }
}

function parseJsonObjectOrNull(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

function isoFromMs(ms: number): string {
  return new Date(ms).toISOString()
}

function rowToAutomationRunFull(row: Record<string, unknown>): AutomationRunFullRecord {
  const rawStatus = typeof row.status === 'string' ? row.status : ''
  const rawErrorCode = typeof row.error_code === 'string' ? row.error_code : null
  const rawSkipReason = typeof row.skip_reason === 'string' ? row.skip_reason : null
  const normalized = canonicalizeAutomationRunStatus(rawStatus, rawErrorCode, rawSkipReason)
  const rawTrigger = typeof row.trigger_kind === 'string' ? row.trigger_kind : ''
  const triggerKind: CatsAutomationRunTriggerKind = VALID_AUTOMATION_RUN_TRIGGER_KINDS.has(rawTrigger)
    ? (rawTrigger as CatsAutomationRunTriggerKind)
    : 'schedule'
  const attemptRaw = finiteIntOrNull(row.attempt_no)
  const attemptNo = attemptRaw !== null && attemptRaw >= 1 ? attemptRaw : 1
  const scheduledForMs = finiteIntOrNull(row.scheduled_for_ms)
  const createdAtMs = finiteIntOrNull(row.created_at_ms)
  const launchedAtMs = finiteIntOrNull(row.launched_at_ms)
  const dispatchedAtMs = finiteIntOrNull(row.dispatched_at_ms)
  const finishedAtMs = finiteIntOrNull(row.finished_at_ms)
  // Legacy rows created before P0B may have only started_at_ms; derive read-only
  // fallbacks without mutating the stored row.
  return {
    runId: String(row.run_id ?? ''),
    automationId: String(row.automation_id ?? ''),
    catId: String(row.cat_id ?? ''),
    triggerKind,
    occurrenceAtMs: finiteIntOrNull(row.occurrence_at_ms),
    status: normalized.status,
    rawStatus,
    httpStatus: finiteIntOrNull(row.http_status),
    errorCode: normalized.errorCode,
    errorMessage: typeof row.error_message === 'string' ? row.error_message : null,
    startedAtMs: finiteIntOrNull(row.started_at_ms) ?? 0,
    finishedAtMs,
    durationMs: finiteIntOrNull(row.duration_ms),
    attemptNo,
    scheduledForMs: scheduledForMs ?? finiteIntOrNull(row.occurrence_at_ms),
    createdAtMs: createdAtMs ?? finiteIntOrNull(row.started_at_ms),
    launchedAtMs,
    dispatchedAtMs,
    retryOfRunId: typeof row.retry_of_run_id === 'string' ? row.retry_of_run_id : null,
    retryableStartFailure: Number(row.retryable_start_failure ?? 0) === 1,
    idempotencyKey: typeof row.idempotency_key === 'string' ? row.idempotency_key : null,
    skipReason: normalized.skipReason,
    errorParams: parseJsonObjectOrNull(row.error_params_json),
    run_id: String(row.run_id ?? ''),
    automation_id: String(row.automation_id ?? ''),
    cat_id: String(row.cat_id ?? ''),
    scheduled_for_ms: scheduledForMs ?? finiteIntOrNull(row.occurrence_at_ms),
    occurrence_at_ms: finiteIntOrNull(row.occurrence_at_ms),
    attempt_no: attemptNo,
  }
}

function normalizeRunFilterId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  return trimmed.slice(0, 200)
}

function detectImageMagicBytes(buf: Buffer): DetectedImageType | null {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', mimeType: 'image/png' }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mimeType: 'image/webp' }
  }
  return null
}

function decodeStrictAvatarBase64(raw: string, declaredMime?: string): { buf: Buffer; detected: DetectedImageType } {
  if (typeof raw !== 'string') {
    throw new Error('Avatar payload must be a base64 string')
  }
  let payload = raw.trim()
  if (!payload) {
    throw new Error('Avatar payload is empty')
  }

  // If a data URL is passed, strictly allow only png/jpeg/webp and reject svg/html/etc.
  if (payload.startsWith('data:')) {
    const commaIdx = payload.indexOf(',')
    if (commaIdx < 0) {
      throw new Error('Malformed data URL')
    }
    const header = payload.slice(5, commaIdx).toLowerCase()
    if (
      !header.startsWith('image/png;base64') &&
      !header.startsWith('image/jpeg;base64') &&
      !header.startsWith('image/jpg;base64') &&
      !header.startsWith('image/webp;base64')
    ) {
      throw new Error(`Unsupported avatar data URL type: ${header}`)
    }
    payload = payload.slice(commaIdx + 1)
  }

  if (declaredMime) {
    const normMime = declaredMime.trim().toLowerCase()
    if (
      normMime !== 'image/png' &&
      normMime !== 'image/jpeg' &&
      normMime !== 'image/jpg' &&
      normMime !== 'image/webp'
    ) {
      throw new Error(`Unsupported avatar mimeType: ${declaredMime}`)
    }
  }

  const compact = payload.replace(/\s+/g, '')
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error('Invalid base64 encoding')
  }

  // Rough upper bound check before allocation: 4 base64 chars -> 3 bytes
  const estimatedBytes = Math.floor((compact.length * 3) / 4)
  if (estimatedBytes > MAX_AVATAR_BYTES + 3) {
    throw new Error('Avatar exceeds 2 MB limit')
  }

  const buf = Buffer.from(compact, 'base64')
  if (buf.length === 0) {
    throw new Error('Avatar payload is empty')
  }
  if (buf.length > MAX_AVATAR_BYTES) {
    throw new Error('Avatar exceeds 2 MB limit')
  }

  const detected = detectImageMagicBytes(buf)
  if (!detected) {
    throw new Error('Invalid image magic bytes: only PNG, JPEG, and WebP are allowed')
  }

  if (declaredMime) {
    const normMime = declaredMime.trim().toLowerCase() === 'image/jpg' ? 'image/jpeg' : declaredMime.trim().toLowerCase()
    if (normMime !== detected.mimeType) {
      throw new Error(`Avatar mimeType ${declaredMime} does not match detected ${detected.mimeType}`)
    }
  }

  return { buf, detected }
}

function rowToCatMeta(row: Record<string, unknown>): CatMetaRecord {
  return {
    cat_id: String(row.cat_id),
    avatar_hash: typeof row.avatar_hash === 'string' ? row.avatar_hash : null,
    template_id: typeof row.template_id === 'string' ? row.template_id : null,
    template_version: typeof row.template_version === 'string' ? row.template_version : null,
    soul_pending: Number(row.soul_pending ?? 0),
    metadata_pending: Number(row.metadata_pending ?? 0),
    updated_at: String(row.updated_at),
  }
}

function rowToCatPreferences(row: Record<string, unknown>): CatPreferences {
  const stale = Number(row.stale_after_days)
  const staleAfterDays: CatStaleAfterDays =
    stale === 3 || stale === 5 || stale === 7 || stale === 14
      ? stale
      : (DEFAULT_CAT_PREFERENCES.stale_after_days as CatStaleAfterDays)
  const rawAsk = String(row.who_can_ask ?? '')
  const whoCanAsk: CatWhoCanAsk =
    rawAsk === 'owner_only' || rawAsk === 'group_members'
      ? rawAsk
      : DEFAULT_CAT_PREFERENCES.who_can_ask
  let notifications: CatNotificationPrefs = { ...DEFAULT_CAT_NOTIFICATION_PREFS }
  if (typeof row.notifications_json === 'string' && row.notifications_json) {
    try {
      const parsed = JSON.parse(row.notifications_json) as Partial<CatNotificationPrefs> | null
      if (parsed && typeof parsed === 'object') {
        notifications = {
          muted: typeof parsed.muted === 'boolean' ? parsed.muted : notifications.muted,
          needs_permission:
            typeof parsed.needs_permission === 'boolean'
              ? parsed.needs_permission
              : notifications.needs_permission,
          task_completed:
            typeof parsed.task_completed === 'boolean'
              ? parsed.task_completed
              : notifications.task_completed,
          task_failed:
            typeof parsed.task_failed === 'boolean' ? parsed.task_failed : notifications.task_failed,
        }
      }
    } catch {
      // Fall back to safe defaults for corrupted preferences JSON.
    }
  }
  return {
    cat_id: String(row.cat_id),
    memory_maintenance_enabled: Number(row.memory_maintenance_enabled ?? 1) !== 0,
    stale_after_days: staleAfterDays,
    who_can_ask: whoCanAsk,
    notifications,
    updated_at: String(row.updated_at ?? ''),
  }
}

function rowToGroupMeta(row: Record<string, unknown>): GroupMetaRecord {
  return {
    group_id: String(row.group_id),
    avatar_hash: typeof row.avatar_hash === 'string' ? row.avatar_hash : null,
    preset_avatar_id: typeof row.preset_avatar_id === 'string' ? row.preset_avatar_id : null,
    updated_at: String(row.updated_at),
  }
}

function rowToCustomTemplate(row: Record<string, unknown>): CustomCatTemplate {
  const effort = typeof row.default_effort === 'string' && VALID_EFFORTS.has(row.default_effort as CatsEffortLevel)
    ? (row.default_effort as CatsEffortLevel)
    : null
  return {
    template_id: String(row.template_id),
    name: String(row.name),
    description: String(row.description),
    soul_prompt: String(row.soul_prompt),
    default_effort: effort,
    version: String(row.version),
    updated_at: String(row.updated_at),
  }
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function rowToAutomationRuntimeFull(row: Record<string, unknown>): AutomationRuntimeFullRecord {
  const failureCountRaw = finiteIntOrNull(row.failure_count)
  const pendingHeldRaw = finiteIntOrNull(row.pending_held_spread_ms)
  const retryAttemptRaw = finiteIntOrNull(row.retry_attempt)
  const graceRaw = finiteIntOrNull(row.missed_grace_minutes)
  const missedGraceMinutes =
    graceRaw !== null && graceRaw > 0 ? graceRaw : DEFAULT_AUTOMATION_GRACE_MINUTES
  return {
    automationId: String(row.automation_id ?? ''),
    catId: String(row.cat_id ?? ''),
    failureCount: failureCountRaw !== null && failureCountRaw > 0 ? failureCountRaw : 0,
    pausedUntilMs: finiteIntOrNull(row.paused_until_ms),
    failurePaused: Number(row.failure_paused ?? 0) === 1,
    lastTriggeredAtMs: finiteIntOrNull(row.last_triggered_at_ms),
    lastOccurrenceMs: finiteIntOrNull(row.last_occurrence_ms),
    missedGraceMinutes,
    pendingRunId: typeof row.pending_run_id === 'string' && row.pending_run_id ? row.pending_run_id : null,
    pendingScheduledForMs: finiteIntOrNull(row.pending_scheduled_for_ms),
    pendingHeldSpreadMs: pendingHeldRaw !== null && pendingHeldRaw > 0 ? pendingHeldRaw : 0,
    pendingRetryDueMs: finiteIntOrNull(row.pending_retry_due_ms),
    retryAttempt: retryAttemptRaw !== null && retryAttemptRaw > 0 ? retryAttemptRaw : 0,
    retryDueMs: finiteIntOrNull(row.retry_due_ms),
    repeatSkipReason:
      typeof row.repeat_skip_reason === 'string' && row.repeat_skip_reason ? row.repeat_skip_reason : null,
    repeatSkipFoldId: finiteIntOrNull(row.repeat_skip_fold_id),
    onceSettledMs: finiteIntOrNull(row.once_settled_ms),
    scheduleFingerprint:
      typeof row.schedule_fingerprint === 'string' && row.schedule_fingerprint ? row.schedule_fingerprint : null,
    lastDefinedNextRunAtMs: finiteIntOrNull(row.last_defined_next_run_at_ms),
    wakeGateUntilMs: finiteIntOrNull(row.wake_gate_until_ms),
    updatedAt: String(row.updated_at ?? ''),
  }
}

function rowToAutomationSkipFold(row: Record<string, unknown>): AutomationSkipFoldRecord {
  const keys = parseJsonArray<unknown>(row.event_keys_json)
    .map(key => String(key))
    .slice(-REPEAT_SKIP_EVENT_KEYS_LIMIT)
  const countRaw = finiteIntOrNull(row.occurrence_count)
  const foldId = finiteIntOrNull(row.fold_id) ?? 0
  const occurrenceCount = countRaw !== null && countRaw >= 1 ? countRaw : 1
  const lastOccurrenceMs = finiteIntOrNull(row.last_occurrence_ms) ?? 0
  const ledgerRunId = typeof row.ledger_run_id === 'string' && row.ledger_run_id ? row.ledger_run_id : null
  return {
    foldId,
    automationId: String(row.automation_id ?? ''),
    catId: String(row.cat_id ?? ''),
    reasonKey: String(row.reason_key ?? ''),
    firstOccurrenceMs: finiteIntOrNull(row.first_occurrence_ms) ?? 0,
    lastOccurrenceMs,
    occurrenceCount,
    eventKeys: keys,
    ledgerRunId,
    createdAtMs: finiteIntOrNull(row.created_at_ms) ?? 0,
    updatedAtMs: finiteIntOrNull(row.updated_at_ms) ?? 0,
    fold_id: foldId,
    occurrence_count: occurrenceCount,
    last_occurrence_ms: lastOccurrenceMs,
    event_keys_json: JSON.stringify(keys),
    ledger_run_id: ledgerRunId,
  }
}

function defaultSkipLedgerStatus(reasonKey: string): AutomationSkipLedgerStatus {
  if (reasonKey === 'missedGraceWindow') return 'skipped_missed'
  if (reasonKey === 'needsInteractiveAuth') return 'skipped_needs_interactive_auth'
  return 'skipped_unavailable'
}

function isValidActsForSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 200 && !value.includes('\u0000')
}

function rowToActsForRecord(row: Record<string, unknown>): BotConversationActsForRecord {
  return {
    sessionId: String(row.session_id ?? ''),
    catId: String(row.cat_id ?? ''),
    actsFor: String(row.acts_for ?? ''),
    triggeredBy: typeof row.triggered_by === 'string' && row.triggered_by ? row.triggered_by : null,
    listHolder: typeof row.list_holder === 'string' && row.list_holder ? row.list_holder : null,
    source: String(row.source ?? 'local'),
    createdAt: finiteIntOrNull(row.created_at) ?? 0,
    updatedAt: finiteIntOrNull(row.updated_at) ?? 0,
    generation: finiteIntOrNull(row.generation) ?? 1,
  }
}

function normalizePermissionOverrides(raw: unknown): Record<string, PermissionChoice> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, PermissionChoice> = {}
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!key || key.length > 100) continue
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    const value = (raw as Record<string, unknown>)[key]
    if (isPermissionChoice(value)) result[key] = value
  }
  return result
}

function rowToGroupRelayPrefs(row: Record<string, unknown>): GroupRelayPrefs {
  const rawMode = String(row.relay_mode ?? 'off')
  const relayMode: GroupRelayMode = rawMode === 'mentions_only' || rawMode === 'all_bots' ? rawMode : 'off'
  const rawMax = Number(row.max_steps ?? DEFAULT_RELAY_STEPS)
  const maxSteps = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= MAX_RELAY_STEPS ? rawMax : DEFAULT_RELAY_STEPS
  const tokenBudget = typeof row.token_budget === 'number' && Number.isFinite(row.token_budget) ? row.token_budget : null
  return {
    group_id: String(row.group_id),
    relay_mode: relayMode,
    max_steps: maxSteps,
    token_budget: tokenBudget,
    updated_at: String(row.updated_at ?? ''),
  }
}

function parseReplyModeCell(raw: unknown): ReplyMode | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const kind = (parsed as Record<string, unknown>).kind
    if (kind === 'mentions' || kind === 'all') return { kind }
    if (kind === 'bot') {
      const botId = (parsed as Record<string, unknown>).botId
      return typeof botId === 'string' ? { kind: 'bot', botId } : { kind: 'bot' }
    }
    return undefined
  } catch {
    return undefined
  }
}

function rowToGroupTurn(row: Record<string, unknown>): GroupTurnRecord {
  const rawMode = String(row.relay_mode ?? 'mentions_only')
  const relayMode: GroupRelayMode = rawMode === 'off' || rawMode === 'all_bots' ? rawMode : 'mentions_only'
  const rawStatus = String(row.status ?? 'pending') as GroupTurnStatus
  const status: GroupTurnStatus = VALID_TURN_STATUSES.has(rawStatus) ? rawStatus : 'pending'
  const base: GroupTurnRecord & {
    operation_id?: string | null
    operation_id_kind?: GroupOperationKind
    mentioned_ids_json?: string | null
  } = {
    turn_id: String(row.turn_id),
    group_id: String(row.group_id),
    trigger_message_id: String(row.trigger_message_id),
    relay_mode: relayMode,
    member_snapshot: parseJsonArray<GroupTurnMemberSnapshot>(row.member_snapshot_json),
    target_cat_ids: parseJsonArray<string>(row.target_cat_ids_json),
    current_step: Number(row.current_step ?? 0),
    max_steps: Number(row.max_steps ?? DEFAULT_RELAY_STEPS),
    token_budget: typeof row.token_budget === 'number' && Number.isFinite(row.token_budget) ? row.token_budget : null,
    tokens_used: typeof row.tokens_used === 'number' && Number.isFinite(row.tokens_used) ? row.tokens_used : 0,
    cancel_epoch: Number(row.cancel_epoch ?? 0),
    status,
    error: typeof row.error === 'string' ? row.error : null,
    deadline_at: String(row.deadline_at),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    operation_id: typeof row.operation_id === 'string' ? row.operation_id : null,
    message_text: typeof row.message_text === 'string' ? row.message_text : null,
    follow_ups: row.follow_ups === 'steer' ? 'steer' : 'queue',
    reply_order: finiteIntOrNull(row.reply_order),
    last_reply_tie: finiteIntOrNull(row.last_reply_tie),
    steer_fallback: typeof row.steer_fallback === 'string' ? row.steer_fallback : null,
    operation_id_kind: VALID_GROUP_OPERATION_KINDS.has(String(row.operation_id_kind ?? ''))
      ? (String(row.operation_id_kind) as GroupOperationKind)
      : 'legacy',
    mentioned_ids_json: typeof row.mentioned_ids_json === 'string' ? row.mentioned_ids_json : null,
  }
  const replyMode = parseReplyModeCell(row.reply_mode)
  if (replyMode) base.reply_mode = replyMode
  return base
}

function rowToGroupTurnStep(row: Record<string, unknown>): GroupTurnStepRecord {
  const rawState = String(row.state ?? 'prepared')
  const state: GroupTurnStepState = VALID_GROUP_TURN_STEP_STATES.has(rawState)
    ? (rawState as GroupTurnStepState)
    : 'prepared'
  return {
    turn_id: String(row.turn_id),
    step_index: Number(row.step_index ?? 0),
    cat_id: String(row.cat_id),
    operation_key: String(row.operation_key),
    state,
    run_id: typeof row.run_id === 'string' ? row.run_id : null,
    reply_text: typeof row.reply_text === 'string' ? row.reply_text : null,
    reply_hash: typeof row.reply_hash === 'string' ? row.reply_hash : null,
    posted_message_id: typeof row.posted_message_id === 'string' ? row.posted_message_id : null,
    error: typeof row.error === 'string' ? row.error : null,
    updated_at: Number(row.updated_at ?? 0),
    reply_order: finiteIntOrNull(row.reply_order),
    reply_tie: finiteIntOrNull(row.reply_tie),
    steer_messages_json: typeof row.steer_messages_json === 'string' ? row.steer_messages_json : null,
    answered_in_turn_json: typeof row.answered_in_turn_json === 'string' ? row.answered_in_turn_json : null,
    reply_quoted_json: typeof row.reply_quoted_json === 'string' ? row.reply_quoted_json : null,
    prompt_meta_json: typeof row.prompt_meta_json === 'string' ? row.prompt_meta_json : null,
  }
}

function rowToGroupReplyIntent(row: Record<string, unknown>): GroupReplyIntentRow {
  return {
    reply_order: Number(row.reply_order),
    group_id: String(row.group_id ?? ''),
    turn_id: String(row.turn_id ?? ''),
    step_index: Number(row.step_index ?? 0),
    session_id: String(row.session_id ?? ''),
    after_sequence: finiteIntOrNull(row.after_sequence),
    ended_at: finiteIntOrNull(row.ended_at) ?? 0,
    created_at: String(row.created_at ?? ''),
  }
}

function rowToGroupPostedReply(row: Record<string, unknown>): GroupPostedReplyRow {
  return {
    reply_tie: Number(row.reply_tie),
    id: finiteIntOrNull(row.id),
    operation_key: String(row.operation_key ?? ''),
    message_id: String(row.message_id ?? ''),
    group_id: String(row.group_id ?? ''),
    turn_id: String(row.turn_id ?? ''),
    cat_id: String(row.cat_id ?? ''),
    step_index: Number(row.step_index ?? 0),
    reply_order: finiteIntOrNull(row.reply_order),
    outcome: row.outcome === 'indeterminate' ? 'indeterminate' : 'posted',
    turn_excerpt: typeof row.turn_excerpt === 'string' ? row.turn_excerpt : null,
    reply_quoted_json: typeof row.reply_quoted_json === 'string' ? row.reply_quoted_json : null,
    created_at: String(row.created_at ?? ''),
  }
}

function rowToGroupOperation(row: Record<string, unknown>): GroupOperationRow {
  const rawKind = String(row.operation_id_kind ?? 'legacy')
  const rawState = String(row.state ?? 'bound')
  return {
    operation_id: String(row.operation_id ?? ''),
    group_id: String(row.group_id ?? ''),
    trigger_message_id: String(row.trigger_message_id ?? ''),
    turn_id: typeof row.turn_id === 'string' ? row.turn_id : null,
    message_id: typeof row.message_id === 'string' ? row.message_id : null,
    operation_id_kind: VALID_GROUP_OPERATION_KINDS.has(rawKind) ? (rawKind as GroupOperationKind) : 'legacy',
    state: VALID_GROUP_OPERATION_STATES.has(rawState) ? (rawState as GroupOperationState) : 'bound',
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  }
}

function parsePendingContext(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function rowToPendingGroupOperation(row: Record<string, unknown>): PendingGroupOperation {
  const contextJson = String(row.context_json ?? '')
  return {
    operation_id: String(row.operation_id ?? ''),
    group_id: String(row.group_id ?? ''),
    turn_id: typeof row.turn_id === 'string' ? row.turn_id : null,
    context_json: contextJson,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
    context: parsePendingContext(contextJson),
  }
}

function openSqliteDatabase(dbPath: string): SQLiteDatabase {
  const req = createRequire(import.meta.url)
  try {
    const SQLite = req('better-sqlite3') as new (file: string) => SQLiteDatabase
    return new SQLite(dbPath)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const isAbiMismatch = !process.versions.electron && msg.includes('NODE_MODULE_VERSION')
    if (!isAbiMismatch) throw err

    // Standalone Node test runner (e.g. Vitest on Node 24 ABI 137) cannot dlopen
    // Electron-compiled better-sqlite3 (ABI 132); use Node's built-in node:sqlite.
    const { DatabaseSync } = req('node:sqlite') as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void
        prepare(sql: string): {
          run(...params: unknown[]): { changes: number | bigint }
          get(...params: unknown[]): Record<string, unknown> | undefined
          all(...params: unknown[]): Array<Record<string, unknown>>
        }
        close(): void
      }
    }
    const raw = new DatabaseSync(dbPath)
    return {
      exec: (sql: string) => raw.exec(sql),
      pragma: (sql: string) => {
        raw.exec(`PRAGMA ${sql}`)
      },
      prepare: (sql: string): Statement => {
        const stmt = raw.prepare(sql)
        return {
          run: (...values: unknown[]) => {
            const res = stmt.run(...values)
            return { changes: Number(res.changes) }
          },
          get: (...values: unknown[]) => stmt.get(...values),
          all: (...values: unknown[]) => stmt.all(...values),
        }
      },
      transaction: <T extends unknown[], R>(body: (...args: T) => R) => {
        return (...args: T): R => {
          raw.exec('BEGIN')
          try {
            const result = body(...args)
            raw.exec('COMMIT')
            return result
          } catch (txErr) {
            raw.exec('ROLLBACK')
            throw txErr
          }
        }
      },
      close: () => raw.close(),
    }
  }
}

export const HOST_META_SCHEMA_VERSION = 2
export const HOST_META_WRITE_FLOOR = 2
export const HOST_META_READ_ONLY_CODE = 'host_meta_read_only'

/**
 * P0C/P0D: schema_meta / write-floor guard error. `HostMetaReadOnlyError` is a
 * specialization with `code === 'host_meta_read_only'` so callers can catch either
 * `instanceof HostMetaReadOnlyError` or `err.code`.
 */
export class HostMetaError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(code: string, details?: Record<string, unknown>, message?: string) {
    super(message ?? code)
    this.name = 'HostMetaError'
    this.code = code
    this.details = details
  }
}

export class HostMetaReadOnlyError extends HostMetaError {
  constructor(details?: Record<string, unknown>) {
    super(
      HOST_META_READ_ONLY_CODE,
      details,
      'host_meta.db is read-only because its schema version or write floor is newer than this build supports'
    )
    this.name = 'HostMetaReadOnlyError'
  }
}

export interface HostMetaMigrationContext {
  /** Schema version read before this migration pass (1 for legacy DBs without schema_meta). */
  fromVersion: number
  nowMs: number
  nowIso: string
  hasColumn(table: string, column: string): boolean
  /** True when this column was added by the current migration pass. */
  columnAdded(table: string, column: string): boolean
  /** Guarded ALTER TABLE ADD COLUMN; records whether the column was newly added. */
  addColumn(table: string, column: string, ddl: string): boolean
}

export interface HostMetaMigration {
  id: string
  /** Target schema version this entry belongs to. Entries must be idempotent ensures. */
  version: number
  apply(db: SQLiteDatabase, ctx: HostMetaMigrationContext): void
}

function sqliteTableExists(db: SQLiteDatabase, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(table)
  return Boolean(row)
}

function sqliteColumnNames(db: SQLiteDatabase, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return new Set(rows.map(row => String(row.name)))
}

function runImmediateTransaction<T>(db: SQLiteDatabase, body: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = body()
    db.exec('COMMIT')
    return result
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Rollback itself failed (e.g. no active transaction); preserve the original error.
    }
    throw err
  }
}

// —— P0C W3: reply_order / reply_tie allocator + out-of-range rebase (Orca parity) ——

const ACTIVE_REPLY_ORDER_TX = new WeakSet<object>()

function isInReplyOrderTransaction(db: ReplyOrderSqlDb): boolean {
  if (ACTIVE_REPLY_ORDER_TX.has(db as object)) return true
  const candidate = db as unknown as { inTransaction?: unknown; isTransaction?: unknown }
  if (typeof candidate.inTransaction === 'boolean') return candidate.inTransaction
  if (typeof candidate.isTransaction === 'boolean') return candidate.isTransaction
  return false
}

/**
 * Runs `body` inside one BEGIN IMMEDIATE transaction (or joins the already-open
 * one owned by this module). Exported so direct unit tests can exercise the
 * allocator/rebase functions outside the store class.
 */
export function runReplyOrderTransaction<T>(db: ReplyOrderSqlDb, body: () => T): T {
  if (ACTIVE_REPLY_ORDER_TX.has(db as object)) return body()
  db.exec('BEGIN IMMEDIATE')
  ACTIVE_REPLY_ORDER_TX.add(db as object)
  try {
    const result = body()
    db.exec('COMMIT')
    return result
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Preserve the original error when rollback has nothing to undo.
    }
    throw err
  } finally {
    ACTIVE_REPLY_ORDER_TX.delete(db as object)
  }
}

export function assertReplyOrderInTransaction(db: ReplyOrderSqlDb): void {
  if (!isInReplyOrderTransaction(db)) {
    throw new HostMetaError('reply_order_rebase_requires_tx')
  }
}

export function needsReplyOrderRebase(db: ReplyOrderSqlDb): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM (
         SELECT reply_order AS v FROM group_reply_intents WHERE reply_order > ?
         UNION ALL
         SELECT reply_tie AS v FROM group_posted_replies WHERE reply_tie > ? AND typeof(reply_tie) = 'integer'
       ) LIMIT 1`
    )
    .get(REPLY_ORDER_REBASE_AT, REPLY_ORDER_REBASE_AT)
  return Boolean(row)
}

export function rebaseReplyOrders(db: ReplyOrderSqlDb, nowMs: number): number {
  assertReplyOrderInTransaction(db)
  const corruptRow = db
    .prepare(
      `SELECT count(*) AS c FROM (
         SELECT reply_order AS v FROM group_reply_intents
         UNION ALL
         SELECT reply_tie AS v FROM group_posted_replies
       ) WHERE typeof(v) != 'integer' OR v <= 0`
    )
    .get()
  const corruptCount = Number(corruptRow?.c ?? 0)
  if (corruptCount > 0) {
    throw new HostMetaError('reply_order_corrupt', { count: corruptCount })
  }
  const oldRows = db
    .prepare(
      `SELECT v FROM (
         SELECT reply_order AS v FROM group_reply_intents WHERE reply_order > ?
         UNION
         SELECT reply_tie AS v FROM group_posted_replies WHERE reply_tie > ? AND typeof(reply_tie) = 'integer'
       ) ORDER BY v ASC`
    )
    .all(REPLY_ORDER_REBASE_AT, REPLY_ORDER_REBASE_AT)
  const olds = oldRows.map(row => Number(row.v))
  if (olds.length === 0) return 0
  const maxRemainingRow = db
    .prepare(
      `SELECT max(v) AS m FROM (
         SELECT reply_order AS v FROM group_reply_intents WHERE reply_order <= ?
         UNION ALL
         SELECT reply_tie AS v FROM group_posted_replies WHERE reply_tie <= ? AND typeof(reply_tie) = 'integer'
       )`
    )
    .get(REPLY_ORDER_REBASE_AT, REPLY_ORDER_REBASE_AT)
  const maxRemaining = Number(maxRemainingRow?.m ?? 0)
  const base = Math.max(Number.isFinite(nowMs) ? Math.trunc(nowMs) : 0, Number.isFinite(maxRemaining) ? maxRemaining : 0)
  if (base + olds.length > REPLY_ORDER_HARD_MAX) {
    throw new HostMetaError('reply_order_exhausted', { base, count: olds.length })
  }
  const fresh = olds.map((old, index) => ({ old, tmp: -(index + 1), neu: base + index + 1 }))
  const oldToNew = new Map<number, number>(fresh.map(entry => [entry.old, entry.neu]))
  const setTie = db.prepare('UPDATE group_posted_replies SET reply_tie = ? WHERE reply_tie = ?')
  const setIntent = db.prepare('UPDATE group_reply_intents SET reply_order = ? WHERE reply_order = ?')
  // group_posted_replies.reply_order REFERENCES group_reply_intents(reply_order): detach
  // referencing rows before moving intent keys, then re-attach using the rebase map.
  const postedRefs = db
    .prepare('SELECT reply_tie, reply_order FROM group_posted_replies WHERE reply_order IS NOT NULL')
    .all()
    .map(row => ({ tie: Number(row.reply_tie), order: Number(row.reply_order) }))
  const clearPostedRef = db.prepare('UPDATE group_posted_replies SET reply_order = NULL WHERE reply_tie = ?')
  const restorePostedRef = db.prepare('UPDATE group_posted_replies SET reply_order = ? WHERE reply_tie = ?')
  for (const ref of postedRefs) clearPostedRef.run(ref.tie)
  // Two-phase move through unique negative placeholders avoids transient PK collisions.
  for (const entry of fresh) setTie.run(entry.tmp, entry.old)
  for (const entry of fresh) setTie.run(entry.neu, entry.tmp)
  for (const entry of fresh) setIntent.run(entry.tmp, entry.old)
  for (const entry of fresh) setIntent.run(entry.neu, entry.tmp)
  for (const ref of postedRefs) restorePostedRef.run(oldToNew.get(ref.order) ?? ref.order, oldToNew.get(ref.tie) ?? ref.tie)
  // Convenience columns stay consistent with the authoritative tables.
  db.prepare(
    `UPDATE group_turn_steps
        SET reply_tie = (SELECT reply_tie FROM group_posted_replies p WHERE p.operation_key = group_turn_steps.operation_key)
      WHERE reply_tie IS NOT NULL
        AND EXISTS (SELECT 1 FROM group_posted_replies p WHERE p.operation_key = group_turn_steps.operation_key)`
  ).run()
  db.prepare(
    `UPDATE group_turn_steps
        SET reply_order = (SELECT reply_order FROM group_reply_intents i
                            WHERE i.turn_id = group_turn_steps.turn_id AND i.step_index = group_turn_steps.step_index)
      WHERE reply_order IS NOT NULL
        AND EXISTS (SELECT 1 FROM group_reply_intents i
                     WHERE i.turn_id = group_turn_steps.turn_id AND i.step_index = group_turn_steps.step_index)`
  ).run()
  db.prepare(
    `UPDATE group_turns
        SET reply_order = (SELECT reply_order FROM group_reply_intents i
                            WHERE i.turn_id = group_turns.turn_id ORDER BY i.step_index ASC LIMIT 1)
      WHERE reply_order IS NOT NULL
        AND EXISTS (SELECT 1 FROM group_reply_intents i WHERE i.turn_id = group_turns.turn_id)`
  ).run()
  db.prepare(
    `UPDATE group_turns
        SET last_reply_tie = (SELECT max(p.reply_tie) FROM group_posted_replies p WHERE p.turn_id = group_turns.turn_id)
      WHERE last_reply_tie IS NOT NULL
        AND EXISTS (SELECT 1 FROM group_posted_replies p WHERE p.turn_id = group_turns.turn_id)`
  ).run()
  return base + olds.length
}

export function allocateReplyOrder(db: ReplyOrderSqlDb, nowMs: number = Date.now()): number {
  if (nowMs > REPLY_ORDER_REBASE_AT || needsReplyOrderRebase(db)) {
    rebaseReplyOrders(db, nowMs)
  }
  const current = Number(db.prepare('SELECT max(reply_order) AS m FROM group_reply_intents').get()?.m ?? 0)
  const next = Math.max(nowMs, (Number.isFinite(current) ? current : 0) + 1)
  if (!isSafeOrderValue(next)) {
    throw new HostMetaError('reply_order_exhausted', { candidate: next })
  }
  return next
}

export function allocateReplyTie(db: ReplyOrderSqlDb, nowMs: number = Date.now()): number {
  if (nowMs > REPLY_ORDER_REBASE_AT || needsReplyOrderRebase(db)) {
    rebaseReplyOrders(db, nowMs)
  }
  const current = Number(db.prepare('SELECT max(reply_tie) AS m FROM group_posted_replies').get()?.m ?? 0)
  const next = Math.max(nowMs, (Number.isFinite(current) ? current : 0) + 1)
  if (!isSafeOrderValue(next)) {
    throw new HostMetaError('reply_order_exhausted', { candidate: next })
  }
  return next
}

const AUTOMATION_RUNTIME_V2_COLUMNS: ReadonlyArray<[string, string]> = [
  ['last_occurrence_ms', 'INTEGER'],
  ['missed_grace_minutes', 'INTEGER NOT NULL DEFAULT 720'],
  ['pending_run_id', 'TEXT'],
  ['pending_scheduled_for_ms', 'INTEGER'],
  ['pending_held_spread_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['pending_retry_due_ms', 'INTEGER'],
  ['retry_attempt', 'INTEGER NOT NULL DEFAULT 0'],
  ['retry_due_ms', 'INTEGER'],
  ['repeat_skip_reason', 'TEXT'],
  ['repeat_skip_fold_id', 'INTEGER'],
  ['once_settled_ms', 'INTEGER'],
  ['schedule_fingerprint', 'TEXT'],
  ['last_defined_next_run_at_ms', 'INTEGER'],
  ['wake_gate_until_ms', 'INTEGER'],
]

const AUTOMATION_RUNS_V2_COLUMNS: ReadonlyArray<[string, string]> = [
  ['attempt_no', 'INTEGER NOT NULL DEFAULT 1'],
  ['scheduled_for_ms', 'INTEGER'],
  ['created_at_ms', 'INTEGER'],
  ['launched_at_ms', 'INTEGER'],
  ['dispatched_at_ms', 'INTEGER'],
  ['retry_of_run_id', 'TEXT'],
  ['retryable_start_failure', 'INTEGER NOT NULL DEFAULT 0'],
  ['idempotency_key', 'TEXT'],
  ['skip_reason', 'TEXT'],
  ['error_params_json', 'TEXT'],
]

const P0D_ACTS_FOR_ACTS_RE = /^member:\S{1,128}$/

function isValidActsForValue(value: unknown): value is string {
  return value === 'owner' || value === 'anyone' || (typeof value === 'string' && P0D_ACTS_FOR_ACTS_RE.test(value))
}

// ---------------------------------------------------------------------------
// Host meta migration registry
// ---------------------------------------------------------------------------
//
// Append-only list of versioned, idempotent "ensure" migrations. Every entry is
// executed on each writable open inside one BEGIN IMMEDIATE transaction, but
// each step is guarded by sqlite_master / PRAGMA table_info checks, so an
// already-current database performs zero schema/data writes. Future batches
// (e.g. P0C group relay m1-m6) append entries here and raise
// HOST_META_SCHEMA_VERSION when they introduce a new target version.
// ---------------------------------------------------------------------------

export const HOST_META_MIGRATIONS: HostMetaMigration[] = []

HOST_META_MIGRATIONS.push({
  id: 'p0b_automation_v2',
  version: 2,
  apply(db, ctx) {
    for (const [column, ddl] of AUTOMATION_RUNTIME_V2_COLUMNS) {
      ctx.addColumn('automation_runtime', column, ddl)
    }
    for (const [column, ddl] of AUTOMATION_RUNS_V2_COLUMNS) {
      ctx.addColumn('automation_runs', column, ddl)
    }

    if (!sqliteTableExists(db, 'automation_skip_folds')) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS automation_skip_folds (
          fold_id INTEGER PRIMARY KEY AUTOINCREMENT,
          automation_id TEXT NOT NULL,
          cat_id TEXT NOT NULL,
          reason_key TEXT NOT NULL,
          first_occurrence_ms INTEGER NOT NULL,
          last_occurrence_ms INTEGER NOT NULL,
          occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
          event_keys_json TEXT NOT NULL DEFAULT '[]',
          ledger_run_id TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        )
      `)
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_automation_skip_folds_auto
        ON automation_skip_folds (automation_id, reason_key, last_occurrence_ms DESC)
    `)
    if (!sqliteTableExists(db, 'automation_schema_migrations')) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS automation_schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL,
          detail TEXT
        )
      `)
    }

    // Legacy backfill: only run for pre-v2 databases or when the column was just
    // added (hand-restored/half-migrated DB). Each UPDATE is additionally guarded
    // so re-running never touches rows that are already complete.
    const upgrading = ctx.fromVersion < 2
    if (upgrading || ctx.columnAdded('automation_runs', 'scheduled_for_ms')) {
      db.exec(`
        UPDATE automation_runs
           SET scheduled_for_ms = COALESCE(occurrence_at_ms, started_at_ms)
         WHERE scheduled_for_ms IS NULL
      `)
    }
    if (upgrading || ctx.columnAdded('automation_runs', 'created_at_ms')) {
      db.exec(`
        UPDATE automation_runs
           SET created_at_ms = started_at_ms
         WHERE created_at_ms IS NULL
      `)
    }
    if (upgrading || ctx.columnAdded('automation_runs', 'attempt_no')) {
      db.exec(`
        UPDATE automation_runs
           SET attempt_no = 1
         WHERE attempt_no IS NULL OR attempt_no < 1
      `)
    }
    if (upgrading || ctx.columnAdded('automation_runs', 'retryable_start_failure')) {
      db.exec(`
        UPDATE automation_runs
           SET retryable_start_failure = 1
         WHERE retryable_start_failure = 0
           AND status IN ('timeout', 'failed')
           AND (
             status = 'timeout'
             OR http_status IS NULL
             OR http_status <= 0
             OR http_status = 429
             OR http_status >= 500
           )
      `)
    }
    if (upgrading || ctx.columnAdded('automation_runtime', 'last_occurrence_ms')) {
      db.exec(`
        UPDATE automation_runtime
           SET last_occurrence_ms = last_triggered_at_ms
         WHERE last_occurrence_ms IS NULL AND last_triggered_at_ms IS NOT NULL
      `)
    }
    if (upgrading || ctx.columnAdded('automation_runtime', 'missed_grace_minutes')) {
      db.exec(`
        UPDATE automation_runtime
           SET missed_grace_minutes = 720
         WHERE missed_grace_minutes IS NULL OR missed_grace_minutes <= 0
      `)
    }
    if (
      upgrading ||
      ctx.columnAdded('automation_runtime', 'retry_attempt') ||
      ctx.columnAdded('automation_runtime', 'retry_due_ms') ||
      ctx.columnAdded('automation_runtime', 'pending_retry_due_ms')
    ) {
      db.exec(`
        UPDATE automation_runtime
           SET retry_attempt = 0, retry_due_ms = NULL, pending_retry_due_ms = NULL
         WHERE pending_run_id IS NULL
           AND (retry_attempt <> 0 OR retry_due_ms IS NOT NULL OR pending_retry_due_ms IS NOT NULL)
      `)
    }

    // Dirty-data guard before creating the partial unique pending index: keep the
    // newest pending row per automation and downgrade the rest (never delete).
    const duplicatePending = db
      .prepare(
        `SELECT automation_id FROM automation_runs
          WHERE status = 'pending' AND trigger_kind = 'schedule'
          GROUP BY automation_id HAVING COUNT(*) > 1`
      )
      .all()
    for (const dup of duplicatePending) {
      const automationId = String(dup.automation_id)
      const pendingRows = db
        .prepare(
          `SELECT run_id, COALESCE(scheduled_for_ms, occurrence_at_ms, started_at_ms, 0) AS sched
             FROM automation_runs
            WHERE automation_id = ? AND status = 'pending' AND trigger_kind = 'schedule'
            ORDER BY sched DESC, rowid DESC`
        )
        .all(automationId)
      for (const loser of pendingRows.slice(1)) {
        db.prepare(
          `UPDATE automation_runs
              SET status = 'dispatch_failed',
                  retryable_start_failure = 0,
                  skip_reason = 'migrationEarlierPending',
                  error_params_json = COALESCE(error_params_json, ?),
                  finished_at_ms = COALESCE(finished_at_ms, ?),
                  duration_ms = COALESCE(duration_ms, MAX(0, ? - started_at_ms))
            WHERE run_id = ? AND status = 'pending'`
        ).run(
          JSON.stringify({ strandReason: 'migrationEarlierPending' }),
          ctx.nowMs,
          ctx.nowMs,
          String(loser.run_id)
        )
      }
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_idem
        ON automation_runs (automation_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_one_pending
        ON automation_runs (automation_id)
        WHERE status = 'pending' AND trigger_kind = 'schedule';
      CREATE INDEX IF NOT EXISTS idx_automation_runs_sched_status
        ON automation_runs (status, scheduled_for_ms);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_scheduled
        ON automation_runs (automation_id, scheduled_for_ms, attempt_no);
    `)

    const migrationRow = db
      .prepare('SELECT 1 AS found FROM automation_schema_migrations WHERE version = 2 LIMIT 1')
      .get()
    if (!migrationRow) {
      db.prepare(
        'INSERT INTO automation_schema_migrations (version, applied_at, detail) VALUES (?, ?, ?)'
      ).run(2, ctx.nowIso, 'P0B automation parity')
    }
  },
})

HOST_META_MIGRATIONS.push({
  id: 'p0d_permissions_memory_v2',
  version: 2,
  apply(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bot_conversation_acts_for (
        session_id   TEXT PRIMARY KEY,
        cat_id       TEXT NOT NULL,
        acts_for     TEXT NOT NULL CHECK (acts_for = 'owner' OR acts_for = 'anyone' OR acts_for LIKE 'member:%'),
        triggered_by TEXT,
        list_holder  TEXT,
        source       TEXT NOT NULL DEFAULT 'local',
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        generation   INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_acts_for_cat ON bot_conversation_acts_for(cat_id);
      CREATE TABLE IF NOT EXISTS permission_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        agent_permission_default TEXT NOT NULL DEFAULT 'own',
        agent_permission_overrides_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tidy_state (
        cat_id TEXT PRIMARY KEY,
        through_ms INTEGER,
        offered_at_ms INTEGER,
        checked_at_ms INTEGER,
        runs_json TEXT NOT NULL DEFAULT '[]',
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );
    `)
  },
})

const GROUP_TURNS_V2_COLUMNS: ReadonlyArray<[string, string]> = [
  ['message_text', 'TEXT'],
  ['reply_mode', 'TEXT'],
  ['follow_ups', "TEXT NOT NULL DEFAULT 'queue'"],
  ['reply_order', 'INTEGER'],
  ['last_reply_tie', 'INTEGER'],
  ['operation_id_kind', "TEXT NOT NULL DEFAULT 'legacy'"],
  ['steer_fallback', 'TEXT'],
  ['mentioned_ids_json', 'TEXT'],
]

const GROUP_TURN_STEPS_V2_COLUMNS: ReadonlyArray<[string, string]> = [
  ['reply_order', 'INTEGER'],
  ['reply_tie', 'INTEGER'],
  ['steer_messages_json', 'TEXT'],
  ['answered_in_turn_json', 'TEXT'],
  ['reply_quoted_json', 'TEXT'],
  ['prompt_meta_json', 'TEXT'],
]

HOST_META_MIGRATIONS.push({
  id: 'p0c_group_journal_v2',
  version: 2,
  apply(db, ctx) {
    // m1: group reply intents / posted replies / operations / pending.
    db.exec(`
      CREATE TABLE IF NOT EXISTS group_reply_intents (
        reply_order INTEGER PRIMARY KEY,
        group_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        after_sequence INTEGER,
        ended_at INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(turn_id, step_index)
      );
      CREATE INDEX IF NOT EXISTS group_reply_intents_group
        ON group_reply_intents(group_id, step_index);
      CREATE TABLE IF NOT EXISTS group_posted_replies (
        reply_tie INTEGER PRIMARY KEY,
        id INTEGER,
        operation_key TEXT NOT NULL UNIQUE,
        message_id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        cat_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        reply_order INTEGER,
        outcome TEXT NOT NULL DEFAULT 'posted' CHECK(outcome IN ('posted','indeterminate')),
        turn_excerpt TEXT,
        reply_quoted_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (reply_order) REFERENCES group_reply_intents(reply_order)
      );
      CREATE INDEX IF NOT EXISTS group_posted_replies_group
        ON group_posted_replies(group_id, reply_tie);
      CREATE TABLE IF NOT EXISTS group_operations (
        operation_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        trigger_message_id TEXT NOT NULL,
        turn_id TEXT,
        message_id TEXT,
        operation_id_kind TEXT NOT NULL DEFAULT 'legacy' CHECK(operation_id_kind IN ('orca','legacy')),
        state TEXT NOT NULL DEFAULT 'bound' CHECK(state IN ('bound','posted','indeterminate','orphan')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS group_operations_group
        ON group_operations(group_id, created_at);
      CREATE TABLE IF NOT EXISTS group_pending (
        operation_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        turn_id TEXT,
        context_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS group_pending_group ON group_pending(group_id);
      -- Orca-name read-only compatibility views over the canonical Native tables.
      CREATE VIEW IF NOT EXISTS bot_group_reply_intents AS SELECT * FROM group_reply_intents;
      CREATE VIEW IF NOT EXISTS bot_group_posted_replies AS SELECT * FROM group_posted_replies;
      CREATE VIEW IF NOT EXISTS bot_group_operations AS SELECT * FROM group_operations;
      CREATE VIEW IF NOT EXISTS bot_group_pending AS SELECT * FROM group_pending;
    `)

    // m2/m3: additive columns on existing group tables (guarded by PRAGMA table_info).
    for (const [column, ddl] of GROUP_TURNS_V2_COLUMNS) {
      ctx.addColumn('group_turns', column, ddl)
    }
    for (const [column, ddl] of GROUP_TURN_STEPS_V2_COLUMNS) {
      ctx.addColumn('group_turn_steps', column, ddl)
    }

    // Backfill 1: group_operations from existing turns carrying an operation_id.
    const missingOperations = db
      .prepare(
        `SELECT 1 AS found FROM group_turns t
          WHERE t.operation_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM group_operations o WHERE o.operation_id = t.operation_id)
          LIMIT 1`
      )
      .get()
    if (missingOperations) {
      db.exec(`
        INSERT OR IGNORE INTO group_operations
          (operation_id, group_id, trigger_message_id, turn_id, message_id, operation_id_kind, state, created_at, updated_at)
        SELECT t.operation_id, t.group_id, t.trigger_message_id, t.turn_id,
               (SELECT s.posted_message_id FROM group_turn_steps s
                 WHERE s.turn_id = t.turn_id AND s.state = 'posted' AND s.posted_message_id IS NOT NULL
                 ORDER BY s.step_index DESC LIMIT 1),
               'legacy',
               CASE WHEN EXISTS (SELECT 1 FROM group_turn_steps s WHERE s.turn_id = t.turn_id AND s.state = 'posted')
                    THEN 'posted' ELSE 'bound' END,
               t.created_at, t.updated_at
          FROM group_turns t
         WHERE t.operation_id IS NOT NULL
      `)
    }

    // Backfill 2: reply intents for existing steps of existing turns.
    const missingIntentRow = db
      .prepare(
        `SELECT count(*) AS c FROM group_turn_steps s
           JOIN group_turns t ON t.turn_id = s.turn_id
          WHERE NOT EXISTS (
            SELECT 1 FROM group_reply_intents i WHERE i.turn_id = s.turn_id AND i.step_index = s.step_index
          )`
      )
      .get()
    const missingIntentCount = Number(missingIntentRow?.c ?? 0)
    if (missingIntentCount > 0) {
      const rows = db
        .prepare(
          `SELECT s.turn_id AS turn_id, s.step_index AS step_index, s.cat_id AS cat_id,
                  s.state AS state, s.updated_at AS updated_at, t.group_id AS group_id
             FROM group_turn_steps s
             JOIN group_turns t ON t.turn_id = s.turn_id
            WHERE NOT EXISTS (
              SELECT 1 FROM group_reply_intents i WHERE i.turn_id = s.turn_id AND i.step_index = s.step_index
            )
            ORDER BY t.created_at ASC, t.rowid ASC, s.step_index ASC`
        )
        .all()
      const maxIntentRow = db.prepare('SELECT max(reply_order) AS m FROM group_reply_intents').get()
      const existingMax = Number(maxIntentRow?.m ?? 0)
      let nextOrder = Math.max(ctx.nowMs, (Number.isFinite(existingMax) ? existingMax : 0) + 1)
      const insertIntent = db.prepare(
        `INSERT OR IGNORE INTO group_reply_intents
           (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
      )
      const syncStep = db.prepare(
        'UPDATE group_turn_steps SET reply_order = ? WHERE turn_id = ? AND step_index = ? AND reply_order IS NULL'
      )
      for (const row of rows) {
        const state = String(row.state ?? '')
        const updatedMs = finiteIntOrNull(row.updated_at) ?? 0
        const endedAt = state === 'posted' || state === 'failed' || state === 'cancelled' ? updatedMs : 0
        insertIntent.run(
          nextOrder,
          String(row.group_id ?? ''),
          String(row.turn_id),
          Number(row.step_index),
          String(row.cat_id),
          endedAt,
          ctx.nowIso
        )
        syncStep.run(nextOrder, String(row.turn_id), Number(row.step_index))
        nextOrder += 1
      }
    }
    const missingTurnOrder = db
      .prepare(
        `SELECT 1 AS found FROM group_turns t
          WHERE t.reply_order IS NULL
            AND EXISTS (SELECT 1 FROM group_reply_intents i WHERE i.turn_id = t.turn_id)
          LIMIT 1`
      )
      .get()
    if (missingTurnOrder) {
      db.exec(`
        UPDATE group_turns
           SET reply_order = (SELECT i.reply_order FROM group_reply_intents i
                               WHERE i.turn_id = group_turns.turn_id ORDER BY i.step_index ASC LIMIT 1)
         WHERE reply_order IS NULL
           AND EXISTS (SELECT 1 FROM group_reply_intents i WHERE i.turn_id = group_turns.turn_id)
      `)
    }

    // Backfill 3: posted replies for steps already marked posted.
    const missingPostedRow = db
      .prepare(
        `SELECT count(*) AS c FROM group_turn_steps s
           JOIN group_turns t ON t.turn_id = s.turn_id
          WHERE s.state = 'posted' AND s.posted_message_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM group_posted_replies p WHERE p.operation_key = s.operation_key)`
      )
      .get()
    const missingPostedCount = Number(missingPostedRow?.c ?? 0)
    if (missingPostedCount > 0) {
      const rows = db
        .prepare(
          `SELECT s.turn_id AS turn_id, s.step_index AS step_index, s.cat_id AS cat_id,
                  s.operation_key AS operation_key, s.posted_message_id AS posted_message_id,
                  s.updated_at AS updated_at, s.reply_order AS step_reply_order, t.group_id AS group_id
             FROM group_turn_steps s
             JOIN group_turns t ON t.turn_id = s.turn_id
            WHERE s.state = 'posted' AND s.posted_message_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM group_posted_replies p WHERE p.operation_key = s.operation_key)
            ORDER BY s.updated_at ASC, s.rowid ASC`
        )
        .all()
      const maxTieRow = db.prepare('SELECT max(reply_tie) AS m FROM group_posted_replies').get()
      const existingTieMax = Number(maxTieRow?.m ?? 0)
      let nextTie = Math.max(ctx.nowMs, (Number.isFinite(existingTieMax) ? existingTieMax : 0) + 1)
      const maxIdRow = db.prepare('SELECT max(id) AS m FROM group_posted_replies').get()
      let nextId = (finiteIntOrNull(maxIdRow?.m) ?? 0) + 1
      const lookupIntent = db.prepare(
        'SELECT reply_order FROM group_reply_intents WHERE turn_id = ? AND step_index = ?'
      )
      const insertPosted = db.prepare(
        `INSERT OR IGNORE INTO group_posted_replies
           (reply_tie, id, operation_key, message_id, group_id, turn_id, cat_id, step_index,
            reply_order, outcome, turn_excerpt, reply_quoted_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', NULL, NULL, ?)`
      )
      const syncStepTie = db.prepare(
        'UPDATE group_turn_steps SET reply_tie = ? WHERE turn_id = ? AND step_index = ? AND reply_tie IS NULL'
      )
      for (const row of rows) {
        const intentRow = lookupIntent.get(String(row.turn_id), Number(row.step_index))
        const intentOrder = finiteIntOrNull(intentRow?.reply_order) ?? finiteIntOrNull(row.step_reply_order)
        const updatedMs = finiteIntOrNull(row.updated_at)
        const createdIso = updatedMs !== null ? isoFromMs(updatedMs) : ctx.nowIso
        insertPosted.run(
          nextTie,
          nextId,
          String(row.operation_key),
          String(row.posted_message_id),
          String(row.group_id ?? ''),
          String(row.turn_id),
          String(row.cat_id),
          Number(row.step_index),
          intentOrder,
          createdIso
        )
        syncStepTie.run(nextTie, String(row.turn_id), Number(row.step_index))
        nextTie += 1
        nextId += 1
      }
    }
    const missingTurnTie = db
      .prepare(
        `SELECT 1 AS found FROM group_turns t
          WHERE t.last_reply_tie IS NULL
            AND EXISTS (SELECT 1 FROM group_posted_replies p WHERE p.turn_id = t.turn_id)
          LIMIT 1`
      )
      .get()
    if (missingTurnTie) {
      db.exec(`
        UPDATE group_turns
           SET last_reply_tie = (SELECT max(p.reply_tie) FROM group_posted_replies p WHERE p.turn_id = group_turns.turn_id)
         WHERE last_reply_tie IS NULL
           AND EXISTS (SELECT 1 FROM group_posted_replies p WHERE p.turn_id = group_turns.turn_id)
      `)
    }
  },
})

// Wave 5 B-META-C: optional per-bot permission tier on cat_meta.
// NULL means "inherit" (no bot-level choice). The upper permission resolver owns
// semantic validation/normalization of the five-tier / legacy three-tier strings;
// the store persists TEXT verbatim so existing rows are never rewritten or
// silently downgraded by a migration. Guarded by ctx.addColumn -> idempotent
// ensure (zero writes on an already-current DB), and never runs on read-only DBs.
HOST_META_MIGRATIONS.push({
  id: 'p0d_cat_permission_mode_v2',
  version: 2,
  apply(_db, ctx) {
    ctx.addColumn('cat_meta', 'permission_mode', 'TEXT')
  },
})

export class CatsHostMetaStore {
  private readonly dbPath: string
  private readonly avatarsDir: string
  private db: SQLiteDatabase | null = null
  private readOnly = false
  private schemaVersion = 1

  constructor(options: { dataDir: string }) {
    this.dbPath = join(options.dataDir, 'host_meta.db')
    this.avatarsDir = join(options.dataDir, 'avatars')
  }

  init(): void {
    if (this.db) return
    mkdirSync(dirname(this.dbPath), { recursive: true })
    mkdirSync(this.avatarsDir, { recursive: true })
    const db = openSqliteDatabase(this.dbPath)
    try {
      // Version/write-floor guard MUST be evaluated before any write (including
      // journal_mode WAL and CREATE TABLE IF NOT EXISTS): a DB written by a newer
      // build opens read-only and all writes fail with host_meta_read_only.
      let existingMeta: { version: number; minWriterVersion: number } | null = null
      if (sqliteTableExists(db, 'schema_meta')) {
        const row = db.prepare('SELECT version, min_writer_version FROM schema_meta WHERE id = 1').get()
        if (row) {
          const rawVersion = finiteIntOrNull(row.version)
          const rawFloor = finiteIntOrNull(row.min_writer_version)
          existingMeta = {
            version: rawVersion !== null && rawVersion > 0 ? rawVersion : 1,
            minWriterVersion: rawFloor !== null && rawFloor > 0 ? rawFloor : 1,
          }
        }
      }
      if (
        existingMeta &&
        (existingMeta.version > HOST_META_SCHEMA_VERSION ||
          existingMeta.minWriterVersion > HOST_META_WRITE_FLOOR)
      ) {
        db.pragma('foreign_keys = ON')
        this.readOnly = true
        this.schemaVersion = existingMeta.version
        this.db = db
        return
      }

      // Startup prune only for an already-current schema. A legacy/fresh migration
      // open must not delete old rows (migration itself is non-destructive).
      const shouldPruneOnStartup =
        existingMeta !== null &&
        existingMeta.version === HOST_META_SCHEMA_VERSION &&
        existingMeta.minWriterVersion <= HOST_META_WRITE_FLOOR
      db.pragma('journal_mode = WAL')
      db.pragma('foreign_keys = ON')
      const nowMs = Date.now()
      const nowIsoValue = isoFromMs(nowMs)
      runImmediateTransaction(db, () => {
        db.exec(`
        CREATE TABLE IF NOT EXISTS cat_meta (
          cat_id TEXT PRIMARY KEY,
          avatar_hash TEXT,
          template_id TEXT,
          template_version TEXT,
          soul_pending INTEGER NOT NULL DEFAULT 0,
          metadata_pending INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS custom_templates (
          template_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          soul_prompt TEXT NOT NULL,
          default_effort TEXT,
          version TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS group_meta (
          group_id TEXT PRIMARY KEY,
          avatar_hash TEXT,
          preset_avatar_id TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cat_preferences (
          cat_id TEXT PRIMARY KEY,
          memory_maintenance_enabled INTEGER NOT NULL DEFAULT 1,
          stale_after_days INTEGER NOT NULL DEFAULT 7,
          who_can_ask TEXT NOT NULL DEFAULT 'owner_only',
          notifications_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS group_relay_prefs (
          group_id TEXT PRIMARY KEY,
          relay_mode TEXT NOT NULL DEFAULT 'off',
          max_steps INTEGER NOT NULL DEFAULT 4,
          token_budget INTEGER,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS group_turns (
          turn_id TEXT PRIMARY KEY,
          operation_id TEXT,
          group_id TEXT NOT NULL,
          trigger_message_id TEXT NOT NULL UNIQUE,
          relay_mode TEXT NOT NULL,
          member_snapshot_json TEXT NOT NULL,
          target_cat_ids_json TEXT NOT NULL,
          current_step INTEGER NOT NULL DEFAULT 0,
          max_steps INTEGER NOT NULL DEFAULT 4,
          token_budget INTEGER,
          tokens_used INTEGER NOT NULL DEFAULT 0,
          cancel_epoch INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          error TEXT,
          deadline_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_group_turns_group_created
          ON group_turns (group_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS group_turn_steps (
          turn_id TEXT NOT NULL,
          step_index INTEGER NOT NULL,
          cat_id TEXT NOT NULL,
          operation_key TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL CHECK(state IN ('prepared','run_started','run_completed','post_pending','posted','failed','indeterminate')),
          run_id TEXT,
          reply_text TEXT,
          reply_hash TEXT,
          posted_message_id TEXT,
          error TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(turn_id, step_index)
        );
        CREATE INDEX IF NOT EXISTS idx_group_turn_steps_turn
          ON group_turn_steps (turn_id);
        CREATE TABLE IF NOT EXISTS group_user_messages (
          group_id TEXT NOT NULL,
          message_id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_group_user_messages_group
          ON group_user_messages (group_id, created_at ASC);
        CREATE TABLE IF NOT EXISTS group_message_durations (
          message_id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL,
          cat_id TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          run_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_group_message_durations_group
          ON group_message_durations (group_id, created_at ASC);
        CREATE TABLE IF NOT EXISTS group_dispatch_log (
          operation_key TEXT PRIMARY KEY,
          turn_id TEXT NOT NULL,
          cat_id TEXT NOT NULL,
          message_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_group_dispatch_log_turn
          ON group_dispatch_log (turn_id, cat_id);
        CREATE TABLE IF NOT EXISTS automation_runtime (
          automation_id TEXT PRIMARY KEY,
          cat_id TEXT NOT NULL,
          failure_count INTEGER NOT NULL DEFAULT 0,
          paused_until_ms INTEGER,
          failure_paused INTEGER NOT NULL DEFAULT 0,
          last_triggered_at_ms INTEGER,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS automation_runs (
          run_id TEXT PRIMARY KEY,
          automation_id TEXT NOT NULL,
          cat_id TEXT NOT NULL,
          trigger_kind TEXT NOT NULL DEFAULT 'schedule',
          occurrence_at_ms INTEGER,
          status TEXT NOT NULL,
          http_status INTEGER,
          error_code TEXT,
          error_message TEXT,
          started_at_ms INTEGER NOT NULL,
          finished_at_ms INTEGER,
          duration_ms INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_started
          ON automation_runs (automation_id, started_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_automation_runs_cat_started
          ON automation_runs (cat_id, started_at_ms DESC);
      `)
        // Legacy (pre-schema_meta) guarded column top-ups kept idempotent.
        const turnColNames = sqliteColumnNames(db, 'group_turns')
        if (!turnColNames.has('token_budget')) {
          db.exec('ALTER TABLE group_turns ADD COLUMN token_budget INTEGER')
        }
        if (!turnColNames.has('tokens_used')) {
          db.exec('ALTER TABLE group_turns ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0')
        }
        if (!turnColNames.has('operation_id')) {
          db.exec('ALTER TABLE group_turns ADD COLUMN operation_id TEXT')
        }
        db.exec(
          'CREATE UNIQUE INDEX IF NOT EXISTS idx_group_turns_operation_id ON group_turns (operation_id) WHERE operation_id IS NOT NULL'
        )
        const durationColNames = sqliteColumnNames(db, 'group_message_durations')
        if (!durationColNames.has('run_id')) {
          db.exec('ALTER TABLE group_message_durations ADD COLUMN run_id TEXT')
        }

        // Unified schema_meta + versioned migration registry.
        db.exec(`
          CREATE TABLE IF NOT EXISTS schema_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            version INTEGER NOT NULL,
            min_writer_version INTEGER NOT NULL,
            updated_at TEXT NOT NULL
          )
        `)
        const metaRow = db
          .prepare('SELECT version, min_writer_version FROM schema_meta WHERE id = 1')
          .get()
        const rawStoredVersion = metaRow ? finiteIntOrNull(metaRow.version) : null
        const fromVersion = rawStoredVersion !== null && rawStoredVersion > 0 ? rawStoredVersion : 1
        const addedColumns = new Set<string>()
        const ctx: HostMetaMigrationContext = {
          fromVersion,
          nowMs,
          nowIso: nowIsoValue,
          hasColumn: (table, column) => sqliteColumnNames(db, table).has(column),
          columnAdded: (table, column) => addedColumns.has(`${table}.${column}`),
          addColumn: (table, column, ddl) => {
            const cols = sqliteColumnNames(db, table)
            if (cols.has(column)) return false
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
            addedColumns.add(`${table}.${column}`)
            return true
          },
        }
        const orderedMigrations = [...HOST_META_MIGRATIONS]
          .filter(migration => migration.version <= HOST_META_SCHEMA_VERSION)
          .sort((a, b) => a.version - b.version)
        for (const migration of orderedMigrations) {
          try {
            migration.apply(db, ctx)
          } catch (migrationErr) {
            const msg = migrationErr instanceof Error ? migrationErr.message : String(migrationErr)
            throw new Error(`[cats-host-meta] migration ${migration.id} failed: ${msg}`, {
              cause: migrationErr,
            })
          }
        }
        if (!metaRow) {
          db.prepare(
            'INSERT INTO schema_meta (id, version, min_writer_version, updated_at) VALUES (1, ?, ?, ?)'
          ).run(HOST_META_SCHEMA_VERSION, HOST_META_WRITE_FLOOR, nowIsoValue)
        } else {
          const rawFloor = finiteIntOrNull(metaRow.min_writer_version)
          const currentFloor = rawFloor !== null && rawFloor > 0 ? rawFloor : 1
          if (fromVersion !== HOST_META_SCHEMA_VERSION || currentFloor !== HOST_META_WRITE_FLOOR) {
            db.prepare(
              'UPDATE schema_meta SET version = ?, min_writer_version = ?, updated_at = ? WHERE id = 1'
            ).run(HOST_META_SCHEMA_VERSION, HOST_META_WRITE_FLOOR, nowIsoValue)
          }
        }
      })
      this.readOnly = false
      this.schemaVersion = HOST_META_SCHEMA_VERSION
      this.db = db
      // Batch C3: bound ledger growth on startup (rows older than retention).
      if (shouldPruneOnStartup) this.pruneAutomationRuns()
    } catch (err) {
      try {
        db.close()
      } catch {
        // ignore close failure; preserve migration/original error
      }
      this.db = null
      this.readOnly = false
      this.schemaVersion = 1
      throw err
    }
  }

  getSchemaVersion(): number {
    this.ensureDb()
    return this.schemaVersion
  }

  isReadOnly(): boolean {
    this.ensureDb()
    return this.readOnly
  }

  getSchemaMeta(): { version: number; minWriterVersion: number } | null {
    const db = this.ensureDb()
    if (!sqliteTableExists(db, 'schema_meta')) return null
    const row = db.prepare('SELECT version, min_writer_version FROM schema_meta WHERE id = 1').get()
    if (!row) return null
    const version = finiteIntOrNull(row.version)
    const floor = finiteIntOrNull(row.min_writer_version)
    return {
      version: version !== null ? version : 1,
      minWriterVersion: floor !== null ? floor : 1,
    }
  }

  assertWritable(): void {
    this.ensureDb()
    if (this.readOnly) {
      throw new HostMetaReadOnlyError({
        version: this.schemaVersion,
        supportedVersion: HOST_META_SCHEMA_VERSION,
        writeFloor: HOST_META_WRITE_FLOOR,
      })
    }
  }

  close(): void {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }

  private ensureDb(): SQLiteDatabase {
    if (!this.db) this.init()
    return this.db!
  }

  listTemplates(): CatsTemplatesListResponse {
    const db = this.ensureDb()
    const rows = db.prepare('SELECT * FROM custom_templates ORDER BY updated_at DESC').all()
    return {
      builtIn: BUILT_IN_CAT_TEMPLATES,
      custom: rows.map(rowToCustomTemplate),
    }
  }

  saveCustomTemplate(input: SaveCustomTemplateInput): CustomCatTemplate {
    this.assertWritable()
    assertTemplateHasNoEscalation(input as unknown as Record<string, unknown>)
    const templateId = validateId(input.template_id, 'template_id')
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    const description = typeof input.description === 'string' ? input.description.trim() : ''
    const soulPrompt = typeof input.soul_prompt === 'string' ? input.soul_prompt.trim() : ''
    if (!name) throw new Error('Template name is required')
    if (!soulPrompt) throw new Error('Template soul_prompt is required')

    const effort =
      input.default_effort && VALID_EFFORTS.has(input.default_effort) ? input.default_effort : null
    const version = typeof input.version === 'string' && input.version.trim() ? input.version.trim() : '1.0.0'
    const updatedAt = nowIso()

    const db = this.ensureDb()
    db.prepare(`
      INSERT INTO custom_templates (template_id, name, description, soul_prompt, default_effort, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(template_id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        soul_prompt = excluded.soul_prompt,
        default_effort = excluded.default_effort,
        version = excluded.version,
        updated_at = excluded.updated_at
    `).run(templateId, name, description, soulPrompt, effort, version, updatedAt)

    return {
      template_id: templateId,
      name,
      description,
      soul_prompt: soulPrompt,
      default_effort: effort,
      version,
      updated_at: updatedAt,
    }
  }

  deleteCustomTemplate(templateId: string): boolean {
    this.assertWritable()
    const id = validateId(templateId, 'template_id')
    const db = this.ensureDb()
    const info = db.prepare('DELETE FROM custom_templates WHERE template_id = ?').run(id)
    return info.changes > 0
  }

  listCatMeta(): CatMetaRecord[] {
    const db = this.ensureDb()
    const rows = db.prepare('SELECT * FROM cat_meta ORDER BY updated_at DESC').all()
    return rows.map(rowToCatMeta)
  }

  getCatMeta(catId: string): CatMetaRecord | null {
    const id = validateId(catId, 'cat_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM cat_meta WHERE cat_id = ?').get(id)
    return row ? rowToCatMeta(row) : null
  }

  /**
   * Wave 5 B-META-C: raw `cat_meta.permission_mode` lookup.
   * Returns the stored TEXT verbatim (including an illegal/hand-edited value so the
   * upper resolver can fail closed and report downgraded=true) or null when the cat
   * row / column is absent or the cell is NULL. Never throws on a read-only DB that
   * predates the column.
   */
  getCatPermissionMode(catId: string): string | null {
    const id = validateId(catId, 'cat_id')
    const db = this.ensureDb()
    if (!sqliteTableExists(db, 'cat_meta')) return null
    if (!sqliteColumnNames(db, 'cat_meta').has('permission_mode')) return null
    const row = db.prepare('SELECT permission_mode FROM cat_meta WHERE cat_id = ?').get(id)
    if (!row) return null
    return typeof row.permission_mode === 'string' ? row.permission_mode : null
  }

  /**
   * Wave 5 B-META-C: update `cat_meta.permission_mode` for an existing cat row.
   * `permissionMode` must be a string (five-tier or legacy three-tier value, or any
   * raw TEXT — semantic validation is intentionally left to the upper resolver) or
   * null to clear/inherit. Stores the value verbatim: no trimming, truncation or
   * silent downgrade. Returns false when no cat_meta row exists (nothing created).
   * Does not touch `updated_at` so changing a permission tier does not reorder the
   * cat list. Fails closed with HostMetaReadOnlyError on read-only stores.
   */
  setCatPermissionMode(catId: string, permissionMode: string | null): boolean {
    this.assertWritable()
    const id = validateId(catId, 'cat_id')
    if (permissionMode !== null && typeof permissionMode !== 'string') {
      throw new Error('permission_mode must be a string or null')
    }
    const db = this.ensureDb()
    const info = db
      .prepare('UPDATE cat_meta SET permission_mode = ? WHERE cat_id = ?')
      .run(permissionMode, id)
    return Number(info?.changes ?? 0) > 0
  }

  upsertCatMeta(input: UpsertCatMetaInput): CatMetaRecord {
    this.assertWritable()
    const catId = validateId(input.cat_id, 'cat_id')
    const db = this.ensureDb()
    const existing = this.getCatMeta(catId)
    const updatedAt = nowIso()

    const avatarHash = input.avatar_hash !== undefined ? (input.avatar_hash ?? null) : (existing?.avatar_hash ?? null)
    const templateId = input.template_id !== undefined ? (input.template_id ?? null) : (existing?.template_id ?? null)
    const templateVersion =
      input.template_version !== undefined ? (input.template_version ?? null) : (existing?.template_version ?? null)
    const soulPending =
      input.soul_pending !== undefined ? (input.soul_pending ? 1 : 0) : (existing?.soul_pending ?? 0)
    const metadataPending =
      input.metadata_pending !== undefined ? (input.metadata_pending ? 1 : 0) : (existing?.metadata_pending ?? 0)

    db.prepare(`
      INSERT INTO cat_meta (cat_id, avatar_hash, template_id, template_version, soul_pending, metadata_pending, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cat_id) DO UPDATE SET
        avatar_hash = excluded.avatar_hash,
        template_id = excluded.template_id,
        template_version = excluded.template_version,
        soul_pending = excluded.soul_pending,
        metadata_pending = excluded.metadata_pending,
        updated_at = excluded.updated_at
    `).run(catId, avatarHash, templateId, templateVersion, soulPending, metadataPending, updatedAt)

    return {
      cat_id: catId,
      avatar_hash: avatarHash,
      template_id: templateId,
      template_version: templateVersion,
      soul_pending: soulPending,
      metadata_pending: metadataPending,
      updated_at: updatedAt,
    }
  }

  uploadAvatarBytes(input: UploadAvatarBytesInput): UploadAvatarResult {
    this.assertWritable()
    const { buf, detected } = decodeStrictAvatarBase64(input.base64, input.mimeType)
    this.ensureDb()

    const hash = createHash('sha256').update(buf).digest('hex')
    const targetPath = join(this.avatarsDir, `${hash}.${detected.ext}`)
    if (!existsSync(targetPath)) {
      writeFileSync(targetPath, buf)
    }

    return {
      avatar_hash: hash,
      mimeType: detected.mimeType,
      dataUrl: `data:${detected.mimeType};base64,${buf.toString('base64')}`,
    }
  }

  uploadAvatar(input: UploadAvatarInput): UploadAvatarResult {
    this.assertWritable()
    const rawTarget = validateId(input.catId, 'catId')
    const result = this.uploadAvatarBytes({ base64: input.base64, mimeType: input.mimeType })
    const db = this.ensureDb()

    if (rawTarget.startsWith('group:')) {
      const groupId = validateId(rawTarget.slice('group:'.length), 'group_id')
      this.upsertGroupMeta({
        group_id: groupId,
        avatar_hash: result.avatar_hash,
        preset_avatar_id: null,
      })
      return result
    }

    const previous = this.getCatMeta(rawTarget)
    this.upsertCatMeta({ cat_id: rawTarget, avatar_hash: result.avatar_hash })

    if (previous?.avatar_hash && previous.avatar_hash !== result.avatar_hash && SHA256_HEX_RE.test(previous.avatar_hash)) {
      this.removeAvatarFileIfUnreferenced(previous.avatar_hash, db)
    }

    return result
  }

  listGroupMeta(): GroupMetaRecord[] {
    const db = this.ensureDb()
    const rows = db.prepare('SELECT * FROM group_meta ORDER BY updated_at DESC').all()
    return rows.map(rowToGroupMeta)
  }

  getGroupMeta(groupId: string): GroupMetaRecord | null {
    const id = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_meta WHERE group_id = ?').get(id)
    return row ? rowToGroupMeta(row) : null
  }

  upsertGroupMeta(input: UpsertGroupMetaInput): GroupMetaRecord {
    this.assertWritable()
    const groupId = validateId(input.group_id, 'group_id')
    const db = this.ensureDb()
    const existing = this.getGroupMeta(groupId)
    const updatedAt = nowIso()

    const avatarHash = input.avatar_hash !== undefined ? (input.avatar_hash ?? null) : (existing?.avatar_hash ?? null)
    const presetAvatarId =
      input.preset_avatar_id !== undefined ? (input.preset_avatar_id ?? null) : (existing?.preset_avatar_id ?? null)

    db.prepare(`
      INSERT INTO group_meta (group_id, avatar_hash, preset_avatar_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        avatar_hash = excluded.avatar_hash,
        preset_avatar_id = excluded.preset_avatar_id,
        updated_at = excluded.updated_at
    `).run(groupId, avatarHash, presetAvatarId, updatedAt)

    if (existing?.avatar_hash && existing.avatar_hash !== avatarHash && SHA256_HEX_RE.test(existing.avatar_hash)) {
      this.removeAvatarFileIfUnreferenced(existing.avatar_hash, db)
    }

    return {
      group_id: groupId,
      avatar_hash: avatarHash,
      preset_avatar_id: presetAvatarId,
      updated_at: updatedAt,
    }
  }

  deleteGroupMeta(groupId: string): boolean {
    this.assertWritable()
    const id = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const existing = this.getGroupMeta(id)
    if (!existing) return false

    const info = db.prepare('DELETE FROM group_meta WHERE group_id = ?').run(id)
    if (existing.avatar_hash && SHA256_HEX_RE.test(existing.avatar_hash)) {
      this.removeAvatarFileIfUnreferenced(existing.avatar_hash, db)
    }
    return info.changes > 0
  }

  getAvatarDataUrl(hash: string): string | null {
    if (typeof hash !== 'string' || !SHA256_HEX_RE.test(hash)) {
      return null
    }
    this.ensureDb()
    const candidates: Array<{ ext: 'png' | 'jpg' | 'webp'; mime: string }> = [
      { ext: 'png', mime: 'image/png' },
      { ext: 'jpg', mime: 'image/jpeg' },
      { ext: 'webp', mime: 'image/webp' },
    ]
    for (const c of candidates) {
      const filePath = join(this.avatarsDir, `${hash}.${c.ext}`)
      if (existsSync(filePath)) {
        const buf = readFileSync(filePath)
        return `data:${c.mime};base64,${buf.toString('base64')}`
      }
    }
    return null
  }

  deleteCatMeta(catId: string): boolean {
    this.assertWritable()
    const id = validateId(catId, 'cat_id')
    const db = this.ensureDb()
    db.prepare('DELETE FROM cat_preferences WHERE cat_id = ?').run(id)
    const existing = this.getCatMeta(id)
    if (!existing) return false

    const info = db.prepare('DELETE FROM cat_meta WHERE cat_id = ?').run(id)
    if (existing.avatar_hash && SHA256_HEX_RE.test(existing.avatar_hash)) {
      this.removeAvatarFileIfUnreferenced(existing.avatar_hash, db)
    }
    return info.changes > 0
  }

  getCatPreferences(catId: string): CatPreferences {
    const id = validateId(catId, 'cat_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM cat_preferences WHERE cat_id = ?').get(id)
    if (row) return rowToCatPreferences(row)
    return {
      cat_id: id,
      ...DEFAULT_CAT_PREFERENCES,
      notifications: { ...DEFAULT_CAT_NOTIFICATION_PREFS },
      updated_at: '',
    }
  }

  updateCatPreferences(input: UpdateCatPreferencesInput): CatPreferences {
    this.assertWritable()
    const id = validateId(input?.cat_id, 'cat_id')
    const existing = this.getCatPreferences(id)
    const db = this.ensureDb()

    let memoryMaintenance = existing.memory_maintenance_enabled
    if (input.memory_maintenance_enabled !== undefined) {
      if (typeof input.memory_maintenance_enabled !== 'boolean') {
        throw new Error('memory_maintenance_enabled must be a boolean')
      }
      memoryMaintenance = input.memory_maintenance_enabled
    }

    let staleAfterDays = existing.stale_after_days
    if (input.stale_after_days !== undefined) {
      if (![3, 5, 7, 14].includes(input.stale_after_days)) {
        throw new Error('stale_after_days must be one of 3, 5, 7, 14')
      }
      staleAfterDays = input.stale_after_days as CatStaleAfterDays
    }

    let whoCanAsk = existing.who_can_ask
    if (input.who_can_ask !== undefined) {
      if (input.who_can_ask !== 'owner_only' && input.who_can_ask !== 'group_members') {
        throw new Error('who_can_ask must be owner_only or group_members')
      }
      whoCanAsk = input.who_can_ask
    }

    const notifications: CatNotificationPrefs = { ...existing.notifications }
    if (input.notifications !== undefined) {
      if (!input.notifications || typeof input.notifications !== 'object') {
        throw new Error('notifications must be an object')
      }
      for (const key of ['muted', 'needs_permission', 'task_completed', 'task_failed'] as const) {
        const value = input.notifications[key]
        if (value !== undefined) {
          if (typeof value !== 'boolean') throw new Error(`notifications.${key} must be a boolean`)
          notifications[key] = value
        }
      }
    }

    const updatedAt = nowIso()
    db.prepare(`
      INSERT INTO cat_preferences (
        cat_id, memory_maintenance_enabled, stale_after_days, who_can_ask,
        notifications_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(cat_id) DO UPDATE SET
        memory_maintenance_enabled = excluded.memory_maintenance_enabled,
        stale_after_days = excluded.stale_after_days,
        who_can_ask = excluded.who_can_ask,
        notifications_json = excluded.notifications_json,
        updated_at = excluded.updated_at
    `).run(
      id,
      memoryMaintenance ? 1 : 0,
      staleAfterDays,
      whoCanAsk,
      JSON.stringify(notifications),
      updatedAt
    )

    return {
      cat_id: id,
      memory_maintenance_enabled: memoryMaintenance,
      stale_after_days: staleAfterDays,
      who_can_ask: whoCanAsk,
      notifications,
      updated_at: updatedAt,
    }
  }

  reconcileOrphans(liveCatIds: string[]): ReconcileOrphansResult {
    this.assertWritable()
    const db = this.ensureDb()
    const liveSet = new Set(liveCatIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
    const allRows = this.listCatMeta()
    const deletedCatIds: string[] = []

    const tx = db.transaction(() => {
      const delStmt = db.prepare('DELETE FROM cat_meta WHERE cat_id = ?')
      const delPrefsStmt = db.prepare('DELETE FROM cat_preferences WHERE cat_id = ?')
      for (const row of allRows) {
        if (!liveSet.has(row.cat_id)) {
          delStmt.run(row.cat_id)
          delPrefsStmt.run(row.cat_id)
          deletedCatIds.push(row.cat_id)
        }
      }
    })
    tx()

    const removedAvatars = this.gcUnreferencedAvatars(db)
    return { deletedCatIds, removedAvatars }
  }

  // —— Batch G1: Host-owned marker for human-authored group messages ——

  markGroupUserMessage(groupId: string, messageId: string): void {
    this.assertWritable()
    const gid = validateId(groupId, 'group_id')
    const mid = validateId(messageId, 'message_id')
    const db = this.ensureDb()
    db.prepare(
      `INSERT INTO group_user_messages (group_id, message_id, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET group_id = excluded.group_id`
    ).run(gid, mid, nowIso())
  }

  listGroupUserMessages(groupId: string): string[] {
    const gid = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const rows = db
      .prepare('SELECT message_id FROM group_user_messages WHERE group_id = ? ORDER BY created_at ASC')
      .all(gid)
    return rows.map(row => String(row.message_id))
  }

  // —— Batch P7 G2-2: Host-side per-message step duration for group replies ——

  recordGroupMessageDuration(params: {
    groupId: string
    messageId: string
    catId: string
    durationMs: number
    runId?: string | null
  }): void {
    this.assertWritable()
    const groupId = validateId(params.groupId, 'group_id')
    const messageId = validateId(params.messageId, 'message_id')
    const catId = validateId(params.catId, 'cat_id')
    const durationMs =
      typeof params.durationMs === 'number' && Number.isFinite(params.durationMs) && params.durationMs >= 0
        ? Math.round(params.durationMs)
        : 0
    const runId =
      typeof params.runId === 'string' && params.runId.trim() && params.runId.length <= 200 ? params.runId.trim() : null
    const db = this.ensureDb()
    db.prepare(
      `INSERT INTO group_message_durations (message_id, group_id, cat_id, duration_ms, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         group_id = excluded.group_id,
         cat_id = excluded.cat_id,
         duration_ms = excluded.duration_ms,
         run_id = COALESCE(excluded.run_id, group_message_durations.run_id),
         created_at = excluded.created_at`
    ).run(messageId, groupId, catId, durationMs, runId, nowIso())
  }

  listGroupMessageDurations(groupId: string): Record<string, number> {
    const gid = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const rows = db
      .prepare(
        'SELECT message_id, duration_ms FROM group_message_durations WHERE group_id = ? ORDER BY created_at ASC'
      )
      .all(gid)
    const out: Record<string, number> = {}
    for (const row of rows) {
      const durationMs = Number(row.duration_ms)
      if (Number.isFinite(durationMs) && durationMs >= 0) {
        out[String(row.message_id)] = durationMs
      }
    }
    return out
  }

  /** Existing `group_message_durations` rows may also carry the run_id that produced the reply. */
  listGroupMessageRuns(groupId: string): Record<string, string> {
    const gid = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const rows = db
      .prepare(
        'SELECT message_id, run_id FROM group_message_durations WHERE group_id = ? AND run_id IS NOT NULL ORDER BY created_at ASC'
      )
      .all(gid)
    const out: Record<string, string> = {}
    for (const row of rows) {
      const runId = typeof row.run_id === 'string' ? row.run_id.trim() : ''
      if (runId) out[String(row.message_id)] = runId
    }
    return out
  }

  // —— Phase 2 Slice P2-3a: Group Relay Prefs & GroupTurn State ——

  getGroupRelayPrefs(groupId: string): GroupRelayPrefs {
    const id = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_relay_prefs WHERE group_id = ?').get(id)
    if (!row) {
      return {
        group_id: id,
        relay_mode: 'off',
        max_steps: DEFAULT_RELAY_STEPS,
        token_budget: null,
        updated_at: '',
      }
    }
    return rowToGroupRelayPrefs(row)
  }

  setGroupRelayPrefs(input: SetGroupRelayPrefsInput): GroupRelayPrefs {
    this.assertWritable()
    const groupId = validateId(input.group_id, 'group_id')
    if (!VALID_RELAY_MODES.has(input.relay_mode)) {
      throw new Error(`Unsupported relay_mode: ${String(input.relay_mode)}`)
    }
    let maxSteps = DEFAULT_RELAY_STEPS
    if (input.max_steps !== undefined) {
      if (!Number.isInteger(input.max_steps) || input.max_steps < 1 || input.max_steps > MAX_RELAY_STEPS) {
        throw new Error(`max_steps must be an integer between 1 and ${MAX_RELAY_STEPS}`)
      }
      maxSteps = input.max_steps
    }
    let tokenBudget: number | null = null
    if (input.token_budget !== undefined && input.token_budget !== null) {
      if (!Number.isInteger(input.token_budget) || input.token_budget < 1) {
        throw new Error('token_budget must be a positive integer or null')
      }
      tokenBudget = input.token_budget
    }

    const updatedAt = nowIso()
    const db = this.ensureDb()
    db.prepare(`
      INSERT INTO group_relay_prefs (group_id, relay_mode, max_steps, token_budget, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        relay_mode = excluded.relay_mode,
        max_steps = excluded.max_steps,
        token_budget = excluded.token_budget,
        updated_at = excluded.updated_at
    `).run(groupId, input.relay_mode, maxSteps, tokenBudget, updatedAt)

    return {
      group_id: groupId,
      relay_mode: input.relay_mode,
      max_steps: maxSteps,
      token_budget: tokenBudget,
      updated_at: updatedAt,
    }
  }

  getGroupTurn(turnId: string): GroupTurnRecord | null {
    const id = validateId(turnId, 'turn_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(id)
    return row ? rowToGroupTurn(row) : null
  }

  getGroupTurnByTriggerMessageId(triggerMessageId: string): GroupTurnRecord | null {
    const id = validateId(triggerMessageId, 'trigger_message_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_turns WHERE trigger_message_id = ?').get(id)
    return row ? rowToGroupTurn(row) : null
  }

  findTurnByOperationId(operationId: string): GroupTurnRecord | null {
    const id = validateId(operationId, 'operation_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_turns WHERE operation_id = ?').get(id)
    return row ? rowToGroupTurn(row) : null
  }

  getGroupTurnOperationId(turnId: string): string | null {
    const id = validateId(turnId, 'turn_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT operation_id FROM group_turns WHERE turn_id = ?').get(id)
    return row && typeof row.operation_id === 'string' && row.operation_id ? row.operation_id : null
  }

  /**
   * Bind a durable idempotency operation_id to an existing turn. Idempotent for
   * the same value; refuses to overwrite a different existing operation_id or
   * steal a key owned by another turn.
   */
  updateTurnOperationId(turnId: string, operationId: string): GroupTurnRecord | null {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    const oid = validateId(operationId, 'operation_id')
    const db = this.ensureDb()
    const tx = db.transaction((): GroupTurnRecord | null => {
      const existing = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(tid)
      if (!existing) return null
      const current =
        typeof existing.operation_id === 'string' && existing.operation_id ? existing.operation_id : null
      if (current === oid) return rowToGroupTurn(existing)
      if (current !== null) return null
      const owner = db.prepare('SELECT turn_id FROM group_turns WHERE operation_id = ?').get(oid)
      if (owner && String(owner.turn_id) !== tid) return null
      db.prepare('UPDATE group_turns SET operation_id = ?, updated_at = ? WHERE turn_id = ? AND operation_id IS NULL').run(
        oid,
        nowIso(),
        tid
      )
      const updated = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(tid)
      return updated ? rowToGroupTurn(updated) : null
    })
    try {
      return tx()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('UNIQUE') || msg.includes('CONSTRAINT')) return null
      throw err
    }
  }

  listGroupTurns(groupId: string, limit = 20): GroupTurnRecord[] {
    const id = validateId(groupId, 'group_id')
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
    const db = this.ensureDb()
    const rows = db
      .prepare('SELECT * FROM group_turns WHERE group_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(id, safeLimit)
    return rows.map(rowToGroupTurn)
  }

  createGroupTurnIfAbsent(params: {
    turnId: string
    operationId?: string | null
    groupId: string
    triggerMessageId: string
    relayMode: GroupRelayMode
    memberSnapshot: GroupTurnMemberSnapshot[]
    targetCatIds: string[]
    maxSteps: number
    tokenBudget?: number | null
    status: GroupTurnStatus
    error?: string | null
    deadlineAt: string
  }): { turn: GroupTurnRecord; created: boolean } {
    this.assertWritable()
    const turnId = validateId(params.turnId, 'turn_id')
    const operationId =
      params.operationId === undefined || params.operationId === null
        ? null
        : validateId(params.operationId, 'operation_id')
    const groupId = validateId(params.groupId, 'group_id')
    const triggerMessageId = validateId(params.triggerMessageId, 'trigger_message_id')
    const tokenBudget =
      typeof params.tokenBudget === 'number' && Number.isFinite(params.tokenBudget) && params.tokenBudget > 0
        ? Math.floor(params.tokenBudget)
        : null
    const db = this.ensureDb()

    const tx = db.transaction((): { turn: GroupTurnRecord; created: boolean } => {
      if (operationId) {
        const existingByOperation = db.prepare('SELECT * FROM group_turns WHERE operation_id = ?').get(operationId)
        if (existingByOperation) {
          return { turn: rowToGroupTurn(existingByOperation), created: false }
        }
      }
      const existing = db.prepare('SELECT * FROM group_turns WHERE trigger_message_id = ?').get(triggerMessageId)
      if (existing) {
        return { turn: rowToGroupTurn(existing), created: false }
      }
      const now = nowIso()
      const memberJson = JSON.stringify(params.memberSnapshot)
      const targetJson = JSON.stringify(params.targetCatIds)
      const errorText = params.error ?? null
      db.prepare(`
        INSERT INTO group_turns (
          turn_id, operation_id, group_id, trigger_message_id, relay_mode,
          member_snapshot_json, target_cat_ids_json,
          current_step, max_steps, token_budget, tokens_used, cancel_epoch, status, error,
          deadline_at, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 0, ?, ?, ?, ?, ?)
      `).run(
        turnId,
        operationId,
        groupId,
        triggerMessageId,
        params.relayMode,
        memberJson,
        targetJson,
        params.maxSteps,
        tokenBudget,
        params.status,
        errorText,
        params.deadlineAt,
        now,
        now
      )
      return {
        turn: {
          turn_id: turnId,
          group_id: groupId,
          trigger_message_id: triggerMessageId,
          relay_mode: params.relayMode,
          member_snapshot: params.memberSnapshot,
          target_cat_ids: params.targetCatIds,
          current_step: 0,
          max_steps: params.maxSteps,
          token_budget: tokenBudget,
          tokens_used: 0,
          cancel_epoch: 0,
          status: params.status,
          error: errorText,
          deadline_at: params.deadlineAt,
          created_at: now,
          updated_at: now,
        },
        created: true,
      }
    })
    try {
      return tx()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('UNIQUE') || msg.includes('CONSTRAINT')) {
        if (operationId) {
          const existingByOperation = db.prepare('SELECT * FROM group_turns WHERE operation_id = ?').get(operationId)
          if (existingByOperation) return { turn: rowToGroupTurn(existingByOperation), created: false }
        }
        const existingByTrigger = db.prepare('SELECT * FROM group_turns WHERE trigger_message_id = ?').get(triggerMessageId)
        if (existingByTrigger) return { turn: rowToGroupTurn(existingByTrigger), created: false }
      }
      throw err
    }
  }

  updateGroupTurnStep(
    turnId: string,
    expectedCancelEpoch: number,
    currentStep: number,
    status?: GroupTurnStatus,
    tokensUsed?: number
  ): GroupTurnRecord | null {
    this.assertWritable()
    const id = validateId(turnId, 'turn_id')
    const db = this.ensureDb()
    const now = nowIso()
    const hasTokens = typeof tokensUsed === 'number' && Number.isFinite(tokensUsed) && tokensUsed >= 0
    if (status && hasTokens) {
      db.prepare(
        'UPDATE group_turns SET current_step = ?, status = ?, tokens_used = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
      ).run(currentStep, status, Math.floor(tokensUsed), now, id, expectedCancelEpoch)
    } else if (status) {
      db.prepare(
        'UPDATE group_turns SET current_step = ?, status = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
      ).run(currentStep, status, now, id, expectedCancelEpoch)
    } else if (hasTokens) {
      db.prepare(
        'UPDATE group_turns SET current_step = ?, tokens_used = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
      ).run(currentStep, Math.floor(tokensUsed), now, id, expectedCancelEpoch)
    } else {
      db.prepare(
        'UPDATE group_turns SET current_step = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
      ).run(currentStep, now, id, expectedCancelEpoch)
    }
    return this.getGroupTurn(id)
  }

  finishGroupTurn(
    turnId: string,
    status: GroupTurnStatus,
    error: string | null = null,
    expectedCancelEpoch?: number,
    tokensUsed?: number
  ): GroupTurnRecord | null {
    this.assertWritable()
    const id = validateId(turnId, 'turn_id')
    const db = this.ensureDb()
    const now = nowIso()
    const hasTokens = typeof tokensUsed === 'number' && Number.isFinite(tokensUsed) && tokensUsed >= 0
    if (expectedCancelEpoch !== undefined && hasTokens) {
      db.prepare(
        'UPDATE group_turns SET status = ?, error = ?, tokens_used = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
      ).run(status, error, Math.floor(tokensUsed), now, id, expectedCancelEpoch)
    } else if (expectedCancelEpoch !== undefined) {
      db.prepare(
        'UPDATE group_turns SET status = ?, error = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
      ).run(status, error, now, id, expectedCancelEpoch)
    } else if (hasTokens) {
      db.prepare(
        'UPDATE group_turns SET status = ?, error = ?, tokens_used = ?, updated_at = ? WHERE turn_id = ?'
      ).run(status, error, Math.floor(tokensUsed), now, id)
    } else {
      db.prepare('UPDATE group_turns SET status = ?, error = ?, updated_at = ? WHERE turn_id = ?').run(
        status,
        error,
        now,
        id
      )
    }
    return this.getGroupTurn(id)
  }

  cancelGroupTurn(turnId: string): GroupTurnRecord | null {
    this.assertWritable()
    const id = validateId(turnId, 'turn_id')
    const db = this.ensureDb()
    const tx = db.transaction((): GroupTurnRecord | null => {
      const existing = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(id)
      if (!existing) return null
      const now = nowIso()
      db.prepare(
        "UPDATE group_turns SET cancel_epoch = cancel_epoch + 1, status = 'cancelled', updated_at = ? WHERE turn_id = ?"
      ).run(now, id)
      const updated = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(id)
      return updated ? rowToGroupTurn(updated) : null
    })
    return tx()
  }

  cancelGroupTurnsByGroup(groupId: string): GroupTurnRecord[] {
    this.assertWritable()
    const id = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const tx = db.transaction((): GroupTurnRecord[] => {
      const activeRows = db
        .prepare("SELECT turn_id FROM group_turns WHERE group_id = ? AND status IN ('pending', 'running')")
        .all(id)
      if (activeRows.length === 0) return []
      const now = nowIso()
      db.prepare(
        "UPDATE group_turns SET cancel_epoch = cancel_epoch + 1, status = 'cancelled', updated_at = ? WHERE group_id = ? AND status IN ('pending', 'running')"
      ).run(now, id)
      const ids = activeRows.map(r => String(r.turn_id))
      return ids
        .map(turnId => db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(turnId))
        .filter((r): r is Record<string, unknown> => Boolean(r))
        .map(rowToGroupTurn)
    })
    return tx()
  }

  // —— Batch F3: durable per-step group turn journal ——

  beginTurnStep(input: BeginTurnStepInput): GroupTurnStepRecord
  beginTurnStep(
    turnId: string,
    stepIndex: number,
    catId: string,
    options?: { operationKey?: string; runId?: string | null }
  ): GroupTurnStepRecord
  beginTurnStep(
    inputOrTurnId: BeginTurnStepInput | string,
    stepIndexArg?: number,
    catIdArg?: string,
    optionsArg?: { operationKey?: string; runId?: string | null }
  ): GroupTurnStepRecord {
    this.assertWritable()
    let rawTurnId: unknown
    let rawStepIndex: unknown
    let rawCatId: unknown
    let rawOperationKey: unknown
    let rawRunId: unknown
    if (typeof inputOrTurnId === 'object' && inputOrTurnId !== null) {
      rawTurnId = inputOrTurnId.turnId
      rawStepIndex = inputOrTurnId.stepIndex
      rawCatId = inputOrTurnId.catId
      rawOperationKey = inputOrTurnId.operationKey
      rawRunId = inputOrTurnId.runId
    } else {
      rawTurnId = inputOrTurnId
      rawStepIndex = stepIndexArg
      rawCatId = catIdArg
      rawOperationKey = optionsArg?.operationKey
      rawRunId = optionsArg?.runId
    }
    const turnId = validateId(rawTurnId, 'turn_id')
    const stepIndex = validateStepIndex(rawStepIndex)
    const catId = validateId(rawCatId, 'cat_id')
    const operationKey =
      rawOperationKey === undefined || rawOperationKey === null
        ? validateId(defaultStepOperationKey(turnId, stepIndex, catId), 'operation_key')
        : validateId(rawOperationKey, 'operation_key')
    const runId = normalizeNullableText(rawRunId, 200)
    // Legacy entry keeps its exact contract and delegates to the recorded variant
    // (which adds reply_order allocation + intent journaling atomically).
    return this.beginTurnStepRecordedImpl(turnId, stepIndex, catId, { operationKey, runId })
  }

  /**
   * P0C §4.6: transactionized step begin. Allocates one global monotonic
   * reply_order + inserts a group_reply_intents row the first time a (turn, step)
   * is opened; re-entry returns the existing step without consuming a new order.
   */
  beginTurnStepRecorded(turnId: string, stepIndex: number, catId: string): GroupTurnStepRecord {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    const idx = validateStepIndex(stepIndex)
    const cid = validateId(catId, 'cat_id')
    return this.beginTurnStepRecordedImpl(tid, idx, cid, {})
  }

  private beginTurnStepRecordedImpl(
    turnId: string,
    stepIndex: number,
    catId: string,
    options: { operationKey?: string | null; runId?: string | null }
  ): GroupTurnStepRecord {
    const operationKey =
      options.operationKey === undefined || options.operationKey === null
        ? validateId(defaultStepOperationKey(turnId, stepIndex, catId), 'operation_key')
        : validateId(options.operationKey, 'operation_key')
    const runId = normalizeNullableText(options.runId, 200)
    const db = this.ensureDb()
    const tx = () =>
      runReplyOrderTransaction(db, (): GroupTurnStepRecord => {
        const existing = db
          .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
          .get(turnId, stepIndex)
        if (existing) {
          // Backfill reply_order on legacy-created steps without consuming a new order.
          const existingOrder = finiteIntOrNull(existing.reply_order)
          if (existingOrder !== null) return rowToGroupTurnStep(existing)
          const intent = db
            .prepare('SELECT reply_order FROM group_reply_intents WHERE turn_id = ? AND step_index = ?')
            .get(turnId, stepIndex)
          const intentOrder = finiteIntOrNull(intent?.reply_order)
          if (intentOrder !== null) {
            db.prepare(
              'UPDATE group_turn_steps SET reply_order = ? WHERE turn_id = ? AND step_index = ? AND reply_order IS NULL'
            ).run(intentOrder, turnId, stepIndex)
            const refreshed = db
              .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
              .get(turnId, stepIndex)
            return rowToGroupTurnStep(refreshed ?? existing)
          }
          return rowToGroupTurnStep(existing)
        }
        const existingByKey = db
          .prepare('SELECT * FROM group_turn_steps WHERE operation_key = ?')
          .get(operationKey)
        if (existingByKey) return rowToGroupTurnStep(existingByKey)
        const nowMs = Date.now()
        const nowIsoValue = isoFromMs(nowMs)
        const turnRow = db.prepare('SELECT group_id FROM group_turns WHERE turn_id = ?').get(turnId)
        const groupId = turnRow ? String(turnRow.group_id ?? '') : ''
        const existingIntent = db
          .prepare('SELECT reply_order FROM group_reply_intents WHERE turn_id = ? AND step_index = ?')
          .get(turnId, stepIndex)
        let replyOrder = finiteIntOrNull(existingIntent?.reply_order)
        if (replyOrder === null) {
          replyOrder = allocateReplyOrder(db, nowMs)
          db.prepare(
            `INSERT INTO group_reply_intents
               (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
             VALUES (?, ?, ?, ?, ?, NULL, 0, ?)`
          ).run(replyOrder, groupId, turnId, stepIndex, catId, nowIsoValue)
        }
        db.prepare(`
          INSERT INTO group_turn_steps (
            turn_id, step_index, cat_id, operation_key, state, run_id,
            reply_text, reply_hash, posted_message_id, error, updated_at, reply_order
          ) VALUES (?, ?, ?, ?, 'prepared', ?, NULL, NULL, NULL, NULL, ?, ?)
        `).run(turnId, stepIndex, catId, operationKey, runId, nowMs, replyOrder)
        if (turnRow) {
          db.prepare(
            `UPDATE group_turns
                SET reply_order = COALESCE(reply_order, ?), current_step = ?, updated_at = ?
              WHERE turn_id = ?`
          ).run(replyOrder, stepIndex, nowIsoValue, turnId)
        }
        const created = db
          .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
          .get(turnId, stepIndex)
        if (!created) throw new Error('failed to create group turn step')
        return rowToGroupTurnStep(created)
      })
    try {
      return tx()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('UNIQUE') || msg.includes('CONSTRAINT')) {
        const existingByKey = db
          .prepare('SELECT * FROM group_turn_steps WHERE operation_key = ?')
          .get(operationKey)
        if (existingByKey) return rowToGroupTurnStep(existingByKey)
        const existing = db
          .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
          .get(turnId, stepIndex)
        if (existing) return rowToGroupTurnStep(existing)
      }
      throw err
    }
  }

  markStepState(
    turnId: string,
    stepIndex: number,
    state: GroupTurnStepState,
    patch: MarkStepStatePatch = {}
  ): GroupTurnStepRecord | null {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    const idx = validateStepIndex(stepIndex)
    const nextState = validateStepState(state)
    const db = this.ensureDb()
    const tx = db.transaction((): GroupTurnStepRecord | null => {
      const existing = db
        .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
        .get(tid, idx)
      if (!existing) return null
      const currentState = String(existing.state ?? 'prepared')
      // Terminal step states are immutable: repeated/late calls are idempotent no-ops.
      if (TERMINAL_GROUP_TURN_STEP_STATES.has(currentState)) {
        return rowToGroupTurnStep(existing)
      }
      const runId =
        patch.runId !== undefined ? normalizeNullableText(patch.runId, 200) : existing.run_id
      const replyText =
        patch.replyText !== undefined ? normalizeReplyText(patch.replyText) : existing.reply_text
      const replyHash =
        patch.replyHash !== undefined ? normalizeReplyHash(patch.replyHash) : existing.reply_hash
      const postedMessageId =
        patch.postedMessageId !== undefined
          ? normalizeNullableText(patch.postedMessageId, 200)
          : existing.posted_message_id
      const error =
        patch.error !== undefined ? normalizeNullableText(patch.error, 1000) : existing.error
      const nowMs = Date.now()
      db.prepare(`
        UPDATE group_turn_steps
        SET state = ?, run_id = ?, reply_text = ?, reply_hash = ?, posted_message_id = ?, error = ?, updated_at = ?
        WHERE turn_id = ? AND step_index = ?
          AND state NOT IN ('posted', 'failed', 'indeterminate')
      `).run(
        nextState,
        runId ?? null,
        replyText ?? null,
        replyHash ?? null,
        postedMessageId ?? null,
        error ?? null,
        nowMs,
        tid,
        idx
      )
      const updated = db
        .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
        .get(tid, idx)
      return updated ? rowToGroupTurnStep(updated) : rowToGroupTurnStep(existing)
    })
    return tx()
  }

  claimStepPost(
    turnId: string,
    stepIndex: number,
    catId: string,
    input: {
      operationKey?: string
      runId?: string | null
      replyText?: string | null
      replyHash?: string | null
    } = {}
  ): GroupTurnStepRecord | null {
    this.beginTurnStep(turnId, stepIndex, catId, {
      operationKey: input.operationKey,
      runId: input.runId,
    })
    return this.markStepState(turnId, stepIndex, 'post_pending', {
      runId: input.runId,
      replyText: input.replyText,
      replyHash: input.replyHash,
    })
  }

  markStepPosted(
    turnId: string,
    stepIndex: number,
    postedMessageId?: string | null,
    patch: MarkStepStatePatch = {}
  ): GroupTurnStepRecord | null {
    return this.markStepState(turnId, stepIndex, 'posted', {
      ...patch,
      postedMessageId:
        postedMessageId !== undefined ? postedMessageId : patch.postedMessageId,
    })
  }

  markStepIndeterminate(
    turnId: string,
    stepIndex: number,
    error?: string | null
  ): GroupTurnStepRecord | null {
    return this.markStepState(turnId, stepIndex, 'indeterminate', { error })
  }

  markStepFailed(
    turnId: string,
    stepIndex: number,
    error?: string | null
  ): GroupTurnStepRecord | null {
    return this.markStepState(turnId, stepIndex, 'failed', { error })
  }

  getTurnStep(turnId: string, stepIndex: number): GroupTurnStepRecord | null {
    const tid = validateId(turnId, 'turn_id')
    const idx = validateStepIndex(stepIndex)
    const db = this.ensureDb()
    const row = db
      .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
      .get(tid, idx)
    return row ? rowToGroupTurnStep(row) : null
  }

  listTurnSteps(turnId: string): GroupTurnStepRecord[] {
    const tid = validateId(turnId, 'turn_id')
    const db = this.ensureDb()
    const rows = db
      .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? ORDER BY step_index ASC')
      .all(tid)
    return rows.map(rowToGroupTurnStep)
  }

  /**
   * Wave 5 B-META-C (P4_RELAY G1-a): persist audit metadata for the prompt built
   * for a step into canonical `group_turn_steps.prompt_meta_json`
   * (P0C §2.7 shape `{promptVersion, quoted, fenceWidth}`).
   * - `promptMetaJson` must be a valid JSON string or null (clears the cell);
   *   invalid JSON / non-string is rejected, never coerced to NULL.
   * - Stored verbatim (no re-serialization) through parameterized SQL on the
   *   canonical table (never the bot_group_* views).
   * - Terminal steps are allowed: post-hoc audit writes must still land after a
   *   step is posted/failed/indeterminate.
   * - Identical repeat writes are no-ops (updated_at preserved).
   * - Missing step -> null. Read-only store -> HostMetaReadOnlyError.
   */
  recordStepPromptMeta(
    turnId: string,
    stepIndex: number,
    promptMetaJson: string | null
  ): GroupTurnStepRecord | null {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    const idx = validateStepIndex(stepIndex)
    if (promptMetaJson !== null && typeof promptMetaJson !== 'string') {
      throw new Error('prompt_meta_json must be a JSON string or null')
    }
    if (typeof promptMetaJson === 'string') {
      try {
        JSON.parse(promptMetaJson)
      } catch {
        throw new Error('prompt_meta_json must be valid JSON')
      }
    }
    const db = this.ensureDb()
    const existing = db
      .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
      .get(tid, idx)
    if (!existing) return null
    const current = typeof existing.prompt_meta_json === 'string' ? existing.prompt_meta_json : null
    if (current === promptMetaJson) return rowToGroupTurnStep(existing)
    db.prepare(
      'UPDATE group_turn_steps SET prompt_meta_json = ?, updated_at = ? WHERE turn_id = ? AND step_index = ?'
    ).run(promptMetaJson, Date.now(), tid, idx)
    const updated = db
      .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
      .get(tid, idx)
    return updated ? rowToGroupTurnStep(updated) : null
  }

  findTurnStepByOperationKey(operationKey: string): GroupTurnStepRecord | null {
    const key = validateId(operationKey, 'operation_key')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_turn_steps WHERE operation_key = ?').get(key)
    return row ? rowToGroupTurnStep(row) : null
  }

  // —— Batch O3-E G6: group dispatch idempotency + interrupted-turn recovery ——

  /**
   * Atomically claim one outbound group reply delivery. `INSERT OR IGNORE`
   * returns true only to the first caller for a stable operation key, so a
   * replayed step can never double-post the same Cat reply.
   */
  claimGroupDispatch(operationKey: string, turnId: string, catId: string): boolean {
    this.assertWritable()
    const key = validateId(operationKey, 'operation_key')
    const tid = validateId(turnId, 'turn_id')
    const cid = validateId(catId, 'cat_id')
    const db = this.ensureDb()
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO group_dispatch_log (operation_key, turn_id, cat_id, message_id, created_at)
         VALUES (?, ?, ?, NULL, ?)`
      )
      .run(key, tid, cid, nowIso())
    return Number(result?.changes ?? 0) > 0
  }

  /** Record the posted group message id for a previously claimed delivery. */
  markGroupDispatchDone(operationKey: string, messageId: string | null): boolean {
    this.assertWritable()
    const key = validateId(operationKey, 'operation_key')
    const mid =
      typeof messageId === 'string' && messageId.trim() && messageId.trim().length <= 200
        ? messageId.trim()
        : null
    const db = this.ensureDb()
    const result = db
      .prepare('UPDATE group_dispatch_log SET message_id = ? WHERE operation_key = ?')
      .run(mid, key)
    return Number(result?.changes ?? 0) > 0
  }

  /**
   * CATS-009: release an uncommitted dispatch claim after the group POST
   * failed (HTTP error / network throw). Only rows whose message_id is still
   * NULL are deleted so an already-persisted reply can never be released and
   * re-posted.
   */
  releaseGroupDispatch(operationKey: string): boolean {
    this.assertWritable()
    const key = validateId(operationKey, 'operation_key')
    const db = this.ensureDb()
    const result = db
      .prepare('DELETE FROM group_dispatch_log WHERE operation_key = ? AND message_id IS NULL')
      .run(key)
    return Number(result?.changes ?? 0) > 0
  }

  /**
   * CATS-009: prune old dispatch log rows so the table cannot grow without
   * bound. Returns the number of removed rows.
   */
  pruneGroupDispatchLog(olderThanMs: number = 7 * 24 * 60 * 60 * 1000): number {
    this.assertWritable()
    const db = this.ensureDb()
    const effectiveOlderThanMs =
      typeof olderThanMs === 'number' && Number.isFinite(olderThanMs) && olderThanMs >= 0
        ? olderThanMs
        : 7 * 24 * 60 * 60 * 1000
    const cutoff = new Date(Date.now() - effectiveOlderThanMs).toISOString()
    const result = db
      .prepare('DELETE FROM group_dispatch_log WHERE created_at < ?')
      .run(cutoff)
    return Number(result?.changes ?? 0)
  }

  /**
   * Startup recovery: any GroupTurn still pending/running belonged to the
   * previous host process and cannot resume safely. Mark it interrupted
   * (preserving completed/cancelled/failed/timed_out rows) and log the count.
   *
   * Batch F3 safety semantics:
   * - In-flight steps (`run_started` / `run_completed` / `post_pending`) become
   *   `indeterminate` with reply_text/reply_hash/error preserved. Recovery never
   *   auto-POSTs and never deletes an uncommitted dispatch claim for them.
   * - `prepared` steps (model not called yet) stay `prepared`; any accidental
   *   uncommitted dispatch claim bound to them is released.
   * - `posted` / `failed` / `indeterminate` steps remain untouched.
   * - Legacy turns without any group_turn_steps rows keep the old behavior:
   *   delete their uncommitted dispatch claims.
   */
  /**
   * Legacy recovery branch (P0C §4.7): preserved pre-P0C behavior for
   * pending/running turns that carry NO group_pending row. Turns managed by the
   * new pending journal are handled by `recoverGroupState()` instead.
   */
  private legacyRecoverInterruptedTurnsInternal(db: SQLiteDatabase, now: string, nowMs: number): number {
    const activeRows = db
      .prepare("SELECT turn_id FROM group_turns WHERE status IN ('pending', 'running')")
      .all()
    const pendingRows = db.prepare('SELECT operation_id, turn_id FROM group_pending').all()
    const pendingOpIds = new Set<string>()
    const pendingTurnIds = new Set<string>()
    for (const row of pendingRows) {
      if (typeof row.operation_id === 'string') pendingOpIds.add(row.operation_id)
      if (typeof row.turn_id === 'string') pendingTurnIds.add(row.turn_id)
    }
    let recovered = 0
    const markIndeterminateStmt = db.prepare(
      `UPDATE group_turn_steps
       SET state = 'indeterminate',
           error = COALESCE(error, ?),
           updated_at = ?
       WHERE turn_id = ?
         AND state IN ('run_started', 'run_completed', 'post_pending')`
    )
    const releasePreparedClaimStmt = db.prepare(
      'DELETE FROM group_dispatch_log WHERE operation_key = ? AND message_id IS NULL'
    )
    const deleteLegacyClaimsStmt = db.prepare(
      'DELETE FROM group_dispatch_log WHERE message_id IS NULL AND turn_id = ?'
    )
    const markTurnInterruptedStmt = db.prepare(
      `UPDATE group_turns
       SET status = 'interrupted',
           error = COALESCE(error, 'Host restarted before group turn completed'),
           updated_at = ?
       WHERE turn_id = ? AND status IN ('pending', 'running')`
    )
    for (const row of activeRows) {
      const turnId = String(row.turn_id)
      if (pendingOpIds.has(turnId) || pendingTurnIds.has(turnId)) continue
      const steps = db
        .prepare('SELECT step_index, operation_key, state FROM group_turn_steps WHERE turn_id = ?')
        .all(turnId)
      if (steps.length === 0) {
        // Legacy DB without journal rows: preserve pre-F3 recovery behavior.
        deleteLegacyClaimsStmt.run(turnId)
      } else {
        markIndeterminateStmt.run(
          'Host restarted while group step was in flight; delivery state requires manual confirmation',
          nowMs,
          turnId
        )
        for (const step of steps) {
          if (String(step.state) === 'prepared') {
            releasePreparedClaimStmt.run(String(step.operation_key))
          }
        }
      }
      const result = markTurnInterruptedStmt.run(now, turnId)
      recovered += Number(result?.changes ?? 0)
    }
    return recovered
  }

  private judgePendingWithDb(
    db: SQLiteDatabase,
    pending: PendingGroupOperation,
    turn: GroupTurnRecord | null,
    steps: GroupTurnStepRecord[],
    nowMs: number
  ): {
    verdict: PendingVerdict
    strandReason?: 'group_turn_deadline_expired' | 'group_turn_resume_unavailable'
    postPendingWithMessageIds?: Array<{ step: GroupTurnStepRecord; messageId: string }>
  } {
    if (!turn) return { verdict: 'strand' }
    if (turn.status === 'completed') return { verdict: 'settled' }
    if (
      turn.status === 'cancelled' ||
      turn.status === 'failed' ||
      turn.status === 'timed_out' ||
      turn.status === 'budget_exceeded' ||
      turn.status === 'interrupted'
    ) {
      return { verdict: 'strand' }
    }
    const dispatchMessageId = (operationKey: string): string | null => {
      const row = db.prepare('SELECT message_id FROM group_dispatch_log WHERE operation_key = ?').get(operationKey)
      return row && typeof row.message_id === 'string' && row.message_id ? row.message_id : null
    }
    const postPendingWithMessageIds: Array<{ step: GroupTurnStepRecord; messageId: string }> = []
    const effectiveStates = steps.map(step => {
      if (step.state === 'post_pending') {
        const messageId = dispatchMessageId(step.operation_key)
        if (messageId) {
          postPendingWithMessageIds.push({ step, messageId })
          return 'posted'
        }
      }
      return step.state
    })
    const hasInflight = steps.some(
      (step, index) =>
        (step.state === 'run_started' || step.state === 'run_completed' || step.state === 'post_pending') &&
        effectiveStates[index] === step.state
    )
    if (hasInflight) return { verdict: 'unverifiable' }
    const deadlineAtMs = Date.parse(turn.deadline_at)
    const deadlineExpired = !Number.isFinite(deadlineAtMs) || deadlineAtMs <= nowMs
    if (steps.length === 0) {
      if (deadlineExpired) return { verdict: 'strand', strandReason: 'group_turn_deadline_expired' }
      return { verdict: 'launch' }
    }
    const allTerminal = effectiveStates.every(state => state === 'posted' || state === 'failed')
    if (allTerminal && effectiveStates.some(state => state === 'posted')) {
      return { verdict: 'settled', postPendingWithMessageIds }
    }
    const resumeUnavailable: 'group_turn_resume_unavailable' = 'group_turn_resume_unavailable'
    const resumableStates = effectiveStates.every(state => state === 'prepared' || state === 'posted')
    if (!resumableStates) return { verdict: 'strand', strandReason: resumeUnavailable }
    if (deadlineExpired) return { verdict: 'strand', strandReason: 'group_turn_deadline_expired' }
    const context = parsePendingContext(pending.context_json)
    const messageText = context && typeof context.messageText === 'string' ? context.messageText : null
    if (!messageText) return { verdict: 'strand', strandReason: resumeUnavailable }
    const prefsRow = db.prepare('SELECT relay_mode FROM group_relay_prefs WHERE group_id = ?').get(turn.group_id)
    const currentRelayMode = prefsRow ? String(prefsRow.relay_mode ?? 'off') : 'off'
    if (turn.relay_mode === 'off' || currentRelayMode === 'off') {
      return { verdict: 'strand', strandReason: resumeUnavailable }
    }
    const budget = turn.token_budget ?? null
    if (budget !== null && Number(turn.tokens_used ?? 0) >= budget) {
      return { verdict: 'strand', strandReason: resumeUnavailable }
    }
    return { verdict: 'launch', postPendingWithMessageIds }
  }

  private commitPostedReplyInTx(
    db: SQLiteDatabase,
    input: {
      operationKey: string
      messageId: string
      groupId: string
      turnId: string
      catId: string
      stepIndex: number
      excerpt?: string | null
      replyQuotedJson?: string | null
      outcome?: 'posted' | 'indeterminate'
      nowMs?: number
    }
  ): CommitPostedReplyRecordedResult {
    const operationKey = validateId(input.operationKey, 'operation_key')
    const messageId = validateId(input.messageId, 'message_id')
    const existing =
      db.prepare('SELECT * FROM group_posted_replies WHERE operation_key = ?').get(operationKey) ??
      db.prepare('SELECT * FROM group_posted_replies WHERE message_id = ?').get(messageId)
    if (existing) {
      const posted = rowToGroupPostedReply(existing)
      return { replyTie: posted.reply_tie, created: false, posted }
    }
    const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs) : Date.now()
    const nowIsoValue = isoFromMs(nowMs)
    const replyTie = allocateReplyTie(db, nowMs)
    const maxIdRow = db.prepare('SELECT max(id) AS m FROM group_posted_replies').get()
    const nextId = (finiteIntOrNull(maxIdRow?.m) ?? 0) + 1
    const intentRow = db
      .prepare('SELECT reply_order FROM group_reply_intents WHERE turn_id = ? AND step_index = ?')
      .get(input.turnId, input.stepIndex)
    const replyOrder = finiteIntOrNull(intentRow?.reply_order)
    const outcome = input.outcome === 'indeterminate' ? 'indeterminate' : 'posted'
    const excerpt = typeof input.excerpt === 'string' ? input.excerpt : null
    const quoted =
      typeof input.replyQuotedJson === 'string'
        ? input.replyQuotedJson
        : input.replyQuotedJson === null || input.replyQuotedJson === undefined
          ? null
          : JSON.stringify(input.replyQuotedJson)
    db.prepare(
      `INSERT INTO group_posted_replies
         (reply_tie, id, operation_key, message_id, group_id, turn_id, cat_id, step_index,
          reply_order, outcome, turn_excerpt, reply_quoted_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      replyTie,
      nextId,
      operationKey,
      messageId,
      validateId(input.groupId, 'group_id'),
      validateId(input.turnId, 'turn_id'),
      validateId(input.catId, 'cat_id'),
      validateStepIndex(input.stepIndex),
      replyOrder,
      outcome,
      excerpt,
      quoted,
      nowIsoValue
    )
    db.prepare(
      `UPDATE group_turn_steps
          SET state = 'posted',
              posted_message_id = ?,
              reply_tie = ?,
              reply_quoted_json = COALESCE(?, reply_quoted_json),
              updated_at = ?
        WHERE turn_id = ? AND step_index = ?`
    ).run(messageId, replyTie, quoted, nowMs, input.turnId, input.stepIndex)
    db.prepare(
      `UPDATE group_operations
          SET message_id = ?, state = 'posted', updated_at = ?
        WHERE operation_id = ?
           OR operation_id = COALESCE((SELECT operation_id FROM group_turns WHERE turn_id = ?), '')`
    ).run(messageId, nowIsoValue, input.turnId, input.turnId)
    db.prepare('UPDATE group_reply_intents SET ended_at = ? WHERE turn_id = ? AND step_index = ?').run(
      nowMs,
      input.turnId,
      input.stepIndex
    )
    db.prepare(
      'UPDATE group_turns SET last_reply_tie = ?, current_step = ?, updated_at = ? WHERE turn_id = ?'
    ).run(replyTie, input.stepIndex, nowIsoValue, input.turnId)
    db.prepare('UPDATE group_dispatch_log SET message_id = ? WHERE operation_key = ?').run(messageId, operationKey)
    const inserted = db.prepare('SELECT * FROM group_posted_replies WHERE reply_tie = ?').get(replyTie)
    return {
      replyTie,
      created: true,
      posted: inserted
        ? rowToGroupPostedReply(inserted)
        : {
            reply_tie: replyTie,
            id: nextId,
            operation_key: operationKey,
            message_id: messageId,
            group_id: input.groupId,
            turn_id: input.turnId,
            cat_id: input.catId,
            step_index: input.stepIndex,
            reply_order: replyOrder,
            outcome,
            turn_excerpt: excerpt,
            reply_quoted_json: quoted,
            created_at: nowIsoValue,
          },
    }
  }

  private applyPendingVerdictInTx(
    db: SQLiteDatabase,
    pending: PendingGroupOperation,
    nowMs: number
  ): { verdict: PendingVerdict; turnId: string | null; launched?: PendingGroupOperation } {
    const nowIsoValue = isoFromMs(nowMs)
    const lookupId = pending.turn_id ?? pending.operation_id
    const turnRow = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(lookupId)
    if (!turnRow) {
      db.prepare('DELETE FROM group_pending WHERE operation_id = ?').run(pending.operation_id)
      db.prepare(
        `UPDATE group_operations
            SET state = 'orphan', updated_at = ?
          WHERE operation_id = ? AND state <> 'posted' AND state <> 'orphan'`
      ).run(nowIsoValue, pending.operation_id)
      console.warn(`[cats-host-meta] group_pending_orphan ${pending.operation_id}`)
      return { verdict: 'strand', turnId: null }
    }
    let turn = rowToGroupTurn(turnRow)
    let steps = db
      .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? ORDER BY step_index ASC')
      .all(turn.turn_id)
      .map(rowToGroupTurnStep)
    const judged = this.judgePendingWithDb(db, pending, turn, steps, nowMs)
    // R-06: post_pending + dispatch claim already has message_id => settle as posted (never re-send).
    if (judged.postPendingWithMessageIds && judged.postPendingWithMessageIds.length > 0) {
      for (const item of judged.postPendingWithMessageIds) {
        this.commitPostedReplyInTx(db, {
          operationKey: item.step.operation_key,
          messageId: item.messageId,
          groupId: turn.group_id,
          turnId: turn.turn_id,
          catId: item.step.cat_id,
          stepIndex: item.step.step_index,
          excerpt: null,
          replyQuotedJson: null,
          nowMs,
        })
      }
      const refreshedTurn = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(turn.turn_id)
      if (refreshedTurn) turn = rowToGroupTurn(refreshedTurn)
      steps = db
        .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? ORDER BY step_index ASC')
        .all(turn.turn_id)
        .map(rowToGroupTurnStep)
    }
    if (judged.verdict === 'settled') {
      if (turn.status === 'pending' || turn.status === 'running') {
        const anyFailed = steps.some(step => step.state === 'failed')
        const allPosted = steps.length > 0 && steps.every(step => step.state === 'posted')
        if (anyFailed) {
          const firstFailed = steps.find(step => step.state === 'failed')
          db.prepare(
            "UPDATE group_turns SET status = 'failed', error = ?, updated_at = ? WHERE turn_id = ?"
          ).run(firstFailed?.error ?? null, nowIsoValue, turn.turn_id)
        } else if (allPosted) {
          db.prepare(
            "UPDATE group_turns SET status = 'completed', error = NULL, updated_at = ? WHERE turn_id = ?"
          ).run(nowIsoValue, turn.turn_id)
        }
      }
      db.prepare('DELETE FROM group_pending WHERE operation_id = ?').run(pending.operation_id)
      const opRow = db
        .prepare('SELECT * FROM group_operations WHERE operation_id = ?')
        .get(pending.operation_id)
      if (opRow) {
        const postedStep = db
          .prepare(
            "SELECT posted_message_id FROM group_turn_steps WHERE turn_id = ? AND state = 'posted' AND posted_message_id IS NOT NULL ORDER BY step_index DESC LIMIT 1"
          )
          .get(turn.turn_id)
        const postedMessageId = typeof postedStep?.posted_message_id === 'string' ? postedStep.posted_message_id : null
        if (postedMessageId && (opRow.message_id === null || opRow.message_id === undefined)) {
          db.prepare(
            "UPDATE group_operations SET message_id = ?, state = 'posted', updated_at = ? WHERE operation_id = ?"
          ).run(postedMessageId, nowIsoValue, pending.operation_id)
        } else if (postedMessageId && opRow.state === 'bound') {
          db.prepare(
            "UPDATE group_operations SET state = 'posted', updated_at = ? WHERE operation_id = ?"
          ).run(nowIsoValue, pending.operation_id)
        }
      }
      return { verdict: 'settled', turnId: turn.turn_id }
    }
    if (judged.verdict === 'strand') {
      db.prepare('DELETE FROM group_pending WHERE operation_id = ?').run(pending.operation_id)
      if (turn.status === 'pending' || turn.status === 'running') {
        const error = judged.strandReason ?? 'group_turn_resume_unavailable'
        db.prepare(
          "UPDATE group_turns SET status = 'interrupted', error = ?, updated_at = ? WHERE turn_id = ? AND status IN ('pending', 'running')"
        ).run(error, nowIsoValue, turn.turn_id)
      }
      const hasPosted = db
        .prepare("SELECT 1 AS found FROM group_turn_steps WHERE turn_id = ? AND state = 'posted' LIMIT 1")
        .get(turn.turn_id)
      if (!hasPosted) {
        db.prepare(
          "UPDATE group_operations SET state = 'orphan', updated_at = ? WHERE operation_id = ? AND state = 'bound'"
        ).run(nowIsoValue, pending.operation_id)
      }
      return { verdict: 'strand', turnId: turn.turn_id }
    }
    if (judged.verdict === 'unverifiable') {
      db.prepare(
        `UPDATE group_turn_steps
            SET state = 'indeterminate',
                error = COALESCE(error, ?),
                updated_at = ?
          WHERE turn_id = ?
            AND state IN ('run_started', 'run_completed', 'post_pending')`
      ).run(GROUP_PENDING_ORPHAN_ERROR, nowMs, turn.turn_id)
      db.prepare(
        "UPDATE group_turns SET status = 'interrupted', error = 'group_delivery_unverifiable', updated_at = ? WHERE turn_id = ? AND status IN ('pending', 'running')"
      ).run(nowIsoValue, turn.turn_id)
      db.prepare('DELETE FROM group_pending WHERE operation_id = ?').run(pending.operation_id)
      const hasPosted = db
        .prepare("SELECT 1 AS found FROM group_turn_steps WHERE turn_id = ? AND state = 'posted' LIMIT 1")
        .get(turn.turn_id)
      if (!hasPosted) {
        db.prepare(
          "UPDATE group_operations SET state = 'indeterminate', updated_at = ? WHERE operation_id = ? AND state <> 'posted'"
        ).run(nowIsoValue, pending.operation_id)
      }
      return { verdict: 'unverifiable', turnId: turn.turn_id }
    }
    // launch: keep the pending row until the resumed turn finishes.
    if (turn.status === 'pending') {
      db.prepare("UPDATE group_turns SET status = 'running', updated_at = ? WHERE turn_id = ?").run(
        nowIsoValue,
        turn.turn_id
      )
    }
    const pendingRow = db.prepare('SELECT * FROM group_pending WHERE operation_id = ?').get(pending.operation_id)
    return {
      verdict: 'launch',
      turnId: turn.turn_id,
      launched: pendingRow ? rowToPendingGroupOperation(pendingRow) : pending,
    }
  }

  /**
   * P0C §4.7 startup recovery: judge every group_pending row (settled / strand /
   * launch / unverifiable) in its own transaction, then run the legacy branch for
   * pending/running turns without a pending row, then prune stale dispatch claims.
   */
  recoverGroupState(): RecoverGroupStateReport {
    this.assertWritable()
    const db = this.ensureDb()
    const report: RecoverGroupStateReport = {
      settled: 0,
      strand: 0,
      unverifiable: 0,
      launch: [],
      legacyRecovered: 0,
      changedTurnIds: [],
    }
    const pendingRows = db
      .prepare('SELECT * FROM group_pending ORDER BY created_at ASC, rowid ASC')
      .all()
      .map(rowToPendingGroupOperation)
    let unverifiableCount = 0
    for (const pending of pendingRows) {
      let outcome: { verdict: PendingVerdict; turnId: string | null; launched?: PendingGroupOperation }
      try {
        outcome = runReplyOrderTransaction(db, () => this.applyPendingVerdictInTx(db, pending, Date.now()))
      } catch (err) {
        console.warn(
          `[cats-host-meta] failed to recover pending group operation ${pending.operation_id}: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        continue
      }
      if (outcome.verdict === 'settled') report.settled += 1
      else if (outcome.verdict === 'strand') report.strand += 1
      else if (outcome.verdict === 'unverifiable') {
        report.unverifiable += 1
        unverifiableCount += 1
      } else if (outcome.verdict === 'launch') {
        report.launch.push(outcome.launched ?? pending)
      }
      if (outcome.turnId && !report.changedTurnIds.includes(outcome.turnId)) {
        report.changedTurnIds.push(outcome.turnId)
      }
    }
    if (unverifiableCount > 0) {
      console.warn(
        `[cats-host-meta] ${unverifiableCount} group turn(s) interrupted with unverified delivery`
      )
    }
    const nowIsoValue = nowIso()
    const nowMs = Date.now()
    report.legacyRecovered = runReplyOrderTransaction(db, () =>
      this.legacyRecoverInterruptedTurnsInternal(db, nowIsoValue, nowMs)
    )
    if (report.legacyRecovered > 0) {
      console.warn(`[cats-host-meta] marked ${report.legacyRecovered} interrupted group turn(s) at startup`)
    }
    this.pruneGroupDispatchLog()
    return report
  }

  recoverInterruptedGroupTurns(): number {
    this.assertWritable()
    const report = this.recoverGroupState()
    return report.legacyRecovered
  }

  // —— P0C W3: reply intents / posted replies / operations / pending public API ——

  findGroupOperation(operationId: string): GroupOperationRow | null {
    const id = validateId(operationId, 'operation_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_operations WHERE operation_id = ?').get(id)
    return row ? rowToGroupOperation(row) : null
  }

  listGroupOperations(groupId?: string): GroupOperationRow[] {
    const db = this.ensureDb()
    if (groupId !== undefined) {
      const id = validateId(groupId, 'group_id')
      return db
        .prepare('SELECT * FROM group_operations WHERE group_id = ? ORDER BY created_at ASC')
        .all(id)
        .map(rowToGroupOperation)
    }
    return db.prepare('SELECT * FROM group_operations ORDER BY created_at ASC').all().map(rowToGroupOperation)
  }

  findTurnByOperation(operationId: string): GroupTurnRecord | null {
    const id = validateId(operationId, 'operation_id')
    const db = this.ensureDb()
    const opRow = db.prepare('SELECT turn_id FROM group_operations WHERE operation_id = ?').get(id)
    if (opRow && typeof opRow.turn_id === 'string' && opRow.turn_id) {
      const byOpTurn = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(opRow.turn_id)
      if (byOpTurn) return rowToGroupTurn(byOpTurn)
    }
    const row = db.prepare('SELECT * FROM group_turns WHERE operation_id = ?').get(id)
    return row ? rowToGroupTurn(row) : null
  }

  bindGroupOperation(
    operationId: string,
    groupId: string,
    triggerMessageId: string,
    turnId: string | null | undefined,
    kind?: GroupOperationKind
  ): void {
    this.assertWritable()
    const opId = validateId(operationId, 'operation_id')
    const gid = validateId(groupId, 'group_id')
    const trigger = validateId(triggerMessageId, 'trigger_message_id')
    const tid = turnId === null || turnId === undefined ? null : validateId(turnId, 'turn_id')
    const opKind: GroupOperationKind = kind && VALID_GROUP_OPERATION_KINDS.has(kind)
      ? kind
      : REPLY_ORDER_OPERATION_ID_RE.test(opId)
        ? 'orca'
        : 'legacy'
    const db = this.ensureDb()
    const nowIsoValue = nowIso()
    runReplyOrderTransaction(db, () => {
      const existing = db.prepare('SELECT * FROM group_operations WHERE operation_id = ?').get(opId)
      if (existing) {
        if (String(existing.group_id) !== gid || String(existing.trigger_message_id) !== trigger) {
          throw new HostMetaError('group_operation_conflict', {
            operationId: opId,
            existingGroupId: String(existing.group_id),
            groupId: gid,
          })
        }
        if (existing.turn_id === null || existing.turn_id === undefined) {
          if (tid !== null) {
            db.prepare(
              'UPDATE group_operations SET turn_id = ?, operation_id_kind = ?, updated_at = ? WHERE operation_id = ?'
            ).run(tid, opKind, nowIsoValue, opId)
          }
        }
        return
      }
      if (tid !== null) {
        const owner = db.prepare('SELECT turn_id FROM group_turns WHERE operation_id = ?').get(opId)
        if (owner && String(owner.turn_id) !== tid) {
          throw new HostMetaError('group_operation_conflict', {
            operationId: opId,
            existingTurnId: String(owner.turn_id),
            turnId: tid,
          })
        }
      }
      db.prepare(
        `INSERT INTO group_operations
           (operation_id, group_id, trigger_message_id, turn_id, message_id, operation_id_kind, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, 'bound', ?, ?)`
      ).run(opId, gid, trigger, tid, opKind, nowIsoValue, nowIsoValue)
    })
  }

  markGroupOperationIndeterminate(operationId: string): void {
    this.assertWritable()
    const id = validateId(operationId, 'operation_id')
    const db = this.ensureDb()
    db.prepare(
      "UPDATE group_operations SET state = 'indeterminate', updated_at = ? WHERE operation_id = ? AND state <> 'posted'"
    ).run(nowIso(), id)
  }

  createGroupTurnRecorded(input: CreateGroupTurnRecordedInput): { turn: GroupTurnRecord; created: boolean } {
    this.assertWritable()
    if (!input || typeof input !== 'object') throw new Error('createGroupTurnRecorded input must be an object')
    const operationId = validateId(input.operationId, 'operation_id')
    const turnId = input.turnId ? validateId(input.turnId, 'turn_id') : operationId
    const groupId = validateId(input.groupId, 'group_id')
    const triggerMessageId = validateId(input.triggerMessageId, 'trigger_message_id')
    const operationKind: GroupOperationKind =
      input.operationKind && VALID_GROUP_OPERATION_KINDS.has(input.operationKind)
        ? input.operationKind
        : REPLY_ORDER_OPERATION_ID_RE.test(operationId)
          ? 'orca'
          : 'legacy'
    const tokenBudget =
      typeof input.tokenBudget === 'number' && Number.isFinite(input.tokenBudget) && input.tokenBudget > 0
        ? Math.floor(input.tokenBudget)
        : null
    const targetCatIds = Array.isArray(input.targetCatIds) ? input.targetCatIds.map(String) : []
    const memberSnapshot = Array.isArray(input.memberSnapshot) ? input.memberSnapshot : []
    const followUps: FollowUps = input.followUps === 'steer' ? 'steer' : 'queue'
    const messageText =
      typeof input.messageText === 'string' ? input.messageText.slice(0, 64 * 1024) : null
    const replyModeJson = input.replyMode ? JSON.stringify(input.replyMode) : null
    const mentionedIdsJson = JSON.stringify(Array.isArray(input.mentionedIds) ? input.mentionedIds : [])
    let contextJson: string | null = null
    if (typeof input.contextJson === 'string' && input.contextJson.trim()) {
      contextJson = input.contextJson
    } else if (input.context !== undefined && input.context !== null) {
      contextJson = typeof input.context === 'string' ? input.context : JSON.stringify(input.context)
    }
    const requestedStatus: GroupTurnStatus =
      input.status && VALID_TURN_STATUSES.has(input.status) ? input.status : 'pending'
    const effectiveStatus: GroupTurnStatus =
      targetCatIds.length === 0 && (requestedStatus === 'pending' || requestedStatus === 'running')
        ? 'completed'
        : requestedStatus
    const errorText = input.error ?? null
    const deadlineAt = String(input.deadlineAt ?? '')
    const db = this.ensureDb()
    const tx = () =>
      runReplyOrderTransaction(db, (): { turn: GroupTurnRecord; created: boolean } => {
        const existingByOperation = db.prepare('SELECT * FROM group_turns WHERE operation_id = ?').get(operationId)
        if (existingByOperation) {
          if (String(existingByOperation.group_id) !== groupId) {
            throw new HostMetaError('group_operation_conflict', { operationId, groupId })
          }
          return { turn: rowToGroupTurn(existingByOperation), created: false }
        }
        const existingOp = db.prepare('SELECT * FROM group_operations WHERE operation_id = ?').get(operationId)
        if (existingOp) {
          if (String(existingOp.group_id) !== groupId || String(existingOp.trigger_message_id) !== triggerMessageId) {
            throw new HostMetaError('group_operation_conflict', { operationId, groupId })
          }
          if (typeof existingOp.turn_id === 'string' && existingOp.turn_id) {
            const byOpTurn = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(existingOp.turn_id)
            if (byOpTurn) {
              if (String(byOpTurn.group_id) !== groupId) {
                throw new HostMetaError('group_operation_conflict', { operationId, groupId })
              }
              return { turn: rowToGroupTurn(byOpTurn), created: false }
            }
          }
        }
        const existingByTrigger = db
          .prepare('SELECT * FROM group_turns WHERE trigger_message_id = ?')
          .get(triggerMessageId)
        if (existingByTrigger) {
          if (String(existingByTrigger.group_id) !== groupId) {
            throw new HostMetaError('group_operation_conflict', {
              operationId,
              triggerMessageId,
              groupId,
            })
          }
          this.bindGroupOperation(operationId, groupId, triggerMessageId, String(existingByTrigger.turn_id), operationKind)
          return { turn: rowToGroupTurn(existingByTrigger), created: false }
        }
        const nowIsoValue = nowIso()
        db.prepare(`
          INSERT INTO group_turns (
            turn_id, operation_id, group_id, trigger_message_id, relay_mode,
            member_snapshot_json, target_cat_ids_json,
            current_step, max_steps, token_budget, tokens_used, cancel_epoch, status, error,
            deadline_at, created_at, updated_at,
            message_text, reply_mode, follow_ups, reply_order, last_reply_tie,
            operation_id_kind, steer_fallback, mentioned_ids_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?)
        `).run(
          turnId,
          operationId,
          groupId,
          triggerMessageId,
          input.relayMode,
          JSON.stringify(memberSnapshot),
          JSON.stringify(targetCatIds),
          input.maxSteps,
          tokenBudget,
          effectiveStatus,
          errorText,
          deadlineAt,
          nowIsoValue,
          nowIsoValue,
          messageText,
          replyModeJson,
          followUps,
          operationKind,
          mentionedIdsJson
        )
        if (existingOp) {
          db.prepare(
            'UPDATE group_operations SET turn_id = ?, updated_at = ? WHERE operation_id = ? AND turn_id IS NULL'
          ).run(turnId, nowIsoValue, operationId)
        } else {
          db.prepare(
            `INSERT INTO group_operations
               (operation_id, group_id, trigger_message_id, turn_id, message_id, operation_id_kind, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, NULL, ?, 'bound', ?, ?)`
          ).run(operationId, groupId, triggerMessageId, turnId, operationKind, nowIsoValue, nowIsoValue)
        }
        if (targetCatIds.length > 0 && contextJson) {
          db.prepare(
            `INSERT INTO group_pending (operation_id, group_id, turn_id, context_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(operation_id) DO UPDATE SET
               group_id = excluded.group_id,
               turn_id = excluded.turn_id,
               context_json = excluded.context_json,
               updated_at = excluded.updated_at`
          ).run(operationId, groupId, turnId, contextJson, nowIsoValue, nowIsoValue)
        }
        const createdRow = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(turnId)
        if (!createdRow) throw new Error('failed to create group turn')
        return { turn: rowToGroupTurn(createdRow), created: true }
      })
    return tx()
  }

  finishGroupTurnRecorded(
    turnId: string,
    status: GroupTurnStatus,
    error: string | null = null,
    opts: { now?: number | string; expectedCancelEpoch?: number; tokensUsed?: number } = {}
  ): void {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    if (!VALID_TURN_STATUSES.has(status)) throw new Error(`Unsupported group turn status: ${String(status)}`)
    const db = this.ensureDb()
    const nowValue = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now()
    const nowIsoValue = typeof opts.now === 'string' && opts.now ? opts.now : isoFromMs(nowValue)
    const hasTokens =
      typeof opts.tokensUsed === 'number' && Number.isFinite(opts.tokensUsed) && opts.tokensUsed >= 0
    runReplyOrderTransaction(db, () => {
      const turnRow = db.prepare('SELECT operation_id FROM group_turns WHERE turn_id = ?').get(tid)
      if (!turnRow) return
      const opId = typeof turnRow.operation_id === 'string' && turnRow.operation_id ? turnRow.operation_id : tid
      if (opts.expectedCancelEpoch !== undefined && hasTokens) {
        db.prepare(
          'UPDATE group_turns SET status = ?, error = ?, tokens_used = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
        ).run(status, error, Math.floor(opts.tokensUsed as number), nowIsoValue, tid, opts.expectedCancelEpoch)
      } else if (opts.expectedCancelEpoch !== undefined) {
        db.prepare(
          'UPDATE group_turns SET status = ?, error = ?, updated_at = ? WHERE turn_id = ? AND cancel_epoch = ?'
        ).run(status, error, nowIsoValue, tid, opts.expectedCancelEpoch)
      } else if (hasTokens) {
        db.prepare(
          'UPDATE group_turns SET status = ?, error = ?, tokens_used = ?, updated_at = ? WHERE turn_id = ?'
        ).run(status, error, Math.floor(opts.tokensUsed as number), nowIsoValue, tid)
      } else {
        db.prepare('UPDATE group_turns SET status = ?, error = ?, updated_at = ? WHERE turn_id = ?').run(
          status,
          error,
          nowIsoValue,
          tid
        )
      }
      db.prepare('DELETE FROM group_pending WHERE operation_id = ? OR turn_id = ?').run(opId, tid)
    })
  }

  markTurnUnverifiableRecorded(turnId: string, _error?: string | null): void {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    const db = this.ensureDb()
    const nowMs = Date.now()
    const nowIsoValue = isoFromMs(nowMs)
    runReplyOrderTransaction(db, () => {
      const turnRow = db.prepare('SELECT operation_id FROM group_turns WHERE turn_id = ?').get(tid)
      if (!turnRow) return
      const opId = typeof turnRow.operation_id === 'string' && turnRow.operation_id ? turnRow.operation_id : tid
      db.prepare(
        `UPDATE group_turn_steps
            SET state = 'indeterminate',
                error = COALESCE(error, ?),
                updated_at = ?
          WHERE turn_id = ?
            AND state IN ('run_started', 'run_completed', 'post_pending')`
      ).run(GROUP_PENDING_ORPHAN_ERROR, nowMs, tid)
      db.prepare(
        "UPDATE group_turns SET status = 'interrupted', error = 'group_delivery_unverifiable', updated_at = ? WHERE turn_id = ?"
      ).run(nowIsoValue, tid)
      const hasPosted = db
        .prepare("SELECT 1 AS found FROM group_turn_steps WHERE turn_id = ? AND state = 'posted' LIMIT 1")
        .get(tid)
      if (!hasPosted) {
        db.prepare(
          "UPDATE group_operations SET state = 'indeterminate', updated_at = ? WHERE operation_id = ? AND state <> 'posted'"
        ).run(nowIsoValue, opId)
      }
      db.prepare('DELETE FROM group_pending WHERE operation_id = ? OR turn_id = ?').run(opId, tid)
    })
  }

  commitPostedReplyRecorded(input: CommitPostedReplyRecordedInput): CommitPostedReplyRecordedResult {
    this.assertWritable()
    if (!input || typeof input !== 'object') throw new Error('commitPostedReplyRecorded input must be an object')
    const db = this.ensureDb()
    return runReplyOrderTransaction(db, () => this.commitPostedReplyInTx(db, input))
  }

  markGroupDispatchDoneRecorded(operationKey: string, messageId: string): boolean {
    this.assertWritable()
    const key = validateId(operationKey, 'operation_key')
    const mid = validateId(messageId, 'message_id')
    const db = this.ensureDb()
    const result = db
      .prepare('UPDATE group_dispatch_log SET message_id = ? WHERE operation_key = ?')
      .run(mid, key)
    return Number(result?.changes ?? 0) > 0
  }

  getReplyIntent(turnId: string, stepIndex: number): GroupReplyIntentRow | null {
    const tid = validateId(turnId, 'turn_id')
    const idx = validateStepIndex(stepIndex)
    const db = this.ensureDb()
    const row = db
      .prepare('SELECT * FROM group_reply_intents WHERE turn_id = ? AND step_index = ?')
      .get(tid, idx)
    return row ? rowToGroupReplyIntent(row) : null
  }

  listReplyIntents(groupId?: string): GroupReplyIntentRow[] {
    const db = this.ensureDb()
    if (groupId !== undefined) {
      const id = validateId(groupId, 'group_id')
      return db
        .prepare('SELECT * FROM group_reply_intents WHERE group_id = ? ORDER BY reply_order ASC')
        .all(id)
        .map(rowToGroupReplyIntent)
    }
    return db.prepare('SELECT * FROM group_reply_intents ORDER BY reply_order ASC').all().map(rowToGroupReplyIntent)
  }

  listPostedReplies(groupId: string, opts: { limit?: number } = {}): GroupPostedReplyRow[] {
    const id = validateId(groupId, 'group_id')
    const db = this.ensureDb()
    const limit = Number.isInteger(opts.limit) && (opts.limit as number) > 0 ? Math.min(opts.limit as number, 500) : null
    const rows = limit
      ? db
          .prepare('SELECT * FROM group_posted_replies WHERE group_id = ? ORDER BY reply_tie DESC LIMIT ?')
          .all(id, limit)
          .reverse()
      : db.prepare('SELECT * FROM group_posted_replies WHERE group_id = ? ORDER BY reply_tie ASC').all(id)
    return rows.map(rowToGroupPostedReply)
  }

  getPostedReplyByOperationKey(operationKey: string): GroupPostedReplyRow | null {
    const key = validateId(operationKey, 'operation_key')
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM group_posted_replies WHERE operation_key = ?').get(key)
    return row ? rowToGroupPostedReply(row) : null
  }

  insertPendingGroupOperation(
    operationId: string,
    groupId: string,
    turnId: string | null | undefined,
    contextJson: string
  ): void {
    this.assertWritable()
    const opId = validateId(operationId, 'operation_id')
    const gid = validateId(groupId, 'group_id')
    const tid = turnId === null || turnId === undefined ? null : validateId(turnId, 'turn_id')
    if (typeof contextJson !== 'string' || !contextJson.trim()) {
      throw new Error('context_json is required')
    }
    const db = this.ensureDb()
    const nowIsoValue = nowIso()
    db.prepare(
      `INSERT INTO group_pending (operation_id, group_id, turn_id, context_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(operation_id) DO UPDATE SET
         group_id = excluded.group_id,
         turn_id = excluded.turn_id,
         context_json = excluded.context_json,
         updated_at = excluded.updated_at`
    ).run(opId, gid, tid, contextJson, nowIsoValue, nowIsoValue)
  }

  listPendingGroupOperations(): PendingGroupOperation[] {
    const db = this.ensureDb()
    return db
      .prepare('SELECT * FROM group_pending ORDER BY created_at ASC, rowid ASC')
      .all()
      .map(rowToPendingGroupOperation)
  }

  getPendingContext(operationId: string): string | null {
    const opId = validateId(operationId, 'operation_id')
    const db = this.ensureDb()
    const row = db.prepare('SELECT context_json FROM group_pending WHERE operation_id = ?').get(opId)
    return row && typeof row.context_json === 'string' ? row.context_json : null
  }

  deletePendingGroupOperations(ids: string[]): void {
    this.assertWritable()
    if (!Array.isArray(ids) || ids.length === 0) return
    const db = this.ensureDb()
    const stmt = db.prepare('DELETE FROM group_pending WHERE operation_id = ?')
    for (const rawId of ids) {
      const id = validateId(rawId, 'operation_id')
      stmt.run(id)
    }
  }

  judgePending(p: PendingGroupOperation): PendingVerdict {
    const db = this.ensureDb()
    if (!p || typeof p !== 'object' || typeof p.operation_id !== 'string' || !p.operation_id) {
      return 'strand'
    }
    const lookupId = p.turn_id ?? p.operation_id
    const turnRow = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(lookupId)
    const turn = turnRow ? rowToGroupTurn(turnRow) : null
    const steps = turn
      ? db
          .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? ORDER BY step_index ASC')
          .all(turn.turn_id)
          .map(rowToGroupTurnStep)
      : []
    const normalizedPending: PendingGroupOperation = {
      ...p,
      context: p.context ?? parsePendingContext(p.context_json),
    }
    return this.judgePendingWithDb(db, normalizedPending, turn, steps, Date.now()).verdict
  }

  appendSteerToActiveStep(
    groupId: string,
    catId: string,
    turnId: string,
    stepIndex: number,
    steer: GroupSteerMessage
  ): boolean {
    this.assertWritable()
    const gid = validateId(groupId, 'group_id')
    const cid = validateId(catId, 'cat_id')
    const tid = validateId(turnId, 'turn_id')
    const idx = validateStepIndex(stepIndex)
    if (!steer || typeof steer !== 'object' || Array.isArray(steer)) {
      throw new Error('steer message must be an object')
    }
    const db = this.ensureDb()
    return runReplyOrderTransaction(db, () => {
      const turnRow = db.prepare('SELECT * FROM group_turns WHERE turn_id = ?').get(tid)
      if (!turnRow) return false
      if (String(turnRow.group_id) !== gid) return false
      const status = String(turnRow.status)
      if (status !== 'pending' && status !== 'running') return false
      const stepRow = db
        .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
        .get(tid, idx)
      if (!stepRow) return false
      if (String(stepRow.cat_id) !== cid) return false
      const state = String(stepRow.state)
      if (state === 'posted' || state === 'failed' || state === 'indeterminate') return false
      let list: unknown[] = []
      if (typeof stepRow.steer_messages_json === 'string' && stepRow.steer_messages_json.trim()) {
        try {
          const parsed = JSON.parse(stepRow.steer_messages_json) as unknown
          if (Array.isArray(parsed)) list = parsed
        } catch {
          list = []
        }
      }
      list.push({ ...steer })
      db.prepare(
        'UPDATE group_turn_steps SET steer_messages_json = ?, updated_at = ? WHERE turn_id = ? AND step_index = ?'
      ).run(JSON.stringify(list), Date.now(), tid, idx)
      return true
    })
  }

  markSteerFallback(turnId: string, reason: string): void {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    if (typeof reason !== 'string' || !VALID_STEER_FALLBACK_REASONS.has(reason)) {
      throw new Error(`invalid steer fallback reason: ${String(reason)}`)
    }
    const db = this.ensureDb()
    db.prepare('UPDATE group_turns SET steer_fallback = ?, updated_at = ? WHERE turn_id = ?').run(
      reason,
      nowIso(),
      tid
    )
  }

  /**
   * Wave 5 B-META-C (P4_RELAY G1-b): durably merge steer-answered message ids into
   * canonical `group_turn_steps.answered_in_turn_json` (P0C shape
   * `[{messageId, via:'steer'|'queue'}]`).
   * - Only touches the step when it exists and belongs to `catId`; otherwise
   *   returns null without writing (no cross-cat / cross-turn leakage).
   * - Read-merge-write runs in one BEGIN IMMEDIATE transaction, so concurrent
   *   merges cannot lose ids. Existing entries (including legacy plain-string ids
   *   or `{messageId, via:'queue'}` objects) are preserved verbatim and never
   *   overwritten; ids already present in any recognized form are skipped.
   * - New ids are appended in caller order as `{messageId, via:'steer'}`. When
   *   nothing new is added the call is a true no-op (no write, updated_at kept).
   * - Corrupt existing cell (non-JSON / non-array) throws HostMetaError
   *   `group_turn_step_answered_corrupt` instead of clobbering existing ids.
   * - Terminal steps are allowed (commit-time writes land after posting).
   * - Read-only store -> HostMetaReadOnlyError before any read/write.
   */
  markSteerAnsweredInTurn(
    turnId: string,
    catId: string,
    stepIndex: number,
    messageIds: string[]
  ): GroupTurnStepRecord | null {
    this.assertWritable()
    const tid = validateId(turnId, 'turn_id')
    const cid = validateId(catId, 'cat_id')
    const idx = validateStepIndex(stepIndex)
    if (!Array.isArray(messageIds)) {
      throw new Error('messageIds must be an array')
    }
    const incoming: string[] = []
    for (const rawId of messageIds) {
      const messageId = validateId(rawId, 'message_id')
      if (!incoming.includes(messageId)) incoming.push(messageId)
    }
    const db = this.ensureDb()
    return runReplyOrderTransaction(db, (): GroupTurnStepRecord | null => {
      const existing = db
        .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
        .get(tid, idx)
      if (!existing) return null
      if (String(existing.cat_id) !== cid) return null
      const rawCell = existing.answered_in_turn_json
      let entries: unknown[] = []
      if (typeof rawCell === 'string' && rawCell.trim()) {
        let parsed: unknown
        try {
          parsed = JSON.parse(rawCell)
        } catch {
          throw new HostMetaError('group_turn_step_answered_corrupt', { turnId: tid, stepIndex: idx })
        }
        if (!Array.isArray(parsed)) {
          throw new HostMetaError('group_turn_step_answered_corrupt', { turnId: tid, stepIndex: idx })
        }
        entries = parsed
      } else if (rawCell !== null && rawCell !== undefined && typeof rawCell !== 'string') {
        throw new HostMetaError('group_turn_step_answered_corrupt', { turnId: tid, stepIndex: idx })
      }
      const seen = new Set<string>()
      for (const entry of entries) {
        if (typeof entry === 'string' && entry) {
          seen.add(entry)
        } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const messageId = (entry as Record<string, unknown>).messageId
          if (typeof messageId === 'string' && messageId) seen.add(messageId)
        }
      }
      const added: Array<{ messageId: string; via: 'steer' }> = []
      for (const messageId of incoming) {
        if (seen.has(messageId)) continue
        seen.add(messageId)
        added.push({ messageId, via: 'steer' })
      }
      if (added.length === 0) return rowToGroupTurnStep(existing)
      const merged = [...entries, ...added]
      db.prepare(
        'UPDATE group_turn_steps SET answered_in_turn_json = ?, updated_at = ? WHERE turn_id = ? AND step_index = ?'
      ).run(JSON.stringify(merged), Date.now(), tid, idx)
      const updated = db
        .prepare('SELECT * FROM group_turn_steps WHERE turn_id = ? AND step_index = ?')
        .get(tid, idx)
      return updated ? rowToGroupTurnStep(updated) : null
    })
  }

  allocateReplyOrder(nowMs?: number): number {
    this.assertWritable()
    const db = this.ensureDb()
    const nowValue = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now()
    return runReplyOrderTransaction(db, () => allocateReplyOrder(db, nowValue))
  }

  allocateReplyTie(nowMs?: number): number {
    this.assertWritable()
    const db = this.ensureDb()
    const nowValue = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now()
    return runReplyOrderTransaction(db, () => allocateReplyTie(db, nowValue))
  }

  rebaseReplyOrders(nowMs: number = Date.now()): number {
    this.assertWritable()
    const db = this.ensureDb()
    const nowValue = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now()
    return runReplyOrderTransaction(db, () => rebaseReplyOrders(db, nowValue))
  }

  needsReplyOrderRebase(): boolean {
    const db = this.ensureDb()
    return needsReplyOrderRebase(db)
  }

  listAutomationRuntime(): CatsAutomationPersistedState[] {
    const db = this.ensureDb()
    const rows = db.prepare('SELECT * FROM automation_runtime').all()
    return rows.map(row => ({
      automationId: String(row.automation_id ?? ''),
      catId: String(row.cat_id ?? ''),
      failureCount: Number.isFinite(Number(row.failure_count))
        ? Math.max(0, Math.floor(Number(row.failure_count)))
        : 0,
      pausedUntilMs:
        typeof row.paused_until_ms === 'number' && Number.isFinite(row.paused_until_ms)
          ? row.paused_until_ms
          : null,
      failurePaused: Number(row.failure_paused ?? 0) === 1,
      lastTriggeredAtMs:
        typeof row.last_triggered_at_ms === 'number' && Number.isFinite(row.last_triggered_at_ms)
          ? row.last_triggered_at_ms
          : null,
    }))
  }

  loadAutomationRuntimeFull(automationId: string): AutomationRuntimeFullRecord | null {
    const id = normalizeRunFilterId(automationId)
    if (!id) return null
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM automation_runtime WHERE automation_id = ?').get(id)
    return row ? rowToAutomationRuntimeFull(row) : null
  }

  listAutomationRuntimeFull(): AutomationRuntimeFullRecord[] {
    const db = this.ensureDb()
    const rows = db.prepare('SELECT * FROM automation_runtime ORDER BY automation_id ASC').all()
    return rows.map(rowToAutomationRuntimeFull)
  }

  /**
   * P0B §4.1 D: upsert the full runtime row with ON CONFLICT DO UPDATE (never
   * INSERT OR REPLACE, which would reset unrelated columns to defaults).
   * Omitted (undefined) fields preserve the existing row value; explicit null
   * clears nullable fields. `nowMs` is injected so callers/tests control time.
   */
  saveAutomationRuntimeFull(state: AutomationRuntimeFullInput, nowMs: number = Date.now()): AutomationRuntimeFullRecord {
    this.assertWritable()
    if (!state || typeof state !== 'object') {
      throw new Error('automation runtime state must be an object')
    }
    const pick = <T>(camel: T | undefined, snake: T | undefined): T | undefined =>
      camel !== undefined ? camel : snake
    const automationId = validateId(
      pick(state.automationId, state.automation_id),
      'automation_id'
    )
    const db = this.ensureDb()
    const existing = this.loadAutomationRuntimeFull(automationId)

    const pickNullableInt = (incoming: unknown, fallback: number | null): number | null =>
      incoming !== undefined ? finiteIntOrNull(incoming) : fallback
    const pickNonNegativeInt = (incoming: unknown, fallback: number): number =>
      typeof incoming === 'number' && Number.isFinite(incoming) ? Math.max(0, Math.trunc(incoming)) : fallback

    const rawCatId = pick(state.catId, state.cat_id)
    const catId =
      rawCatId !== undefined
        ? typeof rawCatId === 'string'
          ? rawCatId.slice(0, 200)
          : ''
        : (existing?.catId ?? '')
    const failureCount = pickNonNegativeInt(
      pick(state.failureCount, state.failure_count),
      existing?.failureCount ?? 0
    )
    const rawPausedUntil = pick(state.pausedUntilMs, state.paused_until_ms)
    const pausedUntilMs = pickNullableInt(rawPausedUntil, existing?.pausedUntilMs ?? null)
    const rawFailurePaused = pick(state.failurePaused, state.failure_paused)
    const failurePaused = rawFailurePaused !== undefined ? rawFailurePaused === true : (existing?.failurePaused ?? false)
    const rawLastTriggered = pick(state.lastTriggeredAtMs, state.last_triggered_at_ms)
    const lastTriggeredAtMs = pickNullableInt(rawLastTriggered, existing?.lastTriggeredAtMs ?? null)
    const rawLastOccurrence = pick(state.lastOccurrenceMs, state.last_occurrence_ms)
    const lastOccurrenceMs = pickNullableInt(rawLastOccurrence, existing?.lastOccurrenceMs ?? null)
    let missedGraceMinutes = existing?.missedGraceMinutes ?? 720
    const rawGraceInput = pick(state.missedGraceMinutes, state.missed_grace_minutes)
    if (rawGraceInput !== undefined) {
      const rawGrace = finiteIntOrNull(rawGraceInput)
      missedGraceMinutes = rawGrace !== null && rawGrace > 0 ? rawGrace : 720
    }
    const rawPendingRunId = pick(state.pendingRunId, state.pending_run_id)
    const pendingRunId =
      rawPendingRunId !== undefined
        ? normalizeNullableText(rawPendingRunId, 200)
        : (existing?.pendingRunId ?? null)
    const rawPendingScheduled = pick(state.pendingScheduledForMs, state.pending_scheduled_for_ms)
    const pendingScheduledForMs = pickNullableInt(
      rawPendingScheduled,
      existing?.pendingScheduledForMs ?? null
    )
    const rawPendingHeld = pick(state.pendingHeldSpreadMs, state.pending_held_spread_ms)
    const pendingHeldSpreadMs = pickNonNegativeInt(
      rawPendingHeld,
      existing?.pendingHeldSpreadMs ?? 0
    )
    const rawPendingRetryDue = pick(state.pendingRetryDueMs, state.pending_retry_due_ms)
    const pendingRetryDueMs = pickNullableInt(rawPendingRetryDue, existing?.pendingRetryDueMs ?? null)
    const rawRetryAttempt = pickNonNegativeInt(
      pick(state.retryAttempt, state.retry_attempt),
      existing?.retryAttempt ?? 0
    )
    const retryAttempt = Math.min(MAX_START_ATTEMPTS, rawRetryAttempt)
    const rawRetryDue = pick(state.retryDueMs, state.retry_due_ms)
    const retryDueMs = pickNullableInt(rawRetryDue, existing?.retryDueMs ?? null)
    const rawRepeatSkipReason = pick(state.repeatSkipReason, state.repeat_skip_reason)
    const repeatSkipReason =
      rawRepeatSkipReason !== undefined
        ? normalizeNullableText(rawRepeatSkipReason, 100)
        : (existing?.repeatSkipReason ?? null)
    let repeatSkipFoldId = existing?.repeatSkipFoldId ?? null
    const rawRepeatSkipFoldInput = pick(state.repeatSkipFoldId, state.repeat_skip_fold_id)
    if (rawRepeatSkipFoldInput !== undefined) {
      const rawFold = finiteIntOrNull(rawRepeatSkipFoldInput)
      repeatSkipFoldId = rawFold !== null && rawFold > 0 ? rawFold : null
    }
    const rawOnceSettled = pick(state.onceSettledMs, state.once_settled_ms)
    const onceSettledMs = pickNullableInt(rawOnceSettled, existing?.onceSettledMs ?? null)
    const rawScheduleFingerprint = pick(state.scheduleFingerprint, state.schedule_fingerprint)
    const scheduleFingerprint =
      rawScheduleFingerprint !== undefined
        ? normalizeNullableText(rawScheduleFingerprint, 512)
        : (existing?.scheduleFingerprint ?? null)
    const rawLastDefinedNext = pick(state.lastDefinedNextRunAtMs, state.last_defined_next_run_at_ms)
    const lastDefinedNextRunAtMs = pickNullableInt(
      rawLastDefinedNext,
      existing?.lastDefinedNextRunAtMs ?? null
    )
    const rawWakeGateUntil = pick(state.wakeGateUntilMs, state.wake_gate_until_ms)
    const wakeGateUntilMs = pickNullableInt(rawWakeGateUntil, existing?.wakeGateUntilMs ?? null)
    const ms = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now()
    const updatedAt = isoFromMs(ms)

    db.prepare(
      `INSERT INTO automation_runtime (
         automation_id, cat_id, failure_count, paused_until_ms, failure_paused,
         last_triggered_at_ms, updated_at, last_occurrence_ms, missed_grace_minutes,
         pending_run_id, pending_scheduled_for_ms, pending_held_spread_ms,
         pending_retry_due_ms, retry_attempt, retry_due_ms, repeat_skip_reason,
         repeat_skip_fold_id, once_settled_ms, schedule_fingerprint,
         last_defined_next_run_at_ms, wake_gate_until_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(automation_id) DO UPDATE SET
         cat_id = excluded.cat_id,
         failure_count = excluded.failure_count,
         paused_until_ms = excluded.paused_until_ms,
         failure_paused = excluded.failure_paused,
         last_triggered_at_ms = excluded.last_triggered_at_ms,
         updated_at = excluded.updated_at,
         last_occurrence_ms = excluded.last_occurrence_ms,
         missed_grace_minutes = excluded.missed_grace_minutes,
         pending_run_id = excluded.pending_run_id,
         pending_scheduled_for_ms = excluded.pending_scheduled_for_ms,
         pending_held_spread_ms = excluded.pending_held_spread_ms,
         pending_retry_due_ms = excluded.pending_retry_due_ms,
         retry_attempt = excluded.retry_attempt,
         retry_due_ms = excluded.retry_due_ms,
         repeat_skip_reason = excluded.repeat_skip_reason,
         repeat_skip_fold_id = excluded.repeat_skip_fold_id,
         once_settled_ms = excluded.once_settled_ms,
         schedule_fingerprint = excluded.schedule_fingerprint,
         last_defined_next_run_at_ms = excluded.last_defined_next_run_at_ms,
         wake_gate_until_ms = excluded.wake_gate_until_ms`
    ).run(
      automationId,
      catId,
      failureCount,
      pausedUntilMs,
      failurePaused ? 1 : 0,
      lastTriggeredAtMs,
      updatedAt,
      lastOccurrenceMs,
      missedGraceMinutes,
      pendingRunId,
      pendingScheduledForMs,
      pendingHeldSpreadMs,
      pendingRetryDueMs,
      retryAttempt,
      retryDueMs,
      repeatSkipReason,
      repeatSkipFoldId,
      onceSettledMs,
      scheduleFingerprint,
      lastDefinedNextRunAtMs,
      wakeGateUntilMs
    )
    return this.loadAutomationRuntimeFull(automationId)!
  }

  saveAutomationRuntime(state: CatsAutomationPersistedState): void {
    this.saveAutomationRuntimeFull(state, Date.now())
  }

  // -------------------------------------------------------------------------
  // Batch C3 + P0B §4.1: automation run ledger (automation_runs)
  // -------------------------------------------------------------------------

  /**
   * Insert a legacy `running` run row before an automation /run call is issued.
   * Kept for old callers/tests; new runner code uses createPendingAutomationRun.
   */
  recordAutomationRunStart(input: CatsAutomationRunStartInput): string {
    this.assertWritable()
    if (!input || typeof input !== 'object') {
      throw new Error('automation run start input must be an object')
    }
    const automationId = validateId(input.automationId, 'automation_id')
    const catId = validateId(input.catId, 'cat_id')
    const rawTrigger = typeof input.triggerKind === 'string' ? input.triggerKind.trim() : ''
    const triggerKind: CatsAutomationRunTriggerKind = VALID_AUTOMATION_RUN_TRIGGER_KINDS.has(rawTrigger)
      ? (rawTrigger as CatsAutomationRunTriggerKind)
      : 'schedule'
    const occurrenceAtMs = finiteIntOrNull(input.occurrenceAtMs)
    const rawStartedAt = finiteIntOrNull(input.startedAtMs)
    const startedAtMs = rawStartedAt !== null && rawStartedAt > 0 ? rawStartedAt : Date.now()
    const runId = `arun_${randomUUID()}`
    const db = this.ensureDb()
    db.prepare(
      `INSERT INTO automation_runs (
         run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status,
         http_status, error_code, error_message, started_at_ms, finished_at_ms, duration_ms,
         attempt_no, scheduled_for_ms, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, ?, NULL, NULL, 1, ?, ?)`
    ).run(runId, automationId, catId, triggerKind, occurrenceAtMs, startedAtMs, occurrenceAtMs, startedAtMs)
    return runId
  }

  /**
   * Create a canonical `pending` scheduled run row. Atomic with respect to the
   * partial unique index `idx_automation_runs_one_pending`: when a pending
   * schedule row already exists (or the idempotency key already exists), the
   * existing row is returned with `created:false` instead of throwing.
   */
  createPendingAutomationRun(input: CreatePendingAutomationRunInput): CreatePendingAutomationRunResult {
    this.assertWritable()
    if (!input || typeof input !== 'object') {
      throw new Error('automation pending run input must be an object')
    }
    const automationId = validateId(input.automationId ?? input.automation_id, 'automation_id')
    const catId = validateId(input.catId ?? input.cat_id, 'cat_id')
    const rawTriggerInput = input.triggerKind ?? input.trigger_kind
    const rawTrigger = typeof rawTriggerInput === 'string' ? rawTriggerInput.trim() : ''
    const triggerKind: CatsAutomationRunTriggerKind = VALID_AUTOMATION_RUN_TRIGGER_KINDS.has(rawTrigger)
      ? (rawTrigger as CatsAutomationRunTriggerKind)
      : 'schedule'
    const scheduledRaw = finiteIntOrNull(input.scheduledForMs ?? input.scheduled_for_ms)
    if (scheduledRaw === null) throw new Error('scheduledForMs must be a finite integer')
    const scheduledForMs = scheduledRaw
    const attemptInput = input.attemptNo ?? input.attempt_no
    const attemptRaw = attemptInput === undefined ? 1 : finiteIntOrNull(attemptInput)
    if (attemptRaw === null || attemptRaw < 1 || attemptRaw > MAX_START_ATTEMPTS) {
      throw new Error(`attemptNo must be an integer between 1 and ${MAX_START_ATTEMPTS}`)
    }
    const attemptNo = attemptRaw
    const createdAtInput = input.createdAtMs ?? input.created_at_ms
    const createdAtRaw = finiteIntOrNull(createdAtInput)
    const createdAtMs =
      createdAtRaw !== null && createdAtRaw > 0
        ? createdAtRaw
        : typeof createdAtInput === 'number' && Number.isFinite(createdAtInput) && createdAtInput > 0
          ? Math.trunc(createdAtInput)
          : Date.now()
    const idempotencyKeyInput = input.idempotencyKey ?? input.idempotency_key
    const idempotencyKey =
      idempotencyKeyInput === undefined || idempotencyKeyInput === null
        ? null
        : normalizeNullableText(idempotencyKeyInput, 300)
    const retryOfInput = input.retryOfRunId ?? input.retry_of_run_id
    const retryOfRunId =
      retryOfInput === undefined || retryOfInput === null
        ? null
        : normalizeNullableText(retryOfInput, 200)
    const occurrenceInput =
      input.occurrenceAtMs !== undefined ? input.occurrenceAtMs : input.occurrence_at_ms
    const occurrenceAtMs = occurrenceInput !== undefined ? finiteIntOrNull(occurrenceInput) : scheduledForMs
    const suppliedRunId =
      typeof input.runId === 'string' && input.runId.trim() && input.runId.trim().length <= 200
        ? input.runId.trim()
        : null
    const runId = suppliedRunId ?? `arun_${randomUUID()}`
    const db = this.ensureDb()

    const findExistingPending = (): AutomationRunFullRecord | null => {
      const row = db
        .prepare(
          `SELECT * FROM automation_runs
            WHERE automation_id = ? AND status = 'pending' AND trigger_kind = 'schedule'
            ORDER BY COALESCE(scheduled_for_ms, occurrence_at_ms, started_at_ms, 0) DESC, rowid DESC
            LIMIT 1`
        )
        .get(automationId)
      return row ? rowToAutomationRunFull(row) : null
    }
    const findExistingByKey = (): AutomationRunFullRecord | null => {
      if (!idempotencyKey) return null
      const row = db
        .prepare('SELECT * FROM automation_runs WHERE automation_id = ? AND idempotency_key = ? LIMIT 1')
        .get(automationId, idempotencyKey)
      return row ? rowToAutomationRunFull(row) : null
    }

    const tx = db.transaction((): CreatePendingAutomationRunResult => {
      if (triggerKind === 'schedule') {
        const existingPending = findExistingPending()
        if (existingPending) return { ...existingPending, created: false }
      }
      const existingByKey = findExistingByKey()
      if (existingByKey) return { ...existingByKey, created: false }
      db.prepare(
        `INSERT INTO automation_runs (
           run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status,
           http_status, error_code, error_message, started_at_ms, finished_at_ms, duration_ms,
           attempt_no, scheduled_for_ms, created_at_ms, launched_at_ms, dispatched_at_ms,
           retry_of_run_id, retryable_start_failure, idempotency_key, skip_reason, error_params_json
         ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, NULL, NULL, ?, ?, ?, NULL, NULL, ?, 0, ?, NULL, NULL)`
      ).run(
        runId,
        automationId,
        catId,
        triggerKind,
        occurrenceAtMs,
        createdAtMs,
        attemptNo,
        scheduledForMs,
        createdAtMs,
        retryOfRunId,
        idempotencyKey
      )
      const inserted = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(runId)
      if (!inserted) throw new Error('failed to create pending automation run')
      return { ...rowToAutomationRunFull(inserted), created: true }
    })

    try {
      return tx()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('UNIQUE') || msg.includes('CONSTRAINT')) {
        if (triggerKind === 'schedule') {
          const existingPending = findExistingPending()
          if (existingPending) return { ...existingPending, created: false }
        }
        const existingByKey = findExistingByKey()
        if (existingByKey) return { ...existingByKey, created: false }
      }
      throw err
    }
  }

  /** CAS pending -> dispatching. Returns true only for the caller that won the transition. */
  transitionPendingToDispatching(runId: string, launchedAtMs: number, dispatchedAtMs?: number | null): boolean {
    this.assertWritable()
    const rid = normalizeRunFilterId(runId)
    if (!rid) return false
    const launched =
      typeof launchedAtMs === 'number' && Number.isFinite(launchedAtMs) ? Math.trunc(launchedAtMs) : Date.now()
    const db = this.ensureDb()
    const dispatched = finiteIntOrNull(dispatchedAtMs)
    let info: { changes: number }
    if (dispatched !== null) {
      info = db
        .prepare(
          `UPDATE automation_runs
              SET status = 'dispatching', launched_at_ms = ?, dispatched_at_ms = ?
            WHERE run_id = ? AND status = 'pending'`
        )
        .run(launched, dispatched, rid)
    } else {
      info = db
        .prepare(
          `UPDATE automation_runs
              SET status = 'dispatching', launched_at_ms = ?
            WHERE run_id = ? AND status = 'pending'`
        )
        .run(launched, rid)
    }
    return Number(info.changes ?? 0) === 1
  }

  /** Conditional pending/dispatching -> dispatched transition. */
  markDispatched(runId: string, dispatchedAtMs: number): boolean {
    this.assertWritable()
    const rid = normalizeRunFilterId(runId)
    if (!rid) return false
    const dispatched =
      typeof dispatchedAtMs === 'number' && Number.isFinite(dispatchedAtMs)
        ? Math.trunc(dispatchedAtMs)
        : Date.now()
    const db = this.ensureDb()
    const info = db
      .prepare(
        `UPDATE automation_runs
            SET status = 'dispatched', dispatched_at_ms = ?
          WHERE run_id = ? AND status IN ('pending', 'dispatching')`
      )
      .run(dispatched, rid)
    return Number(info.changes ?? 0) === 1
  }

  /**
   * Transition an active row (legacy running, or canonical pending/dispatching/
   * dispatched) to a terminal status. First finish wins: already-terminal rows
   * are returned unchanged. Invalid run_id / patch / non-terminal status return
   * null without touching the DB.
   */
  finishAutomationRun(runId: string, patch: AutomationRunFinishPatch): CatsAutomationRunRecord | null {
    this.assertWritable()
    const rid = normalizeRunFilterId(runId)
    if (!rid || !patch || typeof patch !== 'object') return null
    const rawStatus = typeof patch.status === 'string' ? patch.status : ''
    if (!VALID_AUTOMATION_RUN_TERMINAL_STATUSES.has(rawStatus)) return null
    const status = rawStatus as CatsAutomationRunStatus
    const db = this.ensureDb()
    const existing = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    if (!existing) return null
    const existingStatus = String(existing.status)
    if (!ACTIVE_AUTOMATION_RUN_STATUSES.has(existingStatus)) return rowToAutomationRun(existing)

    const startedAtMs = finiteIntOrNull(existing.started_at_ms) ?? 0
    const rawFinishedAt = finiteIntOrNull(patch.finishedAtMs)
    const finishedAtMs = rawFinishedAt !== null && rawFinishedAt > 0 ? rawFinishedAt : Date.now()
    const rawDuration = finiteIntOrNull(patch.durationMs)
    const durationMs =
      rawDuration !== null && rawDuration >= 0
        ? rawDuration
        : Math.max(0, finishedAtMs - startedAtMs)
    const rawHttp = finiteIntOrNull(patch.httpStatus)
    const httpStatus = rawHttp !== null && rawHttp > 0 && rawHttp <= 999 ? rawHttp : null
    const errorCode = cleanRunText(patch.errorCode, MAX_AUTOMATION_RUN_ERROR_CODE_LEN)
    const errorMessage = cleanRunText(patch.errorMessage, MAX_AUTOMATION_RUN_ERROR_MESSAGE_LEN)

    const existingAttempt = finiteIntOrNull(existing.attempt_no)
    let attemptNo = existingAttempt !== null && existingAttempt >= 1 ? existingAttempt : 1
    if (patch.attemptNo !== undefined) {
      const rawAttempt = finiteIntOrNull(patch.attemptNo)
      if (rawAttempt !== null && rawAttempt >= 1 && rawAttempt <= MAX_START_ATTEMPTS) attemptNo = rawAttempt
    }
    const retryable =
      patch.retryableStartFailure !== undefined
        ? patch.retryableStartFailure === true || patch.retryableStartFailure === 1
          ? 1
          : 0
        : Number(existing.retryable_start_failure ?? 0) === 1
          ? 1
          : 0
    const skipReason =
      patch.skipReason !== undefined
        ? cleanRunText(patch.skipReason, 200)
        : typeof existing.skip_reason === 'string'
          ? existing.skip_reason
          : null
    let errorParamsJson: string | null =
      typeof existing.error_params_json === 'string' ? existing.error_params_json : null
    if (patch.errorParams !== undefined) {
      if (patch.errorParams === null) {
        errorParamsJson = null
      } else {
        try {
          errorParamsJson = JSON.stringify(patch.errorParams)
        } catch {
          errorParamsJson = null
        }
      }
    }
    const launchedAtMs = finiteIntOrNull(patch.launchedAtMs)
    const dispatchedAtMs = finiteIntOrNull(patch.dispatchedAtMs)

    db.prepare(
      `UPDATE automation_runs
         SET status = ?, http_status = ?, error_code = ?, error_message = ?,
             finished_at_ms = ?, duration_ms = ?, attempt_no = ?,
             retryable_start_failure = ?, skip_reason = ?, error_params_json = ?,
             launched_at_ms = COALESCE(?, launched_at_ms),
             dispatched_at_ms = COALESCE(?, dispatched_at_ms)
       WHERE run_id = ? AND status IN ('running', 'pending', 'dispatching', 'dispatched')`
    ).run(
      status,
      httpStatus,
      errorCode,
      errorMessage,
      finishedAtMs,
      durationMs,
      attemptNo,
      retryable,
      skipReason,
      errorParamsJson,
      launchedAtMs,
      dispatchedAtMs,
      rid
    )
    const updated = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    return updated ? rowToAutomationRun(updated) : null
  }

  /** Merge extra structured fields into an existing run's error_params_json (retry exhaustion etc.). */
  updateAutomationRunErrorParams(runId: string, params: Record<string, unknown>): AutomationRunFullRecord | null {
    this.assertWritable()
    const rid = normalizeRunFilterId(runId)
    if (!rid || !params || typeof params !== 'object' || Array.isArray(params)) return null
    const db = this.ensureDb()
    const existing = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    if (!existing) return null
    const merged = { ...(parseJsonObjectOrNull(existing.error_params_json) ?? {}), ...params }
    db.prepare('UPDATE automation_runs SET error_params_json = ? WHERE run_id = ?').run(JSON.stringify(merged), rid)
    const updated = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    return updated ? rowToAutomationRunFull(updated) : null
  }

  /** Full canonical record with read-time status normalization. */
  getAutomationRunFull(runId: string): AutomationRunFullRecord | null {
    const rid = normalizeRunFilterId(runId)
    if (!rid) return null
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    return row ? rowToAutomationRunFull(row) : null
  }

  listAutomationRunsFull(filter?: ListAutomationRunsFilter): AutomationRunFullRecord[] {
    const safeFilter = filter && typeof filter === 'object' ? filter : {}
    const rawLimit = safeFilter.limit
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), MAX_AUTOMATION_RUN_LIMIT)
        : DEFAULT_AUTOMATION_RUN_LIMIT
    const clauses: string[] = []
    const params: Array<string | number> = []
    const automationId = normalizeRunFilterId(safeFilter.automationId)
    if (automationId) {
      clauses.push('automation_id = ?')
      params.push(automationId)
    }
    const catId = normalizeRunFilterId(safeFilter.catId)
    if (catId) {
      clauses.push('cat_id = ?')
      params.push(catId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const db = this.ensureDb()
    const rows = db
      .prepare(`SELECT * FROM automation_runs ${where} ORDER BY started_at_ms DESC, rowid DESC LIMIT ?`)
      .all(...params, limit)
    return rows.map(rowToAutomationRunFull)
  }

  /** Defensive read: invalid/missing ids simply return null. */
  getAutomationRun(runId: string): CatsAutomationRunRecord | null {
    const rid = normalizeRunFilterId(runId)
    if (!rid) return null
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    return row ? rowToAutomationRun(row) : null
  }

  /**
   * List run history, newest first (started_at_ms DESC, rowid DESC tiebreak).
   * Bad filter values are ignored; limit is clamped to 1..100 (default 20).
   */
  listAutomationRuns(filter?: ListAutomationRunsFilter): CatsAutomationRunRecord[] {
    const safeFilter = filter && typeof filter === 'object' ? filter : {}
    const rawLimit = safeFilter.limit
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), MAX_AUTOMATION_RUN_LIMIT)
        : DEFAULT_AUTOMATION_RUN_LIMIT
    const clauses: string[] = []
    const params: Array<string | number> = []
    const automationId = normalizeRunFilterId(safeFilter.automationId)
    if (automationId) {
      clauses.push('automation_id = ?')
      params.push(automationId)
    }
    const catId = normalizeRunFilterId(safeFilter.catId)
    if (catId) {
      clauses.push('cat_id = ?')
      params.push(catId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const db = this.ensureDb()
    const rows = db
      .prepare(`SELECT * FROM automation_runs ${where} ORDER BY started_at_ms DESC, rowid DESC LIMIT ?`)
      .all(...params, limit)
    return rows.map(rowToAutomationRun)
  }

  /**
   * P0B startup recovery/reconcile query: canonical active rows plus legacy
   * `running` rows (old runner crashes). Returned with read-time normalization.
   */
  listPendingAutomationRuns(nowMs?: number): AutomationRunFullRecord[] {
    void nowMs
    const db = this.ensureDb()
    const rows = db
      .prepare(
        `SELECT * FROM automation_runs
          WHERE status IN ('pending', 'dispatching', 'dispatched', 'running')
          ORDER BY CASE WHEN scheduled_for_ms IS NULL THEN 1 ELSE 0 END ASC,
                   scheduled_for_ms ASC, started_at_ms ASC, rowid ASC`
      )
      .all()
    return rows.map(rowToAutomationRunFull)
  }

  /**
   * Conditional pending -> dispatch_failed strand with retryable=0 and the
   * structured skip reason. Returns the updated full record or null when the
   * row is missing / no longer pending.
   */
  strandPendingAutomationRun(
    runId: string,
    options: StrandPendingAutomationRunOptions = {}
  ): AutomationRunFullRecord | null {
    this.assertWritable()
    const rid = normalizeRunFilterId(runId)
    if (!rid) return null
    const db = this.ensureDb()
    const existing = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    if (!existing || String(existing.status) !== 'pending') return null
    const nowRaw = finiteIntOrNull(options.nowMs)
    const nowMs = nowRaw !== null ? nowRaw : Date.now()
    const reason = cleanRunText(options.reason, 200) ?? 'strandedOnRestart'
    const errorCode = cleanRunText(options.errorCode, MAX_AUTOMATION_RUN_ERROR_CODE_LEN)
    const startedAtMs = finiteIntOrNull(existing.started_at_ms) ?? nowMs
    const existingParams = parseJsonObjectOrNull(existing.error_params_json) ?? {}
    const errorParamsJson = JSON.stringify({ ...existingParams, strandReason: reason })
    db.prepare(
      `UPDATE automation_runs
          SET status = 'dispatch_failed',
              retryable_start_failure = 0,
              skip_reason = ?,
              error_params_json = ?,
              error_code = COALESCE(?, error_code),
              finished_at_ms = ?,
              duration_ms = ?
        WHERE run_id = ? AND status = 'pending'`
    ).run(reason, errorParamsJson, errorCode, nowMs, Math.max(0, nowMs - startedAtMs), rid)
    const updated = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(rid)
    return updated ? rowToAutomationRunFull(updated) : null
  }

  /**
   * Overlap guard query: active dispatch rows for an automation. When
   * `exceptScheduledForMs` is provided, rows for that same occurrence are
   * excluded so retries of the same scheduledFor are never treated as overlap.
   */
  listActiveDispatchingRuns(automationId: string, exceptScheduledForMs?: number | null): AutomationRunFullRecord[] {
    const id = normalizeRunFilterId(automationId)
    if (!id) return []
    const db = this.ensureDb()
    const exceptMs = finiteIntOrNull(exceptScheduledForMs)
    let rows: Array<Record<string, unknown>>
    if (exceptMs !== null) {
      rows = db
        .prepare(
          `SELECT * FROM automation_runs
            WHERE automation_id = ? AND status IN ('dispatching', 'dispatched', 'running')
              AND (scheduled_for_ms IS NULL OR scheduled_for_ms <> ?)
            ORDER BY COALESCE(launched_at_ms, started_at_ms) ASC, rowid ASC`
        )
        .all(id, exceptMs)
    } else {
      rows = db
        .prepare(
          `SELECT * FROM automation_runs
            WHERE automation_id = ? AND status IN ('dispatching', 'dispatched', 'running')
            ORDER BY COALESCE(launched_at_ms, started_at_ms) ASC, rowid ASC`
        )
        .all(id)
    }
    return rows.map(rowToAutomationRunFull)
  }

  /**
   * repeatSkip folding (§4.1 C/D): atomically accumulate or open a fold and keep
   * its first skipped ledger row linked; sync runtime.repeat_skip_reason/_fold_id.
   */
  recordSkipFold(input: RecordSkipFoldInput): RecordSkipFoldResult {
    this.assertWritable()
    if (!input || typeof input !== 'object') throw new Error('recordSkipFold input must be an object')
    const automationId = validateId(input.automationId ?? input.automation_id, 'automation_id')
    const catId = validateId(input.catId ?? input.cat_id, 'cat_id')
    const rawReasonInput = input.reasonKey ?? input.reason_key
    const reasonKey = typeof rawReasonInput === 'string' ? rawReasonInput.trim().slice(0, 200) : ''
    if (!reasonKey) throw new Error('reasonKey is required')
    const scheduledRaw = finiteIntOrNull(input.scheduledForMs ?? input.scheduled_for_ms)
    if (scheduledRaw === null) throw new Error('scheduledForMs must be a finite integer')
    const scheduledForMs = scheduledRaw
    const rawEventInput = input.eventKey ?? input.event_key
    const eventKey =
      typeof rawEventInput === 'string' && rawEventInput.trim() ? rawEventInput.trim() : String(scheduledForMs)
    const rawNow = finiteIntOrNull(input.nowMs ?? input.now_ms)
    const nowMs = rawNow !== null ? rawNow : Date.now()
    const nowIsoValue = isoFromMs(nowMs)
    const status: AutomationSkipLedgerStatus = input.status ?? defaultSkipLedgerStatus(reasonKey)
    const db = this.ensureDb()

    const tx = db.transaction((): RecordSkipFoldResult => {
      const runtimeRow = db.prepare('SELECT * FROM automation_runtime WHERE automation_id = ?').get(automationId)
      const openFoldId =
        runtimeRow && runtimeRow.repeat_skip_reason === reasonKey ? finiteIntOrNull(runtimeRow.repeat_skip_fold_id) : null
      let foldRow: Record<string, unknown> | undefined
      if (openFoldId !== null) {
        foldRow = db.prepare('SELECT * FROM automation_skip_folds WHERE fold_id = ?').get(openFoldId)
      }
      if (foldRow && (String(foldRow.automation_id) !== automationId || String(foldRow.reason_key) !== reasonKey)) {
        foldRow = undefined
      }

      if (foldRow) {
        const foldId = Number(foldRow.fold_id)
        const prevKeys = parseJsonArray<unknown>(foldRow.event_keys_json).map(key => String(key))
        const prevCountRaw = finiteIntOrNull(foldRow.occurrence_count)
        const prevCount = prevCountRaw !== null && prevCountRaw >= 1 ? prevCountRaw : 1
        const prevLast = finiteIntOrNull(foldRow.last_occurrence_ms) ?? scheduledForMs
        const prevFirst = finiteIntOrNull(foldRow.first_occurrence_ms) ?? scheduledForMs
        const plan = planRepeatSkipFold({
          current: {
            foldId,
            reasonKey,
            firstOccurrenceMs: prevFirst,
            lastOccurrenceMs: prevLast,
            occurrenceCount: prevCount,
            eventKeys: prevKeys,
          },
          reasonKey,
          scheduledForMs,
          maxEventKeys: REPEAT_SKIP_EVENT_KEYS_LIMIT,
        })
        const newKeys = plan.fold.eventKeys
        const newCount = plan.fold.occurrenceCount
        const newLast = plan.fold.lastOccurrenceMs
        db.prepare(
          `UPDATE automation_skip_folds
              SET last_occurrence_ms = ?, occurrence_count = ?, event_keys_json = ?, updated_at_ms = ?
            WHERE fold_id = ?`
        ).run(newLast, newCount, JSON.stringify(newKeys), nowMs, foldId)
        const ledgerRunId = typeof foldRow.ledger_run_id === 'string' ? foldRow.ledger_run_id : null
        if (ledgerRunId) {
          const ledgerRow = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(ledgerRunId)
          if (ledgerRow) {
            const prevParams = parseJsonObjectOrNull(ledgerRow.error_params_json) ?? {}
            db.prepare('UPDATE automation_runs SET error_params_json = ? WHERE run_id = ?').run(
              JSON.stringify({
                ...prevParams,
                foldId,
                occurrenceCount: newCount,
                count: newCount,
                lastOccurrenceMs: newLast,
                lastOccurrenceAt: newLast,
                eventKey,
              }),
              ledgerRunId
            )
          }
        }
        db.prepare(
          `INSERT INTO automation_runtime (automation_id, cat_id, updated_at, repeat_skip_reason, repeat_skip_fold_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(automation_id) DO UPDATE SET
             repeat_skip_reason = excluded.repeat_skip_reason,
             repeat_skip_fold_id = excluded.repeat_skip_fold_id,
             updated_at = excluded.updated_at`
        ).run(automationId, catId, nowIsoValue, reasonKey, foldId)
        const updatedFold = db.prepare('SELECT * FROM automation_skip_folds WHERE fold_id = ?').get(foldId)!
        const updatedLedger = ledgerRunId
          ? db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(ledgerRunId)
          : undefined
        const foldRecord = rowToAutomationSkipFold(updatedFold)
        const ledgerRecord = updatedLedger ? rowToAutomationRunFull(updatedLedger) : null
        return {
          fold: foldRecord,
          foldId: foldRecord.foldId,
          occurrenceCount: foldRecord.occurrenceCount,
          created: false,
          ledgerRunId,
          ledgerRun: ledgerRecord,
          ledger: ledgerRecord,
        }
      }

      // Open a new fold plus its first skipped_* ledger row in the same tx.
      const runId = `arun_${randomUUID()}`
      db.prepare(
        `INSERT INTO automation_runs (
           run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status,
           http_status, error_code, error_message, started_at_ms, finished_at_ms, duration_ms,
           attempt_no, scheduled_for_ms, created_at_ms, launched_at_ms, dispatched_at_ms,
           retry_of_run_id, retryable_start_failure, idempotency_key, skip_reason, error_params_json
         ) VALUES (?, ?, ?, 'schedule', ?, ?, NULL, NULL, NULL, ?, ?, 0, 1, ?, ?, NULL, NULL, NULL, 0, NULL, ?, NULL)`
      ).run(runId, automationId, catId, scheduledForMs, status, nowMs, nowMs, scheduledForMs, nowMs, reasonKey)
      db.prepare(
        `INSERT INTO automation_skip_folds (
           automation_id, cat_id, reason_key, first_occurrence_ms, last_occurrence_ms,
           occurrence_count, event_keys_json, ledger_run_id, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
      ).run(
        automationId,
        catId,
        reasonKey,
        scheduledForMs,
        scheduledForMs,
        JSON.stringify([eventKey].slice(-REPEAT_SKIP_EVENT_KEYS_LIMIT)),
        runId,
        nowMs,
        nowMs
      )
      const idRow = db.prepare('SELECT last_insert_rowid() AS id').get()
      const foldId = finiteIntOrNull(idRow?.id) ?? 0
      if (foldId <= 0) throw new Error('failed to allocate automation skip fold id')
      const ledgerParams = JSON.stringify({
        foldId,
        occurrenceCount: 1,
        count: 1,
        lastOccurrenceMs: scheduledForMs,
        lastOccurrenceAt: scheduledForMs,
        eventKey,
      })
      db.prepare('UPDATE automation_runs SET error_params_json = ? WHERE run_id = ?').run(ledgerParams, runId)
      db.prepare(
        `INSERT INTO automation_runtime (automation_id, cat_id, updated_at, repeat_skip_reason, repeat_skip_fold_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(automation_id) DO UPDATE SET
           repeat_skip_reason = excluded.repeat_skip_reason,
           repeat_skip_fold_id = excluded.repeat_skip_fold_id,
           updated_at = excluded.updated_at`
      ).run(automationId, catId, nowIsoValue, reasonKey, foldId)
      const foldRowNew = db.prepare('SELECT * FROM automation_skip_folds WHERE fold_id = ?').get(foldId)!
      const ledgerRowNew = db.prepare('SELECT * FROM automation_runs WHERE run_id = ?').get(runId)!
      const foldRecord = rowToAutomationSkipFold(foldRowNew)
      const ledgerRecord = rowToAutomationRunFull(ledgerRowNew)
      return {
        fold: foldRecord,
        foldId: foldRecord.foldId,
        occurrenceCount: foldRecord.occurrenceCount,
        created: true,
        ledgerRunId: runId,
        ledgerRun: ledgerRecord,
        ledger: ledgerRecord,
      }
    })
    return tx()
  }

  /**
   * Delete runs older than `olderThanMs` relative to injected `nowMs` (defaults
   * to Date.now()). Also cleans skip folds whose referenced ledger row is gone
   * (or orphaned rows past retention). Returns the number of removed run rows.
   */
  pruneAutomationRuns(olderThanMs: number = DEFAULT_AUTOMATION_RUN_RETENTION_MS, nowMs: number = Date.now()): number {
    this.assertWritable()
    const retention =
      typeof olderThanMs === 'number' && Number.isFinite(olderThanMs) && olderThanMs >= 0
        ? olderThanMs
        : DEFAULT_AUTOMATION_RUN_RETENTION_MS
    const effectiveNow =
      typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now()
    const cutoff = effectiveNow - retention
    const db = this.ensureDb()
    const result = db
      .prepare('DELETE FROM automation_runs WHERE COALESCE(created_at_ms, started_at_ms) < ?')
      .run(cutoff)
    db.prepare(
      `DELETE FROM automation_skip_folds
        WHERE (ledger_run_id IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM automation_runs r WHERE r.run_id = automation_skip_folds.ledger_run_id))
           OR (ledger_run_id IS NULL AND updated_at_ms < ?)`
    ).run(cutoff)
    return Number(result?.changes ?? 0)
  }

  // -------------------------------------------------------------------------
  // P0D WP2: bot_conversation_acts_for / permission_settings / tidy_state
  // -------------------------------------------------------------------------

  /**
   * Fail-closed acts_for lookup. Missing row or invalid session id -> null.
   * Callers must treat a missing row as "no hold" (generic owner-only bind).
   */
  getActsFor(sessionId: string): BotConversationActsForRecord | null {
    if (!isValidActsForSessionId(sessionId)) return null
    const sid = sessionId.trim()
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM bot_conversation_acts_for WHERE session_id = ?').get(sid)
    return row ? rowToActsForRecord(row) : null
  }

  listActsForByCat(catId: string): BotConversationActsForRecord[] {
    const id = normalizeRunFilterId(catId)
    if (!id) return []
    const db = this.ensureDb()
    const rows = db
      .prepare('SELECT * FROM bot_conversation_acts_for WHERE cat_id = ? ORDER BY updated_at DESC, session_id ASC')
      .all(id)
    return rows.map(rowToActsForRecord)
  }

  upsertActsFor(input: UpsertActsForInput): BotConversationActsForRecord
  upsertActsFor(
    sessionId: string,
    catId: string,
    actsFor: string,
    options?: UpsertActsForOptions
  ): BotConversationActsForRecord
  upsertActsFor(
    inputOrSessionId: UpsertActsForInput | string,
    catIdArg?: string,
    actsForArg?: string,
    optionsArg?: UpsertActsForOptions
  ): BotConversationActsForRecord {
    this.assertWritable()
    const normalized: UpsertActsForInput =
      typeof inputOrSessionId === 'string'
        ? { sessionId: inputOrSessionId, catId: catIdArg, actsFor: actsForArg, ...(optionsArg ?? {}) }
        : (inputOrSessionId ?? {})
    if (typeof normalized !== 'object' || normalized === null) {
      throw new Error('upsertActsFor input must be an object')
    }
    const rawSessionId = normalized.sessionId ?? normalized.session_id
    const rawCatId = normalized.catId ?? normalized.cat_id
    const rawActsFor = normalized.actsFor ?? normalized.acts_for
    if (!isValidActsForSessionId(rawSessionId)) {
      throw new Error('invalid acts_for session_id')
    }
    const sessionId = rawSessionId.trim()
    const catId = validateId(rawCatId, 'cat_id')
    if (!isValidActsForValue(rawActsFor)) {
      throw new Error('invalid acts_for value: expected owner | anyone | member:<id>')
    }
    const rawTriggeredBy = normalized.triggeredBy !== undefined ? normalized.triggeredBy : normalized.triggered_by
    const triggeredBy =
      rawTriggeredBy === undefined || rawTriggeredBy === null
        ? null
        : normalizeNullableText(rawTriggeredBy, 200)
    const rawListHolder = normalized.listHolder !== undefined ? normalized.listHolder : normalized.list_holder
    const listHolder =
      rawListHolder === undefined || rawListHolder === null ? null : normalizeNullableText(rawListHolder, 200)
    const source = normalizeNullableText(normalized.source, 64) ?? 'local'
    const rawNow = finiteIntOrNull(normalized.nowMs)
    const nowMs = rawNow !== null ? rawNow : Date.now()
    const db = this.ensureDb()
    const conflictClause = normalized.ignoreExisting === true
      ? 'ON CONFLICT(session_id) DO NOTHING'
      : `ON CONFLICT(session_id) DO UPDATE SET
           cat_id = excluded.cat_id,
           acts_for = excluded.acts_for,
           triggered_by = excluded.triggered_by,
           list_holder = excluded.list_holder,
           source = excluded.source,
           updated_at = excluded.updated_at,
           generation = bot_conversation_acts_for.generation + 1`
    db.prepare(
      `INSERT INTO bot_conversation_acts_for (
         session_id, cat_id, acts_for, triggered_by, list_holder, source, created_at, updated_at, generation
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
       ${conflictClause}`
    ).run(sessionId, catId, rawActsFor, triggeredBy, listHolder, source, nowMs, nowMs)
    const row = db.prepare('SELECT * FROM bot_conversation_acts_for WHERE session_id = ?').get(sessionId)
    if (!row) throw new Error('failed to upsert acts_for')
    return rowToActsForRecord(row)
  }

  clearActsFor(sessionId: string): boolean {
    this.assertWritable()
    if (!isValidActsForSessionId(sessionId)) return false
    const sid = sessionId.trim()
    const db = this.ensureDb()
    const info = db.prepare('DELETE FROM bot_conversation_acts_for WHERE session_id = ?').run(sid)
    return Number(info?.changes ?? 0) > 0
  }

  /**
   * Returns persisted permission settings merged over defaults
   * `{ agentPermissionDefault: 'own', agentPermissionOverrides: {} }`.
   * Invalid stored values are normalized on read (default -> own, bad override dropped).
   */
  getPermissionSettings(): PermissionSettings {
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM permission_settings WHERE id = 1').get()
    if (!row) return { agentPermissionDefault: 'own', agentPermissionOverrides: {} }
    const rawDefault = row.agent_permission_default
    const agentPermissionDefault: PermissionChoice = isPermissionChoice(rawDefault) ? rawDefault : 'own'
    let parsedOverrides: unknown = {}
    if (typeof row.agent_permission_overrides_json === 'string' && row.agent_permission_overrides_json) {
      try {
        parsedOverrides = JSON.parse(row.agent_permission_overrides_json)
      } catch {
        parsedOverrides = {}
      }
    }
    return {
      agentPermissionDefault,
      agentPermissionOverrides: normalizePermissionOverrides(parsedOverrides),
    }
  }

  /**
   * Partial setter: omitted fields keep their current value; `null` overrides
   * clears all overrides; override value `"default"` removes that agent override.
   * Illegal choices are rejected at write time.
   */
  setPermissionSettings(input: PermissionSettingsInput): PermissionSettings {
    this.assertWritable()
    const current = this.getPermissionSettings()
    const patch = input && typeof input === 'object' ? input : {}
    let agentPermissionDefault: PermissionChoice = current.agentPermissionDefault
    if (patch.agentPermissionDefault !== undefined) {
      if (!isPermissionChoice(patch.agentPermissionDefault)) {
        throw new Error('invalid agentPermissionDefault')
      }
      agentPermissionDefault = patch.agentPermissionDefault
    }
    let overrides: Record<string, PermissionChoice> = { ...current.agentPermissionOverrides }
    if (patch.agentPermissionOverrides !== undefined) {
      if (patch.agentPermissionOverrides === null) {
        overrides = {}
      } else if (typeof patch.agentPermissionOverrides === 'object' && !Array.isArray(patch.agentPermissionOverrides)) {
        const next: Record<string, PermissionChoice> = {}
        for (const key of Object.keys(patch.agentPermissionOverrides)) {
          if (!key || key.length > 100) throw new Error('invalid agent id in permission overrides')
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            throw new Error('invalid agent id in permission overrides')
          }
          const value = (patch.agentPermissionOverrides as Record<string, unknown>)[key]
          if (value === 'default') continue
          if (!isPermissionChoice(value)) throw new Error(`invalid permission override for ${key}`)
          next[key] = value
        }
        overrides = next
      } else {
        throw new Error('invalid agentPermissionOverrides')
      }
    }
    const db = this.ensureDb()
    const nowIsoValue = nowIso()
    db.prepare(
      `INSERT INTO permission_settings (id, agent_permission_default, agent_permission_overrides_json, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent_permission_default = excluded.agent_permission_default,
         agent_permission_overrides_json = excluded.agent_permission_overrides_json,
         updated_at = excluded.updated_at`
    ).run(agentPermissionDefault, JSON.stringify(overrides), nowIsoValue)
    return { agentPermissionDefault, agentPermissionOverrides: overrides }
  }

  getTidyState(catId: string): TidyStateRecord | null {
    const id = normalizeRunFilterId(catId)
    if (!id) return null
    const db = this.ensureDb()
    const row = db.prepare('SELECT * FROM tidy_state WHERE cat_id = ?').get(id)
    if (!row) return null
    const rawRuns = parseJsonArray<unknown>(row.runs_json)
    const runs = rawRuns.filter(
      (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
    )
    return {
      catId: String(row.cat_id ?? ''),
      throughMs: finiteIntOrNull(row.through_ms),
      offeredAtMs: finiteIntOrNull(row.offered_at_ms),
      checkedAtMs: finiteIntOrNull(row.checked_at_ms),
      runs,
      updatedAtMs: finiteIntOrNull(row.updated_at_ms) ?? 0,
    }
  }

  setTidyState(input: SetTidyStateInput): TidyStateRecord {
    this.assertWritable()
    if (!input || typeof input !== 'object') throw new Error('setTidyState input must be an object')
    const catId = validateId(input.catId, 'cat_id')
    const db = this.ensureDb()
    const existing = this.getTidyState(catId)
    const pickNullable = (incoming: unknown, fallback: number | null): number | null =>
      incoming === undefined ? fallback : finiteIntOrNull(incoming)
    const throughMs = pickNullable(input.throughMs, existing?.throughMs ?? null)
    const offeredAtMs = pickNullable(input.offeredAtMs, existing?.offeredAtMs ?? null)
    const checkedAtMs = pickNullable(input.checkedAtMs, existing?.checkedAtMs ?? null)
    let runs = existing?.runs ?? []
    if (input.runs !== undefined) {
      if (!Array.isArray(input.runs)) throw new Error('tidy_state runs must be an array')
      runs = input.runs.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
      )
    }
    const rawNow = finiteIntOrNull(input.nowMs)
    const nowMs = rawNow !== null ? rawNow : Date.now()
    db.prepare(
      `INSERT INTO tidy_state (cat_id, through_ms, offered_at_ms, checked_at_ms, runs_json, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cat_id) DO UPDATE SET
         through_ms = excluded.through_ms,
         offered_at_ms = excluded.offered_at_ms,
         checked_at_ms = excluded.checked_at_ms,
         runs_json = excluded.runs_json,
         updated_at_ms = excluded.updated_at_ms`
    ).run(catId, throughMs, offeredAtMs, checkedAtMs, JSON.stringify(runs), nowMs)
    return this.getTidyState(catId)!
  }

  private isAvatarReferenced(hash: string, db: SQLiteDatabase): boolean {
    const catRow = db.prepare('SELECT 1 AS found FROM cat_meta WHERE avatar_hash = ? LIMIT 1').get(hash)
    if (catRow) return true
    const groupRow = db.prepare('SELECT 1 AS found FROM group_meta WHERE avatar_hash = ? LIMIT 1').get(hash)
    return Boolean(groupRow)
  }

  private removeAvatarFileIfUnreferenced(hash: string, db: SQLiteDatabase): string[] {
    if (!SHA256_HEX_RE.test(hash) || this.isAvatarReferenced(hash, db)) {
      return []
    }
    const removed: string[] = []
    for (const ext of ['png', 'jpg', 'webp'] as const) {
      const filename = `${hash}.${ext}`
      const filePath = join(this.avatarsDir, filename)
      if (existsSync(filePath)) {
        unlinkSync(filePath)
        removed.push(filename)
      }
    }
    return removed
  }

  gcUnreferencedAvatars(db: SQLiteDatabase = this.ensureDb()): string[] {
    this.assertWritable()
    if (!existsSync(this.avatarsDir)) return []
    const catRows = db.prepare('SELECT DISTINCT avatar_hash FROM cat_meta WHERE avatar_hash IS NOT NULL').all()
    const groupRows = db.prepare('SELECT DISTINCT avatar_hash FROM group_meta WHERE avatar_hash IS NOT NULL').all()
    const referenced = new Set(
      [...catRows, ...groupRows].map(r => String(r.avatar_hash)).filter(h => SHA256_HEX_RE.test(h))
    )
    const removed: string[] = []
    for (const entry of readdirSync(this.avatarsDir)) {
      const match = AVATAR_FILE_RE.exec(entry)
      if (!match) continue
      const hash = match[1]
      if (!referenced.has(hash)) {
        unlinkSync(join(this.avatarsDir, entry))
        removed.push(entry)
      }
    }
    return removed
  }
}
