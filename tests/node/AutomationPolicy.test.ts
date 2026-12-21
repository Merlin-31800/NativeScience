import { describe, expect, it } from 'vitest'
import {
  AUTOMATION_SKIP_REASONS,
  CANONICAL_AUTOMATION_RUN_STATUSES,
  DEFAULT_MAX_WAKE_GATE_MS,
  DEFAULT_MISSED_GRACE_MINUTES,
  DEFAULT_MISSED_RUN_POLICY,
  DEFAULT_WAKE_GATE_BASE_MS,
  DEFAULT_WAKE_GATE_STEP_MS,
  LEGACY_AUTOMATION_RUN_STATUSES,
  MAX_START_ATTEMPTS,
  MISSED_GRACE_SLACK_MS,
  REPEAT_SKIP_EVENT_KEYS_LIMIT,
  RETRY_LADDER_MS,
  appendRepeatSkipEventKey,
  canonicalizeAutomationRunStatus,
  classifyStartFailure,
  computeRetryDueMs,
  computeWakeGateHoldMs,
  decidePendingReconcile,
  isCanonicalAutomationRunStatus,
  isLegacyAutomationRunStatus,
  isMissedBeyondGrace,
  isValidMissedGraceMinutes,
  isValidMissedRunPolicy,
  planRepeatSkipFold,
  resolveMissedGraceMinutes,
  scheduleFingerprintChanged,
  type PendingReconcileInput,
  type RepeatSkipFoldState,
} from '../../src/shared/automationPolicy'
import {
  automationRunStatusKey,
  automationRunStatusKeyCanonical,
  canonicalizeAutomationRunStatusRecord,
  normalizeAutomationRunRecords,
  normalizeAutomationRunRecordsCanonical,
  normalizeAutomationRunStatus,
} from '../../src/shared/catsAutomation'

const MINUTE = 60_000
const S = Date.UTC(2026, 0, 1, 3, 0, 0) // daily 03:00 occurrence

function reconcileInput(overrides: Partial<PendingReconcileInput> = {}): PendingReconcileInput {
  return {
    runStatus: 'pending',
    automationPresent: true,
    automationEnabled: true,
    isOnce: false,
    scheduledForMs: S,
    nowMs: S + 1_000,
    graceMinutes: DEFAULT_MISSED_GRACE_MINUTES,
    nextRunAtMs: S + 86_400_000,
    latestOccurrenceMs: S,
    heldSpreadMs: 0,
    retryDueMs: null,
    ...overrides,
  }
}

describe('AutomationPolicy pure module (P0B §4.2 / §5.2 B/C/D/H/J/F)', () => {
  describe('constants are pinned to the Orca contract', () => {
    it('grace, ladder, wake gate, repeatSkip constants', () => {
      expect(DEFAULT_MISSED_GRACE_MINUTES).toBe(720)
      expect(MISSED_GRACE_SLACK_MS).toBe(120_000)
      expect(DEFAULT_MISSED_RUN_POLICY).toBe('run_once_within_grace')
      expect([...RETRY_LADDER_MS]).toEqual([120_000, 300_000, 900_000, 1_800_000])
      expect(MAX_START_ATTEMPTS).toBe(5)
      expect(DEFAULT_WAKE_GATE_BASE_MS).toBe(5_000)
      expect(DEFAULT_WAKE_GATE_STEP_MS).toBe(5_000)
      expect(DEFAULT_MAX_WAKE_GATE_MS).toBe(120_000)
      expect(REPEAT_SKIP_EVENT_KEYS_LIMIT).toBe(50)
      expect(CANONICAL_AUTOMATION_RUN_STATUSES).toHaveLength(9)
      expect(LEGACY_AUTOMATION_RUN_STATUSES).toHaveLength(6)
      expect(AUTOMATION_SKIP_REASONS.missedGraceWindow).toBe('missedGraceWindow')
      expect(AUTOMATION_SKIP_REASONS.earlierRunQueued).toBe('earlierRunQueued')
      expect(AUTOMATION_SKIP_REASONS.strandedOnRestart).toBe('strandedOnRestart')
      expect(AUTOMATION_SKIP_REASONS.runCancelled).toBe('runCancelled')
    })
  })

  describe('B1-B5: grace / slack boundaries (isMissedBeyondGrace)', () => {
    const graceHours = DEFAULT_MISSED_GRACE_MINUTES * MINUTE

    const graceCases: Array<[string, { scheduledForMs: number; nowMs: number; graceMinutes: number }, boolean]> = [
      ['B1 lateness 0', { scheduledForMs: S, nowMs: S, graceMinutes: 720 }, false],
      ['within grace mid-window', { scheduledForMs: S, nowMs: S + 6 * 3600_000, graceMinutes: 720 }, false],
      ['B2 exactly grace (720m)', { scheduledForMs: S, nowMs: S + graceHours, graceMinutes: 720 }, false],
      ['B3 exactly grace + slack', { scheduledForMs: S, nowMs: S + graceHours + MISSED_GRACE_SLACK_MS, graceMinutes: 720 }, false],
      ['B4 grace + slack + 1ms', { scheduledForMs: S, nowMs: S + graceHours + MISSED_GRACE_SLACK_MS + 1, graceMinutes: 720 }, true],
      ['grace + slack - 1ms', { scheduledForMs: S, nowMs: S + graceHours + MISSED_GRACE_SLACK_MS - 1, graceMinutes: 720 }, false],
      ['custom grace=60 exact', { scheduledForMs: S, nowMs: S + 60 * MINUTE + MISSED_GRACE_SLACK_MS, graceMinutes: 60 }, false],
      ['custom grace=60 +1ms', { scheduledForMs: S, nowMs: S + 60 * MINUTE + MISSED_GRACE_SLACK_MS + 1, graceMinutes: 60 }, true],
      ['grace=1 exact', { scheduledForMs: S, nowMs: S + MINUTE + MISSED_GRACE_SLACK_MS, graceMinutes: 1 }, false],
      ['grace=1 +1ms', { scheduledForMs: S, nowMs: S + MINUTE + MISSED_GRACE_SLACK_MS + 1, graceMinutes: 1 }, true],
      ['invalid grace=0 falls back to 720', { scheduledForMs: S, nowMs: S + graceHours + MISSED_GRACE_SLACK_MS, graceMinutes: 0 }, false],
      ['invalid grace=0 (+1ms)', { scheduledForMs: S, nowMs: S + graceHours + MISSED_GRACE_SLACK_MS + 1, graceMinutes: 0 }, true],
      ['invalid grace=NaN falls back to 720', { scheduledForMs: S, nowMs: S + graceHours + MISSED_GRACE_SLACK_MS + 1, graceMinutes: Number.NaN }, true],
      ['invalid grace=-5 falls back to 720', { scheduledForMs: S, nowMs: S + graceHours, graceMinutes: -5 }, false],
      ['now before scheduled (clock skew) never missed', { scheduledForMs: S, nowMs: S - 10 * graceHours, graceMinutes: 720 }, false],
      ['NaN scheduled fails closed', { scheduledForMs: Number.NaN, nowMs: S, graceMinutes: 720 }, false],
      ['NaN now fails closed', { scheduledForMs: S, nowMs: Number.NaN, graceMinutes: 720 }, false],
      ['Infinity scheduled fails closed', { scheduledForMs: Number.POSITIVE_INFINITY, nowMs: S, graceMinutes: 720 }, false],
    ]

    it.each(graceCases)('%s', (_label, input, expected) => {
      expect(isMissedBeyondGrace(input)).toBe(expected)
    })

    it('defensive normalizers for policy/grace config fields', () => {
      expect(resolveMissedGraceMinutes(60)).toBe(60)
      expect(resolveMissedGraceMinutes(720)).toBe(720)
      expect(resolveMissedGraceMinutes(0)).toBe(720)
      expect(resolveMissedGraceMinutes(-1)).toBe(720)
      expect(resolveMissedGraceMinutes(Number.NaN)).toBe(720)
      expect(resolveMissedGraceMinutes('60')).toBe(720)
      expect(resolveMissedGraceMinutes(undefined)).toBe(720)

      expect(isValidMissedRunPolicy(undefined)).toBe(true)
      expect(isValidMissedRunPolicy(null)).toBe(true)
      expect(isValidMissedRunPolicy('')).toBe(true)
      expect(isValidMissedRunPolicy('run_once_within_grace')).toBe(true)
      expect(isValidMissedRunPolicy('run_always')).toBe(false)

      expect(isValidMissedGraceMinutes(1)).toBe(true)
      expect(isValidMissedGraceMinutes(720)).toBe(true)
      expect(isValidMissedGraceMinutes(525_600)).toBe(true)
      expect(isValidMissedGraceMinutes(0)).toBe(false)
      expect(isValidMissedGraceMinutes(525_601)).toBe(false)
      expect(isValidMissedGraceMinutes(1.5)).toBe(false)
      expect(isValidMissedGraceMinutes('720')).toBe(false)
      expect(isValidMissedGraceMinutes(Number.NaN)).toBe(false)
      expect(isMissedBeyondGrace(null as never)).toBe(false)
    })
  })

  describe('D-series: classifyStartFailure (network/429/5xx retryable, 4xx not)', () => {
    const cases: Array<[number, boolean]> = [
      [500, true],
      [502, true],
      [503, true],
      [599, true],
      [429, true],
      [0, true],
      [-1, true],
      [Number.NaN, true],
      [Number.POSITIVE_INFINITY, true],
      [400, false],
      [401, false],
      [403, false],
      [404, false],
      [408, false],
      [409, false],
      [422, false],
      [499, false],
      [200, false],
      [204, false],
      [302, false],
    ]
    it.each(cases)('status %s -> retryable=%s', (status, retryable) => {
      expect(classifyStartFailure(status)).toBe(retryable)
    })

    it('non-number inputs are treated as network failures (retryable)', () => {
      expect(classifyStartFailure(undefined as never)).toBe(true)
      expect(classifyStartFailure(null as never)).toBe(true)
      expect(classifyStartFailure('500' as never)).toBe(true)
    })
  })

  describe('D1/D4/D5/D10: computeRetryDueMs ladder', () => {
    it('each attempt uses the fixed ladder over the max timestamp base', () => {
      const base = { createdAtMs: 0, startedAtMs: 10, dispatchedAtMs: 20, launchedAtMs: 30 }
      expect(computeRetryDueMs({ attemptNo: 1, ...base })).toBe(30 + 120_000) // D1
      expect(computeRetryDueMs({ attemptNo: 2, ...base })).toBe(30 + 300_000) // D4
      expect(computeRetryDueMs({ attemptNo: 3, ...base })).toBe(30 + 900_000)
      expect(computeRetryDueMs({ attemptNo: 4, ...base })).toBe(30 + 1_800_000)
    })

    it('D5: attempt 5+ is exhausted -> null (no attempt 6)', () => {
      const base = { createdAtMs: 0, startedAtMs: 10, dispatchedAtMs: 20, launchedAtMs: 30 }
      expect(computeRetryDueMs({ attemptNo: 5, ...base })).toBeNull()
      expect(computeRetryDueMs({ attemptNo: 6, ...base })).toBeNull()
      expect(computeRetryDueMs({ attemptNo: 99, ...base })).toBeNull()
      expect(MAX_START_ATTEMPTS).toBe(5)
    })

    it('D10: base picks the maximum finite timestamp; missing entries are ignored', () => {
      expect(
        computeRetryDueMs({ attemptNo: 1, createdAtMs: 100, startedAtMs: 50, dispatchedAtMs: 200, launchedAtMs: 150 })
      ).toBe(200 + 120_000)
      expect(
        computeRetryDueMs({ attemptNo: 1, createdAtMs: null, startedAtMs: 500, dispatchedAtMs: null, launchedAtMs: undefined })
      ).toBe(500 + 120_000)
      expect(
        computeRetryDueMs({ attemptNo: 2, createdAtMs: Number.POSITIVE_INFINITY, startedAtMs: 10, dispatchedAtMs: Number.NaN, launchedAtMs: null })
      ).toBe(10 + 300_000)
      // All missing -> null so the caller can fall back to nowMs.
      expect(computeRetryDueMs({ attemptNo: 1 })).toBeNull()
      expect(computeRetryDueMs({ attemptNo: 1, createdAtMs: null, startedAtMs: null, dispatchedAtMs: null, launchedAtMs: null })).toBeNull()
      expect(computeRetryDueMs({ attemptNo: 2, createdAtMs: Number.NaN, startedAtMs: Number.POSITIVE_INFINITY })).toBeNull()
    })

    it('invalid attempt numbers return null', () => {
      expect(computeRetryDueMs({ attemptNo: 0, launchedAtMs: 1 })).toBeNull()
      expect(computeRetryDueMs({ attemptNo: -1, launchedAtMs: 1 })).toBeNull()
      expect(computeRetryDueMs({ attemptNo: 1.5, launchedAtMs: 1 })).toBeNull()
      expect(computeRetryDueMs({ attemptNo: Number.NaN, launchedAtMs: 1 })).toBeNull()
      expect(computeRetryDueMs(null as never)).toBeNull()
    })
  })

  describe('C1-C10: decidePendingReconcile four-state matrix (bKC order)', () => {
    const beyondNow = S + DEFAULT_MISSED_GRACE_MINUTES * MINUTE + MISSED_GRACE_SLACK_MS + 1

    const cases: Array<[string, PendingReconcileInput, string]> = [
      // C1: any non-pending status settles first, regardless of other flags.
      [
        'C1 completed -> settled',
        reconcileInput({ runStatus: 'completed', automationPresent: false, automationEnabled: false }),
        'settled',
      ],
      ['C1 failed -> settled', reconcileInput({ runStatus: 'failed' }), 'settled'],
      ['C1 dispatching -> settled', reconcileInput({ runStatus: 'dispatching' }), 'settled'],
      ['C1 dispatched -> settled', reconcileInput({ runStatus: 'dispatched' }), 'settled'],
      ['C1 legacy running -> settled', reconcileInput({ runStatus: 'running' }), 'settled'],
      ['C1 cancelled -> settled', reconcileInput({ runStatus: 'cancelled' }), 'settled'],
      ['C1 bogus -> settled', reconcileInput({ runStatus: 'bogus' }), 'settled'],

      // C2/C3: automation missing or disabled strands.
      ['C2 automation missing -> strand', reconcileInput({ automationPresent: false }), 'strand'],
      ['C3 automation disabled -> strand', reconcileInput({ automationEnabled: false }), 'strand'],

      // C4: once precedes the grace branch.
      [
        'C4 once beyond grace -> launch',
        reconcileInput({ isOnce: true, nowMs: beyondNow, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: 0 }),
        'launch',
      ],
      [
        'C4 once within retry wait -> due',
        reconcileInput({ isOnce: true, nowMs: beyondNow, retryDueMs: beyondNow + 1000 }),
        'due',
      ],
      [
        'C4 once retry due reached -> launch',
        reconcileInput({ isOnce: true, nowMs: beyondNow, retryDueMs: beyondNow }),
        'launch',
      ],
      [
        'C4 once heldSpread not elapsed still launch (bKC step 3)',
        reconcileInput({ isOnce: true, nowMs: S + 1000, heldSpreadMs: 99_000, nextRunAtMs: S, latestOccurrenceMs: S }),
        'launch',
      ],

      // C5: beyond grace strands (non-once).
      [
        'C5 beyond grace -> strand',
        reconcileInput({ nowMs: beyondNow, nextRunAtMs: S, latestOccurrenceMs: S }),
        'strand',
      ],
      [
        'C5 beyond grace beats retry wait -> strand',
        reconcileInput({ nowMs: beyondNow, retryDueMs: beyondNow + 1000 }),
        'strand',
      ],
      [
        'C5 exact grace+slack is still in grace (not strand)',
        reconcileInput({ nowMs: S + 720 * MINUTE + MISSED_GRACE_SLACK_MS, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: 0 }),
        'due',
      ],

      // C6: latest occurrence mismatch strands when nextRunAt <= now.
      [
        'C6 latest mismatch -> strand',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: S + 60_000 }),
        'strand',
      ],
      [
        'C6 latest null (never computed) -> strand',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: null }),
        'strand',
      ],

      // C7: held spread elapsed -> due.
      [
        'C7 scheduled+held <= now -> due',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: 1000 }),
        'due',
      ],
      [
        'C7 held 0 -> due',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: 0 }),
        'due',
      ],
      [
        'C7 negative held treated as 0 -> due',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: -500 }),
        'due',
      ],
      [
        'C7 NaN held treated as 0 -> due',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: Number.NaN }),
        'due',
      ],

      // C8: held spread not elapsed -> launch (bKC).
      [
        'C8 held spread not elapsed -> launch',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: 5000 }),
        'launch',
      ],

      // C9: nextRunAt in the future -> launch.
      [
        'C9 nextRunAt > now -> launch',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S + 5000, latestOccurrenceMs: S + 60_000, heldSpreadMs: 500_000 }),
        'launch',
      ],
      [
        'C9 nextRunAt null -> launch',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: null, latestOccurrenceMs: S + 60_000 }),
        'launch',
      ],
      [
        'C9 nextRunAt NaN -> launch',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: Number.NaN, latestOccurrenceMs: S + 60_000 }),
        'launch',
      ],
      [
        'C9 nextRunAt exactly now counts as <= now and matches -> due',
        reconcileInput({ nowMs: S + 1000, nextRunAtMs: S + 1000, latestOccurrenceMs: S, heldSpreadMs: 0 }),
        'due',
      ],

      // C10: retry wait extension.
      [
        'C10 retry not due -> due',
        reconcileInput({ nowMs: S + 1000, retryDueMs: S + 120_000, nextRunAtMs: S, latestOccurrenceMs: S + 60_000, heldSpreadMs: 0 }),
        'due',
      ],
      [
        'C10 retry due reached (+0) falls through -> due via held branch',
        reconcileInput({ nowMs: S + 1000, retryDueMs: S + 1000, nextRunAtMs: S, latestOccurrenceMs: S, heldSpreadMs: 0 }),
        'due',
      ],
      [
        'C10 retry due reached (+0) with future nextRunAt -> launch',
        reconcileInput({ nowMs: S + 1000, retryDueMs: S + 1000, nextRunAtMs: null, heldSpreadMs: 500_000 }),
        'launch',
      ],
      [
        'C10 retryDue 1ms before now -> due; 1ms after now -> due both directions distinguished only via nextRunAt',
        reconcileInput({ nowMs: S + 1000, retryDueMs: S + 1001, nextRunAtMs: S + 86_400_000 }),
        'due',
      ],
    ]

    it.each(cases)('%s', (_label, input, expected) => {
      expect(decidePendingReconcile(input)).toBe(expected)
    })

    it('null input defensively strands instead of throwing', () => {
      expect(decidePendingReconcile(null as never)).toBe('strand')
    })
  })

  describe('H-series: computeWakeGateHoldMs', () => {
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ otherUnsettledCount: 0, surfaceSettling: false }, 0], // H6 no gate
      [{ otherUnsettledCount: 0, surfaceSettling: true }, 5_000], // H5 settling window once
      [{ otherUnsettledCount: 1, surfaceSettling: false }, 10_000], // H2 base + 1*step
      [{ otherUnsettledCount: 1, surfaceSettling: true }, 10_000],
      [{ otherUnsettledCount: 2 }, 15_000],
      [{ otherUnsettledCount: 3 }, 20_000],
      [{ otherUnsettledCount: 23 }, 120_000], // exact cap
      [{ otherUnsettledCount: 24 }, 120_000], // capped
      [{ otherUnsettledCount: 100 }, 120_000],
      [{ otherUnsettledCount: 2.9 }, 15_000], // floor
      [{ otherUnsettledCount: -3 }, 0],
      [{ otherUnsettledCount: -3, surfaceSettling: true }, 5_000],
      [{ otherUnsettledCount: 2, baseMs: 1_000, stepMs: 2_000, maxMs: 5_000 }, 5_000],
      [{ otherUnsettledCount: 1, baseMs: 1_000, stepMs: 2_000, maxMs: 5_000 }, 3_000],
      [{ otherUnsettledCount: 2, baseMs: 0, stepMs: 1_000, maxMs: 5_000 }, 2_000],
      [{ otherUnsettledCount: 2, baseMs: Number.NaN, stepMs: Number.NaN, maxMs: Number.NaN }, 15_000], // defaults
      [{ otherUnsettledCount: 0, surfaceSettling: true, baseMs: -100 }, 0], // negative base clamped to 0
      [{ otherUnsettledCount: 1, maxMs: 2_000 }, 2_000], // max below base
      [{ otherUnsettledCount: 0, surfaceSettling: true, maxMs: 0 }, 0],
    ]
    it.each(cases)('wake gate %j -> %s ms', (input, expected) => {
      expect(computeWakeGateHoldMs(input as never)).toBe(expected)
    })

    it('null input -> 0', () => {
      expect(computeWakeGateHoldMs(null as never)).toBe(0)
    })
  })

  describe('J1: canonicalizeAutomationRunStatus (legacy 6 + canonical 9 + invalid)', () => {
    const cases: Array<[unknown, unknown, unknown, { status: string; errorCode: string | null; skipReason: string | null; legacy: boolean; invalid: boolean }]> = [
      ['running', undefined, undefined, { status: 'dispatching', errorCode: null, skipReason: null, legacy: true, invalid: false }],
      ['completed', undefined, undefined, { status: 'completed', errorCode: null, skipReason: null, legacy: false, invalid: false }],
      ['failed', 'upstream_500', undefined, { status: 'dispatch_failed', errorCode: 'upstream_500', skipReason: null, legacy: true, invalid: false }],
      ['timeout', undefined, undefined, { status: 'dispatch_failed', errorCode: 'run_timeout', skipReason: null, legacy: true, invalid: false }],
      ['timeout', 'upstream_timeout', undefined, { status: 'dispatch_failed', errorCode: 'upstream_timeout', skipReason: null, legacy: true, invalid: false }],
      ['skipped', undefined, undefined, { status: 'skipped_unavailable', errorCode: null, skipReason: null, legacy: true, invalid: false }],
      ['skipped', undefined, 'botPaused', { status: 'skipped_unavailable', errorCode: null, skipReason: 'botPaused', legacy: true, invalid: false }],
      ['cancelled', undefined, undefined, { status: 'skipped_unavailable', errorCode: null, skipReason: 'runCancelled', legacy: true, invalid: false }],
      ['cancelled', undefined, 'customCancel', { status: 'skipped_unavailable', errorCode: null, skipReason: 'customCancel', legacy: true, invalid: false }],
      ['pending', undefined, undefined, { status: 'pending', errorCode: null, skipReason: null, legacy: false, invalid: false }],
      ['dispatching', undefined, undefined, { status: 'dispatching', errorCode: null, skipReason: null, legacy: false, invalid: false }],
      ['dispatched', undefined, undefined, { status: 'dispatched', errorCode: null, skipReason: null, legacy: false, invalid: false }],
      ['dispatch_failed', 'timeout', undefined, { status: 'dispatch_failed', errorCode: 'timeout', skipReason: null, legacy: false, invalid: false }],
      ['skipped_precheck', undefined, 'needsAuth', { status: 'skipped_precheck', errorCode: null, skipReason: 'needsAuth', legacy: false, invalid: false }],
      ['skipped_missed', undefined, 'missedGraceWindow', { status: 'skipped_missed', errorCode: null, skipReason: 'missedGraceWindow', legacy: false, invalid: false }],
      ['skipped_unavailable', undefined, 'earlierRunQueued', { status: 'skipped_unavailable', errorCode: null, skipReason: 'earlierRunQueued', legacy: false, invalid: false }],
      ['skipped_needs_interactive_auth', undefined, undefined, { status: 'skipped_needs_interactive_auth', errorCode: null, skipReason: null, legacy: false, invalid: false }],
      ['  pending  ', '  E1  ', '  S1  ', { status: 'pending', errorCode: 'E1', skipReason: 'S1', legacy: false, invalid: false }],
      ['bogus', 'e', 's', { status: 'dispatch_failed', errorCode: 'e', skipReason: 's', legacy: false, invalid: true }],
      ['', undefined, undefined, { status: 'dispatch_failed', errorCode: null, skipReason: null, legacy: false, invalid: true }],
      [null, undefined, undefined, { status: 'dispatch_failed', errorCode: null, skipReason: null, legacy: false, invalid: true }],
      [undefined, undefined, undefined, { status: 'dispatch_failed', errorCode: null, skipReason: null, legacy: false, invalid: true }],
      [123, undefined, undefined, { status: 'dispatch_failed', errorCode: null, skipReason: null, legacy: false, invalid: true }],
      ['RUNNING', undefined, undefined, { status: 'dispatch_failed', errorCode: null, skipReason: null, legacy: false, invalid: true }],
      ['pending', '   ', '   ', { status: 'pending', errorCode: null, skipReason: null, legacy: false, invalid: false }],
    ]
    it.each(cases)('raw=%j errorCode=%j skipReason=%j', (raw, errorCode, skipReason, expected) => {
      const result = canonicalizeAutomationRunStatus(raw, errorCode, skipReason)
      expect(result).toEqual(expected)
    })

    it('status guards accept the canonical/legacy vocabularies', () => {
      for (const status of CANONICAL_AUTOMATION_RUN_STATUSES) expect(isCanonicalAutomationRunStatus(status)).toBe(true)
      for (const status of LEGACY_AUTOMATION_RUN_STATUSES) expect(isLegacyAutomationRunStatus(status)).toBe(true)
      expect(isCanonicalAutomationRunStatus('running')).toBe(false)
      expect(isLegacyAutomationRunStatus('pending')).toBe(false)
      expect(isCanonicalAutomationRunStatus(null)).toBe(false)
      expect(isLegacyAutomationRunStatus(42)).toBe(false)
    })
  })

  describe('scheduleFingerprintChanged', () => {
    const cases: Array<[unknown, unknown, boolean]> = [
      ['abc', 'abc', false],
      ['abc', 'def', true],
      [' abc ', 'abc', false],
      [null, undefined, false],
      [null, '', false],
      [undefined, '   ', false],
      [null, 'abc', true],
      ['abc', '', true],
      ['abc', null, true],
      [123, 123, false],
      [123, '123', true],
    ]
    it.each(cases)('prev=%j next=%j -> %s', (prev, next, expected) => {
      expect(scheduleFingerprintChanged(prev, next)).toBe(expected)
    })
  })

  describe('F-series: repeatSkip folding pure planning', () => {
    it('F1: consecutive skips with same reason fold into one counter', () => {
      let current: RepeatSkipFoldState | null = null
      for (let i = 1; i <= 5; i++) {
        const plan = planRepeatSkipFold({ current, reasonKey: 'botPaused', scheduledForMs: S + (i - 1) * 86_400_000 })
        expect(plan.openedNew).toBe(i === 1)
        expect(plan.closedPrevious).toBe(false)
        current = plan.fold
      }
      expect(current).toEqual({
        foldId: null,
        reasonKey: 'botPaused',
        firstOccurrenceMs: S,
        lastOccurrenceMs: S + 4 * 86_400_000,
        occurrenceCount: 5,
        eventKeys: [0, 1, 2, 3, 4].map(i => String(S + i * 86_400_000)),
      })
    })

    it('F2: 60 consecutive skips keep only the last 50 event keys', () => {
      let current: RepeatSkipFoldState | null = null
      for (let i = 1; i <= 60; i++) {
        const plan = planRepeatSkipFold({ current, reasonKey: 'missedGraceWindow', scheduledForMs: S + (i - 1) * MINUTE })
        current = plan.fold
      }
      expect(current!.occurrenceCount).toBe(60)
      expect(current!.eventKeys).toHaveLength(50)
      expect(current!.eventKeys[0]).toBe(String(S + 10 * MINUTE))
      expect(current!.eventKeys[49]).toBe(String(S + 59 * MINUTE))
      expect(current!.firstOccurrenceMs).toBe(S)
      expect(current!.lastOccurrenceMs).toBe(S + 59 * MINUTE)
    })

    it('F3: reason change seals the previous fold and opens a new one', () => {
      let current: RepeatSkipFoldState | null = null
      for (let i = 1; i <= 3; i++) {
        current = planRepeatSkipFold({ current, reasonKey: 'earlierRunQueued', scheduledForMs: S + i * MINUTE }).fold
      }
      expect(current!.foldId).toBeNull()
      const plan = planRepeatSkipFold({ current, reasonKey: 'missedGraceWindow', scheduledForMs: S + 1 * 86_400_000 })
      expect(plan.openedNew).toBe(true)
      expect(plan.closedPrevious).toBe(true)
      expect(plan.fold).toEqual({
        foldId: null,
        reasonKey: 'missedGraceWindow',
        firstOccurrenceMs: S + 86_400_000,
        lastOccurrenceMs: S + 86_400_000,
        occurrenceCount: 1,
        eventKeys: [String(S + 86_400_000)],
      })
    })

    it('F4: after a successful run (current=null) the next skip starts a fresh fold', () => {
      const plan = planRepeatSkipFold({ current: null, reasonKey: 'botPaused', scheduledForMs: S })
      expect(plan.openedNew).toBe(true)
      expect(plan.closedPrevious).toBe(false)
      expect(plan.fold.occurrenceCount).toBe(1)
      expect(plan.fold.eventKeys).toEqual([String(S)])
    })

    it('F5: resuming an existing fold (runtime.repeat_skip_fold_id) preserves foldId and accumulates', () => {
      const existing: RepeatSkipFoldState = {
        foldId: 7,
        reasonKey: 'catPaused',
        firstOccurrenceMs: S - 10 * MINUTE,
        lastOccurrenceMs: S - MINUTE,
        occurrenceCount: 10,
        eventKeys: Array.from({ length: 10 }, (_, i) => String(S - (i + 1) * MINUTE)),
      }
      const plan = planRepeatSkipFold({ current: existing, reasonKey: 'catPaused', scheduledForMs: S })
      expect(plan.openedNew).toBe(false)
      expect(plan.fold.foldId).toBe(7)
      expect(plan.fold.occurrenceCount).toBe(11)
      expect(plan.fold.lastOccurrenceMs).toBe(S)
      expect(plan.fold.firstOccurrenceMs).toBe(S - 10 * MINUTE)
      expect(plan.fold.eventKeys).toHaveLength(11)
      expect(plan.fold.eventKeys[10]).toBe(String(S))
      // Input is not mutated.
      expect(existing.occurrenceCount).toBe(10)
      expect(existing.eventKeys).toHaveLength(10)
    })

    it('custom maxEventKeys, whitespace reason trim, out-of-order occurrence, malformed current', () => {
      const plan = planRepeatSkipFold({
        current: { foldId: 1, reasonKey: ' botPaused ', firstOccurrenceMs: S, lastOccurrenceMs: S + 10 * MINUTE, occurrenceCount: 2, eventKeys: ['a', 'b'] },
        reasonKey: 'botPaused',
        scheduledForMs: S + 5 * MINUTE,
        maxEventKeys: 3,
      })
      expect(plan.openedNew).toBe(false)
      expect(plan.fold.reasonKey).toBe('botPaused')
      // lastOccurrenceMs stays monotonic (max) even for an out-of-order scheduledFor.
      expect(plan.fold.lastOccurrenceMs).toBe(S + 10 * MINUTE)
      expect(plan.fold.eventKeys).toEqual(['a', 'b', String(S + 5 * MINUTE)])
      expect(plan.appendedEventKey).toBe(String(S + 5 * MINUTE))

      const reset = planRepeatSkipFold({ current: 'junk' as never, reasonKey: 'botPaused', scheduledForMs: S })
      expect(reset.openedNew).toBe(true)
      expect(reset.closedPrevious).toBe(false)
      expect(reset.fold.occurrenceCount).toBe(1)
    })

    it('appendRepeatSkipEventKey is pure and caps to the newest keys', () => {
      const source = ['1', '2']
      const appended = appendRepeatSkipEventKey(source, '3', 2)
      expect(appended).toEqual(['2', '3'])
      expect(source).toEqual(['1', '2'])
      expect(appendRepeatSkipEventKey(null, 'x')).toEqual(['x'])
      expect(appendRepeatSkipEventKey(undefined, 'x')).toEqual(['x'])
      expect(appendRepeatSkipEventKey([], 'x', 0)).toEqual(['x'])
      expect(appendRepeatSkipEventKey([], 'x', Number.NaN)).toEqual(['x'])
      const many = appendRepeatSkipEventKey(['k'], 'last', 50)
      expect(many).toHaveLength(2)
    })
  })

  describe('catsAutomation append-only compatibility (old exports + canonical normalization)', () => {
    it('legacy status i18n keys are unchanged; canonical statuses get stable new keys', () => {
      const legacy: Array<[string, string]> = [
        ['running', 'Running'],
        ['completed', 'Completed'],
        ['failed', 'Failed'],
        ['timeout', 'Timeout'],
        ['skipped', 'Skipped'],
        ['cancelled', 'Cancelled'],
        ['bogus', 'Unknown'],
      ]
      for (const [status, key] of legacy) {
        expect(automationRunStatusKey(status), status).toBe(key)
      }
      const canonical: Array<[string, string]> = [
        ['pending', 'Pending'],
        ['dispatching', 'Dispatching'],
        ['dispatched', 'Dispatched'],
        ['completed', 'Completed'],
        ['dispatch_failed', 'DispatchFailed'],
        ['skipped_precheck', 'SkippedPrecheck'],
        ['skipped_missed', 'SkippedMissed'],
        ['skipped_unavailable', 'SkippedUnavailable'],
        ['skipped_needs_interactive_auth', 'SkippedNeedsInteractiveAuth'],
      ]
      for (const [status, key] of canonical) {
        expect(automationRunStatusKey(status), status).toBe(key)
      }
    })

    it('canonical key helper normalizes legacy aliases first', () => {
      expect(automationRunStatusKeyCanonical('running')).toBe('Dispatching')
      expect(automationRunStatusKeyCanonical('failed')).toBe('DispatchFailed')
      expect(automationRunStatusKeyCanonical('timeout')).toBe('DispatchFailed')
      expect(automationRunStatusKeyCanonical('skipped')).toBe('SkippedUnavailable')
      expect(automationRunStatusKeyCanonical('cancelled')).toBe('SkippedUnavailable')
      expect(automationRunStatusKeyCanonical('pending')).toBe('Pending')
      expect(automationRunStatusKeyCanonical('bogus')).toBe('DispatchFailed')
      expect(automationRunStatusKeyCanonical(null)).toBe('DispatchFailed')
      expect(normalizeAutomationRunStatus('timeout')).toBe('dispatch_failed')
      expect(normalizeAutomationRunStatus('cancelled')).toBe('skipped_unavailable')
      expect(normalizeAutomationRunStatus('running')).toBe('dispatching')
      expect(normalizeAutomationRunStatus('bogus')).toBe('dispatch_failed')
      const full = canonicalizeAutomationRunStatusRecord('timeout')
      expect(full).toMatchObject({ status: 'dispatch_failed', errorCode: 'run_timeout', legacy: true, invalid: false })
    })

    it('legacy normalizeAutomationRunRecords behavior is preserved while new statuses pass through', () => {
      const legacyNormalized = normalizeAutomationRunRecords([
        { runId: '  arun_x  ', status: 'bogus', triggerKind: 'bogus', startedAtMs: 'bad', errorMessage: '   ' },
        { runId: '' },
        null,
      ])
      expect(legacyNormalized).toHaveLength(1)
      expect(legacyNormalized[0]).toMatchObject({ runId: 'arun_x', status: 'failed', triggerKind: 'schedule', startedAtMs: 0, errorMessage: null })

      const newStatus = normalizeAutomationRunRecords([
        { runId: 'arun_p', status: 'pending', triggerKind: 'schedule', startedAtMs: 100 },
        { runId: 'arun_f', status: 'dispatch_failed', triggerKind: 'schedule', startedAtMs: 200 },
      ])
      expect(newStatus.map(r => r.status)).toEqual(['pending', 'dispatch_failed'])
    })

    it('normalizeAutomationRunRecordsCanonical maps aliases and optional P0B fields defensively', () => {
      expect(normalizeAutomationRunRecordsCanonical(undefined)).toEqual([])
      expect(normalizeAutomationRunRecordsCanonical({ runs: [] })).toEqual([])
      const rows = normalizeAutomationRunRecordsCanonical([
        {
          runId: 'arun_1',
          automationId: 'auto-1',
          catId: 'cat-1',
          triggerKind: 'schedule',
          occurrenceAtMs: S,
          status: 'running',
          httpStatus: null,
          startedAtMs: S,
          attemptNo: 2.9,
          scheduledForMs: S,
          createdAtMs: S - 1000,
          launchedAtMs: S, // eslint-disable-line
          dispatchedAtMs: S + 10,
          retryOfRunId: '  arun_0 ',
          retryableStartFailure: 1,
          idempotencyKey: 'auto:auto-1:1:a2',
          skipReason: '  ',
          errorParams: { retryExhausted: false },
        },
        { runId: 'arun_2', status: 'timeout', startedAtMs: 0, errorCode: '  ' },
        { runId: 'arun_3', status: 'cancelled', startedAtMs: 0 },
        { runId: 'arun_4', status: 'bogus', startedAtMs: 0, retryableStartFailure: false, errorParams: [1, 2] },
        { runId: '  ', status: 'pending' },
        null,
      ])
      expect(rows).toHaveLength(4)
      expect(rows[0]).toMatchObject({
        runId: 'arun_1',
        status: 'dispatching',
        rawStatus: 'running',
        legacyStatusAlias: true,
        invalidStatus: false,
        attemptNo: 2,
        scheduledForMs: S,
        createdAtMs: S - 1000,
        dispatchedAtMs: S + 10,
        retryOfRunId: 'arun_0',
        retryableStartFailure: true,
        idempotencyKey: 'auto:auto-1:1:a2',
        errorParams: { retryExhausted: false },
      })
      expect(rows[1]).toMatchObject({
        status: 'dispatch_failed',
        errorCode: 'run_timeout',
        legacyStatusAlias: true,
        invalidStatus: false,
      })
      expect(rows[2]).toMatchObject({
        status: 'skipped_unavailable',
        skipReason: 'runCancelled',
        legacyStatusAlias: true,
      })
      expect(rows[3]).toMatchObject({
        status: 'dispatch_failed',
        legacyStatusAlias: false,
        invalidStatus: true,
        retryableStartFailure: false,
      })
      expect(rows[3].errorParams).toBeUndefined()
    })
  })
})