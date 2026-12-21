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
  reviewingPaneItems,
  reviewingPaneSummary,
} from '../../src/renderer/src/components/word/editor/reviewing-pane'

const makeEditor = () =>
  new Editor({
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [
            { type: 'text', text: 'keep ' },
            {
              type: 'text',
              text: 'tracked insert',
              marks: [{ type: 'ins', attrs: { author: 'alice', id: 'i1' } }],
            },
            {
              type: 'text',
              text: ' and gone text',
              marks: [{ type: 'del', attrs: { author: 'bob', id: 'd1' } }],
            },
            {
              type: 'text',
              text: ' noted',
              marks: [{ type: 'comment', attrs: { ids: '5' } }],
            },
          ],
        },
      ],
    },
  })

describe('reviewing pane items (Word CMT-10)', () => {
  it('lists revisions and comment threads in document order', () => {
    const editor = makeEditor()
    const items = reviewingPaneItems(editor.state.doc, [
      {
        id: '5',
        parentId: null,
        author: 'carol',
        text: 'check this',
        done: false,
        date: '2026-01-01T00:00:00Z',
      } as never,
    ])
    const kinds = items.map((i) => i.type)
    expect(kinds).toEqual(['revision', 'revision', 'comment'])
    const revs = items.filter((i) => i.type === 'revision')
    expect(revs[0]!.group).toBe('ins')
    expect(revs[0]!.author).toBe('alice')
    expect(revs[0]!.snippet).toContain('tracked insert')
    expect(revs[1]!.group).toBe('del')
    expect(revs[1]!.author).toBe('bob')
    const cmt = items[2]!
    expect(cmt.type === 'comment' && cmt.id).toBe('5')
    expect(cmt.type === 'comment' && cmt.snippet).toBe('check this')
    // strictly ascending document positions
    expect(items[1]!.from).toBeGreaterThan(items[0]!.from)
    expect(items[2]!.from).toBeGreaterThan(items[1]!.from)
    editor.destroy()
  })

  it('replies fold into their thread entry and count toward the summary', () => {
    const editor = makeEditor()
    const comments = [
      { id: '5', parentId: null, author: 'carol', text: 'check this', done: false },
      { id: '6', parentId: '5', author: 'alice', text: 'reply one', done: false },
      { id: '7', parentId: '5', author: 'bob', text: 'reply two', done: false },
    ] as never[]
    const items = reviewingPaneItems(editor.state.doc, comments)
    const threads = items.filter((i) => i.type === 'comment')
    expect(threads.length).toBe(1) // replies are not standalone entries
    const summary = reviewingPaneSummary(items)
    expect(summary.revisions).toBe(2)
    expect(summary.comments).toBe(3) // thread + 2 replies, as Word counts
    editor.destroy()
  })

  it('empty document yields an empty list and zero summary', () => {
    const editor = new Editor({
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph', content: [] }] },
    })
    const items = reviewingPaneItems(editor.state.doc, [])
    expect(items).toEqual([])
    expect(reviewingPaneSummary(items)).toEqual({ revisions: 0, comments: 0 })
    editor.destroy()
  })
})
