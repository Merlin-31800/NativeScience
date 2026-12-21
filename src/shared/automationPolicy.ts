/**
 * P0B Phase 3 pure policy core for host-owned automation scheduling.
 *
 * No I/O, no timers, no `Date.now()` reads: every decision receives explicit epoch-ms
 * timestamps or precomputed inputs. Consumers (CatsAutomationRunner, CatsHostMetaStore,
 * shared/catsAutomation) share these functions so grace, retry ladder, pending
 * reconcile, wake gate, run-status normalization, fingerprint comparison and
 * repeatSkip folding cannot drift apart.
 */

export const DEFAULT_MISSED_GRACE_MINUTES = 720
export const MISSED_GRACE_SLACK_MS = 120_000
export const MISSED_RUN_GRACE_MIN_MINUTES = 1
export const MISSED_RUN_GRACE_MAX_MINUTES = 525_600
export const DEFAULT_MISSED_RUN_POLICY = 'run_once_within_grace' as const
export type MissedRunPolicy = typeof DEFAULT_MISSED_RUN_POLICY

/** Fixed Orca retry ladder: [2m, 5m, 15m, 30m]. */
export const RETRY_LADDER_MS = [120_000, 300_000, 900_000, 1_800_000] as const
/** Total start attempts allowed per occurrence (attempt 1..5); 5th failure exhausts. */
export const MAX_START_ATTEMPTS = 5

export const DEFAULT_WAKE_GATE_BASE_MS = 5_000
export const DEFAULT_WAKE_GATE_STEP_MS = 5_000
export const DEFAULT_MAX_WAKE_GATE_MS = 120_000

/** repeatSkip fold keeps only the most recent 50 occurrence keys. */
export const REPEAT_SKIP_EVENT_KEYS_LIMIT = 50

export const AUTOMATION_SKIP_REASONS = {
  missedGraceWindow: 'missedGraceWindow',
  earlierRunQueued: 'earlierRunQueued',
  strandedOnRestart: 'strandedOnRestart',
  runCancelled: 'runCancelled',
  botPaused: 'botPaused',
  catPaused: 'catPaused',
  automationDisabled: 'automationDisabled',
  scheduleChanged: 'scheduleChanged',
  supersededPending: 'supersededPending',
  migrationEarlierPending: 'migrationEarlierPending',
} as const
export type AutomationSkipReason = (typeof AUTOMATION_SKIP_REASONS)[keyof typeof AUTOMATION_SKIP_REASONS]

// ---------------------------------------------------------------------------
// Run status vocabulary + normalization
// ---------------------------------------------------------------------------

export const CANONICAL_AUTOMATION_RUN_STATUSES = [
  'pending',
  'dispatching',
  'dispatched',
  'completed',
  'dispatch_failed',
  'skipped_precheck',
  'skipped_missed',
  'skipped_unavailable',
  'skipped_needs_interactive_auth',
] as const
export type CanonicalAutomationRunStatus = (typeof CANONICAL_AUTOMATION_RUN_STATUSES)[number]

/** Pre-P0B statuses still readable from legacy `automation_runs` rows. */
export const LEGACY_AUTOMATION_RUN_STATUSES = [
  'running',
  'completed',
  'failed',
  'timeout',
  'skipped',
  'cancelled',
] as const
export type LegacyAutomationRunStatus = (typeof LEGACY_AUTOMATION_RUN_STATUSES)[number]

export interface CanonicalRunStatusResult {
  status: CanonicalAutomationRunStatus
  errorCode: string | null
  skipReason: string | null
  /** true when `raw` was one of the legacy pre-P0B status strings. */
  legacy: boolean
  /** true when `raw` was unrecognized and defensively downgraded to `dispatch_failed`. */
  invalid: boolean
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Read-time normalization of an `automation_runs.status` value.
 *
 * Canonical new statuses pass through untouched. Legacy rows are mapped without
 * rewriting the DB: running->dispatching, failed->dispatch_failed,
 * timeout->dispatch_failed(errorCode=run_timeout), skipped->skipped_unavailable,
 * cancelled->skipped_unavailable(skipReason=runCancelled). Unknown values are
 * downgraded to `dispatch_failed` and never throw.
 */
export function canonicalizeAutomationRunStatus(
  raw: unknown,
  errorCode?: unknown,
  skipReason?: unknown
): CanonicalRunStatusResult {
  const statusText = typeof raw === 'string' ? raw.trim() : ''
  const ec = cleanText(errorCode)
  const sr = cleanText(skipReason)

  switch (statusText) {
    case 'pending':
    case 'dispatching':
    case 'dispatched':
    case 'completed':
    case 'dispatch_failed':
    case 'skipped_precheck':
    case 'skipped_missed':
    case 'skipped_unavailable':
    case 'skipped_needs_interactive_auth':
      return { status: statusText, errorCode: ec, skipReason: sr, legacy: false, invalid: false }
    case 'running':
      return { status: 'dispatching', errorCode: ec, skipReason: sr, legacy: true, invalid: false }
    case 'failed':
      return { status: 'dispatch_failed', errorCode: ec, skipReason: sr, legacy: true, invalid: false }
    case 'timeout':
      return { status: 'dispatch_failed', errorCode: ec ?? 'run_timeout', skipReason: sr, legacy: true, invalid: false }
    case 'skipped':
      return { status: 'skipped_unavailable', errorCode: ec, skipReason: sr, legacy: true, invalid: false }
    case 'cancelled':
      return { status: 'skipped_unavailable', errorCode: ec, skipReason: sr ?? 'runCancelled', legacy: true, invalid: false }
    default:
      return { status: 'dispatch_failed', errorCode: ec, skipReason: sr, legacy: false, invalid: true }
  }
}

export function isCanonicalAutomationRunStatus(value: unknown): value is CanonicalAutomationRunStatus {
  return typeof value === 'string' && (CANONICAL_AUTOMATION_RUN_STATUSES as readonly string[]).includes(value)
}

export function isLegacyAutomationRunStatus(value: unknown): value is LegacyAutomationRunStatus {
  return typeof value === 'string' && (LEGACY_AUTOMATION_RUN_STATUSES as readonly string[]).includes(value)
}

// ---------------------------------------------------------------------------
// Grace / missed window
// ---------------------------------------------------------------------------

/** Defensive grace resolution: invalid values fall back to the 720-minute default. */
export function resolveMissedGraceMinutes(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  return DEFAULT_MISSED_GRACE_MINUTES
}

export function isValidMissedRunPolicy(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true
  return value === DEFAULT_MISSED_RUN_POLICY
}

export function isValidMissedGraceMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MISSED_RUN_GRACE_MIN_MINUTES &&
    value <= MISSED_RUN_GRACE_MAX_MINUTES
  )
}

export interface MissedGraceInput {
  scheduledForMs: number
  nowMs: number
  graceMinutes: number
}

/**
 * `missed = (nowMs - scheduledForMs) > graceMinutes*60_000 + 120_000`.
 * Equality at `grace + slack` is still within grace (strict `>`), matching B2/B3/B4.
 */
export function isMissedBeyondGrace(input: MissedGraceInput): boolean {
  if (!input || typeof input !== 'object') return false
  const { scheduledForMs, nowMs } = input
  if (typeof scheduledForMs !== 'number' || !Number.isFinite(scheduledForMs)) return false
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return false
  const graceMinutes = resolveMissedGraceMinutes(input.graceMinutes)
  const lateness = nowMs - scheduledForMs
  return lateness > graceMinutes * 60_000 + MISSED_GRACE_SLACK_MS
}

// ---------------------------------------------------------------------------
// Failure classification + retry ladder
// ---------------------------------------------------------------------------

/**
 * Same semantics as `classifyAutomationFailure` (scheduleLifecycle):
 * non-finite/<=0 (network/unreachable), 429 and >=500 are retryable; finite 4xx are not.
 */
export function classifyStartFailure(httpStatus: number): boolean {
  const isNetworkOrInvalid = typeof httpStatus !== 'number' || !Number.isFinite(httpStatus) || httpStatus <= 0
  return isNetworkOrInvalid || httpStatus === 429 || httpStatus >= 500
}

export interface ComputeRetryDueInput {
  attemptNo: number
  createdAtMs?: number | null
  startedAtMs?: number | null
  dispatchedAtMs?: number | null
  launchedAtMs?: number | null
}

/**
 * Retry due timestamp for the NEXT attempt after `attemptNo` failed.
 * - attemptNo 1..4 -> max(finite timestamps) + RETRY_LADDER_MS[attemptNo-1]
 * - attemptNo >= 5 -> null (exhausted, no attempt 6)
 * - no finite timestamp -> null (caller falls back to nowMs)
 */
export function computeRetryDueMs(input: ComputeRetryDueInput): number | null {
  if (!input || typeof input !== 'object') return null
  const attemptNo = input.attemptNo
  if (typeof attemptNo !== 'number' || !Number.isInteger(attemptNo) || attemptNo < 1 || attemptNo >= MAX_START_ATTEMPTS) {
    return null
  }
  const candidates = [input.createdAtMs, input.startedAtMs, input.dispatchedAtMs, input.launchedAtMs].filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value)
  )
  if (candidates.length === 0) return null
  const base = Math.max(...candidates)
  const due = base + RETRY_LADDER_MS[attemptNo - 1]
  return Number.isFinite(due) ? due : null
}

// ---------------------------------------------------------------------------
// Pending reconcile four-state decision (bKC)
// ---------------------------------------------------------------------------

export type PendingReconcileDecision = 'settled' | 'strand' | 'launch' | 'due'

export interface PendingReconcileInput {
  runStatus: string
  automationPresent: boolean
  automationEnabled: boolean
  isOnce: boolean
  scheduledForMs: number
  nowMs: number
  graceMinutes: number
  nextRunAtMs: number | null
  latestOccurrenceMs: number | null
  heldSpreadMs: number
  retryDueMs: number | null
}

/**
 * Exact bKC order (spec §4.2) with the Phase 3 retry-wait extension at step 5:
 *  1. runStatus !== 'pending' -> settled
 *  2. automation missing or disabled -> strand
 *  3. once -> due while retryDue is still in the future, otherwise launch
 *     (once intentionally precedes the grace check)
 *  4. beyond grace -> strand
 *  5. retry not due yet -> due
 *  6. nextRunAt <= now: latest mismatch -> strand; scheduled+held <= now -> due; else launch
 *  7. launch
 */
export function decidePendingReconcile(input: PendingReconcileInput): PendingReconcileDecision {
  if (!input || typeof input !== 'object') return 'strand'
  if (input.runStatus !== 'pending') return 'settled'
  if (!input.automationPresent || !input.automationEnabled) return 'strand'

  const nowMs = input.nowMs
  const retryDueMs = typeof input.retryDueMs === 'number' && Number.isFinite(input.retryDueMs) ? input.retryDueMs : null

  if (input.isOnce) {
    if (retryDueMs !== null && nowMs < retryDueMs) return 'due'
    return 'launch'
  }

  if (
    isMissedBeyondGrace({
      scheduledForMs: input.scheduledForMs,
      nowMs,
      graceMinutes: input.graceMinutes,
    })
  ) {
    return 'strand'
  }

  if (retryDueMs !== null && nowMs < retryDueMs) return 'due'

  const nextRunAtMs = input.nextRunAtMs
  if (typeof nextRunAtMs === 'number' && Number.isFinite(nextRunAtMs) && nextRunAtMs <= nowMs) {
    if (input.latestOccurrenceMs !== input.scheduledForMs) return 'strand'
    const held =
      typeof input.heldSpreadMs === 'number' && Number.isFinite(input.heldSpreadMs) && input.heldSpreadMs > 0
        ? input.heldSpreadMs
        : 0
    if (input.scheduledForMs + held <= nowMs) return 'due'
    return 'launch'
  }

  return 'launch'
}

// ---------------------------------------------------------------------------
// Wake gate hold (G1i)
// ---------------------------------------------------------------------------

export interface WakeGateHoldInput {
  otherUnsettledCount?: number
  surfaceSettling?: boolean
  baseMs?: number
  stepMs?: number
  maxMs?: number
}

function nonNegativeOrDefault(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return value > 0 ? value : 0
}

/**
 * Wake gate hold contribution to a new pending run's heldSpread:
 * active only when another enabled automation is unsettled or the runner/surface is
 * still in its settling window. `min(maxMs, baseMs + count * stepMs)`.
 */
export function computeWakeGateHoldMs(input: WakeGateHoldInput): number {
  if (!input || typeof input !== 'object') return 0
  const countRaw = input.otherUnsettledCount
  const count = typeof countRaw === 'number' && Number.isFinite(countRaw) && countRaw > 0 ? Math.floor(countRaw) : 0
  const settling = input.surfaceSettling === true
  if (count === 0 && !settling) return 0
  const base = nonNegativeOrDefault(input.baseMs, DEFAULT_WAKE_GATE_BASE_MS)
  const step = nonNegativeOrDefault(input.stepMs, DEFAULT_WAKE_GATE_STEP_MS)
  const max = nonNegativeOrDefault(input.maxMs, DEFAULT_MAX_WAKE_GATE_MS)
  const raw = base + count * step
  if (!Number.isFinite(raw)) return max
  return Math.min(max, raw)
}

// ---------------------------------------------------------------------------
// Fingerprint comparison
// ---------------------------------------------------------------------------

function normalizeFingerprint(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** null/undefined/'' are equivalent "no fingerprint"; any other difference is a change. */
export function scheduleFingerprintChanged(prev: unknown, next: unknown): boolean {
  return normalizeFingerprint(prev) !== normalizeFingerprint(next)
}

// ---------------------------------------------------------------------------
// repeatSkip folding pure planning
// ---------------------------------------------------------------------------

export interface RepeatSkipFoldState {
  foldId?: number | null
  reasonKey: string
  firstOccurrenceMs: number
  lastOccurrenceMs: number
  occurrenceCount: number
  eventKeys: string[]
}

export interface PlanRepeatSkipFoldInput {
  current: RepeatSkipFoldState | null | undefined
  reasonKey: string
  scheduledForMs: number
  maxEventKeys?: number
}

export interface RepeatSkipFoldPlan {
  fold: RepeatSkipFoldState
  /** true when a brand-new fold row must be opened. */
  openedNew: boolean
  /** true when the previous open fold (different reason) is sealed by this call. */
  closedPrevious: boolean
  /** eventKey derived from scheduledForMs. */
  appendedEventKey: string
}

export function appendRepeatSkipEventKey(
  keys: readonly string[] | null | undefined,
  eventKey: string,
  maxKeys: number = REPEAT_SKIP_EVENT_KEYS_LIMIT
): string[] {
  const limit = typeof maxKeys === 'number' && Number.isFinite(maxKeys) && maxKeys > 0 ? Math.floor(maxKeys) : REPEAT_SKIP_EVENT_KEYS_LIMIT
  const next = Array.isArray(keys) ? keys.map(key => String(key)) : []
  next.push(String(eventKey))
  return next.length > limit ? next.slice(next.length - limit) : next
}

/**
 * Plan the fold mutation for one skipped occurrence:
 * - same open fold (same reasonKey) -> accumulate count, advance lastOccurrenceMs,
 *   append eventKey and keep only the last 50 keys;
 * - no open fold -> open new fold with count=1;
 * - different reasonKey -> seal old fold and open a new one.
 * A successful run / explicit close is modeled by passing `current: null` next time.
 */
export function planRepeatSkipFold(input: PlanRepeatSkipFoldInput): RepeatSkipFoldPlan {
  const reasonKey = input && typeof input.reasonKey === 'string' ? input.reasonKey.trim() : ''
  const scheduledForMs = input && typeof input.scheduledForMs === 'number' ? input.scheduledForMs : Number.NaN
  const eventKey = String(scheduledForMs)
  const maxEventKeys =
    typeof input?.maxEventKeys === 'number' && Number.isFinite(input.maxEventKeys) && input.maxEventKeys > 0
      ? Math.floor(input.maxEventKeys)
      : REPEAT_SKIP_EVENT_KEYS_LIMIT
  const current = input?.current
  const currentValid = !!current && typeof current === 'object' && typeof current.reasonKey === 'string'
  const currentReason = currentValid ? current!.reasonKey.trim() : ''

  if (currentValid && currentReason === reasonKey) {
    const prevCount = typeof current!.occurrenceCount === 'number' && Number.isFinite(current!.occurrenceCount) ? current!.occurrenceCount : 0
    const prevLast = typeof current!.lastOccurrenceMs === 'number' && Number.isFinite(current!.lastOccurrenceMs) ? current!.lastOccurrenceMs : scheduledForMs
    const lastOccurrenceMs = Number.isFinite(scheduledForMs) ? Math.max(prevLast, scheduledForMs) : prevLast
    const firstOccurrenceMs =
      typeof current!.firstOccurrenceMs === 'number' && Number.isFinite(current!.firstOccurrenceMs)
        ? current!.firstOccurrenceMs
        : scheduledForMs
    return {
      fold: {
        foldId: current!.foldId ?? null,
        reasonKey,
        firstOccurrenceMs,
        lastOccurrenceMs,
        occurrenceCount: prevCount + 1,
        eventKeys: appendRepeatSkipEventKey(current!.eventKeys, eventKey, maxEventKeys),
      },
      openedNew: false,
      closedPrevious: false,
      appendedEventKey: eventKey,
    }
  }

  return {
    fold: {
      foldId: null,
      reasonKey,
      firstOccurrenceMs: scheduledForMs,
      lastOccurrenceMs: scheduledForMs,
      occurrenceCount: 1,
      eventKeys: [eventKey],
    },
    openedNew: true,
    closedPrevious: currentValid,
    appendedEventKey: eventKey,
  }
}