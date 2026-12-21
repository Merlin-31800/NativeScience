// DW-001. Isolated R8 component evidence only. The trusted UI must be exercised independently.
// No simulated successful approval, generative provider or remote data.
import { it, expect, vi } from 'vitest'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { undoDepth } from '@tiptap/pm/history'
import JSZip from 'jszip'
import { live } from './live-story'
import * as W from '../../src/renderer/src/components/word/ai/writing'
import type { ChangeRequest, WritingToolRequest } from '@shared/docxWriting'
const root = process.env.DW_TOOLS_DIR!
const id = () => crypto.randomUUID()
const query = { startBlockIndex: 0, endBlockIndex: 0, includeFormatting: true }
const ops = [{ op: 'setFont', target: { scope: 'selection' }, fontSize: 16 }]
const original = '反应时间为 24 ms。'
async function setup(variant = 'normal') {
  const source = join(mkdtempSync(join(root, 'format-')), 'source.docx')
  const zip = await JSZip.loadAsync(readFileSync(join(root, 'qa/shared/repeat.docx')))
  const filename = 'word/document.xml'
  const document = await zip.file(filename)!.async('string')
  const sz = '<w:sz w:val="28"/><w:szCs w:val="28"/>'
  const run = (s: string, fmt: string) =>
    '<w:r><w:rPr>' + fmt + '</w:rPr><w:t xml:space="preserve">' + s + '</w:t></w:r>'
  const runs =
    run('甲组：' + original + '乙组：', sz) +
    run('反应时间为 ', '<w:b/><w:color w:val="116633"/>' + sz) +
    run(
      '24 ms。',
      '<w:i/>' +
        (variant === 'mixed'
          ? '<w:sz w:val="30"/>'
          : variant === 'unknown'
            ? '<w:rStyle w:val="missing"/>'
            : ''),
    ) +
    run('（复测）', sz)
  zip.file(filename, document.replace(/<w:r>.*?<\/w:r>/, runs))
  const styles = 'word/styles.xml'
  zip.file(
    styles,
    (await zip.file(styles)!.async('string')).replace(
      '<w:name w:val="Normal"/>',
      '<w:name w:val="Normal"/><w:rPr>' + sz + '</w:rPr>',
    ),
  )
  writeFileSync(source, await zip.generateAsync({ type: 'nodebuffer' }), { flag: 'wx' })
  const x = await live(source)
  const { context, editor, base, path, registry, credentials, current } = x
  context.model = 'offline-test'
  context.recipient = 'test.invalid'
  const select = () => {
    editor.commands.setTextSelection({ from: 19, to: 31 })
    return { kind: 'anchor' as const, anchor: W.captureAnchor(editor, current())! }
  }
  select()
  const local = (command: string, args: Record<string, unknown>, mode: ChangeRequest['mode']) => {
    const i: ChangeRequest = { ...credentials(), target: select(), mode, command, args }
    expect(W.authorizeWriting(editor, i)).toBeTruthy()
    return registry.executeTool(
      'docx_' + command,
      { filePath: path, ...args },
      { workspaceRoot: base, sessionId: 's', toolCallId: i.requestId },
    )
  }
  return { ...x, local, select, source }
}
it('R8-02/06 local grant component: 14pt to 16pt, dry run, undo/redo, save', async () => {
  const { editor, ctx, local, path, file, current } = await setup()
  const sent = W.captureAnchor(editor, current())!
  const read = async () => {
    const res = await local('read_blocks', query, 'ask')
    expect(res.error).toBeUndefined()
    return JSON.parse(res.output)
  }
  const first = await read()
  expect(first).toMatchObject({
    fontSizePt: 14,
    fontSizeStatus: 'uniform',
    text: original,
    runs: [
      { from: 19, to: 25, source: 'direct' },
      { from: 25, to: 31, source: 'paragraphStyle' },
    ],
  })
  const doc = editor.state.doc,
    bytes = readFileSync(path),
    depth = undoDepth(editor.state),
    dirty = ctx.dirtyRef.current
  expect((await local('apply_ops', { ops, dryRun: true }, 'dryRun')).output).toBe('planned')
  expect(editor.state.doc).toBe(doc)
  expect(ctx.dirtyRef.current).toBe(dirty)
  expect(undoDepth(editor.state)).toBe(depth)
  expect(bytes.equals(readFileSync(path))).toBe(true)
  expect((await local('apply_ops', { ops }, 'execute')).output).toBe('applied')
  const next = W.captureAnchor(editor, current())!
  expect(next.sliceHash).not.toBe(sent.sliceHash)
  expect({ ...next, selectionId: sent.selectionId, sliceHash: sent.sliceHash }).toEqual(sent)
  expect(undoDepth(editor.state)).toBe(depth + 1)
  expect(await read()).toMatchObject({ fontSizePt: 16, text: original })
  expect(editor.state.doc.textContent).toBe(doc.textContent)
  expect(editor.commands.undo()).toBe(true)
  expect(editor.state.doc.eq(doc)).toBe(true)
  expect((await read()).fontSizePt).toBe(14)
  expect(editor.commands.redo()).toBe(true)
  expect((await read()).fontSizePt).toBe(16)
  expect(bytes.equals(readFileSync(path))).toBe(true)
  expect((await file.saveWriting(ctx, { mode: 'save', requestId: id() })).status).toBe('saved')
  const xml = await (await JSZip.loadAsync(readFileSync(path)))
    .file('word/document.xml')!
    .async('string')
  expect(xml.match(/<w:sz w:val="32"/g)).toHaveLength(2)
  expect(xml.match(/<w:szCs w:val="32"/g)).toHaveLength(2)
  expect(xml.match(/<w:sz w:val="28"/g)).toHaveLength(2)
  expect(xml).toContain('116633')
})
it('R8-02 completed reads never replay text after a selection change', async () => {
  const { local, registry, path, base, editor } = await setup()
  const before = await local('read_blocks', query, 'ask')
  expect(before.error).toBeUndefined()
  editor.commands.setTextSelection({ from: 4, to: 16 })
  const replay = await registry.executeTool(
    'docx_read_blocks',
    { filePath: path, ...query },
    { workspaceRoot: base, sessionId: 's', toolCallId: before.toolCallId },
  )
  expect(replay.error).toBe('GRANT_DENIED')
  expect(replay.output).toBeUndefined()
})
it('R8-02 fresh read approval binds the request and prevents stale dispatch', async () => {
  const { context, editor, credentials } = await setup()
  const p = {
    runId: id(),
    writing: { ref: credentials().ref, anchor: W.captureAnchor(editor, credentials().ref)! },
    requestId: credentials().requestId,
    sessionId: 's',
    approvalId: id(),
    args: query,
  }
  const prompt = vi.fn(async (q: WritingToolRequest) => {
    expect(q).toMatchObject({
      requestId: p.requestId,
      approvalId: p.approvalId,
      runId: p.runId,
      mode: 'ask',
      args: query,
      command: 'read_blocks',
      target: { kind: 'anchor', anchor: { from: 19, to: 31 } },
    })
    return false
  })
  context.requestToolApproval = prompt
  await expect(W.runWritingCommand(editor, 'read_blocks', p)).rejects.toThrow('GRANT_DENIED')
  await expect(W.runWritingCommand(editor, 'read_blocks', p)).rejects.toThrow('CANCELED')
  await expect(
    W.runWritingCommand(editor, 'read_blocks', { ...p, requestId: id() }, Date.now() - 1),
  ).rejects.toThrow('CANCELED')
  expect(prompt).toHaveBeenCalledTimes(1)
})
it.each(['mixed', 'unknown'])(
  'R8-02 local grant component: %s sizes have no uniform point value',
  async (variant) => {
    const x = await setup(variant)
    const res = await x.local('read_blocks', query, 'ask')
    expect(JSON.parse(res.output)).toMatchObject({
      text: original,
      fontSizePt: null,
      fontSizeStatus: variant,
    })
    expect((await x.local('read_blocks', { ...query, endBlockIndex: 1 }, 'ask')).error).toBe(
      'STALE_RANGE',
    )
  },
)
it.each([
  'deny',
  'cancel',
  'timeout',
  'move',
  'session',
  'missing',
  'args',
  'no-selection',
  'no-run',
  'no-writing',
  'version',
  'hash',
  'same-text',
  'reverse',
  'block',
  'origin-session',
  'protected',
])('fresh tool %s fails without implicit pre-grant or output', async (kind) => {
  const { context, editor, credentials, select, path } = await setup()
  const input: ChangeRequest = {
    ...credentials(),
    command: 'apply_ops',
    mode: 'execute',
    target: select(),
    args: { ops },
  }
  const p = {
    runId: id(),
    writing: { ref: { ...input.ref }, anchor: select().anchor },
    requestId: input.requestId,
    sessionId: 's',
    approvalId: id(),
    args: { ops },
  }
  expect(W.authorizeWriting(editor, input)).toBeTruthy()
  const before = editor.state.doc,
    depth = undoDepth(editor.state),
    bytes = readFileSync(path)
  const entered = Promise.withResolvers<WritingToolRequest>()
  const pending = Promise.withResolvers<boolean>()
  let signal: AbortSignal | undefined
  const prompt = vi.fn((q: WritingToolRequest, s: AbortSignal) => {
    entered.resolve(q)
    signal = s
    return pending.promise
  })
  if (kind !== 'missing') context.requestToolApproval = prompt
  if (kind === 'no-run') p.runId = ''
  if (kind === 'no-writing') Reflect.deleteProperty(p, 'writing')
  if (kind === 'version') p.writing.ref.sideRevision++
  if (kind === 'hash') p.writing.anchor.sliceHash = 'invalid'
  if (kind === 'same-text') editor.commands.setTextSelection({ from: 4, to: 16 })
  if (kind === 'reverse') editor.commands.setTextSelection({ from: 31, to: 19 })
  if (kind === 'block') p.writing.anchor.blockIds = ['1']
  if (kind === 'origin-session') p.writing.ref.sessionId = 'another'
  if (kind === 'session') p.sessionId = 'different'
  if (kind === 'args') p.args = { ops: [{ ...ops[0], target: { scope: 'document' } }] }
  if (kind === 'no-selection') editor.commands.setTextSelection(1)
  if (kind === 'protected') context.readOnly = true
  const call = W.runWritingCommand(
    editor,
    'apply_ops',
    p,
    Date.now() + (kind === 'timeout' ? 200 : 5000),
  )
  const expectation = expect(call).rejects.toThrow()
  if (['deny', 'cancel', 'timeout', 'move'].includes(kind)) {
    const q = await entered.promise
    expect(q).toMatchObject({
      ...input,
      runId: p.runId,
      target: {
        kind: 'anchor',
        anchor: {
          ...(input.target.kind === 'anchor' ? input.target.anchor : {}),
          selectionId: expect.any(String),
        },
      },
      model: context.model,
      recipient: context.recipient,
      approvalId: p.approvalId,
    })
    if (kind === 'deny') pending.resolve(false)
    if (kind === 'cancel') W.cancelSessionRequest(editor, 's', p.requestId)
    if (kind === 'move') editor.commands.setTextSelection({ from: 4, to: 16 })
  } else expect(prompt).not.toHaveBeenCalled()
  await expectation
  if (['move', 'cancel', 'timeout'].includes(kind)) expect(signal?.aborted).toBe(true)
  pending.resolve(false)
  expect(editor.state.doc).toBe(before)
  expect(undoDepth(editor.state)).toBe(depth)
  expect(readFileSync(path).equals(bytes)).toBe(true)
})
