import type { Node as PmNode } from '@tiptap/pm/model'
import { Decoration } from '@tiptap/pm/view'
import { cssLineHeight } from '../line-metrics'

// GenOffice Docs 0688a850, line-metrics.ts and text-layout/inline-segments.ts.
// A ballot box also gets the symbol face when typed as ordinary text. Star
// symbols here are limited to custom checkbox states, never ordinary prose.
export const CHECKBOX_FACTOR = 1.3301
const ballot = /[\u2610-\u2612]/
const symbols = /[\u2605\u2606\u2610-\u2612]/
export function usesCheckboxFace(child: PmNode): boolean {
  if (!child.text || !symbols.test(child.text)) return false
  const raw = child.marks.find((m) => m.type.name === 'docTextStyle')?.attrs.rawRPr
  if (raw && /<w:rFonts\b[^>]*\bw:hint=["']eastAsia["']/.test(raw)) return false
  return ballot.test(child.text) || child.marks.some((m) => m.type.name === 'ctrlCheckbox')
}

export function addCheckboxGlyphs(node: PmNode, pos: number, decos: Decoration[]): void {
  if (!symbols.test(node.textContent)) return
  const exact = node.attrs.lineRule === 'exact'
  const lh = cssLineHeight(node.attrs.lineRule, node.attrs.lineRawTwips, node.attrs.lineSpacing)
  const style =
    "font-family:'Segoe UI Symbol GO';" +
    (exact
      ? 'line-height:0'
      : '--doc-line-factor:' + CHECKBOX_FACTOR + (lh ? ';line-height:' + lh : ''))
  node.forEach((child, offset) => {
    if (!child.text || !usesCheckboxFace(child)) return
    const control = child.marks.some((m) => m.type.name === 'ctrlCheckbox')
    const re = control ? /[\u2605\u2606\u2610-\u2612]+/g : /[\u2610-\u2612]+/g
    for (const match of child.text.matchAll(re)) {
      const from = pos + 1 + offset + match.index
      decos.push(
        Decoration.inline(from, from + match[0].length, {
          class: exact ? 'doc-sym-fb' : 'doc-run-lf doc-sym-fb',
          style,
        }),
      )
    }
  })
}
