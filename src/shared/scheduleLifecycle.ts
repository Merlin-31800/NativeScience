import { FAIL_STREAK_PAUSE_THRESHOLD } from './cronLimits'

/**
 * F04 phase 1: shared pure lifecycle contract for scheduled agent runs.
 *
 * This module intentionally contains no timers, locks, persistence or I/O.
 * It only centralizes the failure classification / exponential backoff /
 * failure-pause arithmetic shared by scheduler adapters (currently
 * CatsAutomationRunner and native cron's failure-streak arithmetic).
 */

export const DEFAULT_RETRY_BASE_MS = 30_000
export const DEFAULT_RETRY_MAX_MS = 15 * 60_000
export const MAX_FAILURE_BACKOFF_EXPONENT = 30

/**
 * Existing CatsAutomationRunner semantics:
 * - network/unreachable (non-finite status or <= 0), 429 and >= 500 are retryable;
 * - finite 4xx (including 408) are configuration/contract failures, not retryable.
 */
export function classifyAutomationFailure(status: number): boolean {
  const isNetworkError = !Number.isFinite(status) || status <= 0
  return isNetworkError || status === 429 || status >= 500
}

export interface FailureBackoffOptions {
  retryBaseMs: number
  retryMaxMs: number
}

/**
 * Computes exponential backoff for a 1-based failure count (the count AFTER increment).
 * Mirrors the legacy expression exactly:
 *   exponent = Math.min(30, failureCount - 1)
 *   Math.min(retryMaxMs, Math.max(1, Math.round(retryBaseMs * 2 ** exponent)))
 * No extra clamping is added here so direct callers/tests see identical semantics.
 */
export function computeFailureBackoffMs(
  failureCount: number,
  options: FailureBackoffOptions
): number {
  const exponent = Math.min(MAX_FAILURE_BACKOFF_EXPONENT, failureCount - 1)
  return Math.min(
    options.retryMaxMs,
    Math.max(1, Math.round(options.retryBaseMs * 2 ** exponent))
  )
}

export const INITIAL_FAILURE_LIFECYCLE: Readonly<AutomationFailureLifecycleState> = Object.freeze({
  failureCount: 0,
  pausedUntilMs: null,
  failurePaused: false,
})

/** Pure success/manual-resume reset contract (returns a fresh state object). */
export function resetFailureLifecycle(): AutomationFailureLifecycleState {
  return { ...INITIAL_FAILURE_LIFECYCLE }
}

export interface AutomationFailureLifecycleState {
  failureCount: number
  pausedUntilMs: number | null
  failurePaused: boolean
}

export interface NextFailureLifecycleInput extends FailureBackoffOptions {
  status: number
  nowMs: number
  /** Defaults to shared FAIL_STREAK_PAUSE_THRESHOLD (5) when omitted. */
  maxConsecutiveFailures?: number
}

export interface NextFailureLifecycleResult extends AutomationFailureLifecycleState {
  /** false for non-retryable failures: state is returned unchanged. */
  counted: boolean
  /** null when counted=false; otherwise the backoff duration used. */
  backoffMs: number | null
}

/**
 * Pure failure transition; never mutates state or input.
 *
 * Non-retryable failure: returns the input fields unchanged with counted=false.
 * Retryable failure: increments failureCount, computes backoff via
 * computeFailureBackoffMs, sets pausedUntilMs = nowMs + backoffMs, and sets
 * failurePaused to true once failureCount reaches maxConsecutiveFailures
 * (preserving an already-true failurePaused flag, matching legacy assignment).
 */
export function nextFailureLifecycle(
  state: AutomationFailureLifecycleState,
  input: NextFailureLifecycleInput
): NextFailureLifecycleResult {
  if (!classifyAutomationFailure(input.status)) {
    return {
      counted: false,
      backoffMs: null,
      failureCount: state.failureCount,
      pausedUntilMs: state.pausedUntilMs,
      failurePaused: state.failurePaused,
    }
  }

  const failureCount = state.failureCount + 1
  const backoffMs = computeFailureBackoffMs(failureCount, input)
  const pausedUntilMs = input.nowMs + backoffMs
  const threshold = input.maxConsecutiveFailures ?? FAIL_STREAK_PAUSE_THRESHOLD
  const failurePaused = state.failurePaused || failureCount >= threshold

  return {
    counted: true,
    backoffMs,
    failureCount,
    pausedUntilMs,
    failurePaused,
  }
}

export interface CronFailureStreakAdvance {
  failStreak: number
  reachedPauseThreshold: boolean
}

/**
 * Native cron F04 phase 2: pure failure-streak arithmetic for `recordFailureStreak`.
 *
 * Mirrors the legacy `entry.failStreak = ok ? 0 : (entry.failStreak ?? 0) + 1`
 * expression exactly, including JS coercion edge cases (NaN stays NaN, negative
 * values increment numerically). No mutation, logging, locking or persistence.
 * `ok === true` always resets to 0 and never reaches the pause threshold.
 */
export function advanceCronFailureStreak(
  previousFailStreak: number | undefined,
  ok: boolean
): CronFailureStreakAdvance {
  if (ok) {
    return { failStreak: 0, reachedPauseThreshold: false }
  }
  const failStreak = (previousFailStreak ?? 0) + 1
  return {
    failStreak,
    reachedPauseThreshold: failStreak >= FAIL_STREAK_PAUSE_THRESHOLD,
  }
}