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
import { levelRange, stepExtend } from '../../src/renderer/src/components/word/editor/extend-selection'
import { revisionAtSelection } from '../../src/renderer/src/components/word/editor/revisions'

const para = (text: string) => ({
  type: 'docParagraph',
  content: text ? [{ type: 'text', text }] : [],
})

/** one paragraph: two sentences, caret anchor inside "world" of sentence one */
const makeEditor = () =>
  new Editor({
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [{ type: 'text', text: 'Hello world foo. Second sentence bar!' }],
        },
        para('other paragraph'),
      ],
    },
  })

const ins = (text: string) => ({
  type: 'text',
  text,
  marks: [{ type: 'ins', attrs: { author: 'alice', date: '2026-01-01T00:00:00Z', id: 'i1' } }],
})

const makeRevisionEditor = () =>
  new Editor({
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [{ type: 'text', text: 'keep ' }, ins('tracked insert'), { type: 'text', text: ' tail' }],
        },
      ],
    },
  })

describe('F8 extend selection (Word SEL-12)', () => {
  it('level ranges nest: word ⊆ sentence ⊆ paragraph ⊆ document', () => {
    const editor = makeEditor()
    const doc = editor.state.doc
    // caret inside "world": paragraph text starts at pos 1, "world" = offset 6..11
    const anchor = 1 + 8
    const word = levelRange(doc, anchor, 1)!
    const sentence = levelRange(doc, anchor, 2)!
    const paragraph = levelRange(doc, anchor, 3)!
    const whole = levelRange(doc, anchor, 4)!
    expect(doc.textBetween(word.from, word.to)).toBe('world')
    // ICU sentence segmentation keeps the whitespace after the period, matching
    // Word's sentence selection
    expect(doc.textBetween(sentence.from, sentence.to)).toBe('Hello world foo. ')
    expect(paragraph.from).toBe(1)
    expect(paragraph.to).toBe(1 + doc.child(0).content.size)
    expect(whole).toEqual({ from: 0, to: doc.content.size })
    expect(word.from).toBeGreaterThanOrEqual(sentence.from)
    expect(word.to).toBeLessThanOrEqual(sentence.to)
    expect(sentence.from).toBeGreaterThanOrEqual(paragraph.from)
    expect(sentence.to).toBeLessThanOrEqual(paragraph.to)
    editor.destroy()
  })

  it('F8 expands word → sentence → paragraph → document; Shift+F8 shrinks back', () => {
    const editor = makeEditor()
    editor.commands.setTextSelection(1 + 8) // inside "world"
    stepExtend(editor.view, 1) // word
    expect(editor.state.selection.from).toBe(1 + 6)
    expect(editor.state.selection.to).toBe(1 + 11)
    stepExtend(editor.view, 1) // sentence (ICU keeps the trailing space, 17 chars)
    expect(editor.state.selection.from).toBe(1)
    expect(editor.state.selection.to).toBe(1 + 17)
    stepExtend(editor.view, 1) // paragraph
    expect(editor.state.selection.to).toBe(1 + editor.state.doc.child(0).content.size)
    stepExtend(editor.view, 1) // whole document
    expect(editor.state.selection.from).toBe(0)
    expect(editor.state.selection.to).toBe(editor.state.doc.content.size)
    stepExtend(editor.view, -1) // back to paragraph
    expect(editor.state.selection.to).toBe(1 + editor.state.doc.child(0).content.size)
    stepExtend(editor.view, -1) // sentence
    expect(editor.state.selection.to).toBe(1 + 17)
    stepExtend(editor.view, -1) // word
    expect(editor.state.selection.to).toBe(1 + 11)
    editor.destroy()
  })

  it('Shift+F8 below word level stops extending and collapses the caret to the anchor', () => {
    const editor = makeEditor()
    editor.commands.setTextSelection(1 + 8)
    stepExtend(editor.view, 1)
    stepExtend(editor.view, -1)
    const sel = editor.state.selection
    expect(sel.empty).toBe(true)
    expect(sel.from).toBe(1 + 8)
    // extend mode is off: a further Shift+F8 is a no-op, F8 restarts at word
    stepExtend(editor.view, -1)
    expect(editor.state.selection.empty).toBe(true)
    stepExtend(editor.view, 1)
    expect(editor.state.selection.to).toBe(1 + 11)
    editor.destroy()
  })

  it('typing ends extend mode (foreign transaction resets the state)', () => {
    const editor = makeEditor()
    editor.commands.setTextSelection(1 + 8)
    stepExtend(editor.view, 2) // sentence level
    editor.commands.insertContentAt(1 + 2, 'X')
    // after the edit, F8 must restart from word level (mode was reset), not jump to document
    stepExtend(editor.view, 1)
    expect(editor.state.selection.to - editor.state.selection.from).toBeLessThan(10)
    editor.destroy()
  })
})

describe('revisionAtSelection (Word TRK-08 context menu)', () => {
  it('finds the revision containing the caret', () => {
    const editor = makeRevisionEditor()
    const p = editor.state.doc.child(0)
    // "tracked insert" starts after "keep " (5 chars)
    const insStart = 1 + 5
    const insEnd = insStart + 'tracked insert'.length
    editor.commands.setTextSelection(insStart + 3)
    const r = revisionAtSelection(editor)
    expect(r).not.toBeNull()
    expect(r!.from).toBe(insStart)
    expect(r!.to).toBe(insEnd)
    editor.destroy()
  })

  it('returns null when the caret is outside any revision', () => {
    const editor = makeRevisionEditor()
    editor.commands.setTextSelection(2) // inside "keep "
    expect(revisionAtSelection(editor)).toBeNull()
    editor.destroy()
  })

  it('a selection overlapping the revision matches (no forward fallback)', () => {
    const editor = makeRevisionEditor()
    const insStart = 1 + 5
    editor.commands.setTextSelection({ from: insStart - 1, to: insStart + 2 })
    expect(revisionAtSelection(editor)).not.toBeNull()
    // entirely before → null even though a revision exists later
    editor.commands.setTextSelection({ from: 1, to: 2 })
    expect(revisionAtSelection(editor)).toBeNull()
    editor.destroy()
  })
})
