import { Cron } from 'croner'

/**
 * P0B Phase 3 pure scheduling core for host-owned automation scheduling.
 *
 * This module is intentionally side-effect free: no I/O, no timers, no `Date.now()`
 * reads. Every function receives an explicit anchor/created/now timestamp in epoch
 * milliseconds so the runner and table-driven tests stay deterministic.
 *
 * Scope:
 * - 5-field cron (Orca constraints: field whitelist/range/step/list, JAN..DEC and
 *   SUN..SAT plus 2-letter weekday names, day-of-week 7 -> 0 normalization, max 2048
 *   chars), evaluated by croner 11 with an IANA `timezone`.
 * - Restricted RRULE: only `FREQ=HOURLY` + BYMINUTE, `FREQ=DAILY` + BYHOUR/BYMINUTE,
 *   `FREQ=WEEKLY` + BYDAY/BYHOUR/BYMINUTE. `RRULE:` prefix, DTSTART, UNTIL, COUNT
 *   and any unknown key are rejected. INTERVAL=1 / BYSECOND=0 / WKST=* are tolerated.
 * - Unscheduled sentinel (`FREQ=DAILY;BYHOUR=0;BYMINUTE=0` + dtstart Date.UTC(9999,0,1)).
 * - `once` (`once.by > createdAt && <= createdAt + 360d`, default createdAt + 7d).
 * - Legacy Cats schedule types (`daily`, `cron`, `interval`, `event`) read-only compat.
 * - next / latest occurrence computation and heldSpread pure arithmetic.
 *
 * Evaluation note: croner is used for cron and for RRULE DAILY/WEEKLY (cron
 * expression derived from BYMINUTE/BYHOUR/BYDAY) as well as HOURLY (`BYMINUTE * * * *`),
 * so DST transitions in an IANA timezone follow croner's semantics. During a DST
 * spring-forward gap a non-existent local wall time is shifted forward by croner;
 * during a fall-back repeated hour only one occurrence is emitted. These are known
 * approximations documented in the batch report.
 */

export const AUTOMATION_SCHEDULE_MAX_LENGTH = 2048
export const ONCE_DEFAULT_HORIZON_MS = 7 * 86_400_000
export const ONCE_MAX_HORIZON_MS = 360 * 86_400_000
export const UNSCHEDULED_SENTINEL_RRULE = 'FREQ=DAILY;BYHOUR=0;BYMINUTE=0'
export const UNSCHEDULED_SENTINEL_DTSTART_MS = Date.UTC(9999, 0, 1)
/** Hard iteration cap for latestOccurrenceAtOrBefore (pathological cron expressions). */
export const MAX_OCCURRENCE_ITERATIONS = 100_000

export type CanonicalScheduleKind = 'cron' | 'rrule' | 'once' | 'interval' | 'event' | 'unscheduled'

export type CanonicalRRuleFreq = 'HOURLY' | 'DAILY' | 'WEEKLY'

export interface CanonicalRRule {
  freq: CanonicalRRuleFreq
  byMinute: number[]
  /** Empty for HOURLY (every hour is implied); sorted 0..23 otherwise. */
  byHour: number[]
  /** Present (non-empty, sorted, 0=Sunday..6=Saturday) only for WEEKLY. */
  byDay?: number[]
  interval: 1
}

export interface CanonicalSchedule {
  kind: CanonicalScheduleKind
  /** kind=cron: normalized 5-field numeric cron expression. */
  cronExpr?: string
  /** kind=rrule or kind=unscheduled (sentinel keeps its canonical rule). */
  rrule?: CanonicalRRule
  /** IANA timezone name; defaults to the host system timezone. */
  timezone: string
  /** kind=rrule / unscheduled: independent dtstart in epoch ms. */
  dtstartMs?: number
  /** kind=once: epoch ms at which the single occurrence fires. */
  onceByMs?: number
  /** kind=interval: Cats legacy extension interval in ms. */
  intervalMs?: number
  /** sha256 over the canonical fields (including timezone/dtstart/onceBy). */
  fingerprint: string
  /** true only for the unscheduled sentinel. */
  unscheduled: boolean
}

export interface ScheduleParseError {
  ok: false
  code: string
  message: string
}

export interface ScheduleParseSuccess {
  ok: true
  schedule: CanonicalSchedule
}

export type ScheduleParseResult = ScheduleParseSuccess | ScheduleParseError

/**
 * Loose definition shape accepted from the sidecar automation meta JSON. Both the
 * canonical snake_case fields and camelCase aliases are accepted so the shared parser
 * can be used directly on host records without adapter glue.
 */
export interface AutomationScheduleDefinition {
  schedule_type?: unknown
  schedule_expr?: unknown
  scheduleType?: unknown
  scheduleExpr?: unknown
  rrule?: unknown
  timezone?: unknown
  dtstart_ms?: unknown
  dtstartMs?: unknown
  once_by_ms?: unknown
  onceByMs?: unknown
  once?: unknown
  kind?: unknown
  unscheduled?: unknown
}

// ---------------------------------------------------------------------------
// Pure SHA-256 (synchronous, no node:crypto so shared code stays renderer-safe)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

/** Standard FIPS 180-4 SHA-256 over UTF-8 text; returns lowercase hex. */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const buffer = new Uint8Array(paddedLen)
  buffer.set(bytes)
  buffer[bytes.length] = 0x80
  const view = new DataView(buffer.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(part => part.toString(16).padStart(8, '0'))
    .join('')
}

// ---------------------------------------------------------------------------
// Timezone helpers
// ---------------------------------------------------------------------------

export function defaultTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof tz === 'string' && tz.trim() ? tz : 'UTC'
  } catch {
    return 'UTC'
  }
}

export function isValidTimeZone(timezone: unknown): timezone is string {
  if (typeof timezone !== 'string') return false
  const trimmed = timezone.trim()
  if (!trimmed || trimmed.length > 128 || /\s/.test(trimmed)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    return true
  } catch {
    return false
  }
}

function resolveDefinitionTimeZone(
  raw: unknown
): { ok: true; timezone: string } | { ok: false; code: string; message: string } {
  if (raw === undefined || raw === null) return { ok: true, timezone: defaultTimeZone() }
  if (typeof raw !== 'string') {
    return { ok: false, code: 'invalid_timezone', message: 'timezone must be an IANA timezone string' }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, timezone: defaultTimeZone() }
  if (!isValidTimeZone(trimmed)) {
    return { ok: false, code: 'invalid_timezone', message: `Unknown IANA timezone "${trimmed}"` }
  }
  return { ok: true, timezone: trimmed }
}

// ---------------------------------------------------------------------------
// 5-field cron: Orca validation + numeric canonicalization
// ---------------------------------------------------------------------------

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
}

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  SU: 0,
  MON: 1,
  MO: 1,
  TUE: 2,
  TU: 2,
  WED: 3,
  WE: 3,
  THU: 4,
  TH: 4,
  FRI: 5,
  FR: 5,
  SAT: 6,
  SA: 6,
}

interface CronFieldSpec {
  label: string
  min: number
  /** Numeric upper bound accepted in input (day-of-week accepts 7 as an alias of 0). */
  max: number
  /** Upper bound used when expanding wildcards/ranges into canonical values. */
  expandMax: number
  names?: Record<string, number>
  normalizeValue?: (value: number) => number
}

const CRON_FIELD_SPECS: CronFieldSpec[] = [
  { label: 'minute', min: 0, max: 59, expandMax: 59 },
  { label: 'hour', min: 0, max: 23, expandMax: 23 },
  { label: 'day-of-month', min: 1, max: 31, expandMax: 31 },
  { label: 'month', min: 1, max: 12, expandMax: 12, names: MONTH_NAMES },
  {
    label: 'day-of-week',
    min: 0,
    max: 7,
    expandMax: 6,
    names: DOW_NAMES,
    normalizeValue: value => (value === 7 ? 0 : value),
  },
]

type TextResult = { ok: true; value: string } | { ok: false; code: string; message: string }

function cronError(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message }
}

function parseCronAtom(raw: string, spec: CronFieldSpec, fieldIndex: number): { ok: true; value: number } | { ok: false; code: string; message: string } {
  if (/^\d+$/.test(raw)) {
    const value = Number(raw)
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      return cronError(
        'invalid_cron_range',
        `${spec.label} value "${raw}" out of range (${spec.min}-${spec.max}) at position ${fieldIndex + 1}`
      )
    }
    return { ok: true, value }
  }
  if (spec.names) {
    const name = raw.toUpperCase()
    if (Object.prototype.hasOwnProperty.call(spec.names, name)) {
      const value = spec.names[name]
      if (value < spec.min || value > spec.max) {
        return cronError('invalid_cron_value', `Unsupported ${spec.label} name "${raw}" at position ${fieldIndex + 1}`)
      }
      return { ok: true, value }
    }
  }
  return cronError('invalid_cron_value', `Invalid ${spec.label} token "${raw}" at position ${fieldIndex + 1}`)
}

function normalizeCronField(raw: string, fieldIndex: number): TextResult {
  const spec = CRON_FIELD_SPECS[fieldIndex]
  if (!raw) return cronError('invalid_cron_field', `Empty cron field at position ${fieldIndex + 1}`)

  const segments = raw.split(',')
  if (segments.length > 128) {
    return cronError('invalid_cron_field', `Too many list items in ${spec.label} field at position ${fieldIndex + 1}`)
  }

  let sawStarSegment = false
  const values = new Set<number>()

  for (const segmentRaw of segments) {
    const segment = segmentRaw.trim()
    if (!segment) return cronError('invalid_cron_field', `Empty list item in cron field "${raw}" at position ${fieldIndex + 1}`)

    const slashParts = segment.split('/')
    if (slashParts.length > 2) {
      return cronError('invalid_cron_step', `Invalid step syntax in cron field "${raw}" at position ${fieldIndex + 1}`)
    }
    const base = slashParts[0]
    let step: number | null = null
    if (slashParts.length === 2) {
      const stepRaw = slashParts[1]
      if (!/^\d+$/.test(stepRaw)) {
        return cronError('invalid_cron_step', `Invalid step "${stepRaw}" in cron field "${raw}" at position ${fieldIndex + 1}`)
      }
      step = Number(stepRaw)
      if (!Number.isInteger(step) || step < 1 || step > 1_000_000) {
        return cronError('invalid_cron_step', `Step must be >= 1 in cron field "${raw}" at position ${fieldIndex + 1}`)
      }
    }

    let low: number
    let high: number
    if (base === '*') {
      sawStarSegment = true
      if (step === null || step === 1) {
        // "*" (or "*/1") already covers every value; any other list item is a no-op.
        return { ok: true, value: '*' }
      }
      low = spec.min
      high = spec.expandMax
    } else if (base.includes('-')) {
      const rangeParts = base.split('-')
      if (rangeParts.length !== 2 || !rangeParts[0] || !rangeParts[1]) {
        return cronError('invalid_cron_range', `Invalid range "${base}" in cron field "${raw}" at position ${fieldIndex + 1}`)
      }
      const lo = parseCronAtom(rangeParts[0], spec, fieldIndex)
      if (!lo.ok) return lo
      const hi = parseCronAtom(rangeParts[1], spec, fieldIndex)
      if (!hi.ok) return hi
      if (lo.value > hi.value) {
        return cronError('invalid_cron_range', `Reversed range "${base}" in cron field "${raw}" at position ${fieldIndex + 1}`)
      }
      low = lo.value
      high = hi.value
    } else {
      const single = parseCronAtom(base, spec, fieldIndex)
      if (!single.ok) return single
      low = single.value
      high = step === null ? single.value : spec.expandMax
    }

    for (let value = low; value <= high; value += step ?? 1) {
      const normalized = spec.normalizeValue ? spec.normalizeValue(value) : value
      if (normalized < spec.min || normalized > spec.expandMax) continue
      values.add(normalized)
    }
  }

  if (values.size === 0) {
    if (sawStarSegment) return { ok: true, value: '*' }
    return cronError('invalid_cron_field', `Empty cron field "${raw}" at position ${fieldIndex + 1}`)
  }
  const sorted = [...values].sort((a, b) => a - b)
  return { ok: true, value: sorted.join(',') }
}

export function normalizeCronExpression(raw: string): TextResult {
  if (typeof raw !== 'string') return cronError('invalid_cron_fields', 'Cron expression must be a string')
  const trimmed = raw.trim()
  if (trimmed.length > AUTOMATION_SCHEDULE_MAX_LENGTH) {
    return cronError('invalid_cron_length', `Cron expression exceeds ${AUTOMATION_SCHEDULE_MAX_LENGTH} characters`)
  }
  if (!trimmed) return cronError('invalid_cron_fields', 'Cron schedule must have exactly 5 fields')

  // Croner nicknames (@daily etc.) are not part of the Orca 5-field contract.
  if (trimmed.startsWith('@')) {
    return cronError('invalid_cron_field', 'Cron nicknames are not allowed; use 5 explicit fields')
  }
  if (trimmed.includes('?')) {
    return cronError('invalid_cron_field', 'Character "?" is not allowed in Orca cron fields')
  }
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return cronError('invalid_cron_fields', 'Cron schedule must have exactly 5 fields: minute hour day-of-month month day-of-week')
  }
  const canonicalFields: string[] = []
  for (let i = 0; i < 5; i++) {
    const normalized = normalizeCronField(fields[i], i)
    if (!normalized.ok) return normalized
    canonicalFields.push(normalized.value)
  }
  const canonical = canonicalFields.join(' ')
  try {
    // Pattern-level sanity check (timezone is added when building the evaluation Cron).
    new Cron(canonical, { paused: true, timezone: 'UTC' })
  } catch (error) {
    return cronError('invalid_cron_expression', error instanceof Error ? error.message : 'Invalid cron expression')
  }
  return { ok: true, value: canonical }
}

/** Convenience boolean wrapper used by callers that only need validity + canonical form. */
export function validateOrcaCron(expr: string): { ok: boolean; canonical?: string; code?: string; message?: string } {
  const result = normalizeCronExpression(expr)
  if (result.ok) return { ok: true, canonical: result.value }
  return { ok: false, code: result.code, message: result.message }
}

// ---------------------------------------------------------------------------
// Restricted RRULE
// ---------------------------------------------------------------------------

const RRULE_ALLOWED_KEYS = new Set(['FREQ', 'BYMINUTE', 'BYHOUR', 'BYDAY', 'INTERVAL', 'BYSECOND', 'WKST'])
const RRULE_FORBIDDEN_KEYS = new Set(['DTSTART', 'UNTIL', 'COUNT', 'RRULE'])
const RRULE_BYDAY_CODES: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }

type RRuleParseResult = { ok: true; rrule: CanonicalRRule } | { ok: false; code: string; message: string }

function dedupeSorted(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b)
}

function parseRruleIntList(value: string, min: number, max: number, key: string): number[] | null {
  if (!value) return null
  const parts = value.split(',')
  if (parts.length > 128) return null
  const out: number[] = []
  for (const partRaw of parts) {
    const part = partRaw.trim()
    if (!/^\d+$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < min || n > max) return null
    out.push(n)
  }
  if (out.length === 0) return null
  void key
  return dedupeSorted(out)
}

function parseRruleByDayList(value: string): number[] | null {
  if (!value) return null
  const parts = value.split(',')
  if (parts.length > 64) return null
  const out: number[] = []
  for (const partRaw of parts) {
    const part = partRaw.trim().toUpperCase()
    if (!Object.prototype.hasOwnProperty.call(RRULE_BYDAY_CODES, part)) return null
    out.push(RRULE_BYDAY_CODES[part])
  }
  if (out.length === 0) return null
  return dedupeSorted(out)
}

export function parseRrule(rruleRaw: string): RRuleParseResult {
  if (typeof rruleRaw !== 'string') {
    return { ok: false, code: 'invalid_rrule_syntax', message: 'RRULE must be a string' }
  }
  const trimmed = rruleRaw.trim()
  if (trimmed.length > AUTOMATION_SCHEDULE_MAX_LENGTH) {
    return { ok: false, code: 'invalid_rrule_length', message: `RRULE exceeds ${AUTOMATION_SCHEDULE_MAX_LENGTH} characters` }
  }
  if (/^rrule\s*:/i.test(trimmed)) {
    return { ok: false, code: 'invalid_rrule_prefix', message: 'RRULE must not carry an "RRULE:" prefix' }
  }
  if (!trimmed) {
    return { ok: false, code: 'invalid_rrule_syntax', message: 'RRULE is empty' }
  }

  const tokens = trimmed.split(';')
  if (tokens.length > 32) {
    return { ok: false, code: 'invalid_rrule_syntax', message: 'Too many RRULE parts' }
  }
  const kv = new Map<string, string>()
  for (const tokenRaw of tokens) {
    const token = tokenRaw.trim()
    if (!token) return { ok: false, code: 'invalid_rrule_syntax', message: 'Empty RRULE segment' }
    const eq = token.indexOf('=')
    if (eq <= 0 || eq !== token.lastIndexOf('=') || eq === token.length - 1) {
      return { ok: false, code: 'invalid_rrule_syntax', message: `Malformed RRULE segment "${token}"` }
    }
    const key = token.slice(0, eq).trim().toUpperCase()
    const value = token.slice(eq + 1).trim().toUpperCase()
    if (!key || !value) {
      return { ok: false, code: 'invalid_rrule_syntax', message: `Malformed RRULE segment "${token}"` }
    }
    if (kv.has(key)) {
      return { ok: false, code: 'invalid_rrule_duplicate_key', message: `Duplicate RRULE key "${key}"` }
    }
    kv.set(key, value)
  }

  for (const key of kv.keys()) {
    if (RRULE_FORBIDDEN_KEYS.has(key)) {
      return { ok: false, code: 'invalid_rrule_forbidden_key', message: `RRULE key "${key}" is not allowed` }
    }
    if (!RRULE_ALLOWED_KEYS.has(key)) {
      return { ok: false, code: 'invalid_rrule_unknown_key', message: `Unknown RRULE key "${key}"` }
    }
  }

  const freqRaw = kv.get('FREQ')
  if (!freqRaw) {
    return { ok: false, code: 'missing_rrule_freq', message: 'RRULE requires FREQ' }
  }
  if (freqRaw !== 'HOURLY' && freqRaw !== 'DAILY' && freqRaw !== 'WEEKLY') {
    return { ok: false, code: 'invalid_rrule_freq', message: `Unsupported FREQ "${freqRaw}" (allowed: HOURLY, DAILY, WEEKLY)` }
  }

  if (kv.has('INTERVAL') && kv.get('INTERVAL') !== '1') {
    return { ok: false, code: 'invalid_rrule_value', message: 'Only INTERVAL=1 is supported' }
  }
  if (kv.has('BYSECOND') && kv.get('BYSECOND') !== '0') {
    return { ok: false, code: 'invalid_rrule_value', message: 'Only BYSECOND=0 is supported' }
  }
  if (kv.has('WKST')) {
    const wkst = kv.get('WKST') as string
    if (!Object.prototype.hasOwnProperty.call(RRULE_BYDAY_CODES, wkst)) {
      return { ok: false, code: 'invalid_rrule_value', message: `Invalid WKST "${wkst}"` }
    }
  }

  let byMinute: number[] | undefined
  if (kv.has('BYMINUTE')) {
    const parsed = parseRruleIntList(kv.get('BYMINUTE') as string, 0, 59, 'BYMINUTE')
    if (!parsed) return { ok: false, code: 'invalid_rrule_value', message: 'BYMINUTE must be a comma list of integers 0-59' }
    byMinute = parsed
  }
  let byHour: number[] | undefined
  if (kv.has('BYHOUR')) {
    const parsed = parseRruleIntList(kv.get('BYHOUR') as string, 0, 23, 'BYHOUR')
    if (!parsed) return { ok: false, code: 'invalid_rrule_value', message: 'BYHOUR must be a comma list of integers 0-23' }
    byHour = parsed
  }
  let byDay: number[] | undefined
  if (kv.has('BYDAY')) {
    const parsed = parseRruleByDayList(kv.get('BYDAY') as string)
    if (!parsed) return { ok: false, code: 'invalid_rrule_value', message: 'BYDAY must be a comma list of SU,MO,TU,WE,TH,FR,SA' }
    byDay = parsed
  }

  const minutes = byMinute ?? [0]
  if (freqRaw === 'HOURLY') {
    if (byDay !== undefined || kv.has('BYHOUR')) {
      return { ok: false, code: 'invalid_rrule_shape', message: 'HOURLY only supports BYMINUTE (plus INTERVAL=1/BYSECOND=0/WKST)' }
    }
    return {
      ok: true,
      rrule: { freq: 'HOURLY', byMinute: minutes, byHour: [], interval: 1 },
    }
  }
  if (freqRaw === 'DAILY') {
    if (byDay !== undefined) {
      return { ok: false, code: 'invalid_rrule_shape', message: 'DAILY does not accept BYDAY; use WEEKLY' }
    }
    return {
      ok: true,
      rrule: { freq: 'DAILY', byMinute: minutes, byHour: byHour ?? [9], interval: 1 },
    }
  }
  // WEEKLY
  if (byDay === undefined) {
    return { ok: false, code: 'missing_rrule_byday', message: 'WEEKLY requires BYDAY' }
  }
  return {
    ok: true,
    rrule: { freq: 'WEEKLY', byMinute: minutes, byHour: byHour ?? [9], byDay, interval: 1 },
  }
}

function rruleToCronExpression(rrule: CanonicalRRule): string {
  const minutes = rrule.byMinute.join(',')
  if (rrule.freq === 'HOURLY') return `${minutes} * * * *`
  const hours = rrule.byHour.join(',')
  if (rrule.freq === 'DAILY') return `${minutes} ${hours} * * *`
  return `${minutes} ${hours} * * ${(rrule.byDay ?? []).join(',')}`
}

// ---------------------------------------------------------------------------
// Unscheduled sentinel
// ---------------------------------------------------------------------------

function isSentinelRrule(rrule: CanonicalRRule | undefined): boolean {
  return (
    !!rrule &&
    rrule.freq === 'DAILY' &&
    rrule.interval === 1 &&
    rrule.byHour.length === 1 &&
    rrule.byHour[0] === 0 &&
    rrule.byMinute.length === 1 &&
    rrule.byMinute[0] === 0 &&
    (rrule.byDay === undefined || rrule.byDay.length === 0)
  )
}

/**
 * Pure sentinel check: `{ rrule: "FREQ=DAILY;BYHOUR=0;BYMINUTE=0", dtstart: Date.UTC(9999,0,1) }`.
 * Accepts either a definition-like object (snake_case or camelCase) or a canonical schedule.
 */
export function isUnscheduledSentinel(def: unknown): boolean {
  if (!def || typeof def !== 'object') return false
  const record = def as Record<string, unknown>
  if (record.kind === 'unscheduled' && record.unscheduled === true) return true
  if (record.unscheduled === true && record.kind === 'unscheduled') return true

  const dtstartCandidates = [record.dtstart_ms, record.dtstartMs, record.dtstart].filter(v => v !== undefined && v !== null)
  if (dtstartCandidates.length === 0) return false
  let matchesDtstart = false
  for (const candidate of dtstartCandidates) {
    const numeric = typeof candidate === 'string' && /^-?\d+$/.test(candidate.trim()) ? Number(candidate.trim()) : candidate
    if (numeric === UNSCHEDULED_SENTINEL_DTSTART_MS) matchesDtstart = true
  }
  if (!matchesDtstart) return false

  const rruleField = record.rrule
  if (rruleField && typeof rruleField === 'object') {
    const candidate = rruleField as Partial<CanonicalRRule>
    return isSentinelRrule({
      freq: candidate.freq as CanonicalRRuleFreq,
      byMinute: Array.isArray(candidate.byMinute) ? candidate.byMinute : [],
      byHour: Array.isArray(candidate.byHour) ? candidate.byHour : [],
      byDay: Array.isArray(candidate.byDay) ? candidate.byDay : undefined,
      interval: 1,
    })
  }
  if (typeof rruleField !== 'string') return false
  const parsed = parseRrule(rruleField)
  return parsed.ok && isSentinelRrule(parsed.rrule)
}

// ---------------------------------------------------------------------------
// Parsing automation definitions into a canonical schedule
// ---------------------------------------------------------------------------

function parseOptionalTimestamp(raw: unknown): { present: false } | { present: true; value: number | null; raw: unknown } {
  if (raw === undefined || raw === null || raw === '') return { present: false }
  if (typeof raw === 'number') return { present: true, value: Number.isFinite(raw) ? raw : null, raw }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { present: false }
    if (/^-?\d+$/.test(trimmed)) {
      const value = Number(trimmed)
      return { present: true, value: Number.isSafeInteger(value) ? value : null, raw }
    }
    return { present: true, value: null, raw }
  }
  return { present: true, value: null, raw }
}

const INTERVAL_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h|hr|d)?$/i
const DAILY_TIME_RE = /^(\d{1,2}):(\d{2})$/

/** Mirrors `CatsAutomationRunner.parseIntervalMs` for legacy interval definitions. */
export function parseIntervalDurationMs(expr: string): number | null {
  if (typeof expr !== 'string') return null
  const match = INTERVAL_RE.exec(expr.trim())
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = (match[2] || 'm').toLowerCase()
  const multiplier =
    unit === 'ms'
      ? 1
      : unit === 's' || unit === 'sec'
        ? 1_000
        : unit === 'm' || unit === 'min'
          ? 60_000
          : unit === 'h' || unit === 'hr'
            ? 3_600_000
            : 86_400_000
  const ms = Math.round(amount * multiplier)
  return ms > 0 ? ms : null
}

function scheduleFingerprint(schedule: Omit<CanonicalSchedule, 'fingerprint'>): string {
  const payload = {
    kind: schedule.kind,
    unscheduled: schedule.unscheduled,
    timezone: schedule.timezone,
    cronExpr: schedule.cronExpr ?? null,
    rrule: schedule.rrule
      ? {
          freq: schedule.rrule.freq,
          byMinute: schedule.rrule.byMinute,
          byHour: schedule.rrule.byHour,
          byDay: schedule.rrule.byDay ?? null,
          interval: schedule.rrule.interval,
        }
      : null,
    dtstartMs: schedule.dtstartMs ?? null,
    onceByMs: schedule.onceByMs ?? null,
    intervalMs: schedule.intervalMs ?? null,
  }
  return sha256Hex(JSON.stringify(payload))
}

function withFingerprint(schedule: Omit<CanonicalSchedule, 'fingerprint'>): CanonicalSchedule {
  return { ...schedule, fingerprint: scheduleFingerprint(schedule) }
}

function readOnceBy(def: Record<string, unknown>): { present: false } | { present: true; value: unknown } {
  if (def.once_by_ms !== undefined && def.once_by_ms !== null && def.once_by_ms !== '') {
    return { present: true, value: def.once_by_ms }
  }
  if (def.onceByMs !== undefined && def.onceByMs !== null && def.onceByMs !== '') {
    return { present: true, value: def.onceByMs }
  }
  const once = def.once
  if (once !== undefined && once !== null && once !== '') {
    if (typeof once === 'number' || typeof once === 'string') return { present: true, value: once }
    if (typeof once === 'object') {
      const byMs = (once as Record<string, unknown>).byMs ?? (once as Record<string, unknown>).by_ms
      if (byMs !== undefined && byMs !== null && byMs !== '') return { present: true, value: byMs }
    }
  }
  return { present: false }
}

/**
 * Parse a host automation definition into its canonical schedule.
 *
 * Precedence:
 * 1. non-empty `rrule` string (sentinel included) wins even when a legacy
 *    `schedule_type` is also present (`rrule` 为准);
 * 2. `schedule_type === 'once'` (or an explicit `once_by_ms` with no type) -> once;
 * 3. legacy `schedule_type`: daily | cron | interval | event.
 */
export function parseAutomationSchedule(def: AutomationScheduleDefinition | null | undefined, createdAtMs: number): ScheduleParseResult {
  if (!def || typeof def !== 'object') {
    return { ok: false, code: 'invalid_schedule_definition', message: 'Automation schedule definition must be an object' }
  }
  const record = def as Record<string, unknown>
  const tzResult = resolveDefinitionTimeZone(record.timezone)
  if (!tzResult.ok) return tzResult

  const rawType = record.schedule_type ?? record.scheduleType
  const scheduleType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : ''

  const rawRrule = record.rrule
  const hasRrule = typeof rawRrule === 'string' && rawRrule.trim().length > 0
  if (rawRrule !== undefined && rawRrule !== null && typeof rawRrule !== 'string') {
    const isNonEmptyObject = typeof rawRrule === 'object' && Object.keys(rawRrule as Record<string, unknown>).length > 0
    if (isNonEmptyObject || typeof rawRrule !== 'object') {
      return { ok: false, code: 'invalid_rrule_syntax', message: 'rrule must be a string' }
    }
  }

  if (hasRrule) {
    const parsedRrule = parseRrule(rawRrule as string)
    if (!parsedRrule.ok) return parsedRrule
    const dtstartField = parseOptionalTimestamp(record.dtstart_ms ?? record.dtstartMs)
    let dtstartMs: number
    if (dtstartField.present) {
      if (dtstartField.value === null || !Number.isFinite(dtstartField.value) || !Number.isInteger(dtstartField.value) || dtstartField.value < 0) {
        return { ok: false, code: 'invalid_dtstart', message: 'dtstart_ms must be a non-negative integer epoch ms' }
      }
      dtstartMs = dtstartField.value
    } else {
      if (!Number.isFinite(createdAtMs)) {
        return { ok: false, code: 'invalid_dtstart', message: 'dtstart_ms missing and createdAtMs is not finite' }
      }
      dtstartMs = Math.trunc(createdAtMs)
    }
    const sentinel = isSentinelRrule(parsedRrule.rrule) && dtstartMs === UNSCHEDULED_SENTINEL_DTSTART_MS
    if (sentinel) {
      return {
        ok: true,
        schedule: withFingerprint({
          kind: 'unscheduled',
          rrule: parsedRrule.rrule,
          timezone: tzResult.timezone,
          dtstartMs,
          unscheduled: true,
        }),
      }
    }
    return {
      ok: true,
      schedule: withFingerprint({
        kind: 'rrule',
        rrule: parsedRrule.rrule,
        timezone: tzResult.timezone,
        dtstartMs,
        unscheduled: false,
      }),
    }
  }

  const onceField = readOnceBy(record)
  const isOnce = scheduleType === 'once' || (scheduleType === '' && onceField.present)
  if (isOnce) {
    if (!Number.isFinite(createdAtMs)) {
      return { ok: false, code: 'invalid_created_at', message: 'once schedule requires a finite createdAtMs' }
    }
    let byMs: number
    if (onceField.present) {
      const raw = onceField.value
      const numeric = typeof raw === 'number' ? raw : typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
      if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
        return { ok: false, code: 'invalid_once_by', message: 'once.by must be an integer epoch ms' }
      }
      byMs = numeric
    } else {
      byMs = createdAtMs + ONCE_DEFAULT_HORIZON_MS
    }
    if (!(byMs > createdAtMs) || byMs > createdAtMs + ONCE_MAX_HORIZON_MS) {
      return {
        ok: false,
        code: 'once_by_out_of_range',
        message: 'once.by must be > createdAt and <= createdAt + 360 days',
      }
    }
    return {
      ok: true,
      schedule: withFingerprint({
        kind: 'once',
        timezone: tzResult.timezone,
        onceByMs: byMs,
        unscheduled: false,
      }),
    }
  }

  const rawExpr = record.schedule_expr ?? record.scheduleExpr
  const expr = typeof rawExpr === 'string' ? rawExpr.trim() : ''

  if (scheduleType === 'event') {
    return {
      ok: true,
      schedule: withFingerprint({ kind: 'event', timezone: tzResult.timezone, unscheduled: false }),
    }
  }

  if (scheduleType === 'interval') {
    const intervalMs = parseIntervalDurationMs(expr)
    if (intervalMs === null) {
      return { ok: false, code: 'invalid_interval', message: `Invalid interval "${expr}"` }
    }
    return {
      ok: true,
      schedule: withFingerprint({
        kind: 'interval',
        timezone: tzResult.timezone,
        intervalMs,
        unscheduled: false,
      }),
    }
  }

  if (scheduleType === 'daily') {
    const timeMatch = DAILY_TIME_RE.exec(expr)
    if (timeMatch) {
      const hour = Number(timeMatch[1])
      const minute = Number(timeMatch[2])
      if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return { ok: false, code: 'invalid_daily_time', message: `Invalid daily time "${expr}"` }
      }
      // P0B mapping table: legacy daily -> DAILY RRULE. Legacy definitions have no
      // dtstart, so dtstartMs=0 keeps the fingerprint independent of poll-time createdAt.
      return {
        ok: true,
        schedule: withFingerprint({
          kind: 'rrule',
          rrule: { freq: 'DAILY', byMinute: [minute], byHour: [hour], interval: 1 },
          timezone: tzResult.timezone,
          dtstartMs: 0,
          unscheduled: false,
        }),
      }
    }
    if (!expr) return { ok: false, code: 'invalid_cron_fields', message: 'Empty daily schedule expression' }
    const normalized = normalizeCronExpression(expr)
    if (!normalized.ok) return normalized
    return {
      ok: true,
      schedule: withFingerprint({
        kind: 'cron',
        cronExpr: normalized.value,
        timezone: tzResult.timezone,
        unscheduled: false,
      }),
    }
  }

  if (scheduleType === 'cron') {
    const normalized = normalizeCronExpression(expr)
    if (!normalized.ok) return normalized
    return {
      ok: true,
      schedule: withFingerprint({
        kind: 'cron',
        cronExpr: normalized.value,
        timezone: tzResult.timezone,
        unscheduled: false,
      }),
    }
  }

  return {
    ok: false,
    code: 'invalid_schedule_type',
    message: `Unsupported or missing schedule_type "${scheduleType || String(rawType ?? '')}"`,
  }
}

// ---------------------------------------------------------------------------
// Occurrence computation
// ---------------------------------------------------------------------------

function buildEvaluationCron(schedule: CanonicalSchedule, timezone: string): Cron | null {
  try {
    if (schedule.kind === 'cron' && schedule.cronExpr) {
      return new Cron(schedule.cronExpr, { timezone, paused: true })
    }
    if (schedule.kind === 'rrule' && schedule.rrule) {
      const startAt = typeof schedule.dtstartMs === 'number' && Number.isFinite(schedule.dtstartMs) ? new Date(schedule.dtstartMs) : undefined
      return new Cron(rruleToCronExpression(schedule.rrule), { timezone, paused: true, ...(startAt ? { startAt } : {}) })
    }
  } catch {
    return null
  }
  return null
}

function effectiveTimeZone(schedule: CanonicalSchedule, timezoneOverride?: string | null): string {
  if (typeof timezoneOverride === 'string' && timezoneOverride.trim()) return timezoneOverride.trim()
  if (typeof schedule.timezone === 'string' && schedule.timezone.trim()) return schedule.timezone.trim()
  return defaultTimeZone()
}

/**
 * Next occurrence strictly after `anchorMs` (epoch ms), or null when the schedule has
 * no further occurrence (event/unscheduled), the schedule is invalid, or input is not
 * finite. `timezone` overrides the schedule's own timezone when provided.
 */
export function nextOccurrenceAfter(
  schedule: CanonicalSchedule | null | undefined,
  anchorMs: number,
  timezone?: string | null
): number | null {
  if (!schedule || !Number.isFinite(anchorMs)) return null
  switch (schedule.kind) {
    case 'unscheduled':
    case 'event':
      return null
    case 'once': {
      if (typeof schedule.onceByMs !== 'number' || !Number.isFinite(schedule.onceByMs)) return null
      return schedule.onceByMs > anchorMs ? schedule.onceByMs : null
    }
    case 'interval': {
      if (typeof schedule.intervalMs !== 'number' || !Number.isFinite(schedule.intervalMs) || schedule.intervalMs <= 0) return null
      return anchorMs + Math.round(schedule.intervalMs)
    }
    case 'cron':
    case 'rrule': {
      const cron = buildEvaluationCron(schedule, effectiveTimeZone(schedule, timezone))
      if (!cron) return null
      try {
        const next = cron.nextRun(new Date(anchorMs))
        return next ? next.getTime() : null
      } catch {
        return null
      }
    }
    default:
      return null
  }
}

/**
 * Last occurrence in the half-open interval `(anchorMs, nowMs]` — the basis for
 * "after downtime only the latest occurrence is caught up". Returns null when no
 * occurrence falls in the interval, or when the iteration cap is exceeded (documented
 * pathological guard).
 */
export function latestOccurrenceAtOrBefore(
  schedule: CanonicalSchedule | null | undefined,
  anchorMs: number,
  nowMs: number,
  timezone?: string | null
): number | null {
  if (!schedule || !Number.isFinite(anchorMs) || !Number.isFinite(nowMs)) return null
  if (nowMs <= anchorMs) return null
  switch (schedule.kind) {
    case 'unscheduled':
    case 'event':
      return null
    case 'once': {
      if (typeof schedule.onceByMs !== 'number' || !Number.isFinite(schedule.onceByMs)) return null
      return schedule.onceByMs > anchorMs && schedule.onceByMs <= nowMs ? schedule.onceByMs : null
    }
    case 'interval': {
      if (typeof schedule.intervalMs !== 'number' || !Number.isFinite(schedule.intervalMs) || schedule.intervalMs <= 0) return null
      const ms = Math.round(schedule.intervalMs)
      const steps = Math.floor((nowMs - anchorMs) / ms)
      if (steps < 1) return null
      return anchorMs + steps * ms
    }
    case 'cron':
    case 'rrule': {
      const cron = buildEvaluationCron(schedule, effectiveTimeZone(schedule, timezone))
      if (!cron) return null
      let cursor = anchorMs
      let latest: number | null = null
      try {
        for (let i = 0; i < MAX_OCCURRENCE_ITERATIONS; i++) {
          const next = cron.nextRun(new Date(cursor))
          if (!next) return latest
          const nextMs = next.getTime()
          if (!Number.isFinite(nextMs) || nextMs <= cursor) return null
          if (nextMs > nowMs) return latest
          latest = nextMs
          cursor = nextMs
        }
        // Iteration cap reached: only if another occurrence still fits inside
        // (anchor, now] is the schedule considered pathological/invalid -> null.
        const probe = cron.nextRun(new Date(cursor))
        if (probe && probe.getTime() <= nowMs) return null
        return latest
      } catch {
        return null
      }
    }
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// heldSpread pure computation
// ---------------------------------------------------------------------------

export interface HeldSpreadInput {
  baseJitterMs: number
  wakeGateHoldMs: number
  maxHeldSpreadMs: number
}

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * One-time held spread persisted with a pending run:
 * `min(maxHeldSpreadMs, max(0, baseJitterMs) + max(0, wakeGateHoldMs))`.
 * Non-finite/negative inputs are treated as 0; a missing/invalid cap yields 0.
 */
export function computeHeldSpreadMs(input: HeldSpreadInput): number {
  if (!input || typeof input !== 'object') return 0
  const base = nonNegativeFinite(input.baseJitterMs)
  const hold = nonNegativeFinite(input.wakeGateHoldMs)
  const cap = nonNegativeFinite(input.maxHeldSpreadMs)
  const total = base + hold
  if (!Number.isFinite(total)) return cap
  return Math.min(cap, total)
}

/**
 * Deterministic base jitter in `[0, spreadMs]` from an injected rng value.
 * `rng` is expected in [0, 1); out-of-range values are clamped.
 */
export function computeBaseJitterMs(rngValue: number, spreadMs: number): number {
  if (!Number.isFinite(spreadMs) || spreadMs <= 0) return 0
  const rng = typeof rngValue === 'number' && Number.isFinite(rngValue) ? Math.min(1, Math.max(0, rngValue)) : 0
  return Math.round(rng * spreadMs)
}