/**
 * J2O (B-10 phase 1): renderer-only display formatting utilities.
 *
 * Pure shared helpers (no main-process / Node-only imports) so both NativeScience
 * components and Cats panels render byte sizes, dates and relative times through
 * one implementation. Business semantics such as token usage calculation
 * (`utils/messageUsage.ts`) stay outside this module.
 */

export type ByteUnit = 'B' | 'KB' | 'MB' | 'GB' | 'TB'

const BYTE_UNITS: readonly ByteUnit[] = ['B', 'KB', 'MB', 'GB', 'TB']

export interface FormatBytesOptions {
  /** Unit base, default 1024. Pass 1000 only for decimal SI display. */
  base?: number
  /** Decimal places for scaled units (KB/MB/GB/TB), default 1. Precision 0 rounds. */
  precision?: number
  /** Per-unit precision overrides, e.g. `{ KB: 0 }` for rounded KB display. */
  unitPrecision?: Partial<Record<Exclude<ByteUnit, 'B'>, number>>
  /** Largest unit to climb to, default 'MB' (preserves existing UI output). */
  maxUnit?: ByteUnit
  /** Separator between number and unit, default ' '. Pass '' for compact text. */
  separator?: string
  /** Stable placeholder for null/undefined/unknown/negative/invalid input, default '—'. */
  unknownText?: string
}

/**
 * Defensive byte-count normalizer. Accepts finite non-negative numbers or
 * numeric strings; rejects null/undefined/'unknown'/negative/NaN/Infinity.
 */
export function normalizeBytes(input: unknown): number | null {
  if (typeof input === 'number') {
    return Number.isFinite(input) && input >= 0 ? input : null
  }
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed || trimmed.toLowerCase() === 'unknown') return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

/**
 * Format a byte count. Defaults mirror the existing renderer formatters:
 * `1023 B`, `1.5 KB`, `2.0 MB`, and no automatic climb above MB unless `maxUnit`
 * is raised. Invalid/negative/unknown values return `unknownText` (`'—'`).
 */
export function formatBytes(bytes: unknown, opts: FormatBytesOptions = {}): string {
  const unknownText = opts.unknownText ?? '—'
  const value = normalizeBytes(bytes)
  if (value === null) return unknownText

  const base =
    typeof opts.base === 'number' && Number.isFinite(opts.base) && opts.base > 1 ? opts.base : 1024
  const maxUnit = opts.maxUnit && BYTE_UNITS.includes(opts.maxUnit) ? opts.maxUnit : 'MB'
  const maxIndex = BYTE_UNITS.indexOf(maxUnit)
  const separator = opts.separator ?? ' '

  let scaled = value
  let unitIndex = 0
  while (scaled >= base && unitIndex < maxIndex) {
    scaled = scaled / base
    unitIndex += 1
  }

  const unit = BYTE_UNITS[unitIndex]
  if (unitIndex === 0) return `${scaled}${separator}${unit}`

  const precisionValue = opts.unitPrecision?.[unit as Exclude<ByteUnit, 'B'>] ?? opts.precision ?? 1
  const precision =
    typeof precisionValue === 'number' && Number.isFinite(precisionValue) && precisionValue >= 0
      ? Math.min(6, Math.floor(precisionValue))
      : 1
  const rendered = precision === 0 ? String(Math.round(scaled)) : scaled.toFixed(precision)
  return `${rendered}${separator}${unit}`
}

export interface FormatDateTimeOptions {
  /** Explicit locale for the default (non-pattern) rendering, default 'zh-CN'. */
  locale?: string
  /** Explicit IANA time zone, 'UTC' or 'local' (opt-in to host local zone); default 'UTC'. */
  timeZone?: string
  /** Optional pattern with tokens YYYY, YY, MM/M, DD/D, HH/H, mm/m, ss/s. */
  pattern?: string
  /** Whether default locale rendering uses 12-hour clock, default false. */
  hour12?: boolean
  /** Stable placeholder for invalid input, default '—'. */
  fallback?: string
}

// Values below this are interpreted as Unix seconds, above as Unix milliseconds.
// Current second timestamps (~1.7e9) and millisecond timestamps (~1.7e12) are well separated.
const SECONDS_THRESHOLD = 1e11

const NAIVE_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/

function parseDateInput(input: unknown): Date | null {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : new Date(input.getTime())
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null
    const ms = Math.abs(input) < SECONDS_THRESHOLD ? input * 1000 : input
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date
  }
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text) return null
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return parseDateInput(Number(text))
    // Naive ISO timestamps without an offset are treated as UTC so default
    // output never changes with the host time zone.
    const naive = NAIVE_DATE_PATTERN.exec(text)
    if (naive) {
      const iso = `${naive[1]}-${naive[2]}-${naive[3]}T${naive[4] ?? '00'}:${naive[5] ?? '00'}:${
        naive[6] ?? '00'
      }.${(naive[7] ?? '0').padEnd(3, '0')}Z`
      const date = new Date(iso)
      return Number.isNaN(date.getTime()) ? null : date
    }
    const parsed = Date.parse(text)
    if (Number.isNaN(parsed)) return null
    const date = new Date(parsed)
    return Number.isNaN(date.getTime()) ? null : date
  }
  return null
}

function resolveTimeZone(timeZone?: string): string {
  if (!timeZone) return 'UTC'
  if (timeZone.toLowerCase() === 'local') {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  }
  return timeZone
}

interface DateParts {
  YYYY: string
  YY: string
  MM: string
  M: string
  DD: string
  D: string
  HH: string
  H: string
  mm: string
  m: string
  ss: string
  s: string
}

function getDateParts(date: Date, timeZone: string): DateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  })
  const map: Record<string, string> = {}
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  const year = map.year ?? '0000'
  const month = map.month ?? '01'
  const day = map.day ?? '01'
  const hour = map.hour ?? '00'
  const minute = map.minute ?? '00'
  const second = map.second ?? '00'
  return {
    YYYY: year,
    YY: year.slice(-2),
    MM: month,
    M: String(Number(month)),
    DD: day,
    D: String(Number(day)),
    HH: hour,
    H: String(Number(hour)),
    mm: minute,
    m: String(Number(minute)),
    ss: second,
    s: String(Number(second))
  }
}

/**
 * Format a timestamp in an explicit time zone (UTC by default). Supports ms/s
 * timestamps, Date objects and ISO strings. Invalid input returns `fallback`.
 */
export function formatDateTime(input: unknown, opts: FormatDateTimeOptions = {}): string {
  const fallback = opts.fallback ?? '—'
  const date = parseDateInput(input)
  if (!date) return fallback
  try {
    const timeZone = resolveTimeZone(opts.timeZone)
    if (opts.pattern) {
      const parts = getDateParts(date, timeZone)
      return opts.pattern.replace(/YYYY|YY|MM|M|DD|D|HH|H|mm|m|ss|s/g, token => {
        return parts[token as keyof DateParts] ?? token
      })
    }
    return date.toLocaleString(opts.locale ?? 'zh-CN', {
      timeZone,
      hour12: opts.hour12 ?? false
    })
  } catch {
    return fallback
  }
}

/**
 * UTC audit timestamp (`YYYY-MM-DD HH:mm:ss` by default) used by approval history;
 * independent from the host locale/time zone.
 */
export function formatDateTimeUtc(
  input: unknown,
  opts: Omit<FormatDateTimeOptions, 'timeZone' | 'pattern'> & { pattern?: string } = {}
): string {
  return formatDateTime(input, {
    ...opts,
    timeZone: 'UTC',
    pattern: opts.pattern ?? 'YYYY-MM-DD HH:mm:ss'
  })
}

export interface FormatRelativeTimeOptions {
  /** Explicit locale: strings starting with 'zh' use Chinese, others English; default 'zh'. */
  locale?: string
  /** Injectable clock for tests/business calls; defaults to current time. */
  now?: unknown
  /** Stable value for null/undefined/invalid input, default '—'. */
  fallback?: string
}

/**
 * Relative time with Sidebar-compatible wording:
 * zh: 刚刚 / N分钟 / N小时 / N天; en: now / Nm / Nh / Nd.
 * Future timestamps clamp to the just-now bucket, matching the previous Sidebar behavior.
 */
export function formatRelativeTime(input: unknown, opts: FormatRelativeTimeOptions = {}): string {
  const fallback = opts.fallback ?? '—'
  const date = parseDateInput(input)
  if (!date) return fallback
  const nowDate = opts.now === undefined ? new Date() : parseDateInput(opts.now)
  if (!nowDate) return fallback

  const diffMs = Math.max(0, nowDate.getTime() - date.getTime())
  const mins = Math.floor(diffMs / 60_000)
  const zh = (opts.locale ?? 'zh').toLowerCase().startsWith('zh')
  if (mins < 1) return zh ? '刚刚' : 'now'
  if (mins < 60) return zh ? `${mins}分钟` : `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return zh ? `${hours}小时` : `${hours}h`
  const days = Math.floor(hours / 24)
  return zh ? `${days}天` : `${days}d`
}