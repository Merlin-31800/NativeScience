import {
  collectStoryRevisions,
  planBodyRevisions,
} from '../../src/renderer/src/components/word/editor/revisions'
import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { undoDepth } from '@tiptap/pm/history'
import {
  openDocument,
  closeDocument,
  saveDocument,
} from '../../src/main/docx/headless/headlessDocument'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { setDesktopCapabilities } from '../../src/main/agent/runtime/desktopCapabilities'
import { wordTools, closeHeadlessSessions } from '../../src/main/agent/tools/wordTools'
import { createDocxWriteDocumentTool } from '../../src/main/agent/tools/wordCloudTools'
import { installMcpBridge } from '../../src/renderer/src/components/word/mcp-bridge'
import { normalizeKeyPath } from '../../src/shared/paths'
import { listRevisionEntries } from '../../src/renderer/src/components/word/ai/revision-ops'
import * as W from '../../src/renderer/src/components/word/ai/writing'
import type { ChangeRequest, DocRef } from '@shared/docxWriting'

const root = join(process.env.DW_TOOLS_DIR!, 'qa', 'shared')
const clean: Array<() => void> = []
afterEach(() => {
  clean
    .splice(0)
    .reverse()
    .forEach((f) => f())
  setDesktopCapabilities()
  closeHeadlessSessions()
})
const id = () => crypto.randomUUID()
const gold = JSON.parse(readFileSync(join(root, '../golden.json'), 'utf8')).edits
const replacement = gold.repeat.parts[0].replace
async function setup(name = 'repeat') {
  const filePath = join(root, name + '.docx')
  const doc = await openDocument(readFileSync(filePath))
  const editor = doc.editor
  clean.push(() => closeDocument(doc))
  let rev = 1
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) rev++
  })
  const ref = (): DocRef => ({
    docId: 'A',
    workspaceId: 'W',
    sessionId: 's',
    generation: 1,
    revision: rev,
    sideRevision: 0,
    diskHash: 'a'.repeat(64),
  })
  const c: W.WritingContext = {
    ref: ref(),
    grantId: 'g',
    dirty: true,
    trackChanges: false,
    locked: false,
    readOnly: false,
    loading: false,
    verify: async () => true,
    storyRevisions: () => collectStoryRevisions(editor.state.doc, doc.parsed),
    applyRevisionBatch(batch, action, expected, turnId) {
      if (batch.stories.length || expected.revision !== rev) return 0
      const tr = planBodyRevisions(editor, batch.body, action)
      if (!tr.docChanged) return 0
      editor.view.dispatch(tr.setMeta('writingTurnId', turnId))
      return batch.body.length
    },
    model: 'offline',
    recipient: 'test',
  }
  clean.push(W.bindWriting(editor, () => ({ ...c, ref: c.ref ? { ...c.ref, revision: rev } : null })))
  function choose(from = 19, to = 31) {
    editor.commands.setTextSelection({ from: to, to: from })
    return W.captureAnchor(editor, ref())!
  }
  const base = () => ({ requestId: id(), grantId: 'g', ref: ref() })
  function req(
    anchor = choose(),
    args: Record<string, unknown> = { html: replacement },
    mode: ChangeRequest['mode'] = 'execute',
    command = 'replace_selection',
    runId?: string,
  ) {
    const i: ChangeRequest = {
      ...base(),
      mode,
      command,
      args,
      target: { kind: 'anchor', anchor },
      runId,
    }
    i.sendGrantId = W.authorizeWriting(editor, i)
    return i
  }
  const history = (action: 'undo' | 'redo' | 'rollback' | 'undoRollback', replyId?: string) =>
    W.history(editor, { ...base(), action, replyId })
  const decide = (proposalId: string, decision: 'accept' | 'reject') =>
    W.decide(editor, {
      ...base(),
      proposalId,
      decision,
      gestureId: W.writingGesture(editor, proposalId),
    })
  const registry = new ToolRegistry()
  wordTools.forEach((t) => registry.registerTool(t))
  const provider = vi.fn()
  registry.registerTool(
    createDocxWriteDocumentTool({
      getProvider: provider,
      openSession: vi.fn(),
      writeGenerated: vi.fn(),
    }),
  )
  let handler: any, report: any
  const calls: string[] = []
  ;(window as any).desktop = {
    onMcpCommand(fn: any) {
      handler = fn
      return () => {}
    },
    reportMcpResult(r: any) {
      report(r)
    },
  }
  clean.push(installMcpBridge({ getCtx: () => ({ doc: { filePath }, editor }) as any }))
  setDesktopCapabilities({
    isDocsEditorReady: () => true,
    runDocsCommandForPath(command: string, path: string, payload: any) {
      calls.push(command)
      return new Promise((resolve, reject) => {
        report = (r: any) => (r.ok ? resolve(r.result) : reject(new Error(r.error)))
        handler({ requestId: id(), targetPath: normalizeKeyPath(path), command, payload })
      })
    },
  } as any)
  const invoke = (i: ChangeRequest, args = i.args) =>
    registry.executeTool(
      'docx_' + i.command,
      { filePath, ...args },
      { workspaceRoot: root, sessionId: 's', toolCallId: i.requestId },
    )
  return { editor, c, choose, base, req, history, decide, invoke, calls, provider, doc }
}
it('real registered tool and live bridge target only the frozen second occurrence and undo once', async () => {
  const { editor, req, invoke, calls, history } = await setup()
  const before = editor.getJSON(),
    depth = undoDepth(editor.state)
  const i = req()
  expect(i.target.kind === 'anchor' && i.target.anchor.direction).toBe('backward')
  editor.commands.setTextSelection({ from: 4, to: 16 })
  const [a, b] = await Promise.all([invoke(i), invoke(i)])
  expect(a.error).toBeUndefined()
  expect(a.output).toBe('applied')
  expect(b).toEqual(a)
  expect(calls).toEqual(['replace_selection'])
  expect(editor.state.doc.textContent).toBe(gold.repeat.after[0][0])
  expect(undoDepth(editor.state)).toBe(depth + 1)
  expect((await invoke(i, { html: 'other' })).error).toBe('IDEMPOTENCY_MISMATCH')
  await history('undo')
  expect(editor.getJSON()).toEqual(before)
  await history('redo')
  expect(editor.state.doc.textContent).toBe(gold.repeat.after[0][0])
})
it('candidate rejection, unit guard and duplicate acceptance', async () => {
  const { editor, req, decide } = await setup()
  const before = editor.state.doc,
    depth = undoDepth(editor.state)
  const suggest = async (html: string) => W.change(editor, req(undefined, { html }, 'suggest'))
  const p = await suggest(replacement)
  expect(p.status).toBe('proposed')
  expect((await decide(p.proposalId!, 'reject')).status).toBe('rejected')
  expect((await decide(p.proposalId!, 'accept')).status).toBe('failed')
  const risk = await suggest('耗时 25 s。')
  expect(risk.warnings.length).toBeGreaterThan(0)
  expect((await decide(risk.proposalId!, 'accept')).status).toBe('failed')
  expect(editor.state.doc).toBe(before)
  expect(undoDepth(editor.state)).toBe(depth)
  const ok = await suggest(replacement)
  expect((await decide(ok.proposalId!, 'accept')).status).toBe('applied')
  expect((await decide(ok.proposalId!, 'accept')).status).toBe('failed')
  expect(undoDepth(editor.state)).toBe(depth + 1)
})
it('cross-paragraph requires explicit command, preserves two bold runs, undo restores all marks', async () => {
  const { editor, choose, req, invoke, history } = await setup('cross')
  const before = editor.getJSON()
  const depth = undoDepth(editor.state)
  const a = choose(4, editor.state.doc.child(0).nodeSize + 7)
  const html = gold.cross.parts.map((p: any) => '<p>' + p.replace + '</p>').join('')
  expect((await invoke(req(a, { html }))).isError).toBe(true)
  expect(editor.getJSON()).toEqual(before)
  expect(undoDepth(editor.state)).toBe(depth)
  const i = req(a, { html, startBlockIndex: 0, endBlockIndex: 1 }, 'execute', 'replace_blocks')
  expect((await invoke(i)).error).toBeUndefined()
  const actual = editor
    .getJSON()
    .content!.map((p) =>
      p.content!.map((n) => (n.marks?.some((m) => m.type === 'bold') ? { b: n.text } : n.text)),
    )
  expect(actual).toEqual(gold.cross.after)
  await history('undo')
  expect(editor.getJSON()).toEqual(before)
})
it('review tracks both marks, rejection is separate and undoable', async () => {
  const { editor, req, c, base, history, doc } = await setup()
  c.trackChanges = true
  const original = editor.getJSON()
  expect((await W.change(editor, req())).status).toBe('applied')
  const tracked = editor.getJSON()
  const entries = listRevisionEntries(editor.state.doc)
  expect(entries.map((e) => e.type)).toEqual(['deletion', 'insertion'])
  expect(entries.every((e) => e.author === 'Nexus Agent')).toBe(true)
  const zip = await saveDocument(doc)
  const reopened = await openDocument(zip)
  try {
    expect(listRevisionEntries(reopened.editor.state.doc)).toHaveLength(2)
  } finally {
    closeDocument(reopened)
  }
  c.locked = true
  const reject = () => W.review(editor, { ...base(), action: 'reject', selector: { all: true } })
  expect((await reject()).code).toBe('PROTECTED')
  c.locked = false
  expect((await reject()).status).toBe('applied')
  expect(editor.getJSON()).toEqual(original)
  await history('undo')
  expect(editor.getJSON()).toEqual(tracked)
})
it('two edits in one turn, a later reply, rollback and undoRollback', async () => {
  const { editor, req, choose, history } = await setup()
  const original = editor.getJSON()
  for (const [from, to, html, runId] of [
    [19, 31, replacement, 'one'],
    [4, 16, replacement, 'one'],
    [1, 3, '丙组', 'two'],
  ] as const) {
    expect(
      (await W.change(editor, req(choose(from, to), { html }, 'execute', 'replace_selection', runId)))
        .status,
    ).toBe('applied')
  }
  const after = editor.getJSON()
  expect((await history('rollback', 'one')).status).toBe('applied')
  expect(W.rolledBackReplies(editor)).toEqual(['one', 'two'])
  expect(editor.getJSON()).toEqual(original)
  await history('undoRollback')
  expect(editor.getJSON()).toEqual(after)
})
it('no authority, stale, read only, dry run, malformed, no anchor and writer bypass all fail closed', async () => {
  const { editor, req, invoke, c, calls, provider } = await setup()
  const before = editor.state.doc,
    depth = undoDepth(editor.state)
  const send = vi.fn(async () => replacement)
  c.generate = send
  const i = req(undefined, { instruction: 'shorten' })
  expect((await W.change(editor, { ...i, sendGrantId: undefined })).status).toBe('failed')
  expect((await W.change(editor, req(undefined, { instruction: 'shorten' }, 'dryRun'))).status).toBe(
    'planned',
  )
  expect((await W.change(editor, req(undefined, {}, 'dryRun', 'unknown'))).status).toBe('failed')
  expect((await W.change(editor, req(undefined, { html: '<table>unsafe</table>' }))).status).toBe(
    'failed',
  )
  const ops = [{ op: 'setFont', bold: true, target: { scope: 'selection' } }]
  expect((await invoke(req(undefined, { ops, dryRun: true }, 'dryRun', 'apply_ops'))).output).toBe(
    'planned',
  )
  expect((await invoke(req(undefined, { plan: 'write' }, 'execute', 'write_document'))).error).toBe(
    'NO_ANCHOR',
  )
  expect((await invoke({ ...i, requestId: id() })).isError).toBe(true)
  const locked = req()
  c.readOnly = true
  expect((await W.change(editor, locked)).status).toBe('failed')
  c.readOnly = false
  const stale = req()
  c.ref!.generation++
  expect((await W.change(editor, stale)).status).toBe('failed')
  expect(send).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()
  expect(editor.state.doc).toBe(before)
  expect(undoDepth(editor.state)).toBe(depth)
  expect(calls).toEqual(['apply_ops', 'replace_selection'])
})
it.each(['cancel', 'edit', 'external'])(
  'late reply %s preserves current state and passes only selected text',
  async (reason) => {
    const { editor, req, c } = await setup()
    let release!: (s: string) => void
    let start!: () => void
    const started = new Promise<void>((ok) => {
      start = ok
    })
    const send = vi.fn(
      () =>
        new Promise<string>((ok) => {
          release = ok
          start()
        }),
    )
    c.generate = send
    const i = req(undefined, { instruction: 'shorten' })
    const result = W.change(editor, i)
    await started
    expect(send).toHaveBeenCalledWith({
      requestId: i.requestId,
      grantId: 'g',
      ref: i.ref,
      mode: i.mode,
      command: i.command,
      model: 'offline',
      recipient: 'test',
      instruction: 'shorten',
      text: gold.repeat.parts[0].selected,
      signal: expect.anything(),
    })
    if (reason === 'cancel') W.cancelWriting(editor, i.requestId)
    if (reason === 'edit')
      editor.view.dispatch(editor.state.tr.addMark(19, 31, editor.schema.marks.bold.create()))
    if (reason === 'external') c.verify = async () => false
    const before = editor.state.doc
    release(replacement)
    expect((await result).status).toBe('failed')
    expect(editor.state.doc).toBe(before)
  },
)

it('AI-25 accepts concurrent replay only once, rejects different intent and gesture reuse', async () => {
  const { editor, req, base } = await setup()
  const depth = undoDepth(editor.state)
  const plan = await W.change(editor, req(undefined, { html: replacement }, 'suggest'))
  const proposalId = plan.proposalId!
  const accept = {
    ...base(),
    proposalId,
    decision: 'accept' as const,
    gestureId: W.writingGesture(editor, proposalId),
  }
  const [first, duplicate, other] = await Promise.all([
    W.decide(editor, accept),
    W.decide(editor, accept),
    W.decide(editor, { ...accept, requestId: id() }),
  ])
  expect(duplicate).toEqual(first)
  expect([first, other].filter((x) => x.changed)).toHaveLength(1)
  expect(undoDepth(editor.state)).toBe(depth + 1)
  expect((await W.decide(editor, { ...accept, decision: 'reject' })).code).toBe('IDEMPOTENCY_MISMATCH')
})
it.each(['grant', 'doc', 'generation', 'recipient', 'session', 'anchor', 'locked'])(
  'AI-24 rechecks %s with the actual response in flight',
  async (reason) => {
    const { editor, req, c } = await setup()
    const original = editor.state.doc
    c.generate = async () => {
      if (reason === 'grant') c.grantId = null
      if (reason === 'doc') c.ref!.docId = 'another'
      if (reason === 'generation') c.ref!.generation++
      if (reason === 'recipient') c.recipient = 'other'
      if (reason === 'session') c.ref!.sessionId = null
      if (reason === 'locked') c.readOnly = true
      return replacement
    }
    const i = req(undefined, { instruction: 'shorten' })
    if (reason === 'anchor' && i.target.kind === 'anchor') i.target.anchor.from = 4
    expect((await W.change(editor, i)).status).toBe('failed')
    expect(editor.state.doc).toBe(original)
  },
)
it('AI-26 warns and blocks direct number or unit mutation, forged request ids do not authorize', async () => {
  const { editor, req } = await setup()
  const before = editor.state.doc
  for (const html of ['耗时 25 s。', '耗时 24 s。', '耗时 25 ms。']) {
    const out = await W.change(editor, req(undefined, { html }))
    expect(out.status).toBe('failed')
    expect(out.warnings).toContain('NUMBER_UNIT_OR_CITATION')
  }
  const i = req()
  expect((await W.change(editor, { ...i, requestId: id() })).code).toBe('GRANT_DENIED')
  expect(editor.state.doc).toBe(before)
})
it('R8-20 live edit requires document scope, updates exact native point and undoes', async () => {
  const { editor, base, history, invoke } = await setup('rate')
  const before = editor.getJSON()
  let blockIndex = -1
  editor.state.doc.forEach((n, _pos, index) => {
    if (n.attrs.chartDisplay) blockIndex = index
  })
  const args = { blockIndex, series: [{ index: 0, values: [1.9, null] }] }
  const i: ChangeRequest = {
    ...base(),
    target: { kind: 'document' },
    args,
    command: 'edit_chart',
    mode: 'execute',
  }
  expect((await invoke(i)).isError).toBe(true)
  i.requestId = id()
  i.sendGrantId = W.authorizeWriting(editor, i)
  expect((await invoke(i)).output).toBe('applied')
  expect(editor.state.doc.child(blockIndex).attrs.chartDisplay.series[0].values).toEqual([1.9, 2.4])
  await history('undo')
  expect(editor.getJSON()).toEqual(before)
})
it.each([
  [-1, true, 0],
  [0, true, 1],
  [0, false, 1],
  [undefined, true, 0],
] as const)('R8-33 explicit writer after=%s replace=%s', async (after, replace, pos) => {
  const { editor, base, invoke, c, history, provider } = await setup()
  const before = editor.getJSON()
  c.generate = vi.fn(async () => '<p>New</p>')
  const args = {
    plan: 'append',
    replaceDocument: replace,
    ...(after === undefined ? {} : { afterBlockIndex: after }),
  }
  const i: ChangeRequest = {
    ...base(),
    target: { kind: 'document' },
    args,
    command: 'write_document',
    mode: 'execute',
  }
  i.sendGrantId = W.authorizeWriting(editor, i)
  const r = await invoke(i)
  expect(r.error).toBeUndefined()
  expect(editor.state.doc.childCount).toBe(after === undefined ? 1 : 2)
  expect(editor.state.doc.child(pos).textContent).toBe('New')
  if (after !== undefined)
    expect(editor.state.doc.child(1 - pos).textContent).toBe(gold.repeat.before[0][0])
  expect(c.generate).toHaveBeenCalledWith(expect.objectContaining({ instruction: 'append', text: '' }))
  expect(provider).not.toHaveBeenCalled()
  await history('undo')
  expect(editor.getJSON()).toEqual(before)
})
it('AI-22/R8-33 rejects invalid position plus true, missing authorization and unresolved owner before generation', async () => {
  const { editor, base, c, invoke, calls } = await setup()
  const before = editor.state.doc
  c.generate = vi.fn(async () => '<p>New</p>')
  for (const args of [
    { plan: 'write' },
    { plan: 'write', afterBlockIndex: 2, replaceDocument: true },
    { plan: 'write', afterBlockIndex: -2, replaceDocument: true },
    { plan: 'write', replaceDocument: true },
  ]) {
    const i: ChangeRequest = {
      ...base(),
      target: { kind: 'document' },
      args,
      command: 'write_document',
      mode: 'execute',
    }
    if (args.afterBlockIndex !== undefined || !args.replaceDocument)
      i.sendGrantId = W.authorizeWriting(editor, i)
    expect((await invoke(i)).isError).toBe(true)
  }
  setDesktopCapabilities({ isDocsEditorReady: () => false } as any)
  expect(
    (
      await invoke({
        ...base(),
        target: { kind: 'document' },
        args: { plan: 'write', replaceDocument: true },
        command: 'write_document',
        mode: 'execute',
      })
    ).error,
  ).toBe('NO_ANCHOR')
  expect(calls).not.toContain('storage.begin')
  expect(c.generate).not.toHaveBeenCalled()
  expect(editor.state.doc).toBe(before)
})
it.each(['accept', 'reject'] as const)(
  'AI-12/13 partial writer %s: no landing until decision',
  async (decision) => {
    const { editor, base, c, decide } = await setup()
    c.generate = W.generateWriting
    const before = editor.state.doc
    const i: ChangeRequest = {
      ...base(),
      target: { kind: 'document' },
      args: { instruction: 'append', afterBlockIndex: 0 },
      command: 'write_document',
      mode: 'execute',
    }
    const request = { requestId: i.requestId, grantId: i.grantId, ref: i.ref }
    const authorize = vi.fn(async () => ({ requestId: i.requestId, ok: true, sendGrantId: 'host' }))
    const generate = vi.fn(async () => ({
      requestId: i.requestId,
      ok: true,
      text: '<p>A</p><p>B</p><p>incomplete',
      truncated: true,
    }))
    ;(window.desktop as any).docxWriting = {
      authorize,
      generate,
      cancel: vi.fn(async () => ({ ok: true })),
    }
    i.sendGrantId = W.authorizeWriting(editor, i)
    const out = await W.change(editor, i)
    expect(out.status).toBe('proposed')
    expect(out.truncated).toBe(true)
    expect(editor.state.doc).toBe(before)
    const payload = {
      ...request,
      mode: i.mode,
      command: i.command,
      model: 'offline',
      recipient: 'test',
      instruction: 'append',
      text: '',
    }
    expect(authorize).toHaveBeenCalledWith(payload)
    expect(generate).toHaveBeenCalledWith({ ...payload, sendGrantId: 'host' })
    const done = await decide(out.proposalId!, decision)
    if (decision === 'reject') {
      expect(done.status).toBe('rejected')
      expect(editor.state.doc).toBe(before)
    } else {
      expect(done.truncated).toBe(true)
      expect(editor.state.doc.childCount).toBe(3)
      expect(editor.state.doc.textContent).toBe(before.textContent + 'AB')
    }
  },
)
it.each(['authorize', 'generate', 'change-doc', 'wrong-id'] as const)(
  'SI cancels or denies %s with no late edit',
  async (step) => {
    const { editor, req, c } = await setup()
    c.generate = W.generateWriting
    const before = editor.state.doc
    const i = req(undefined, { instruction: 'shorten' })
    const cancel = vi.fn(async () => ({ ok: true }))
    const authorize = vi.fn(async () => {
      if (step === 'authorize') W.cancelWriting(editor, i.requestId)
      if (step === 'change-doc') c.ref!.generation++
      return { requestId: step === 'wrong-id' ? id() : i.requestId, ok: true, sendGrantId: 'host' }
    })
    const generate = vi.fn(async () => {
      W.cancelWriting(editor, i.requestId)
      return { requestId: i.requestId, ok: true, text: replacement }
    })
    ;(window.desktop as any).docxWriting = { authorize, generate, cancel }
    expect((await W.change(editor, i)).status).toBe('failed')
    expect(cancel).toHaveBeenCalledWith({ requestId: i.requestId, grantId: i.grantId, ref: i.ref })
    expect(generate).toHaveBeenCalledTimes(step === 'generate' ? 1 : 0)
    expect(editor.state.doc).toBe(before)
  },
)

it('AI-22 empty single paragraph: only a local document grant can replace without a position', async () => {
  const { editor, c, base, invoke } = await setup()
  editor.commands.setContent({ type: 'doc', content: [{ type: 'docParagraph' }] })
  const before = editor.state.doc
  expect(before.childCount).toBe(1)
  expect(before.child(0).content.size).toBe(0)
  c.generate = vi.fn(async () => '<p>First</p>')
  const i: ChangeRequest = {
    ...base(),
    mode: 'execute',
    command: 'write_document',
    target: { kind: 'document' },
    args: { plan: 'write' },
  }
  expect((await invoke(i)).error).toBe('NO_ANCHOR')
  expect(editor.state.doc).toBe(before)
  expect(c.generate).not.toHaveBeenCalled()
  i.requestId = id()
  i.sendGrantId = W.authorizeWriting(editor, i)
  expect((await W.change(editor, i)).status).toBe('applied')
  expect(editor.state.doc.textContent).toBe('First')
  expect(c.generate).toHaveBeenCalledWith(expect.objectContaining({ text: '' }))
})
it('AI-24 refuses a hidden run, expired grant and expired queued request before generation', async () => {
  const { editor, c, base, choose } = await setup()
  const hidden = editor.schema.marks.docTextStyle.create({ vanish: true })
  editor.view.dispatch(editor.state.tr.addMark(21, 22, hidden))
  expect(choose()).toBeNull()
  const args = { plan: 'append', afterBlockIndex: 0 }
  const i: ChangeRequest = {
    ...base(),
    mode: 'execute',
    command: 'write_document',
    target: { kind: 'document' },
    args,
  }
  c.generate = vi.fn(async () => '<p>New</p>')
  const before = editor.state.doc
  i.sendGrantId = W.authorizeWriting(editor, i)
  await expect(
    W.runWritingCommand(
      editor,
      i.command,
      { sessionId: 's', requestId: i.requestId, args },
      Date.now() - 1,
    ),
  ).rejects.toThrow('CANCELED')
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 130000)
  try {
    expect((await W.change(editor, i)).code).toBe('GRANT_DENIED')
  } finally {
    now.mockRestore()
  }
  expect(c.generate).not.toHaveBeenCalled()
  expect(editor.state.doc).toBe(before)
})
it('R8-33 registered writer cannot smuggle context, a local HTML override, or a dry run', async () => {
  const { editor, c, base, calls, invoke } = await setup()
  const before = editor.state.doc
  c.generate = vi.fn(async () => '<p>New</p>')
  for (const extra of [{ context: 'unapproved' }, { html: '<p>Override</p>' }, { dryRun: true }]) {
    const i: ChangeRequest = {
      ...base(),
      mode: 'execute',
      command: 'write_document',
      target: { kind: 'document' },
      args: { plan: 'append', afterBlockIndex: 0, ...extra },
    }
    i.sendGrantId = W.authorizeWriting(editor, i)
    expect((await invoke(i)).error).toBe('INVALID_INPUT')
  }
  expect(c.generate).not.toHaveBeenCalled()
  expect(calls).toEqual([])
  expect(editor.state.doc).toBe(before)
})

it('AI-24 locks an already staged writer proposal even under forced tracking', async () => {
  const { editor, base, c, decide } = await setup()
  const before = editor.state.doc
  c.trackChanges = true
  const i: ChangeRequest = {
    ...base(),
    mode: 'suggest',
    command: 'write_document',
    target: { kind: 'document' },
    args: { html: '<p>New</p>', afterBlockIndex: 0 },
  }
  i.sendGrantId = W.authorizeWriting(editor, i)
  const staged = await W.change(editor, i)
  expect(staged.status).toBe('proposed')
  c.locked = true
  expect((await decide(staged.proposalId!, 'accept')).status).toBe('failed')
  expect(editor.state.doc).toBe(before)
})
