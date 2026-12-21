// node_modules/.bin/vitest run --config tests/dw001-qa/swarm/notes/vitest.config.mjs
import { expect, test } from 'vitest'
import JSZip from 'jszip'
import { createRequire } from 'node:module'
import {
  openDocument,
  runTool,
  saveDocument,
  closeDocument,
} from '../../../../src/main/docx/headless/headlessDocument'
const { makeFixture, variants } = createRequire(import.meta.url)('../notes.cjs')

test('headless: delete then reinsert the same id and text without inheriting a stale hyperlink', async () => {
  const fixture = await variants(await makeFixture())
  const bytes = Buffer.from(fixture.reused, 'base64')
  const doc = await openDocument(bytes)
  try {
    const old = doc.side.footnotes[0]
    expect(old).toMatchObject({ id: '1', text: 'Foot Aold' })
    expect((await runTool(doc, 'delete_note', { kind: 'footnote', id: '1' })).mutated).toBe(true)
    expect((await runTool(doc, 'insert_footnote', { blockIndex: 2, text: old.text })).mutated).toBe(
      true,
    )
    const saved = await saveDocument(doc)
    const xml = await (await JSZip.loadAsync(saved)).file('word/footnotes.xml').async('string')
    expect(xml).not.toContain('obsolete')
    expect(xml).toContain('Foot Aold')
    const reopened = await openDocument(saved)
    try {
      const read = await runTool(reopened, 'read_notes', {})
      expect(read.output).toContain('id 1 (mark 1 in block 2): Foot Aold')
      expect(read.output).toContain('id 1 (mark 1 in block 1): End A')
    } finally {
      closeDocument(reopened)
    }
  } finally {
    closeDocument(doc)
  }
})
