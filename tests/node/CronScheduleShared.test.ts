import { describe, expect, it } from 'vitest'
import {
  cronMatchesDate,
  getNextCronOccurrence,
  validateCronSchedule,
} from '../../src/shared/cronSchedule'
import { FAIL_STREAK_PAUSE_THRESHOLD } from '../../src/shared/cronLimits'

describe('shared cronSchedule validation', () => {
  it('accepts valid 5-field schedules (with optional surrounding whitespace)', () => {
    expect(validateCronSchedule('0 9 * * *')).toBeNull()
    expect(validateCronSchedule('*/5 9-17 * * 1-5')).toBeNull()
    expect(validateCronSchedule('  30 14 1 12 0  ')).toBeNull()
    expect(validateCronSchedule('0 0 * * 0')).toBeNull()
  })

  it('rejects field-count mismatches with the legacy message', () => {
    expect(validateCronSchedule('* * * *')).toBe(
      'Cron schedule must have exactly 5 fields: minute hour day-of-month month day-of-week'
    )
    expect(validateCronSchedule('0 9 * * * *')).toBe(
      'Cron schedule must have exactly 5 fields: minute hour day-of-month month day-of-week'
    )
    expect(validateCronSchedule('')).toContain('exactly 5 fields')
  })

  it('rejects out-of-range fields with exact range/position text', () => {
    expect(validateCronSchedule('60 * * * *')).toBe('Cron field "60" out of range (0-59) at position 1')
    expect(validateCronSchedule('0 24 * * *')).toBe('Cron field "24" out of range (0-23) at position 2')
    expect(validateCronSchedule('0 9 32 * *')).toBe('Cron field "32" out of range (1-31) at position 3')
    expect(validateCronSchedule('0 9 * 13 *')).toBe('Cron field "13" out of range (1-12) at position 4')
    expect(validateCronSchedule('0 9 * * 7')).toBe('Cron field "7" out of range (0-6) at position 5')
  })

  it('rejects invalid step syntax with the legacy step message', () => {
    expect(validateCronSchedule('*/abc * * * *')).toBe('Invalid step in cron field "*/abc"')
    expect(validateCronSchedule('0 9 * * 1-5/foo')).toBe('Invalid step in cron field "1-5/foo"')
  })

  it('keeps croner semantic validation errors for expressions the manual checks miss', () => {
    expect(validateCronSchedule('*/70 * * * *')).toMatch(/steps cannot be greater/)
    expect(validateCronSchedule('5/70 * * * *')).not.toBeNull()
  })
})

describe('shared cronMatchesDate', () => {
  it('matches the exact minute and returns false for non-matching or invalid schedules', () => {
    const at = new Date(2026, 8, 21, 9, 30, 42) // local time, seconds ignored by 5-field match
    expect(cronMatchesDate('30 9 * * *', at)).toBe(true)
    expect(cronMatchesDate('*/5 9-17 * * 1-5', at)).toBe(true)
    expect(cronMatchesDate('31 9 * * *', at)).toBe(false)
    expect(cronMatchesDate('30 9 * *', at)).toBe(false)
    expect(cronMatchesDate('not a cron', at)).toBe(false)
    expect(cronMatchesDate('*/0 * * * *', at)).toBe(false)
  })
})

describe('shared getNextCronOccurrence', () => {
  it('returns the next occurrence after fromDate for a valid schedule', () => {
    const from = new Date(2026, 0, 1, 8, 30, 0)
    const next = getNextCronOccurrence('0 9 * * *', from)
    expect(next).not.toBeNull()
    expect(next!.getFullYear()).toBe(2026)
    expect(next!.getMonth()).toBe(0)
    expect(next!.getDate()).toBe(1)
    expect(next!.getHours()).toBe(9)
    expect(next!.getMinutes()).toBe(0)
    expect(next!.getTime()).toBeGreaterThan(from.getTime())

    const nextDay = getNextCronOccurrence(' 0 9 * * * ', new Date(2026, 0, 1, 9, 1, 0))
    expect(nextDay).not.toBeNull()
    expect(nextDay!.getDate()).toBe(2)
    expect(nextDay!.getHours()).toBe(9)
  })

  it('returns null for invalid schedules instead of throwing', () => {
    expect(getNextCronOccurrence('not a cron', new Date())).toBeNull()
    expect(getNextCronOccurrence('', new Date())).toBeNull()
    expect(getNextCronOccurrence('*/0 * * * *', new Date())).toBeNull()
  })
})

describe('shared cron failure threshold', () => {
  it('exports the single FAIL_STREAK_PAUSE_THRESHOLD = 5 value', () => {
    expect(FAIL_STREAK_PAUSE_THRESHOLD).toBe(5)
  })
})