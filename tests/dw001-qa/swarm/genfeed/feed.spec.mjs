import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AgentHostClient } from '../../../../src/main/host/AgentHostClient'
import { installDocsBridge } from '../../../../src/main/docx/docsBridge'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'

vi.mock('electron', () => ({ ipcMain: { on: vi.fn() }, webContents: undefined }))
const base = resolve('.tmp/genfeed')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'run-'))
const host = new AgentHostClient('', {}, () => {})
const child = {}
host.child = child
host.active.set('writer', 'r1')
host.active.set('other', 'r2')
const sent = []
let wc = 101
const win = {
  isDestroyed: () => false,
  webContents: { get id() { return wc }, isDestroyed: () => false, send: (channel, detail) => {
    if (channel.startsWith('docs:draft-')) sent.push({ channel, detail })
  } },
}
const saved = []
const storage = new DocxStorage({
  library: root, recovery: root, scope: () => ({ workspaceId: 'w', root }),
  owns: () => false, pick: async () => null, saved: (file) => saved.push(file),
})
const registry = new ToolRegistry()
const fresh = () => join(root, randomUUID() + '.docx')
const call = (name, args, sessionId = 'writer', toolCallId = randomUUID()) =>
  registry.executeTool('docx_' + name, args, { workspaceRoot: root, sessionId, toolCallId })
const create = (filePath, draft = true) => call('create', { filePath, content: '<h1>Draft</h1>', draft })
const append = (filePath, sessionId) =>
  call('insert_content', { filePath, afterBlockIndex: 0, html: '<p>Next</p>' }, sessionId)
let changeWindow = false
beforeAll(() => {
  installDocsBridge(() => win, storage)
  for (const tool of [docxCreateTool, ...wordTools]) registry.registerTool(tool)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: async (command, docPath, payload, ctx) => {
      const params = { command, docPath, payload, draftPreview: ctx.draftPreview,
        sessionId: ctx.sessionId, toolCallId: ctx.toolCallId }
      if (changeWindow && command === 'storage.commit') wc++
      const answer = await host.executeDesktop({ method:'desktop.pathCommand', params }, child)
      if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code })
      return answer.result
    },
  })
})
afterAll(() => {
  closeHeadlessSessions()
  console.log('Draft notification evidence', root)
})
it('sends exact committed bytes to the bound main window on create and next edit only', async () => {
  const filePath = fresh()
  expect((await create(filePath)).isError).toBeFalsy()
  expect(sent).toHaveLength(1)
  const first = sent[0]
  expect(first.channel).toBe('docs:draft-saved')
  expect(Object.keys(first.detail).sort()).toEqual(['data','filePath','requestId','sessionId'])
  expect(first.detail.sessionId).toBe('writer')
  expect(first.detail.filePath).toBe(filePath)
  expect(Buffer.from(first.detail.data).equals(readFileSync(filePath))).toBe(true)
  expect((await call('get_context', { filePath })).isError).toBeFalsy()
  expect(sent).toHaveLength(1)
  const edit = await append(filePath)
  expect(edit.isError).toBeFalsy()
  expect(edit.output).not.toContain('Next')
  expect(sent).toHaveLength(2)
  expect(sent[1].detail.requestId).not.toBe(first.detail.requestId)
  expect(Buffer.from(sent[1].detail.data).equals(readFileSync(filePath))).toBe(true)
  expect(saved.filter(x => x === filePath)).toHaveLength(2)
}, 20000) // No renderer in this fixture. Two tool calls wait for the explicit NO_EDITOR acknowledgement.
it('never forwards ordinary documents, rejected creation, different sessions or replaced windows', async () => {
  const filePath = fresh(), prior = sent.length
  expect((await create(filePath,false)).isError).toBeFalsy()
  expect((await create(filePath)).isError).toBe(true)
  expect((await append(filePath)).isError).toBeFalsy()
  expect(sent).toHaveLength(prior)
  const draft = fresh()
  expect((await create(draft)).isError).toBeFalsy()
  expect((await append(draft, 'other')).isError).toBeFalsy()
  expect((await append(draft)).isError).toBeFalsy()
  changeWindow = true
  try { expect((await create(fresh())).isError).toBeFalsy() } finally { changeWindow = false }
  expect(sent).toHaveLength(prior + 1)
})
it('accepts only bounded draft deltas from the same child and an active session', async () => {
  const prior = sent.length
  const stream = (sessionId, text, owner = child) => host.executeDesktop({
    method:'desktop.draftStream',params:{ sessionId, text, unexpected:'never forward' },
  }, owner)
  await stream('stale','bad')
  await stream('writer','bad',{})
  await stream('writer','a'.repeat(65537))
  await stream('writer',{})
  await stream('writer','hello')
  expect(sent.slice(prior)).toEqual([{ channel:'docs:draft-stream', detail:{ sessionId:'writer',text:'hello' } }])
})
