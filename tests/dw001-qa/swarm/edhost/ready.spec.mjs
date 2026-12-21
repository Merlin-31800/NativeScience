import { expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { disk, version } from '../../../../src/main/docx/atomic-write'
import { installDocsBridge, isDraftEditorReady } from '../../../../src/main/docx/docsBridge'
import { runNativeDraft } from '../../../../src/main/host/nativeDraft'

const api = vi.hoisted(() => ({ listeners: {} }))
vi.mock('electron', () => ({
  ipcMain: { on: (name, fn) => { api.listeners[name] = fn } },
  webContents: { fromId: () => api.sender },
}))
vi.mock('../../../../src/main/docx/storage', () => ({ ownerForPath: path => path === api.file ? api.owner : undefined }))

it('queues an immediate command through blank, pending, activation and fresh editor readiness exactly once', async () => {
  const root = resolve('.tmp/edhost')
  mkdirSync(root, { recursive: true })
  const file = api.file = resolve(root, randomUUID() + '.docx')
  writeFileSync(file, 'fixture')
  const base = version(await disk(file))
  const draft = { wc: 19, version: base.hash, runId: 'run', sessionId: 's', used: new Set() }
  const sender = api.sender = { id: 19, once() {}, isDestroyed: () => false, mainFrame: {}, send: vi.fn() }
  const event = { sender, senderFrame: sender.mainFrame }
  const win = { closed: false, isDestroyed() { return this.closed },
    get webContents() { if (this.closed) throw Error('Object has been destroyed'); return sender } }
  installDocsBridge(() => win, { get: () => api.active })
  const ready = info => api.listeners['docs:mcp-ready'](event, info)
  const result = api.listeners['docs:mcp-result']
  ready({ path: null })
  const run = id => runNativeDraft(file, draft, {
    sessionId: 's', requestId: id, tool: 'read_blocks', args: {},
  }, () => true)
  const first = run('immediate')
  api.owner = { wc: 19, path: file, grantId: 'opening', expires: Date.now() + 60000, base,
    ref: { sessionId: 's', diskHash: base.hash, docId: 'd', generation: 1 } }
  ready({ path: file, draftGrant: 'opening' })
  api.active = api.owner
  await wait(50)
  expect(isDraftEditorReady(file, 19, 'opening')).toBe(false)
  ready({ path: file, draftGrant: 'stale' })
  await wait(40)
  expect(sender.send).not.toHaveBeenCalled()
  sender.send.mockImplementation((channel, q) => {
    expect(channel).toBe('docs:mcp-command')
    expect(q.command).toBe('native_draft')
    result(event, { requestId: q.requestId, ok: true, result: { mutated: false, savedHash: base.hash,
      output: JSON.stringify({ status: 'read', blocks: 1, structure: [[0, 'P']] }) } })
  })
  ready({ path: file, draftGrant: 'opening' })
  expect((await first).diskHash).toBe(base.hash)
  expect(sender.send).toHaveBeenCalledTimes(1)
  api.owner.grantId = 'rotated'
  const next = run('next')
  await wait(40)
  expect(sender.send).toHaveBeenCalledTimes(1)
  ready({ path: file, draftGrant: 'rotated' })
  expect((await next).diskHash).toBe(base.hash)
  expect(sender.send).toHaveBeenCalledTimes(2)
  win.closed = true
  expect(() => ready({ path: file, draftGrant: 'rotated' })).not.toThrow()
})