// R8-05, offline. Only the IPC transport, user gesture and model output are supplied here.
import { it, expect } from 'vitest'
import { randomUUID as id, createHash } from 'node:crypto'
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DOMParser } from '@xmldom/xmldom'
import JSZip from 'jszip'
import { undoDepth } from '@tiptap/pm/history'
import { DocxStorage } from '../../../../src/main/docx/storage'
import {
  blankDocument,
  fillFromHtml,
  openDocument,
  saveDocument,
  closeDocument,
} from '../../../../src/main/docx/headless/headlessDocument'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { normalizeKeyPath } from '../../../../src/shared/paths'
import { installMcpBridge } from '../../../../src/renderer/src/components/word/mcp-bridge'
import * as W from '../../../../src/renderer/src/components/word/ai/writing'

const sha = (b) => createHash('sha256').update(b).digest('hex')
const sentence = '样本需要复核。'
const replacement = '样本仍需再次复核。'
const args = { html: replacement }
const expected = [sentence + replacement, '保留尾段。']
const second = { from: 1 + sentence.length, to: 1 + sentence.length * 2 }

async function inspect(bytes) {
  const z = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = await z.file('word/document.xml').async('string')
  const dom = new DOMParser().parseFromString(xml, 'application/xml')
  const all = (n, tag) => Array.from(n.getElementsByTagName('w:' + tag))
  const paras = all(dom, 'p')
  expect(
    paras.map((p) =>
      all(p, 't')
        .map((n) => n.textContent)
        .join(''),
    ),
  ).toEqual(expected)
  const runs = all(paras[0], 'r')
  expect(
    runs.map((r) =>
      all(r, 't')
        .map((n) => n.textContent)
        .join(''),
    ),
  ).toEqual([sentence, replacement])
  expect(all(runs[0], 'b')).toHaveLength(0)
  expect(all(runs[1], 'b')).toHaveLength(1)
}

it('freezes the second sentence, rejects cross-block and stale requests, accepts once and saves', async () => {
  const root = process.env.DW_REPLACE_DIR
  const filePath = join(root, 'active.docx')
  const seed = await blankDocument()
  try {
    fillFromHtml(seed, '<p>' + sentence + '<b>' + sentence + '</b></p><p>' + expected[1] + '</p>')
    writeFileSync(filePath, await saveDocument(seed), { flag: 'wx' })
  } finally {
    closeDocument(seed)
  }
  const initial = readFileSync(filePath)
  writeFileSync(join(root, 'source.docx'), initial, { flag: 'wx' })
  const mtime = statSync(filePath, { bigint: true }).mtimeNs
  const writes = [],
    validations = [],
    calls = [],
    generations = []
  const storage = new DocxStorage({
    library: root,
    recovery: root,
    scope: () => ({ workspaceId: 'w', root }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: (p, source) => writes.push([p, source]),
  })
  const live = await storage.open(1, {
    mode: 'path',
    workspaceId: 'w',
    sessionId: 's',
    path: filePath,
    requestId: id(),
  })
  expect(live.ok, live.code).toBe(true)
  const { grantId } = live
  let revision = live.ref.revision
  const ref = () => ({ ...live.ref, revision })
  const base = () => ({ requestId: id(), grantId, ref: ref() })
  expect((await storage.activate(1, { ...base(), action: 'activate' })).ok).toBe(true)
  const doc = await openDocument(new Uint8Array(live.data))
  const { editor } = doc
  const before = editor.state.doc
  const depth = undoDepth(editor.state)
  const untouched = () => {
    expect(editor.state.doc).toBe(before)
    expect(undoDepth(editor.state)).toBe(depth)
    expect(readFileSync(filePath)).toEqual(initial)
    expect(statSync(filePath, { bigint: true }).mtimeNs).toBe(mtime)
    expect(writes).toEqual([])
  }
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) revision++
  })
  const unbind = W.bindWriting(editor, () => ({
    grantId,
    ref: ref(),
    readOnly: live.readOnly,
    locked: false,
    trackChanges: false,
    dirty: revision !== live.ref.revision,
    loading: false,
    model: 'offline',
    recipient: 'fixture',
    async generate({ command, instruction, text, requestId }) {
      generations.push({ command, instruction, text, requestId })
      return replacement
    },
  }))
  const registry = new ToolRegistry()
  wordTools.forEach((t) => registry.registerTool(t))
  let handler, report
  const previous = window.desktop
  window.desktop = {
    docxWriting: {
      async activate(q) {
        const result = await storage.activate(1, q)
        validations.push([q.requestId, q.action, result.ok])
        return result
      },
    },
    onMcpCommand(fn) {
      handler = fn
      return () => {}
    },
    reportMcpResult(r) {
      report(r)
    },
  }
  const stop = installMcpBridge({ getCtx: () => ({ doc: { filePath }, editor }) })
  setDesktopCapabilities({
    isDocsEditorReady: () => true,
    runDocsCommandForPath(command, path, payload) {
      calls.push({ command, payload })
      return new Promise((resolve, reject) => {
        report = (r) => (r.ok ? resolve(r.result) : reject(new Error(r.error)))
        handler({ requestId: id(), targetPath: normalizeKeyPath(path), command, payload })
      })
    },
  })
  const pick = ({ from, to }) => {
    editor.commands.setTextSelection({ from: to, to: from })
    const anchor = W.captureAnchor(editor, ref())
    expect(anchor).toMatchObject({ direction: 'backward', from, to })
    return anchor
  }
  const request = (mode, anchor = pick(second)) => {
    const i = {
      ...base(),
      command: 'replace_selection',
      mode,
      target: { kind: 'anchor', anchor },
      args: mode === 'suggest' ? { instruction: '改写选中的句子' } : args,
    }
    return { ...i, sendGrantId: W.authorizeWriting(editor, i) }
  }
  const invoke = (i, input = i.args) =>
    registry.executeTool(
      'docx_replace_selection',
      { filePath, ...input },
      {
        workspaceRoot: root,
        sessionId: 's',
        toolCallId: i.requestId,
      },
    )
  const decide = (proposalId, decision) =>
    W.decide(editor, {
      ...base(),
      proposalId,
      decision,
      gestureId: W.writingGesture(editor, proposalId),
    })
  const receipts = {}
  const times = {}
  async function time(label, fn) {
    const start = performance.now()
    const result = await fn()
    times[label] = performance.now() - start
    receipts[label] = result.output ?? result.error ?? result.status
    return result
  }
  try {
    const cross = { from: second.from, to: before.firstChild.nodeSize + 3 }
    const bad = request('execute', pick(cross))
    expect(bad.sendGrantId).toBe('')
    expect((await time('cross', () => invoke(bad))).error).toBe('GRANT_DENIED')
    const mismatch = request('execute')
    expect((await time('mismatch', () => invoke(mismatch, { html: '越权' }))).error).toBe(
      'GRANT_DENIED',
    )
    untouched()
    const preview = await time('preview', () => W.change(editor, request('dryRun')))
    expect(preview.status).toBe('planned')
    expect(JSON.parse(preview.diff)).toMatchObject([{ before: sentence, after: replacement }])
    const reject = await W.change(editor, request('suggest'))
    expect(reject.status).toBe('proposed')
    expect((await time('reject', () => decide(reject.proposalId, 'reject'))).status).toBe(
      'rejected',
    )
    expect((await decide(reject.proposalId, 'accept')).status).toBe('failed')
    untouched()
    const proposed = await time('previewCandidate', () => W.change(editor, request('suggest')))
    expect(proposed.status).toBe('proposed')
    expect(proposed.warnings).toEqual([])
    expect(generations).toHaveLength(2)
    expect(generations.every((g) => g.command === 'replace_selection' && g.text === sentence)).toBe(
      true,
    )
    untouched()
    const first = { from: 1, to: second.from }
    pick(first)
    const checkChanged = () => {
      const { doc, selection } = editor.state
      expect(doc.firstChild.textContent).toBe(expected[0])
      expect(doc.firstChild.attrs.aiChanged).toBe(true)
      expect(doc.child(1).eq(before.child(1))).toBe(true)
      expect(doc.firstChild.firstChild.eq(before.firstChild.firstChild)).toBe(true)
      expect(
        doc.rangeHasMark(second.from, second.from + replacement.length, editor.schema.marks.bold),
      ).toBe(true)
      expect([selection.from, selection.to]).toEqual([
        second.from,
        second.from + replacement.length,
      ])
      expect(undoDepth(editor.state)).toBe(depth + 1)
    }
    const history = (action) => W.history(editor, { ...base(), action })
    expect((await time('accept', () => decide(proposed.proposalId, 'accept'))).status).toBe(
      'applied',
    )
    checkChanged()
    expect((await decide(proposed.proposalId, 'accept')).status).toBe('failed')
    expect((await history('undo')).status).toBe('applied')
    expect(editor.state.doc.eq(before)).toBe(true)
    const stale = await W.change(editor, request('suggest'))
    expect(stale.status).toBe('proposed')
    const registered = request('execute')
    pick(first)
    const startCalls = calls.length
    const result = await time('registered', () => invoke(registered))
    expect(result.output).toBe('applied')
    expect(await invoke(registered)).toEqual(result)
    expect(calls.length - startCalls).toBe(1)
    checkChanged()
    const applied = editor.state.doc
    expect((await decide(stale.proposalId, 'accept')).status).toBe('failed')
    expect(editor.state.doc).toBe(applied)
    expect((await history('undo')).status).toBe('applied')
    expect(editor.state.doc.eq(before)).toBe(true)
    expect((await history('redo')).status).toBe('applied')
    expect(editor.state.doc.eq(applied)).toBe(true)
    expect(
      validations.some(
        ([key, action, ok]) => key === registered.requestId && action === 'validate' && ok,
      ),
    ).toBe(true)
    expect(writes).toEqual([])
    expect(readFileSync(filePath)).toEqual(initial)
    const saved = await time('save', async () =>
      storage.save(1, {
        ...base(),
        mode: 'save',
        defaultName: 'active.docx',
        data: Uint8Array.from(await saveDocument(doc)).buffer,
        expectedRevision: revision,
        expectedSideRevision: live.ref.sideRevision,
        expectedDiskHash: live.ref.diskHash,
      }),
    )
    expect(saved.ok, saved.code).toBe(true)
    expect(writes).toEqual([[filePath, 'editor']])
    const landed = readFileSync(filePath)
    expect(sha(landed)).toBe(saved.commit.diskHash)
    await inspect(landed)
    writeFileSync(
      join(root, 'live.json'),
      JSON.stringify(
        {
          pid: process.pid,
          initial: sha(initial),
          saved: sha(landed),
          input: before.toJSON(),
          args,
          second,
          cross,
          expected,
          calls,
          validations,
          generations,
          times,
          receipts,
          writes,
        },
        null,
        2,
      ),
    )
  } finally {
    stop()
    unbind()
    window.desktop = previous
    setDesktopCapabilities()
    closeHeadlessSessions()
    storage.forget(1)
    closeDocument(doc)
  }
})
