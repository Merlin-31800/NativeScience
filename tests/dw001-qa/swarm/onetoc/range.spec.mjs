import { afterEach, it, expect } from 'vitest'
import { undo, redo } from '@tiptap/pm/history'
import JSZip from 'jszip'
import {
  blankDocument, openDocument, fillFromHtml, runTool, saveDocument, closeDocument,
} from '../../../../src/main/docx/headless/headlessDocument'
import { createDocsSkill } from '../../../../src/renderer/src/components/word/ai/docs-skill'
import { collectHeadings } from '../../../../src/renderer/src/components/word/editor/headings'
import { applyTocPageDisplays } from '../../../../src/renderer/src/components/word/editor/toc-refresh'
import { scopedTocTarget, updateTocField } from '../../../../src/renderer/src/components/word/editor/title-toc'

const sessions = []
afterEach(() => {
  for (const d of sessions.splice(0)) closeDocument(d)
})
async function draft(bytes) {
  const d = await (bytes ? openDocument(bytes) : blankDocument())
  sessions.push(d)
  if (!bytes) fillFromHtml(d, '<h1>光谱研究</h1><h1>目 录</h1><h1>光谱研究</h1><p>样品</p><h3>检测</h3><h2>附录</h2>')
  return d
}
async function save(d) {
  const bytes = await saveDocument(d)
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = await zip.file('word/document.xml').async('string')
  return { bytes, xml }
}
function displayed(d) {
  const lines = []
  d.editor.state.doc.forEach(node => {
    const field = node.attrs.fieldDisplay
    if (field?.kind === 'tocLine') lines.push(field.left + (field.right ?? ''))
  })
  const dom = d.editor.view.dom
  const painted = Array.from(dom.querySelectorAll('.doc-protected-field-toc'), node =>
    node.querySelector('.doc-toc-title').textContent + node.querySelector('.doc-toc-page').textContent)
  expect(painted).toEqual(lines)
  return lines
}
const toc = (startBlockIndex = 2, endBlockIndex = 4, afterBlockIndex = 1) => ({
  op: 'insertToc', afterBlockIndex, levels: 3, sourceRange: { startBlockIndex, endBlockIndex },
})
const run = (d, ops, dryRun = false) => runTool(d, 'apply_ops', { ops, dryRun })
async function refresh(d, pageAt) {
  const skill = createDocsSkill(() => d.editor, () => d.numIds,
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => ({ tocLayout: () => ({ blocks: d.parsed.blocks, pageAt }) }))
  await skill.executeTool({ id: 'read', name: 'get_document_context', input: {} })
  return skill.executeTool({
    id: 'scoped', name: 'apply_ops', input: { ops: [{ op: 'updateFields', scope: 'TOC' }] },
  })
}
it('scopes native TOC to whole body paragraphs, undo/redo, visible pages, save and reopen twice', async () => {
  const d = await draft()
  const before = d.editor.state.doc
  const preview = await run(d, [toc()], true)
  expect(preview.isError, preview.output).toBeFalsy()
  expect(d.editor.state.doc.eq(before)).toBe(true)
  const insert = await run(d, [toc()])
  expect(insert.mutated, insert.output).toBe(true)
  expect(displayed(d)).toEqual(['光谱研究', '检测'])
  expect(undo(d.editor.state, d.editor.view.dispatch)).toBe(true)
  expect(d.editor.state.doc.eq(before)).toBe(true)
  expect(redo(d.editor.state, d.editor.view.dispatch)).toBe(true)
  const { bytes, xml } = await save(d)
  const [, id, name] = /<w:bookmarkStart w:id="(\d+)" w:name="([^"]+)"\/>/.exec(xml) ?? []
  expect(name).toMatch(/^NsToc_/)
  expect(xml).toContain(' TOC \\b "' + name + '" \\o "1-3"')
  const body = xml.split('<w:bookmarkStart')[1].split('<w:bookmarkEnd w:id="' + id + '"/>')
  expect(body).toHaveLength(2)
  expect(body[0]).toContain('光谱研究')
  expect(body[0]).toContain('检测')
  expect(body[0]).not.toMatch(/目 录|附录|instrText/)
  for (const doc of [d, await draft(bytes)]) {
    const { doc: pm, tr } = doc.editor.state
    const headings = collectHeadings(pm)
    expect(headings.map(h => h.text)).toEqual(['光谱研究', '目 录', '光谱研究', '检测', '附录'])
    expect(doc.editor.view.dom.querySelectorAll('.doc-protected-invisible')).toHaveLength(2)
    const first = doc.editor.view.dom.querySelector('.doc-toc-line')
    const target = scopedTocTarget(doc.editor, doc.parsed.blocks, first)
    expect(target === doc.editor.view.nodeDOM(headings[2].pos)).toBe(true)
    const pages = ['i', 'ii', '1', '3', '4']
    expect(applyTocPageDisplays(pm, tr, headings, pages, doc.parsed.blocks)).toBe(true)
    doc.editor.view.dispatch(tr)
    expect(displayed(doc)).toEqual(['光谱研究1', '检测3'])
    const result = await refresh(doc, pos => new Map([[headings[2].pos, '8'], [headings[3].pos, '9']]).get(pos))
    expect(result.mutated, result.output).toBe(true)
    expect(displayed(doc)).toEqual(['光谱研究8', '检测9'])
    const reopened = await draft((await save(doc)).bytes)
    expect(displayed(reopened)).toEqual(['光谱研究8', '检测9'])
  }
})
it('rebuilds from the ribbon using the reopened range and the original heading-page indices', async () => {
  const d = await draft()
  await run(d, [toc()])
  const r = await draft((await save(d)).bytes)
  expect(updateTocField(r.editor, r.parsed.blocks, () => [1, 2, 3, 4, 5], undefined, 2)).toBe(true)
  expect(displayed(r)).toEqual(['光谱研究3'])
  const { bytes, xml } = await save(r)
  expect(xml).toMatch(/TOC \\b "NsToc_\d+_\d+" \\o "1-2"/)
  expect(displayed(await draft(bytes))).toEqual(['光谱研究3'])
})
it('supports open-ended ranges and insertion after the last source', async () => {
  const d = await draft()
  const op = toc(2, 5, 5)
  delete op.sourceRange.endBlockIndex
  const result = await run(d, [op])
  expect(result.mutated, result.output).toBe(true)
  const { xml, bytes } = await save(d)
  expect(xml.indexOf('bookmarkEnd')).toBeLessThan(xml.indexOf('instrText'))
  expect(displayed(await draft(bytes))).toEqual(['光谱研究', '检测', '附录'])
})
it('rejects invalid or empty ranges atomically and never falls back to all headings', async () => {
  const d = await draft()
  const before = d.editor.state.doc
  for (const op of [
    toc(-1), toc(1.5), toc(2, 1), toc(2, 6), toc(3, 3), toc(2, 4, 3),
    { ...toc(), sourceRange: null }, { ...toc(), sourceRange: { startBlockIndex: 2, last: 3 } },
    { ...toc(), levels: undefined, captionLabel: 'Figure' },
  ]) {
    const result = await run(d, [{ op: 'setFont', target: { blockIndexes: [0] }, bold: true }, op])
    expect(result.isError, result.output).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
  }
})
it('refuses page changes after the end bookmark was removed', async () => {
  const d = await draft()
  await run(d, [toc()])
  const { doc, tr } = d.editor.state
  doc.forEach((node, pos) => {
    if (node.attrs.genXml?.startsWith('<w:bookmarkEnd')) tr.delete(pos, pos + node.nodeSize)
  })
  d.editor.view.dispatch(tr)
  const pm = d.editor.state.doc
  const result = await refresh(d, () => '1')
  expect(result.output).toMatch(/bookmark/)
  expect(applyTocPageDisplays(pm, d.editor.state.tr, collectHeadings(pm), ['1','2','3','4','5'], [])).toBe(false)
  expect(d.editor.state.doc.eq(pm)).toBe(true)
})
