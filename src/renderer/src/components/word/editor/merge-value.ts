// Adapted for Native Science from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
export type MergeRecord = Record<string, string>

export function splitInstruction(instr: string): [keyword: string, rest: string] {
  const trimmed = instr.trim()
  const space = trimmed.search(/\s/)
  return space === -1
    ? [trimmed.toUpperCase(), '']
    : [trimmed.slice(0, space).toUpperCase(), trimmed.slice(space + 1).trim()]
}

/**
 * The column name a MERGEFIELD asks for. Quoted so a header with a space
 * survives; a bare name stops at the first whitespace, which keeps the
 * `\* MERGEFORMAT`-style switches out of the name.
 */
export function mergeFieldName(instr: string): string | null {
  const [keyword, rest] = splitInstruction(instr)
  if (keyword !== 'MERGEFIELD' || !rest) return null
  const quoted = /^"([^"]*)"/.exec(rest)
  return quoted ? quoted[1]! : (rest.split(/\s/)[0] ?? null)
}

export interface MergeFieldSwitches {
  /** `\b "…"`: text placed before the value, only when the value is non-empty */
  before: string
  /** `\f "…"`: text placed after the value, only when the value is non-empty */
  after: string
  /** `\* Upper | Lower | FirstCap | Caps` */
  caseFormat: string | null
}

/**
 * Word's Address Block and Greeting Line write `\f " "` on every name part, so
 * dropping the switches runs the parts together ("AdaLovelace").
 */
export function mergeFieldSwitches(instr: string): MergeFieldSwitches {
  const out: MergeFieldSwitches = { before: '', after: '', caseFormat: null }
  const re = /\\([bf*])\s+(?:"([^"]*)"|(\S+))/g
  for (const m of instr.matchAll(re)) {
    const arg = m[2] ?? m[3] ?? ''
    if (m[1] === 'b') out.before = arg
    else if (m[1] === 'f') out.after = arg
    else if (!/^MERGEFORMAT$/i.test(arg) && !/^CHARFORMAT$/i.test(arg)) out.caseFormat = arg
  }
  return out
}

function applyCaseFormat(value: string, format: string | null): string {
  switch (format?.toLowerCase()) {
    case 'upper':
      return value.toUpperCase()
    case 'lower':
      return value.toLowerCase()
    case 'firstcap':
      return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase()
    case 'caps':
      return value
        .toLowerCase()
        .replace(/(^|[\s-])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase())
    default:
      return value
  }
}

/** the text a MERGEFIELD run shows for one record, switches applied */
export function mergeFieldText(instr: string, record: MergeRecord): string {
  const name = mergeFieldName(instr)
  if (!name) return ''
  const value = applyCaseFormat(valueOf(record, name), mergeFieldSwitches(instr).caseFormat)
  if (value === '') return ''
  const { before, after } = mergeFieldSwitches(instr)
  return before + value + after
}

function valueOf(record: MergeRecord, name: string): string {
  return Object.hasOwn(record, name) ? record[name] : ''
}
