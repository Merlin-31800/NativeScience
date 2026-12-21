// Native Science DW-001. Semantic comparison before and after one GenOffice Docs transaction.
// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import type { Editor } from '@tiptap/core'
import type { ChangeRequest } from '@shared/docxWriting'
import { executeOps, type Op, type SelRange } from './ops'
import { isEastAsianFontName } from '../font-list'
import { check, parts } from './writing-range'
import { formatId, runInfo, value, type Rows, type Value } from './format-values'

type Runs = ReturnType<typeof runInfo>
function summary(runs: Runs, key: string) {
  const vals = runs.map((r) => r.font[key])
  const first = vals[0]
  const counts = new Map<Value['value'], number>()
  for (const [j, v] of vals.entries())
    counts.set(v.value, (counts.get(v.value) ?? 0) + runs[j].to - runs[j].from)
  const source = vals.every((v) => v.source === first.source) ? first.source : 'mixed'
  const status = vals.some((v) => v.status === 'unknown')
    ? 'unknown'
    : counts.size > 1
      ? 'mixed'
      : first.status
  return {
    ...value(
      status === 'uniform' ? first.value : null,
      first.unit,
      source,
      vals.every((v) => v.direct === first.direct) ? first.direct : null,
      status,
    ),
    ...(status === 'mixed'
      ? { counts: Array.from(counts, ([value, count]) => ({ value, count })) }
      : {}),
    ...(source !== 'mixed' && first.styleChain ? { styleChain: first.styleChain } : {}),
  }
}
export function formatResult(
  items: Record<string, unknown>[],
  mutated: boolean,
  dirty: boolean,
  status: string,
) {
  return {
    items: items.map((item) => ({
      ...item,
      unit: (item.target as Value).unit,
      countUnit:
        item.op === 'setImageProperties' ? 'objects' : item.field === 'borders' ? 'edges' : 'utf16',
      skipped: Number(item.matched) - Number(item.changed),
    })),
    mutated,
    dirty: mutated || dirty,
    saved: false,
    status,
    stop: status !== 'preview' && status !== 'verified',
  }
}
export function textPatch(
  editor: Editor,
  i: ChangeRequest,
  rows: Rows,
  dirty: boolean,
  track?: { author: string },
) {
  const before = editor.state.doc
  const objectId = formatId(i)
  const runs = runInfo(editor, rows)
  const matched = runs.reduce((n, r) => n + r.to - r.from, 0)
  const dry = i.mode === 'dryRun' || i.args.dryRun === true
  const clips = new Map<Op, SelRange[]>()
  const seen = new Map<string, unknown>()
  const items: Array<{
    key: string
    op: string
    field: string
    objectId: string
    before: Value
    target: Value
    actual: Value
    matched: number
    changed: number
    status: string
    reason: string | null
  }> = []
  for (const op of i.args.ops as Op[]) {
    for (const field of Object.keys(op).filter((k) => !['op', 'target'].includes(k))) {
      const key =
        field === 'fontFamily' ? (isEastAsianFontName(String(op[field])) ? 'eastAsia' : 'latin') : field
      const v =
        field === 'color' ? String(op[field]).slice(1).toUpperCase() : (op[field] as Value['value'])
      const initial = summary(runs, key)
      const same = seen.has(key)
      const different = runs.filter((r) => r.font[key].status !== 'uniform' || r.font[key].value !== v)
      const conflict = same && seen.get(key) !== v
      seen.set(key, v)
      items.push({
        key,
        op: 'setFont',
        field,
        objectId,
        before: initial,
        target: value(v, initial.unit, 'requested', v),
        actual: initial,
        matched,
        changed: 0,
        status: conflict
          ? 'unsupported'
          : dry
            ? 'preview'
            : different.length
              ? 'unverified'
              : 'already',
        reason: conflict
          ? 'CONFLICTING_TARGET'
          : dry
            ? 'DRY_RUN'
            : !different.length
              ? 'ALREADY_MATCHES'
              : same
                ? 'DUPLICATE_TARGET'
                : null,
      })
      if (
        !conflict &&
        (initial.status === 'unknown' ||
          (['fontSize', 'fontFamily'].includes(field) && runs.some((r) => r.font[key].value === null)))
      ) {
        const item = items.at(-1)!
        item.status = 'unverified'
        item.reason = 'UNVERIFIED'
        continue
      }
      if (different.length && !same) {
        const ranges: SelRange[] = []
        for (const { from, to } of different) {
          const last = ranges.at(-1)
          if (last?.to === from) last.to = to
          else ranges.push({ from, to })
        }
        clips.set({ op: 'setFont', target: { scope: 'selection' }, [field]: op[field] }, ranges)
      }
    }
  }
  if (items.some((v) => v.reason === 'CONFLICTING_TARGET')) {
    for (const item of items)
      if (item.status !== 'already') {
        item.status = 'unsupported'
        item.reason = 'CONFLICTING_TARGET'
      }
    return formatResult(items, false, dirty, 'unsupported')
  }
  if (!clips.size || dry) {
    const uncertain = items.some((item) => item.reason === 'UNVERIFIED')
    return formatResult(items, false, dirty, uncertain ? 'unverified' : dry ? 'preview' : 'already')
  }
  const result = executeOps(editor, [...clips.keys()], {
    selection: {
      from: rows[0].from,
      to: rows.at(-1)!.to,
      startIndex: rows[0].index,
      endIndex: rows.at(-1)!.index,
    },
    track,
    markAi: false,
    approvedClips: clips,
  })
  check(result.ok, 'UNSUPPORTED_RANGE')
  const mutated = !before.eq(editor.state.doc)
  const after = editor.state.doc
  let actual: Runs = []
  try {
    const fresh = parts(after, rows[0].from, rows.at(-1)!.to)
    if (
      fresh.length === rows.length &&
      fresh.every((r, j) => r.text === rows[j].text && r.index === rows[j].index)
    )
      actual = runInfo(editor, fresh)
  } catch {
    /* Pending tracked marks may prevent a safe second read. */
  }
  for (const item of items) {
    const k = item.key
    item.actual = actual.length
      ? summary(actual, k)
      : value(null, item.target.unit, 'unknown', null, 'unknown')
    const verified = item.actual.status === 'uniform' && item.actual.value === item.target.value
    if (item.reason === 'UNVERIFIED') continue
    if (!verified) {
      item.status = mutated ? 'unverified' : 'failed'
      item.reason = mutated ? 'UNVERIFIED' : 'NO_CHANGE'
      continue
    }
    if (item.status === 'already') continue
    if (item.reason === 'DUPLICATE_TARGET') {
      item.status = 'already'
      continue
    }
    item.changed = runs.reduce(
      (n, r) => n + (r.font[k].value !== item.target.value ? r.to - r.from : 0),
      0,
    )
    item.status = 'verified'
  }
  const ok = items.filter((x) => ['verified', 'already'].includes(x.status)).length
  return formatResult(
    items,
    mutated,
    dirty,
    ok === items.length ? 'verified' : ok ? 'partial' : mutated ? 'unverified' : 'failed',
  )
}
