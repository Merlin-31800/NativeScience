// Adapted from GenOffice Docs 0688a850, text-layout/inline-segments.ts.
// Copyright 2026 Mainfunc, Inc. Apache-2.0.
import type { Node as PmNode } from '@tiptap/pm/model'
import { Decoration } from '@tiptap/pm/view'

const cache = new WeakMap<PmNode, number[]>()

function digit(ch: string | undefined): number {
  if (!ch) return 0
  if (ch >= '0' && ch <= '9') return 1
  if (ch >= '\u0660' && ch <= '\u0669') return 2
  if (ch >= '\u06f0' && ch <= '\u06f9') return 3
  return 0
}

function runIsRtl(node: PmNode): boolean {
  return node.marks.some((m) => m.type.name === 'docTextStyle' && m.attrs.rtl === true)
}

// Word treats /, - and + as neutral between same-script digit groups when
// the separator or a neighbour is RTL. Decimal and time separators stay joined.
// Text nodes may split at a mark change. Inline objects break adjacency.
function offsets(block: PmNode): number[] {
  const result: number[] = []
  block.forEach((run, start, k) => {
    if (!run.isText || !run.text || !/[+/-]/.test(run.text)) return
    const text = run.text
    const rtl = runIsRtl(run)
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '/' && text[i] !== '-' && text[i] !== '+') continue
      const prev = i === 0 && k > 0 ? block.child(k - 1) : null
      const next = i + 1 === text.length ? block.maybeChild(k + 1) : null
      const left = digit(i ? text[i - 1] : prev?.text?.at(-1))
      if (!left || left !== digit(text[i + 1] ?? next?.text?.[0])) continue
      if (rtl || (prev && runIsRtl(prev)) || (next && runIsRtl(next))) result.push(start + i)
    }
  })
  return result
}

export function addRtlSeparators(block: PmNode, pos: number, decos: Decoration[]): void {
  if (!/[+/-]/.test(block.textContent)) return
  let at = cache.get(block)
  if (!at) {
    at = offsets(block)
    cache.set(block, at)
  }
  for (const i of at) {
    decos.push(
      Decoration.inline(pos + 1 + i, pos + 2 + i, {
        class: 'doc-rtl-sep',
        style: 'unicode-bidi:isolate',
      }),
    )
  }
}
