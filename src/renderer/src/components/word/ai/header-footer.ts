// Native Science DW-001. Escaped newline behavior from GenOffice Docs 0688a850,
// Apache-2.0, Copyright 2026 Mainfunc, Inc. Named STYLEREF is a local extension.
import type { Editor } from '@tiptap/core'
import type { AiStyleAccess } from './style-ops'
import { isTrackedDeleted } from './doc-utils'
import { normalizeStyleName } from '../editor/styleref'
import { namedHeadingToken } from '../editor/hf-text'

export function resolveHeaderFooterText(
  input: string,
  editor: Editor,
  styles?: AiStyleAccess,
): { text: string } | { error: string } {
  const text = input.includes('\n') ? input : input.replace(/\\n/g, '\n')
  if (text.length > 2000)
    return { error: 'text is too long for a header/footer (2000 characters max)' }
  const matches = Array.from(text.matchAll(namedHeadingToken))
  const plain = text.replace(namedHeadingToken, '').replace(/\{(?:PAGE|NUMPAGES|DATE|TIME)\}/g, '')
  if (matches.length > 1 || /\{STYLEREF/i.test(plain) || /\{[A-Z]+\b[^{}]*\}/.test(plain)) {
    return {
      error:
        'Unknown field or ambiguous reference. Use one {STYLEREF:Heading 1} and standard page fields.',
    }
  }
  if (!matches.length) return { text }

  const name = normalizeStyleName(matches[0][1])
  const style = styles
    ?.list()
    .find((s) => s.type === 'paragraph' && normalizeStyleName(s.name) === name)
  if (!style) return { error: 'Heading style was not found in this document' }
  let found = false
  editor.state.doc.forEach((node) => {
    if (found || !node.textContent.trim() || isTrackedDeleted(node)) return
    found = node.attrs.styleId
      ? node.attrs.styleId === style.styleId
      : node.type.name === 'docHeading' && name === 'h' + node.attrs.level
  })
  if (!found) return { error: 'No matching chapter heading in this document' }
  return { text }
}
