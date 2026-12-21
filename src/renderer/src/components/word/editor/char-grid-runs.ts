import { appendsAtEnd, touchedTopLevelBlocks } from './touched-blocks'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

// Only mounted for grids which distinguish full-width glyphs. Half-width
// kana and Western digits keep their natural width even among CJK text.
const fullWidth =
  /[\u1100-\u11ff\u3000-\u30ff\u3130-\u318f\u3400-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{323af}]+/gu

function gridRuns(doc: PMNode, from = 0, to = doc.content.size): Decoration[] {
  const decorations: Decoration[] = []
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.text) return
    for (const run of node.text.matchAll(fullWidth)) {
      const start = pos + run.index
      decorations.push(
        Decoration.inline(start, start + run[0].length, {
          class: 'doc-grid-full',
        }),
      )
    }
  })
  return decorations
}

export const gridRunKey = new PluginKey<DecorationSet>('charGridRuns')
export const gridRunPlugin = new Plugin<DecorationSet>({
  key: gridRunKey,
  state: {
    init: (_, state) => DecorationSet.create(state.doc, gridRuns(state.doc)),
    apply: (tr, prev) => {
      if (!tr.docChanged) return prev
      const { doc } = tr
      const touched = touchedTopLevelBlocks(tr)
      if (!touched) return DecorationSet.create(doc, gridRuns(doc))
      let set = appendsAtEnd(tr) ? prev : prev.map(tr.mapping, doc)
      for (const offset of touched) {
        const block = doc.nodeAt(offset)
        if (!block) continue
        const end = offset + block.nodeSize
        set = set.remove(set.find(offset, end))
        set = set.add(doc, gridRuns(doc, offset, end))
      }
      return set
    },
  },
  props: {
    decorations: (state) => gridRunKey.getState(state),
  },
})
