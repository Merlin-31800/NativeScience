import { afterAll, beforeAll, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { undo, redo } from '@tiptap/pm/history'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import {
  openDocument,
  closeDocument,
  runTool,
  saveDocument,
} from '../../../../src/main/docx/headless/headlessDocument'

const dir = resolve('.tmp/aitable')
mkdirSync(dir, { recursive: true })
const root = mkdtempSync(join(dir, 'run-'))
const saved = []
const storage = new DocxStorage({
  library: root,
  recovery: root,
  scope: () => ({ workspaceId: 'thesis', root }),
  owns: () => false,
  pick: async () => null,
  saved: (file) => saved.push(file),
})
const registry = new ToolRegistry()
const input = join(root, 'input.docx')
const file = join(root, 'output.docx')
const run = (name, args, path = file) =>
  registry.executeTool(
    name,
    { filePath: path, ...args },
    { workspaceRoot: root, sessionId: 'test', toolCallId: randomUUID() },
  )
const table =
  '<table><tr><td>样本</td><td>读数</td></tr><tr><td>A1</td><td>2.40</td></tr><tr><td>A2</td><td>1.20</td></tr></table>'
const op = {
  op: 'setTableLayout',
  target: { blockIndexes: [1] },
  headerRows: 1,
  threeLine: true,
  repeatHeader: true,
  cantSplit: true,
}
const all = (e, k) => Array.from(e.getElementsByTagName('w:' + k))
const xml = async (b) =>
  new DOMParser().parseFromString(
    await (await JSZip.loadAsync(b, { checkCRC32: true }))
      .file('word/document.xml')
      .async('string'),
    'application/xml',
  )
beforeAll(async () => {
  for (const t of [...wordTools, docxCreateTool]) registry.registerTool(t)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: (c, f, p, ctx) => {
      if (ctx.sessionId !== p.sessionId || ctx.toolCallId !== p.requestId)
        throw Error('GRANT_DENIED')
      return storage.tool(c, f, p)
    },
  })
  const init = await run(
    'docx_create',
    { content: '<p>实验记录</p>' + table + '<p>未选表格</p>' + table + '<p>附录</p>' },
    input,
  )
  expect(init.error).toBeUndefined()
  writeFileSync(file, readFileSync(input), { flag: 'wx' })
  console.log('Evidence', root)
})
afterAll(() => {
  setDesktopCapabilities()
  closeHeadlessSessions()
})
it('registered preview, commit, physical OOXML, adjacent identical table, cold read and idempotent replay', async () => {
  const before = readFileSync(file),
    n = saved.length
  const preview = await run('docx_apply_ops', { ops: [op], dryRun: true })
  expect(preview.output).toBe('planned')
  expect(saved).toHaveLength(n)
  expect(readFileSync(file)).toEqual(before)
  const receipt = await run('docx_apply_ops', { ops: [op] })
  expect(receipt.output, receipt.error).toBe('applied')
  expect(saved.slice(n)).toEqual([file])
  const after = readFileSync(file)
  const original = await xml(before)
  const edited = await xml(after)
  const [target, other] = all(edited, 'tbl')
  expect(other.toString()).toEqual(all(original, 'tbl')[1].toString())
  expect(all(edited, 't').map((t) => t.textContent)).toEqual(
    all(original, 't').map((t) => t.textContent),
  )
  const grid = all(target, 'tblBorders')[0]
  for (const k of ['top', 'bottom']) expect(all(grid, k)[0].getAttribute('w:sz')).toBe('12')
  for (const k of ['left', 'right', 'insideH', 'insideV'])
    expect(all(grid, k)[0].getAttribute('w:val')).toBe('nil')
  const rows = all(target, 'tr')
  expect(rows).toHaveLength(3)
  rows.forEach((row, i) => {
    expect(all(row, 'tblHeader')).toHaveLength(i === 0 ? 1 : 0)
    expect(all(row, 'cantSplit')).toHaveLength(1)
    for (const cell of all(row, 'tc')) {
      const borders = all(cell, 'tcBorders')[0]
      for (const side of ['top', 'bottom', 'left', 'right']) {
        const expected =
          side === 'top' && i === 0
            ? 12
            : side === 'bottom' && i === 0
              ? 6
              : side === 'bottom' && i === 2
                ? 12
                : 0
        const edge = all(borders, side)[0]
        expect(edge.getAttribute('w:val')).toBe(expected ? 'single' : 'nil')
        if (expected) expect(Number(edge.getAttribute('w:sz'))).toBe(expected)
      }
    }
  })
  const d = await openDocument(after)
  try {
    const block = d.editor.state.doc.child(1)
    expect(block.type.name).toBe('docTable')
    block.forEach((row, _, i) => {
      expect(row.attrs.cantSplit).toBe(true)
      expect(row.attrs.repeatHeader).toBe(i === 0)
    })
  } finally {
    closeDocument(d)
  }
  const again = await run('docx_apply_ops', { ops: [op] })
  expect(again.output, again.error).toBe('unchanged')
  expect(saved).toHaveLength(n + 1)
  expect(readFileSync(file)).toEqual(after)
})
it('row settings only, two header rows, undo/redo, reopen, then clear both flags', async () => {
  const d = await openDocument(readFileSync(input))
  let bytes
  try {
    const before = d.editor.state.doc
    const result = await runTool(d, 'apply_ops', {
      ops: [{ ...op, headerRows: 2, threeLine: undefined }],
    })
    expect(result.mutated, result.output).toBe(true)
    const after = d.editor.state.doc
    expect(undo(d.editor.state, d.editor.view.dispatch)).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
    expect(redo(d.editor.state, d.editor.view.dispatch)).toBe(true)
    expect(d.editor.state.doc.eq(after)).toBe(true)
    bytes = await saveDocument(d)
  } finally {
    closeDocument(d)
  }
  const table = all(await xml(bytes), 'tbl')[0]
  expect(all(table, 'tblHeader')).toHaveLength(2)
  expect(all(table, 'cantSplit')).toHaveLength(3)
  const cold = await openDocument(bytes)
  try {
    const res = await runTool(cold, 'apply_ops', {
      ops: [{ op: op.op, target: op.target, repeatHeader: false, cantSplit: false }],
    })
    expect(res.mutated, res.output).toBe(true)
    const cleared = all(await xml(await saveDocument(cold)), 'tbl')[0]
    expect(all(cleared, 'tblHeader')).toHaveLength(0)
    expect(all(cleared, 'cantSplit')).toHaveLength(0)
  } finally {
    closeDocument(cold)
  }
})
it.each([
  { target: { scope: 'selection' } },
  { target: { blockIndexes: [1, 3] } },
  { target: { blockIndexes: [0] } },
  { target: { blockIndexes: [99] } },
  { headerRows: 0 },
  { headerRows: 3 },
  { headerRows: 1.5 },
  { cantSplit: 1 },
  { unknown: true },
])('rejects invalid input atomically %j', async (bad) => {
  const d = await openDocument(readFileSync(input))
  try {
    const before = d.editor.state.doc
    const res = await runTool(d, 'apply_ops', { ops: [op, { ...op, ...bad }] })
    expect(res.isError, res.output).toBe(true)
    expect(d.editor.state.doc.eq(before)).toBe(true)
  } finally {
    closeDocument(d)
  }
})

it('persists table borders and row flags on the same save as a cell fill edit', async () => {
  const d = await openDocument(readFileSync(input))
  try {
    const fill = {
      op: 'setTableCellFormat',
      target: op.target,
      range: { row: 0, col: 0 },
      fill: '#dbeafe',
    }
    const res = await runTool(d, 'apply_ops', { ops: [fill, op] })
    expect(res.mutated, res.output).toBe(true)
    const t = all(await xml(await saveDocument(d)), 'tbl')[0]
    expect(all(t, 'shd')[0].getAttribute('w:fill').toLowerCase()).toBe('dbeafe')
    expect(all(t, 'tblHeader')).toHaveLength(1)
    expect(all(t, 'cantSplit')).toHaveLength(3)
    expect(all(all(t, 'tblBorders')[0], 'top')[0].getAttribute('w:sz')).toBe('12')
  } finally {
    closeDocument(d)
  }
})

it.each([
  { op: 'insertTableRow', row: 0 },
  { op: 'insertTableColumn', col: 0 },
])('inherits flow without copying cell history %j', async (insert) => {
  const pack = await JSZip.loadAsync(readFileSync(input))
  const name = 'word/document.xml'
  const source = await pack.file(name).async('string')
  const flags =
    '<w:noWrap/><w:tcMar><w:left w:w="72" w:type="dxa"/></w:tcMar><w:textDirection w:val="btLr"/><w:tcFitText/>'
  pack.file(name, source.replace('</w:tcPr>', flags + '<w:hideMark/></w:tcPr>'))
  const d = await openDocument(await pack.generateAsync({ type: 'uint8array' }))
  try {
    const res = await runTool(d, 'apply_ops', { ops: [{ ...insert, target: op.target }] })
    expect(res.mutated, res.output).toBe(true)
    const t = all(await xml(await saveDocument(d)), 'tbl')[0]
    const added = all(all(t, 'tr')[insert.row === 0 ? 1 : 0], 'tc')[insert.col === 0 ? 1 : 0]
    for (const k of ['noWrap', 'tcMar', 'textDirection', 'tcFitText'])
      expect(all(added, k)).toHaveLength(1)
    expect(all(added, 'hideMark')).toHaveLength(0)
  } finally {
    closeDocument(d)
  }
})
