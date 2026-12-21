// Adapted for Native Science from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { collectFields, fieldCodesPluginKey, isFieldCodeShown } from './field-codes'
import { mergeFieldText, mergeFieldName, type MergeRecord } from './merge-value'

const key = new PluginKey<MergeRecord | null>('mergePreview')

// Keep the field text and its marks in the document. Values live only in
// display decorations, never in save payloads, history or the clipboard slice.
function decorate(state: EditorState, row: MergeRecord) {
  const decorations: Decoration[] = []
  for (const { from, to, instr } of collectFields(state.doc)) {
    if (!mergeFieldName(instr) || isFieldCodeShown(state, { from, to })) continue
    const text = mergeFieldText(instr, row)
    const marks = (state.doc.nodeAt(from)?.marks ?? []).filter(
      (m) => m.type.name !== 'instrField' && m.type.name !== 'refField',
    )
    decorations.push(Decoration.inline(from, to, { class: 'doc-field-result-hidden' }))
    decorations.push(
      Decoration.widget(
        from,
        () => {
          const span = document.createElement('span')
          span.className = 'doc-merge-preview'
          span.textContent = text
          return span
        },
        { side: -1, marks, key: 'mp:' + from + ':' + text },
      ),
    )
  }
  return DecorationSet.create(state.doc, decorations)
}

export const MergePreviewExtension = Extension.create({
  name: 'mergePreview',
  addProseMirrorPlugins() {
    let cache: {
      doc: EditorState['doc']
      row: MergeRecord
      codes: unknown
      decos: DecorationSet
    } | null = null
    return [
      new Plugin<MergeRecord | null>({
        key,
        state: {
          init: () => null,
          apply(tr, old) {
            const meta = tr.getMeta(key) as { row: MergeRecord | null } | undefined
            return meta ? meta.row : old
          },
        },
        props: {
          decorations(state) {
            const row = key.getState(state)
            if (!row) {
              cache = null
              return null
            }
            const codes = fieldCodesPluginKey.getState(state)
            if (cache?.doc !== state.doc || cache.row !== row || cache.codes !== codes)
              cache = { doc: state.doc, row, codes, decos: decorate(state, row) }
            return cache.decos
          },
        },
      }),
    ]
  },
})

export function showMergeRecord(editor: Editor, row: MergeRecord | null) {
  if (editor.isDestroyed || (key.getState(editor.state) ?? null) === row) return
  editor.view.dispatch(editor.state.tr.setMeta(key, { row }).setMeta('addToHistory', false))
}
