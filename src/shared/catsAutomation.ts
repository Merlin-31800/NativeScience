import {
  canonicalizeAutomationRunStatus,
  type CanonicalAutomationRunStatus,
  type CanonicalRunStatusResult,
} from './automationPolicy'

/**
 * D1: renderer-visible, strictly read-only types and pure presentation helpers for the
 * host `automation_runs` ledger (C3, `CatsHostMetaStore.listAutomationRuns`).
 *
 * Field names mirror `CatsAutomationRunRecord` in
 * `src/main/cats/CatsAutomationRunner.ts` 1:1 so the IPC payload needs no remapping.
 * Nothing in this module performs any write, retry or delete.
 *
 * P0B Phase 3 extension (append-only): canonical Orca status union + legacy alias
 * normalization + optional attempt/skip fields. Legacy 6-value exports keep working.
 */

/** Pre-P0B legacy status strings still present in old `automation_runs` rows. */
export type CatsAutomationLegacyRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'skipped'
  | 'cancelled'

/** P0B canonical status union (Orca-aligned). */
export type CatsAutomationCanonicalRunStatus = CanonicalAutomationRunStatus

export type CatsAutomationRunStatus = CatsAutomationLegacyRunStatus | CatsAutomationCanonicalRunStatus

export type CatsAutomationRunTriggerKind = 'schedule' | 'event' | 'manual'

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
  // P0B Phase 3 optional columns (present on rows read after the host_meta v2 migration).
  attemptNo?: number
  scheduledForMs?: number | null
  createdAtMs?: number | null
  launchedAtMs?: number | null
  dispatchedAtMs?: number | null
  retryOfRunId?: string | null
  retryableStartFailure?: boolean
  idempotencyKey?: string | null
  skipReason?: string | null
  errorParams?: Record<string, unknown> | null
}

export interface CatsAutomationRunFilter {
  catId?: string
  automationId?: string
  limit?: number
}

/** `cats-automation:list-runs` is read-only: the only method exposed on the bridge. */
export interface CatsAutomationBridgeApi {
  listRuns: (filter?: CatsAutomationRunFilter) => Promise<CatsAutomationRunRecord[]>
}

/** Hard upper bound enforced by the IPC boundary and the C3 store (`MAX_AUTOMATION_RUN_LIMIT`). */
export const CATS_AUTOMATION_RUN_MAX_LIMIT = 100
/** Default page size used by the read-only history view (matches the C3 store default). */
export const CATS_AUTOMATION_RUN_HISTORY_LIMIT = 20
/** Max characters rendered for an error message before truncating with `…`. */
export const CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX = 160

export type CatsAutomationRunStatusKey =
  | 'Running'
  | 'Completed'
  | 'Failed'
  | 'Timeout'
  | 'Skipped'
  | 'Cancelled'
  | 'Pending'
  | 'Dispatching'
  | 'Dispatched'
  | 'DispatchFailed'
  | 'SkippedPrecheck'
  | 'SkippedMissed'
  | 'SkippedUnavailable'
  | 'SkippedNeedsInteractiveAuth'
  | 'Unknown'

export type CatsAutomationRunTriggerKey = 'Schedule' | 'Event' | 'Manual' | 'Unknown'

const RUN_STATUS_KEYS: Record<CatsAutomationRunStatus, CatsAutomationRunStatusKey> = {
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  timeout: 'Timeout',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
  pending: 'Pending',
  dispatching: 'Dispatching',
  dispatched: 'Dispatched',
  dispatch_failed: 'DispatchFailed',
  skipped_precheck: 'SkippedPrecheck',
  skipped_missed: 'SkippedMissed',
  skipped_unavailable: 'SkippedUnavailable',
  skipped_needs_interactive_auth: 'SkippedNeedsInteractiveAuth',
}

const RUN_TRIGGER_KEYS: Record<CatsAutomationRunTriggerKind, CatsAutomationRunTriggerKey> = {
  schedule: 'Schedule',
  event: 'Event',
  manual: 'Manual',
}

const VALID_STATUSES = new Set<string>([
  'running',
  'completed',
  'failed',
  'timeout',
  'skipped',
  'cancelled',
  'pending',
  'dispatching',
  'dispatched',
  'dispatch_failed',
  'skipped_precheck',
  'skipped_missed',
  'skipped_unavailable',
  'skipped_needs_interactive_auth',
])
const VALID_TRIGGER_KINDS = new Set<string>(['schedule', 'event', 'manual'])

/**
 * Stable renderer i18n keys (see `src/renderer/src/i18n/cats.ts`); this shared module stays
 * free of React/i18n imports. Unknown values map to the `Unknown` key.
 */
export function automationRunStatusKey(status: string): CatsAutomationRunStatusKey {
  return RUN_STATUS_KEYS[status as CatsAutomationRunStatus] ?? 'Unknown'
}

export function automationRunTriggerKey(triggerKind: string): CatsAutomationRunTriggerKey {
  return RUN_TRIGGER_KEYS[triggerKind as CatsAutomationRunTriggerKind] ?? 'Unknown'
}

/**
 * Compatibility aliases retained for existing callers/tests. They now return stable i18n
 * keys instead of hardcoded Chinese labels (translate with `useCatsText()`/`t(key)` in UI).
 */
export function automationRunStatusLabel(status: string): string {
  return automationRunStatusKey(status)
}

export function automationRunTriggerLabel(triggerKind: string): string {
  return automationRunTriggerKey(triggerKind)
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function trimmedText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function nullableTrimmedText(value: unknown): string | null {
  const text = trimmedText(value)
  return text.length > 0 ? text : null
}

/**
 * Defensive renderer-side normalization of whatever the preload bridge returned
 * (untrusted shape): drops non-arrays and entries without a runId, coerces fields, and
 * falls back invalid enums the same way the C3 store row mapper does.
 */
export function normalizeAutomationRunRecords(raw: unknown): CatsAutomationRunRecord[] {
  if (!Array.isArray(raw)) return []
  const out: CatsAutomationRunRecord[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const runId = trimmedText(rec.runId)
    if (!runId) continue
    const rawStatus = typeof rec.status === 'string' ? rec.status : ''
    const status: CatsAutomationRunStatus = VALID_STATUSES.has(rawStatus)
      ? (rawStatus as CatsAutomationRunStatus)
      : 'failed'
    const rawTrigger = typeof rec.triggerKind === 'string' ? rec.triggerKind : ''
    const triggerKind: CatsAutomationRunTriggerKind = VALID_TRIGGER_KINDS.has(rawTrigger)
      ? (rawTrigger as CatsAutomationRunTriggerKind)
      : 'schedule'
    out.push({
      runId,
      automationId: trimmedText(rec.automationId),
      catId: trimmedText(rec.catId),
      triggerKind,
      occurrenceAtMs: finiteNumberOrNull(rec.occurrenceAtMs),
      status,
      httpStatus: finiteNumberOrNull(rec.httpStatus),
      errorCode: nullableTrimmedText(rec.errorCode),
      errorMessage: nullableTrimmedText(rec.errorMessage),
      startedAtMs: finiteNumberOrNull(rec.startedAtMs) ?? 0,
      finishedAtMs: finiteNumberOrNull(rec.finishedAtMs),
      durationMs: finiteNumberOrNull(rec.durationMs),
    })
  }
  return out
}

/** Keep only runs belonging to `catId` (blank catId = no filtering). Never mutates input. */
export function filterAutomationRunsForCat(
  records: readonly CatsAutomationRunRecord[],
  catId: string | null | undefined
): CatsAutomationRunRecord[] {
  const target = typeof catId === 'string' ? catId.trim() : ''
  if (!target) return [...records]
  return records.filter(record => record.catId === target)
}

/** Newest first by `startedAtMs`; ties keep their input order (stable sort). */
export function sortAutomationRunsNewestFirst(
  records: readonly CatsAutomationRunRecord[]
): CatsAutomationRunRecord[] {
  return [...records].sort((a, b) => b.startedAtMs - a.startedAtMs)
}

/** Duration label: `—` when unknown, `N ms` under a second, otherwise `N.N s`. */
export function formatAutomationRunDuration(durationMs: number | null | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '—'
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`
  return `${(durationMs / 1000).toFixed(1)} s`
}

/** UTC `YYYY-MM-DD HH:mm:ss` label for a started-at timestamp; `—` when unknown. */
export function formatAutomationRunTime(startedAtMs: number | null | undefined): string {
  if (typeof startedAtMs !== 'number' || !Number.isFinite(startedAtMs) || startedAtMs <= 0) return '—'
  const date = new Date(startedAtMs)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toISOString().replace('T', ' ').slice(0, 19)
}

/** Clamp an error text to `maxLength` characters (inclusive of the trailing `…`). */
export function truncateAutomationRunError(
  text: string,
  maxLength: number = CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX
): string {
  const value = typeof text === 'string' ? text.trim() : ''
  const max = Number.isFinite(maxLength) ? Math.floor(maxLength) : CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX
  if (max <= 0) return ''
  if (value.length <= max) return value
  if (max === 1) return '…'
  return `${value.slice(0, max - 1)}…`
}

// ---------------------------------------------------------------------------
// P0B Phase 3 append-only additions: canonical status alias normalization.
// Legacy exports above are intentionally unchanged.
// ---------------------------------------------------------------------------

/**
 * Canonicalize any legacy or canonical status string using the shared host policy
 * mapping (never throws; malformed values downgrade to `dispatch_failed`).
 */
export function normalizeAutomationRunStatus(
  raw: unknown,
  errorCode?: unknown,
  skipReason?: unknown
): CatsAutomationCanonicalRunStatus {
  return canonicalizeAutomationRunStatus(raw, errorCode, skipReason).status
}

/** Full canonicalization result (status + errorCode/skipReason defaults + flags). */
export function canonicalizeAutomationRunStatusRecord(
  raw: unknown,
  errorCode?: unknown,
  skipReason?: unknown
): CanonicalRunStatusResult {
  return canonicalizeAutomationRunStatus(raw, errorCode, skipReason)
}

/**
 * Stable i18n key for canonicalized status strings (legacy inputs are normalized
 * first, so `running` -> `Dispatching`, `timeout` -> `DispatchFailed`, ...).
 */
export function automationRunStatusKeyCanonical(raw: unknown): CatsAutomationRunStatusKey {
  const { status } = canonicalizeAutomationRunStatus(raw)
  return RUN_STATUS_KEYS[status] ?? 'Unknown'
}

export interface CatsAutomationCanonicalRunRecord extends Omit<CatsAutomationRunRecord, 'status'> {
  status: CatsAutomationCanonicalRunStatus
  rawStatus: string
  legacyStatusAlias: boolean
  invalidStatus: boolean
}

/**
 * Renderer-side defensive normalization that also accepts legacy aliases and the new
 * P0B optional columns. Kept separate from `normalizeAutomationRunRecords` so existing
 * legacy UI expectations (bogus status -> `failed`) are not broken.
 */
export function normalizeAutomationRunRecordsCanonical(raw: unknown): CatsAutomationCanonicalRunRecord[] {
  if (!Array.isArray(raw)) return []
  const out: CatsAutomationCanonicalRunRecord[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const runId = trimmedText(rec.runId)
    if (!runId) continue
    const rawStatus = typeof rec.status === 'string' ? rec.status : ''
    const canonical = canonicalizeAutomationRunStatus(rawStatus, rec.errorCode, rec.skipReason)
    const rawTrigger = typeof rec.triggerKind === 'string' ? rec.triggerKind : ''
    const triggerKind: CatsAutomationRunTriggerKind = VALID_TRIGGER_KINDS.has(rawTrigger)
      ? (rawTrigger as CatsAutomationRunTriggerKind)
      : 'schedule'
    const attemptRaw = finiteNumberOrNull(rec.attemptNo)
    const retryableRaw = rec.retryableStartFailure
    const errorParamsRaw = rec.errorParams
    const record: CatsAutomationCanonicalRunRecord = {
      runId,
      automationId: trimmedText(rec.automationId),
      catId: trimmedText(rec.catId),
      triggerKind,
      occurrenceAtMs: finiteNumberOrNull(rec.occurrenceAtMs),
      status: canonical.status,
      httpStatus: finiteNumberOrNull(rec.httpStatus),
      errorCode: canonical.errorCode,
      errorMessage: nullableTrimmedText(rec.errorMessage),
      startedAtMs: finiteNumberOrNull(rec.startedAtMs) ?? 0,
      finishedAtMs: finiteNumberOrNull(rec.finishedAtMs),
      durationMs: finiteNumberOrNull(rec.durationMs),
      rawStatus,
      legacyStatusAlias: canonical.legacy,
      invalidStatus: canonical.invalid,
    }
    if (attemptRaw !== null && attemptRaw >= 1) record.attemptNo = Math.floor(attemptRaw)
    const scheduledForMs = finiteNumberOrNull(rec.scheduledForMs)
    if (scheduledForMs !== null) record.scheduledForMs = scheduledForMs
    const createdAtMs = finiteNumberOrNull(rec.createdAtMs)
    if (createdAtMs !== null) record.createdAtMs = createdAtMs
    const launchedAtMs = finiteNumberOrNull(rec.launchedAtMs)
    if (launchedAtMs !== null) record.launchedAtMs = launchedAtMs
    const dispatchedAtMs = finiteNumberOrNull(rec.dispatchedAtMs)
    if (dispatchedAtMs !== null) record.dispatchedAtMs = dispatchedAtMs
    const retryOfRunId = nullableTrimmedText(rec.retryOfRunId)
    if (retryOfRunId !== null) record.retryOfRunId = retryOfRunId
    if (typeof retryableRaw === 'boolean') record.retryableStartFailure = retryableRaw
    else if (typeof retryableRaw === 'number' && Number.isFinite(retryableRaw)) record.retryableStartFailure = retryableRaw !== 0
    const idempotencyKey = nullableTrimmedText(rec.idempotencyKey)
    if (idempotencyKey !== null) record.idempotencyKey = idempotencyKey
    if (canonical.skipReason !== null) record.skipReason = canonical.skipReason
    if (errorParamsRaw && typeof errorParamsRaw === 'object' && !Array.isArray(errorParamsRaw)) {
      record.errorParams = errorParamsRaw as Record<string, unknown>
    }
    out.push(record)
  }
  return out
}