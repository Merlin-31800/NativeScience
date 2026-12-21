import { it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import JSZip from 'jszip'
import {
  openDocument,
  closeDocument,
  runTool,
  saveDocument,
  listSections,
  headerFooterState,
  isSideDirty,
} from '../../../../src/main/docx/headless/headlessDocument'
import { stylerefText } from '../../../../src/renderer/src/components/word/editor/styleref'
import { resolvePageSetup } from '../../../../src/renderer/src/components/word/ai/page-setup'
import { seed, cases } from './cases.cjs'
const opened = []
afterEach(() => {
  for (const doc of opened.splice(0)) closeDocument(doc)
})
async function open(bytes) {
  const doc = await openDocument(bytes || (await seed()))
  opened.push(doc)
  return doc
}
async function apply(doc, name, args) {
  const r = await runTool(doc, name, args)
  expect(r.isError, r.output).toBeFalsy()
  return r
}
mkdirSync('.tmp/aipage', { recursive: true })
const dir = mkdtempSync(resolve('.tmp/aipage/run-'))
it('break, gutter, chapter page numbering and header/footer variants survive each cold reopen', async () => {
  console.log('Evidence', dir)
  let bytes = await seed()
  for (const [i, c] of cases.entries()) {
    writeFileSync(resolve(dir, 'in-' + i + '.docx'), bytes)
    const doc = await open(bytes)
    const result = await apply(doc, c.name, c.args)
    expect(result.mutated || isSideDirty(doc)).toBe(true)
    bytes = await saveDocument(doc)
    writeFileSync(resolve(dir, 'out-' + i + '.docx'), bytes)
  }
  const doc = await open(bytes)
  const sections = listSections(doc)
  expect(sections).toHaveLength(2)
  expect(sections[0]).toMatchObject({
    pageNumberFormat: 'upperRoman',
    pageNumberStart: 1,
    margins: { left: 1701, right: 1417, gutter: 283, top: 1417, bottom: 1417 },
  })
  expect(sections[1]).toMatchObject({
    pageNumberFormat: 'decimal',
    pageNumberStart: 1,
    titlePg: true,
  })
  const state = headerFooterState(doc)
  expect(state).toMatchObject({
    headerEven: '材料性能研究',
    footerFirst: '{PAGE}',
    footer: '第 {PAGE} 页\n共 {NUMPAGES} 页',
    evenOddHf: true,
    titlePg: true,
  })
  await apply(doc, 'set_page_setup', { section: 1, pageNumberStart: null })
  expect(listSections(await open(await saveDocument(doc)))[1].pageNumberStart).toBeUndefined()
})
it('writes a real running heading field, keeps its reference through another edit and resolves headings by page', async () => {
  const doc = await open()
  const text = '{STYLEREF:Heading 1}　{PAGE}'
  await apply(doc, 'set_header_footer', { kind: 'header', text })
  const bytes = await saveDocument(doc)
  writeFileSync(resolve(dir, 'chapter.docx'), bytes)
  const after = await open(bytes)
  const hf = after.side.hf.header
  expect(hf.styleRefs).toEqual(['Heading 1'])
  expect(headerFooterState(after).header).toBe('{STYLEREF}　{PAGE}')
  const chapters = [
    { styleName: '标题 1', text: '第一章', page: 1 },
    { styleName: 'heading 1', text: '第二章', page: 3 },
  ]
  expect(stylerefText(chapters, hf.styleRefs[0], 2)).toBe('第一章')
  expect(stylerefText(chapters, hf.styleRefs[0], 3)).toBe('第二章')
  await apply(after, 'set_page_setup', { pageNumberStart: 4 })
  const z = await JSZip.loadAsync(await saveDocument(after))
  const xml = await z.file(/^word\/header\d+\.xml$/)[0].async('string')
  expect(xml).toContain('STYLEREF "Heading 1"')
})
it.each([
  '{STYLEREF}',
  '{STYLEREF:Heading 2}',
  '{STYLEREF:Heading 1} {STYLEREF:Heading 1}',
  '{STYLEREF:"Foo"}',
  '{UNKNOWN}',
])('rejects %s before turnover', async (text) => {
  const doc = await open()
  const r = await runTool(doc, 'set_header_footer', { kind: 'header', view: 'even', text })
  expect(r.isError).toBe(true)
  expect(isSideDirty(doc)).toBe(false)
})
it('prevalidates all sections and preserves the first when the second is too narrow', async () => {
  const a = await open()
  await apply(a, 'insert_section_break', cases[0].args)
  await apply(a, 'set_page_setup', { section: 1, paper: 'A5' })
  const doc = await open(await saveDocument(a))
  const before = listSections(doc)
  const r = await runTool(doc, 'set_page_setup', { margins: { left: '8cm', right: '8cm' } })
  expect(r.isError).toBe(true)
  expect(isSideDirty(doc)).toBe(false)
  expect(listSections(doc)).toEqual(before)
})
it('counts top binding on the vertical axis alone', () => {
  const section = {
    settings: {
      pageWidth: 1000,
      pageHeight: 2000,
      marginTop: 300,
      marginBottom: 100,
      marginLeft: 400,
      marginRight: 400,
      gutterAtTop: true,
    },
  }
  expect(resolvePageSetup({ margins: { gutter: 500 } }, section)).toMatchObject({
    settings: { marginTop: 800, marginLeft: 400 },
  })
  expect(resolvePageSetup({ margins: { gutter: 1700 } }, section)).toHaveProperty('error')
})
async function fourSections() {
  const z = await JSZip.loadAsync(await seed())
  const path = 'word/document.xml',
    xml = await z.file(path).async('string')
  const section = xml.match(/<w:sectPr>[\s\S]*?<\/w:sectPr>/)[0]
  const boundary = '<w:p><w:pPr>' + section + '</w:pPr></w:p>'
  const paragraph = (t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>'
  z.file(
    path,
    xml
      .replace('<w:body>', '<w:body>' + paragraph('封面') + boundary + paragraph('声明') + boundary)
      .replace(section + '</w:body>', boundary + paragraph('附录') + section + '</w:body>'),
  )
  return z.generateAsync({ type: 'nodebuffer' })
}

it('writes only body section 2 while preserving cover, declaration and independent appendix', async () => {
  const orig = await open(await fourSections())
  expect(listSections(orig)).toHaveLength(4)
  await apply(orig, 'set_header_footer', { kind: 'header', section: 3, text: '附录页眉' })
  await apply(orig, 'set_header_footer', { kind: 'footer', section: 3, text: '附录页脚' })
  const before = await saveDocument(orig)
  writeFileSync(resolve(dir, 'cover-before.docx'), before)
  const body = await open(before)
  await apply(body, 'set_header_footer', {
    kind: 'header',
    section: 2,
    text: '{STYLEREF:Heading 1}',
  })
  await apply(body, 'set_header_footer', { kind: 'footer', section: 2, text: '第 {PAGE} 页' })
  const after = await saveDocument(body)
  writeFileSync(resolve(dir, 'cover-after.docx'), after)
  const final = await open(after)
  expect(listSections(final)).toHaveLength(4)
  const z = await JSZip.loadAsync(after),
    old = await JSZip.loadAsync(before)
  const xml = await z.file('word/document.xml').async('string')
  const pieces = xml.match(/<w:sectPr>[\s\S]*?<\/w:sectPr>/g)
  expect(pieces).toHaveLength(4)
  expect(pieces.slice(0, 2).join('')).not.toContain('Reference')
  expect(
    xml.replace(pieces[2], pieces[2].replace(/<w:(header|footer)Reference[^>]*\/>/g, '')),
  ).toBe(await old.file('word/document.xml').async('string'))
  for (const part of ['word/header1.xml', 'word/footer1.xml'])
    expect(await z.file(part).async('string')).toBe(await old.file(part).async('string'))
  expect(await z.file('word/header2.xml').async('string')).toContain('STYLEREF "Heading 1"')
  expect(await z.file('word/footer2.xml').async('string')).toContain(' PAGE ')
  for (const id of Array.from(pieces[2].matchAll(/r:id="([^"]+)"/g), (m) => m[1])) {
    expect(final.parsed.hfParts[id]).toBeDefined()
    expect(pieces[3]).not.toContain(id)
  }
  expect(pieces[2].match(/Reference/g)).toHaveLength(2)
  await apply(final, 'set_header_footer', { kind: 'footer', section: 2, text: '' })
  const cleared = await JSZip.loadAsync(await saveDocument(final))
  expect(await cleared.file('word/footer2.xml').async('string')).not.toContain(' PAGE ')
})
it('rejects unsafe section writes without changing existing data', async () => {
  const doc = await open(await fourSections())
  for (const section of [-1, 1.1, null, '2', 4]) {
    const r = await runTool(doc, 'set_header_footer', { kind: 'header', section, text: '错误' })
    expect(r.isError).toBe(true)
  }
  const first = await runTool(doc, 'set_header_footer', {
    kind: 'header',
    section: 2,
    view: 'first',
    text: '错误',
  })
  expect(first.isError).toBe(true)
  expect(isSideDirty(doc)).toBe(false)
  await apply(doc, 'set_header_footer', { kind: 'header', section: 3, text: '附录页眉' })
  const z = await JSZip.loadAsync(await saveDocument(doc)),
    path = 'word/document.xml'
  const xml = await z.file(path).async('string')
  z.file(path, xml.replace('<w:sectPr>', '<w:sectPr>' + xml.match(/<w:headerReference[^>]*\/>/)[0]))
  const shared = await open(await z.generateAsync({ type: 'nodebuffer' }))
  const r = await runTool(shared, 'set_header_footer', { kind: 'header', section: 3, text: '错误' })
  expect(r.isError).toBe(true)
  expect(isSideDirty(shared)).toBe(false)
})
