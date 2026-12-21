import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api'
import { fail, graphemes } from './common'

import { visibility } from './visibility'
import type { Box } from '../../shared/paperReader'
type Ops = { fnArray: number[]; argsArray: any[] }
type Glyph = {
  text: string
  width: number
  adjustment: number
  spacing: number
  painted: boolean
  at: number
}
type FontStream = {
  glyphs: Glyph[]
  cursor: number
  hidden: boolean
  aligned: boolean
}

// TextContent combines Tj, splits TJ and may synthesize whitespace. Its strings
// alone do not encode rendering mode, ligatures or character spacing.
export function glyphIndex(content: TextContent, list: Ops, O: Record<string, number>) {
  const visible = visibility(list, O)
  const fonts = new Map<string, FontStream>()
  let state = {
    font: '',
    size: 0,
    spacing: 0,
    word: 0,
    mode: 0,
    fill: 1,
    stroke: 1,
  }
  const stack: (typeof state)[] = []
  const marked: boolean[] = []
  let count = 0,
    hidden = false
  for (let i = 0; i < list.fnArray.length; i++) {
    const f = list.fnArray[i],
      a = list.argsArray[i]
    if (f === O.save || f === O.paintFormXObjectBegin) stack.push({ ...state })
    if (f === O.restore || f === O.paintFormXObjectEnd) state = stack.pop() ?? state
    if (f === O.beginMarkedContent || f === O.beginMarkedContentProps)
      marked.push(a?.[0] === 'OC' || !!marked.at(-1))
    if (f === O.endMarkedContent) marked.pop()
    if (f === O.setFont) [state.font, state.size] = a
    if (f === O.setCharSpacing) state.spacing = a[0]
    if (f === O.setWordSpacing) state.word = a[0]
    if (f === O.setTextRenderingMode) state.mode = a[0]
    if (f === O.setGState)
      for (const [key, val] of a[0]) {
        if (key === 'ca') state.fill = val
        if (key === 'CA') state.stroke = val
        if (key === 'Font') [state.font, state.size] = val
      }
    if (f !== O.showText) continue
    const mode = state.mode & 3
    const painted =
      !marked.at(-1) && mode !== 3 && ((mode !== 1 && state.fill > 0) || (mode !== 0 && state.stroke > 0))
    const stream = fonts.get(state.font) ?? {
      glyphs: [],
      cursor: 0,
      hidden: false,
      aligned: false,
    }
    fonts.set(state.font, stream)
    if (!painted) hidden = stream.hidden = true
    let last: Glyph | undefined
    for (const g of a[0]) {
      if (++count > 200000) fail('LIMIT')
      if (typeof g === 'number') {
        if (last) last.adjustment -= g / 1000
        continue
      }
      if (!g?.unicode) continue
      const spacing = (state.spacing + (g.isSpace ? state.word : 0)) / state.size
      last = {
        text: g.unicode,
        width: g.width / 1000,
        adjustment: 0,
        spacing,
        painted,
        at: i,
      }
      stream.glyphs.push(last)
    }
  }
  const plain = (s: string) => s.replace(/\s/g, '')
  const expected = new Map<string, string[]>()
  for (const item of content.items)
    if ('str' in item) {
      if (!expected.has(item.fontName)) expected.set(item.fontName, [])
      expected.get(item.fontName)!.push(item.str)
    }
  for (const [name, s] of fonts)
    s.aligned = plain(s.glyphs.map((g) => g.text).join('')) === plain(expected.get(name)?.join('') ?? '')
  return (item: TextItem, box: Box, operators: number[], blocked: Set<number>): number[] | null | undefined => {
    const s = fonts.get(item.fontName)
    // A missing mapping on a page containing suppressed text is never usable.
    if (!s?.aligned) return s?.hidden || (!s && hidden) || !visible(box) ? null : undefined
    const gs = graphemes(item.str)
    const weights: number[] = []
    let run = '',
      at = 0,
      ok = true
    const glyphs = s.glyphs
    const target = plain(item.str).length
    let seen = 0
    while (s.cursor < glyphs.length && !plain(glyphs[s.cursor].text)) s.cursor++
    const first = glyphs[s.cursor]?.at
    while (s.cursor < glyphs.length && seen < target) {
      const g = glyphs[s.cursor++]
      seen += plain(g.text).length
      if (!g.painted) blocked.add(g.at)
      run += g.text
      if (seen > target) {
        s.aligned = false
        return null
      }
      // A TJ number moves the origin of the *next* glyph. PDF.js puts
      // large gaps in their own TextItem; the preceding item ends at ink
      // advance, not the next origin. Keep internal kerning in this run.
      const advance = g.width + (seen === target ? 0 : g.spacing + g.adjustment)
      let end = at,
        joined = ''
      while (end < gs.length && joined.length < run.length) joined += gs[end++]
      if (joined.length > run.length) {
        // Multiple glyphs may form a single grapheme.
        weights[at] = (weights[at] ?? 0) + advance
        continue
      }
      if (joined !== run) ok = false
      // A single glyph expanding to several Unicode graphemes has no
      // physical interior caret. Duplicate the preceding stop.
      for (let index = at; index < end; index++) operators[index] = g.at
      while (at < end - 1) weights[at++] = 0
      weights[at] = (weights[at] ?? 0) + advance
      at++
      run = ''
    }
    // Keep the mapping for a negative pixel test only. A geometric veto
    // cannot become visible evidence even if its rectangle contains ink.
    if (!visible(box, first, glyphs[s.cursor - 1]?.at)) for (const op of operators) blocked.add(op)
    if (!ok || at !== gs.length || run || weights.some((n) => !Number.isFinite(n) || n < 0)) return undefined
    const total = weights.reduce((a, b) => a + b, 0)
    if (!total || Math.abs(total * item.transform[0] - item.width) > 0.02) return undefined
    let x = 0
    return [0, ...weights.map((n) => (x += n) / total)]
  }
}
