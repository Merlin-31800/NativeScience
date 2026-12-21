import { it, expect, afterEach } from 'vitest'
import JSZip from 'jszip'
import { undo, redo } from '@tiptap/pm/history'
import {
  blankDocument,
  openDocument,
  saveDocument,
  closeDocument,
  runTool,
  fillFromHtml,
} from '../../../../src/main/docx/headless/headlessDocument'
import { executeOps } from '../../../../src/renderer/src/components/word/ai/ops'
const sessions = []
afterEach(() => {
  for (const s of sessions.splice(0)) closeDocument(s)
})
async function sample(html) {
  const doc = await blankDocument()
  sessions.push(doc)
  fillFromHtml(doc, html)
  const d = await openDocument(await saveDocument(doc))
  sessions.push(d)
  return d
}
async function reopen(d) {
  const bytes = await saveDocument(d)
  const z = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = await z.file('word/document.xml').async('string')
  const again = await openDocument(bytes)
  sessions.push(again)
  return { xml, again }
}
const style = (text, within, baseline) => ({ op: 'setMatchedFont', text, within, baseline })
function runs(doc) {
  const result = []
  doc.editor.state.doc.descendants((node) => {
    if (!node.isText) return
    const attrs = node.marks.find((m) => m.type.name === 'docTextStyle')?.attrs
    result.push([
      node.text,
      attrs?.vertAlign ?? '',
      node.marks.filter((m) => m.type.name !== 'docTextStyle').map((m) => m.type.name),
    ])
  })
  return result
}
it('styles chemical stoichiometry, charges and exponents without raw offsets; protects A2, dates and figure numbers', async () => {
  const d = await sample(
    '<p>2025 年 样品 A2 图 2：Ti<strong>O</strong>2，SO42−；48 m2·g−1。</p><p>相关工作 [3-5]</p>',
  )
  const ops = [
    style('2', 'TiO2', 'subscript'),
    style('4', 'SO42−', 'subscript'),
    style('2−', 'SO42−', 'superscript'),
    style('2', 'm2·g−1', 'superscript'),
    style('−1', 'm2·g−1', 'superscript'),
    style('[3-5]', '相关工作 [3-5]', 'superscript'),
  ]
  const before = d.editor.state.doc
  const dry = await runTool(d, 'apply_ops', { ops, dryRun: true })
  expect(dry.isError, dry.output).toBeFalsy()
  expect(d.editor.state.doc.eq(before)).toBe(true)
  const r = await runTool(d, 'apply_ops', { ops })
  expect(r.mutated, r.output).toBe(true)
  const after = d.editor.state.doc
  expect(undo(d.editor.state, d.editor.view.dispatch)).toBe(true)
  expect(d.editor.state.doc.eq(before)).toBe(true)
  expect(redo(d.editor.state, d.editor.view.dispatch)).toBe(true)
  expect(d.editor.state.doc.eq(after)).toBe(true)
  const { xml, again } = await reopen(d)
  expect(again.editor.getText()).toBe(d.editor.getText())
  expect(
    runs(again)
      .filter((x) => x[1])
      .map((r) => r.slice(0, 2)),
  ).toEqual([
    ['2', 'subscript'],
    ['4', 'subscript'],
    ['2−', 'superscript'],
    ['2', 'superscript'],
    ['−1', 'superscript'],
    ['[3-5]', 'superscript'],
  ])
  expect(runs(again)).toContainEqual(['O', '', ['bold']])
  expect(xml.match(/w:vertAlign w:val="subscript"/g)).toHaveLength(2)
  expect(xml.match(/w:vertAlign w:val="superscript"/g)).toHaveLength(4)
})
it('handles paragraph and table split runs without matching across cells', async () => {
  const d = await sample(
    '<p>İ <strong>Mg</strong>/L</p><table><tr><td>mg/L</td><td>mg</td><td>/L</td></tr></table><p>图 1</p>',
  )
  const result = await runTool(d, 'apply_ops', {
    ops: [
      {
        op: 'findReplace',
        find: 'mg/L',
        replace: 'mg·L−1',
        matchCase: false,
        target: { scope: 'document' },
      },
      style('−1', 'mg·L−1', 'superscript'),
    ],
  })
  expect(result.mutated, result.output).toBe(true)
  const { again } = await reopen(d)
  expect(again.editor.state.doc.textContent).toBe('İ mg·L−1mg·L−1mg/L图 1')
  expect(
    runs(again)
      .filter((x) => x[1] === 'superscript')
      .map((x) => x[0]),
  ).toEqual(['−1', '−1'])
  expect(runs(again)[1][2]).toContain('bold')
})
it('rejects bad scopes and incomplete style queries without applying preceding edits', async () => {
  const d = await sample('<p>A2 and TiO2</p>')
  for (const filter of [
    { within: 'TiO2' },
    { text: '2', within: 'HCl' },
    { text: '2', target: { scope: 'header', blockIndexes: [0] } },
    { matchFontSize: 0 },
    { matchColor: 'invalid' },
    { matchCase: true },
    {},
  ]) {
    const before = d.editor.state.doc
    const r = executeOps(d.editor, [
      { op: 'findReplace', find: 'TiO2', replace: 'X' },
      { op: 'setMatchedFont', ...filter, bold: true },
    ])
    expect(r.ok, JSON.stringify(filter)).toBe(false)
    expect(d.editor.state.doc.eq(before)).toBe(true)
  }
})
it('clips style-only matching in a selected cell; no change beyond the selection', async () => {
  const d = await sample('<table><tr><td>1234</td><td>1234</td></tr></table>')
  let pos
  d.editor.state.doc.descendants((n, p) => {
    if (n.text === '1234') pos = p
  })
  const result = executeOps(d.editor, [
    {
      op: 'setMatchedFont',
      matchColor: 'auto',
      bold: true,
      target: { range: { from: pos + 1, to: pos + 3 } },
    },
  ])
  expect(result.ok, result.error).toBe(true)
  expect(
    runs(d)
      .filter((r) => r[2].includes('bold'))
      .map((r) => r[0]),
  ).toEqual(['23'])
})
it('guards pending insertions, withheld text and embedded non-text nodes', async () => {
  const d = await sample('<p>ABCD</p>')
  const { editor: e } = d
  const m = e.schema.marks
  const apply = () => executeOps(e, [{ op: 'findReplace', find: 'ABCD', replace: 'x' }])
  e.view.dispatch(e.state.tr.addMark(1, 2, m.ins.create({ author: 'a' })))
  const inserted = e.state.doc
  expect(apply().results[0].changed).toBe(0)
  expect(inserted.eq(e.state.doc)).toBe(true)
  e.view.dispatch(
    e.state.tr.removeMark(1, 2, m.ins).addMark(2, 3, m.docTextStyle.create({ vanish: true })),
  )
  const hidden = e.state.doc
  expect(executeOps(e, [style('D', 'ABCD', 'superscript')]).results[0].changed).toBe(0)
  expect(apply().ok).toBe(false)
  expect(hidden.eq(e.state.doc)).toBe(true)
  e.view.dispatch(
    e.state.tr.removeMark(2, 3, m.docTextStyle).insert(2, e.schema.nodes.hardBreak.create()),
  )
  expect(apply().results[0].changed).toBe(0)
})
