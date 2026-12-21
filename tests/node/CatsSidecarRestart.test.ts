import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_SIDECAR_RESTART_ATTEMPTS,
  DEFAULT_SIDECAR_RESTART_WINDOW_MS,
  SIDECAR_BACKOFF_SCHEDULE_MS,
  isCrashLoop,
  nextBackoffMs,
  recordRestartAttempt,
  shouldRestartSidecar,
} from '../../src/main/cats/catsRestartPolicy'

// Batch B3: table-driven coverage for the pure Cats sidecar restart policy.
// All timestamps are synthetic epoch ms; no timers or Electron involved.
const T0 = 1_700_000_000_000
const WINDOW = DEFAULT_SIDECAR_RESTART_WINDOW_MS // 10 min
const MIN = 60_000

describe('shouldRestartSidecar (pure restart decision)', () => {
  const cases: Array<{
    name: string
    input: Parameters<typeof shouldRestartSidecar>[0]
    expected: boolean
  }> = [
    {
      name: 'normal exit code 0 while supervisor is not stopping -> restart (resident host owns lifetime)',
      input: { exitCode: 0, signal: null, stopping: false, attempts: 1, windowStartedAt: T0, now: T0 + 1_000 },
      expected: true,
    },
    {
      name: 'crash exit (code 1) within window -> restart',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 1, windowStartedAt: T0, now: T0 + 1_000 },
      expected: true,
    },
    {
      name: 'signal-terminated exit (SIGKILL) within window -> restart',
      input: { exitCode: null, signal: 'SIGKILL', stopping: false, attempts: 2, windowStartedAt: T0, now: T0 + 30_000 },
      expected: true,
    },
    {
      name: 'explicit stopping=true -> never restart',
      input: { exitCode: 0, signal: null, stopping: true, attempts: 0, windowStartedAt: null, now: T0 },
      expected: false,
    },
    {
      name: 'stopping=true even with crash exit and attempts below max -> never restart',
      input: { exitCode: 137, signal: 'SIGKILL', stopping: true, attempts: 1, windowStartedAt: T0, now: T0 + 5_000 },
      expected: false,
    },
    {
      name: 'fourth crash inside the window (attempts=4 < 5) -> still restart',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 4, windowStartedAt: T0, now: T0 + 9 * MIN },
      expected: true,
    },
    {
      name: 'fifth crash inside 10min (attempts=5 reaches maxAttempts) -> do not restart',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: T0, now: T0 + 9 * MIN },
      expected: false,
    },
    {
      name: 'one millisecond before window expiry with attempts=5 -> still crash-loop, no restart',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: T0, now: T0 + WINDOW - 1 },
      expected: false,
    },
    {
      name: 'window expired exactly at 10min with attempts=5 -> fresh window, restart allowed',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: T0, now: T0 + WINDOW },
      expected: true,
    },
    {
      name: 'window long expired with attempts=99 -> fresh window, restart allowed',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 99, windowStartedAt: T0, now: T0 + 11 * MIN },
      expected: true,
    },
    {
      name: 'null windowStartedAt with stale attempts -> treated as fresh window, restart allowed',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: null, now: T0 },
      expected: true,
    },
    {
      name: 'omitted windowStartedAt with stale attempts -> treated as fresh window, restart allowed',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, now: T0 },
      expected: true,
    },
    {
      name: 'clock moved backwards (now < windowStartedAt) -> fresh window, restart allowed',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: T0 + 60_000, now: T0 },
      expected: true,
    },
    {
      name: 'custom maxAttempts=2: attempts=1 -> restart',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 1, windowStartedAt: T0, now: T0 + 1_000, maxAttempts: 2 },
      expected: true,
    },
    {
      name: 'custom maxAttempts=2: attempts=2 -> stop',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 2, windowStartedAt: T0, now: T0 + 1_000, maxAttempts: 2 },
      expected: false,
    },
    {
      name: 'custom windowMs=1min: attempts=5 after 2min -> window expired, restart allowed',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: T0, now: T0 + 2 * MIN, windowMs: MIN },
      expected: true,
    },
    {
      name: 'custom windowMs=1min: attempts=5 after 30s -> still inside window, stop',
      input: { exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: T0, now: T0 + 30_000, windowMs: MIN },
      expected: false,
    },
  ]

  it.each(cases)('$name', ({ input, expected }) => {
    expect(shouldRestartSidecar(input)).toBe(expected)
  })

  it('exposes the documented defaults (5 attempts / 10 min)', () => {
    expect(DEFAULT_MAX_SIDECAR_RESTART_ATTEMPTS).toBe(5)
    expect(DEFAULT_SIDECAR_RESTART_WINDOW_MS).toBe(10 * 60_000)
    // Default parameters match the constants.
    expect(shouldRestartSidecar({ exitCode: 1, signal: null, stopping: false, attempts: 5, windowStartedAt: T0, now: T0 + 1 })).toBe(false)
    expect(shouldRestartSidecar({ exitCode: 1, signal: null, stopping: false, attempts: 4, windowStartedAt: T0, now: T0 + 1 })).toBe(true)
  })
})

describe('nextBackoffMs (1s / 5s / 15s / 60s / 120s schedule)', () => {
  const cases: Array<[number, number]> = [
    [1, 1_000],
    [2, 5_000],
    [3, 15_000],
    [4, 60_000],
    [5, 120_000],
    [6, 120_000],
    [7, 120_000],
    [50, 120_000],
  ]
  it.each(cases)('attempt %i -> %i ms', (attempt, expected) => {
    expect(nextBackoffMs(attempt)).toBe(expected)
  })

  it.each([
    [0, 1_000],
    [-1, 1_000],
    [-100, 1_000],
    [0.5, 1_000],
    [Number.NaN, 1_000],
    [Number.NEGATIVE_INFINITY, 1_000],
    [Number.POSITIVE_INFINITY, 1_000],
  ])('non-positive or non-finite attempt %s -> 1s', (attempt, expected) => {
    expect(nextBackoffMs(attempt)).toBe(expected)
  })

  it('floors fractional attempts above zero', () => {
    expect(nextBackoffMs(1.9)).toBe(1_000)
    expect(nextBackoffMs(2.1)).toBe(5_000)
  })

  it('uses the documented default schedule', () => {
    expect(SIDECAR_BACKOFF_SCHEDULE_MS).toEqual([1_000, 5_000, 15_000, 60_000, 120_000])
    expect(nextBackoffMs(1)).toBe(1_000)
    expect(nextBackoffMs(5)).toBe(120_000)
  })

  it('respects an injected backoff table (test / tuning override)', () => {
    const custom = [10, 20] as const
    expect(nextBackoffMs(1, custom)).toBe(10)
    expect(nextBackoffMs(2, custom)).toBe(20)
    expect(nextBackoffMs(3, custom)).toBe(20)
    expect(nextBackoffMs(0, custom)).toBe(10)
    expect(nextBackoffMs(2, [])).toBe(5_000)
  })
})

describe('isCrashLoop (active-window threshold check)', () => {
  const cases: Array<{
    name: string
    input: Parameters<typeof isCrashLoop>[0]
    expected: boolean
  }> = [
    {
      name: 'fewer than maxAttempts inside window -> not a crash loop',
      input: { attempts: 4, windowStartedAt: T0, now: T0 + 5 * MIN },
      expected: false,
    },
    {
      name: 'exactly maxAttempts inside window -> crash loop',
      input: { attempts: 5, windowStartedAt: T0, now: T0 + 5 * MIN },
      expected: true,
    },
    {
      name: 'more than maxAttempts inside window -> crash loop',
      input: { attempts: 8, windowStartedAt: T0, now: T0 + 9 * MIN },
      expected: true,
    },
    {
      name: 'attempts at max but window expired -> no longer a crash loop',
      input: { attempts: 5, windowStartedAt: T0, now: T0 + WINDOW },
      expected: false,
    },
    {
      name: 'attempts at max with null window -> not a crash loop (fresh window)',
      input: { attempts: 5, windowStartedAt: null, now: T0 },
      expected: false,
    },
    {
      name: 'clock moved backwards -> not a crash loop',
      input: { attempts: 5, windowStartedAt: T0 + 1_000, now: T0 },
      expected: false,
    },
    {
      name: 'zero attempts -> not a crash loop',
      input: { attempts: 0, windowStartedAt: T0, now: T0 + 1 },
      expected: false,
    },
    {
      name: 'custom maxAttempts=3 at attempts=3 inside window -> crash loop',
      input: { attempts: 3, windowStartedAt: T0, now: T0 + 1_000, maxAttempts: 3 },
      expected: true,
    },
    {
      name: 'custom maxAttempts=3 at attempts=2 inside window -> not a crash loop',
      input: { attempts: 2, windowStartedAt: T0, now: T0 + 1_000, maxAttempts: 3 },
      expected: false,
    },
    {
      name: 'custom windowMs=1min at 59s -> still inside window -> crash loop',
      input: { attempts: 5, windowStartedAt: T0, now: T0 + 59_000, windowMs: MIN },
      expected: true,
    },
    {
      name: 'custom windowMs=1min at 61s -> window expired -> not a crash loop',
      input: { attempts: 5, windowStartedAt: T0, now: T0 + 61_000, windowMs: MIN },
      expected: false,
    },
  ]

  it.each(cases)('$name', ({ input, expected }) => {
    expect(isCrashLoop(input)).toBe(expected)
  })

  it('is consistent with shouldRestartSidecar: crash loop <=> no restart while not stopping', () => {
    const samples = [0, 1, 3, 4, 5, 6]
    for (const attempts of samples) {
      for (const offset of [0, 1_000, WINDOW - 1, WINDOW, WINDOW + 1]) {
        const input = { attempts, windowStartedAt: T0, now: T0 + offset }
        expect(isCrashLoop(input)).toBe(!shouldRestartSidecar({ ...input, exitCode: 1, signal: null, stopping: false }))
      }
    }
  })
})

describe('recordRestartAttempt (sliding window reset)', () => {
  it('starts a fresh window on the first crash (null window)', () => {
    expect(recordRestartAttempt({ attempts: 0, windowStartedAt: null, now: T0 })).toEqual({
      attempts: 1,
      windowStartedAt: T0,
    })
  })

  it('increments attempts inside the active window and keeps windowStartedAt', () => {
    expect(recordRestartAttempt({ attempts: 2, windowStartedAt: T0, now: T0 + 3 * MIN })).toEqual({
      attempts: 3,
      windowStartedAt: T0,
    })
  })

  it('resets attempts to 1 and restarts the window after 10min', () => {
    const now = T0 + WINDOW + 123
    expect(recordRestartAttempt({ attempts: 5, windowStartedAt: T0, now })).toEqual({
      attempts: 1,
      windowStartedAt: now,
    })
  })

  it('resets stale attempts when windowStartedAt was null', () => {
    expect(recordRestartAttempt({ attempts: 9, windowStartedAt: null, now: T0 })).toEqual({
      attempts: 1,
      windowStartedAt: T0,
    })
  })

  it('treats a backwards clock as a fresh window', () => {
    expect(recordRestartAttempt({ attempts: 4, windowStartedAt: T0 + 5_000, now: T0 })).toEqual({
      attempts: 1,
      windowStartedAt: T0,
    })
  })

  it('walks a full crash-loop: 5 crashes inside 10min then 6th crash starts over after expiry', () => {
    let attempts = 0
    let windowStartedAt: number | null = null
    const times = [T0, T0 + 10_000, T0 + 40_000, T0 + 2 * MIN, T0 + 9 * MIN]
    for (const now of times) {
      const next = recordRestartAttempt({ attempts, windowStartedAt, now })
      attempts = next.attempts
      windowStartedAt = next.windowStartedAt
    }
    expect(attempts).toBe(5)
    expect(windowStartedAt).toBe(T0)
    expect(shouldRestartSidecar({ exitCode: 1, signal: null, stopping: false, attempts, windowStartedAt, now: T0 + 9 * MIN })).toBe(false)
    // After the window slides out, the next crash is attempt 1 of a new window.
    const after = T0 + 9 * MIN + WINDOW
    const reset = recordRestartAttempt({ attempts, windowStartedAt, now: after })
    expect(reset).toEqual({ attempts: 1, windowStartedAt: after })
    expect(shouldRestartSidecar({ exitCode: 1, signal: null, stopping: false, ...reset, now: after })).toBe(true)
  })
})