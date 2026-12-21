import { describe, expect, it } from 'vitest'
import { FAIL_STREAK_PAUSE_THRESHOLD } from '../../src/shared/cronLimits'
import {
  advanceCronFailureStreak,
  classifyAutomationFailure,
  computeFailureBackoffMs,
  nextFailureLifecycle,
  resetFailureLifecycle,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_RETRY_MAX_MS,
  INITIAL_FAILURE_LIFECYCLE,
  MAX_FAILURE_BACKOFF_EXPONENT,
  type AutomationFailureLifecycleState,
  type NextFailureLifecycleInput,
} from '../../src/shared/scheduleLifecycle'

const NOW = 1_000_000
const BASE_INPUT: Omit<NextFailureLifecycleInput, 'status'> = {
  nowMs: NOW,
  retryBaseMs: 1_000,
  retryMaxMs: 10_000,
  maxConsecutiveFailures: 5,
}

describe('F04 shared scheduleLifecycle contract', () => {
  describe('classifyAutomationFailure(status)', () => {
    const cases: Array<[string, number, boolean]> = [
      ['status 0 (network/unreachable)', 0, true],
      ['status -1 (transport error)', -1, true],
      ['status -0', -0, true],
      ['status NaN (non-finite)', Number.NaN, true],
      ['status Infinity (non-finite)', Number.POSITIVE_INFINITY, true],
      ['status -Infinity (non-finite)', Number.NEGATIVE_INFINITY, true],
      ['status 429 rate limit', 429, true],
      ['status 500 server error', 500, true],
      ['status 502 bad gateway', 502, true],
      ['status 503 unavailable', 503, true],
      ['status 599 upper 5xx', 599, true],
      ['status 600 >=500 legacy rule', 600, true],
      ['status 400 non-retryable', 400, false],
      ['status 401 non-retryable', 401, false],
      ['status 403 non-retryable', 403, false],
      ['status 404 non-retryable', 404, false],
      ['status 408 explicitly NOT retryable in current contract', 408, false],
      ['status 409 conflict non-retryable', 409, false],
      ['status 418 non-retryable', 418, false],
      ['status 422 non-retryable', 422, false],
      ['status 499 non-retryable', 499, false],
      ['status 200 success-shaped but non-retryable', 200, false],
      ['status 302 non-retryable', 302, false],
      ['status 1 positive small value non-retryable', 1, false],
    ]

    it.each(cases)('%s (value=%s) -> retryable=%s', (_label, status, expected) => {
      expect(classifyAutomationFailure(status)).toBe(expected)
    })
  })

  describe('computeFailureBackoffMs(failureCount, options)', () => {
    it('uses shared defaults 30s base / 15min cap', () => {
      expect(DEFAULT_RETRY_BASE_MS).toBe(30_000)
      expect(DEFAULT_RETRY_MAX_MS).toBe(15 * 60_000)
      expect(MAX_FAILURE_BACKOFF_EXPONENT).toBe(30)
      expect(FAIL_STREAK_PAUSE_THRESHOLD).toBe(5)

      const options = { retryBaseMs: DEFAULT_RETRY_BASE_MS, retryMaxMs: DEFAULT_RETRY_MAX_MS }
      expect(computeFailureBackoffMs(1, options)).toBe(30_000)
      expect(computeFailureBackoffMs(2, options)).toBe(60_000)
      expect(computeFailureBackoffMs(3, options)).toBe(120_000)
      expect(computeFailureBackoffMs(4, options)).toBe(240_000)
      expect(computeFailureBackoffMs(5, options)).toBe(480_000)
      expect(computeFailureBackoffMs(6, options)).toBe(900_000)
      expect(computeFailureBackoffMs(50, options)).toBe(900_000)
    })

    const growthCases: Array<[number, number, number, number]> = [
      [1, 1_000, 10_000, 1_000],
      [2, 1_000, 10_000, 2_000],
      [3, 1_000, 10_000, 4_000],
      [4, 1_000, 10_000, 8_000],
      [5, 1_000, 10_000, 10_000],
      [100, 1_000, 10_000, 10_000],
      [1, 1, 1_000_000_000_000, 1],
      [2, 1, 1_000_000_000_000, 2],
      [10, 1, 1_000_000_000_000, 512],
      [30, 1, 1_000_000_000_000, 536_870_912],
      // Exponent is capped at 30: failure 31 -> 2^30; failure 32/100 stay 2^30.
      [31, 1, 1_000_000_000_000, 1_073_741_824],
      [32, 1, 1_000_000_000_000, 1_073_741_824],
      [100, 1, 1_000_000_000_000, 1_073_741_824],
    ]

    it.each(growthCases)(
      'failureCount=%i base=%i max=%i -> %i',
      (failureCount, retryBaseMs, retryMaxMs, expected) => {
        expect(computeFailureBackoffMs(failureCount, { retryBaseMs, retryMaxMs })).toBe(expected)
      }
    )

    const edgeCases: Array<[string, number, number, number, number]> = [
      ['round half up 1.5 -> 2', 1, 1.5, 100, 2],
      ['round 1.5 doubled -> 3', 2, 1.5, 100, 3],
      ['round 2.5 -> 3', 1, 2.5, 100, 3],
      ['round 10.4 -> 10', 1, 10.4, 100, 10],
      ['round 10.5 -> 11', 1, 10.5, 100, 11],
      ['round 10.6 -> 11', 1, 10.6, 100, 11],
      ['base 0 clamps minimum to 1ms', 1, 0, 100, 1],
      ['negative base clamps minimum to 1ms', 1, -100, 100, 1],
      ['tiny base 0.4 rounds to 0 then min 1ms', 1, 0.4, 100, 1],
      ['tiny base 0.6 rounds to 1ms', 1, 0.6, 100, 1],
      // Legacy expression applies Math.min(max, Math.max(1, ...)); a max below 1 still wins.
      ['legacy max=0 wins over min 1ms', 1, 5, 0, 0],
    ]

    it.each(edgeCases)('%s', (_label, failureCount, retryBaseMs, retryMaxMs, expected) => {
      expect(computeFailureBackoffMs(failureCount, { retryBaseMs, retryMaxMs })).toBe(expected)
    })

    it('preserves legacy NaN propagation (no hidden clamp)', () => {
      expect(computeFailureBackoffMs(1, { retryBaseMs: Number.NaN, retryMaxMs: 10_000 })).toBeNaN()
      expect(computeFailureBackoffMs(1, { retryBaseMs: 1_000, retryMaxMs: Number.NaN })).toBeNaN()
    })
  })

  describe('nextFailureLifecycle(state, input)', () => {
    const nonRetryableStatuses = [400, 401, 403, 404, 408, 409, 499]
    it.each(nonRetryableStatuses)(
      'status %i returns unchanged state and counted=false',
      (status) => {
        const state: AutomationFailureLifecycleState = Object.freeze({
          failureCount: 3,
          pausedUntilMs: NOW + 777,
          failurePaused: true,
        })
        const input = Object.freeze({ ...BASE_INPUT, status })
        const result = nextFailureLifecycle(state, input)
        expect(result).toEqual({
          counted: false,
          backoffMs: null,
          failureCount: 3,
          pausedUntilMs: NOW + 777,
          failurePaused: true,
        })
        expect(result).not.toBe(state)
        expect(state).toEqual({
          failureCount: 3,
          pausedUntilMs: NOW + 777,
          failurePaused: true,
        })
      }
    )

    const retryableStatuses = [0, -1, 429, 500, 502, 503, 599, Number.NaN, Number.POSITIVE_INFINITY]
    it.each(retryableStatuses)(
      'status %s increments failure and computes backoff',
      (status) => {
        const state: AutomationFailureLifecycleState = Object.freeze({
          failureCount: 0,
          pausedUntilMs: null,
          failurePaused: false,
        })
        const result = nextFailureLifecycle(Object.freeze(state), {
          ...BASE_INPUT,
          status,
        })
        expect(result).toEqual({
          counted: true,
          backoffMs: 1_000,
          failureCount: 1,
          pausedUntilMs: NOW + 1_000,
          failurePaused: false,
        })
        expect(result).not.toBe(state)
        expect(state).toEqual({ failureCount: 0, pausedUntilMs: null, failurePaused: false })
      }
    )

    it('walks failureCount 0->1..6 with exponential backoff and pauses at threshold 5', () => {
      let state: AutomationFailureLifecycleState = {
        failureCount: 0,
        pausedUntilMs: null,
        failurePaused: false,
      }
      for (let failure = 1; failure <= 6; failure += 1) {
        const nowMs = NOW + failure * 100_000
        const before = { ...state }
        const result = nextFailureLifecycle(Object.freeze(state), {
          ...BASE_INPUT,
          status: 503,
          nowMs,
        })
        const expectedBackoff = computeFailureBackoffMs(failure, BASE_INPUT)
        expect(result).toEqual({
          counted: true,
          backoffMs: expectedBackoff,
          failureCount: failure,
          pausedUntilMs: nowMs + expectedBackoff,
          failurePaused: failure >= BASE_INPUT.maxConsecutiveFailures!,
        })
        // Input state is never mutated.
        expect(state).toEqual(before)
        state = result
      }
      expect(state.failureCount).toBe(6)
      expect(state.failurePaused).toBe(true)
    })

    it('defaults maxConsecutiveFailures to cronLimits FAIL_STREAK_PAUSE_THRESHOLD', () => {
      const below: AutomationFailureLifecycleState = {
        failureCount: FAIL_STREAK_PAUSE_THRESHOLD - 2,
        pausedUntilMs: null,
        failurePaused: false,
      }
      const inputWithoutThreshold: NextFailureLifecycleInput = {
        status: 429,
        nowMs: NOW,
        retryBaseMs: 1_000,
        retryMaxMs: 10_000,
      }
      const first = nextFailureLifecycle(below, inputWithoutThreshold)
      expect(first.failureCount).toBe(FAIL_STREAK_PAUSE_THRESHOLD - 1)
      expect(first.failurePaused).toBe(false)

      const second = nextFailureLifecycle(first, inputWithoutThreshold)
      expect(second.failureCount).toBe(FAIL_STREAK_PAUSE_THRESHOLD)
      expect(second.failurePaused).toBe(true)
    })

    const thresholdCases: Array<[number, number, boolean]> = [
      [0, 1, true],
      [0, 2, false],
      [1, 2, true],
      [3, 5, false],
      [4, 5, true],
      [5, 5, true],
      [10, 5, true],
    ]
    it.each(thresholdCases)(
      'initial count %i with threshold %i -> failurePaused=%s',
      (initialCount, threshold, expectedPaused) => {
        const result = nextFailureLifecycle(
          { failureCount: initialCount, pausedUntilMs: null, failurePaused: false },
          { ...BASE_INPUT, status: 500, maxConsecutiveFailures: threshold }
        )
        expect(result.failureCount).toBe(initialCount + 1)
        expect(result.failurePaused).toBe(expectedPaused)
      }
    )

    it('keeps an already-true failurePaused flag (no silent unpause on failure)', () => {
      const result = nextFailureLifecycle(
        { failureCount: 1, pausedUntilMs: 555, failurePaused: true },
        { ...BASE_INPUT, status: 500 }
      )
      expect(result).toEqual({
        counted: true,
        backoffMs: 2_000,
        failureCount: 2,
        pausedUntilMs: NOW + 2_000,
        failurePaused: true,
      })
    })

    it('resetFailureLifecycle restores the clean recovery state without mutating initial constant', () => {
      const cleared = resetFailureLifecycle()
      expect(cleared).toEqual({ failureCount: 0, pausedUntilMs: null, failurePaused: false })
      expect(cleared).not.toBe(INITIAL_FAILURE_LIFECYCLE)
      expect(INITIAL_FAILURE_LIFECYCLE).toEqual({
        failureCount: 0,
        pausedUntilMs: null,
        failurePaused: false,
      })
      expect(Object.isFrozen(INITIAL_FAILURE_LIFECYCLE)).toBe(true)
      // Simulated recovery after threshold pause: a fresh clean state can be reused safely.
      const paused = nextFailureLifecycle(
        { failureCount: 4, pausedUntilMs: null, failurePaused: false },
        { ...BASE_INPUT, status: 503 }
      )
      expect(paused.failurePaused).toBe(true)
      const recovered = { ...resetFailureLifecycle() }
      expect(recovered).toEqual({ failureCount: 0, pausedUntilMs: null, failurePaused: false })
    })
  })

  describe('advanceCronFailureStreak(previousFailStreak, ok) — native cron phase 2', () => {
    const cases: Array<[string, number | undefined, boolean, number, boolean]> = [
      ['undefined + failure -> 1, below threshold', undefined, false, 1, false],
      ['0 + failure -> 1, below threshold', 0, false, 1, false],
      ['3 + failure -> 4, below threshold', 3, false, 4, false],
      ['4 + failure -> 5, reaches threshold', 4, false, 5, true],
      ['5 + failure -> 6, still above threshold', 5, false, 6, true],
      ['10 + failure -> 11, still above threshold', 10, false, 11, true],
      ['undefined + success -> 0, not paused', undefined, true, 0, false],
      ['0 + success -> 0, not paused', 0, true, 0, false],
      ['4 + success -> 0, not paused', 4, true, 0, false],
      ['5 + success -> 0, not paused', 5, true, 0, false],
      ['NaN + failure keeps NaN and does not pause', Number.NaN, false, Number.NaN, false],
      ['NaN + success resets to 0', Number.NaN, true, 0, false],
      ['-1 + failure -> 0, below threshold', -1, false, 0, false],
      ['-3 + failure -> -2, below threshold', -3, false, -2, false],
      ['-3 + success -> 0', -3, true, 0, false],
    ]

    it.each(cases)('%s', (_label, previous, ok, expectedFailStreak, expectedReached) => {
      const result = advanceCronFailureStreak(previous, ok)
      if (Number.isNaN(expectedFailStreak)) {
        expect(result.failStreak).toBeNaN()
      } else {
        expect(result.failStreak).toBe(expectedFailStreak)
      }
      expect(result.reachedPauseThreshold).toBe(expectedReached)
    })

    it('uses shared FAIL_STREAK_PAUSE_THRESHOLD=5 and does not introduce backoff fields', () => {
      expect(FAIL_STREAK_PAUSE_THRESHOLD).toBe(5)
      const below = advanceCronFailureStreak(3, false)
      const atThreshold = advanceCronFailureStreak(4, false)
      expect(below.reachedPauseThreshold).toBe(false)
      expect(atThreshold.reachedPauseThreshold).toBe(true)
      expect(Object.keys(atThreshold).sort()).toEqual(['failStreak', 'reachedPauseThreshold'])
    })

    it('walks 0 -> 5 -> reset across a failure sequence', () => {
      let failStreak: number | undefined = undefined
      for (let expected = 1; expected <= FAIL_STREAK_PAUSE_THRESHOLD; expected += 1) {
        const step = advanceCronFailureStreak(failStreak, false)
        expect(step.failStreak).toBe(expected)
        expect(step.reachedPauseThreshold).toBe(expected >= FAIL_STREAK_PAUSE_THRESHOLD)
        failStreak = step.failStreak
      }
      const reset = advanceCronFailureStreak(failStreak, true)
      expect(reset).toEqual({ failStreak: 0, reachedPauseThreshold: false })
      const afterResetFailure = advanceCronFailureStreak(reset.failStreak, false)
      expect(afterResetFailure).toEqual({ failStreak: 1, reachedPauseThreshold: false })
    })

    it('returns a fresh result object per call and is pure', () => {
      const a = advanceCronFailureStreak(4, false)
      const b = advanceCronFailureStreak(4, false)
      expect(a).toEqual({ failStreak: 5, reachedPauseThreshold: true })
      expect(b).toEqual(a)
      expect(a).not.toBe(b)
    })
  })
})