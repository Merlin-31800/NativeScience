import { afterEach, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import JSZip from 'jszip'
import {
  blankDocument,
  openDocument,
  closeDocument,
  fillFromHtml,
  runTool,
  saveDocument,
} from '../../../../src/main/docx/headless/headlessDocument'
import { readSections } from '@genoffice/docx-engine'
import { noteBlockSections } from '../../../../src/renderer/src/components/word/ai/note-ops'
import { noteMarkText } from '../../../../src/renderer/src/components/word/note-format'

import {
  liveNoteRefs,
  resolvePageFootnotes,
  syncNoteRefSupDisplay,
} from '../../../../src/renderer/src/components/word/footnote-pagination'

const [fixture] = createRequire(import.meta.url)('../notedesk/cases.cjs')
const opened = []
afterEach(() => {
  for (const d of opened.splice(0)) closeDocument(d)
})
async function open(bytes) {
  const d = await (bytes ? openDocument(bytes) : blankDocument())
  opened.push(d)
  return d
}
async function sectionDoc(custom = false) {
  const d = await open()
  fillFromHtml(d, '<p>left</p><p>middle</p><p>right</p>')
  const zip = await JSZip.loadAsync(await fixture.seed(Buffer.from(await saveDocument(d))))
  const section = (fmt, start) =>
    '<w:sectPr><w:footnotePr><w:numFmt w:val="' +
    fmt +
    '"/><w:numStart w:val="' +
    start +
    '"/><w:numRestart w:val="eachSect"/></w:footnotePr></w:sectPr>'
  const ref = custom
    ? '<w:rPr><w:color w:val="AB1234"/></w:rPr><w:footnoteReference w:id="1" w:customMarkFollows="1"/><w:t>&amp;</w:t>'
    : '<w:footnoteReference w:id="1"/>'
  const body =
    '<w:body><w:p><w:pPr>' +
    section('upperRoman', 4) +
    '</w:pPr>' +
    '<w:r><w:t>left</w:t></w:r><w:r>' +
    ref +
    '</w:r></w:p>' +
    '<w:p><w:r><w:t>middle</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>right</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>' +
    section('lowerLetter', 7) +
    '</w:body>'
  const path = 'word/document.xml'
  zip.file(
    path,
    (await zip.file(path).async('string')).replace(/<w:body>[\s\S]*?<\/w:body>/, () => body),
  )
  return open(await zip.generateAsync({ type: 'uint8array' }))
}
function markers(d) {
  const refs = []
  d.editor.state.doc.descendants((n) => {
    if (n.type.name !== 'docNoteRef') return
    const { kind, id, num, fmt, mark } = n.attrs
    refs.push([kind, id, mark ?? noteMarkText(kind, num, fmt)])
  })
  return refs
}
async function mutate(d, tool, args) {
  const result = await runTool(d, tool, args)
  expect(result.mutated, result.output).toBe(true)
}
const foot = (id, label) => ['footnote', id, label]
const end = ['endnote', '1', 'i']
it('respects per-section start, format and restart through insert, delete and DOCX reopen', async () => {
  const d = await sectionDoc()
  expect(markers(d)).toEqual([foot('1', 'IV'), end])
  await mutate(d, 'insert_footnote', { blockIndex: 1, text: 'First' })
  await mutate(d, 'insert_footnote', { blockIndex: 2, afterText: 'right', text: 'Second' })
  expect(markers(d)).toEqual([foot('1', 'IV'), foot('2', 'g'), foot('3', 'h'), end])
  await mutate(d, 'delete_note', { kind: 'footnote', id: '2' })
  const expected = [foot('1', 'IV'), foot('3', 'g'), end]
  expect(markers(d)).toEqual(expected)
  const reopened = await open(await saveDocument(d))
  expect(markers(reopened)).toEqual(expected)
  expect(reopened.side.footnotes.map((n) => n.text)).toEqual(['Foot seed', 'Second'])
})
it('preserves a formatted custom reference and excludes it from automatic numbering', async () => {
  const d = await sectionDoc(true)
  await mutate(d, 'insert_footnote', { blockIndex: 0, text: 'Numbered' })
  const expected = [foot('1', '&'), foot('2', 'IV'), end]
  expect(markers(d)).toEqual(expected)
  const bytes = await saveDocument(d)
  const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string')
  expect(xml).toContain('w:customMarkFollows="1"')
  expect(xml).toContain('w:color w:val="AB1234"')
  expect(markers(await open(bytes))).toEqual(expected)
})
it('assigns a new paragraph just beyond a saved break to the following section', async () => {
  const d = await sectionDoc()
  await mutate(d, 'insert_content', { afterBlockIndex: 0, html: '<p>new</p>' })
  expect(noteBlockSections(d.editor.state.doc, readSections(d.parsed))).toEqual([0, 1, 1, 1])
  await mutate(d, 'insert_footnote', { blockIndex: 1, text: 'New paragraph' })
  expect(markers(d)).toEqual([foot('1', 'IV'), foot('2', 'g'), end])
})

it('uses live references for page notes and protects custom and same-id endnote markers during sync', async () => {
  const d = await sectionDoc(true)
  await mutate(d, 'insert_footnote', { blockIndex: 0, text: 'Automatic' })
  await mutate(d, 'insert_footnote', { blockIndex: 1, text: 'Next' })
  const sections = readSections(d.parsed)
  sections[0].settings.footnotePr.numRestart = 'eachPage'
  const pages = (slices) =>
    resolvePageFootnotes(
      d.parsed.blocks.map(({ docxIndex }, i) => ({ docxIndex, top: 100 * i })),
      slices,
      d.side.footnotes,
      {
        section: sections[0].settings,
        sections,
        blockByDocxIndex: new Map(d.parsed.blocks.map((b) => [b.docxIndex, b])),
        live: liveNoteRefs(d.editor.state.doc),
      },
    )
  expect(pages([{ start: 0, section: 0 }])[0].map((n) => n.marker)).toEqual(['&', 'IV', 'g'])
  const notes = pages([
    { start: 0, section: 0 },
    { start: 100, section: 1 },
  ])
  expect(notes.map((page) => page.map((n) => [n.text, n.marker]))).toEqual([
    [
      ['Foot seed', '&'],
      ['Automatic', 'IV'],
    ],
    [['Next', 'g']],
  ])
  const pm = d.editor.view.dom
  const sups = Array.from(pm.querySelectorAll('sup[data-note-ref]'))
  expect(sups.map((s) => s.textContent)).toEqual(['&', 'IV', 'g', 'i'])
  notes[1][0].no = 8
  syncNoteRefSupDisplay(pm, notes)
  expect(sups.map((s) => s.textContent)).toEqual(['&', 'IV', 'h', 'i'])
})

for (const lane of ['notedesk', 'commentdesk', 'revisedesk']) {
  const c = createRequire(import.meta.url)('../' + lane + '/cases.cjs').find((c) =>
    c.name.startsWith('read_'),
  )
  it(c.name + ' exposes editor details, with no document mutation', async () => {
    const blank = await open()
    fillFromHtml(blank, '<p>left</p><p><b>middle</b></p><p>right</p>')
    const before = await c.seed(Buffer.from(await saveDocument(blank)))
    const bytes = Uint8Array.from(before)
    const d = await open(bytes)
    const sideBefore = structuredClone(d.side)
    const state = d.editor.state.doc
    const { output, isError, mutated } = await runTool(d, c.name, c.args)
    expect(isError, output).not.toBe(true)
    expect(mutated).toBe(false)
    expect(d.editor.state.doc).toBe(state)
    expect(output).not.toMatch(/^\{/)
    expect(d.side).toEqual(sideBefore)
    await c.verify({ before, after: Buffer.from(bytes), output, side: 'local' })
  })
}

it('matches the GenOffice 20-repeat fallback for long alphabetic and symbol sequences', () => {
  expect(noteMarkText('footnote', 520, 'lowerLetter')).toBe('z'.repeat(20))
  expect(noteMarkText('footnote', 521, 'lowerLetter')).toBe('521')
  expect(noteMarkText('footnote', 80, 'chicago')).toBe('\u00a7'.repeat(20))
  expect(noteMarkText('footnote', 81, 'chicago')).toBe('81')
})
