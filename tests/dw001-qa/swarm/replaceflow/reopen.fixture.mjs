import { it, expect } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { openDocument, closeDocument } from '../../../../src/main/docx/headless/headlessDocument'

it('reopens saved bytes in a fresh process with bold confined to the second sentence', async () => {
  const root = process.env.DW_REPLACE_DIR
  const { pid, saved, expected, second, args } = JSON.parse(readFileSync(join(root, 'live.json')))
  expect(pid).not.toBe(process.pid)
  const start = performance.now()
  const bytes = readFileSync(join(root, 'active.docx'))
  const doc = await openDocument(bytes)
  try {
    const ms = performance.now() - start
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(saved)
    const body = doc.editor.state.doc
    expect(body.childCount).toBe(2)
    expect([body.firstChild.textContent, body.child(1).textContent]).toEqual(expected)
    const bold = doc.editor.schema.marks.bold
    expect(body.rangeHasMark(1, second.from, bold)).toBe(false)
    expect(body.rangeHasMark(second.from, second.from + args.html.length, bold)).toBe(true)
    writeFileSync(join(root, 'reopen.json'), JSON.stringify({ pid: process.pid, saved, ms }))
  } finally {
    closeDocument(doc)
  }
})
