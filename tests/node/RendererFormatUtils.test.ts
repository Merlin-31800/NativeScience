import { describe, expect, it } from 'vitest'
import {
  formatBytes,
  formatDateTime,
  formatDateTimeUtc,
  formatRelativeTime,
  normalizeBytes
} from '../../src/renderer/src/utils/format'

const T = Date.UTC(2026, 11, 20, 10, 2, 3)

describe('renderer utils/format: formatBytes', () => {
  it('preserves existing default precision and MB ceiling', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1)).toBe('1 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1024)).toBe('1.0 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(1024 * 1024 - 1)).toBe('1024.0 KB')
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB')
    expect(formatBytes(1024 * 1024 + 512 * 1024)).toBe('1.5 MB')
    expect(formatBytes(5 * 1024 ** 3)).toBe('5120.0 MB')
  })

  it('supports explicit base, precision, per-unit precision, maxUnit and separator', () => {
    expect(formatBytes(1500, { base: 1000 })).toBe('1.5 KB')
    expect(formatBytes(1_000_000, { base: 1000 })).toBe('1.0 MB')
    expect(formatBytes(1536, { precision: 0 })).toBe('2 KB')
    expect(formatBytes(1536, { precision: 2 })).toBe('1.50 KB')
    expect(formatBytes(1536, { unitPrecision: { KB: 0 } })).toBe('2 KB')
    expect(formatBytes(1536, { unitPrecision: { KB: 0 }, separator: '' })).toBe('2KB')
    expect(formatBytes(1024 * 1024 + 512 * 1024, { unitPrecision: { KB: 0 }, separator: '' })).toBe('1.5MB')
    expect(formatBytes(5 * 1024 ** 3, { maxUnit: 'GB' })).toBe('5.0 GB')
    expect(formatBytes(2 * 1024 ** 4, { maxUnit: 'TB' })).toBe('2.0 TB')
    expect(formatBytes(2048, { maxUnit: 'B' })).toBe('2048 B')
    expect(formatBytes(1024 * 1024, { unknownText: 'N/A' })).toBe('1.0 MB')
  })

  it('preserves files-skill compact sizes at unit boundaries', () => {
    const filesSkillSizeOptions = { unitPrecision: { KB: 0 }, separator: '' } as const
    expect(formatBytes(0, filesSkillSizeOptions)).toBe('0B')
    expect(formatBytes(1023, filesSkillSizeOptions)).toBe('1023B')
    expect(formatBytes(1024, filesSkillSizeOptions)).toBe('1KB')
    expect(formatBytes(1024 * 1024 - 1, filesSkillSizeOptions)).toBe('1024KB')
    expect(formatBytes(1024 * 1024, filesSkillSizeOptions)).toBe('1.0MB')
  })

  it('normalizes defensive inputs and returns stable placeholders for invalid values', () => {
    expect(normalizeBytes(0)).toBe(0)
    expect(normalizeBytes(1536)).toBe(1536)
    expect(normalizeBytes(' 2048 ')).toBe(2048)
    expect(normalizeBytes('unknown')).toBeNull()
    expect(normalizeBytes(-1)).toBeNull()
    expect(normalizeBytes('abc')).toBeNull()

    expect(formatBytes('1024')).toBe('1.0 KB')
    expect(formatBytes(' 2048 ')).toBe('2.0 KB')
    expect(formatBytes(null)).toBe('—')
    expect(formatBytes(undefined)).toBe('—')
    expect(formatBytes('unknown')).toBe('—')
    expect(formatBytes('UNKNOWN')).toBe('—')
    expect(formatBytes('')).toBe('—')
    expect(formatBytes('   ')).toBe('—')
    expect(formatBytes('abc')).toBe('—')
    expect(formatBytes(-1)).toBe('—')
    expect(formatBytes(-0.5)).toBe('—')
    expect(formatBytes(Number.NaN)).toBe('—')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('—')
    expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe('—')
    expect(formatBytes({}, { unknownText: 'N/A' })).toBe('N/A')
    expect(formatBytes([], { unknownText: 'N/A' })).toBe('N/A')
  })
})

describe('renderer utils/format: formatDateTime / formatDateTimeUtc', () => {
  it('supports ms/sec timestamps, ISO strings and UTC audit output', () => {
    expect(formatDateTimeUtc(T)).toBe('2026-12-20 10:02:03')
    expect(formatDateTime(T, { pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe('2026-12-20 10:02:03')
    expect(formatDateTime(T / 1000, { pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe('2026-12-20 10:02:03')
    expect(formatDateTime('2026-12-20T10:02:03.000Z', { pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe(
      '2026-12-20 10:02:03'
    )
    expect(formatDateTime('2026-12-20T18:02:03+08:00', { pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe(
      '2026-12-20 10:02:03'
    )
    // Naive ISO strings are interpreted as UTC, never host-local implicit time.
    expect(formatDateTime('2026-12-20 10:02:03', { pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe(
      '2026-12-20 10:02:03'
    )
    expect(formatDateTime(new Date(T), { pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe('2026-12-20 10:02:03')
  })

  it('honors explicit timeZone and pattern tokens', () => {
    expect(formatDateTime(T, { timeZone: 'Asia/Shanghai', pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe(
      '2026-12-20 18:02:03'
    )
    expect(formatDateTime(T, { timeZone: 'America/New_York', pattern: 'YYYY-MM-DD HH:mm:ss' })).toBe(
      '2026-12-20 05:02:03'
    )
    expect(formatDateTime(T, { pattern: 'YY/MM/DD HH:mm' })).toBe('26/12/20 10:02')
    expect(formatDateTime(T, { pattern: 'MM/DD HH:mm' })).toBe('12/20 10:02')
    expect(formatDateTime(T, { pattern: 'M-DD H:m:s' })).toBe('12-20 10:2:3')
    expect(formatDateTimeUtc(T, { pattern: 'YYYY/MM/DD HH:mm' })).toBe('2026/12/20 10:02')
  })

  it('defaults to explicit UTC locale rendering and supports opt-in local zone', () => {
    const date = new Date(T)
    expect(formatDateTime(T)).toBe(date.toLocaleString('zh-CN', { timeZone: 'UTC', hour12: false }))
    expect(formatDateTime(T, { locale: 'en-US', timeZone: 'UTC', hour12: true })).toBe(
      date.toLocaleString('en-US', { timeZone: 'UTC', hour12: true })
    )
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(formatDateTime(T, { timeZone: 'local' })).toBe(
      date.toLocaleString('zh-CN', { timeZone: localZone, hour12: false })
    )
  })

  it('returns a stable fallback for invalid values', () => {
    expect(formatDateTime(null)).toBe('—')
    expect(formatDateTime(undefined)).toBe('—')
    expect(formatDateTime('')).toBe('—')
    expect(formatDateTime('not-a-date')).toBe('—')
    expect(formatDateTime(Number.NaN)).toBe('—')
    expect(formatDateTime(Number.POSITIVE_INFINITY)).toBe('—')
    expect(formatDateTime(T, { timeZone: 'Not/AZone' })).toBe('—')
    expect(formatDateTimeUtc('bad', { fallback: 'N/A' })).toBe('N/A')
  })
})

describe('renderer utils/format: formatRelativeTime', () => {
  it('matches Sidebar zh/en relative buckets and boundaries', () => {
    expect(formatRelativeTime(T, { locale: 'zh', now: T })).toBe('刚刚')
    expect(formatRelativeTime(T, { locale: 'en', now: T })).toBe('now')
    expect(formatRelativeTime(T - 59_999, { locale: 'zh', now: T })).toBe('刚刚')
    expect(formatRelativeTime(T - 60_000, { locale: 'zh', now: T })).toBe('1分钟')
    expect(formatRelativeTime(T - 60_000, { locale: 'en', now: T })).toBe('1m')
    expect(formatRelativeTime(T - 5 * 60_000, { locale: 'zh', now: T })).toBe('5分钟')
    expect(formatRelativeTime(T - 5 * 60_000, { locale: 'en', now: T })).toBe('5m')
    expect(formatRelativeTime(T - 59 * 60_000 - 59_999, { locale: 'zh', now: T })).toBe('59分钟')
    expect(formatRelativeTime(T - 60 * 60_000, { locale: 'zh', now: T })).toBe('1小时')
    expect(formatRelativeTime(T - 60 * 60_000, { locale: 'en', now: T })).toBe('1h')
    expect(formatRelativeTime(T - 23 * 3600_000, { locale: 'zh', now: T })).toBe('23小时')
    expect(formatRelativeTime(T - 24 * 3600_000, { locale: 'zh', now: T })).toBe('1天')
    expect(formatRelativeTime(T - 24 * 3600_000, { locale: 'en', now: T })).toBe('1d')
    expect(formatRelativeTime(T - 3 * 86400_000, { locale: 'zh', now: T })).toBe('3天')
    expect(formatRelativeTime(T - 3 * 86400_000, { locale: 'en', now: T })).toBe('3d')
    // Future timestamps clamp to the just-now bucket (preserves Sidebar semantics).
    expect(formatRelativeTime(T + 120_000, { locale: 'zh', now: T })).toBe('刚刚')
    expect(formatRelativeTime(T + 120_000, { locale: 'en', now: T })).toBe('now')
  })

  it('accepts seconds/milliseconds/ISO, explicit locale and injected now', () => {
    expect(formatRelativeTime((T - 5 * 60_000) / 1000, { locale: 'zh', now: T })).toBe('5分钟')
    expect(formatRelativeTime(new Date(T - 5 * 60_000).toISOString(), { locale: 'en', now: T })).toBe('5m')
    expect(formatRelativeTime(T - 5 * 60_000, { locale: 'zh-CN', now: T / 1000 })).toBe('5分钟')
    expect(formatRelativeTime(T - 5 * 60_000, { now: T })).toBe('5分钟') // default locale zh
    expect(formatRelativeTime(T - 5 * 60_000, { locale: 'en-US', now: T })).toBe('5m')
  })

  it('returns stable fallback for missing/invalid input while keeping Sidebar empty behavior configurable', () => {
    expect(formatRelativeTime(null, { now: T })).toBe('—')
    expect(formatRelativeTime(undefined, { now: T })).toBe('—')
    expect(formatRelativeTime('bad', { now: T })).toBe('—')
    expect(formatRelativeTime('', { now: T, fallback: '' })).toBe('')
    expect(formatRelativeTime(null, { now: T, fallback: '' })).toBe('')
    expect(formatRelativeTime('bad', { now: T, fallback: '' })).toBe('')
    expect(formatRelativeTime(T, { now: 'bad' })).toBe('—')
  })
})