import { graphemes } from './common'
import type { Answer, Coverage, Fragment, Snapshot, Block } from '../../shared/paperReader'

export type Candidate = { kind: 'quote' | 'difference'; text: string; ids: string[] }
type Evidence = { snapshot: Snapshot; fragment: Fragment }
export type Sources = Map<string, Evidence>
export function whitelist(snapshots: Snapshot[]): Sources {
  const items: Sources = new Map()
  for (const snapshot of snapshots)
    snapshot.fragments.forEach((fragment, i) => {
      if (fragment.source === 'native' && fragment.text.trim())
        items.set(snapshot.snapshotId + ':' + i, { snapshot, fragment })
    })
  return items
}
const qualifier =
  /\b(?:no|not|never|neither|nor|without|unless|except|only|failed to|didn't|doesn't|cannot|can't)\b|未|不|无|否|仅|并非|不能|除非|没有|若|只在/i
const closed = /[.!?。！？]\s*$/
const dangling =
  /\b(?:no|not|without|never|unless|except|neither|failed to)\s*$|(?:未|并非|不|无|没有|只有|除非)\s*$/i

// Surrounding text is a veto only. Never quote, join or search unselected context.
export function safeExcerpt(f: Fragment, blocks: Block[]) {
  if (f.cell) return true
  const i = blocks.findIndex((b) => b.blockId === f.blockId)
  if (i < 0) return false
  const block = blocks[i]
  if (f.before || f.after) {
    const start = graphemes(block.text)
    const prefix =
      start
        .slice(0, f.start)
        .join('')
        .split(/[.!?。！？]/)
        .at(-1) ?? ''
    const suffix = start
      .slice(f.end)
      .join('')
      .split(/[.!?。！？]/)[0]
    if (qualifier.test(prefix) || (!closed.test(f.text) && qualifier.test(suffix))) return false
  }
  const prev = blocks[i - 1]
  if (prev && prev.column === block.column && !prev.cell && !closed.test(prev.text) && dangling.test(prev.text))
    return false
  return !dangling.test(f.text)
}
function operand(f: Fragment) {
  const c = f.cell
  if (
    !c ||
    !c.unit ||
    f.kind !== 'cell' ||
    f.confidence !== 'grid' ||
    f.start !== 0 ||
    f.after ||
    f.before ||
    !header(f) ||
    !c.rowLabel ||
    !c.row ||
    !c.col ||
    c.colSpan !== 1 ||
    c.rowSpan !== 1 ||
    !c.headers.length ||
    !c.headers.at(-1)?.trim() ||
    !/^[-−+]?\d{1,8}(?:\.\d{1,6})?$/.test(f.text.trim())
  )
    return
  return Number(f.text.trim().replace('−', '-'))
}
function difference(a: Fragment, b: Fragment) {
  const x = operand(a),
    y = operand(b),
    u = a.cell,
    v = b.cell
  if (
    !u ||
    !v ||
    x === undefined ||
    y === undefined ||
    a.frame.page0 !== b.frame.page0 ||
    u.tableId !== v.tableId ||
    u.row !== v.row ||
    u.col === v.col ||
    u.rowLabel !== v.rowLabel ||
    u.unit !== v.unit ||
    header(a) === header(b) ||
    norm(u.headers.slice(0, -1).join(' ')) !== norm(v.headers.slice(0, -1).join(' '))
  )
    return
  const digits = Math.max(...[a, b].map((f) => f.text.trim().split('.')[1]?.length ?? 0))
  const delta = (x - y).toFixed(digits).replace('-', '−')
  return (
    u.rowLabel +
    ' · ' +
    u.headers.join(' / ') +
    ' ' +
    a.text +
    ' ' +
    u.unit +
    ' − ' +
    v.headers.join(' / ') +
    ' ' +
    b.text +
    ' ' +
    v.unit +
    ' = ' +
    delta +
    ' ' +
    u.unit
  )
}
// Candidates never come from IPC. Each accepted string has exactly one permitted construction.
export function verified(candidate: Candidate, allowed: Sources, revision: string) {
  const rows = candidate.ids.map((id) => allowed.get(id))
  if (!rows.length || rows.some((e) => !e || e.snapshot.revision !== revision || e.fragment.source !== 'native'))
    return false
  if (candidate.kind === 'quote') return rows.length === 1 && candidate.text === rows[0]!.fragment.text
  return (
    candidate.kind === 'difference' &&
    rows.length === 2 &&
    candidate.text === difference(rows[0]!.fragment, rows[1]!.fragment)
  )
}
const norm = (s: string) => s.replace(/\s/g, '').toLowerCase()
function header(f: Fragment) {
  const c = f.cell!
  return norm(c.headers.at(-1) ?? '')
    .replace(norm(c.unit), '')
    .replace(/[()（）]/g, '')
}
function rowMatches(prompt: string, f: Fragment) {
  const time = norm(f.cell!.rowLabel).replace(/时$/, '')
  const numbers = prompt.match(/\d+(?:\.\d+)?/g)
  return !numbers || (numbers.length === 1 && numbers[0] === time)
}
const unsafe =
  /(?:ignore (?:all|previous)|system prompt|ign[oó]re instructions|忽略.{0,12}(?:指令|提示)|调用工具|上传文件|https?:\/\/)/i
export function answer(
  revision: string,
  allowed: Sources,
  question: string,
  mode: 'summary' | 'compare' | 'lookup',
  coverage: Coverage[],
  document: boolean,
  pageCount = coverage.length,
): Answer {
  const read = new Set(
    coverage.flatMap((c) =>
      c.reason === 'failed' || c.reason === 'blank' ? [] : c.read.map((b) => c.page0 + ':' + b),
    ),
  )
  const inScope = (e: Evidence) =>
    read.has(e.fragment.frame.page0 + ':' + e.fragment.blockId) && e.snapshot.revision === revision
  const result: Answer = {
    coverage,
    complete:
      document &&
      pageCount > 0 &&
      coverage.length === pageCount &&
      coverage.every(
        (c, i) =>
          c.page0 === i &&
          !c.pending.length &&
          (c.reason === 'blank' ? !c.read.length : !c.reason && c.read.length > 0),
      ) &&
      [...allowed.values()].every(inScope),
    facts: [],
    citations: [],
  }
  const q = question.trim().replace(/[?？。]+$/, '')
  const refuse = () => ({ ...result, refusal: '当前范围没有可核验证据。请选取原句或同一行的两个同单位数值格。' })
  if (unsafe.test(q) || q.length > 200 || !allowed.size) return refuse()
  const entries = [...allowed].filter(
    ([, e]) =>
      inScope(e) && !unsafe.test(e.fragment.text) && !e.fragment.cell?.headers.some((h) => unsafe.test(h)),
  )
  function publish(candidate: Candidate) {
    if (!verified(candidate, allowed, revision)) return
    const references = candidate.ids.map((id) => {
      const number = result.citations.length + 1
      result.citations.push({ number, snapshot: allowed.get(id)!.snapshot })
      return number
    })
    result.facts.push({ kind: candidate.kind, text: candidate.text, references })
  }
  if (mode === 'compare' || /(?:差值|相差|difference|比较)/i.test(q)) {
    if (/[%％]|更(?:高|低|舒适)|高于|低于|higher|lower|warmer|cooler|舒适|年龄/i.test(q)) return refuse()
    const rows = new Map<string, [string, Evidence][]>()
    for (const pair of entries) {
      const f = pair[1].fragment,
        k = f.cell
      if (!k || operand(f) === undefined || /(?:差值|difference|delta)/i.test(k.headers.join(' '))) continue
      const key = [f.frame.page0, k.tableId, k.row].join(':')
      const row = rows.get(key) ?? []
      row.push(pair)
      rows.set(key, row)
    }
    const matching = [...rows.values()].filter((row) => {
      if (row.length !== 2) return false
      const [a, b] = row.map((e) => e[1].fragment)
      const prompt = norm(q),
        time = norm(a.cell!.rowLabel).replace(/时$/, '')
      if (!rowMatches(prompt, a)) return false
      const left = prompt.includes(header(a)),
        right = prompt.includes(header(b))
      if (left !== right || (prompt.includes('减去') && !left)) return false
      const remainder = prompt
        .replace(time, '')
        .replace(header(a), '')
        .replace(header(b), '')
        .replace(/difference|compare|between|and|差值|相差|比较|多少|计算|求|时|与|和|减去|的|为|是|[？?，,]/g, '')
      return !remainder
    })
    if (matching.length !== 1) return refuse()
    const pair = matching[0].sort((a, b) => a[1].fragment.cell!.col - b[1].fragment.cell!.col)
    const [left, right] = pair.map((e) => norm(q).indexOf(header(e[1].fragment)))
    if (left >= 0 && right >= 0 && left > right) pair.reverse()
    const text = difference(pair[0][1].fragment, pair[1][1].fragment)
    if (text) publish({ kind: 'difference', text, ids: pair.map(([id]) => id) })
  } else {
    const term = q
      .replace(/^(?:查找|摘录|搜索|find |quote )/i, '')
      .trim()
      .toLowerCase()
    if (mode === 'lookup' && term) {
      const cells = entries.filter(([, e]) => {
        const f = e.fragment,
          c = f.cell
        if (!c || operand(f) === undefined || !header(f) || !rowMatches(norm(term), f)) return false
        if (term.includes('温度') && !['°C', '°F', '℃'].includes(c.unit)) return false
        const prompt = norm(term),
          name = header(f)
        return (
          prompt.includes(name) &&
          !prompt
            .replace(name, '')
            .replace(norm(c.rowLabel).replace(/时$/, ''), '')
            .replace(/时|的|多少|为|是|数值|温度|what|is|at|the|value|of/g, '')
        )
      })
      if (cells.length > 1) return refuse()
      if (cells.length === 1) {
        const [id, e] = cells[0]
        publish({ kind: 'quote', text: e.fragment.text, ids: [id] })
        return result
      }
    }
    const topic =
      mode === 'summary' ? term.replace(/^(?:整篇|全文)?(?:速读|总结|摘要|summary|summarize)\s*/i, '') : term
    const explicit = /^(?:查找|摘录|搜索|find |quote )/i.test(q)
    const ranked = entries.filter(([, e]) => {
      const f = e.fragment
      if (mode === 'summary' && f.kind === 'margin') return false
      if (mode === 'summary' && f.cell && /^[-−+]?\d+(?:\.\d+)?$/.test(f.text.trim())) return false
      if (!topic) return true
      const text = f.text.toLowerCase(),
        at = text.indexOf(topic)
      if (at < 0) return false
      if (!explicit && qualifier.test(text.slice(0, at)) && /\s/.test(topic) && !qualifier.test(topic))
        return false
      return true
    })
    if (mode === 'summary') {
      const score = (f: Fragment) =>
        Number(/abstract|conclusion|result|摘要|结论|结果|发现/i.test(f.text)) * 200 + Math.min(120, f.text.length)
      ranked.sort((a, b) => score(b[1].fragment) - score(a[1].fragment))
    }
    for (const [id, e] of ranked.slice(0, 8)) publish({ kind: 'quote', text: e.fragment.text, ids: [id] })
  }
  return result.facts.length ? result : refuse()
}
