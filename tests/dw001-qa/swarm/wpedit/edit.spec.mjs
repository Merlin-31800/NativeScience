import { afterEach, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import JSZip from 'jszip'
import { undo, redo } from '@tiptap/pm/history'
import {
  blankDocument,
  openDocument,
  closeDocument,
  runTool,
  saveDocument,
} from '../../../../src/main/docx/headless/headlessDocument'

const [picture] = createRequire(import.meta.url)('../picturedesk/cases.cjs')
const opened = []
afterEach(() => {
  for (const d of opened.splice(0)) closeDocument(d)
})
async function open(bytes) {
  const d = await (bytes ? openDocument(bytes) : blankDocument())
  opened.push(d)
  return d
}
async function seed() {
  const d = await open()
  for (let i = 0; i < 2; i++) {
    const result = await runTool(d, 'insert_picture', {
      ...picture.args,
      afterBlockIndex: i,
      altText: 'sample ' + i,
    })
    expect(result.mutated, result.output).toBe(true)
  }
  return d
}
const edit = (args) => ({
  op: 'setImageProperties',
  target: { nodeType: 'image' },
  imageNumber: 2,
  ...args,
})
const inspect = async (bytes) => {
  const z = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = await z.file('word/document.xml').async('string')
  return xml.match(/<w:drawing>[\s\S]*?<\/w:drawing>/g)
}
const modes = [
  ['inline', 'center', null, 'wp:inline'],
  ['square', 'left', 'square-left', 'wp:wrapSquare'],
  ['square', 'right', 'square-right', 'wp:wrapSquare'],
  ['through', 'right', 'through-right', 'wp:wrapThrough'],
  ['tight', 'left', 'tight-left', 'wp:wrapTight'],
  ['topAndBottom', 'center', 'topBottom', 'wp:wrapTopAndBottom'],
  ['behind', 'left', 'behind', 'wp:wrapNone'],
  ['inFront', 'left', 'front', 'wp:wrapNone'],
]
it.each(modes)(
  'moves only the second original picture to %s %s',
  async (wrap, align, want, tag) => {
    const bytes = await saveDocument(await seed())
    const orig = await inspect(bytes)
    const d = await open(bytes)
    const before = d.editor.state.doc
    const ops = [edit({ wrap, align, widthPx: 156, altText: 'B & <C>' })]
    const preview = await runTool(d, 'apply_ops', { ops, dryRun: true })
    expect(preview.isError, preview.output).toBeFalsy()
    expect(d.editor.state.doc.eq(before)).toBe(true)
    const result = await runTool(d, 'apply_ops', { ops })
    expect(result.mutated, result.output).toBe(true)
    const after = d.editor.state.doc
    expect(undo(d.editor.state, d.editor.view.dispatch)).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
    expect(redo(d.editor.state, d.editor.view.dispatch)).toBe(true)
    expect(d.editor.state.doc.eq(after)).toBe(true)
    const out = await saveDocument(d)
    const drawings = await inspect(out)
    expect(drawings).toHaveLength(2)
    expect(drawings[0]).toBe(orig[0])
    expect(drawings[1]).toContain('<' + tag)
    expect(drawings[1]).not.toContain('relativeFrom="page"')
    if (wrap === 'inline') expect(drawings[1]).not.toContain('<wp:anchor')
    else expect(drawings[1]).toContain('<wp:align>' + align + '</wp:align>')
    const reopened = await open(out)
    const images = reopened.parsed.blocks.filter((b) => b.type === 'image')
    expect(images).toHaveLength(2)
    expect(images[1].imageWrap ?? null).toBe(want)
    expect(images[1]).toMatchObject({ imageWidthPx: 156, imageHeightPx: 78, imageAlt: 'B & <C>' })
  },
)
it('turns a newly inserted float into an inline image before first save', async () => {
  const d = await seed()
  const result = await runTool(d, 'apply_ops', { ops: [edit({ wrap: 'inline', altText: null })] })
  expect(result.mutated, result.output).toBe(true)
  const [a, b] = await inspect(await saveDocument(d))
  expect(a).toContain('<wp:anchor')
  expect(b).toContain('<wp:inline')
  expect(b).not.toContain('descr=')
})
it('rejects bad ordinals, misplaced indices and incompatible sides without partial writes', async () => {
  const d = await seed()
  for (const attrs of [
    { imageNumber: 0 },
    { imageNumber: 3 },
    { imageNumber: 1.5 },
    { pictureIndex: 0 },
    { target: { nodeType: 'image', pictureIndex: 1 }, imageNumber: undefined },
    { wrap: 'through', align: 'center' },
    { wrap: 'unknown' },
  ]) {
    const before = d.editor.state.doc
    const r = await runTool(d, 'apply_ops', {
      ops: [edit({ widthPx: 100 }), edit({ wrap: 'inline', ...attrs })],
    })
    expect(r.isError, JSON.stringify(attrs)).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
  }
})
