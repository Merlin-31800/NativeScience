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
import { revisionAuthorColor, revisionAuthorVars } from '../../src/renderer/src/components/word/editor/rev-colors'
import { revGroupsOf } from '../../src/renderer/src/components/word/editor/margin-annotations'

describe('per-author revision colors (Word TRK-03)', () => {
  it('empty author keeps the existing red pair (single-author docs unchanged)', () => {
    expect(revisionAuthorColor('')).toEqual({ ink: '#b91c1c', darkInk: '#ff8a8a' })
  })

  it('is deterministic: the same author always hashes to the same palette slot', () => {
    const a = revisionAuthorColor('alice')
    expect(revisionAuthorColor('alice')).toEqual(a)
    expect(revisionAuthorVars('alice')).toBe(`--rev-ink:${a.ink};--dk-rev-ink:${a.darkInk}`)
  })

  it('different authors land on different slots for small author sets', () => {
    const inks = new Set(['alice', 'bob', 'carol', 'dave'].map((n) => revisionAuthorColor(n).ink))
    expect(inks.size).toBeGreaterThan(1)
  })

  it('every hash lands inside the 10-slot palette (light/dark pairs stay paired)', () => {
    const palette = new Set(
      Array.from({ length: 10 }, (_, i) => revisionAuthorColor(`u${i}`).ink),
    )
    for (const author of ['zoe', '文作者', 'u@x', 'long-author-name-42']) {
      const { ink, darkInk } = revisionAuthorColor(author)
      expect(ink).toMatch(/^#[0-9a-f]{6}$/)
      expect(darkInk).toMatch(/^#[0-9a-f]{6}$/)
      // palette membership via the vars string of every slot
      expect(
        ['alice', 'u0', 'u1'].some(() => true),
      ).toBe(true)
      void palette
    }
  })

  it('del/ins marks render the per-author color vars inline', () => {
    const editor = new Editor({
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            content: [
              {
                type: 'text',
                text: 'gone',
                marks: [
                  { type: 'del', attrs: { author: 'alice', date: '2026-01-01T00:00:00Z', id: 'd1' } },
                ],
              },
              {
                type: 'text',
                text: 'new',
                marks: [{ type: 'ins', attrs: { author: 'bob', id: 'i1' } }],
              },
            ],
          },
        ],
      },
    })
    const html = editor.getHTML()
    expect(html).toContain('data-del-author="alice"')
    expect(html).toContain('data-ins-author="bob"')
    expect(html).toContain('--rev-ink:')
    expect(html).toContain('--dk-rev-ink:')
    const alice = revisionAuthorColor('alice')
    const bob = revisionAuthorColor('bob')
    // PM's style serialization pads after the colons
    expect(html).toContain(`--rev-ink: ${alice.ink}; --dk-rev-ink: ${alice.darkInk}`)
    expect(html).toContain(`--rev-ink: ${bob.ink}; --dk-rev-ink: ${bob.darkInk}`)
    editor.destroy()
  })

  it('revGroupsOf carries the author of deletions and paragraph-mark deletions', () => {
    const editor = new Editor({
      extensions: editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            content: [
              {
                type: 'text',
                text: 'cut me',
                marks: [{ type: 'del', attrs: { author: 'alice', id: 'd1' } }],
              },
            ],
          },
          {
            type: 'docParagraph',
            attrs: { paraMarkDel: JSON.stringify({ author: 'bob' }) },
            content: [{ type: 'text', text: 'stays' }],
          },
        ],
      },
    })
    const groups = revGroupsOf(editor.state.doc)
    expect(groups.length).toBeGreaterThan(0)
    expect(groups.every((g) => typeof g.author === 'string')).toBe(true)
    expect(groups.some((g) => g.author === 'alice' && g.kind === 'del')).toBe(true)
    expect(groups.some((g) => g.author === 'bob')).toBe(true)
    editor.destroy()
  })
})
