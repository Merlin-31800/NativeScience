import { expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import {
  blankDocument,
  closeDocument,
  fillFromHtml,
  openDocument,
  saveDocument,
  headerFooterState,
} from '../../../../src/main/docx/headless/headlessDocument'
import { undo } from '@tiptap/pm/history'

async function fixture(run) {
  const doc = await blankDocument()
  try {
    const { runNativeDraft } = await import(
      '../../../../src/renderer/src/components/word/native-draft'
    )
    fillFromHtml(doc, '<h1>PrivateTitle</h1><p>PrivateText</p>')
    const ctx = {
      editor: doc.editor,
      doc: { hash: 'a'.repeat(64), filePath: 'D:/draft.docx', parsed: doc.parsed },
      dirtyRef: { current: false },
      saveInFlightRef: { current: false },
    }
    let bytes
    const deps = {
      getCtx: () => ctx,
      beginDraft: vi.fn(
        (sessionId, expected) => sessionId === 'session' && expected === ctx.doc.hash,
      ),
      saveDraft: vi.fn(async (expected) => {
        expect(expected).toBe(ctx.doc.hash)
        bytes = await saveDocument(doc)
        return (ctx.doc.hash = createHash('sha256').update(bytes).digest('hex'))
      }),
      endDraft: vi.fn(),
      getHf: () => ({
        read: () => headerFooterState(doc),
        set(kind, view, text) {
          expect(view).toBe('default')
          doc.side.hf[kind] = doc.mods.hfText.applyHfText(null, text)
          doc.side.hfDirty.add(kind)
          return null
        },
      }),
    }
    const payload = (tool, args = {}) => ({
      tool,
      args,
      sessionId: 'session',
      requestId: randomUUID(),
      expectedHash: ctx.doc.hash,
    })
    const call = (tool, args, override = {}, signal = new AbortController().signal) =>
      runNativeDraft(deps, { ...payload(tool, args), ...override }, signal, () => true)
    const reopened = async (inspect) => {
      const copy = await openDocument(bytes)
      try {
        inspect(copy)
      } finally {
        closeDocument(copy)
      }
    }
    await run({ doc, ctx, deps, call, reopened, payload })
  } finally {
    closeDocument(doc)
  }
}

it('edits the mounted editor, saves, reopens and undoes one tool without exposing document content', () =>
  fixture(async ({ doc, call, deps, reopened, ctx }) => {
    const initial = doc.editor.state.doc.textContent
    const read = await call('get_document_context')
    expect(JSON.parse(read.output)).toMatchObject({
      status: 'read',
      blocks: 2,
      structure: [
        [0, 'H1'],
        [1, 'P'],
      ],
    })
    expect(read.output).not.toContain('Private')
    const result = await call('insert_content', {
      afterBlockIndex: 1,
      html: '<p>MorePrivateText</p>',
    })
    expect(result.mutated).toBe(true)
    expect(result.savedHash).toBe(ctx.doc.hash)
    expect(JSON.parse(result.output)).toEqual({
      status: 'applied',
      blocks: 3,
      structure: [
        [0, 'H1'],
        [1, 'P'],
        [2, 'P'],
      ],
      nextBlockIndex: null,
      deltaBlocks: 1,
    })
    expect(doc.editor.state.doc.textContent).toBe(initial + 'MorePrivateText')
    await reopened((copy) =>
      expect(copy.editor.state.doc.textContent).toBe(initial + 'MorePrivateText'),
    )
    expect(undo(doc.editor.state, doc.editor.view.dispatch)).toBe(true)
    expect(doc.editor.state.doc.textContent).toBe(initial)
    expect(deps.saveDraft).toHaveBeenCalledTimes(1)
    expect(deps.endDraft).toHaveBeenCalledTimes(2)
  }))

it('saves header-only changes even though they do not mutate the body, then a native chart', () =>
  fixture(async ({ doc, call, deps, reopened }) => {
    const before = doc.editor.state.doc
    const receipt = await call('set_header_footer', { kind: 'header', text: 'PrivateHeader' })
    expect(doc.editor.state.doc).toBe(before)
    expect(receipt.mutated).toBe(true)
    await reopened((copy) => expect(copy.parsed.headerText).toBe('PrivateHeader'))
    const chart = await call('insert_chart', {
      kind: 'line',
      title: 'Curve',
      categories: ['t0', 't1'],
      series: [{ name: 'A', values: [1, 2] }],
    })
    expect(chart.mutated).toBe(true)
    await reopened((copy) =>
      expect(copy.parsed.blocks.some((b) => b.chartDisplay?.title === 'Curve')).toBe(true),
    )
    expect(deps.saveDraft).toHaveBeenCalledTimes(2)
  }))

it('fails closed for selection, arbitrary tools, network images, stale versions, cancellation and sessions', () =>
  fixture(async ({ doc, call, deps, ctx }) => {
    const before = doc.editor.state.doc
    for (const [tool, args, override] of [
      ['replace_selection', { html: '<p>X</p>' }],
      ['apply_ops', { ops: [{ op: 'setFont', target: { scope: 'selection' }, bold: true }] }],
      ['insert_content', { html: '<p>X</p>' }],
      ['generate_image', {}],
      ['insert_picture', { url: 'https://invalid.example/a.png' }],
      ['get_document_context', {}, { sessionId: 'other' }],
      ['get_document_context', {}, { expectedHash: 'b'.repeat(64) }],
    ])
      await expect(call(tool, args, override)).rejects.toThrow()
    await expect(call('get_document_context', {}, {}, AbortSignal.abort())).rejects.toThrow(
      'CANCELED',
    )
    ctx.dirtyRef.current = true
    await expect(call('insert_content', { afterBlockIndex: 0, html: '<p>X</p>' })).rejects.toThrow(
      'STALE_RANGE',
    )
    expect(doc.editor.state.doc).toBe(before)
    expect(deps.saveDraft).not.toHaveBeenCalled()
  }))

it('never claims success or triggers a second save after an unknown save result', () =>
  fixture(async ({ call, deps }) => {
    deps.saveDraft.mockRejectedValueOnce(new Error('sensitive detail'))
    await expect(call('insert_content', { afterBlockIndex: 1, html: '<p>X</p>' })).rejects.toThrow(
      'OUTCOME_UNKNOWN',
    )
    expect(deps.saveDraft).toHaveBeenCalledTimes(1)
    expect(deps.endDraft).toHaveBeenCalledOnce()
  }))

it('dry-runs formatting without saving and applies the same operation to a body paragraph', () =>
  fixture(async ({ doc, deps, call, reopened }) => {
    const ops = [{ op: 'setFont', target: { blockIndexes: [1] }, bold: true }]
    const before = doc.editor.state.doc
    const plan = await call('apply_ops', { ops, dryRun: true })
    expect(JSON.parse(plan.output).status).toBe('planned')
    expect(doc.editor.state.doc).toBe(before)
    expect(deps.saveDraft).not.toHaveBeenCalled()
    const result = await call('apply_ops', { ops })
    expect(JSON.parse(result.output).status).toBe('applied')
    await reopened((copy) =>
      expect(
        copy.editor.state.doc.child(1).firstChild.marks.some((m) => m.type.name === 'bold'),
      ).toBe(true),
    )
  }))

it('registers cancellation before the serial queue and rejects wrong target paths', () =>
  fixture(async ({ deps, payload, doc }) => {
    const { installMcpBridge } = await import(
      '../../../../src/renderer/src/components/word/mcp-bridge'
    )
    const original = window.desktop
    let receive
    const replies = []
    window.desktop = {
      onMcpCommand(cb) {
        receive = cb
        return () => {}
      },
      reportMcpResult(r) {
        replies.push(r)
      },
    }
    const stop = installMcpBridge(deps)
    try {
      const before = doc.editor.state.doc
      const message = {
        command: 'native_draft',
        targetPath: 'd:/draft.docx',
        requestId: 'ipc1',
        payload: payload('insert_content', { afterBlockIndex: 1, html: '<p>X</p>' }),
      }
      receive(message)
      receive({ ...message, requestId: 'ipc2', command: 'cancel_writing' })
      receive({ ...message, requestId: 'ipc3', targetPath: 'd:/other.docx' })
      await vi.waitFor(() => expect(replies).toHaveLength(3))
      expect(replies).toContainEqual({ requestId: 'ipc1', ok: false, error: 'CANCELED' })
      expect(replies).toContainEqual({ requestId: 'ipc3', ok: false, error: '__path_mismatch__' })
      expect(doc.editor.state.doc).toBe(before)
      expect(deps.saveDraft).not.toHaveBeenCalled()
    } finally {
      stop()
      window.desktop = original
    }
  }))

it('announces only the loaded grant, then renews it after a same-path save', () =>
  fixture(async ({ deps, payload, doc, ctx }) => {
    const actions = await import('../../../../src/renderer/src/components/word/file-actions')
    const { installMcpBridge } = await import(
      '../../../../src/renderer/src/components/word/mcp-bridge'
    )
    const original = window.desktop
    let receive,
      grant = 'first'
    const replies = [],
      ready = []
    window.desktop = {
      onMcpCommand(cb) {
        receive = cb
        return () => {}
      },
      reportMcpResult(r) {
        replies.push(r)
      },
      signalMcpReady(r) {
        ready.push(r)
      },
    }
    vi.spyOn(actions, 'getWritingGrant').mockImplementation(() => grant)
    vi.spyOn(actions, 'canLeaveWriting').mockReturnValue(true)
    vi.spyOn(actions, 'getWritingRef').mockImplementation(() => ({
      sessionId: 'session',
      diskHash: ctx.doc.hash,
    }))
    const save = deps.saveDraft.getMockImplementation()
    deps.saveDraft.mockImplementation(async (expected) => {
      const hash = await save(expected)
      grant = 'next'
      return hash
    })
    document.body.appendChild(doc.editor.view.dom)
    ctx.writingReadOnly = true
    const stop = installMcpBridge(deps)
    try {
      const path = 'd:/draft.docx'
      expect(ready).toEqual([{ path }])
      ctx.writingReadOnly = false
      await vi.waitFor(() => expect(ready).toHaveLength(2))
      expect(ready[1]).toEqual({ path, draftGrant: 'first' })
      receive({
        command: 'native_draft',
        targetPath: path,
        requestId: 'ipc1',
        payload: payload('insert_content', { afterBlockIndex: 1, html: '<p>X</p>' }),
      })
      await vi.waitFor(() => expect(replies).toHaveLength(1))
      expect(replies[0].ok).toBe(true)
      expect(ready.at(-1)).toEqual({ path, draftGrant: 'next' })
      expect(deps.saveDraft).toHaveBeenCalledOnce()
    } finally {
      stop()
      vi.restoreAllMocks()
      window.desktop = original
    }
  }))

it('reads 97 blocks of effective draft formatting with no manuscript, style names, IDs or writes', () =>
  fixture(async ({ doc, call, deps }) => {
    fillFromHtml(doc, '<h1>PrivateTitle</h1>' + '<p><strong>PrivateText</strong></p>'.repeat(96))
    const { state, view } = doc.editor
    const last = state.doc.lastChild
    view.dispatch(
      state.tr.setNodeMarkup(state.doc.content.size - last.nodeSize, undefined, {
        ...last.attrs,
        align: 'center',
      }),
    )
    const args = {
      startBlockIndex: 0,
      endBlockIndex: 96,
      includeFormatting: true,
      fields: ['font', 'paragraph'],
    }
    const before = doc.editor.state.doc
    const reply = await call('read_blocks', args)
    expect(reply.mutated).toBe(false)
    expect(reply.output).not.toMatch(
      /Private|styleId|text"|sessionId|requestId|xml|objectId|styleChain/i,
    )
    expect(Buffer.byteLength(reply.output)).toBeLessThanOrEqual(128 * 1024)
    const { formatting, structure } = JSON.parse(reply.output)
    expect(formatting.rows).toHaveLength(97)
    expect(formatting.rows[96]).toMatchObject({
      blockIndex: 96,
      font: { bold: true },
      paragraph: { align: 'center' },
    })
    expect(formatting.nextOffset).toBeNull()
    expect(structure).toHaveLength(97)
    const page = JSON.parse((await call('read_blocks', { ...args, offset: 90, limit: 2 })).output)
    expect(page.formatting.rows.map((r) => r.blockIndex)).toEqual([90, 91])
    expect(page.formatting.nextOffset).toBe(92)
    expect(page.structure).toEqual([
      [90, 'P'],
      [91, 'P'],
    ])
    await expect(call('read_blocks', { ...args, fields: ['text'] })).rejects.toThrow()
    expect(doc.editor.state.doc).toBe(before)
    expect(deps.saveDraft).not.toHaveBeenCalled()
  }))

it('rejects forged draft formatting, out-of-range pages and free-form font names', async () => {
  const { parseDraftFormatting } = await import('../../../../src/shared/nativeDraftFormat')
  const parse = (row, other = {}) =>
    parseDraftFormatting(
      { rows: [{ blockIndex: 0, ...row }], offset: 0, nextOffset: null, ...other },
      97,
    )
  expect(parse({ font: { eastAsia: '宋体', fontSizePt: 12 } }).rows[0].font.fontSizePt).toBe(12)
  for (const row of [
    { text: 'PrivateText' },
    { font: { eastAsia: 'PrivateText' } },
    { font: { color: 'PrivateText' } },
    { paragraph: { styleId: 'abc' } },
    { image: { altText: 'abc' } },
    { table: { rows: 'bad' } },
    { blockIndex: 97 },
  ]) {
    expect(() => parse(row)).toThrow()
  }
  expect(() => parse({}, { nextOffset: 5 })).toThrow()
  expect(() => parse({}, { id: 'PrivateText' })).toThrow()
})
