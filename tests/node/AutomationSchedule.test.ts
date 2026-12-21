import { describe, expect, it } from 'vitest'
import {
  AUTOMATION_SCHEDULE_MAX_LENGTH,
  MAX_OCCURRENCE_ITERATIONS,
  ONCE_DEFAULT_HORIZON_MS,
  ONCE_MAX_HORIZON_MS,
  UNSCHEDULED_SENTINEL_DTSTART_MS,
  UNSCHEDULED_SENTINEL_RRULE,
  computeBaseJitterMs,
  computeHeldSpreadMs,
  defaultTimeZone,
  isUnscheduledSentinel,
  isValidTimeZone,
  latestOccurrenceAtOrBefore,
  nextOccurrenceAfter,
  normalizeCronExpression,
  parseAutomationSchedule,
  parseIntervalDurationMs,
  parseRrule,
  sha256Hex,
  validateOrcaCron,
  type AutomationScheduleDefinition,
  type CanonicalSchedule,
} from '../../src/shared/automationSchedule'

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0)
const DAY = 86_400_000

function parseOk(def: AutomationScheduleDefinition, createdAtMs: number = T0): CanonicalSchedule {
  const result = parseAutomationSchedule(def, createdAtMs)
  if (!result.ok) {
    throw new Error(`expected ok schedule, got ${result.code}: ${result.message}`)
  }
  return result.schedule
}

function parseErrCode(def: AutomationScheduleDefinition, createdAtMs: number = T0): string {
  const result = parseAutomationSchedule(def, createdAtMs)
  if (result.ok) {
    throw new Error(`expected error, got schedule ${result.schedule.kind}`)
  }
  return result.code
}

describe('AutomationSchedule pure module (P0B §4.2 / §5.2 A)', () => {
  describe('hash + cron helpers sanity', () => {
    it('pure sha256 matches known FIPS vectors', () => {
      expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
      expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
      expect(sha256Hex('a'.repeat(200))).toHaveLength(64)
    })

    it('timezone helpers accept IANA names and reject junk', () => {
      expect(isValidTimeZone('UTC')).toBe(true)
      expect(isValidTimeZone('Asia/Shanghai')).toBe(true)
      expect(isValidTimeZone('America/New_York')).toBe(true)
      expect(isValidTimeZone('Not/A_Zone')).toBe(false)
      expect(isValidTimeZone('')).toBe(false)
      expect(isValidTimeZone('   ')).toBe(false)
      expect(isValidTimeZone('Asia/Shang hai')).toBe(false)
      expect(isValidTimeZone(123)).toBe(false)
      expect(typeof defaultTimeZone()).toBe('string')
      expect(defaultTimeZone().length).toBeGreaterThan(0)
    })
  })

  describe('A1/A2: 5-field cron validation & canonicalization', () => {
    const validCronCases: Array<[string, string]> = [
      ['0 3 * * *', '0 3 * * *'],
      ['*/15 * * * *', '0,15,30,45 * * * *'],
      ['0 0 * * 7', '0 0 * * 0'],
      ['0 9 * JAN-MAR MON-FRI', '0 9 * 1,2,3 1,2,3,4,5'],
      ['0 9 * jan-mar mon-fri', '0 9 * 1,2,3 1,2,3,4,5'],
      ['5,10-12/2 */6 1,15 1-12/3 SUN', '5,10,12 0,6,12,18 1,15 1,4,7,10 0'],
      ['0 9 * * SU,SA', '0 9 * * 0,6'],
      ['0 0 * * 0-7', '0 0 * * 0,1,2,3,4,5,6'],
      ['0 0 * * 5-7', '0 0 * * 0,5,6'],
      ['*/1 * * * *', '* * * * *'],
      ['0,15,30,45 8-18/2 * * 1-5', '0,15,30,45 8,10,12,14,16,18 * * 1,2,3,4,5'],
      ['  0   3 *  *  *  ', '0 3 * * *'],
      ['*/5 * * * *', '0,5,10,15,20,25,30,35,40,45,50,55 * * * *'],
    ]

    it.each(validCronCases)('valid cron "%s" -> "%s"', (expr, canonical) => {
      const result = normalizeCronExpression(expr)
      expect(result).toEqual({ ok: true, value: canonical })
      const wrapped = validateOrcaCron(expr)
      expect(wrapped.ok).toBe(true)
      expect(wrapped.canonical).toBe(canonical)
      const schedule = parseOk({ schedule_type: 'cron', schedule_expr: expr, timezone: 'UTC' })
      expect(schedule.kind).toBe('cron')
      expect(schedule.cronExpr).toBe(canonical)
      expect(schedule.unscheduled).toBe(false)
      expect(schedule.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    })

    const invalidCronCases: Array<[string, string]> = [
      ['0 0 3 * * *', 'invalid_cron_fields'], // 6 fields
      ['0 0 * *', 'invalid_cron_fields'], // 4 fields
      ['', 'invalid_cron_fields'],
      ['   ', 'invalid_cron_fields'],
      ['60 0 * * *', 'invalid_cron_range'],
      ['0 24 * * *', 'invalid_cron_range'],
      ['0 0 0 * *', 'invalid_cron_range'],
      ['0 0 32 * *', 'invalid_cron_range'],
      ['0 0 * 0 *', 'invalid_cron_range'],
      ['0 0 * 13 *', 'invalid_cron_range'],
      ['0 0 * * 8', 'invalid_cron_range'],
      ['*/0 * * * *', 'invalid_cron_step'],
      ['*/x * * * *', 'invalid_cron_step'],
      ['*/ * * * *', 'invalid_cron_step'],
      ['1-5/0 * * * *', 'invalid_cron_step'],
      ['0 0 * 5-1 *', 'invalid_cron_range'],
      ['0 0 * * 7-5', 'invalid_cron_range'],
      ['0 0 * 5-1 *', 'invalid_cron_range'],
      ['0 0 * FOO *', 'invalid_cron_value'],
      ['JAN 0 * * *', 'invalid_cron_value'],
      ['0 0 * * MONDAY', 'invalid_cron_value'],
      ['0,,5 * * * *', 'invalid_cron_field'],
      ['0 0 * * ?', 'invalid_cron_field'],
      ['@daily', 'invalid_cron_field'],
      ['0 0 1,L * *', 'invalid_cron_value'],
      ['0 0 * * 1-', 'invalid_cron_range'],
      ['0 0 * * -1', 'invalid_cron_range'],
      ['0 0 * * 1/2/3', 'invalid_cron_step'],
      ['0 0 * JAN-MAR/ *', 'invalid_cron_step'],
      [`0 0 * * ${'1'.repeat(AUTOMATION_SCHEDULE_MAX_LENGTH)}`, 'invalid_cron_length'],
    ]

    it.each(invalidCronCases)('invalid cron "%s" -> stable code %s', (expr, code) => {
      const result = normalizeCronExpression(expr)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe(code)
      expect(validateOrcaCron(expr).ok).toBe(false)
      expect(parseErrCode({ schedule_type: 'cron', schedule_expr: expr, timezone: 'UTC' })).toBe(code)
    })

    it('accepts expression exactly at the 2048 char limit boundary and rejects +1', () => {
      const base = '0 0 * * '
      const exact = `${base}${' '.repeat(AUTOMATION_SCHEDULE_MAX_LENGTH - base.length - 1)}1`
      expect(exact.length).toBe(AUTOMATION_SCHEDULE_MAX_LENGTH)
      expect(normalizeCronExpression(exact)).toEqual({ ok: true, value: '0 0 * * 1' })
      const over = `${base}${' '.repeat(AUTOMATION_SCHEDULE_MAX_LENGTH - base.length)}1`
      expect(over.length).toBe(AUTOMATION_SCHEDULE_MAX_LENGTH + 1)
      const overResult = normalizeCronExpression(over)
      expect(overResult.ok).toBe(false)
      if (!overResult.ok) expect(overResult.code).toBe('invalid_cron_length')
    })
  })

  describe('A3/A4/A5: restricted RRULE parsing', () => {
    it('A3: parses the three allowed shapes and applies BYHOUR=9 / BYMINUTE=0 defaults', () => {
      const hourly = parseRrule('FREQ=HOURLY;BYMINUTE=0,30')
      expect(hourly).toEqual({
        ok: true,
        rrule: { freq: 'HOURLY', byMinute: [0, 30], byHour: [], interval: 1 },
      })

      const dailyExplicit = parseRrule('FREQ=DAILY;BYHOUR=9;BYMINUTE=0')
      expect(dailyExplicit).toEqual({
        ok: true,
        rrule: { freq: 'DAILY', byMinute: [0], byHour: [9], interval: 1 },
      })

      const weeklyExplicit = parseRrule('FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=8;BYMINUTE=15')
      expect(weeklyExplicit).toEqual({
        ok: true,
        rrule: { freq: 'WEEKLY', byMinute: [15], byHour: [8], byDay: [1, 3], interval: 1 },
      })

      // Defaults when BYHOUR/BYMINUTE are omitted.
      const dailyDefault = parseRrule('FREQ=DAILY')
      expect(dailyDefault).toEqual({
        ok: true,
        rrule: { freq: 'DAILY', byMinute: [0], byHour: [9], interval: 1 },
      })
      const weeklyDefault = parseRrule('FREQ=WEEKLY;BYDAY=FR')
      expect(weeklyDefault).toEqual({
        ok: true,
        rrule: { freq: 'WEEKLY', byMinute: [0], byHour: [9], byDay: [5], interval: 1 },
      })
      const hourlyDefault = parseRrule('FREQ=HOURLY')
      expect(hourlyDefault).toEqual({
        ok: true,
        rrule: { freq: 'HOURLY', byMinute: [0], byHour: [], interval: 1 },
      })

      // Dedupe + sorted canonical order; case-insensitive tolerant input.
      expect(parseRrule('freq=daily;byhour=18,9,9;byminute=30,0')).toEqual({
        ok: true,
        rrule: { freq: 'DAILY', byMinute: [0, 30], byHour: [9, 18], interval: 1 },
      })
      expect(parseRrule('FREQ=WEEKLY;BYDAY=SU,SA,SU')).toEqual({
        ok: true,
        rrule: { freq: 'WEEKLY', byMinute: [0], byHour: [9], byDay: [0, 6], interval: 1 },
      })
    })

    it('A4: rejects prefix/DTSTART/UNTIL/COUNT/MONTHLY/BYMONTH/INTERVAL=2/WEEKLY-without-BYDAY/overlong', () => {
      const cases: Array<[string, string]> = [
        ['RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', 'invalid_rrule_prefix'],
        ['rrule:FREQ=DAILY', 'invalid_rrule_prefix'],
        ['FREQ=DAILY;DTSTART=20260101T000000Z', 'invalid_rrule_forbidden_key'],
        ['FREQ=DAILY;UNTIL=20260101T000000Z', 'invalid_rrule_forbidden_key'],
        ['FREQ=DAILY;COUNT=3', 'invalid_rrule_forbidden_key'],
        ['FREQ=MONTHLY', 'invalid_rrule_freq'],
        ['FREQ=YEARLY', 'invalid_rrule_freq'],
        ['FREQ=DAILY;BYMONTH=1', 'invalid_rrule_unknown_key'],
        ['FREQ=DAILY;INTERVAL=2', 'invalid_rrule_value'],
        ['FREQ=WEEKLY;BYHOUR=8', 'missing_rrule_byday'],
        ['FREQ=DAILY;BYDAY=MO', 'invalid_rrule_shape'],
        ['FREQ=HOURLY;BYHOUR=9', 'invalid_rrule_shape'],
        ['FREQ=HOURLY;BYDAY=MO', 'invalid_rrule_shape'],
        ['BYHOUR=9', 'missing_rrule_freq'],
        ['FREQ=DAILY;BYHOUR=24', 'invalid_rrule_value'],
        ['FREQ=DAILY;BYMINUTE=60', 'invalid_rrule_value'],
        ['FREQ=DAILY;BYMINUTE=1,', 'invalid_rrule_value'],
        ['FREQ=DAILY;BYSECOND=1', 'invalid_rrule_value'],
        ['FREQ=WEEKLY;BYDAY=XX', 'invalid_rrule_value'],
        ['FREQ=WEEKLY;BYDAY=MO;WKST=ZZ', 'invalid_rrule_value'],
        ['FREQ=DAILY;BAD', 'invalid_rrule_syntax'],
        ['FREQ=DAILY;', 'invalid_rrule_syntax'],
        ['FREQ=DAILY;BYMINUTE=', 'invalid_rrule_syntax'],
        ['FREQ=DAILY;FREQ=WEEKLY', 'invalid_rrule_duplicate_key'],
        ['', 'invalid_rrule_syntax'],
        [`FREQ=DAILY;BYMINUTE=${Array.from({ length: 1200 }, () => '0').join(',')}`, 'invalid_rrule_length'],
      ]
      for (const [rrule, code] of cases) {
        const result = parseRrule(rrule)
        expect(result.ok, rrule).toBe(false)
        if (!result.ok) expect(result.code, rrule).toBe(code)
      }
    })

    it('A5: tolerates INTERVAL=1 / BYSECOND=0 / WKST=*', () => {
      const tolerant = parseRrule('FREQ=DAILY;INTERVAL=1;BYSECOND=0;WKST=MO;BYHOUR=10;BYMINUTE=5')
      expect(tolerant).toEqual({
        ok: true,
        rrule: { freq: 'DAILY', byMinute: [5], byHour: [10], interval: 1 },
      })
      expect(parseRrule('FREQ=WEEKLY;WKST=SU;BYDAY=MO')).toEqual({
        ok: true,
        rrule: { freq: 'WEEKLY', byMinute: [0], byHour: [9], byDay: [1], interval: 1 },
      })
    })

    it('rrule wins over legacy schedule_type when both are present', () => {
      const schedule = parseOk({
        schedule_type: 'cron',
        schedule_expr: '0 3 * * *',
        rrule: 'FREQ=DAILY;BYHOUR=7;BYMINUTE=30',
        timezone: 'UTC',
      })
      expect(schedule.kind).toBe('rrule')
      expect(schedule.rrule).toEqual({ freq: 'DAILY', byMinute: [30], byHour: [7], interval: 1 })
      expect(parseOk({ schedule_type: 'once', once_by_ms: T0 + 3600_000, rrule: 'FREQ=DAILY', timezone: 'UTC' }).kind).toBe('rrule')
      expect(parseErrCode({ rrule: 12345 as unknown, timezone: 'UTC' })).toBe('invalid_rrule_syntax')
    })
  })

  describe('A6: unscheduled sentinel', () => {
    const sentinelDef = {
      rrule: UNSCHEDULED_SENTINEL_RRULE,
      dtstart_ms: UNSCHEDULED_SENTINEL_DTSTART_MS,
      timezone: 'UTC',
    }

    it('parses sentinel to kind=unscheduled and isUnscheduledSentinel agrees', () => {
      expect(UNSCHEDULED_SENTINEL_DTSTART_MS).toBe(Date.UTC(9999, 0, 1))
      const schedule = parseOk(sentinelDef)
      expect(schedule.kind).toBe('unscheduled')
      expect(schedule.unscheduled).toBe(true)
      expect(schedule.rrule).toEqual({ freq: 'DAILY', byMinute: [0], byHour: [0], interval: 1 })
      expect(schedule.dtstartMs).toBe(UNSCHEDULED_SENTINEL_DTSTART_MS)
      expect(isUnscheduledSentinel(sentinelDef)).toBe(true)
      expect(isUnscheduledSentinel(schedule)).toBe(true)
      expect(isUnscheduledSentinel({ rrule: UNSCHEDULED_SENTINEL_RRULE, dtstartMs: UNSCHEDULED_SENTINEL_DTSTART_MS })).toBe(true)
      expect(
        isUnscheduledSentinel({
          rrule: 'FREQ=DAILY;INTERVAL=1;BYHOUR=0;BYMINUTE=0',
          dtstart_ms: UNSCHEDULED_SENTINEL_DTSTART_MS,
        })
      ).toBe(true)
    })

    it('sentinel never produces next/latest occurrences', () => {
      const schedule = parseOk(sentinelDef)
      expect(nextOccurrenceAfter(schedule, 0, 'UTC')).toBeNull()
      expect(nextOccurrenceAfter(schedule, UNSCHEDULED_SENTINEL_DTSTART_MS - 1, 'UTC')).toBeNull()
      expect(latestOccurrenceAtOrBefore(schedule, 0, Date.UTC(9999, 0, 2), 'UTC')).toBeNull()
      expect(latestOccurrenceAtOrBefore(schedule, UNSCHEDULED_SENTINEL_DTSTART_MS - DAY, UNSCHEDULED_SENTINEL_DTSTART_MS + DAY, 'UTC')).toBeNull()
    })

    it('non-sentinel combinations are not treated as sentinel', () => {
      expect(isUnscheduledSentinel(null)).toBe(false)
      expect(isUnscheduledSentinel('FREQ=DAILY')).toBe(false)
      expect(isUnscheduledSentinel({ rrule: UNSCHEDULED_SENTINEL_RRULE })).toBe(false)
      expect(isUnscheduledSentinel({ rrule: 'FREQ=DAILY;BYHOUR=1;BYMINUTE=0', dtstart_ms: UNSCHEDULED_SENTINEL_DTSTART_MS })).toBe(false)
      expect(isUnscheduledSentinel({ rrule: 'FREQ=WEEKLY;BYDAY=MO', dtstart_ms: UNSCHEDULED_SENTINEL_DTSTART_MS })).toBe(false)

      const withoutSentinelDtstart = parseOk({ rrule: UNSCHEDULED_SENTINEL_RRULE, timezone: 'UTC' }, T0)
      expect(withoutSentinelDtstart.kind).toBe('rrule')
      expect(withoutSentinelDtstart.unscheduled).toBe(false)
      expect(withoutSentinelDtstart.dtstartMs).toBe(T0)

      const otherDtstart = parseOk(
        { rrule: UNSCHEDULED_SENTINEL_RRULE, dtstart_ms: Date.UTC(2026, 0, 1), timezone: 'UTC' },
        T0
      )
      expect(otherDtstart.kind).toBe('rrule')
      expect(otherDtstart.unscheduled).toBe(false)
    })
  })

  describe('A7: once validation', () => {
    it('accepts by > created and <= created + 360d (inclusive) and defaults to created + 7d', () => {
      const atMax = parseOk({ schedule_type: 'once', once_by_ms: T0 + ONCE_MAX_HORIZON_MS, timezone: 'UTC' }, T0)
      expect(atMax.kind).toBe('once')
      expect(atMax.onceByMs).toBe(T0 + ONCE_MAX_HORIZON_MS)
      expect(atMax.unscheduled).toBe(false)

      const defaulted = parseOk({ schedule_type: 'once', timezone: 'UTC' }, T0)
      expect(defaulted.kind).toBe('once')
      expect(defaulted.onceByMs).toBe(T0 + ONCE_DEFAULT_HORIZON_MS)
      expect(defaulted.onceByMs).toBe(T0 + 7 * DAY)

      expect(parseOk({ schedule_type: 'once', once_by_ms: T0 + 1, timezone: 'UTC' }, T0).onceByMs).toBe(T0 + 1)
      expect(parseOk({ schedule_type: 'once', once_by_ms: String(T0 + 1234), timezone: 'UTC' }, T0).onceByMs).toBe(T0 + 1234)
      expect(parseOk({ schedule_type: 'once', once: { byMs: T0 + 5000 }, timezone: 'UTC' }, T0).onceByMs).toBe(T0 + 5000)
      expect(parseOk({ once_by_ms: T0 + 7000, timezone: 'UTC' }, T0).kind).toBe('once')
      expect(parseOk({ schedule_type: 'once', once: T0 + 9000, timezone: 'UTC' }, T0).onceByMs).toBe(T0 + 9000)
    })

    it('rejects by <= created, by > created + 360d, malformed and missing createdAt', () => {
      expect(parseErrCode({ schedule_type: 'once', once_by_ms: T0, timezone: 'UTC' }, T0)).toBe('once_by_out_of_range')
      expect(parseErrCode({ schedule_type: 'once', once_by_ms: T0 - 1, timezone: 'UTC' }, T0)).toBe('once_by_out_of_range')
      expect(parseErrCode({ schedule_type: 'once', once_by_ms: T0 + ONCE_MAX_HORIZON_MS + 1, timezone: 'UTC' }, T0)).toBe('once_by_out_of_range')
      expect(parseErrCode({ schedule_type: 'once', once_by_ms: 'abc', timezone: 'UTC' }, T0)).toBe('invalid_once_by')
      expect(parseErrCode({ schedule_type: 'once', once_by_ms: T0 + 1.5, timezone: 'UTC' }, T0)).toBe('invalid_once_by')
      expect(parseErrCode({ schedule_type: 'once', once_by_ms: T0 + 10, timezone: 'UTC' }, Number.NaN)).toBe('invalid_created_at')
      expect(parseErrCode({ schedule_type: 'once', timezone: 'UTC' }, Number.NaN)).toBe('invalid_created_at')
    })

    it('once next/latest occurrence semantics', () => {
      const by = T0 + 3_600_000
      const schedule = parseOk({ schedule_type: 'once', once_by_ms: by, timezone: 'UTC' }, T0)
      expect(nextOccurrenceAfter(schedule, T0, 'UTC')).toBe(by)
      expect(nextOccurrenceAfter(schedule, by - 1, 'UTC')).toBe(by)
      expect(nextOccurrenceAfter(schedule, by, 'UTC')).toBeNull()
      expect(nextOccurrenceAfter(schedule, by + 10, 'UTC')).toBeNull()
      expect(latestOccurrenceAtOrBefore(schedule, T0, by - 1, 'UTC')).toBeNull()
      expect(latestOccurrenceAtOrBefore(schedule, T0, by, 'UTC')).toBe(by)
      expect(latestOccurrenceAtOrBefore(schedule, T0, by + DAY, 'UTC')).toBe(by)
      expect(latestOccurrenceAtOrBefore(schedule, by, by + DAY, 'UTC')).toBeNull()
    })
  })

  describe('A8: legacy Cats schedule compatibility and fingerprint stability', () => {
    it('maps legacy daily / cron / interval / event definitions', () => {
      const daily = parseOk({ schedule_type: 'daily', schedule_expr: '03:00', timezone: 'UTC' }, T0)
      expect(daily.kind).toBe('rrule')
      expect(daily.rrule).toEqual({ freq: 'DAILY', byMinute: [0], byHour: [3], interval: 1 })
      expect(daily.dtstartMs).toBe(0)
      expect(daily.unscheduled).toBe(false)

      const dailyCron = parseOk({ schedule_type: 'daily', schedule_expr: '0 4 * * *', timezone: 'UTC' }, T0)
      expect(dailyCron.kind).toBe('cron')
      expect(dailyCron.cronExpr).toBe('0 4 * * *')

      const cron = parseOk({ schedule_type: 'cron', schedule_expr: '*/5 * * * *', timezone: 'UTC' }, T0)
      expect(cron.kind).toBe('cron')
      expect(cron.cronExpr).toBe('0,5,10,15,20,25,30,35,40,45,50,55 * * * *')

      const interval = parseOk({ schedule_type: 'interval', schedule_expr: '30m', timezone: 'UTC' }, T0)
      expect(interval.kind).toBe('interval')
      expect(interval.intervalMs).toBe(1_800_000)

      const event = parseOk({ schedule_type: 'event', schedule_expr: '', timezone: 'UTC' }, T0)
      expect(event.kind).toBe('event')
      expect(event.unscheduled).toBe(false)
      expect(nextOccurrenceAfter(event, T0, 'UTC')).toBeNull()
      expect(latestOccurrenceAtOrBefore(event, T0, T0 + 10 * DAY, 'UTC')).toBeNull()
    })

    it('legacy interval duration mirrors the runner parser', () => {
      const cases: Array<[string, number | null]> = [
        ['30m', 1_800_000],
        ['1h', 3_600_000],
        ['60s', 60_000],
        ['90s', 90_000],
        ['15min', 900_000],
        ['2', 120_000],
        ['1.5h', 5_400_000],
        ['500ms', 500],
        ['1d', 86_400_000],
        ['0m', null],
        ['-5m', null],
        ['abc', null],
        ['', null],
      ]
      for (const [expr, expected] of cases) {
        expect(parseIntervalDurationMs(expr), expr).toBe(expected)
      }
      expect(parseErrCode({ schedule_type: 'interval', schedule_expr: '0m', timezone: 'UTC' })).toBe('invalid_interval')
      expect(parseErrCode({ schedule_type: 'interval', schedule_expr: '', timezone: 'UTC' })).toBe('invalid_interval')
    })

    it('legacy invalid types/times/expressions produce stable codes', () => {
      expect(parseErrCode({ schedule_type: 'daily', schedule_expr: '25:00', timezone: 'UTC' })).toBe('invalid_daily_time')
      expect(parseErrCode({ schedule_type: 'daily', schedule_expr: '03:60', timezone: 'UTC' })).toBe('invalid_daily_time')
      expect(parseErrCode({ schedule_type: 'daily', schedule_expr: '', timezone: 'UTC' })).toBe('invalid_cron_fields')
      expect(parseErrCode({ schedule_type: 'weekly', schedule_expr: 'x', timezone: 'UTC' })).toBe('invalid_schedule_type')
      expect(parseErrCode({ timezone: 'UTC' })).toBe('invalid_schedule_type')
      expect(parseErrCode({ schedule_type: 'cron', schedule_expr: '', timezone: 'UTC' })).toBe('invalid_cron_fields')
      expect(parseErrCode({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'Not/A_Zone' })).toBe('invalid_timezone')
      expect(parseErrCode(null as unknown as AutomationScheduleDefinition)).toBe('invalid_schedule_definition')
      expect(parseErrCode({ rrule: 'FREQ=DAILY', dtstart_ms: -1, timezone: 'UTC' })).toBe('invalid_dtstart')
      expect(parseErrCode({ rrule: 'FREQ=DAILY', dtstart_ms: 'nope', timezone: 'UTC' })).toBe('invalid_dtstart')
      expect(parseErrCode({ rrule: 'FREQ=DAILY', dtstart_ms: 1.5, timezone: 'UTC' })).toBe('invalid_dtstart')
      expect(parseErrCode({ rrule: 'FREQ=DAILY', timezone: 'UTC' }, Number.NaN)).toBe('invalid_dtstart')
    })

    it('fingerprints are stable across repeated parses and sensitive to schedule fields', () => {
      const legacyDailyDef: AutomationScheduleDefinition = { schedule_type: 'daily', schedule_expr: '03:00', timezone: 'UTC' }
      const fp1 = parseOk(legacyDailyDef, T0).fingerprint
      const fp2 = parseOk(legacyDailyDef, T0).fingerprint
      const fp3 = parseOk(legacyDailyDef, T0 + 123_456_789).fingerprint
      expect(fp1).toBe(fp2)
      // Legacy daily uses dtstartMs=0, so poll-time createdAt does not perturb the fingerprint.
      expect(fp1).toBe(fp3)

      const cronA = parseOk({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'UTC' }, T0).fingerprint
      const cronACanon = parseOk({ schedule_type: 'cron', schedule_expr: '0 03 * * *', timezone: 'UTC' }, T0).fingerprint
      expect(cronA).toBe(cronACanon)
      const cronB = parseOk({ schedule_type: 'cron', schedule_expr: '0 4 * * *', timezone: 'UTC' }, T0).fingerprint
      expect(cronA).not.toBe(cronB)
      const cronTz = parseOk({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'Asia/Shanghai' }, T0).fingerprint
      expect(cronA).not.toBe(cronTz)

      const rruleT0 = parseOk({ rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', timezone: 'UTC' }, T0).fingerprint
      const rruleT1 = parseOk({ rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', timezone: 'UTC' }, T0 + 1000).fingerprint
      // Canonical rrule defaults dtstart to createdAt, and dtstart participates in the fingerprint.
      expect(rruleT0).not.toBe(rruleT1)
      const rruleFixedA = parseOk({ rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', dtstart_ms: T0, timezone: 'UTC' }, T0 + 999).fingerprint
      const rruleFixedB = parseOk({ rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', dtstart_ms: T0, timezone: 'UTC' }, T0 + 500_000).fingerprint
      expect(rruleFixedA).toBe(rruleFixedB)
      const rruleTz = parseOk({ rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', dtstart_ms: T0, timezone: 'America/New_York' }, T0).fingerprint
      expect(rruleFixedA).not.toBe(rruleTz)

      const onceA = parseOk({ schedule_type: 'once', once_by_ms: T0 + 1000, timezone: 'UTC' }, T0).fingerprint
      const onceB = parseOk({ schedule_type: 'once', once_by_ms: T0 + 2000, timezone: 'UTC' }, T0).fingerprint
      expect(onceA).not.toBe(onceB)

      const intervalA = parseOk({ schedule_type: 'interval', schedule_expr: '30m', timezone: 'UTC' }, T0).fingerprint
      const intervalB = parseOk({ schedule_type: 'interval', schedule_expr: '31m', timezone: 'UTC' }, T0).fingerprint
      expect(intervalA).not.toBe(intervalB)
      const eventA = parseOk({ schedule_type: 'event', timezone: 'UTC' }, T0).fingerprint
      const eventB = parseOk({ schedule_type: 'event', timezone: 'UTC' }, T0).fingerprint
      expect(eventA).toBe(eventB)
    })
  })

  describe('A9: timezone / DST next and latest occurrences', () => {
    it('cron DAILY 03:00 across Asia/Shanghai vs America/New_York (EST -> EDT)', () => {
      const sh = parseOk({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'Asia/Shanghai' })
      const ny = parseOk({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'America/New_York' })
      const anchor = Date.UTC(2026, 0, 4, 12, 0, 0)
      // Shanghai has no DST: 03:00 CST = 19:00Z previous day.
      expect(nextOccurrenceAfter(sh, anchor)).toBe(Date.UTC(2026, 0, 4, 19, 0, 0))
      expect(nextOccurrenceAfter(sh, Date.UTC(2026, 0, 4, 19, 0, 0))).toBe(Date.UTC(2026, 0, 5, 19, 0, 0))
      // New York Jan 5 03:00 EST = 08:00Z.
      expect(nextOccurrenceAfter(ny, anchor)).toBe(Date.UTC(2026, 0, 5, 8, 0, 0))

      // Spring forward 2026-03-08: 03:00 EDT = 07:00Z (not 08:00Z).
      expect(nextOccurrenceAfter(ny, Date.UTC(2026, 2, 7, 0, 0, 0))).toBe(Date.UTC(2026, 2, 7, 8, 0, 0))
      expect(nextOccurrenceAfter(ny, Date.UTC(2026, 2, 8, 0, 0, 0))).toBe(Date.UTC(2026, 2, 8, 7, 0, 0))
      expect(nextOccurrenceAfter(ny, Date.UTC(2026, 2, 8, 7, 0, 0))).toBe(Date.UTC(2026, 2, 9, 7, 0, 0))
    })

    it('timezone override parameter wins over the schedule timezone and invalid override fails closed', () => {
      const utc = parseOk({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'UTC' })
      const anchor = Date.UTC(2026, 0, 4, 12, 0, 0)
      expect(nextOccurrenceAfter(utc, anchor)).toBe(Date.UTC(2026, 0, 5, 3, 0, 0))
      expect(nextOccurrenceAfter(utc, anchor, 'Asia/Shanghai')).toBe(Date.UTC(2026, 0, 4, 19, 0, 0))
      expect(nextOccurrenceAfter(utc, anchor, 'Not/A_Zone')).toBeNull()
      expect(latestOccurrenceAtOrBefore(utc, anchor, Date.UTC(2026, 0, 5, 4, 0, 0), 'Asia/Shanghai')).toBe(
        Date.UTC(2026, 0, 4, 19, 0, 0)
      )
    })

    it('RRULE DAILY/WEEKLY/HOURLY use the schedule timezone', () => {
      const dailyNy = parseOk(
        { rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', dtstart_ms: 0, timezone: 'America/New_York' },
        T0
      )
      expect(nextOccurrenceAfter(dailyNy, Date.UTC(2026, 2, 7, 12, 0, 0))).toBe(Date.UTC(2026, 2, 8, 7, 0, 0))

      const weeklySh = parseOk(
        { rrule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', dtstart_ms: 0, timezone: 'Asia/Shanghai' },
        T0
      )
      // 2026-01-04T00:00Z is Sunday 08:00 CST -> next Monday 09:00 CST = Monday 01:00Z.
      expect(nextOccurrenceAfter(weeklySh, Date.UTC(2026, 0, 4, 0, 0, 0))).toBe(Date.UTC(2026, 0, 5, 1, 0, 0))

      const hourlySh = parseOk(
        { rrule: 'FREQ=HOURLY;BYMINUTE=0,30', dtstart_ms: 0, timezone: 'Asia/Shanghai' },
        T0
      )
      // 00:00Z = 08:00 CST -> next half-hour slot 08:30 CST = 00:30Z.
      expect(nextOccurrenceAfter(hourlySh, Date.UTC(2026, 0, 1, 0, 0, 0))).toBe(Date.UTC(2026, 0, 1, 0, 30, 0))
    })

    it('rrule dtstart gates occurrences (nothing before dtstart, dtstart inclusive when it matches)', () => {
      const dtstart = Date.UTC(2026, 0, 3, 3, 0, 0)
      const schedule = parseOk({ rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', dtstart_ms: dtstart, timezone: 'UTC' }, T0)
      expect(nextOccurrenceAfter(schedule, Date.UTC(2026, 0, 1, 0, 0, 0))).toBe(dtstart)
      expect(nextOccurrenceAfter(schedule, dtstart - 1)).toBe(dtstart)
      expect(nextOccurrenceAfter(schedule, dtstart)).toBe(dtstart + DAY)
      expect(latestOccurrenceAtOrBefore(schedule, Date.UTC(2026, 0, 1, 0, 0, 0), dtstart - 1)).toBeNull()
      expect(latestOccurrenceAtOrBefore(schedule, Date.UTC(2026, 0, 1, 0, 0, 0), dtstart)).toBe(dtstart)
    })
  })

  describe('A10/A11: latest occurrence after downtime + iteration guard', () => {
    it('A10: 72h downtime DAILY 03:00 catches up only the latest occurrence', () => {
      const day0 = Date.UTC(2026, 0, 1, 0, 0, 0)
      const now = Date.UTC(2026, 0, 4, 10, 0, 0) // day3 10:00
      const rruleSchedule = parseOk(
        { rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', dtstart_ms: day0, timezone: 'UTC' },
        day0
      )
      const cronSchedule = parseOk({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'UTC' }, day0)

      for (const schedule of [rruleSchedule, cronSchedule]) {
        expect(nextOccurrenceAfter(schedule, day0)).toBe(Date.UTC(2026, 0, 1, 3, 0, 0))
        expect(latestOccurrenceAtOrBefore(schedule, day0, now)).toBe(Date.UTC(2026, 0, 4, 3, 0, 0))
        // Must not report earlier missed days.
        expect(latestOccurrenceAtOrBefore(schedule, day0, now)).not.toBe(Date.UTC(2026, 0, 1, 3, 0, 0))
        expect(latestOccurrenceAtOrBefore(schedule, day0, now)).not.toBe(Date.UTC(2026, 0, 2, 3, 0, 0))
        expect(latestOccurrenceAtOrBefore(schedule, day0, now)).not.toBe(Date.UTC(2026, 0, 3, 3, 0, 0))
      }

      // Boundaries: at anchor -> null; exactly at occurrence -> inclusive; 1ms before -> previous.
      expect(latestOccurrenceAtOrBefore(cronSchedule, day0, day0)).toBeNull()
      expect(latestOccurrenceAtOrBefore(cronSchedule, day0, Date.UTC(2026, 0, 1, 3, 0, 0))).toBe(Date.UTC(2026, 0, 1, 3, 0, 0))
      expect(latestOccurrenceAtOrBefore(cronSchedule, day0, Date.UTC(2026, 0, 1, 3, 0, 0) - 1)).toBeNull()
      expect(latestOccurrenceAtOrBefore(cronSchedule, day0, Date.UTC(2026, 0, 2, 2, 59, 59, 999))).toBe(Date.UTC(2026, 0, 1, 3, 0, 0))
    })

    it('A11: HOURLY 100 days (4800 iterations) returns latest without tripping the cap', () => {
      const anchor = Date.UTC(2026, 0, 1, 0, 0, 0)
      const schedule = parseOk({ rrule: 'FREQ=HOURLY;BYMINUTE=0,30', dtstart_ms: anchor, timezone: 'UTC' }, anchor)
      const now = anchor + 100 * DAY + 15 * 60_000
      expect(latestOccurrenceAtOrBefore(schedule, anchor, now)).toBe(anchor + 100 * DAY)
      expect(nextOccurrenceAfter(schedule, anchor)).toBe(anchor + 30 * 60_000)
      expect(latestOccurrenceAtOrBefore(schedule, anchor, anchor + 29 * 60_000)).toBeNull()
      expect(latestOccurrenceAtOrBefore(schedule, anchor, anchor + 30 * 60_000)).toBe(anchor + 30 * 60_000)
    })

    it('A11: pathological every-minute cron over 80 days exceeds 100_000 iterations -> null (no hang)', () => {
      const anchor = Date.UTC(2026, 0, 1, 0, 0, 0)
      const schedule = parseOk({ schedule_type: 'cron', schedule_expr: '* * * * *', timezone: 'UTC' }, anchor)
      const now = anchor + 80 * DAY // 115_200 minutes > MAX_OCCURRENCE_ITERATIONS
      const started = Date.now()
      expect(MAX_OCCURRENCE_ITERATIONS).toBe(100_000)
      expect(latestOccurrenceAtOrBefore(schedule, anchor, now)).toBeNull()
      // Just under the cap still returns the last occurrence.
      expect(latestOccurrenceAtOrBefore(schedule, anchor, anchor + MAX_OCCURRENCE_ITERATIONS * 60_000)).toBe(
        anchor + MAX_OCCURRENCE_ITERATIONS * 60_000
      )
      expect(Date.now() - started).toBeLessThan(30_000)
    }, 60_000)
  })

  describe('interval edge cases + defensive null handling', () => {
    it('interval next/latest arithmetic', () => {
      const schedule = parseOk({ schedule_type: 'interval', schedule_expr: '60s', timezone: 'UTC' }, T0)
      const anchor = 1_000_000
      expect(nextOccurrenceAfter(schedule, anchor)).toBe(anchor + 60_000)
      expect(latestOccurrenceAtOrBefore(schedule, anchor, anchor + 59_999)).toBeNull()
      expect(latestOccurrenceAtOrBefore(schedule, anchor, anchor + 60_000)).toBe(anchor + 60_000)
      expect(latestOccurrenceAtOrBefore(schedule, anchor, anchor + 150_000)).toBe(anchor + 120_000)
      expect(latestOccurrenceAtOrBefore(schedule, anchor, anchor)).toBeNull()
    })

    it('non-finite anchors / missing schedule return null instead of throwing', () => {
      const cron = parseOk({ schedule_type: 'cron', schedule_expr: '0 3 * * *', timezone: 'UTC' }, T0)
      expect(nextOccurrenceAfter(null, 0)).toBeNull()
      expect(nextOccurrenceAfter(undefined, 0)).toBeNull()
      expect(nextOccurrenceAfter(cron, Number.NaN)).toBeNull()
      expect(nextOccurrenceAfter(cron, Number.POSITIVE_INFINITY)).toBeNull()
      expect(latestOccurrenceAtOrBefore(null, 0, 1000)).toBeNull()
      expect(latestOccurrenceAtOrBefore(cron, Number.NaN, 1000)).toBeNull()
      expect(latestOccurrenceAtOrBefore(cron, 0, Number.NaN)).toBeNull()
      expect(latestOccurrenceAtOrBefore(cron, 2000, 1000)).toBeNull()
      const broken: CanonicalSchedule = { kind: 'cron', cronExpr: 'not a cron', timezone: 'UTC', fingerprint: '', unscheduled: false }
      expect(nextOccurrenceAfter(broken, 0, 'UTC')).toBeNull()
      expect(latestOccurrenceAtOrBefore(broken, 0, 1000, 'UTC')).toBeNull()
      const brokenInterval: CanonicalSchedule = { kind: 'interval', intervalMs: 0, timezone: 'UTC', fingerprint: '', unscheduled: false }
      expect(nextOccurrenceAfter(brokenInterval, 0)).toBeNull()
      expect(latestOccurrenceAtOrBefore(brokenInterval, 0, 1000)).toBeNull()
    })
  })

  describe('heldSpread / jitter pure computation (H1, H2, H6)', () => {
    it('computeHeldSpreadMs sums jitter + gate hold and caps at maxHeldSpreadMs', () => {
      const cases: Array<[{ baseJitterMs: number; wakeGateHoldMs: number; maxHeldSpreadMs: number }, number]> = [
        [{ baseJitterMs: 15_000, wakeGateHoldMs: 0, maxHeldSpreadMs: 120_000 }, 15_000], // H1 rng=0.5 spread=30s
        [{ baseJitterMs: 15_000, wakeGateHoldMs: 10_000, maxHeldSpreadMs: 120_000 }, 25_000], // H2
        [{ baseJitterMs: 15_000, wakeGateHoldMs: 200_000, maxHeldSpreadMs: 120_000 }, 120_000], // cap
        [{ baseJitterMs: 0, wakeGateHoldMs: 0, maxHeldSpreadMs: 0 }, 0], // H6
        [{ baseJitterMs: 0, wakeGateHoldMs: 0, maxHeldSpreadMs: 30_000 }, 0],
        [{ baseJitterMs: 30_000, wakeGateHoldMs: 0, maxHeldSpreadMs: 30_000 }, 30_000], // exact cap
        [{ baseJitterMs: -5, wakeGateHoldMs: -10, maxHeldSpreadMs: 30_000 }, 0],
        [{ baseJitterMs: Number.NaN, wakeGateHoldMs: 5_000, maxHeldSpreadMs: 30_000 }, 5_000],
        [{ baseJitterMs: 100, wakeGateHoldMs: Number.POSITIVE_INFINITY, maxHeldSpreadMs: 30_000 }, 100],
        [{ baseJitterMs: 100, wakeGateHoldMs: 50, maxHeldSpreadMs: Number.POSITIVE_INFINITY }, 0], // invalid cap fails closed
        [{ baseJitterMs: 100, wakeGateHoldMs: 50, maxHeldSpreadMs: -1 }, 0],
        [{ baseJitterMs: 3_500, wakeGateHoldMs: 5_000, maxHeldSpreadMs: 120_000 }, 8_500],
      ]
      for (const [input, expected] of cases) {
        expect(computeHeldSpreadMs(input), JSON.stringify(input)).toBe(expected)
      }
      expect(computeHeldSpreadMs(null as never)).toBe(0)
    })

    it('computeBaseJitterMs clamps rng and spread into [0, spreadMs]', () => {
      expect(computeBaseJitterMs(0.5, 30_000)).toBe(15_000)
      expect(computeBaseJitterMs(0, 30_000)).toBe(0)
      expect(computeBaseJitterMs(1, 30_000)).toBe(30_000)
      expect(computeBaseJitterMs(-1, 30_000)).toBe(0)
      expect(computeBaseJitterMs(2, 30_000)).toBe(30_000)
      expect(computeBaseJitterMs(0.5, 0)).toBe(0)
      expect(computeBaseJitterMs(0.5, -100)).toBe(0)
      expect(computeBaseJitterMs(Number.NaN, 30_000)).toBe(0)
      expect(computeBaseJitterMs(0.333, Number.NaN)).toBe(0)
    })
  })
})