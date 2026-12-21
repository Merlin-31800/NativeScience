import { describe, expect, it } from 'vitest'
import { Window } from 'happy-dom'

const win = new Window()
;(globalThis as Record<string, unknown>).window = win
;(globalThis as Record<string, unknown>).document = win.document
;(globalThis as Record<string, unknown>).CustomEvent = win.CustomEvent
;(globalThis as Record<string, unknown>).Event = win.Event
;(globalThis as Record<string, unknown>).HTMLElement = win.HTMLElement
;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: unknown) =>
  setTimeout(cb, 16)
;(globalThis as Record<string, unknown>).cancelAnimationFrame = (id: unknown) =>
  clearTimeout(id as number)

import { Editor } from '@tiptap/core'
import { editorExtensions } from '../../src/renderer/src/components/word/editor/extensions'
import {
  addCommentToRange,
  commentAnchors,
  gotoComment,
} from '../../src/renderer/src/components/word/editor/comments'

const commented = (id: string, text: string) => ({
  type: 'text',
  text,
  marks: [{ type: 'comment', attrs: { ids: id } }],
})
const plain = (text: string) => ({ type: 'text', text })

/** three paragraphs with comment anchors 1/2/3 on their middle word */
const makeEditor = () =>
  new Editor({
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [plain('alpha '), commented('1', 'one'), plain(' tail')],
        },
        {
          type: 'docParagraph',
          content: [plain('beta '), commented('2', 'two'), plain(' tail')],
        },
        {
          type: 'docParagraph',
          content: [plain('gamma '), commented('3', 'three'), plain(' tail')],
        },
      ],
    },
  })

const makeEditorWithoutComments = () =>
  new Editor({
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        { type: 'docParagraph', content: [plain('no comments here')] },
      ],
    },
  })

/** the anchor id the caret currently sits on (±1 for block boundaries), if any */
function anchorIdAt(editor: Editor): string | null {
  const head = editor.state.selection.head
  for (const a of commentAnchors(editor.state.doc)) {
    if (head >= a.from - 1 && head <= a.to + 1) return a.id
  }
  return null
}

describe('comment navigation (Word CMT-09: Alt+R,N / Alt+R,V)', () => {
  it('collects inline and cross-paragraph anchors in document order', () => {
    const editor = makeEditor()
    const anchors = commentAnchors(editor.state.doc)
    expect(anchors.map((a) => a.id)).toEqual(['1', '2', '3'])
    // document order: each anchor starts after the previous one
    expect(anchors[1]!.from).toBeGreaterThan(anchors[0]!.from)
    expect(anchors[2]!.from).toBeGreaterThan(anchors[1]!.from)
    editor.destroy()
  })

  it('next navigates 1 → 2 → 3 and wraps back to 1 (Word: last wraps to first)', () => {
    const editor = makeEditor()
    editor.commands.setTextSelection(1) // doc start, before every anchor
    expect(gotoComment(editor, 1)).toBe(true)
    expect(anchorIdAt(editor)).toBe('1')
    gotoComment(editor, 1)
    expect(anchorIdAt(editor)).toBe('2')
    gotoComment(editor, 1)
    expect(anchorIdAt(editor)).toBe('3')
    gotoComment(editor, 1)
    expect(anchorIdAt(editor)).toBe('1') // wrap
    editor.destroy()
  })

  it('previous navigates backwards and wraps (3 → 2 → 1 → 3)', () => {
    const editor = makeEditor()
    const last = commentAnchors(editor.state.doc)[2]!
    editor.commands.setTextSelection(last.from)
    expect(gotoComment(editor, -1)).toBe(true)
    expect(anchorIdAt(editor)).toBe('2')
    gotoComment(editor, -1)
    expect(anchorIdAt(editor)).toBe('1')
    gotoComment(editor, -1)
    expect(anchorIdAt(editor)).toBe('3') // wrap to the last anchor
    editor.destroy()
  })

  it('returns false when the document has no comments', () => {
    const editor = makeEditorWithoutComments()
    expect(gotoComment(editor, 1)).toBe(false)
    expect(gotoComment(editor, -1)).toBe(false)
    editor.destroy()
  })

  it('anchors added later are picked up (addCommentToRange then navigate)', () => {
    const editor = makeEditorWithoutComments()
    expect(gotoComment(editor, 1)).toBe(false)
    // anchor a range on the sole paragraph (positions 1..text end)
    const end = editor.state.doc.content.content[0]!.nodeSize
    expect(addCommentToRange(editor, 1, end - 1, '7')).toBe(true)
    expect(gotoComment(editor, 1)).toBe(true)
    expect(anchorIdAt(editor)).toBe('7')
    editor.destroy()
  })
})
