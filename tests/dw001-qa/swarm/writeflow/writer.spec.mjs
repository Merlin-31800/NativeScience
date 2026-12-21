// Offline integration at the registered tool boundary. Simulate the Electron frame and IPC
// transport, invoke the local consent API explicitly, and fix only the provider response.
// The renderer, host tickets, editor transactions and file storage run in process.
import { it, expect, vi, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { resolve, join } from 'node:path'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { undoDepth } from '@tiptap/pm/history'
import {
  blankDocument,
  openDocument,
  closeDocument,
  saveDocument,
} from '../../../../src/main/docx/headless/headlessDocument'
import { createDocxWriteDocumentTool } from '../../../../src/main/agent/tools/wordCloudTools'
import { registerDocxWritingModel } from '../../../../src/main/docxWritingModel'
import { DOCX_WRITING_CHANNELS } from '../../../../src/shared/docxWriting'
import * as writing from '../../../../src/renderer/src/components/word/ai/writing'

const handlers = vi.hoisted(() => new Map())
vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
}))
const root = resolve('.tmp/writeflow')
mkdirSync(root, { recursive: true })
const dir = mkdtempSync(join(root, 'run-'))
vi.stubEnv('DW_TOOLS_DIR', dir)
vi.stubEnv('ELECTRON_RENDERER_URL', 'https://renderer.invalid/')
const { live } = await import('../../../dw001-tools/live-story')
const seed = join(dir, 'story.docx')
const blank = join(dir, 'blank.docx')
const doc = await blankDocument()
writeFileSync(blank, await saveDocument(doc), { flag: 'wx' })
doc.editor.commands.setContent('<p>Left</p><p>Right</p>')
writeFileSync(seed, await saveDocument(doc), { flag: 'wx' })
closeDocument(doc)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const blocks = (editor) => editor.state.doc.content.content.map((node) => node.textContent)
const rows = []
afterAll(() => {
  writeFileSync(join(dir, 'results.json'), JSON.stringify(rows, null, 2), { flag: 'wx' })
  console.log('write_document evidence', dir)
  vi.unstubAllEnvs()
})

async function fixture(response, cancel, empty) {
  const x = await live(empty ? blank : seed)
  const { broker, registry, context, credentials, editor } = x
  const frame = { url: process.env.ELECTRON_RENDERER_URL }
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    id: 1,
    isDestroyed: () => false,
  })
  const event = { sender, senderFrame: frame, processId: 1, frameId: 1 }
  const provider = {
    id: 'test',
    enabled: true,
    apiFormat: 'chat_completions',
    baseURL: 'https://fixture.invalid/v1',
    apiKey: 'offline-test',
    models: [{ id: 'toy', name: 'toy', enabled: true }],
  }
  registerDocxWritingModel(
    () => ({ webContents: sender, isDestroyed: () => false }),
    () => ({ workspaceId: 'w', root: x.base }),
    async () => ({ activeModelId: 'toy', activeProviderId: 'test', providers: [provider] }),
    async (sid) => sid === 's',
    (wc, q) => broker.activate(wc, { ...q, action: 'validate' }),
  )
  const calls = []
  const api = window.desktop.docxWriting
  for (const key of ['model', 'authorize', 'generate', 'cancel']) {
    api[key] = (q) => {
      calls.push(key)
      return handlers.get(DOCX_WRITING_CHANNELS[key])(event, structuredClone(q))
    }
  }
  const route = await api.model(credentials())
  expect(route.ok, route.code).toBe(true)
  Object.assign(context, {
    model: route.model,
    recipient: route.recipient,
    generate: writing.generateWriting,
  })
  const request = credentials()
  const sent = []
  vi.stubGlobal('fetch', async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) })
    if (cancel) writing.cancelWriting(editor, request.requestId)
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: response } }],
    })
  })
  registry.registerTool(createDocxWriteDocumentTool({ getProvider: () => null }))
  return { ...x, request, sent, calls, save: vi.spyOn(broker, 'save') }
}

// Same base text, plan, placement and output as the upstream renderer cases in ../writer.cjs.
const plan = 'Write a chapter'
const long = Array.from({ length: 100 }, (_, i) => '测量结果 ' + i + '，重复三次。')
it.each([
  ['insert', { afterBlockIndex: 0 }, '<p>New</p>', ['Left', 'New', 'Right']],
  ['overwrite', { replaceDocument: true }, '<p>Updated</p>', ['Updated']],
  // The registered path requires explicit whole-document permission even on blank inputs.
  [
    'blank-formatted',
    { replaceDocument: true },
    '<p>Alpha</p><p><strong>Beta</strong></p>',
    ['Alpha', 'Beta'],
  ],
  ['blank-long', { replaceDocument: true }, long.map((t) => '<p>' + t + '</p>').join(''), long],
  ['protected', {}, '<p>Must not land</p>', null, 'NO_ANCHOR'],
  ['unapproved', { afterBlockIndex: 0 }, '<p>Blocked</p>', null, 'GRANT_DENIED'],
  ['cancel', { afterBlockIndex: 0 }, '<p>Late reply</p>', null, 'CANCELED'],
])('write_document %s', async (name, placement, response, expected, code) => {
  const empty = name.startsWith('blank-')
  const x = await fixture(response, name === 'cancel', empty)
  const { editor, registry, request, calls, sent, save, path, base, ctx, file } = x
  const before = readFileSync(path)
  expect(blocks(editor)).toEqual(empty ? [''] : ['Left', 'Right'])
  const depth = undoDepth(editor.state)
  const args = { plan, ...placement }
  if (name !== 'unapproved') {
    const grant = writing.authorizeWriting(editor, {
      ...request,
      command: 'write_document',
      mode: 'execute',
      target: { kind: 'document' },
      args,
    })
    expect(grant).toBeTruthy()
  }
  const id = request.requestId
  const row = { name, id, args, response, file: path, source: sha(before), calls, passed: false }
  rows.push(row)
  const start = performance.now()
  const result = await registry.executeTool(
    'docx_write_document',
    { filePath: path, ...args },
    { workspaceRoot: base, sessionId: 's', toolCallId: id },
  )
  row.registryMs = performance.now() - start
  row.result = result.error ?? result.output
  expect(result.toolCallId).toBe(id)
  expect(readFileSync(path).equals(before)).toBe(true)
  expect(save).not.toHaveBeenCalled()
  if (code) {
    expect(result.isError).toBe(true)
    expect(result.error).toBe(code)
    expect(blocks(editor)).toEqual(empty ? [''] : ['Left', 'Right'])
    expect(undoDepth(editor.state)).toBe(depth)
    expect(sent).toHaveLength(name === 'cancel' ? 1 : 0)
    expect(calls).toEqual(
      name === 'cancel' ? ['model', 'authorize', 'generate', 'cancel'] : ['model'],
    )
    row.passed = true
    return
  }
  expect(result.error).toBeUndefined()
  expect(result.output).toBe('applied')
  expect(calls).toEqual(['model', 'authorize', 'generate'])
  expect(sent).toHaveLength(1)
  expect(sent[0].url).toBe('https://fixture.invalid/v1/chat/completions')
  expect(sent[0].body.messages.map((m) => m.role)).toEqual(['system', 'user'])
  expect(JSON.parse(sent[0].body.messages[1].content)).toEqual({ instruction: plan })
  expect(blocks(editor)).toEqual(expected)
  expect(undoDepth(editor.state)).toBe(depth + 1)
  const t = performance.now()
  const saved = await file.saveWriting(ctx, { mode: 'save', requestId: randomUUID() })
  row.saveMs = performance.now() - t
  expect(saved.status, saved.code).toBe('saved')
  expect(save).toHaveBeenCalledTimes(1)
  const after = readFileSync(path)
  row.target = sha(after)
  expect(row.target).not.toEqual(row.source)
  const zip = await JSZip.loadAsync(after, { checkCRC32: true })
  const body = await zip.file('word/document.xml').async('string')
  const xml = new DOMParser().parseFromString(body, 'application/xml')
  const texts = Array.from(xml.getElementsByTagName('w:p'), (p) =>
    Array.from(p.getElementsByTagName('w:t'), (t) => t.textContent).join(''),
  )
  expect(texts).toEqual(expected)
  if (name === 'blank-formatted')
    expect(xml.getElementsByTagName('w:p')[1].getElementsByTagName('w:b').length).toBeGreaterThan(0)
  x.broker.forget(1)
  const reopenStart = performance.now()
  const reopened = await openDocument(readFileSync(path))
  row.reopenMs = performance.now() - reopenStart
  try {
    row.blocks = blocks(reopened.editor)
    expect(row.blocks).toEqual(expected)
    if (name === 'blank-formatted')
      expect(
        reopened.editor.state.doc
          .child(1)
          .firstChild.marks.some((mark) => mark.type.name === 'bold'),
      ).toBe(true)
  } finally {
    closeDocument(reopened)
  }
  row.passed = true
})
