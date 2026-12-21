/**
 * Restart / backoff policy for the Cats sidecar (Batch B3, resident self-healing).
 *
 * Pure functions only — no Electron, no Node runtime imports — so both the
 * supervisor (`CatsSidecarManager`) and node unit tests can share one source
 * of truth for the crash-loop guard and the backoff schedule.
 *
 * Semantics:
 * - A crash is counted inside a sliding window of `windowMs` (default 10 min).
 *   Once the window has elapsed, the counter starts over from zero.
 * - `attempts` is the number of crashes already recorded inside the active
 *   window (1 = first crash). Reaching `maxAttempts` inside the window means
 *   no further automatic restart is allowed (crash-loop guard).
 * - The sidecar is a resident host process owned by the supervisor: any exit
 *   that the supervisor did not ask for (including exit code 0) is a crash.
 *   `exitCode` / `signal` are accepted for diagnostics and future policy
 *   tuning; they do not exempt an exit from the restart decision.
 */

export const DEFAULT_MAX_SIDECAR_RESTART_ATTEMPTS = 5
export const DEFAULT_SIDECAR_RESTART_WINDOW_MS = 10 * 60_000
/** Uptime after which a ready sidecar is considered stable again (clears attempts). */
export const SIDECAR_RESTART_STABLE_RESET_MS = 60_000
/** Backoff sequence for restart attempt 1..5; attempts beyond 5 reuse the last value. */
export const SIDECAR_BACKOFF_SCHEDULE_MS: readonly number[] = [1_000, 5_000, 15_000, 60_000, 120_000]

export interface SidecarRestartWindowInput {
  /** Crashes already recorded inside the active window. */
  attempts: number
  /** Epoch ms when the active window started; null/undefined = no active window. */
  windowStartedAt?: number | null
  /** Current epoch ms. */
  now: number
  maxAttempts?: number
  windowMs?: number
}

export interface ShouldRestartSidecarInput extends SidecarRestartWindowInput {
  exitCode?: number | null
  signal?: string | null
  /** True when the supervisor itself asked the sidecar to stop. */
  stopping: boolean
}

export interface SidecarRestartWindowResult {
  attempts: number
  windowStartedAt: number
}

interface ResolvedLimits {
  maxAttempts: number
  windowMs: number
}

function resolveLimits(maxAttempts?: number, windowMs?: number): ResolvedLimits {
  const max =
    typeof maxAttempts === 'number' && Number.isFinite(maxAttempts) && maxAttempts >= 0
      ? Math.floor(maxAttempts)
      : DEFAULT_MAX_SIDECAR_RESTART_ATTEMPTS
  const win =
    typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs > 0
      ? windowMs
      : DEFAULT_SIDECAR_RESTART_WINDOW_MS
  return { maxAttempts: max, windowMs: win }
}

function normalizeWindow(input: SidecarRestartWindowInput): {
  attempts: number
  windowStartedAt: number | null
  expired: boolean
  now: number
} {
  const { windowMs } = resolveLimits(undefined, input.windowMs)
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : 0
  const rawAttempts =
    typeof input.attempts === 'number' && Number.isFinite(input.attempts) && input.attempts > 0
      ? Math.floor(input.attempts)
      : 0
  const start =
    typeof input.windowStartedAt === 'number' && Number.isFinite(input.windowStartedAt)
      ? input.windowStartedAt
      : null
  // Clock went backwards or the window has slid out: start a fresh window.
  const expired = start === null || now < start || now - start >= windowMs
  return {
    attempts: expired ? 0 : rawAttempts,
    windowStartedAt: expired ? null : start,
    expired,
    now,
  }
}

/**
 * True when crashes inside the active window have reached `maxAttempts`.
 * An expired/absent window is never a crash loop.
 */
export function isCrashLoop({
  attempts,
  windowStartedAt,
  now,
  maxAttempts = DEFAULT_MAX_SIDECAR_RESTART_ATTEMPTS,
  windowMs = DEFAULT_SIDECAR_RESTART_WINDOW_MS,
}: SidecarRestartWindowInput): boolean {
  const limits = resolveLimits(maxAttempts, windowMs)
  const window = normalizeWindow({ attempts, windowStartedAt, now, windowMs })
  return window.attempts >= limits.maxAttempts
}

/**
 * Pure restart decision for an exited sidecar.
 *
 * - `stopping === true` (supervisor-initiated stop): never restart.
 * - Active window already holds `maxAttempts` crashes: do not restart.
 * - Window expired / never opened: fresh window, restart allowed.
 * - Otherwise: restart allowed.
 */
export function shouldRestartSidecar(input: ShouldRestartSidecarInput): boolean {
  if (!input || input.stopping === true) return false
  const limits = resolveLimits(input.maxAttempts, input.windowMs)
  const window = normalizeWindow(input)
  return window.attempts < limits.maxAttempts
}

/**
 * Backoff delay in ms for restart attempt `attempt` (1-based):
 * 1s / 5s / 15s / 60s / 120s; attempts beyond the schedule reuse the last
 * value; non-positive or non-finite attempts fall back to 1s.
 */
export function nextBackoffMs(
  attempt: number,
  schedule: readonly number[] = SIDECAR_BACKOFF_SCHEDULE_MS
): number {
  const table =
    Array.isArray(schedule) && schedule.length > 0 ? schedule : SIDECAR_BACKOFF_SCHEDULE_MS
  if (typeof attempt !== 'number' || !Number.isFinite(attempt) || attempt <= 0) return table[0]
  const index = Math.min(Math.floor(attempt), table.length) - 1
  return table[Math.max(0, index)]
}

/**
 * Record one crash in the sliding window and return the updated counters.
 * Manager helper so the window-reset rule lives in this pure module.
 */
export function recordRestartAttempt({
  attempts,
  windowStartedAt,
  now,
  windowMs = DEFAULT_SIDECAR_RESTART_WINDOW_MS,
}: SidecarRestartWindowInput): SidecarRestartWindowResult {
  const window = normalizeWindow({ attempts, windowStartedAt, now, windowMs })
  return {
    attempts: window.attempts + 1,
    windowStartedAt: window.expired ? window.now : (window.windowStartedAt ?? window.now),
  }
}