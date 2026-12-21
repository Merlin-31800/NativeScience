import { afterEach, it, expect } from 'vitest'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { undo, redo } from '@tiptap/pm/history'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { buildBlankDocx } from '@genoffice/docx-engine'
import {
  openDocument,
  closeDocument,
  runTool,
  saveDocument,
} from '../../../../src/main/docx/headless/headlessDocument'
import fixture from './fixture.cjs'
const { field, citation, ops, seed } = fixture
const sessions = []
const part = 'word/document.xml'
mkdirSync('.tmp/aifield', { recursive: true })
const dir = mkdtempSync('.tmp/aifield/run-')
const open = async (bytes) => {
  const d = await openDocument(bytes ?? (await seed(await buildBlankDocx())))
  sessions.push(d)
  return d
}
afterEach(() => {
  for (const doc of sessions.splice(0)) closeDocument(doc)
})
const doOps = (d, ops) => runTool(d, 'apply_ops', { ops })
const refresh = { op: 'updateFields', scope: 'all' }
async function xmlOf(bytes) {
  return (await JSZip.loadAsync(bytes, { checkCRC32: true })).file(part).async('string')
}
function text(doc) {
  return doc.editor.state.doc.textContent
}
function parser(xml) {
  return new DOMParser().parseFromString(xml, 'application/xml')
}
const sha = (b) => createHash('sha256').update(b).digest('hex')
it('SEQ, REF, PAGEREF and Zotero survive save and reopen', async () => {
  const input = process.env.DW_FIELD_UPSTREAM
    ? readFileSync(process.env.DW_FIELD_UPSTREAM)
    : await seed(await buildBlankDocx())
  const d = await open(input)
  const start = performance.now()
  const r = await doOps(d, ops)
  const ms = performance.now() - start
  expect(r.isError, r.output).toBeFalsy()
  expect(text(d)).toBe('见图2图1图2所在页1数据来源[1]附录')
  const after = await saveDocument(d)
  writeFileSync(dir + '/saved.docx', after)
  const xml = await xmlOf(after)
  const doc = parser(xml)
  const codes = Array.from(doc.getElementsByTagName('w:instrText'), (x) => x.textContent.trim())
  expect(codes).toEqual([
    'REF FigB \\h',
    'SEQ Figure \\* ARABIC',
    'SEQ Figure \\* ARABIC',
    'PAGEREF FigB \\h',
    'ADDIN ' + citation,
  ])
  const reopened = await open(after)
  expect(text(reopened)).toBe(text(d))
  expect(reopened.editor.state.doc.child(1).type.name).toBe('docParagraph')
  const fields = doc.getElementsByTagName('w:fldChar')
  expect(fields[12].getAttribute('w:dirty')).not.toBe('true')
  const summary = { input: sha(input), saved: sha(after), codes, ms, text: text(reopened) }
  writeFileSync(dir + '/verified.json', JSON.stringify(summary, null, 2))
  console.log(dir, summary.input, ms)
})
it('recomputes a forward REF after a SEQ restart in the same batch and preserves the other fields', async () => {
  const d = await open()
  const r = await doOps(d, ops)
  expect(r.isError, r.output).toBeFalsy()
  const bytes = await saveDocument(d)
  const fresh = await open(bytes)
  const before = fresh.editor.state.doc
  const start = await doOps(fresh, [field(0, 'SEQ', 'Figure \\r 10'), refresh])
  expect(start.isError, start.output).toBeFalsy()
  expect(text(fresh)).toBe('见图1210图11图12所在页1数据来源[1]附录')
  expect(undo(fresh.editor.state, fresh.editor.view.dispatch)).toBe(true)
  expect(fresh.editor.state.doc.eq(before)).toBe(true)
  expect(redo(fresh.editor.state, fresh.editor.view.dispatch)).toBe(true)
  const final = await saveDocument(fresh)
  const xml = await xmlOf(final)
  const beforeXml = await xmlOf(bytes)
  const ps = (s) => s.match(/<w:p[ >][\s\S]*?<\/w:p>/g)
  expect(ps(xml).slice(3)).toEqual(ps(beforeXml).slice(3))
  const reopened = await open(final)
  expect(text(reopened)).toBe(text(fresh))
})
it.each([
  ['BIBLIOGRAPHY', '[1]'],
  ['ZOTERO_ITEM CSL_CITATION {', '[1]'],
  ['ZOTERO_ITEM CSL_CITATION {"citationItems":[]}', '[1]'],
  ['ZOTERO_ITEM CSL_CITATION {"citationItems":[{}]}', '[1]'],
  [citation, ''],
])('reject invalid ADDIN %s before dispatch', async (args, result) => {
  const d = await open()
  const before = d.editor.state.doc
  const r = await doOps(d, [ops[0], field(1, 'ADDIN', args, result)])
  expect(r.isError).toBe(true)
  expect(d.editor.state.doc.eq(before)).toBe(true)
})
it('rejects duplicate bookmarks and unresolved names atomically', async () => {
  const d = await open()
  for (const bad of [
    [ops[2], ops[2]],
    [ops[0], field(1, 'REF', 'NoSuch')],
  ]) {
    const before = d.editor.state.doc
    expect((await doOps(d, bad)).isError).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
  }
})
it('preserves locked, nested, multi-run, MathType, and chapter-switch field XML', async () => {
  const a = await open()
  await doOps(a, [ops[0]])
  const z = await JSZip.loadAsync(await saveDocument(a))
  const xml = await z.file(part).async('string')
  const seq = xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g).find((p) => p.includes('SEQ Figure'))
  const complex = [
    seq.replace('w:fldCharType="begin"', 'w:fldCharType="begin" w:fldLock="true"'),
    seq.replace('SEQ Figure', 'SEQ MTEqn'),
    seq.replace('SEQ Figure', 'SEQ Figure \\s 1'),
    seq.replace(
      'w:fldCharType="separate"/>',
      'w:fldCharType="separate"/></w:r><w:r><w:t>split</w:t>',
    ),
    seq.replace(
      'w:fldCharType="separate"/>',
      'w:fldCharType="separate"/><w:fldChar w:fldCharType="begin"/><w:instrText>PAGE</w:instrText><w:fldChar w:fldCharType="separate"/><w:t>4</w:t><w:fldChar w:fldCharType="end"/>',
    ),
  ]
  for (const p of complex) {
    expect(p).not.toBe(seq)
    z.file(part, xml.replace(seq, p))
    const doc = await open(await z.generateAsync({ type: 'nodebuffer' }))
    expect(JSON.stringify(doc.editor.state.doc.child(1).toJSON())).not.toContain('instrField')
    const edit = await doOps(doc, [field(0, 'AUTHOR', '', 'author'), refresh])
    expect(edit.isError, edit.output).toBeFalsy()
    const result = await xmlOf(await saveDocument(doc))
    expect(result).toContain(p)
  }
})

it('keeps restart and repeat numbering consistent after reopen and an explicit update', async () => {
  const d = await open()
  const result = await doOps(d, [
    field(1, 'SEQ', 'Figure \\r 5'),
    field(2, 'SEQ', 'Figure \\c'),
    field(3, 'SEQ', 'Figure \\* ARABIC'),
  ])
  expect(result.isError, result.output).toBeFalsy()
  expect(text(d)).toBe('见图5图5所在页6数据来源附录')
  const reopened = await open(await saveDocument(d))
  const r = await doOps(reopened, [refresh])
  expect(r.mutated).toBe(false)
  expect(text(reopened)).toBe(text(d))
})
