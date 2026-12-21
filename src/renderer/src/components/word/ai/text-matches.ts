// GenOffice Docs 0688a850 (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Adapted to Native Science: paragraph-local spans, explicit phrase context
// and a single coordinate system for selection, revision and formatting checks.
import type { Node } from '@tiptap/pm/model'

/** Keep PM offsets in UTF-16 code units even when lowercasing expands a character. */
export function foldPerUnit(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const lo = text[i].toLowerCase()
    out += lo.length === 1 ? lo : text[i]
  }
  return out
}

type Run = { node: Node; from: number; to: number }

export function withheld(node: Node): boolean {
  return node.marks.some(
    (m) => /^redact/i.test(m.type.name) || m.attrs.hidden || m.attrs.vanish || m.attrs.redacted,
  )
}

/**
 * A drawing, reference, hard break or other inline atom breaks a phrase.
 * Keep one entry per text run (not per character), even in very long paragraphs.
 * All positions are relative to the paragraph's content start.
 */
export function literalMatches(paragraph: Node, text: string, matchCase: boolean, within?: string) {
  const fold = matchCase ? (s: string) => s : foldPerUnit
  const needle = fold(text)
  const context = within === undefined ? needle : fold(within)
  const hits: { from: number; to: number; runs: Run[] }[] = []
  if (!needle || !context) return hits
  let runs: Run[] = []
  function flush() {
    if (!runs.length) return
    const source = fold(runs.map((r) => r.node.text).join(''))
    let i = 0
    for (
      let pos = source.indexOf(context);
      pos >= 0;
      pos = source.indexOf(context, pos + context.length)
    ) {
      for (
        let at = context.indexOf(needle);
        at >= 0;
        at = context.indexOf(needle, at + needle.length)
      ) {
        const from = runs[0].from + pos + at
        const to = from + needle.length
        while (runs[i].to <= from) i++
        let end = i + 1
        while (end < runs.length && runs[end].from < to) end++
        hits.push({ from, to, runs: runs.slice(i, end) })
      }
    }
    runs = []
  }
  paragraph.forEach((node, from) => {
    // A context query must not infer text from a withheld or deleted neighbour.
    if (
      node.isText &&
      !(within !== undefined && (withheld(node) || node.marks.some((m) => m.type.name === 'del')))
    ) {
      runs.push({ node, from, to: from + node.nodeSize })
    } else flush()
  })
  flush()
  return hits
}
