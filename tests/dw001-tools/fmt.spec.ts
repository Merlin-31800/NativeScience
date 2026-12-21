// Native Science DW-001. Synthetic copies only, local component grant on the real registry.
import { expect, it } from 'vitest'
import { join } from 'node:path'
import { appendFileSync, readFileSync } from 'node:fs'
import { NodeSelection } from '@tiptap/pm/state'
import { CellSelection, TableMap } from '@tiptap/pm/tables'
import { undoDepth, undo, redo } from '@tiptap/pm/history'
import { live, model } from './live-story'
import * as W from '../../src/renderer/src/components/word/ai/writing'
import { inheritTableFormatting } from '../../src/renderer/src/components/word/ai/inherit-formatting'
import { executeOps } from '../../src/renderer/src/components/word/ai/ops'
import {
  checkedGrid,
  insertRowAt,
  insertColumnAt,
} from '../../src/renderer/src/components/word/ai/table-ops'
import type { ChangeRequest } from '@shared/docxWriting'

const root = process.env.DW_TOOLS_DIR!
const id = () => crypto.randomUUID()
const target = { scope: 'selection' }
const tableOp = { op: 'setThreeLineTable', headerRows: 2, target }
const font = (fields: Record<string, unknown>) => ({ op: 'setFont', target, ...fields })
async function open(name: string, path = join(root, 'inputs', name + '.docx')) {
  const x = await live(path)
  const { context, ctx, current, editor, credentials, registry, base } = x
  context.originalParagraph = (i) => ctx.doc.parsed.blocks[i]
  context.originalTable = (i) => ctx.doc.parsed.blocks[i]?.table
  const pos = (index: number) => editor.state.doc.resolve(0).posAtIndex(index, 0)
  function choose(index: number, cells = false) {
    const doc = editor.state.doc,
      p = pos(index),
      n = doc.child(index)
    if (n.isTextblock) editor.commands.setTextSelection({ from: p + 1, to: p + n.nodeSize - 1 })
    else {
      const m = TableMap.get(n)
      editor.view.dispatch(
        editor.state.tr.setSelection(
          cells
            ? CellSelection.create(doc, p + 1 + m.map[0], p + 1 + m.map.at(-1)!)
            : NodeSelection.create(doc, p),
        ),
      )
    }
  }
  async function run(command: string, args: Record<string, unknown>) {
    const t = performance.now()
    const anchor = W.captureAnchor(editor, current())
    expect(anchor).toBeTruthy()
    const i: ChangeRequest = {
      ...credentials(),
      runId: id(),
      command,
      args,
      mode: command === 'read_blocks' ? 'ask' : args.dryRun ? 'dryRun' : 'execute',
      target: { kind: 'anchor', anchor: anchor! },
    }
    expect(W.authorizeWriting(editor, i)).toBeTruthy()
    const r = await registry.executeTool(
      'docx_' + command,
      { filePath: x.path, ...args },
      { workspaceRoot: base, sessionId: 's', toolCallId: i.requestId },
    )
    expect(r.error).toBeUndefined()
    const result = JSON.parse(r.output!)
    appendFileSync(
      join(base, 'metrics.jsonl'),
      JSON.stringify({
        name,
        requestId: i.requestId,
        revision: i.ref.revision,
        command,
        ms: performance.now() - t,
        ...(command === 'read_blocks'
          ? {
              total: result.total,
              truncated: result.truncated,
              size: result.fontSizePt,
              headerRows: result.table?.headerRows,
              issues: result.table?.issueCount,
            }
          : result),
      }) + '\n',
    )
    return result
  }
  const read = (index: number, opts = {}) =>
    run('read_blocks', {
      includeFormatting: true,
      startBlockIndex: index,
      endBlockIndex: index,
      ...opts,
    })
  const apply = (op: Record<string, unknown>, dryRun = false) => run('apply_ops', { ops: [op], dryRun })
  return { ...x, choose, pos, apply, read, run }
}
it('FMT-01/02 inherited matches, identical second direct only, dry run and history', async () => {
  const { editor, choose, apply, read, context, path } = await open('format')
  const file = readFileSync(path)
  choose(0)
  const original = editor.state.doc,
    depth = undoDepth(editor.state)
  const a = await read(0)
  expect(a.fontSizePt).toBe(16)
  expect(a.paragraphs[0].indentFirstLine).toMatchObject({
    unit: 'char',
    value: 2,
    direct: null,
    source: 'paragraphStyle',
    styleId: 'QBase',
    rawHundredths: 200,
  })
  expect(a.runs[0].font.eastAsia.value).toBe('黑体')
  expect(a.runs[0].font.fontSize).toMatchObject({
    unit: 'pt',
    source: 'paragraphStyle',
    styleChain: ['QTitle', 'QBase', 'Normal'],
  })
  context.dirty = true
  const already = await apply(font({ fontSize: 16, fontFamily: '黑体' }))
  expect(already).toMatchObject({
    status: 'already',
    mutated: false,
    dirty: true,
    stop: true,
    saved: false,
  })
  expect(already.items.every((i: any) => i.skipped === i.matched && i.changed === 0)).toBe(true)
  choose(1)
  const b = await read(1)
  expect(b.text === a.text).toBe(true)
  expect(b.objectId).not.toEqual(a.objectId)
  expect(b.fontSizePt).toBe(15)
  expect(b.paragraphs[0].indentFirstLine).toMatchObject({
    unit: 'char',
    value: 2,
    source: 'paragraphStyle',
    styleId: 'QBase',
  })
  expect(b.runs[0].source).toBe('direct')
  const op = font({ fontSize: 16, bold: true })
  expect(await apply(op, true)).toMatchObject({ status: 'preview', mutated: false, saved: false })
  expect(editor.state.doc === original).toBe(true)
  expect(undoDepth(editor.state)).toBe(depth)
  const done = await apply(op)
  expect(done).toMatchObject({ status: 'verified', mutated: true, dirty: true, saved: false })
  expect(done.items[0]).toMatchObject({
    before: { value: 15 },
    target: { value: 16 },
    actual: { value: 16 },
    countUnit: 'utf16',
    changed: b.text.length,
    skipped: 0,
  })
  expect(done.items[1].reason).toBe('ALREADY_MATCHES')
  expect((await read(1)).objectId).toBe(b.objectId)
  expect(editor.state.doc.child(0).eq(original.child(0))).toBe(true)
  expect(undoDepth(editor.state)).toBe(depth + 1)
  expect(undo(editor.state, editor.view.dispatch)).toBe(true)
  expect(editor.state.doc.eq(original)).toBe(true)
  expect(readFileSync(path).equals(file)).toBe(true)
})
it('FMT-01 mix, explicit false and zero, fragment bounds and fields', async () => {
  const { choose, read, editor, path, current } = await open('format')
  choose(2)
  const original = editor.state.doc
  const selection = editor.state.selection
  const depth = undoDepth(editor.state)
  const disk = readFileSync(path)
  const version = current()
  const all = await read(2),
    a = await read(2, { limit: 1 }),
    b = await read(2, { offset: 1, fields: ['paragraph'] })
  expect(all.fontSizeStatus).toBe('mixed')
  expect(all.runs.some((r: any) => r.font.bold.direct === false)).toBe(true)
  expect(all.runs.some((r: any) => r.font.baseline.value === 'superscript')).toBe(true)
  expect(all.paragraphs[0].align.value).toBe('center')
  expect(all.paragraphs[0].spaceBefore.value).toBe(120)
  expect(all.paragraphs[0].spaceAfter).toMatchObject({
    value: 0,
    direct: 0,
    source: 'direct',
    unit: 'twip',
  })
  expect(all.paragraphs[0].indentFirstLine).toMatchObject({
    value: 0,
    unit: 'char',
    direct: 0,
    source: 'direct',
  })
  expect(all.paragraphs[0].indentFirstLineChars).toMatchObject({
    value: 0,
    direct: 0,
    source: 'direct',
    unit: 'char',
  })
  expect(a.nextOffset).toBe(1)
  expect(b.runs[0].font).toBeUndefined()
  expect(b).not.toHaveProperty('text')
  expect(b.paragraphs).toEqual(all.paragraphs)
  const tail = await read(2, { offset: 1 })
  expect(a.text + tail.text).toBe(editor.state.doc.child(2).textContent)
  expect(a.text.length < all.text.length).toBe(true)
  const first = await read(2, { fields: ['paragraph'], limit: 1 })
  expect(first).not.toHaveProperty('text')
  expect(first.nextOffset).toBe(1)
  expect(first.runs[0]).not.toHaveProperty('font')
  expect(first.paragraphs).toEqual(all.paragraphs)
  expect(current()).toEqual(version)
  expect(editor.state.doc).toBe(original)
  expect(editor.state.selection.eq(selection)).toBe(true)
  expect(undoDepth(editor.state)).toBe(depth)
  expect(readFileSync(path).equals(disk)).toBe(true)
})
it('FMT-02 skip unknown style but verify independent explicit size', async () => {
  const { editor, choose, apply } = await open('format')
  const p = editor.state.doc.child(0).nodeSize
  editor.view.dispatch(editor.state.tr.setNodeAttribute(p, 'styleId', 'DanglingSynthetic'))
  choose(1)
  const result = await apply(font({ fontSize: 16, bold: true }))
  expect(result).toMatchObject({ status: 'partial', mutated: true, stop: true })
  expect(result.items[0]).toMatchObject({ status: 'verified', actual: { value: 16 } })
  expect(result.items[1]).toMatchObject({
    status: 'unverified',
    reason: 'UNVERIFIED',
    changed: 0,
    skipped: result.items[1].matched,
  })
})
for (const [name, index] of [
  ['adjacent', 0],
  ['gap', 2],
] as const) {
  it('FMT-03 two-level ' + name + ' preserves neighbour, undo redo save reopen', async () => {
    const { choose, read, apply, editor, ctx, file, path } = await open(name)
    choose(index, index !== 0)
    const original = editor.state.doc,
      depth = undoDepth(editor.state)
    const a = await read(index, { limit: 3 })
    expect(a).toMatchObject({
      text: '',
      total: 20,
      truncated: true,
      nextOffset: 3,
      table: { rows: 4, cols: 5, headerRows: 2, issueCount: 0 },
    })
    expect(a.table.cells.length + a.table.covered.length).toBe(3)
    expect(a.table.cells[0].rowspan).toBe(2)
    expect((await read(index, { offset: 3, fields: ['table'] })).table.cells[0].borders).toBeUndefined()
    expect(await apply({ ...tableOp, headerRows: 1 })).toMatchObject({
      status: 'unsupported',
      mutated: false,
      stop: true,
    })
    expect(await apply(tableOp, true)).toMatchObject({ status: 'preview', mutated: false })
    expect(editor.state.doc === original).toBe(true)
    expect(undoDepth(editor.state)).toBe(depth)
    const result = await apply(tableOp)
    expect(result).toMatchObject({ status: 'verified', mutated: true, saved: false })
    expect(result.items[0].actual.value).toBe('threeLine')
    const updated = editor.state.doc
    expect(updated.child(index === 0 ? 1 : 0).eq(original.child(index === 0 ? 1 : 0))).toBe(true)
    choose(index)
    const same = await apply(tableOp)
    expect(same.items[0]).toMatchObject({
      status: 'already',
      before: { value: 'threeLine' },
      actual: { value: 'threeLine' },
      changed: 0,
      skipped: same.items[0].matched,
    })
    expect(undoDepth(editor.state)).toBe(depth + 1)
    expect(undo(editor.state, editor.view.dispatch)).toBe(true)
    expect(editor.state.doc.eq(original)).toBe(true)
    expect(redo(editor.state, editor.view.dispatch)).toBe(true)
    expect(editor.state.doc.eq(updated)).toBe(true)
    const q = { mode: 'save' as const, requestId: id() }
    const t = performance.now()
    const saved = await file.saveWriting(ctx, q)
    const t1 = performance.now()
    expect(saved.ok, 'code' in saved ? saved.code : saved.status).toBe(true)
    const fresh = await open(name, path)
    appendFileSync(
      join(path, '..', 'metrics.jsonl'),
      JSON.stringify({
        command: 'save',
        requestId: q.requestId,
        ms: t1 - t,
        coldOpenMs: performance.now() - t1,
      }) + '\n',
    )
    fresh.choose(index)
    const cold = await fresh.read(index)
    expect(cold.table.issueCount).toBe(0)
    expect(cold.table.cells[0].borders.bottom.value.szEighths).toBe(6)
    expect((await fresh.apply(tableOp)).status).toBe('already')
  })
}
it('FMT-02 only table attributes differ, one changed edge', async () => {
  const { choose, apply, editor } = await open('adjacent')
  choose(0)
  expect((await apply(tableOp)).status).toBe('verified')
  const b = editor.state.doc.child(0).attrs.borders
  editor.view.dispatch(editor.state.tr.setNodeAttribute(0, 'borders', { ...b, top: { style: 'nil' } }))
  choose(0)
  const x = await apply(tableOp)
  expect(x.items[0]).toMatchObject({
    unit: 'eighthPt',
    countUnit: 'edges',
    changed: 1,
    skipped: x.items[0].matched - 1,
    before: { tableEdges: 1 },
    actual: { tableEdges: 0 },
    status: 'verified',
  })
})
it('FMT-03 covered zero master row allowed, invalid template refused before accessing negative child', async () => {
  const { editor } = await model()
  const c = (rowspan = 1) => ({
    type: 'docTableCell',
    attrs: { rowspan, colspan: 1 },
    content: [{ type: 'docParagraph' }],
  })
  const r = (content: any[]) => ({ type: 'docTableRow', content })
  const old = editor.schema.nodeFromJSON({ type: 'docTable', content: [r([c(2)]), r([])] })
  expect(checkedGrid(old).map).toEqual([1, 1])
  const bad = editor.schema.nodeFromJSON({ type: 'docTable', content: [r([c()]), r([])] })
  expect(() => checkedGrid(bad)).toThrow('INVALID_GRID')
  const filled = {
    type: 'docTableCell',
    content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'X' }] }],
  }
  expect(() =>
    inheritTableFormatting(
      old,
      { type: 'docTable', content: [r([c(), filled]), r([c(), filled])] },
      { anchor: true },
    ),
  ).toThrow('INVALID_GRID')
})
it('FMT-03 RB fixture zero-master row requires complete coverage', async () => {
  const { editor } = await open('rb')
  let empty = 0
  editor.state.doc.forEach((table) => {
    if (table.type.name !== 'docTable') return
    const m = checkedGrid(table)
    table.forEach((r, _pos, k) => {
      if (!r.childCount) {
        empty++
        for (let j = 0; j < m.width; j++) expect(m.findCell(m.map[k * m.width + j]).top).toBeLessThan(k)
      }
    })
  })
  expect(empty).toBeGreaterThan(0)
})

it('FMT-02 explicit change cold opens at 16pt then same-value request makes no history', async () => {
  const x = await open('format')
  x.choose(1)
  expect((await x.apply(font({ fontSize: 16 }))).status).toBe('verified')
  const t = performance.now()
  const q = { mode: 'save' as const, requestId: id() }
  const result = await x.file.saveWriting(x.ctx, q)
  expect(result.ok).toBe(true)
  const t1 = performance.now()
  const y = await open('format', x.path)
  const t2 = performance.now()
  appendFileSync(
    join(x.base, 'metrics.jsonl'),
    JSON.stringify({ command: 'save', requestId: q.requestId, ms: t1 - t, coldOpenMs: t2 - t1 }) + '\n',
  )
  y.choose(1)
  const cold = await y.read(1)
  expect(cold.fontSizePt).toBe(16)
  expect(cold.paragraphs[0].indentFirstLine).toMatchObject({
    value: 2,
    unit: 'char',
    direct: null,
    styleId: 'QBase',
  })
  const depth = undoDepth(y.editor.state)
  expect((await y.apply(font({ fontSize: 16 }))).status).toBe('already')
  expect(undoDepth(y.editor.state)).toBe(depth)
})
it('FMT-03 reject stale or partial table and invalid row/column without dispatch; insert/delete are reversible', async () => {
  const { editor, current } = await open('adjacent')
  const original = editor.state.doc
  editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(original, 2)))
  expect(W.captureAnchor(editor, current())).toBeNull()
  expect(() => insertRowAt(editor.state.tr, -1, 0)).toThrow('STALE_RANGE')
  expect(() => insertColumnAt(editor.state.tr, 0, -1)).toThrow('INVALID_GRID')
  expect(() => insertRowAt(editor.state.tr, 0, 5)).toThrow('INVALID_GRID')
  const target = { nodeType: 'table', blockIndexes: [0] }
  const insert = { op: 'insertTableRow', row: 3, target }
  const remove = { op: 'deleteTableRow', row: 4, target }
  expect(executeOps(editor, [insert, { ...remove, row: 8 }]).ok).toBe(false)
  expect(original === editor.state.doc).toBe(true)
  expect(executeOps(editor, [insert]).ok).toBe(true)
  expect(checkedGrid(editor.state.doc.child(0)).height).toBe(5)
  expect(executeOps(editor, [remove]).ok).toBe(true)
  expect(checkedGrid(editor.state.doc.child(0)).height).toBe(4)
  expect(editor.state.doc.child(1).eq(original.child(1))).toBe(true)
  expect(undo(editor.state, editor.view.dispatch)).toBe(true)
  expect(undo(editor.state, editor.view.dispatch)).toBe(true)
  expect(editor.state.doc.eq(original)).toBe(true)
})

it('FMT-03 three-line inherited borders are already correct and stay inherited', async () => {
  const x = await open('inherited')
  x.choose(0)
  const before = x.editor.state.doc,
    depth = undoDepth(x.editor.state)
  const table = (await x.read(0)).table
  expect(table.borders.top).toMatchObject({
    source: 'tblBorders.top',
    unit: 'eighthPt',
    value: { szEighths: 12 },
  })
  expect(
    table.cells.some((c: any) =>
      Object.values(c.borders).some(
        (edge: any) => edge.source.startsWith('tblBorders.') && edge.direct === null,
      ),
    ),
  ).toBe(true)
  const r = await x.apply(tableOp)
  expect(r).toMatchObject({ status: 'already', mutated: false, stop: true })
  expect(r.items[0]).toMatchObject({ before: { value: 'threeLine', differentEdges: 0 }, changed: 0 })
  expect(x.editor.state.doc === before).toBe(true)
  expect(undoDepth(x.editor.state)).toBe(depth)
})
it('FMT-02 local observer has rollback evidence on partial only, model does not', async () => {
  const x = await open('format')
  const { editor, choose, credentials, current, context } = x
  const p = editor.state.doc.child(0).nodeSize
  editor.view.dispatch(editor.state.tr.setNodeAttribute(p, 'styleId', 'DanglingSynthetic'))
  choose(1)
  const before = editor.state.doc
  const anchor = W.captureAnchor(editor, current())!
  const runId = id()
  const i: ChangeRequest = {
    ...credentials(),
    target: { kind: 'anchor', anchor },
    runId,
    mode: 'execute',
    command: 'apply_ops',
    args: { ops: [font({ fontSize: 16, bold: true })] },
  }
  const events: any[] = []
  context.onWritingReceipt = (e) => events.push(e)
  W.authorizeWriting(editor, i)
  const out = await W.runWritingCommand(editor, i.command, {
    args: i.args,
    sessionId: 's',
    requestId: i.requestId,
    runId,
    writing: { ref: i.ref, anchor },
  })
  expect(events[0].result).toMatchObject({ status: 'partial', canUndo: true, rollbackId: runId })
  expect(out.output.includes(runId) || out.output.includes('canUndo')).toBe(false)
  expect(
    (await W.history(editor, { ...credentials(), action: 'rollback', replyId: runId })).status,
  ).toBe('applied')
  expect(editor.state.doc.eq(before)).toBe(true)
})
for (const name of ['adjacent', 'gap'])
  for (const row of [0, 1, 3])
    it(
      'FMT-03 ' + name + ' row ' + row + ' preserves continuous headers and column widths on disk',
      async () => {
        const x = await open(name)
        const prev = x.editor.state.doc.child(0)
        const target = { nodeType: 'table', blockIndexes: [0] }
        expect(executeOps(x.editor, [{ op: 'insertTableRow', row, target }]).ok).toBe(true)
        const t = x.editor.state.doc.child(0)
        for (const k of ['widthPx', 'widthPct', 'colWidthsPct'])
          expect(t.attrs[k]).toEqual(prev.attrs[k])
        expect(t.child(0).eq(prev.child(0))).toBe(row !== 0)
        expect(t.child(0).firstChild?.attrs.colwidth).toEqual(prev.child(0).firstChild?.attrs.colwidth)
        t.forEach((r, _, k) => expect(!!r.attrs.repeatHeader).toBe(k < (row === 0 ? 3 : 2)))
        const q = { mode: 'save' as const, requestId: id() }
        const start = performance.now()
        const r = await x.file.saveWriting(x.ctx, q)
        appendFileSync(
          join(x.base, 'row.jsonl'),
          JSON.stringify({
            name,
            row,
            command: 'save',
            requestId: q.requestId,
            ms: performance.now() - start,
            ok: r.ok,
          }) + '\n',
        )
        expect(r.ok, 'code' in r ? r.code : r.status).toBe(true)
      },
    )

it('FMT-01 one active file registry includes schemas for format reads and writes', async () => {
  const x = await open('format')
  const all = x.registry.getActiveTools()
  const r = all.find((t) => t.name === 'docx_read_blocks')
  const a = all.find((t) => t.name === 'docx_apply_ops')
  expect(r?.parametersJsonSchema).toMatchObject({
    properties: {
      filePath: { type: 'string' },
      includeFormatting: { type: 'boolean' },
      fields: { type: 'array' },
      limit: { maximum: 64 },
      offset: { type: 'integer' },
    },
  })
  expect(a?.parametersJsonSchema).toMatchObject({
    properties: { filePath: { type: 'string' }, ops: { type: 'array' }, dryRun: { type: 'boolean' } },
  })
  expect(a?.description).toContain('setThreeLineTable')
})
it('FMT-01 bounded long single run and invalid page refusal', async () => {
  const x = await open('format')
  const n = x.editor.state.doc.child(0)
  const payload = 'a'.repeat(511) + '😀' + 'b'.repeat(40)
  x.editor.view.dispatch(x.editor.state.tr.insertText(payload, 1, n.nodeSize - 1))
  x.choose(0)
  const a = await x.read(0, { limit: 1 }),
    b = await x.read(0, { offset: 1 })
  expect(a.text.length).toBe(511)
  expect(a.nextOffset).toBe(1)
  expect(a.text + b.text === payload).toBe(true)
  const d = x.editor.state.doc
  for (const opts of [
    { offset: 2 },
    { limit: 65 },
    { limit: 0 },
    { offset: -1 },
    { fields: ['borders'] },
  ]) {
    const i: ChangeRequest = {
      ...x.credentials(),
      command: 'read_blocks',
      mode: 'ask',
      args: { startBlockIndex: 0, endBlockIndex: 0, includeFormatting: true, ...opts },
      target: { kind: 'anchor', anchor: W.captureAnchor(x.editor, x.current())! },
    }
    const sendGrantId = W.authorizeWriting(x.editor, i)
    const result = await W.change(x.editor, { ...i, sendGrantId })
    expect(result.status).toBe('failed')
    expect(result.text).toBeUndefined()
  }
  expect(x.editor.state.doc === d).toBe(true)
})
it('FMT-02 real approval branch stops same-text reselection before invoking the approver', async () => {
  const x = await open('format')
  x.choose(0)
  const anchor = W.captureAnchor(x.editor, x.current())!
  let prompts = 0
  x.context.model = 'synthetic'
  x.context.recipient = 'local'
  x.context.requestToolApproval = async () => {
    prompts++
    return false
  }
  x.choose(1)
  const p = {
    approvalId: id(),
    sessionId: 's',
    runId: id(),
    writing: { ref: x.current(), anchor },
    requestId: id(),
    args: { ops: [font({ fontSize: 16 })] },
  }
  const d = x.editor.state.doc
  await expect(W.runWritingCommand(x.editor, 'apply_ops', p)).rejects.toThrow('STALE_RANGE')
  expect(prompts).toBe(0)
  expect(x.editor.state.doc === d).toBe(true)
})
it('FMT-02 contradictory batch and duplicate no-progress do not dispatch', async () => {
  const x = await open('format')
  x.choose(1)
  const before = x.editor.state.doc,
    depth = undoDepth(x.editor.state)
  const args = { ops: [font({ fontSize: 16 }), font({ fontSize: 18 })] }
  for (let k = 0; k < 2; k++) {
    const result = await x.run('apply_ops', args)
    expect(result).toMatchObject({ status: 'unsupported', stop: true, mutated: false })
    expect(result.items.every((v: any) => v.reason === 'CONFLICTING_TARGET')).toBe(true)
  }
  expect(x.editor.state.doc === before).toBe(true)
  expect(undoDepth(x.editor.state)).toBe(depth)
})
