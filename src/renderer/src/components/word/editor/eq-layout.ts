// Adapted from GenOffice Docs 0688a850. Copyright 2026 Mainfunc, Inc. Apache-2.0.
import { Node } from '@tiptap/core'

/** the plain characters of enclosed or combined characters: what a search, a count or a copy sees */
export function eqLayoutText(attrs: { kind?: unknown; a?: unknown; b?: unknown }): string {
  return attrs.kind === 'combine'
    ? `${String(attrs.a ?? '')}${String(attrs.b ?? '')}`
    : String(attrs.b ?? '')
}

const MARK_CLASSES: Record<string, string> = {
  '\u25cb': 'doc-enclose-circle',
  '\u25a1': 'doc-enclose-square',
  '\u25b3': 'doc-enclose-triangle',
  '\u25c7': 'doc-enclose-diamond',
}

/**
 * The class that draws an enclosure. The shapes are drawn, not set as glyphs:
 * a Latin font's circle or square is far smaller than the full-width one
 * Word encloses with.
 */
export const encloseMarkClass = (enclosure: string): string => MARK_CLASSES[enclosure] ?? ''

// Source XML is parser-owned. Do not import an arbitrary field from pasted HTML.
export const DocEqLayout = Node.create({
  name: 'docEqLayout',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  addAttributes() {
    const onElement = (name: string, attr: string, fallback: string | null) => ({
      default: fallback,
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs[name] === null || attrs[name] === '' ? {} : { [attr]: String(attrs[name]) },
    })
    return {
      kind: onElement('kind', 'data-doc-eq-layout', 'enclose'),
      a: onElement('a', 'data-a', ''),
      b: onElement('b', 'data-b', ''),
      style: onElement('style', 'data-fit', null),
      xml: { default: '', rendered: false },
    }
  },
  renderText({ node }) {
    return eqLayoutText(node.attrs)
  },
  renderHTML({ node, HTMLAttributes }) {
    const { kind, a, b } = node.attrs
    if (kind === 'combine') {
      return [
        'span',
        { ...HTMLAttributes, class: 'doc-combine-chars' },
        ['span', {}, String(a)],
        ['span', {}, String(b)],
      ]
    }
    return [
      'span',
      {
        ...HTMLAttributes,
        class:
          'doc-enclose-chars' +
          (node.attrs.style === 'enlarge' ? ' doc-enclose-enlarge' : '') +
          (Array.from(String(b)).length > 1 ? ' doc-enclose-two' : ''),
      },
      ['span', { class: `doc-enclose-mark ${encloseMarkClass(String(a))}` }, String(a)],
      ['span', { class: 'doc-enclose-text' }, String(b)],
    ]
  },
})
