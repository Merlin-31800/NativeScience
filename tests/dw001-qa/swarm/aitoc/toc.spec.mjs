import { afterEach, it, expect } from 'vitest'
import { undo, redo } from '@tiptap/pm/history'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  blankDocument,
  fillFromHtml,
  openDocument,
  runTool,
  saveDocument,
  closeDocument,
} from '../../../../src/main/docx/headless/headlessDocument'

const sessions = []
const refresh = { op: 'updateFields', scope: 'TOC' }
async function update(d, pageAt, dryRun = false, ops = [refresh]) {
  const { createDocsSkill } = await import(
    '../../../../src/renderer/src/components/word/ai/docs-skill'
  )
  const skill = createDocsSkill(
    () => d.editor, () => d.numIds,
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => ({ tocLayout: (ed) => ed === d.editor && { blocks: d.parsed.blocks, pageAt } }),
  )
  return skill.executeTool({ id: 'test', name: 'apply_ops', input: { ops, dryRun } })
}
if (process.env.AITOC_INPUT) {
  it('checks saved and reopened page slots of supplied input with synthetic page labels', async () => {
    const d = await open(readFileSync(process.env.AITOC_INPUT))
    const before = await saved(d)
    const r = await update(d, () => 'iv')
    expect(r.mutated, r.output).toBe(true)
    const after = await saved(d)
    expect(after.texts).toEqual(before.labels.map((label) => label + 'iv'))
    expect((await saved(await open(after.bytes))).texts).toEqual(after.texts)
  })
}
afterEach(() => {
  for (const doc of sessions.splice(0)) closeDocument(doc)
})
async function open(bytes) {
  const d = await (bytes ? openDocument(bytes) : blankDocument())
  sessions.push(d)
  return d
}
async function draft() {
  const d = await open()
  fillFromHtml(
    d,
    '<h1>实验</h1><h3>方法</h3><h4>不入三级</h4><p>图 ：装置</p><p>表 ：数据</p><p>图 ：校准</p><p>图 99 手工文字</p>',
  )
  return d
}
const toc = (fields) => ({ op: 'insertToc', afterBlockIndex: -1, ...fields })
const seq = (index, label) => ({
  op: 'insertField',
  target: { blockIndexes: [index] },
  type: 'SEQ',
  args: label + ' \\* ARABIC',
  afterText: label + ' ',
})
const captions = [seq(3, '图'), seq(4, '表'), seq(5, '图')]
const indexes = [toc({ captionLabel: '表' }), toc({ captionLabel: '图' }), toc({ levels: 3 })]
it('updates all three TOCs from live positions via createDocsSkill, including reopened empty slots', async () => {
  const draftDoc = await draft()
  await run(draftDoc, [...captions, ...indexes])
  const reopened = await open((await saved(draftDoc)).bytes)
  for (const d of [draftDoc, reopened]) {
    const before = d.editor.state.doc
    const pages = new Map()
    before.forEach((node, pos, i) => {
      if (node.isTextblock) pages.set(pos, ['iv', 'v', 'vi', '1', '2', '3'][i - 5])
    })
    const pageAt = pos => pages.get(pos)
    const preview = await update(d, pageAt, true)
    expect(preview.isError, preview.output).toBeFalsy()
    expect(d.editor.state.doc.eq(before)).toBe(true)
    const result = await update(d, pageAt)
    expect(result.mutated, result.output).toBe(true)
    const out = await saved(d)
    expect(out.texts).toEqual(['实验iv', '方法v', '图 1：装置1', '图 2：校准3', '表 1：数据2'])
    const again = await open(out.bytes)
    expect((await saved(again)).texts).toEqual(out.texts)
    expect((await update(again, pageAt)).mutated).toBe(false)
    expect(undo(d.editor.state, d.editor.view.dispatch)).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
  }
})
it('rejects headless or partial layouts and mixed batches without writing even a single entry', async () => {
  const d = await draft()
  await run(d, [...captions, ...indexes])
  const before = d.editor.state.doc
  expect((await run(d, [refresh])).output).toMatch(/page layout/)
  expect((await run(d, [refresh], true)).output).toMatch(/page layout/)
  expect((await update(d, () => '1', false, [toc({}), refresh])).output).toMatch(/only op/)
  let i = 0
  expect((await update(d, () => ++i === 5 ? undefined : '1')).output).toMatch(/page layout/)
  expect(d.editor.state.doc.eq(before)).toBe(true)
})
const run = (d, ops, dryRun) =>
  runTool(d, 'apply_ops', { ops, ...(dryRun ? { dryRun: true } : {}) })
async function saved(d) {
  return inspect(await saveDocument(d))
}
async function inspect(bytes) {
  const z = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = await z.file('word/document.xml').async('string')
  const dom = new DOMParser().parseFromString(xml, 'application/xml')
  const elements = (r, t) => Array.from(r.getElementsByTagName(t))
  const lines = elements(dom, 'w:p').filter((p) =>
    elements(p, 'w:pStyle').some((n) => /^(?:TOC\d|TableofFigures)$/.test(n.getAttribute('w:val'))),
  )
  return {
    bytes,
    labels: lines.map((p) => elements(p, 'w:t')[0]?.textContent),
    inst: lines.flatMap((p) => elements(p, 'w:instrText').map((n) => n.textContent.trim())),
    texts: lines.map((p) =>
      elements(p, 'w:t')
        .map((n) => n.textContent)
        .join(''),
    ),
    flags: lines.flatMap((p) =>
      elements(p, 'w:fldChar')
        .filter((n) => n.getAttribute('w:fldCharType') === 'begin')
        .map((n) => n.getAttribute('w:dirty')),
    ),
  }
}

// Set AITOC_PAIR=1 with the verified upstream cache to compare the common command.
if (process.env.AITOC_PAIR === '1') {
  it('pairs the unmodified heading operation against GenOffice 0688a850', async () => {
    const { createDriver } = createRequire(import.meta.url)('../updesk/run.cjs')
    const driver = await createDriver()
    try {
      const before = Buffer.from(await saveDocument(await draft()))
      const ops = [toc({})]
      const result = await driver.run({
        name: 'apply_ops',
        prompt: '在文档开头按标题生成目录。',
        args: { ops },
        before,
      })
      const local = await open(before)
      const receipt = await run(local, ops)
      expect(receipt.mutated, receipt.output).toBe(true)
      const a = await inspect(result.after),
        b = await saved(local)
      expect(a.labels).toEqual(['实验', '方法', '不入三级'])
      expect(b.labels).toEqual(a.labels)
      expect(b.inst).toEqual(a.inst)
      const lines = ({ labels, inst, texts, flags }) => ({ labels, inst, texts, flags })
      const localLines = lines(b)
      const upstreamLines = lines(a)
      expect(localLines).toEqual(upstreamLines)
      const bytes = b.bytes
      writeFileSync(join(result.out, 'local.docx'), bytes)
      writeFileSync(join(result.out, 'input.docx'), before)
      writeFileSync(
        join(result.out, 'toc.json'),
        JSON.stringify({ localLines, upstreamLines }, null, 2),
      )
    } finally {
      await driver.close()
    }
  }, 60000)
}
function verify({ texts, inst, flags }) {
  expect(inst).toEqual([
    'TOC \\o "1-3" \\h \\z \\u',
    'TOC \\h \\z \\c "图"',
    'TOC \\h \\z \\c "表"',
  ])
  expect(texts).toEqual(['实验', '方法', '图 1：装置', '图 2：校准', '表 1：数据'])
  expect(flags).toEqual(['true', 'true', 'true'])
}
it('keeps the default heading operation and serializes an explicit depth even with sparse levels', async () => {
  const d = await draft()
  expect((await run(d, [toc({})])).mutated).toBe(true)
  expect((await saved(d)).texts).toEqual(['实验', '方法', '不入三级'])
  const s = await open()
  fillFromHtml(s, '<h1>绪论</h1>')
  expect((await run(s, [toc({ levels: 3 })])).mutated).toBe(true)
  expect((await saved(s)).inst[0]).toContain('"1-3"')
})
it('applies a compound caption/TOC request atomically, preserves history and reopens without invented pages', async () => {
  const d = await draft()
  const before = d.editor.state.doc
  const ops = [...captions, ...indexes]
  const preview = await run(d, ops, true)
  expect(preview.isError, preview.output).toBeFalsy()
  expect(d.editor.state.doc.eq(before)).toBe(true)
  const r = await run(d, ops)
  expect(r.mutated, r.output).toBe(true)
  const applied = d.editor.state.doc
  expect(undo(d.editor.state, d.editor.view.dispatch)).toBe(true)
  expect(d.editor.state.doc.eq(before)).toBe(true)
  expect(redo(d.editor.state, d.editor.view.dispatch)).toBe(true)
  expect(d.editor.state.doc.eq(applied)).toBe(true)
  const out = await saved(d)
  verify(out)
  const reopened = await open(out.bytes)
  verify(await saved(reopened))
})
it('matches editable simple SEQ fields reopened from the previous write', async () => {
  const d = await draft()
  const create = await run(d, captions)
  expect(create.mutated, create.output).toBe(true)
  const reopened = await open(await saveDocument(d))
  const r = await run(reopened, indexes)
  expect(r.mutated, r.output).toBe(true)
  verify(await saved(reopened))
})
it('does not treat literal captions or unsafe field labels as SEQ and rolls back prior ops', async () => {
  const d = await draft()
  const before = d.editor.state.doc
  for (const options of [
    { levels: 0 },
    { levels: 10 },
    { levels: 1.5 },
    { levels: 1, captionLabel: 'Figure' },
    { captionLabel: 'foo" \\o "1-3' },
    { captionLabel: '' },
    { captionLabel: '图' },
    { captionLabel: 2 },
    { captionLabel: 'A\n' },
  ]) {
    const r = await run(d, [toc({}), toc(options)])
    expect(r.isError, JSON.stringify(options)).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
  }
})
