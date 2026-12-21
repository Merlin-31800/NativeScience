import { describe, expect, it } from 'vitest'
import { Window } from 'happy-dom'

const win = new Window()
;(globalThis as Record<string, unknown>).window = win
;(globalThis as Record<string, unknown>).document = win.document
;(globalThis as Record<string, unknown>).CustomEvent = win.CustomEvent
;(globalThis as Record<string, unknown>).Event = win.Event
;(globalThis as Record<string, unknown>).HTMLElement = win.HTMLElement
;(globalThis as Record<string, unknown>).KeyboardEvent = win.KeyboardEvent
;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: unknown) =>
  setTimeout(cb, 16)
;(globalThis as Record<string, unknown>).cancelAnimationFrame = (id: unknown) =>
  clearTimeout(id as number)

import { Editor } from '@tiptap/core'
import { editorExtensions } from '../../src/renderer/src/components/word/editor/extensions'
import { LastEditTracker } from '../../src/renderer/src/components/word/editor/last-edit-jump'
import { sentenceRangeAround } from '../../src/renderer/src/components/word/editor/extend-selection'

const makeEditor = () =>
  new Editor({
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        { type: 'docParagraph', content: [{ type: 'text', text: 'alpha beta' }] },
        { type: 'docParagraph', content: [{ type: 'text', text: 'gamma delta' }] },
      ],
    },
  })

describe('LastEditTracker (Word KEY-07: Shift+F5 循环)', () => {
  it('consecutive edits within ±2 collapse into one entry', () => {
    const tr = new LastEditTracker()
    tr.push(10)
    tr.push(11)
    tr.push(12)
    expect(tr.size).toBe(1)
    // far enough → a second entry
    tr.push(40)
    expect(tr.size).toBe(2)
  })

  it('caps the ring at 4 entries (oldest dropped)', () => {
    const tr = new LastEditTracker()
    for (const p of [10, 50, 90, 130, 170, 210]) tr.push(p)
    expect(tr.size).toBe(4)
  })

  it('cycles in reverse order and wraps ([A,B,C] → B, A, C, B)', () => {
    const tr = new LastEditTracker()
    tr.push(10)
    tr.push(50)
    tr.push(90)
    expect(tr.jump()).toBe(50)
    expect(tr.jump()).toBe(10)
    expect(tr.jump()).toBe(90) // wraps to the latest
    expect(tr.jump()).toBe(50)
  })

  it('fewer than two distinct edits → nothing to jump', () => {
    const tr = new LastEditTracker()
    expect(tr.jump()).toBeNull()
    tr.push(10)
    tr.push(11) // same spot
    expect(tr.jump()).toBeNull()
  })

  it('a new edit after jumping resets the cycle to start from the previous one', () => {
    const tr = new LastEditTracker()
    tr.push(10)
    tr.push(50)
    expect(tr.jump()).toBe(10)
    tr.push(90) // fresh edit: top of the stack
    expect(tr.jump()).toBe(50)
  })
})

describe('Shift+F5 wiring (plugin end-to-end)', () => {
  it('edits + Shift+F5 keydown move the caret to the previous edit spot', () => {
    const editor = makeEditor()
    // edit 1 near the start of paragraph 1
    editor.commands.setTextSelection(3)
    editor.commands.insertContent('X')
    // edit 2 in paragraph 2 (its text starts at pos 15)
    editor.commands.setTextSelection(16)
    editor.commands.insertContent('Y')
    // paragraph 1 now reads "alXpha beta" (text positions are 1-based inside the block)
    expect(editor.state.doc.textBetween(1, 6)).toBe('alXph')

    editor.view.dom.dispatchEvent(
      new (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent('keydown', {
        key: 'F5',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    // back to the paragraph-1 edit spot
    expect(editor.state.selection.head).toBeLessThan(12)
    expect(editor.state.selection.empty).toBe(true)

    // second press wraps to the paragraph-2 edit
    editor.view.dom.dispatchEvent(
      new (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent('keydown', {
        key: 'F5',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(editor.state.selection.head).toBeGreaterThan(14)
    editor.destroy()
  })
})

describe('sentenceRangeAround (Word SEL-14: 边距 Ctrl+点击选句)', () => {
  it('returns the sentence containing the position', () => {
    const editor = new Editor({
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            content: [{ type: 'text', text: 'First sentence here. Second one follows!' }],
          },
        ],
      },
    })
    const doc = editor.state.doc
    // pos 8 is inside "sentence" of sentence one (text starts at 1)
    const r = sentenceRangeAround(doc, 8)!.from
    expect(r).toBe(1)
    const to = sentenceRangeAround(doc, 8)!.to
    expect(doc.textBetween(r, to)).toBe('First sentence here. ')
    // a position inside sentence two
    const r2 = sentenceRangeAround(doc, 25)!
    expect(doc.textBetween(r2.from, r2.to)).toBe('Second one follows!')
    editor.destroy()
  })
})
