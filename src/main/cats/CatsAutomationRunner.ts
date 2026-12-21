import { getNextCronOccurrence, validateCronSchedule } from '../../shared/cronSchedule'
import {
  parseAutomationSchedule,
  nextOccurrenceAfter,
  latestOccurrenceAtOrBefore,
  computeHeldSpreadMs,
  computeBaseJitterMs,
  type CanonicalSchedule,
} from '../../shared/automationSchedule'
import {
  AUTOMATION_SKIP_REASONS,
  DEFAULT_MISSED_GRACE_MINUTES,
  DEFAULT_MISSED_RUN_POLICY,
  DEFAULT_WAKE_GATE_BASE_MS,
  DEFAULT_WAKE_GATE_STEP_MS,
  DEFAULT_MAX_WAKE_GATE_MS,
  MAX_START_ATTEMPTS,
  RETRY_LADDER_MS,
  canonicalizeAutomationRunStatus,
  classifyStartFailure,
  computeRetryDueMs,
  computeWakeGateHoldMs,
  decidePendingReconcile,
  isMissedBeyondGrace,
  scheduleFingerprintChanged,
  type CanonicalAutomationRunStatus,
  type PendingReconcileDecision,
} from '../../shared/automationPolicy'

/**
 * P0B Phase 3: host-owned automation scheduler state machine.
 *
 * The sidecar exposes unified automation CRUD + manual `/run` endpoints.
 * The sidecar's upstream PersistentScheduler never executes automation rows;
 * this main-process runner remains the single automatic trigger for
 * `/api/cats/:catId/automations/:id/run`.
 *
 * State machine (P0B §4.3):
 *  - each occurrence is a `pending` row in `automation_runs`;
 *  - launch = acquire slot -> CAS pending->dispatching -> POST /run -> terminal finish;
 *  - retryable start failures use the fixed Orca ladder [2m, 5m, 15m, 30m]
 *    for attempts 1..5 (attempt 5 failure exhausts, never creates attempt 6);
 *  - startup recovery settles in-flight rows as dispatch_failed and reconciles
 *    pending rows through the four-state `decidePendingReconcile` decision;
 *  - grace/missed skips and repeatable skip reasons fold into
 *    `automation_skip_folds` via `recordSkipFold`;
 *  - wake gate / held spread is computed once for a new pending and persisted.
 *
 * Legacy schedule parsing helpers (`parseCatAutomationSchedule` /
 * `computeCatAutomationNextRunAt`) remain exported for existing callers/tests.
 */

export interface CatsAutomationApiRequest {
  method: 'GET' | 'POST'
  path: string
  body?: unknown
  /** Optional abort signal used by the runner to cancel a timed-out `/run` request. */
  signal?: AbortSignal
}

export interface CatsAutomationApiResponse<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: { code: string; message: string }
}

export interface CatsAutomationApiClient {
  request<T = unknown>(req: CatsAutomationApiRequest): Promise<CatsAutomationApiResponse<T>>
}

export interface CatsAutomationLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface CatAutomationRecord {
  automation_id?: string
  key?: string
  name?: string
  prompt?: string
  schedule_type?: string
  schedule_expr?: string
  rrule?: string | null
  timezone?: string | null
  dtstart_ms?: number | string | null
  once_by_ms?: number | string | null
  missed_run_policy?: string | null
  missed_run_grace_minutes?: number | string | null
  enabled?: boolean
  last_run_at?: string | null
  last_status?: string | null
  created_at?: string | null
  updated_at?: string | null
  builtin?: boolean
}

export interface CatsAutomationRunnerOptions {
  apiClient: CatsAutomationApiClient
  /** How often the daemon scans Cats / automations. Default 30s. */
  pollIntervalMs?: number
  /** Random 0..spreadMs jitter before triggering a new due occurrence. Default 30s. */
  spreadMs?: number
  /** Legacy exponential backoff options (accepted for compatibility; retries use the fixed P0B ladder). */
  retryBaseMs?: number
  retryMaxMs?: number
  /** Legacy failure-pause threshold (accepted for compatibility; new logic never writes failure_paused). */
  maxConsecutiveFailures?: number
  /** Injectable randomness (0..1); called at most once per newly created pending occurrence. */
  rng?: () => number
  /** Injectable clock in epoch ms. */
  now?: () => number
  logger?: CatsAutomationLogger
  /** Global automation trigger concurrency cap. Default 2. */
  maxConcurrency?: number
  /** Per-run request timeout; timed-out runs abort, release the slot and count as retryable failures. Default 120s. */
  runTimeoutMs?: number
  /** Persist runtime state across restarts (full P0B store or legacy loadAll/save projection). */
  runtimeStore?: CatsAutomationRuntimeStore | CatsAutomationHostStore
  /**
   * Automation run ledger store. `CatsHostMetaStore` satisfies the full P0B
   * structural contract; a full `runtimeStore` is also accepted. When no full
   * store is provided, an in-memory store with identical semantics is used.
   */
  runStore?: CatsAutomationRuntimeStore | CatsAutomationHostStore | CatsAutomationRunStore
  /** Wake gate base hold ms when settling/other unsettled automations exist. Default 5s. */
  wakeGateBaseMs?: number
  wakeGateStepMs?: number
  maxWakeGateMs?: number
  /** Cap for jitter + wake gate hold. Default spreadMs + maxWakeGateMs. */
  maxHeldSpreadMs?: number
  /**
   * Surface settling flag for the wake gate. When omitted, direct `tick()`
   * calls start settled (false) while `start()` arms one settling first tick.
   */
  surfaceSettling?: boolean
}

export type CatsAutomationLegacyRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'skipped'
  | 'cancelled'
export type CatsAutomationRunStatus = CatsAutomationLegacyRunStatus | CanonicalAutomationRunStatus
export type CatsAutomationRunTriggerKind = 'schedule' | 'event' | 'manual'

export interface CatsAutomationRunStartInput {
  automationId: string
  catId: string
  triggerKind?: CatsAutomationRunTriggerKind
  occurrenceAtMs?: number | null
  startedAtMs?: number
}

export interface CatsAutomationRunFinishPatch {
  status: CatsAutomationRunStatus
  httpStatus?: number | null
  errorCode?: string | null
  errorMessage?: string | null
  finishedAtMs?: number
  durationMs?: number
  attemptNo?: number
  retryableStartFailure?: boolean | number
  skipReason?: string | null
  errorParams?: Record<string, unknown> | null
  launchedAtMs?: number | null
  dispatchedAtMs?: number | null
}

export interface CatsAutomationRunRecord {
  runId: string
  automationId: string
  catId: string
  triggerKind: CatsAutomationRunTriggerKind
  occurrenceAtMs: number | null
  status: CatsAutomationRunStatus
  httpStatus: number | null
  errorCode: string | null
  errorMessage: string | null
  startedAtMs: number
  finishedAtMs: number | null
  durationMs: number | null
}

/** Public snapshot of an in-flight automation run (safe to hand to UI/IPC). */
export interface CatsAutomationActiveRun {
  runId: string
  catId: string
  automationId: string
  startedAtMs: number
}

export interface CatsAutomationActiveRunFilter {
  catId?: string
  automationId?: string
}

/** Structural contract implemented by CatsHostMetaStore (automation_runs table). */
export interface CatsAutomationRunStore {
  recordAutomationRunStart(input: CatsAutomationRunStartInput): string
  finishAutomationRun(runId: string, patch: CatsAutomationRunFinishPatch): unknown
}

/** Optional legacy persistence hook (old loadAll/save shape). */
export interface CatsAutomationRuntimeStore {
  loadAll(): CatsAutomationPersistedState[]
  save(state: CatsAutomationPersistedState): void
}

export interface CatsAutomationPersistedState {
  automationId: string
  catId: string
  failureCount: number
  pausedUntilMs: number | null
  failurePaused: boolean
  lastTriggeredAtMs: number | null
}

export interface CatsAutomationRuntimeFullRecord {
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
  automation_id: string
  cat_id: string
  last_occurrence_ms: number | null
  pending_run_id: string | null
  pending_scheduled_for_ms: number | null
  pending_held_spread_ms: number
  pending_retry_due_ms: number | null
  retry_attempt: number
  retry_due_ms: number | null
  repeat_skip_reason: string | null
  repeat_skip_fold_id: number | null
  once_settled_ms: number | null
  schedule_fingerprint: string | null
  wake_gate_until_ms: number | null
}

export interface CatsAutomationRuntimeFullInput {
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

export interface CatsAutomationRunFullRecord {
  runId: string
  automationId: string
  catId: string
  triggerKind: CatsAutomationRunTriggerKind
  occurrenceAtMs: number | null
  status: CanonicalAutomationRunStatus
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
  run_id: string
  automation_id: string
  cat_id: string
  scheduled_for_ms: number | null
  occurrence_at_ms: number | null
  attempt_no: number
}

export interface CatsAutomationCreatePendingInput {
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
  status?: 'pending'
}

export interface CatsAutomationSkipFoldRecord {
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
  fold_id: number
  occurrence_count: number
  last_occurrence_ms: number
  event_keys_json: string
  ledger_run_id: string | null
}

export interface CatsAutomationRecordSkipFoldInput {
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
  status?: 'skipped_precheck' | 'skipped_missed' | 'skipped_unavailable' | 'skipped_needs_interactive_auth'
}

export interface CatsAutomationRecordSkipFoldResult {
  fold: CatsAutomationSkipFoldRecord
  foldId: number
  occurrenceCount: number
  created: boolean
  ledgerRunId: string | null
  ledgerRun: CatsAutomationRunFullRecord | null
  ledger: CatsAutomationRunFullRecord | null
}

/** P0B §4.1 D full store contract (CatsHostMetaStore satisfies it structurally). */
export interface CatsAutomationHostStore {
  loadAutomationRuntimeFull(automationId: string): CatsAutomationRuntimeFullRecord | null
  listAutomationRuntimeFull(): CatsAutomationRuntimeFullRecord[]
  saveAutomationRuntimeFull(
    state: CatsAutomationRuntimeFullInput,
    nowMs?: number
  ): CatsAutomationRuntimeFullRecord
  createPendingAutomationRun(
    input: CatsAutomationCreatePendingInput
  ): CatsAutomationRunFullRecord & { created: boolean }
  transitionPendingToDispatching(runId: string, launchedAtMs: number, dispatchedAtMs?: number | null): boolean
  markDispatched(runId: string, dispatchedAtMs: number): boolean
  finishAutomationRun(runId: string, patch: CatsAutomationRunFinishPatch): unknown
  listPendingAutomationRuns(nowMs?: number): CatsAutomationRunFullRecord[]
  strandPendingAutomationRun(
    runId: string,
    options?: { nowMs?: number; reason?: string; errorCode?: string | null }
  ): CatsAutomationRunFullRecord | null
  listActiveDispatchingRuns(
    automationId: string,
    exceptScheduledForMs?: number | null
  ): CatsAutomationRunFullRecord[]
  recordSkipFold(input: CatsAutomationRecordSkipFoldInput): CatsAutomationRecordSkipFoldResult
  updateAutomationRunErrorParams(
    runId: string,
    params: Record<string, unknown>
  ): CatsAutomationRunFullRecord | null
  getAutomationRunFull?(runId: string): CatsAutomationRunFullRecord | null
  recordAutomationRunStart?(input: CatsAutomationRunStartInput): string
}

export interface CatsAutomationRuntimeSnapshot {
  catId: string
  failureCount: number
  pausedUntilMs: number | null
  failurePaused: boolean
  inFlight: boolean
  lastTriggeredAtMs: number | null
  /** Local-only anchor for a cancelled occurrence; never written to server last_run_at. */
  skippedOccurrenceMs: number | null
  nextRunAtMs: number | null
  pendingOccurrenceMs: number | null
  pendingJitterMs: number | null
}

export type ParsedCatAutomationSchedule =
  | { kind: 'cron'; expression: string }
  | { kind: 'interval'; intervalMs: number }

export type CatAutomationParseResult =
  | { kind: 'event' }
  | ParsedCatAutomationSchedule
  | null

interface RuntimeState {
  automationId: string
  catId: string
  loaded: boolean
  failureCount: number
  pausedUntilMs: number | null
  failurePaused: boolean
  inFlight: boolean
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
  skippedOccurrenceMs: number | null
  nextRunAtMs: number | null
  /** Legacy snapshot aliases (pendingOccurrenceMs/pendingJitterMs are derived on read). */
  pendingOccurrenceMs: number | null
  pendingJitterMs: number | null
}

type ActiveAutomationRunTerminal = 'cancelled' | 'timeout' | 'response' | 'error'

class AutomationRunCancelledError extends Error {
  readonly code = 'run_cancelled'

  constructor() {
    super('automation run cancelled')
    this.name = 'AbortError'
  }
}

interface ActiveAutomationRun extends CatsAutomationActiveRun {
  ledgerRunId: string | null
  controller: AbortController
  terminal: ActiveAutomationRunTerminal | null
  cancelledError?: AutomationRunCancelledError
  finishRecorded: boolean
}

interface SlotWaiter {
  catId: string
  automationId: string
  settled: boolean
  resolve: (acquired: boolean) => void
}

type CancelActiveRunsFilterParse =
  | { ok: true; catId: string | null; automationId: string | null }
  | { ok: false; reason: string }

interface CatsListPayload {
  items?: Array<{ cat_id?: string; state?: string }>
}

interface AutomationsPayload {
  automations?: CatAutomationRecord[]
}

const DEFAULT_POLL_INTERVAL_MS = 30_000
const DEFAULT_SPREAD_MS = 30_000
const DEFAULT_MAX_CONCURRENCY = 2
const DEFAULT_RUN_TIMEOUT_MS = 120_000
const MEMORY_AUTOMATION_KEY = 'memory_maintenance'
const MAX_AUTOMATION_RUN_ERROR_CODE_CHARS = 100
const MAX_AUTOMATION_RUN_ERROR_MESSAGE_CHARS = 1000
const DAILY_TIME_RE = /^(\d{1,2}):(\d{2})$/
const INTERVAL_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h|hr|d)?$/i
const ACTIVE_RAW_RUN_STATUSES = new Set(['pending', 'dispatching', 'dispatched', 'running'])
const ACTIVE_CANONICAL_RUN_STATUSES = new Set(['pending', 'dispatching', 'dispatched'])

const defaultLogger: CatsAutomationLogger = {
  info: message => console.log(`[cats-automation] ${message}`),
  warn: message => console.warn(`[cats-automation] ${message}`),
  error: message => console.error(`[cats-automation] ${message}`),
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseNumberLike(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value.trim()))) {
    return Number(value.trim())
  }
  return null
}

function parseIntervalMs(expr: string): number | null {
  const match = INTERVAL_RE.exec(expr.trim())
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = (match[2] || 'm').toLowerCase()
  const multiplier =
    unit === 'ms'
      ? 1
      : unit === 's' || unit === 'sec'
        ? 1_000
        : unit === 'm' || unit === 'min'
          ? 60_000
          : unit === 'h' || unit === 'hr'
            ? 3_600_000
            : 86_400_000
  const ms = Math.round(amount * multiplier)
  return ms > 0 ? ms : null
}

function validateCronExpression(expression: string): string | null {
  const trimmed = expression.trim()
  if (validateCronSchedule(trimmed)) return null
  // Cats semantics: only schedules with a real future occurrence are accepted.
  if (!getNextCronOccurrence(trimmed, new Date())) return null
  return trimmed
}

/**
 * Legacy schedule parser kept for compatibility with existing callers/tests.
 * The runner itself uses the canonical `parseAutomationSchedule` module.
 */
export function parseCatAutomationSchedule(
  scheduleType: unknown,
  scheduleExpr: unknown
): CatAutomationParseResult {
  const type = typeof scheduleType === 'string' ? scheduleType.trim().toLowerCase() : ''
  const expr = typeof scheduleExpr === 'string' ? scheduleExpr.trim() : ''
  if (type === 'event') return { kind: 'event' }
  if (type === 'interval') {
    const intervalMs = parseIntervalMs(expr)
    return intervalMs ? { kind: 'interval', intervalMs } : null
  }
  if (type === 'daily') {
    const timeMatch = DAILY_TIME_RE.exec(expr)
    if (timeMatch) {
      const hour = Number(timeMatch[1])
      const minute = Number(timeMatch[2])
      if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
      const expression = `${minute} ${hour} * * *`
      return validateCronExpression(expression) ? { kind: 'cron', expression } : null
    }
    const expression = validateCronExpression(expr)
    return expression ? { kind: 'cron', expression } : null
  }
  if (type === 'cron') {
    const expression = validateCronExpression(expr)
    return expression ? { kind: 'cron', expression } : null
  }
  return null
}

/** Compute the next occurrence strictly after `anchorMs` in local time. */
export function computeCatAutomationNextRunAt(
  schedule: ParsedCatAutomationSchedule,
  anchorMs: number
): number | null {
  if (!Number.isFinite(anchorMs)) return null
  if (schedule.kind === 'interval') {
    return anchorMs + schedule.intervalMs
  }
  try {
    const next = getNextCronOccurrence(schedule.expression, new Date(anchorMs))
    return next ? next.getTime() : null
  } catch {
    return null
  }
}

function isFullAutomationStore(value: unknown): value is CatsAutomationHostStore {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.loadAutomationRuntimeFull === 'function' &&
    typeof candidate.saveAutomationRuntimeFull === 'function' &&
    typeof candidate.createPendingAutomationRun === 'function' &&
    typeof candidate.transitionPendingToDispatching === 'function' &&
    typeof candidate.markDispatched === 'function' &&
    typeof candidate.finishAutomationRun === 'function' &&
    typeof candidate.listPendingAutomationRuns === 'function' &&
    typeof candidate.strandPendingAutomationRun === 'function' &&
    typeof candidate.listActiveDispatchingRuns === 'function' &&
    typeof candidate.recordSkipFold === 'function' &&
    typeof candidate.updateAutomationRunErrorParams === 'function'
  )
}

function asLegacyRunStore(value: unknown): CatsAutomationRunStore | undefined {
  if (!value || typeof value !== 'object') return undefined
  const candidate = value as Partial<CatsAutomationRunStore>
  return typeof candidate.recordAutomationRunStart === 'function' &&
    typeof candidate.finishAutomationRun === 'function'
    ? (candidate as CatsAutomationRunStore)
    : undefined
}

function isoFromMs(ms: number): string {
  const safe = typeof ms === 'number' && Number.isFinite(ms) ? ms : 0
  return new Date(safe).toISOString()
}

function toIsoOrNow(ms: number): string {
  return isoFromMs(ms)
}

function normalizeErrorText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > max ? `${trimmed.slice(0, max - 3)}...` : trimmed
}

function emptyRuntimeRecord(automationId: string, catId: string, nowMs: number): CatsAutomationRuntimeFullRecord {
  const updatedAt = toIsoOrNow(nowMs)
  return {
    automationId,
    catId,
    failureCount: 0,
    pausedUntilMs: null,
    failurePaused: false,
    lastTriggeredAtMs: null,
    lastOccurrenceMs: null,
    missedGraceMinutes: DEFAULT_MISSED_GRACE_MINUTES,
    pendingRunId: null,
    pendingScheduledForMs: null,
    pendingHeldSpreadMs: 0,
    pendingRetryDueMs: null,
    retryAttempt: 0,
    retryDueMs: null,
    repeatSkipReason: null,
    repeatSkipFoldId: null,
    onceSettledMs: null,
    scheduleFingerprint: null,
    lastDefinedNextRunAtMs: null,
    wakeGateUntilMs: null,
    updatedAt,
    automation_id: automationId,
    cat_id: catId,
    last_occurrence_ms: null,
    pending_run_id: null,
    pending_scheduled_for_ms: null,
    pending_held_spread_ms: 0,
    pending_retry_due_ms: null,
    retry_attempt: 0,
    retry_due_ms: null,
    repeat_skip_reason: null,
    repeat_skip_fold_id: null,
    once_settled_ms: null,
    schedule_fingerprint: null,
    wake_gate_until_ms: null,
  }
}

function cloneRuntimeRecord(record: CatsAutomationRuntimeFullRecord): CatsAutomationRuntimeFullRecord {
  return { ...record }
}

function cloneRunRecord(record: CatsAutomationRunFullRecord): CatsAutomationRunFullRecord {
  return { ...record, errorParams: record.errorParams ? { ...record.errorParams } : null }
}

interface MemoryRunInternal {
  runId: string
  automationId: string
  catId: string
  triggerKind: CatsAutomationRunTriggerKind
  occurrenceAtMs: number | null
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
}

interface MemoryFoldInternal {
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
}

function memoryRunToFull(run: MemoryRunInternal): CatsAutomationRunFullRecord {
  const canonical = canonicalizeAutomationRunStatus(run.rawStatus, run.errorCode, run.skipReason)
  return {
    runId: run.runId,
    automationId: run.automationId,
    catId: run.catId,
    triggerKind: run.triggerKind,
    occurrenceAtMs: run.occurrenceAtMs,
    status: canonical.status,
    rawStatus: run.rawStatus,
    httpStatus: run.httpStatus,
    errorCode: canonical.errorCode,
    errorMessage: run.errorMessage,
    startedAtMs: run.startedAtMs,
    finishedAtMs: run.finishedAtMs,
    durationMs: run.durationMs,
    attemptNo: run.attemptNo,
    scheduledForMs: run.scheduledForMs,
    createdAtMs: run.createdAtMs,
    launchedAtMs: run.launchedAtMs,
    dispatchedAtMs: run.dispatchedAtMs,
    retryOfRunId: run.retryOfRunId,
    retryableStartFailure: run.retryableStartFailure,
    idempotencyKey: run.idempotencyKey,
    skipReason: canonical.skipReason,
    errorParams: run.errorParams ? { ...run.errorParams } : null,
    run_id: run.runId,
    automation_id: run.automationId,
    cat_id: run.catId,
    scheduled_for_ms: run.scheduledForMs,
    occurrence_at_ms: run.occurrenceAtMs,
    attempt_no: run.attemptNo,
  }
}

function memoryRunToLegacy(run: MemoryRunInternal): CatsAutomationRunRecord {
  const full = memoryRunToFull(run)
  return {
    runId: full.runId,
    automationId: full.automationId,
    catId: full.catId,
    triggerKind: full.triggerKind,
    occurrenceAtMs: full.occurrenceAtMs,
    status: full.status,
    httpStatus: full.httpStatus,
    errorCode: full.errorCode,
    errorMessage: full.errorMessage,
    startedAtMs: full.startedAtMs,
    finishedAtMs: full.finishedAtMs,
    durationMs: full.durationMs,
  }
}

function memoryFoldToRecord(fold: MemoryFoldInternal): CatsAutomationSkipFoldRecord {
  return {
    foldId: fold.foldId,
    automationId: fold.automationId,
    catId: fold.catId,
    reasonKey: fold.reasonKey,
    firstOccurrenceMs: fold.firstOccurrenceMs,
    lastOccurrenceMs: fold.lastOccurrenceMs,
    occurrenceCount: fold.occurrenceCount,
    eventKeys: [...fold.eventKeys],
    ledgerRunId: fold.ledgerRunId,
    createdAtMs: fold.createdAtMs,
    updatedAtMs: fold.updatedAtMs,
    fold_id: fold.foldId,
    occurrence_count: fold.occurrenceCount,
    last_occurrence_ms: fold.lastOccurrenceMs,
    event_keys_json: JSON.stringify(fold.eventKeys),
    ledger_run_id: fold.ledgerRunId,
  }
}

function defaultMemorySkipStatus(reasonKey: string): CatsAutomationRecordSkipFoldInput['status'] {
  if (reasonKey === AUTOMATION_SKIP_REASONS.missedGraceWindow) return 'skipped_missed'
  return 'skipped_unavailable'
}

function pickDefined<T>(camel: T | undefined, snake: T | undefined): T | undefined {
  return camel !== undefined ? camel : snake
}

/**
 * In-memory implementation of the full P0B automation store contract. Used as
 * the default when no host store is injected (unit tests / headless callers),
 * mirroring `CatsHostMetaStore` semantics: one pending schedule row per
 * automation, idempotency keys, first-finish-wins, strands and skip folds.
 */
export function createInMemoryAutomationHostStore(): CatsAutomationHostStore {
  const runtimes = new Map<string, CatsAutomationRuntimeFullRecord>()
  const runs = new Map<string, MemoryRunInternal>()
  const folds = new Map<number, MemoryFoldInternal>()
  let runSeq = 0
  let foldSeq = 0

  const nextRunId = (): string => `arun_mem_${String(++runSeq).padStart(4, '0')}`

  const findPending = (automationId: string): MemoryRunInternal | null => {
    const candidates = [...runs.values()]
      .filter(
        run =>
          run.automationId === automationId && run.rawStatus === 'pending' && run.triggerKind === 'schedule'
      )
      .sort((a, b) => {
        const aSched = a.scheduledForMs ?? a.occurrenceAtMs ?? 0
        const bSched = b.scheduledForMs ?? b.occurrenceAtMs ?? 0
        return bSched - aSched || b.attemptNo - a.attemptNo
      })
    return candidates[0] ?? null
  }

  const findByIdem = (automationId: string, key: string | null): MemoryRunInternal | null => {
    if (!key) return null
    for (const run of runs.values()) {
      if (run.automationId === automationId && run.idempotencyKey === key) return run
    }
    return null
  }

  const store: CatsAutomationHostStore = {
    loadAutomationRuntimeFull(automationId: string) {
      const id = typeof automationId === 'string' ? automationId.trim() : ''
      if (!id) return null
      const row = runtimes.get(id)
      return row ? cloneRuntimeRecord(row) : null
    },

    listAutomationRuntimeFull() {
      return [...runtimes.values()]
        .sort((a, b) => a.automationId.localeCompare(b.automationId))
        .map(cloneRuntimeRecord)
    },

    saveAutomationRuntimeFull(state: CatsAutomationRuntimeFullInput, nowMs?: number) {
      const automationId = String(
        pickDefined(state.automationId, state.automation_id) ?? ''
      ).trim()
      if (!automationId) throw new Error('automation_id is required')
      const existing = runtimes.get(automationId) ?? emptyRuntimeRecord(automationId, '', nowMs ?? 0)
      const next: CatsAutomationRuntimeFullRecord = cloneRuntimeRecord(existing)
      const setNullable = (incoming: unknown, current: number | null): number | null => {
        if (incoming === undefined) return current
        if (typeof incoming === 'number' && Number.isFinite(incoming)) return Math.trunc(incoming)
        return null
      }
      const rawCat = pickDefined(state.catId, state.cat_id)
      next.catId = rawCat !== undefined ? String(rawCat ?? '') : existing.catId
      const failureCount = pickDefined(state.failureCount, state.failure_count)
      if (failureCount !== undefined) {
        next.failureCount =
          typeof failureCount === 'number' && Number.isFinite(failureCount)
            ? Math.max(0, Math.trunc(failureCount))
            : existing.failureCount
      }
      next.pausedUntilMs = setNullable(
        pickDefined(state.pausedUntilMs, state.paused_until_ms),
        existing.pausedUntilMs
      )
      const failurePaused = pickDefined(state.failurePaused, state.failure_paused)
      if (failurePaused !== undefined) next.failurePaused = failurePaused === true
      next.lastTriggeredAtMs = setNullable(
        pickDefined(state.lastTriggeredAtMs, state.last_triggered_at_ms),
        existing.lastTriggeredAtMs
      )
      next.lastOccurrenceMs = setNullable(
        pickDefined(state.lastOccurrenceMs, state.last_occurrence_ms),
        existing.lastOccurrenceMs
      )
      const grace = pickDefined(state.missedGraceMinutes, state.missed_grace_minutes)
      if (grace !== undefined) {
        const parsedGrace = parseNumberLike(grace)
        next.missedGraceMinutes =
          parsedGrace !== null && parsedGrace > 0 ? Math.trunc(parsedGrace) : DEFAULT_MISSED_GRACE_MINUTES
      }
      const rawPendingRun = pickDefined(state.pendingRunId, state.pending_run_id)
      if (rawPendingRun !== undefined) {
        next.pendingRunId =
          typeof rawPendingRun === 'string' && rawPendingRun.trim() ? rawPendingRun.trim() : null
      }
      next.pendingScheduledForMs = setNullable(
        pickDefined(state.pendingScheduledForMs, state.pending_scheduled_for_ms),
        existing.pendingScheduledForMs
      )
      const rawHeld = pickDefined(state.pendingHeldSpreadMs, state.pending_held_spread_ms)
      if (rawHeld !== undefined) {
        next.pendingHeldSpreadMs =
          typeof rawHeld === 'number' && Number.isFinite(rawHeld) ? Math.max(0, Math.trunc(rawHeld)) : existing.pendingHeldSpreadMs
      }
      next.pendingRetryDueMs = setNullable(
        pickDefined(state.pendingRetryDueMs, state.pending_retry_due_ms),
        existing.pendingRetryDueMs
      )
      const rawRetryAttempt = pickDefined(state.retryAttempt, state.retry_attempt)
      if (rawRetryAttempt !== undefined) {
        next.retryAttempt =
          typeof rawRetryAttempt === 'number' && Number.isFinite(rawRetryAttempt)
            ? Math.min(MAX_START_ATTEMPTS, Math.max(0, Math.trunc(rawRetryAttempt)))
            : existing.retryAttempt
      }
      next.retryDueMs = setNullable(
        pickDefined(state.retryDueMs, state.retry_due_ms),
        existing.retryDueMs
      )
      const rawSkipReason = pickDefined(state.repeatSkipReason, state.repeat_skip_reason)
      if (rawSkipReason !== undefined) {
        next.repeatSkipReason =
          typeof rawSkipReason === 'string' && rawSkipReason.trim() ? rawSkipReason.trim() : null
      }
      const rawFoldId = pickDefined(state.repeatSkipFoldId, state.repeat_skip_fold_id)
      if (rawFoldId !== undefined) {
        const parsedFold = parseNumberLike(rawFoldId)
        next.repeatSkipFoldId = parsedFold !== null && parsedFold > 0 ? Math.trunc(parsedFold) : null
      }
      next.onceSettledMs = setNullable(
        pickDefined(state.onceSettledMs, state.once_settled_ms),
        existing.onceSettledMs
      )
      const rawFp = pickDefined(state.scheduleFingerprint, state.schedule_fingerprint)
      if (rawFp !== undefined) {
        next.scheduleFingerprint = typeof rawFp === 'string' && rawFp.trim() ? rawFp.trim() : null
      }
      next.lastDefinedNextRunAtMs = setNullable(
        pickDefined(state.lastDefinedNextRunAtMs, state.last_defined_next_run_at_ms),
        existing.lastDefinedNextRunAtMs
      )
      next.wakeGateUntilMs = setNullable(
        pickDefined(state.wakeGateUntilMs, state.wake_gate_until_ms),
        existing.wakeGateUntilMs
      )
      const ts = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : 0
      next.updatedAt = toIsoOrNow(ts)
      next.automation_id = automationId
      next.cat_id = next.catId
      next.last_occurrence_ms = next.lastOccurrenceMs
      next.pending_run_id = next.pendingRunId
      next.pending_scheduled_for_ms = next.pendingScheduledForMs
      next.pending_held_spread_ms = next.pendingHeldSpreadMs
      next.pending_retry_due_ms = next.pendingRetryDueMs
      next.retry_attempt = next.retryAttempt
      next.retry_due_ms = next.retryDueMs
      next.repeat_skip_reason = next.repeatSkipReason
      next.repeat_skip_fold_id = next.repeatSkipFoldId
      next.once_settled_ms = next.onceSettledMs
      next.schedule_fingerprint = next.scheduleFingerprint
      next.wake_gate_until_ms = next.wakeGateUntilMs
      runtimes.set(automationId, next)
      return cloneRuntimeRecord(next)
    },

    createPendingAutomationRun(input: CatsAutomationCreatePendingInput) {
      const automationId = String(pickDefined(input.automationId, input.automation_id) ?? '').trim()
      const catId = String(pickDefined(input.catId, input.cat_id) ?? '').trim()
      if (!automationId) throw new Error('automation_id is required')
      if (!catId) throw new Error('cat_id is required')
      const triggerRaw = pickDefined(input.triggerKind, input.trigger_kind) ?? 'schedule'
      const triggerKind: CatsAutomationRunTriggerKind =
        triggerRaw === 'event' || triggerRaw === 'manual' ? triggerRaw : 'schedule'
      const scheduledRaw = parseNumberLike(pickDefined(input.scheduledForMs, input.scheduled_for_ms))
      if (scheduledRaw === null) throw new Error('scheduledForMs must be a finite integer')
      const scheduledForMs = Math.trunc(scheduledRaw)
      const attemptRaw = parseNumberLike(pickDefined(input.attemptNo, input.attempt_no)) ?? 1
      if (!Number.isInteger(attemptRaw) || attemptRaw < 1 || attemptRaw > MAX_START_ATTEMPTS) {
        throw new Error(`attemptNo must be an integer between 1 and ${MAX_START_ATTEMPTS}`)
      }
      const attemptNo = attemptRaw
      const createdRaw = parseNumberLike(pickDefined(input.createdAtMs, input.created_at_ms))
      const createdAtMs = createdRaw !== null && createdRaw > 0 ? Math.trunc(createdRaw) : 0
      const idemRaw = pickDefined(input.idempotencyKey, input.idempotency_key)
      const idempotencyKey =
        idemRaw === undefined || idemRaw === null || String(idemRaw).trim() === ''
          ? null
          : String(idemRaw).trim().slice(0, 300)
      const retryRaw = pickDefined(input.retryOfRunId, input.retry_of_run_id)
      const retryOfRunId =
        retryRaw === undefined || retryRaw === null || String(retryRaw).trim() === ''
          ? null
          : String(retryRaw).trim().slice(0, 200)
      const occurrenceInput = input.occurrenceAtMs ?? input.occurrence_at_ms
      const occurrenceRaw = parseNumberLike(occurrenceInput)
      const occurrenceAtMs = occurrenceRaw !== null ? Math.trunc(occurrenceRaw) : scheduledForMs

      if (triggerKind === 'schedule') {
        const existingPending = findPending(automationId)
        if (existingPending) return { ...memoryRunToFull(existingPending), created: false }
      }
      const existingByKey = findByIdem(automationId, idempotencyKey)
      if (existingByKey) return { ...memoryRunToFull(existingByKey), created: false }

      const suppliedRunId =
        typeof input.runId === 'string' && input.runId.trim() ? input.runId.trim().slice(0, 200) : null
      const runId = suppliedRunId ?? nextRunId()
      const run: MemoryRunInternal = {
        runId,
        automationId,
        catId,
        triggerKind,
        occurrenceAtMs,
        rawStatus: 'pending',
        httpStatus: null,
        errorCode: null,
        errorMessage: null,
        startedAtMs: createdAtMs,
        finishedAtMs: null,
        durationMs: null,
        attemptNo,
        scheduledForMs,
        createdAtMs,
        launchedAtMs: null,
        dispatchedAtMs: null,
        retryOfRunId,
        retryableStartFailure: false,
        idempotencyKey,
        skipReason: null,
        errorParams: null,
      }
      runs.set(runId, run)
      return { ...memoryRunToFull(run), created: true }
    },

    transitionPendingToDispatching(runId: string, launchedAtMs: number, dispatchedAtMs?: number | null) {
      const run = runs.get(String(runId ?? '').trim())
      if (!run || run.rawStatus !== 'pending') return false
      run.rawStatus = 'dispatching'
      run.launchedAtMs =
        typeof launchedAtMs === 'number' && Number.isFinite(launchedAtMs) ? Math.trunc(launchedAtMs) : 0
      if (typeof dispatchedAtMs === 'number' && Number.isFinite(dispatchedAtMs)) {
        run.dispatchedAtMs = Math.trunc(dispatchedAtMs)
      }
      return true
    },

    markDispatched(runId: string, dispatchedAtMs: number) {
      const run = runs.get(String(runId ?? '').trim())
      if (!run || !ACTIVE_RAW_RUN_STATUSES.has(run.rawStatus)) return false
      run.rawStatus = 'dispatched'
      run.dispatchedAtMs =
        typeof dispatchedAtMs === 'number' && Number.isFinite(dispatchedAtMs) ? Math.trunc(dispatchedAtMs) : 0
      return true
    },

    finishAutomationRun(runId: string, patch: CatsAutomationRunFinishPatch) {
      const run = runs.get(String(runId ?? '').trim())
      if (!run || !patch || typeof patch !== 'object') return null
      if (!ACTIVE_RAW_RUN_STATUSES.has(run.rawStatus)) return memoryRunToLegacy(run)
      const finishedAtMs =
        typeof patch.finishedAtMs === 'number' && Number.isFinite(patch.finishedAtMs)
          ? Math.trunc(patch.finishedAtMs)
          : run.startedAtMs
      const durationMs =
        typeof patch.durationMs === 'number' && Number.isFinite(patch.durationMs) && patch.durationMs >= 0
          ? Math.trunc(patch.durationMs)
          : Math.max(0, finishedAtMs - run.startedAtMs)
      const rawHttp = patch.httpStatus
      const httpStatus =
        typeof rawHttp === 'number' && Number.isFinite(rawHttp) && rawHttp > 0 && rawHttp <= 999
          ? Math.trunc(rawHttp)
          : null
      run.rawStatus = String(patch.status)
      run.httpStatus = httpStatus
      run.errorCode = normalizeErrorText(patch.errorCode, MAX_AUTOMATION_RUN_ERROR_CODE_CHARS)
      run.errorMessage = normalizeErrorText(patch.errorMessage, MAX_AUTOMATION_RUN_ERROR_MESSAGE_CHARS)
      run.finishedAtMs = finishedAtMs
      run.durationMs = durationMs
      if (
        typeof patch.attemptNo === 'number' &&
        Number.isInteger(patch.attemptNo) &&
        patch.attemptNo >= 1 &&
        patch.attemptNo <= MAX_START_ATTEMPTS
      ) {
        run.attemptNo = patch.attemptNo
      }
      if (patch.retryableStartFailure !== undefined) {
        run.retryableStartFailure = patch.retryableStartFailure === true || patch.retryableStartFailure === 1
      }
      if (patch.skipReason !== undefined) {
        run.skipReason = normalizeErrorText(patch.skipReason, 200)
      }
      if (patch.errorParams !== undefined) {
        run.errorParams = patch.errorParams === null ? null : { ...patch.errorParams }
      }
      if (typeof patch.launchedAtMs === 'number' && Number.isFinite(patch.launchedAtMs)) {
        run.launchedAtMs = Math.trunc(patch.launchedAtMs)
      }
      if (typeof patch.dispatchedAtMs === 'number' && Number.isFinite(patch.dispatchedAtMs)) {
        run.dispatchedAtMs = Math.trunc(patch.dispatchedAtMs)
      }
      return memoryRunToLegacy(run)
    },

    listPendingAutomationRuns() {
      return [...runs.values()]
        .filter(run => ACTIVE_RAW_RUN_STATUSES.has(run.rawStatus))
        .sort((a, b) => {
          const aSched = a.scheduledForMs ?? Number.MAX_SAFE_INTEGER
          const bSched = b.scheduledForMs ?? Number.MAX_SAFE_INTEGER
          return aSched - bSched || a.startedAtMs - b.startedAtMs
        })
        .map(memoryRunToFull)
    },

    strandPendingAutomationRun(runId, options = {}) {
      const run = runs.get(String(runId ?? '').trim())
      if (!run || run.rawStatus !== 'pending') return null
      const nowMs =
        typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? Math.trunc(options.nowMs) : 0
      const reason =
        typeof options.reason === 'string' && options.reason.trim()
          ? options.reason.trim().slice(0, 200)
          : AUTOMATION_SKIP_REASONS.strandedOnRestart
      run.rawStatus = 'dispatch_failed'
      run.retryableStartFailure = false
      run.skipReason = reason
      run.errorParams = { ...(run.errorParams ?? {}), strandReason: reason }
      if (typeof options.errorCode === 'string' && options.errorCode.trim()) {
        run.errorCode = normalizeErrorText(options.errorCode, MAX_AUTOMATION_RUN_ERROR_CODE_CHARS)
      }
      run.finishedAtMs = nowMs
      run.durationMs = Math.max(0, nowMs - run.startedAtMs)
      return memoryRunToFull(run)
    },

    listActiveDispatchingRuns(automationId: string, exceptScheduledForMs?: number | null) {
      const id = String(automationId ?? '').trim()
      const except =
        typeof exceptScheduledForMs === 'number' && Number.isFinite(exceptScheduledForMs)
          ? Math.trunc(exceptScheduledForMs)
          : null
      return [...runs.values()]
        .filter(run => {
          if (run.automationId !== id) return false
          if (!['dispatching', 'dispatched', 'running'].includes(run.rawStatus)) return false
          if (except !== null && run.scheduledForMs !== null && run.scheduledForMs === except) return false
          return true
        })
        .sort((a, b) => (a.launchedAtMs ?? a.startedAtMs) - (b.launchedAtMs ?? b.startedAtMs))
        .map(memoryRunToFull)
    },

    recordSkipFold(input: CatsAutomationRecordSkipFoldInput) {
      const automationId = String(pickDefined(input.automationId, input.automation_id) ?? '').trim()
      const catId = String(pickDefined(input.catId, input.cat_id) ?? '').trim()
      if (!automationId) throw new Error('automation_id is required')
      if (!catId) throw new Error('cat_id is required')
      const reasonKey = String(pickDefined(input.reasonKey, input.reason_key) ?? '').trim().slice(0, 200)
      if (!reasonKey) throw new Error('reasonKey is required')
      const scheduledRaw = parseNumberLike(pickDefined(input.scheduledForMs, input.scheduled_for_ms))
      if (scheduledRaw === null) throw new Error('scheduledForMs must be a finite integer')
      const scheduledForMs = Math.trunc(scheduledRaw)
      const rawEvent = pickDefined(input.eventKey, input.event_key)
      const eventKey = typeof rawEvent === 'string' && rawEvent.trim() ? rawEvent.trim() : String(scheduledForMs)
      const rawNow = parseNumberLike(pickDefined(input.nowMs, input.now_ms))
      const nowMs = rawNow !== null ? Math.trunc(rawNow) : 0
      const existingRuntime =
        runtimes.get(automationId) ?? emptyRuntimeRecord(automationId, catId, nowMs)
      let fold: MemoryFoldInternal | undefined
      if (existingRuntime.repeatSkipReason === reasonKey && existingRuntime.repeatSkipFoldId !== null) {
        fold = folds.get(existingRuntime.repeatSkipFoldId)
        if (fold && (fold.automationId !== automationId || fold.reasonKey !== reasonKey)) {
          fold = undefined
        }
      }
      if (fold) {
        fold.occurrenceCount += 1
        fold.lastOccurrenceMs = Math.max(fold.lastOccurrenceMs, scheduledForMs)
        fold.eventKeys = [...fold.eventKeys, eventKey].slice(-50)
        fold.updatedAtMs = nowMs
        let ledgerRun: MemoryRunInternal | null = null
        if (fold.ledgerRunId) {
          ledgerRun = runs.get(fold.ledgerRunId) ?? null
          if (ledgerRun) {
            ledgerRun.errorParams = {
              ...(ledgerRun.errorParams ?? {}),
              foldId: fold.foldId,
              occurrenceCount: fold.occurrenceCount,
              count: fold.occurrenceCount,
              lastOccurrenceMs: fold.lastOccurrenceMs,
              lastOccurrenceAt: fold.lastOccurrenceMs,
              eventKey,
            }
          }
        }
        existingRuntime.repeatSkipReason = reasonKey
        existingRuntime.repeatSkipFoldId = fold.foldId
        existingRuntime.repeat_skip_reason = reasonKey
        existingRuntime.repeat_skip_fold_id = fold.foldId
        existingRuntime.updatedAt = toIsoOrNow(nowMs)
        runtimes.set(automationId, existingRuntime)
        const foldRecord = memoryFoldToRecord(fold)
        const ledgerFull = ledgerRun ? memoryRunToFull(ledgerRun) : null
        return {
          fold: foldRecord,
          foldId: foldRecord.foldId,
          occurrenceCount: foldRecord.occurrenceCount,
          created: false,
          ledgerRunId: fold.ledgerRunId,
          ledgerRun: ledgerFull,
          ledger: ledgerFull,
        }
      }
      const runId = nextRunId()
      const status = input.status ?? defaultMemorySkipStatus(reasonKey)
      const ledgerRun: MemoryRunInternal = {
        runId,
        automationId,
        catId,
        triggerKind: 'schedule',
        occurrenceAtMs: scheduledForMs,
        rawStatus: status as string,
        httpStatus: null,
        errorCode: null,
        errorMessage: null,
        startedAtMs: nowMs,
        finishedAtMs: nowMs,
        durationMs: 0,
        attemptNo: 1,
        scheduledForMs,
        createdAtMs: nowMs,
        launchedAtMs: null,
        dispatchedAtMs: null,
        retryOfRunId: null,
        retryableStartFailure: false,
        idempotencyKey: null,
        skipReason: reasonKey,
        errorParams: null,
      }
      runs.set(runId, ledgerRun)
      const foldId = ++foldSeq
      const newFold: MemoryFoldInternal = {
        foldId,
        automationId,
        catId,
        reasonKey,
        firstOccurrenceMs: scheduledForMs,
        lastOccurrenceMs: scheduledForMs,
        occurrenceCount: 1,
        eventKeys: [eventKey].slice(-50),
        ledgerRunId: runId,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      }
      folds.set(foldId, newFold)
      ledgerRun.errorParams = {
        foldId,
        occurrenceCount: 1,
        count: 1,
        lastOccurrenceMs: scheduledForMs,
        lastOccurrenceAt: scheduledForMs,
        eventKey,
      }
      existingRuntime.repeatSkipReason = reasonKey
      existingRuntime.repeatSkipFoldId = foldId
      existingRuntime.repeat_skip_reason = reasonKey
      existingRuntime.repeat_skip_fold_id = foldId
      existingRuntime.updatedAt = toIsoOrNow(nowMs)
      runtimes.set(automationId, existingRuntime)
      const foldRecord = memoryFoldToRecord(newFold)
      const ledgerFull = memoryRunToFull(ledgerRun)
      return {
        fold: foldRecord,
        foldId,
        occurrenceCount: 1,
        created: true,
        ledgerRunId: runId,
        ledgerRun: ledgerFull,
        ledger: ledgerFull,
      }
    },

    updateAutomationRunErrorParams(runId: string, params: Record<string, unknown>) {
      const run = runs.get(String(runId ?? '').trim())
      if (!run || !params || typeof params !== 'object' || Array.isArray(params)) return null
      run.errorParams = { ...(run.errorParams ?? {}), ...params }
      return memoryRunToFull(run)
    },

    getAutomationRunFull(runId: string) {
      const run = runs.get(String(runId ?? '').trim())
      return run ? memoryRunToFull(run) : null
    },

    recordAutomationRunStart(input: CatsAutomationRunStartInput) {
      const automationId = String(input.automationId ?? '').trim()
      const catId = String(input.catId ?? '').trim()
      if (!automationId) throw new Error('automation_id is required')
      if (!catId) throw new Error('cat_id is required')
      const triggerKind: CatsAutomationRunTriggerKind =
        input.triggerKind === 'event' || input.triggerKind === 'manual' ? input.triggerKind : 'schedule'
      const occurrenceAtMs =
        typeof input.occurrenceAtMs === 'number' && Number.isFinite(input.occurrenceAtMs)
          ? Math.trunc(input.occurrenceAtMs)
          : null
      const startedAtMs =
        typeof input.startedAtMs === 'number' && Number.isFinite(input.startedAtMs)
          ? Math.trunc(input.startedAtMs)
          : 0
      const runId = nextRunId()
      runs.set(runId, {
        runId,
        automationId,
        catId,
        triggerKind,
        occurrenceAtMs,
        rawStatus: 'running',
        httpStatus: null,
        errorCode: null,
        errorMessage: null,
        startedAtMs,
        finishedAtMs: null,
        durationMs: null,
        attemptNo: 1,
        scheduledForMs: occurrenceAtMs,
        createdAtMs: startedAtMs,
        launchedAtMs: null,
        dispatchedAtMs: null,
        retryOfRunId: null,
        retryableStartFailure: false,
        idempotencyKey: null,
        skipReason: null,
        errorParams: null,
      })
      return runId
    },
  }

  return store
}

export class CatsAutomationRunner {
  private readonly apiClient: CatsAutomationApiClient
  private readonly pollIntervalMs: number
  private readonly spreadMs: number
  private readonly wakeGateBaseMs: number
  private readonly wakeGateStepMs: number
  private readonly maxWakeGateMs: number
  private readonly maxHeldSpreadMs: number
  private readonly maxConcurrency: number
  private readonly runTimeoutMs: number
  private readonly rng: () => number
  private readonly now: () => number
  private readonly logger: CatsAutomationLogger
  private readonly store: CatsAutomationHostStore
  private readonly legacyRuntimeStore?: CatsAutomationRuntimeStore
  private readonly legacyRunStore?: CatsAutomationRunStore
  private readonly states = new Map<string, RuntimeState>()
  private readonly eventSkippedLogged = new Set<string>()
  private readonly invalidScheduleLogged = new Set<string>()
  private runtimeLoaded = false
  private startupRecovered = false
  private startupReconcilePending = true
  private surfaceSettling: boolean
  private surfaceSettlingOptionProvided: boolean
  private tickDefinitions: Map<string, CatAutomationRecord> | null = null
  private readonly memoryInFlightCats = new Set<string>()
  private readonly activeRuns = new Map<string, ActiveAutomationRun>()
  private localRunIdSeq = 0
  private activeSlots = 0
  private slotWaiters: SlotWaiter[] = []
  private running = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private generation = 0
  private tickInProgress = false

  constructor(options: CatsAutomationRunnerOptions) {
    this.apiClient = options.apiClient
    this.pollIntervalMs = Math.max(1, Math.floor(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS))
    this.spreadMs = Math.max(0, Math.floor(options.spreadMs ?? DEFAULT_SPREAD_MS))
    this.wakeGateBaseMs = Math.max(
      0,
      Math.floor(options.wakeGateBaseMs ?? DEFAULT_WAKE_GATE_BASE_MS)
    )
    this.wakeGateStepMs = Math.max(
      0,
      Math.floor(options.wakeGateStepMs ?? DEFAULT_WAKE_GATE_STEP_MS)
    )
    this.maxWakeGateMs = Math.max(
      0,
      Math.floor(options.maxWakeGateMs ?? DEFAULT_MAX_WAKE_GATE_MS)
    )
    this.maxHeldSpreadMs = Math.max(
      0,
      Math.floor(options.maxHeldSpreadMs ?? this.spreadMs + this.maxWakeGateMs)
    )
    this.maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
    )
    this.runTimeoutMs = Math.max(1, Math.floor(options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS))
    this.rng = options.rng ?? Math.random
    this.now = options.now ?? Date.now
    this.logger = options.logger ?? defaultLogger
    this.surfaceSettlingOptionProvided = options.surfaceSettling !== undefined
    this.surfaceSettling = options.surfaceSettling === true

    const explicitFull = isFullAutomationStore(options.runStore)
      ? options.runStore
      : isFullAutomationStore(options.runtimeStore)
        ? options.runtimeStore
        : null
    this.store = explicitFull ?? createInMemoryAutomationHostStore()
    this.legacyRuntimeStore =
      !explicitFull && options.runtimeStore && !isFullAutomationStore(options.runtimeStore)
        ? (options.runtimeStore as CatsAutomationRuntimeStore)
        : undefined
    this.legacyRunStore =
      !explicitFull && options.runStore && !isFullAutomationStore(options.runStore)
        ? asLegacyRunStore(options.runStore)
        : undefined
  }

  // -------------------------------------------------------------------------
  // Store helpers (warn-only; a ledger write failure must never crash a tick)
  // -------------------------------------------------------------------------

  private safeFinishRun(
    runId: string | null,
    patch: CatsAutomationRunFinishPatch,
    automationId: string
  ): void {
    if (!runId) return
    try {
      this.store.finishAutomationRun(runId, patch)
    } catch (error) {
      this.logger.warn(
        `finish automation run failed automation=${automationId} run=${runId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  private safeUpdateErrorParams(runId: string | null, params: Record<string, unknown>): void {
    if (!runId) return
    try {
      this.store.updateAutomationRunErrorParams(runId, params)
    } catch (error) {
      this.logger.warn(
        `update automation run error params failed run=${runId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  private safeTransitionPending(runId: string, launchedAtMs: number, dispatchedAtMs: number): boolean {
    try {
      return this.store.transitionPendingToDispatching(runId, launchedAtMs, dispatchedAtMs)
    } catch (error) {
      this.logger.warn(
        `transition pending automation run failed run=${runId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return true
    }
  }

  private safeMarkDispatched(runId: string, dispatchedAtMs: number): void {
    try {
      this.store.markDispatched(runId, dispatchedAtMs)
    } catch (error) {
      this.logger.warn(
        `mark automation run dispatched failed run=${runId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  private safeCreatePendingRun(
    input: CatsAutomationCreatePendingInput,
    fallbackCatId: string
  ): (CatsAutomationRunFullRecord & { created: boolean; ephemeral?: boolean }) | null {
    try {
      return this.store.createPendingAutomationRun(input)
    } catch (error) {
      this.logger.warn(
        `create pending automation run failed automation=${input.automationId ?? input.automation_id ?? 'unknown'}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      const automationId = String(input.automationId ?? input.automation_id ?? '').trim()
      if (!automationId) return null
      const scheduled = Number(
        input.scheduledForMs ?? input.scheduled_for_ms ?? Number.NaN
      )
      const createdAt = Number(input.createdAtMs ?? input.created_at_ms ?? this.now())
      const attemptNo = Number(input.attemptNo ?? input.attempt_no ?? 1)
      const runId = `arun_local_${String(++this.localRunIdSeq).padStart(4, '0')}`
      const full: CatsAutomationRunFullRecord & { created: boolean; ephemeral?: boolean } = {
        runId,
        automationId,
        catId: fallbackCatId,
        triggerKind: 'schedule',
        occurrenceAtMs: Number.isFinite(scheduled) ? scheduled : createdAt,
        status: 'pending',
        rawStatus: 'pending',
        httpStatus: null,
        errorCode: null,
        errorMessage: null,
        startedAtMs: createdAt,
        finishedAtMs: null,
        durationMs: null,
        attemptNo: Number.isFinite(attemptNo) ? attemptNo : 1,
        scheduledForMs: Number.isFinite(scheduled) ? scheduled : createdAt,
        createdAtMs: createdAt,
        launchedAtMs: null,
        dispatchedAtMs: null,
        retryOfRunId: null,
        retryableStartFailure: false,
        idempotencyKey: String(input.idempotencyKey ?? input.idempotency_key ?? ''),
        skipReason: null,
        errorParams: null,
        run_id: runId,
        automation_id: automationId,
        cat_id: fallbackCatId,
        scheduled_for_ms: Number.isFinite(scheduled) ? scheduled : createdAt,
        occurrence_at_ms: Number.isFinite(scheduled) ? scheduled : createdAt,
        attempt_no: Number.isFinite(attemptNo) ? attemptNo : 1,
        created: true,
        ephemeral: true,
      }
      return full
    }
  }

  private safeGetRunFull(runId: string | null): CatsAutomationRunFullRecord | null {
    if (!runId) return null
    try {
      if (typeof this.store.getAutomationRunFull === 'function') {
        return this.store.getAutomationRunFull(runId)
      }
      const rows = this.store.listPendingAutomationRuns()
      return rows.find(row => row.runId === runId) ?? null
    } catch (error) {
      this.logger.warn(
        `get automation run failed run=${runId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return null
    }
  }

  private safeListPendingRuns(): CatsAutomationRunFullRecord[] {
    try {
      return this.store.listPendingAutomationRuns(this.now())
    } catch (error) {
      this.logger.warn(
        `list pending automation runs failed: ${error instanceof Error ? error.message : String(error)}`
      )
      return []
    }
  }

  private safeListActiveDispatching(
    automationId: string,
    exceptScheduledForMs?: number | null
  ): CatsAutomationRunFullRecord[] {
    try {
      return this.store.listActiveDispatchingRuns(automationId, exceptScheduledForMs)
    } catch (error) {
      this.logger.warn(
        `list active dispatching runs failed automation=${automationId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return []
    }
  }

  private safeStrandPending(
    runId: string,
    nowMs: number,
    reason: string
  ): CatsAutomationRunFullRecord | null {
    const errorCode =
      reason === AUTOMATION_SKIP_REASONS.automationDisabled
        ? 'automation_disabled'
        : reason === AUTOMATION_SKIP_REASONS.scheduleChanged
          ? 'schedule_changed'
          : reason === AUTOMATION_SKIP_REASONS.strandedOnRestart
            ? 'stranded_on_restart'
            : null
    try {
      return this.store.strandPendingAutomationRun(runId, { nowMs, reason, errorCode })
    } catch (error) {
      this.logger.warn(
        `strand pending automation run failed run=${runId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return null
    }
  }

  // -------------------------------------------------------------------------
  // Runtime state persistence helpers
  // -------------------------------------------------------------------------

  private applyRuntimeRecord(state: RuntimeState, row: CatsAutomationRuntimeFullRecord): void {
    state.catId = row.catId || state.catId
    state.failureCount = row.failureCount
    state.pausedUntilMs = row.pausedUntilMs
    state.failurePaused = row.failurePaused
    state.lastTriggeredAtMs = row.lastTriggeredAtMs
    state.lastOccurrenceMs = row.lastOccurrenceMs
    state.missedGraceMinutes = row.missedGraceMinutes
    state.pendingRunId = row.pendingRunId
    state.pendingScheduledForMs = row.pendingScheduledForMs
    state.pendingHeldSpreadMs = row.pendingHeldSpreadMs
    state.pendingRetryDueMs = row.pendingRetryDueMs
    state.retryAttempt = row.retryAttempt
    state.retryDueMs = row.retryDueMs
    state.repeatSkipReason = row.repeatSkipReason
    state.repeatSkipFoldId = row.repeatSkipFoldId
    state.onceSettledMs = row.onceSettledMs
    state.scheduleFingerprint = row.scheduleFingerprint
    state.lastDefinedNextRunAtMs = row.lastDefinedNextRunAtMs
    state.wakeGateUntilMs = row.wakeGateUntilMs
  }

  private loadPersistedRuntime(): void {
    if (this.runtimeLoaded) return
    this.runtimeLoaded = true
    try {
      const savedStates = this.store.listAutomationRuntimeFull()
      for (const saved of savedStates) {
        const automationId = typeof saved.automationId === 'string' ? saved.automationId.trim() : ''
        if (!automationId) continue
        const state = this.stateFor(automationId, saved.catId || '')
        this.applyRuntimeRecord(state, saved)
        state.loaded = true
      }
      if (this.legacyRuntimeStore) {
        const legacyStates = this.legacyRuntimeStore.loadAll()
        for (const saved of Array.isArray(legacyStates) ? legacyStates : []) {
          const automationId =
            saved && typeof saved.automationId === 'string' ? saved.automationId.trim() : ''
          if (!automationId) continue
          const state = this.stateFor(automationId, typeof saved.catId === 'string' ? saved.catId : '')
          if (state.loaded) continue
          state.catId = saved.catId || state.catId
          state.failureCount =
            Number.isFinite(saved.failureCount) && saved.failureCount > 0
              ? Math.floor(saved.failureCount)
              : 0
          state.pausedUntilMs =
            typeof saved.pausedUntilMs === 'number' && Number.isFinite(saved.pausedUntilMs)
              ? saved.pausedUntilMs
              : null
          state.failurePaused = saved.failurePaused === true
          state.lastTriggeredAtMs =
            typeof saved.lastTriggeredAtMs === 'number' && Number.isFinite(saved.lastTriggeredAtMs)
              ? saved.lastTriggeredAtMs
              : null
          state.loaded = true
        }
      }
    } catch (error) {
      this.logger.warn(
        `load persisted automation runtime failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  private ensureRuntimeLoaded(state: RuntimeState): void {
    if (state.loaded) return
    state.loaded = true
    try {
      const row = this.store.loadAutomationRuntimeFull(state.automationId)
      if (row) this.applyRuntimeRecord(state, row)
    } catch (error) {
      this.logger.warn(
        `load automation runtime failed automation=${state.automationId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  private runtimeInputFromState(state: RuntimeState): CatsAutomationRuntimeFullInput {
    return {
      automationId: state.automationId,
      catId: state.catId,
      failureCount: state.failureCount,
      pausedUntilMs: state.pausedUntilMs,
      failurePaused: state.failurePaused,
      lastTriggeredAtMs: state.lastTriggeredAtMs,
      lastOccurrenceMs: state.lastOccurrenceMs,
      missedGraceMinutes: state.missedGraceMinutes,
      pendingRunId: state.pendingRunId,
      pendingScheduledForMs: state.pendingScheduledForMs,
      pendingHeldSpreadMs: state.pendingHeldSpreadMs,
      pendingRetryDueMs: state.pendingRetryDueMs,
      retryAttempt: state.retryAttempt,
      retryDueMs: state.retryDueMs,
      repeatSkipReason: state.repeatSkipReason,
      repeatSkipFoldId: state.repeatSkipFoldId,
      onceSettledMs: state.onceSettledMs,
      scheduleFingerprint: state.scheduleFingerprint,
      lastDefinedNextRunAtMs: state.lastDefinedNextRunAtMs,
      wakeGateUntilMs: state.wakeGateUntilMs,
    }
  }

  private persistState(state: RuntimeState, nowMs: number = this.now()): void {
    try {
      this.store.saveAutomationRuntimeFull(this.runtimeInputFromState(state), nowMs)
    } catch (error) {
      this.logger.warn(
        `persist automation runtime failed automation=${state.automationId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
    if (this.legacyRuntimeStore) {
      try {
        this.legacyRuntimeStore.save({
          automationId: state.automationId,
          catId: state.catId,
          failureCount: state.failureCount,
          pausedUntilMs: state.pausedUntilMs,
          failurePaused: state.failurePaused,
          lastTriggeredAtMs: state.lastTriggeredAtMs,
        })
      } catch (error) {
        this.logger.warn(
          `persist legacy automation runtime failed automation=${state.automationId}: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
    }
  }

  private clearPendingRuntime(state: RuntimeState): void {
    state.pendingRunId = null
    state.pendingScheduledForMs = null
    state.pendingHeldSpreadMs = 0
    state.pendingRetryDueMs = null
    state.pendingOccurrenceMs = null
    state.pendingJitterMs = null
  }

  private clearRetryFields(state: RuntimeState): void {
    state.retryAttempt = 0
    state.retryDueMs = null
    state.pendingRetryDueMs = null
    state.failureCount = 0
    state.pausedUntilMs = null
  }

  private closeRepeatFold(state: RuntimeState): void {
    state.repeatSkipReason = null
    state.repeatSkipFoldId = null
  }

  private settleOccurrence(
    state: RuntimeState,
    scheduledForMs: number,
    options: { once?: boolean } = {}
  ): void {
    if (!Number.isFinite(scheduledForMs)) return
    state.lastOccurrenceMs =
      state.lastOccurrenceMs === null
        ? scheduledForMs
        : Math.max(state.lastOccurrenceMs, scheduledForMs)
    if (options.once) state.onceSettledMs = scheduledForMs
  }

  private safeRecordSkipFold(
    state: RuntimeState,
    catId: string,
    reasonKey: string,
    scheduledForMs: number,
    nowMs: number,
    status: CatsAutomationRecordSkipFoldInput['status'],
    extraParams?: Record<string, unknown>
  ): CatsAutomationRecordSkipFoldResult | null {
    try {
      const result = this.store.recordSkipFold({
        automationId: state.automationId,
        catId,
        reasonKey,
        scheduledForMs,
        eventKey: String(scheduledForMs),
        nowMs,
        status,
      })
      state.repeatSkipReason = reasonKey
      state.repeatSkipFoldId = result.foldId
      if (result.ledgerRunId && extraParams) {
        this.safeUpdateErrorParams(result.ledgerRunId, extraParams)
      }
      return result
    } catch (error) {
      this.logger.warn(
        `record automation skip fold failed automation=${state.automationId} reason=${reasonKey}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return null
    }
  }

  private strandExistingPendingIfAny(
    automationId: string,
    catId: string,
    nowMs: number,
    reason: string
  ): number {
    const state = this.states.get(automationId)
    let stranded = 0
    const rows = this.safeListPendingRuns().filter(
      row => row.automationId === automationId && row.status === 'pending'
    )
    for (const row of rows) {
      const updated = this.safeStrandPending(row.runId, nowMs, reason)
      if (updated) {
        stranded += 1
        this.logger.warn(
          `automation pending stranded automation=${automationId} cat=${catId} run=${row.runId} reason=${reason}`
        )
      }
    }
    if (state) {
      if (state.pendingRunId && !rows.some(row => row.runId === state.pendingRunId)) {
        // Runtime points at a pending row that the list did not return (stale/dangling):
        // still strand it defensively when possible.
        const row = this.safeGetRunFull(state.pendingRunId)
        if (row && row.status === 'pending') {
          this.safeStrandPending(row.runId, nowMs, reason)
          stranded += 1
        }
      }
      this.clearPendingRuntime(state)
      this.clearRetryFields(state)
    }
    return stranded
  }

  // -------------------------------------------------------------------------
  // Active run/ledger helpers (cancel semantics preserved from H2/H2B)
  // -------------------------------------------------------------------------

  private safeFinishRunOnce(
    activeRun: ActiveAutomationRun | null,
    runId: string | null,
    patch: CatsAutomationRunFinishPatch,
    automationId: string
  ): void {
    if (activeRun) {
      if (activeRun.finishRecorded) return
      activeRun.finishRecorded = true
    }
    this.safeFinishRun(runId, patch, automationId)
  }

  private registerActiveRun(
    ledgerRunId: string | null,
    catId: string,
    automationId: string,
    startedAtMs: number
  ): ActiveAutomationRun {
    const runId = ledgerRunId ?? `arun_local_${String(++this.localRunIdSeq).padStart(4, '0')}`
    const activeRun: ActiveAutomationRun = {
      runId,
      ledgerRunId,
      catId,
      automationId,
      startedAtMs,
      controller: new AbortController(),
      terminal: null,
      finishRecorded: false,
    }
    this.activeRuns.set(runId, activeRun)
    return activeRun
  }

  private unregisterActiveRun(activeRun: ActiveAutomationRun): void {
    if (this.activeRuns.get(activeRun.runId) === activeRun) {
      this.activeRuns.delete(activeRun.runId)
    }
  }

  private abortActiveRun(activeRun: ActiveAutomationRun): boolean {
    if (activeRun.terminal !== null) return false
    activeRun.terminal = 'cancelled'
    const cancelledError = new AutomationRunCancelledError()
    activeRun.cancelledError = cancelledError
    activeRun.controller.abort(cancelledError)
    this.logger.info(
      `cancel requested cat=${activeRun.catId} automation=${activeRun.automationId} run=${activeRun.runId}`
    )
    return true
  }

  /** Snapshot of currently executing automation /run requests. */
  listActiveRuns(): CatsAutomationActiveRun[] {
    return [...this.activeRuns.values()].map(activeRun => ({
      runId: activeRun.runId,
      catId: activeRun.catId,
      automationId: activeRun.automationId,
      startedAtMs: activeRun.startedAtMs,
    }))
  }

  /**
   * Abort one active automation run. Returns true only for the first cancel
   * that wins the active run; unknown/completed/already-cancelled ids return false.
   */
  cancelRun(runId: string): boolean {
    const id = typeof runId === 'string' ? runId.trim() : ''
    if (!id) return false
    const activeRun = this.activeRuns.get(id)
    if (!activeRun) return false
    return this.abortActiveRun(activeRun)
  }

  private parseCancelActiveRunsFilter(filter: unknown): CancelActiveRunsFilterParse {
    if (filter === undefined) {
      return { ok: true, catId: null, automationId: null }
    }
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
      return { ok: false, reason: 'filter must be an object when provided' }
    }
    const record = filter as Record<string, unknown>
    let catId: string | null = null
    if (Object.prototype.hasOwnProperty.call(record, 'catId') && record.catId !== undefined) {
      if (typeof record.catId !== 'string') {
        return { ok: false, reason: 'catId must be a non-empty string' }
      }
      const trimmed = record.catId.trim()
      if (!trimmed) {
        return { ok: false, reason: 'catId must be a non-empty string' }
      }
      catId = trimmed
    }
    let automationId: string | null = null
    if (
      Object.prototype.hasOwnProperty.call(record, 'automationId') &&
      record.automationId !== undefined
    ) {
      if (typeof record.automationId !== 'string') {
        return { ok: false, reason: 'automationId must be a non-empty string' }
      }
      const trimmed = record.automationId.trim()
      if (!trimmed) {
        return { ok: false, reason: 'automationId must be a non-empty string' }
      }
      automationId = trimmed
    }
    return { ok: true, catId, automationId }
  }

  private cancelQueuedSlotWaiters(
    matches: (catId: string, automationId: string) => boolean
  ): number {
    let cancelled = 0
    for (let index = 0; index < this.slotWaiters.length; ) {
      const waiter = this.slotWaiters[index]
      if (waiter.settled || !matches(waiter.catId, waiter.automationId)) {
        index += 1
        continue
      }
      // Remove before resolving so releaseSlot() can never hand a slot to a cancelled waiter.
      this.slotWaiters.splice(index, 1)
      waiter.resolve(false)
      this.logger.info(
        `cancel queued cat=${waiter.catId} automation=${waiter.automationId}`
      )
      cancelled += 1
    }
    return cancelled
  }

  /**
   * Cancel all active runs and queued slot waiters matching the optional filter.
   * No filter (undefined) cancels everything; an explicitly provided invalid or
   * blank filter is rejected with a warning and cancels nothing.
   */
  cancelActiveRuns(filter?: CatsAutomationActiveRunFilter): number {
    const parsed = this.parseCancelActiveRunsFilter(filter)
    if (!parsed.ok) {
      this.logger.warn(`cancelActiveRuns ignored: invalid filter (${parsed.reason})`)
      return 0
    }
    const matches = (catId: string, automationId: string): boolean =>
      (!parsed.catId || catId === parsed.catId) &&
      (!parsed.automationId || automationId === parsed.automationId)
    let cancelled = 0
    for (const activeRun of [...this.activeRuns.values()]) {
      if (!matches(activeRun.catId, activeRun.automationId)) continue
      if (this.abortActiveRun(activeRun)) cancelled += 1
    }
    cancelled += this.cancelQueuedSlotWaiters(matches)
    return cancelled
  }

  // -------------------------------------------------------------------------
  // Lifecycle / polling
  // -------------------------------------------------------------------------

  isRunning(): boolean {
    return this.running
  }

  /** Number of automation trigger slots currently occupied (observable for tests/diagnostics). */
  get inFlightCount(): number {
    return this.activeSlots
  }

  getInFlightCount(): number {
    return this.activeSlots
  }

  private acquireSlot(catId: string, automationId: string): Promise<boolean> {
    if (this.activeSlots < this.maxConcurrency) {
      this.activeSlots += 1
      return Promise.resolve(true)
    }
    return new Promise<boolean>(resolve => {
      const waiter: SlotWaiter = {
        catId,
        automationId,
        settled: false,
        resolve: (acquired: boolean) => {
          if (waiter.settled) return
          waiter.settled = true
          resolve(acquired)
        },
      }
      this.slotWaiters.push(waiter)
    })
  }

  private releaseSlot(): void {
    while (this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift() as SlotWaiter
      if (next.settled) continue
      next.resolve(true)
      return
    }
    this.activeSlots = Math.max(0, this.activeSlots - 1)
  }

  start(): void {
    if (this.running) return
    if (!this.surfaceSettlingOptionProvided) this.surfaceSettling = true
    this.loadPersistedRuntime()
    if (!this.startupRecovered) {
      this.startupRecovered = true
      this.recoverInterruptedInflightRuns(this.now())
    }
    this.running = true
    this.generation += 1
    const gen = this.generation
    void this.runLoopOnce(gen)
  }

  stop(): void {
    this.running = false
    this.generation += 1
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  getState(automationId: string): CatsAutomationRuntimeSnapshot | null {
    const state = this.states.get(automationId)
    if (!state) return null
    const hasPending = state.pendingRunId !== null
    return {
      catId: state.catId,
      failureCount: state.failureCount,
      pausedUntilMs: state.pausedUntilMs,
      failurePaused: state.failurePaused,
      inFlight: state.inFlight,
      lastTriggeredAtMs: state.lastTriggeredAtMs,
      skippedOccurrenceMs: state.skippedOccurrenceMs,
      nextRunAtMs: state.nextRunAtMs,
      pendingOccurrenceMs: hasPending ? state.pendingScheduledForMs : state.pendingOccurrenceMs,
      pendingJitterMs: hasPending ? state.pendingHeldSpreadMs : state.pendingJitterMs,
    }
  }

  /**
   * Clear failure pause/resume blockers so the next due tick is eligible again.
   * Keeps any current pending run (clearing pendingRetryDueMs so it may launch
   * immediately) per P0B §4.5.4. Returns false when the key has no runtime state.
   */
  resumeAutomation(key: string): boolean {
    const id = typeof key === 'string' ? key.trim() : ''
    if (!id) return false
    let state = this.states.get(id)
    if (!state) {
      const row = (() => {
        try {
          return this.store.loadAutomationRuntimeFull(id)
        } catch {
          return null
        }
      })()
      if (!row) return false
      state = this.stateFor(id, row.catId || '')
      this.applyRuntimeRecord(state, row)
      state.loaded = true
    }
    state.failureCount = 0
    state.pausedUntilMs = null
    state.failurePaused = false
    state.retryAttempt = 0
    state.retryDueMs = null
    state.pendingRetryDueMs = null
    state.pendingOccurrenceMs = null
    state.pendingJitterMs = null
    this.persistState(state)
    this.logger.info(`resumed scheduling cat=${state.catId} automation=${id}`)
    return true
  }

  private stateFor(automationId: string, catId: string): RuntimeState {
    let state = this.states.get(automationId)
    if (!state) {
      state = {
        automationId,
        catId,
        loaded: false,
        failureCount: 0,
        pausedUntilMs: null,
        failurePaused: false,
        inFlight: false,
        lastTriggeredAtMs: null,
        lastOccurrenceMs: null,
        missedGraceMinutes: DEFAULT_MISSED_GRACE_MINUTES,
        pendingRunId: null,
        pendingScheduledForMs: null,
        pendingHeldSpreadMs: 0,
        pendingRetryDueMs: null,
        retryAttempt: 0,
        retryDueMs: null,
        repeatSkipReason: null,
        repeatSkipFoldId: null,
        onceSettledMs: null,
        scheduleFingerprint: null,
        lastDefinedNextRunAtMs: null,
        wakeGateUntilMs: null,
        skippedOccurrenceMs: null,
        nextRunAtMs: null,
        pendingOccurrenceMs: null,
        pendingJitterMs: null,
      }
      this.states.set(automationId, state)
    } else if (catId && !state.catId) {
      state.catId = catId
    }
    return state
  }

  private async runLoopOnce(generation: number): Promise<void> {
    try {
      await this.tick()
    } catch (error) {
      this.logger.error(`tick crashed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (this.running && generation === this.generation) {
        this.scheduleNext(generation)
      }
    }
  }

  private scheduleNext(generation: number): void {
    if (!this.running || generation !== this.generation) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (!this.running || generation !== this.generation) return
      void this.runLoopOnce(generation)
    }, this.pollIntervalMs)
    // Do not keep a headless Node test process alive solely because of the daemon timer.
    const maybeUnref = this.timer as unknown as { unref?: () => void }
    if (typeof maybeUnref.unref === 'function') maybeUnref.unref()
  }

  /** P0B §4.3: settle leftover dispatching/dispatched/legacy running rows as terminal. */
  private recoverInterruptedInflightRuns(nowMs: number): void {
    const rows = this.safeListPendingRuns()
    for (const row of rows) {
      if (row.status === 'pending') continue
      if (!ACTIVE_CANONICAL_RUN_STATUSES.has(row.status)) continue
      const finishedAtMs = nowMs
      const durationMs = Math.max(0, finishedAtMs - row.startedAtMs)
      this.safeFinishRun(
        row.runId,
        {
          status: 'dispatch_failed',
          httpStatus: row.httpStatus,
          errorCode: 'host_restarted_in_flight',
          errorMessage: 'Host restarted while automation dispatch was in flight',
          retryableStartFailure: 1,
          skipReason: 'hostRestartedInFlight',
          finishedAtMs,
          durationMs,
          errorParams: { interrupted: true },
        },
        row.automationId
      )
      this.logger.warn(
        `automation dispatch interrupted run=${row.runId} automation=${row.automationId}`
      )
      // Do not auto-resend an in-flight occurrence after restart: advance the
      // runtime anchor (and clear a stale pending pointer) so the next tick
      // cannot re-create the same occurrence.
      const state = this.stateFor(row.automationId, row.catId)
      this.ensureRuntimeLoaded(state)
      const scheduled = row.scheduledForMs ?? row.occurrenceAtMs ?? row.startedAtMs
      this.settleOccurrence(state, scheduled)
      if (state.pendingRunId === row.runId) {
        this.clearPendingRuntime(state)
        this.clearRetryFields(state)
      }
      this.persistState(state, nowMs)
    }
  }

  async tick(): Promise<void> {
    if (this.tickInProgress) return
    this.tickInProgress = true
    try {
      this.loadPersistedRuntime()
      const startNowMs = this.now()
      if (!this.startupRecovered) {
        this.startupRecovered = true
        this.recoverInterruptedInflightRuns(startNowMs)
      }

      let catsRes: CatsAutomationApiResponse<CatsListPayload>
      try {
        catsRes = await this.apiClient.request<CatsListPayload>({
          method: 'GET',
          path: '/api/cats',
        })
      } catch (error) {
        this.logger.warn(
          `poll cats failed: ${error instanceof Error ? error.message : String(error)}`
        )
        return
      }
      if (!catsRes.ok || !catsRes.data) {
        this.logger.warn(
          `poll cats failed status=${catsRes.status} message=${catsRes.error?.message || 'unknown'}`
        )
        return
      }
      const cats = Array.isArray(catsRes.data.items) ? catsRes.data.items : []
      const dueTasks: Array<{ catId: string; automation: CatAutomationRecord }> = []
      const defsByCat = new Map<string, Map<string, CatAutomationRecord>>()
      const trustedCatIds = new Set<string>()
      const untrustedCatIds = new Set<string>()
      const tickDefinitions = new Map<string, CatAutomationRecord>()

      for (const cat of cats) {
        const catId = typeof cat?.cat_id === 'string' ? cat.cat_id.trim() : ''
        if (!catId) continue
        const state = typeof cat.state === 'string' ? cat.state.trim().toLowerCase() : 'active'
        // Only active Cats are polled; retired/paused/unknown states are skipped.
        if (state !== 'active') continue

        let automationsRes: CatsAutomationApiResponse<AutomationsPayload>
        try {
          automationsRes = await this.apiClient.request<AutomationsPayload>({
            method: 'GET',
            path: `/api/cats/${encodeURIComponent(catId)}/automations`,
          })
        } catch (error) {
          untrustedCatIds.add(catId)
          this.logger.warn(
            `poll automations failed cat=${catId}: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
          continue
        }
        if (!automationsRes.ok || !automationsRes.data) {
          untrustedCatIds.add(catId)
          this.logger.warn(
            `poll automations failed cat=${catId} status=${automationsRes.status} message=${
              automationsRes.error?.message || 'unknown'
            }`
          )
          continue
        }
        trustedCatIds.add(catId)
        const automations = Array.isArray(automationsRes.data.automations)
          ? automationsRes.data.automations
          : []
        const catDefs = new Map<string, CatAutomationRecord>()
        for (const automation of automations) {
          const autoId =
            typeof automation?.automation_id === 'string' ? automation.automation_id.trim() : ''
          if (autoId) {
            catDefs.set(autoId, automation)
            tickDefinitions.set(autoId, automation)
          }
          dueTasks.push({ catId, automation })
        }
        defsByCat.set(catId, catDefs)
      }

      this.tickDefinitions = tickDefinitions
      const nowMs = this.now()

      try {
        // Startup pending reconciliation runs once definitions were fetched
        // successfully, so a sidecar outage can never strand pending rows.
        if (this.startupReconcilePending) {
          await this.reconcilePendingRuns(
            defsByCat,
            trustedCatIds,
            untrustedCatIds,
            nowMs
          )
          this.startupReconcilePending = false
        }

        // Evaluate due automations concurrently; the runner enforces the global
        // maxConcurrency slot cap and per-Cat memory_maintenance mutex internally.
        await Promise.allSettled(
          dueTasks.map(({ catId, automation }) => this.evaluateAutomation(catId, automation))
        )

        // Pending rows whose Cat was fetched successfully but whose automation
        // definition disappeared must be stranded (deleted automation).
        await this.strandOrphanPendingRuns(defsByCat, trustedCatIds, this.now())
      } finally {
        this.tickDefinitions = null
        if (this.surfaceSettling) this.surfaceSettling = false
      }
    } finally {
      this.tickInProgress = false
    }
  }

  private async strandOrphanPendingRuns(
    defsByCat: Map<string, Map<string, CatAutomationRecord>>,
    trustedCatIds: Set<string>,
    nowMs: number
  ): Promise<void> {
    const rows = this.safeListPendingRuns()
    for (const row of rows) {
      if (row.status !== 'pending' || row.triggerKind !== 'schedule') continue
      if (!trustedCatIds.has(row.catId)) continue
      const catDefs = defsByCat.get(row.catId)
      if (!catDefs) continue
      if (catDefs.has(row.automationId)) continue
      const updated = this.safeStrandPending(
        row.runId,
        nowMs,
        AUTOMATION_SKIP_REASONS.strandedOnRestart
      )
      if (updated) {
        const state = this.stateFor(row.automationId, row.catId)
        this.ensureRuntimeLoaded(state)
        if (state.pendingRunId === row.runId) {
          this.clearPendingRuntime(state)
          this.clearRetryFields(state)
          this.persistState(state, nowMs)
        }
        this.logger.error(
          `automation pending stranded after restart automation=${row.automationId} cat=${row.catId} run=${row.runId} reason=${AUTOMATION_SKIP_REASONS.strandedOnRestart}`
        )
      }
    }
  }

  private computeAnchorMs(automation: CatAutomationRecord, state: RuntimeState, nowMs: number): number {
    const anchors: number[] = []
    const lastRunMs = parseTimestampMs(automation.last_run_at)
    if (lastRunMs !== null) anchors.push(lastRunMs)
    if (state.lastOccurrenceMs !== null) anchors.push(state.lastOccurrenceMs)
    if (state.lastTriggeredAtMs !== null) anchors.push(state.lastTriggeredAtMs)
    if (state.skippedOccurrenceMs !== null) anchors.push(state.skippedOccurrenceMs)
    const createdMs = parseTimestampMs(automation.created_at)
    if (createdMs !== null) anchors.push(createdMs)
    return anchors.length > 0 ? Math.max(...anchors) : nowMs
  }

  private graceMinutesOf(automation: CatAutomationRecord): number {
    const raw =
      automation.missed_run_grace_minutes ??
      (automation as Record<string, unknown>).missedRunGraceMinutes
    const numeric = parseNumberLike(raw)
    return numeric !== null && numeric > 0
      ? Math.trunc(numeric)
      : DEFAULT_MISSED_GRACE_MINUTES
  }

  private policyOf(automation: CatAutomationRecord): string {
    const raw = automation.missed_run_policy ?? (automation as Record<string, unknown>).missedRunPolicy
    const text = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_MISSED_RUN_POLICY
    return text
  }

  private computeScheduleFingerprint(schedule: CanonicalSchedule, automation: CatAutomationRecord): string {
    const grace = this.graceMinutesOf(automation)
    const policy = this.policyOf(automation)
    return `${schedule.fingerprint}|${policy}:${grace}`
  }

  private isMemoryAutomation(automation: CatAutomationRecord): boolean {
    return (
      automation.builtin === true ||
      automation.key === MEMORY_AUTOMATION_KEY ||
      automation.name === '整理记忆'
    )
  }

  private countOtherUnsettled(automationId: string): number {
    const unsettled = new Set<string>()
    for (const row of this.safeListPendingRuns()) {
      if (row.automationId === automationId) continue
      if (!ACTIVE_CANONICAL_RUN_STATUSES.has(row.status)) continue
      const def = this.tickDefinitions?.get(row.automationId)
      if (def && def.enabled === false) continue
      unsettled.add(row.automationId)
    }
    for (const active of this.activeRuns.values()) {
      if (active.automationId === automationId) continue
      const def = this.tickDefinitions?.get(active.automationId)
      if (def && def.enabled === false) continue
      unsettled.add(active.automationId)
    }
    for (const [id, state] of this.states) {
      if (id === automationId) continue
      if (!state.inFlight) continue
      const def = this.tickDefinitions?.get(id)
      if (def && def.enabled === false) continue
      unsettled.add(id)
    }
    return unsettled.size
  }

  private computeHeldSpreadForNewPending(automationId: string): number {
    const otherUnsettledCount = this.countOtherUnsettled(automationId)
    const wakeGateHoldMs = computeWakeGateHoldMs({
      otherUnsettledCount,
      surfaceSettling: this.surfaceSettling,
      baseMs: this.wakeGateBaseMs,
      stepMs: this.wakeGateStepMs,
      maxMs: this.maxWakeGateMs,
    })
    const rngValue = this.spreadMs > 0 ? this.rng() : 0
    const baseJitterMs = computeBaseJitterMs(rngValue, this.spreadMs)
    return computeHeldSpreadMs({
      baseJitterMs,
      wakeGateHoldMs,
      maxHeldSpreadMs: this.maxHeldSpreadMs,
    })
  }

  private async reconcilePendingRuns(
    defsByCat: Map<string, Map<string, CatAutomationRecord>>,
    trustedCatIds: Set<string>,
    untrustedCatIds: Set<string>,
    nowMs: number
  ): Promise<void> {
    const pendingRows = this.safeListPendingRuns().filter(
      row => row.status === 'pending' && row.triggerKind === 'schedule'
    )
    if (pendingRows.length === 0) return
    const grouped = new Map<string, CatsAutomationRunFullRecord[]>()
    for (const row of pendingRows) {
      const list = grouped.get(row.automationId) ?? []
      list.push(row)
      grouped.set(row.automationId, list)
    }

    for (const [automationId, rows] of grouped) {
      const sorted = [...rows].sort((a, b) => {
        const aSched = a.scheduledForMs ?? a.occurrenceAtMs ?? 0
        const bSched = b.scheduledForMs ?? b.occurrenceAtMs ?? 0
        if (aSched !== bSched) return bSched - aSched
        return b.attemptNo - a.attemptNo
      })
      const keep = sorted[0]
      for (const earlier of sorted.slice(1)) {
        this.safeFinishRun(
          earlier.runId,
          {
            status: 'skipped_unavailable',
            errorCode: 'earlier_pending_superseded',
            skipReason: AUTOMATION_SKIP_REASONS.earlierRunQueued,
            retryableStartFailure: 0,
            finishedAtMs: nowMs,
            errorParams: { strandedBy: keep.runId },
          },
          automationId
        )
        this.logger.warn(
          `automation pending superseded automation=${automationId} run=${earlier.runId} kept=${keep.runId}`
        )
      }

      const rowCatId = keep.catId
      const catTrusted = trustedCatIds.has(rowCatId)
      if (!catTrusted) {
        // Untrusted fetch (transient failure) or inactive cat: leave pending alone.
        if (untrustedCatIds.has(rowCatId)) {
          this.logger.warn(
            `automation pending reconcile deferred automation=${automationId} cat=${rowCatId} reason=definitionsUnavailable`
          )
        }
        continue
      }
      const def = defsByCat.get(rowCatId)?.get(automationId)
      const state = this.stateFor(automationId, rowCatId)
      this.ensureRuntimeLoaded(state)
      const scheduledForMs = keep.scheduledForMs ?? keep.occurrenceAtMs ?? keep.startedAtMs

      // Sync runtime pending pointers from the persisted row (crash between
      // row creation and runtime save, or externally created pending rows).
      if (state.pendingRunId !== keep.runId) {
        const sameScheduled = state.pendingScheduledForMs === scheduledForMs
        state.pendingRunId = keep.runId
        state.pendingScheduledForMs = scheduledForMs
        if (!sameScheduled) state.pendingHeldSpreadMs = 0
        if (keep.attemptNo > 1) {
          state.retryAttempt = Math.max(state.retryAttempt, keep.attemptNo - 1)
          state.pendingRetryDueMs =
            state.pendingRetryDueMs ??
            computeRetryDueMs({
              attemptNo: keep.attemptNo - 1,
              createdAtMs: keep.createdAtMs ?? keep.startedAtMs,
              startedAtMs: keep.startedAtMs,
              dispatchedAtMs: keep.dispatchedAtMs,
              launchedAtMs: keep.launchedAtMs,
            })
          state.retryDueMs = state.pendingRetryDueMs
        } else {
          state.pendingRetryDueMs = null
        }
      }

      let parsedSchedule: CanonicalSchedule | null = null
      let isOnce = false
      let nextRunAtMs: number | null = null
      let latestOccurrenceMs: number | null = null
      if (def) {
        const createdMs = parseTimestampMs(def.created_at) ?? nowMs
        const parsed = parseAutomationSchedule(def, createdMs)
        if (parsed.ok && (parsed.schedule.kind === 'cron' || parsed.schedule.kind === 'rrule' || parsed.schedule.kind === 'interval' || parsed.schedule.kind === 'once')) {
          parsedSchedule = parsed.schedule
          const fingerprint = this.computeScheduleFingerprint(parsed.schedule, def)
          if (scheduleFingerprintChanged(state.scheduleFingerprint, fingerprint)) {
            const hadFingerprint = state.scheduleFingerprint !== null
            if (hadFingerprint) {
              this.strandExistingPendingIfAny(
                automationId,
                rowCatId,
                nowMs,
                AUTOMATION_SKIP_REASONS.scheduleChanged
              )
            }
            state.scheduleFingerprint = fingerprint
            if (hadFingerprint) {
              state.onceSettledMs = null
              state.retryAttempt = 0
              state.retryDueMs = null
              state.pendingRetryDueMs = null
              this.closeRepeatFold(state)
            }
            state.lastOccurrenceMs = Math.max(state.lastOccurrenceMs ?? 0, createdMs)
            this.persistState(state, nowMs)
            if (hadFingerprint) continue
          }
          isOnce = parsed.schedule.kind === 'once'
          const anchorMs = this.computeAnchorMs(def, state, nowMs)
          if (parsed.schedule.kind === 'once') {
            const by = parsed.schedule.onceByMs ?? null
            nextRunAtMs = by !== null && by > anchorMs ? by : null
            latestOccurrenceMs = by !== null && by > anchorMs && by <= nowMs ? by : null
          } else {
            const tz = parsed.schedule.timezone
            nextRunAtMs = nextOccurrenceAfter(parsed.schedule, anchorMs, tz)
            latestOccurrenceMs = latestOccurrenceAtOrBefore(parsed.schedule, anchorMs, nowMs, tz)
          }
        }
      }
      const graceMinutes = def ? this.graceMinutesOf(def) : DEFAULT_MISSED_GRACE_MINUTES
      const decision: PendingReconcileDecision = decidePendingReconcile({
        runStatus: keep.status,
        automationPresent: !!def,
        automationEnabled: def?.enabled === true,
        isOnce,
        scheduledForMs,
        nowMs,
        graceMinutes,
        nextRunAtMs,
        latestOccurrenceMs,
        heldSpreadMs: state.pendingHeldSpreadMs,
        retryDueMs: state.pendingRetryDueMs,
      })

      switch (decision) {
        case 'settled': {
          this.clearPendingRuntime(state)
          this.persistState(state, nowMs)
          break
        }
        case 'strand': {
          const updated = this.safeStrandPending(
            keep.runId,
            nowMs,
            AUTOMATION_SKIP_REASONS.strandedOnRestart
          )
          if (updated) {
            this.clearPendingRuntime(state)
            this.clearRetryFields(state)
            this.persistState(state, nowMs)
            this.logger.error(
              `automation pending stranded after restart automation=${automationId} cat=${rowCatId} run=${keep.runId} reason=${AUTOMATION_SKIP_REASONS.strandedOnRestart}`
            )
          }
          break
        }
        case 'launch': {
          if (!def || !parsedSchedule) {
            const updated = this.safeStrandPending(
              keep.runId,
              nowMs,
              AUTOMATION_SKIP_REASONS.strandedOnRestart
            )
            if (updated) {
              this.clearPendingRuntime(state)
              this.clearRetryFields(state)
              this.persistState(state, nowMs)
            }
            break
          }
          this.persistState(state, nowMs)
          await this.launchPendingRun(rowCatId, def, parsedSchedule, keep, state, nowMs)
          break
        }
        case 'due': {
          this.persistState(state, nowMs)
          break
        }
      }
    }
  }

  private async evaluateAutomation(catId: string, automation: CatAutomationRecord): Promise<void> {
    const automationId =
      typeof automation?.automation_id === 'string' ? automation.automation_id.trim() : ''
    if (!automationId) return
    const createdMs = parseTimestampMs(automation.created_at) ?? this.now()
    const parsed = parseAutomationSchedule(automation, createdMs)
    if (!parsed.ok) {
      if (!this.invalidScheduleLogged.has(automationId)) {
        this.invalidScheduleLogged.add(automationId)
        this.logger.warn(
          `invalid automation schedule cat=${catId} automation=${automationId} code=${parsed.code} message=${parsed.message}`
        )
      }
      return
    }
    const schedule = parsed.schedule
    if (schedule.kind === 'event') {
      // G-06: event-triggered automations are not wired to an event source yet.
      if (!this.eventSkippedLogged.has(automationId)) {
        this.eventSkippedLogged.add(automationId)
        this.logger.warn(
          `event-triggered automation is not supported yet and will not run cat=${catId} automation=${automationId}`
        )
        const skippedAtMs = this.now()
        this.recordEventSkippedRow(catId, automationId, skippedAtMs)
      }
      return
    }
    if (schedule.kind === 'unscheduled') return

    const nowMs = this.now()
    const state = this.stateFor(automationId, catId)
    this.ensureRuntimeLoaded(state)
    if (catId && !state.catId) state.catId = catId
    const graceMinutes = this.graceMinutesOf(automation)
    state.missedGraceMinutes = graceMinutes
    const fingerprint = this.computeScheduleFingerprint(schedule, automation)

    if (scheduleFingerprintChanged(state.scheduleFingerprint, fingerprint)) {
      const hadFingerprint = state.scheduleFingerprint !== null
      if (hadFingerprint) {
        this.strandExistingPendingIfAny(
          automationId,
          catId,
          nowMs,
          AUTOMATION_SKIP_REASONS.scheduleChanged
        )
      }
      state.scheduleFingerprint = fingerprint
      if (hadFingerprint) {
        state.onceSettledMs = null
        state.retryAttempt = 0
        state.retryDueMs = null
        state.pendingRetryDueMs = null
        this.closeRepeatFold(state)
      }
      state.lastOccurrenceMs = Math.max(state.lastOccurrenceMs ?? 0, createdMs)
      this.persistState(state, nowMs)
    }

    if (automation.enabled === false) {
      // G2: pending rows for an automation that just became disabled are stranded.
      const stranded = this.strandExistingPendingIfAny(
        automationId,
        catId,
        nowMs,
        AUTOMATION_SKIP_REASONS.automationDisabled
      )
      if (stranded > 0) this.persistState(state, nowMs)
      return
    }
    if (state.failurePaused) return // Legacy migrated failure_paused rows wait for resumeAutomation.
    if (state.inFlight) return

    // 1) Existing pending occurrence: wait for retryDue / heldSpread, then launch.
    if (state.pendingRunId) {
      const pending = this.safeGetRunFull(state.pendingRunId)
      if (!pending || !ACTIVE_CANONICAL_RUN_STATUSES.has(pending.status)) {
        this.clearPendingRuntime(state)
        this.persistState(state, nowMs)
      } else if (pending.status !== 'pending') {
        return
      } else {
        if (state.pendingRetryDueMs !== null && nowMs < state.pendingRetryDueMs) return
        const pendingScheduled = pending.scheduledForMs ?? pending.occurrenceAtMs ?? state.pendingScheduledForMs ?? 0
        if (nowMs < pendingScheduled + state.pendingHeldSpreadMs) return
        await this.launchPendingRun(catId, automation, schedule, pending, state, nowMs)
        return
      }
    }

    // 2) Compute the latest due occurrence (never earliest missed).
    const anchorMs = this.computeAnchorMs(automation, state, nowMs)
    let latest: number | null = null
    let nextUpcoming: number | null = null
    if (schedule.kind === 'once') {
      const byMs = schedule.onceByMs ?? null
      if (byMs === null) return
      if (state.onceSettledMs === byMs) {
        state.nextRunAtMs = null
        return
      }
      if (byMs <= anchorMs) {
        state.nextRunAtMs = null
        return
      }
      latest = byMs
      nextUpcoming = byMs
      state.lastDefinedNextRunAtMs = byMs
      state.nextRunAtMs = byMs
      if (nowMs < byMs) {
        this.persistState(state, nowMs)
        return
      }
    } else {
      const tz = schedule.timezone
      latest = latestOccurrenceAtOrBefore(schedule, anchorMs, nowMs, tz)
      nextUpcoming =
        latest !== null
          ? nextOccurrenceAfter(schedule, latest, tz)
          : nextOccurrenceAfter(schedule, anchorMs, tz)
      state.lastDefinedNextRunAtMs = nextUpcoming
      state.nextRunAtMs = nextUpcoming
      if (latest === null) {
        this.persistState(state, nowMs)
        return
      }
    }

    // 3) Beyond grace -> skipped_missed (folded) + anchor advance.
    if (isMissedBeyondGrace({ scheduledForMs: latest, nowMs, graceMinutes })) {
      this.safeRecordSkipFold(
        state,
        catId,
        AUTOMATION_SKIP_REASONS.missedGraceWindow,
        latest,
        nowMs,
        'skipped_missed',
        {
          scheduledFor: latest,
          graceMinutes,
          latenessMs: nowMs - latest,
        }
      )
      this.settleOccurrence(state, latest, { once: schedule.kind === 'once' })
      state.nextRunAtMs =
        schedule.kind === 'once' ? null : nextOccurrenceAfter(schedule, latest, schedule.timezone)
      this.persistState(state, nowMs)
      return
    }

    // 4/5) Reuse an existing pending row for this occurrence if one exists
    // (idempotency across crash between create and runtime persist).
    const existingPending = this.safeListPendingRuns().find(
      row => row.automationId === automationId && row.status === 'pending' && row.triggerKind === 'schedule'
    )
    let pending: (CatsAutomationRunFullRecord & { created: boolean; ephemeral?: boolean }) | null = null
    let heldSpreadMs: number
    if (existingPending) {
      const existingScheduled = existingPending.scheduledForMs ?? existingPending.occurrenceAtMs ?? latest
      if (existingScheduled === latest) {
        pending = { ...existingPending, created: false }
        heldSpreadMs = state.pendingHeldSpreadMs
      } else {
        // Stale pending for another occurrence should be handled by reconcile;
        // avoid double-creating this tick.
        return
      }
    } else {
      heldSpreadMs = this.computeHeldSpreadForNewPending(automationId)
      pending = this.safeCreatePendingRun(
        {
          automationId,
          catId,
          triggerKind: 'schedule',
          scheduledForMs: latest,
          occurrenceAtMs: latest,
          attemptNo: 1,
          createdAtMs: nowMs,
          idempotencyKey: `auto:${automationId}:${latest}:a1`,
          status: 'pending',
        },
        catId
      )
      if (!pending) return
    }

    state.pendingRunId = pending.runId
    state.pendingScheduledForMs = latest
    state.pendingHeldSpreadMs = heldSpreadMs
    state.pendingRetryDueMs = null
    state.retryAttempt = 0
    state.retryDueMs = null
    state.failureCount = 0
    state.pausedUntilMs = null
    state.pendingOccurrenceMs = null
    state.pendingJitterMs = null
    this.persistState(state, nowMs)

    if (nowMs < latest + heldSpreadMs) return
    await this.launchPendingRun(catId, automation, schedule, pending, state, nowMs)
  }

  private recordEventSkippedRow(catId: string, automationId: string, skippedAtMs: number): void {
    try {
      if (typeof this.store.recordAutomationRunStart === 'function') {
        const runId = this.store.recordAutomationRunStart({
          automationId,
          catId,
          triggerKind: 'event',
          occurrenceAtMs: null,
          startedAtMs: skippedAtMs,
        })
        this.safeFinishRun(
          runId,
          {
            status: 'skipped_unavailable',
            httpStatus: null,
            errorCode: 'event_trigger_unsupported',
            errorMessage: 'event-triggered automation is not supported yet and will not run',
            skipReason: 'eventTriggerUnsupported',
            retryableStartFailure: 0,
            finishedAtMs: skippedAtMs,
            durationMs: 0,
          },
          automationId
        )
        return
      }
      if (this.legacyRunStore && typeof this.legacyRunStore.recordAutomationRunStart === 'function') {
        const runId = this.legacyRunStore.recordAutomationRunStart({
          automationId,
          catId,
          triggerKind: 'event',
          occurrenceAtMs: null,
          startedAtMs: skippedAtMs,
        })
        this.safeFinishRun(
          runId,
          {
            status: 'skipped_unavailable',
            httpStatus: null,
            errorCode: 'event_trigger_unsupported',
            errorMessage: 'event-triggered automation is not supported yet and will not run',
            skipReason: 'eventTriggerUnsupported',
            retryableStartFailure: 0,
            finishedAtMs: skippedAtMs,
            durationMs: 0,
          },
          automationId
        )
      }
    } catch (error) {
      this.logger.warn(
        `record event skipped automation run failed automation=${automationId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  private async requestAutomationRun(
    catId: string,
    automationId: string,
    scheduledForMs: number,
    attemptNo: number,
    idempotencyKey: string,
    activeRun: ActiveAutomationRun
  ): Promise<CatsAutomationApiResponse> {
    const { controller } = activeRun
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeoutError = new Error(
      `automation run timed out after ${this.runTimeoutMs}ms`
    ) as Error & { code?: string }
    timeoutError.name = 'TimeoutError'
    timeoutError.code = 'run_timeout'

    let rejectCancellation: ((reason?: unknown) => void) | null = null
    const cancellationPromise = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject
    })
    const onAbort = (): void => {
      if (activeRun.terminal === 'cancelled') {
        rejectCancellation?.(activeRun.cancelledError ?? new AutomationRunCancelledError())
      }
    }
    if (controller.signal.aborted) {
      onAbort()
    } else {
      controller.signal.addEventListener('abort', onAbort, { once: true })
    }

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (activeRun.terminal !== null) return
        activeRun.terminal = 'timeout'
        controller.abort()
        reject(timeoutError)
      }, this.runTimeoutMs)
      const maybeUnref = timer as unknown as { unref?: () => void }
      if (typeof maybeUnref.unref === 'function') maybeUnref.unref()
    })

    try {
      let requestPromise: Promise<CatsAutomationApiResponse>
      try {
        requestPromise = this.apiClient.request({
          method: 'POST',
          path: `/api/cats/${encodeURIComponent(catId)}/automations/${encodeURIComponent(
            automationId
          )}/run`,
          body: {
            idempotency_key: idempotencyKey,
            client_message_id: idempotencyKey,
            trigger_kind: 'schedule',
            scheduled_for_ms: scheduledForMs,
            attempt_no: attemptNo,
          },
          signal: controller.signal,
        })
      } catch (error) {
        if (activeRun.terminal === null) activeRun.terminal = 'error'
        throw error
      }
      const trackedRequest = Promise.resolve(requestPromise).then(
        res => {
          if (activeRun.terminal === null) activeRun.terminal = 'response'
          return res
        },
        error => {
          if (activeRun.terminal === null) activeRun.terminal = 'error'
          throw error
        }
      )
      return await Promise.race([trackedRequest, timeoutPromise, cancellationPromise])
    } catch (error) {
      if (activeRun.terminal === 'cancelled') {
        throw activeRun.cancelledError ?? new AutomationRunCancelledError()
      }
      if (activeRun.terminal === 'timeout' || controller.signal.aborted) throw timeoutError
      throw error
    } finally {
      if (timer !== null) clearTimeout(timer)
      controller.signal.removeEventListener('abort', onAbort)
    }
  }

  private async launchPendingRun(
    catId: string,
    automation: CatAutomationRecord,
    schedule: CanonicalSchedule,
    pending: CatsAutomationRunFullRecord & { ephemeral?: boolean },
    state: RuntimeState,
    nowMs: number
  ): Promise<void> {
    const automationId = state.automationId
    if (state.inFlight) return
    const isMemoryAutomation = this.isMemoryAutomation(automation)
    if (isMemoryAutomation && this.memoryInFlightCats.has(catId)) {
      this.logger.info(
        `skip memory_maintenance for cat=${catId} automation=${automationId}: another memory run is already in flight`
      )
      return
    }

    const scheduledForMs =
      pending.scheduledForMs ?? pending.occurrenceAtMs ?? state.pendingScheduledForMs ?? nowMs
    const attemptNo = Math.max(1, Math.min(MAX_START_ATTEMPTS, pending.attemptNo || 1))
    const idempotencyKey =
      pending.idempotencyKey ?? `auto:${automationId}:${scheduledForMs}:a${attemptNo}`

    // Overlap guard (IKC): another active dispatch for a different occurrence blocks this one.
    const active = this.safeListActiveDispatching(automationId, scheduledForMs)
    if (active.length > 0) {
      const safePendingRunId = pending.runId.startsWith('arun_local_') && pending.ephemeral ? null : pending.runId
      this.safeFinishRun(
        safePendingRunId,
        {
          status: 'skipped_unavailable',
          errorCode: AUTOMATION_SKIP_REASONS.earlierRunQueued,
          skipReason: AUTOMATION_SKIP_REASONS.earlierRunQueued,
          retryableStartFailure: 0,
          finishedAtMs: nowMs,
          durationMs: Math.max(0, nowMs - (pending.createdAtMs ?? pending.startedAtMs ?? nowMs)),
          errorParams: {
            earlierRunId: active[0].runId,
            earlierScheduledFor: active[0].scheduledForMs ?? active[0].occurrenceAtMs ?? null,
          },
        },
        automationId
      )
      this.safeUpdateErrorParams(safePendingRunId, {
        earlierRunId: active[0].runId,
        earlierScheduledFor: active[0].scheduledForMs ?? active[0].occurrenceAtMs ?? null,
      })
      this.safeRecordSkipFold(
        state,
        catId,
        AUTOMATION_SKIP_REASONS.earlierRunQueued,
        scheduledForMs,
        nowMs,
        'skipped_unavailable',
        {
          earlierRunId: active[0].runId,
          earlierScheduledFor: active[0].scheduledForMs ?? active[0].occurrenceAtMs ?? null,
        }
      )
      this.settleOccurrence(state, scheduledForMs, { once: schedule.kind === 'once' })
      this.clearPendingRuntime(state)
      this.clearRetryFields(state)
      state.nextRunAtMs =
        schedule.kind === 'once' ? null : nextOccurrenceAfter(schedule, scheduledForMs, schedule.timezone)
      this.persistState(state, nowMs)
      this.logger.info(
        `automation skip earlierRunQueued cat=${catId} automation=${automationId} occurrence=${new Date(
          scheduledForMs
        ).toISOString()} activeRun=${active[0].runId}`
      )
      return
    }

    state.inFlight = true
    if (isMemoryAutomation) this.memoryInFlightCats.add(catId)
    let slotAcquired = false
    let activeRun: ActiveAutomationRun | null = null
    try {
      // Fixed order: acquireSlot -> CAS pending->dispatching -> POST -> releaseSlot.
      const acquired = await this.acquireSlot(catId, automationId)
      if (!acquired) {
        // H2B: queued waiter cancelled before obtaining a slot. No POST and no
        // failure accounting; settle the pending row as run_cancelled and
        // suppress this occurrence locally.
        const finishNow = this.now()
        if (!pending.ephemeral) {
          this.safeFinishRun(
            pending.runId,
            {
              status: 'skipped_unavailable',
              httpStatus: null,
              errorCode: 'run_cancelled',
              errorMessage: 'automation run cancelled',
              skipReason: AUTOMATION_SKIP_REASONS.runCancelled,
              retryableStartFailure: 0,
              finishedAtMs: finishNow,
              durationMs: 0,
            },
            automationId
          )
        }
        state.skippedOccurrenceMs = scheduledForMs
        this.settleOccurrence(state, scheduledForMs, { once: schedule.kind === 'once' })
        this.clearPendingRuntime(state)
        this.clearRetryFields(state)
        this.persistState(state, finishNow)
        this.logger.info(
          `cancelled queued cat=${catId} automation=${automationId} occurrence=${new Date(
            scheduledForMs
          ).toISOString()}`
        )
        return
      }
      slotAcquired = true
      const launchNow = this.now()
      const ledgerRunId = pending.ephemeral ? null : pending.runId
      const won = ledgerRunId
        ? this.safeTransitionPending(ledgerRunId, launchNow, launchNow)
        : true
      if (!won) return
      if (ledgerRunId) this.safeMarkDispatched(ledgerRunId, launchNow)

      const startedAtMs = pending.startedAtMs || launchNow
      const active = this.registerActiveRun(ledgerRunId, catId, automationId, startedAtMs)
      activeRun = active
      let res: CatsAutomationApiResponse = {
        ok: false,
        status: 0,
        error: { code: 'request_failed', message: 'automation run failed' },
      }
      let cancelled = false
      try {
        res = await this.requestAutomationRun(
          catId,
          automationId,
          scheduledForMs,
          attemptNo,
          idempotencyKey,
          active
        )
      } catch (error) {
        if (active.terminal === 'cancelled' || error instanceof AutomationRunCancelledError) {
          cancelled = true
        } else {
          const timedOut =
            error instanceof Error &&
            (error.name === 'TimeoutError' ||
              (error as Error & { code?: string }).code === 'run_timeout')
          res = {
            ok: false,
            status: 0,
            error: {
              code: timedOut ? 'run_timeout' : 'request_failed',
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
      }
      const finishedAtMs = Math.max(startedAtMs, this.now())
      const durationMs = Math.max(0, finishedAtMs - startedAtMs)

      if (cancelled) {
        this.safeFinishRunOnce(
          active,
          ledgerRunId,
          {
            status: 'skipped_unavailable',
            httpStatus: null,
            errorCode: 'run_cancelled',
            errorMessage: 'automation run cancelled',
            skipReason: AUTOMATION_SKIP_REASONS.runCancelled,
            retryableStartFailure: 0,
            finishedAtMs,
            durationMs,
          },
          automationId
        )
        state.skippedOccurrenceMs = scheduledForMs
        this.settleOccurrence(state, scheduledForMs, { once: schedule.kind === 'once' })
        this.clearPendingRuntime(state)
        this.clearRetryFields(state)
        state.nextRunAtMs =
          schedule.kind === 'once' ? null : nextOccurrenceAfter(schedule, scheduledForMs, schedule.timezone)
        this.persistState(state, finishedAtMs)
        this.logger.info(
          `cancelled cat=${catId} automation=${automationId} run=${active.runId} occurrence=${new Date(
            scheduledForMs
          ).toISOString()}`
        )
        return
      }

      if (res && res.ok === true) {
        const rawStatus = (res as { status?: unknown } | null)?.status
        const httpStatus =
          typeof rawStatus === 'number' && Number.isFinite(rawStatus) && rawStatus > 0
            ? Math.floor(rawStatus)
            : null
        this.safeFinishRunOnce(
          active,
          ledgerRunId,
          {
            status: 'completed',
            httpStatus,
            errorCode: null,
            errorMessage: null,
            finishedAtMs,
            durationMs,
          },
          automationId
        )
        state.failureCount = 0
        state.pausedUntilMs = null
        state.failurePaused = false
        this.clearRetryFields(state)
        this.clearPendingRuntime(state)
        this.settleOccurrence(state, scheduledForMs, { once: schedule.kind === 'once' })
        state.lastTriggeredAtMs = this.now()
        state.nextRunAtMs =
          schedule.kind === 'once' ? null : nextOccurrenceAfter(schedule, scheduledForMs, schedule.timezone)
        this.closeRepeatFold(state)
        this.persistState(state, finishedAtMs)
        this.logger.info(
          `triggered cat=${catId} automation=${automationId} occurrence=${new Date(
            scheduledForMs
          ).toISOString()} attempt=${attemptNo}`
        )
        return
      }

      // Failure path
      const rawStatus = (res as { status?: unknown } | null)?.status
      const httpStatus =
        typeof rawStatus === 'number' && Number.isFinite(rawStatus) && rawStatus > 0
          ? Math.floor(rawStatus)
          : null
      const rawCode = res?.error?.code
      const errorCode = (
        typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : `http_${rawStatus ?? 0}`
      ).slice(0, MAX_AUTOMATION_RUN_ERROR_CODE_CHARS)
      const rawMessage = res?.error?.message
      const messageText =
        typeof rawMessage === 'string' && rawMessage ? rawMessage : 'automation run failed'
      const errorMessage =
        messageText.length > MAX_AUTOMATION_RUN_ERROR_MESSAGE_CHARS
          ? `${messageText.slice(0, MAX_AUTOMATION_RUN_ERROR_MESSAGE_CHARS - 3)}...`
          : messageText
      const statusNumber = httpStatus ?? 0
      const retryable = classifyStartFailure(statusNumber)

      this.safeFinishRunOnce(
        active,
        ledgerRunId,
        {
          status: 'dispatch_failed',
          httpStatus,
          errorCode,
          errorMessage,
          retryableStartFailure: retryable ? 1 : 0,
          skipReason: retryable ? undefined : 'nonRetryableStartFailure',
          finishedAtMs,
          durationMs,
        },
        automationId
      )

      if (retryable && attemptNo < MAX_START_ATTEMPTS) {
        const baseCreated = pending.createdAtMs ?? pending.startedAtMs ?? finishedAtMs
        const baseStarted = pending.startedAtMs ?? baseCreated
        const computedDue = computeRetryDueMs({
          attemptNo,
          createdAtMs: baseCreated,
          startedAtMs: baseStarted,
          dispatchedAtMs: launchNow,
          launchedAtMs: launchNow,
        })
        const retryDue = computedDue ?? finishedAtMs + RETRY_LADDER_MS[attemptNo - 1]
        const nextPending = this.safeCreatePendingRun(
          {
            automationId,
            catId,
            triggerKind: 'schedule',
            scheduledForMs,
            occurrenceAtMs: scheduledForMs,
            attemptNo: attemptNo + 1,
            retryOfRunId: pending.runId,
            createdAtMs: finishedAtMs,
            idempotencyKey: `auto:${automationId}:${scheduledForMs}:a${attemptNo + 1}`,
            status: 'pending',
          },
          catId
        )
        if (nextPending) {
          state.retryAttempt = attemptNo
          state.retryDueMs = retryDue
          state.pendingRunId = nextPending.runId
          state.pendingScheduledForMs = scheduledForMs
          state.pendingHeldSpreadMs = state.pendingHeldSpreadMs
          state.pendingRetryDueMs = retryDue
          this.persistState(state, finishedAtMs)
          this.logger.warn(
            `trigger failed retry ${attemptNo}/${MAX_START_ATTEMPTS - 1} cat=${catId} automation=${automationId} status=${
              httpStatus ?? 0
            } code=${errorCode} retryDue=${new Date(retryDue).toISOString()} message=${errorMessage}`
          )
          return
        }
        // Could not queue the retry row: settle to avoid a hot loop.
      }

      if (retryable && attemptNo >= MAX_START_ATTEMPTS) {
        this.safeUpdateErrorParams(ledgerRunId, { retryExhausted: true, attempts: attemptNo })
        this.logger.error(
          `automation retry exhausted attempts=${attemptNo} cat=${catId} automation=${automationId} status=${
            httpStatus ?? 0
          } code=${errorCode} message=${errorMessage}`
        )
      } else if (!retryable) {
        this.logger.warn(
          `non-retryable trigger failure cat=${catId} automation=${automationId} status=${
            httpStatus ?? 0
          } code=${errorCode} message=${errorMessage}; not counting toward backoff or failurePaused`
        )
      } else {
        this.logger.error(
          `automation retry queue failed attempts=${attemptNo} cat=${catId} automation=${automationId} status=${
            httpStatus ?? 0
          } code=${errorCode} message=${errorMessage}`
        )
      }
      this.settleOccurrence(state, scheduledForMs, { once: schedule.kind === 'once' })
      this.clearRetryFields(state)
      this.clearPendingRuntime(state)
      state.nextRunAtMs =
        schedule.kind === 'once' ? null : nextOccurrenceAfter(schedule, scheduledForMs, schedule.timezone)
      this.persistState(state, finishedAtMs)
    } finally {
      if (activeRun) this.unregisterActiveRun(activeRun)
      if (slotAcquired) this.releaseSlot()
      if (isMemoryAutomation) this.memoryInFlightCats.delete(catId)
      state.inFlight = false
    }
  }
}