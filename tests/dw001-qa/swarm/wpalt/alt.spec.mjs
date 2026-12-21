import { afterEach, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import JSZip from 'jszip'
import {
  blankDocument,
  closeDocument,
  openDocument,
  runTool,
  saveDocument,
} from '../../../../src/main/docx/headless/headlessDocument'
import { runPictureAltOf, setDrawingAltText } from '@genoffice/docx-engine'

const [picture] = createRequire(import.meta.url)('../picturedesk/cases.cjs')
const sessions = []
afterEach(() => {
  for (const doc of sessions.splice(0)) closeDocument(doc)
})
async function open(bytes) {
  const doc = await (bytes ? openDocument(bytes) : blankDocument())
  sessions.push(doc)
  return doc
}
async function xmlOf(bytes) {
  return (await JSZip.loadAsync(bytes, { checkCRC32: true }))
    .file('word/document.xml')
    .async('string')
}
async function freshPicture() {
  const doc = await open()
  const receipt = await runTool(doc, 'insert_picture', { ...picture.args, afterBlockIndex: 0 })
  expect(receipt.mutated, receipt.output).toBe(true)
  return doc
}
function images(doc) {
  const hits = []
  doc.editor.state.doc.descendants((node, pos) => {
    if (node.attrs.blockType === 'image' || node.type.name === 'docInlineImage')
      hits.push({ node, pos })
  })
  return hits
}
function patch(doc, attrs, i = 0) {
  const { node, pos } = images(doc)[i]
  doc.editor.view.dispatch(
    doc.editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs }),
  )
}
const alt = '测量图 <B> & "A" $1'
it('round trips the WP description, clears it, and retains unrelated markup', async () => {
  const fresh = await freshPicture()
  const original = await saveDocument(fresh)
  const input = await open(original)
  expect(images(input)[0].node.attrs.imageAlt).toBe(picture.args.altText)
  const raw = await xmlOf(original)
  patch(input, { imageAlt: alt })
  const bytes = await saveDocument(input)
  const revised = await xmlOf(bytes)
  expect(revised).toEqual(
    raw.replace(/ descr="[^"]*"/, () => ' descr="测量图 &lt;B&gt; &amp; &quot;A&quot; $1"'),
  )
  const reopened = await open(bytes)
  expect(images(reopened)[0].node.attrs.imageAlt).toBe(alt)
  patch(reopened, { imageAlt: null })
  expect(await xmlOf(await saveDocument(reopened))).toBe(raw.replace(/ descr="[^"]*"/, ''))
})
it('switches a new floating picture to inline and clears its alt without retaining the insertion offset', async () => {
  const doc = await freshPicture()
  patch(doc, { imageAlt: null, imageWrap: null })
  const bytes = await saveDocument(doc)
  const xml = await xmlOf(bytes)
  expect(xml).toContain('<wp:inline')
  expect(xml).not.toMatch(/<wp:(?:anchor|position[HV])|\sdescr=/)
  const reopened = await open(bytes)
  expect(images(reopened)[0].node.attrs.imageWrap).toBeNull()
})
it('changes only the second inline picture and keeps fractional EMUs on the first', async () => {
  const doc = await freshPicture()
  patch(doc, { imageAlt: 'original', imageWrap: null })
  const z = await JSZip.loadAsync(await saveDocument(doc))
  const xml = await z.file('word/document.xml').async('string')
  const drawing = xml
    .match(/<w:r><w:drawing>[\s\S]*?<\/w:drawing><\/w:r>/)[0]
    .replaceAll('3048000', '3048001')
  z.file(
    'word/document.xml',
    xml.replace(
      /<w:r><w:drawing>[\s\S]*?<\/w:drawing><\/w:r>/,
      () =>
        '<w:r><w:t>Start</w:t></w:r>' +
        drawing +
        '<w:r><w:t>Middle</w:t></w:r>' +
        drawing.replace(/docPr id="\d+"/, 'docPr id="20"') +
        '<w:r><w:t>End</w:t></w:r>',
    ),
  )
  const input = await open(await z.generateAsync({ type: 'uint8array' }))
  expect(images(input).map(({ node }) => node.type.name)).toEqual([
    'docInlineImage',
    'docInlineImage',
  ])
  patch(input, { altText: alt, widthPx: 160, heightPx: 80 }, 1)
  const bytes = await saveDocument(input)
  const out = await xmlOf(bytes)
  expect(out.match(/cx="3048001"/g)).toHaveLength(2)
  expect(out.match(/cx="1524000" cy="762000"/g)).toHaveLength(2)
  const reopened = await open(bytes)
  const hits = images(reopened).map(({ node }) => [
    runPictureAltOf(node.attrs.xml),
    node.attrs.widthPx,
    node.attrs.heightPx,
  ])
  expect(hits).toEqual([
    ['original', 320, 160],
    [alt, 160, 80],
  ])
  expect(reopened.editor.getText()).toContain('StartMiddleEnd')
  patch(reopened, { altText: '' }, 1)
  expect((await xmlOf(await saveDocument(reopened))).match(/\sdescr=/g)).toHaveLength(1)
})
it('recognizes quoted attributes and does not rewrite ambiguous or untouched fragments', () => {
  const raw = '<wp:docPr id="7" name="x > y" descr=\'&amp;\' title="other"/>'
  expect(runPictureAltOf(raw)).toBe('&')
  expect(setDrawingAltText(raw, '&')).toBe(raw)
  expect(setDrawingAltText(raw, '')).toBe('<wp:docPr id="7" name="x > y" title="other"/>')
  expect(runPictureAltOf(raw + raw)).toBeNull()
  expect(() => setDrawingAltText(raw + raw, 'x')).toThrow()
  expect(runPictureAltOf('<w:pict/>')).toBeNull()
})
