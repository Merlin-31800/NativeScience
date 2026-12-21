// Native Science DW-001 WRAP-03. Isolated synthetic copies, no external model or simulated approval.
import { it, expect } from 'vitest'
import { join } from 'node:path'
import { appendFileSync, readFileSync } from 'node:fs'
import { NodeSelection } from '@tiptap/pm/state'
import { undo, redo, undoDepth } from '@tiptap/pm/history'
import type { ChangeRequest, WritingReceipt } from '@shared/docxWriting'
import { live } from './live-story'
import * as W from '../../src/renderer/src/components/word/ai/writing'
import { freeze, digest } from '../../src/renderer/src/components/word/ai/writing-range'
import { validateToolSelection } from '../../src/renderer/src/components/word/ai/tool-approval'
const id = () => crypto.randomUUID()
const root = process.env.DW_TOOLS_DIR!
const op = {
  op: 'setImageProperties',
  target: { scope: 'selection' },
  widthCm: 7,
  keepAspect: true,
  wrap: 'square',
  align: 'right',
}
const read = (k = 1) => ({
  startBlockIndex: k,
  endBlockIndex: k,
  includeFormatting: true,
  fields: ['image'],
})
const write = { ops: [op] }
async function open(path = join(root, 'inputs', 'wrap.docx')) {
  const x = await live(path)
  const { editor, context, ctx, credentials, current } = x
  const runId = id()
  context.originalImage = (k) => ctx.doc.parsed.blocks[k]
  const select = (k: number) => {
    const d = editor.state.doc
    editor.view.dispatch(
      editor.state.tr.setSelection(NodeSelection.create(d, d.resolve(0).posAtIndex(k))),
    )
  }
  const capture = () => {
    const a = W.captureAnchor(editor, current())
    if (!a || a.kind !== 'node') throw Error('missing picture selection')
    return a
  }
  const make = (args: Record<string, unknown> = write): ChangeRequest => ({
    ...credentials(),
    runId,
    mode: 'fields' in args ? 'ask' : args.dryRun === true ? 'dryRun' : 'execute',
    command: 'fields' in args ? 'read_blocks' : 'apply_ops',
    target: { kind: 'anchor', anchor: capture() },
    args,
  })
  function record(command: string, ms: number, data: Record<string, unknown>) {
    appendFileSync(join(x.base, 'images.jsonl'), JSON.stringify({ command, ms, ...data }) + '\n')
  }
  async function run(args: Record<string, unknown>) {
    const t = performance.now(),
      i = make(args)
    expect(W.authorizeWriting(editor, i)).toBeTruthy()
    const r = await x.registry.executeTool(
      'docx_' + i.command,
      { ...args, filePath: x.path },
      { workspaceRoot: x.base, sessionId: 's', toolCallId: i.requestId },
    )
    expect(r.error).toBeUndefined()
    expect(
      /data:image|imageDataUrl|originalXml|r:embed|docPr|Marker|Control|\\\\|\.docx/.test(r.output!),
    ).toBe(false)
    const out = JSON.parse(r.output!)
    record(i.command, performance.now() - t, {
      requestId: i.requestId,
      revision: i.ref.revision,
      depth: undoDepth(editor.state),
      out,
    })
    return out
  }
  select(1)
  return { ...x, select, capture, make, run, record }
}
for (const k of [1, 4])
  it(
    'WRAP-03 R8 selected shared drawing ' +
      k +
      ' registry preview apply verify undo redo save and reopen',
    async () => {
      const x = await open()
      const { editor, select, capture, run, ctx, file } = x
      const before = editor.state.doc,
        depth = undoDepth(editor.state),
        bytes = readFileSync(x.path)
      expect(before.child(1).attrs.imageDataUrl === before.child(4).attrs.imageDataUrl).toBe(true)
      const a1 = capture()
      select(4)
      expect(capture().image.objectId).not.toBe(a1.image.objectId)
      select(k)
      const first = freeze(editor),
        a = capture()
      expect(digest({ ...first, selectionId: a.selectionId })).toBe(digest(a))
      expect(a.blockIds).toEqual([k + '-image-' + a.image.objectId])
      expect(a.image).toMatchObject({ widthEmu: 609600, heightEmu: 304800 })
      const firstRead = await run(read(k))
      expect(firstRead).toMatchObject({
        text: '',
        runs: [],
        image: {
          blockIndex: k,
          wrap: 'inline',
          aspectRatio: 2,
          objectId: a.image.objectId,
          availableOps: ['setImageProperties'],
        },
      })
      const preview = await run({ ...write, dryRun: true })
      expect(preview).toMatchObject({ status: 'preview', mutated: false, saved: false })
      expect(
        preview.items.every((v: any) => v.changed === 0 && v.skipped === 1 && v.status === 'preview'),
      ).toBe(true)
      expect(before === editor.state.doc && undoDepth(editor.state) === depth).toBe(true)
      const result = await run(write)
      expect(result).toMatchObject({ status: 'verified', mutated: true, dirty: true, saved: false })
      expect(result.items.map((i: any) => i.field)).toEqual(['widthCm', 'heightCm', 'wrap', 'align'])
      expect(
        result.items.every(
          (i: any) => i.changed === 1 && i.countUnit === 'objects' && i.actual.value === i.target.value,
        ),
      ).toBe(true)
      const after = editor.state.doc
      expect(undoDepth(editor.state)).toBe(depth + 1)
      expect(after.childCount).toBe(before.childCount)
      before.forEach((n, _, j) => {
        if (j !== k) expect(n.eq(after.child(j))).toBe(true)
      })
      const now = capture()
      expect(now).toMatchObject({
        from: a.from,
        to: a.to,
        image: { objectId: a.image.objectId, widthEmu: 2520000, heightEmu: 1260000 },
      })
      expect(now.sliceHash).not.toBe(a.sliceHash)
      expect(now.selectionId).not.toBe(a.selectionId)
      const out = await run(read(k))
      expect(out.image).toMatchObject({
        objectId: a.image.objectId,
        widthCm: 7,
        heightCm: 3.5,
        wrap: 'square',
        align: 'right',
        relativeFromH: 'column',
        relativeFromV: 'paragraph',
      })
      expect(out.revision).toBeGreaterThan(firstRead.revision)
      const same = await run(write)
      expect(same).toMatchObject({ status: 'already', stop: true, mutated: false })
      expect(same.items.every((r: any) => r.reason === 'ALREADY_MATCHES' && r.skipped === 1)).toBe(true)
      expect(after === editor.state.doc && undoDepth(editor.state) === depth + 1).toBe(true)
      expect(readFileSync(x.path).equals(bytes)).toBe(true)
      expect(undo(editor.state, editor.view.dispatch)).toBe(true)
      expect(before.eq(editor.state.doc)).toBe(true)
      expect(redo(editor.state, editor.view.dispatch)).toBe(true)
      expect(after.eq(editor.state.doc)).toBe(true)
      const t = performance.now(),
        q = { requestId: id(), mode: 'save' as const }
      const saved = await file.saveWriting(ctx, q)
      expect(saved.ok, 'code' in saved ? saved.code : saved.status).toBe(true)
      x.record('save', performance.now() - t, { requestId: q.requestId, k })
      const t1 = performance.now()
      const cold = await open(x.path)
      cold.select(k)
      x.record('reopen', performance.now() - t1, { k })
      const c = await cold.run(read(k))
      expect(c.image).toMatchObject({
        widthEmu: 2520000,
        heightEmu: 1260000,
        wrap: 'square',
        align: 'right',
        blockIndex: k,
      })
      expect((await cold.run(write)).status).toBe('already')
    },
  )
it('WRAP-03 refusal of extra fields, scope changes, missing ranges and invalid dimensions', async () => {
  const x = await open(),
    before = x.editor.state.doc
  for (const args of [
    { ...read(), limit: 1 },
    { ...read(), offset: 0 },
    read(4),
    { ...read(), fields: ['font'] },
    { ...read(), includeFormatting: false },
    { ...write, dryRun: false },
    { ops: [op, op] },
    { ops: [{ ...op, widthCm: 0 }] },
    { ops: [{ ...op, widthCm: NaN }] },
    { ops: [{ op: op.op, target: op.target, keepAspect: true }] },
    { ops: [{ ...op, wrap: 'inFront', align: 'right' }] },
    { ops: [{ ...op, wrap: 'unknown' }] },
    { ops: [{ ...op, wrap: 'tight', align: 'center' }] },
    { ops: [{ ...op, keepAspect: false }] },
    { ops: [{ ...op, target: { scope: 'document' } }] },
    { ops: [{ ...op, widthPx: 265 }] },
  ]) {
    const i = x.make(args)
    expect(() => validateToolSelection(i, [])).toThrow()
    const sendGrantId = W.authorizeWriting(x.editor, i)
    expect((await W.change(x.editor, { ...i, sendGrantId })).status).toBe('failed')
  }
  expect(before === x.editor.state.doc).toBe(true)
  const pos = x.capture().from
  for (const [field, v] of [
    ['imageDrawingId', null],
    ['imageDrawingId', before.child(4).attrs.imageDrawingId],
    ['imageWidthPx', 0],
    ['imageHeightPx', Number.NaN],
    ['imageAnchorLocked', true],
    ['imageWrap', 'through-center'],
  ] as const) {
    const tr = x.editor.state.tr.setNodeMarkup(pos, undefined, { ...before.child(1).attrs, [field]: v })
    x.editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)))
    expect(W.captureAnchor(x.editor, x.current())).toBeNull()
  }
})
it('WRAP-03 stale local grant, changed selection, absent or mismatched original, protection', async () => {
  const x = await open(),
    before = x.editor.state.doc
  const i = x.make(),
    sendGrantId = W.authorizeWriting(x.editor, i)
  x.select(4)
  expect((await W.change(x.editor, { ...i, sendGrantId })).status).toBe('failed')
  x.select(1)
  for (const policy of [
    { readOnly: true },
    { locked: true },
    { trackChanges: true },
    { modifyUnlocked: false },
    { editRestriction: 'comments' as const },
  ]) {
    const prev = { ...x.context }
    Object.assign(x.context, policy)
    expect(W.authorizeWriting(x.editor, x.make())).toBe('')
    Object.assign(x.context, { modifyUnlocked: undefined, editRestriction: undefined }, prev)
  }
  x.context.originalImage = undefined
  expect(W.authorizeWriting(x.editor, x.make())).toBe('')
  x.context.originalImage = () => ({ ...x.ctx.doc.parsed.blocks[1], imageDrawingId: '200' })
  expect(W.authorizeWriting(x.editor, x.make())).toBe('')
  expect(x.editor.state.doc === before).toBe(true)
})
it('WRAP-03 local observer image only allow-listed layout; no internal ID, path or media', async () => {
  const x = await open(),
    events: WritingReceipt[] = []
  x.context.onWritingReceipt = (e) => events.push(e)
  const i = x.make(read())
  expect(W.authorizeWriting(x.editor, i)).toBeTruthy()
  await W.runWritingCommand(x.editor, 'read_blocks', {
    sessionId: 's',
    runId: i.runId,
    requestId: i.requestId,
    args: i.args,
    writing: { ref: i.ref, anchor: x.capture() },
  })
  expect(Object.keys(events[0].result?.image as object).sort()).toEqual(
    [
      'widthEmu',
      'heightEmu',
      'widthCm',
      'heightCm',
      'unit',
      'wrap',
      'align',
      'relativeFromH',
      'relativeFromV',
      'aspectSource',
    ].sort(),
  )
  expect(JSON.stringify(events[0].result).includes(x.capture().image.objectId)).toBe(false)
})
it('WRAP-03 fresh approval path refuses wrong identity/session, denial and cancellation without writes', async () => {
  const x = await open(),
    before = x.editor.state.doc
  const p = {
    sessionId: 's',
    runId: id(),
    requestId: id(),
    approvalId: id(),
    writing: { ref: x.current(), anchor: x.capture() },
    args: write,
  }
  let prompted = 0
  Object.assign(x.context, { model: 'offline', recipient: 'local' })
  x.context.requestToolApproval = async () => {
    prompted++
    return false
  }
  const call = (changes = {}) =>
    W.runWritingCommand(x.editor, 'apply_ops', { ...p, requestId: id(), ...changes })
  x.select(4)
  await expect(call()).rejects.toThrow('STALE_RANGE')
  x.select(1)
  await expect(call({ sessionId: 'other' })).rejects.toThrow('GRANT_DENIED')
  await expect(
    call({
      writing: { ...p.writing, ref: { ...x.current(), generation: x.current().generation + 1 } },
    }),
  ).rejects.toThrow('STALE_REVISION')
  expect(prompted).toBe(0)
  await expect(call()).rejects.toThrow('GRANT_DENIED')
  expect(prompted).toBe(1)
  x.context.requestToolApproval = async (q) => {
    W.cancelWriting(x.editor, q.requestId)
    return false
  }
  await expect(call()).rejects.toThrow('CANCELED')
  expect(before === x.editor.state.doc).toBe(true)
})

// Same document and image, save and reopen at each transition. The other
// drawing shares the media relationship but must never receive an edit.
for (const [wrap, align] of [
  ['square', 'left'],
  ['tight', 'right'],
  ['through', 'left'],
  ['topAndBottom', 'center'],
  ['behind', 'left'],
  ['inFront', 'left'],
] as const) {
  it('WRAP selected inline → ' + wrap + ' → inline with fresh approvals across saves', async () => {
    const first = await open()
    const other = first.editor.state.doc.child(4)
    const input = { ops: [{ ...op, wrap, align, widthCm: 8.25 }] }
    expect(await first.run({ ...input, dryRun: true })).toMatchObject({
      status: 'preview',
      mutated: false,
    })
    expect(await first.run(input)).toMatchObject({ status: 'verified', mutated: true })
    expect(first.editor.state.doc.child(4).eq(other)).toBe(true)
    const save = async (x: typeof first) => {
      const saved = await x.file.saveWriting(x.ctx, { requestId: id(), mode: 'save' })
      expect(saved.ok).toBe(true)
      return open(x.path)
    }
    const second = await save(first)
    expect((await second.run(read())).image).toMatchObject({
      wrap,
      align,
      widthCm: 8.25,
      heightCm: 4.125,
    })
    expect((await second.run(input)).status).toBe('already')
    const inline = {
      ops: [{ op: op.op, target: op.target, keepAspect: true, wrap: 'inline', align: 'center' }],
    }
    const before = second.editor.state.doc
    expect((await second.run(inline)).status).toBe('verified')
    expect(undo(second.editor.state, second.editor.view.dispatch)).toBe(true)
    expect(second.editor.state.doc.eq(before)).toBe(true)
    expect(redo(second.editor.state, second.editor.view.dispatch)).toBe(true)
    const third = await save(second)
    expect((await third.run(read())).image).toMatchObject({
      wrap: 'inline',
      align: 'center',
      widthCm: 8.25,
      heightCm: 4.125,
      relativeFromH: null,
      relativeFromV: null,
    })
    expect(third.editor.state.doc.child(4).toJSON()).toEqual(other.toJSON())
    const resize = { ops: [{ op: op.op, target: op.target, keepAspect: true, widthCm: 5 }] }
    expect((await third.run(resize)).status).toBe('verified')
    expect((await third.run(read())).image).toMatchObject({
      wrap: 'inline',
      align: 'center',
      widthCm: 5,
      heightCm: 2.5,
    })
  })
}

it('WRAP modifies only the requested size on a default inline paragraph', async () => {
  const x = await open()
  const result = await x.run({
    ops: [{ op: op.op, target: op.target, keepAspect: true, widthCm: 5.53 }],
  })
  expect(result.status).toBe('verified')
  expect(result.items.map((i: any) => i.field)).toEqual(['widthCm', 'heightCm'])
  expect((await x.run(read())).image).toMatchObject({ widthCm: 5.53, heightCm: 2.765, wrap: 'inline' })
})
