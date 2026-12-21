import { Extension } from '@tiptap/core'
import { GapCursor } from '@tiptap/pm/gapcursor'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { TRACK_IGNORE } from './revisions'

const key = new PluginKey('trailingTableExit')

export const TrailingTableExitExtension = Extension.create({
  name: 'trailingTableExit',

  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        key,
        appendTransaction(transactions, oldState, newState) {
          // Native Science DW-001. A typed, formatted or split exit is authored.
          // Clearing text later must not recreate the marker. Splitting keeps the
          // original left node, so keepOnSplit alone cannot clear both sides.
          if (oldState.doc.lastChild?.attrs.tableExitPlaceholder && transactions.some(tr => tr.docChanged)) {
            const tr = newState.tr
            const end = newState.doc.childCount - 1
            newState.doc.forEach((node, pos, index) => {
              if (!node.attrs.tableExitPlaceholder) return
              if (index === end && index > 0 && newState.doc.child(index - 1).type.name === 'docTable' &&
                  node.content.size === 0 && node.sameMarkup(oldState.doc.lastChild!)) return
              tr.setNodeAttribute(pos, 'tableExitPlaceholder', false)
            })
            return tr.docChanged ? tr.setMeta(TRACK_IGNORE, true) : null
          }
          if (
            !editor.view.editable ||
            oldState.doc !== newState.doc ||
            !(newState.selection instanceof GapCursor) ||
            newState.selection.from !== newState.doc.content.size ||
            newState.doc.lastChild?.type.name !== 'docTable' ||
            !transactions.some((transaction) => transaction.selectionSet && !transaction.docChanged)
          ) {
            return null
          }

          const paragraph = newState.schema.nodes.docParagraph?.createAndFill({ tableExitPlaceholder: true })
          if (!paragraph) return null
          const pos = newState.doc.content.size
          const transaction = newState.tr.insert(pos, paragraph)
          // leaving the table is navigation, not authoring: no revision mark
          return transaction
            .setMeta('addToHistory', false)
            .setMeta('preventUpdate', true)
            .setMeta(TRACK_IGNORE, true)
            .setSelection(TextSelection.create(transaction.doc, pos + 1))
            .scrollIntoView()
        },
      }),
    ]
  },
})
