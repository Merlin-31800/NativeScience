import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { SessionStore } from '../src/main/session/sessionStore'
import { WorkspaceController } from '../src/main/workspaces/WorkspaceController'
import { remoteTurnFingerprint } from '../src/main/remote/remoteModels'
import * as imageInputs from '../src/main/host/imageAttachmentUtils'
import { HOST_PROTOCOL_VERSION, type HostEventEnvelope, type HostMessage } from '../src/shared/agentHostProtocol'
import type { ChatMessage, PermissionMode } from '../src/shared/types'

// Real IPC dispatcher, SessionManager, workspace ownership and durable journal.
class Engine extends EventEmitter {
  mode: PermissionMode = 'ask'
  readonlySession = false
  finish!: (reason: string) => void
  run = vi.fn(() => new Promise(resolve => { this.finish = reason => resolve({ reason }) }))
  abort = vi.fn(() => this.finish?.('aborted'))
  steer = vi.fn((_input: unknown) => true)
  respondApproval = vi.fn()
  getStatus = () => 'idle'
  getConversationHistory = () => []
  getPermissionMode = () => this.mode
  setPermissionMode(mode: PermissionMode) { this.mode = mode }
  setSessionReadOnly(readonly: boolean) { this.readonlySession = readonly }
  setMaxSteps() {}
  setConversationHistory() {}
  setSessionCronContext() {}
  setSessionCronWriteBoundary() {}
  async afterTurn() {}
  async dispose() {}
}
const engines = new Map<string, Engine>()
vi.mock('../src/main/agent', () => ({
  createDefaultAgentEngine({ sessionId }: { sessionId: string }) {
    const engine = new Engine()
    engines.set(sessionId, engine)
    return engine
  }
}))
vi.mock('../src/main/session/SQLiteIndexService', () => ({
  SQLiteIndexService: class {
    async init() {}
    async refresh() {}
    async close() {}
  }
}))
vi.mock('../src/main/agent/tools/wordTools', () => ({ closeHeadlessSessions() {} }))
vi.mock('../src/main/agent/tools/docxTools', () => ({}))

const hostEpoch = randomUUID()
const events: HostEventEnvelope[] = []
const port = Object.assign(new EventEmitter(), {
  postMessage(message: HostMessage) {
    if (message.type === 'response') port.emit(message.requestId, message)
    if (message.type === 'events') events.push(...message.batch)
  }
})
async function call(method: string, params?: unknown) {
  const requestId = randomUUID()
  const response = once(port, requestId)
  port.emit('message', { data: { type: 'request', protocolVersion: HOST_PROTOCOL_VERSION, requestId, hostEpoch, method, params } })
  const [reply] = await response
  if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error)
  return reply.result
}
let root: string, workspace: string, workspaceId: string, sessionDir: string
let initialized = false
const originalPort = Object.getOwnPropertyDescriptor(process, 'parentPort')
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'nexus-steer-'))
  workspace = join(root, 'workspace')
  sessionDir = join(root, 'sessions')
  await mkdir(workspace)
  vi.stubEnv('NEXUS_HOST_EPOCH', hostEpoch)
  Object.assign(process, { parentPort: port })
  await import('../src/main/host/entry')
  await call('init', { sessionDir, indexDir: join(root, 'index'), workspaceRoot: workspace, providerConfig: {} })
  initialized = true
  workspaceId = (await call('workspace.catalog')).workspaces[0].id
})
afterEach(async () => {
  vi.restoreAllMocks()
  if (initialized) await call('abort')
  events.length = 0
})
afterAll(async () => {
  if (initialized) await call('shutdown')
  if (originalPort) Object.defineProperty(process, 'parentPort', originalPort)
  else Reflect.deleteProperty(process, 'parentPort')
  vi.unstubAllEnvs()
  if (root) await rm(root, { recursive: true, force: true })
})
async function start() {
  const { id: sessionId } = await call('session.create', { workspace, workspaceId, title: 'Steering' })
  const send = { sessionId, workspaceId, workspace, prompt: 'draft', remoteCommandId: randomUUID(), remotePermissionMode: 'plan' }
  const turn = await call('send', send)
  const engine = engines.get(sessionId)!
  await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce())
  const command = { sessionId, workspaceId, expectedRunId: turn.runId, commandId: randomUUID(), prompt: 'shorter' }
  const steer = (extra = {}) => call('remote.steer', { ...command, ...extra })
  const snapshot = async () => (await call('remote.snapshot', { id: sessionId, workspaceId, turns: true })).session
  return { sessionId, send, turn, engine, command, steer, snapshot }
}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const replacement = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
async function image(name: string) {
  const path = join(workspace, name)
  await writeFile(path, png)
  return { id: randomUUID(), type: 'image' as const, mimeType: 'image/png', size: png.length, path, name }
}

it('delivers each command once on the existing plan run, keeps deltas and the full chain across snapshots, commit and retries', async () => {
  expect(await call('remote.capabilities')).toMatchObject({ steer: true })
  const { sessionId, send, turn, engine, command, steer, snapshot } = await start()
  engine.emit('event', { type: 'message_delta', delta: 'before' })
  const ack = { runId: turn.runId, commandId: command.commandId }
  expect(await Promise.all([steer(), steer()])).toEqual([ack, ack])
  await expect(steer({ prompt: 'different' })).rejects.toMatchObject({ code: 'CONFLICT' })
  engine.emit('event', { type: 'message_delta', delta: ' after' })
  const second = randomUUID()
  await steer({ commandId: second, prompt: 'in Spanish' })
  expect(engine.steer).toHaveBeenCalledTimes(2)
  expect(engine.steer).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: command.commandId, prompt: 'shorter' }))
  expect(engine.run).toHaveBeenCalledOnce()
  expect(engine.abort).not.toHaveBeenCalled()
  expect(engine.mode).toBe('plan')
  expect(engine.readonlySession).toBe(true)
  const chain = [
    { id: turn.userMessageId, content: 'draft' },
    { id: 'steer_' + command.commandId, parentId: turn.userMessageId, content: 'shorter' },
    { id: 'steer_' + second, parentId: 'steer_' + command.commandId, content: 'in Spanish' },
    { id: turn.assistantMessageId, parentId: 'steer_' + second, content: 'before after' }
  ]
  const live = await snapshot()
  expect(live.runtime.runId).toBe(turn.runId)
  expect(live.messages).toMatchObject(chain)
  expect(live.messages.at(-1).isStreaming).toBe(true)
  expect(events.filter(item => item.event.type === 'turn_steered')).toMatchObject([
    { runId: turn.runId, event: { commandId: command.commandId, assistantMessageId: turn.assistantMessageId } },
    { runId: turn.runId, event: { commandId: second } }
  ])
  engine.finish('completed')
  await vi.waitFor(async () => expect((await snapshot()).runtime.runId).toBeUndefined())
  const saved = await new SessionStore(sessionDir).getSession(sessionId)
  expect(saved?.messages).toMatchObject(chain)
  expect(saved?.messages.at(-1)?.isStreaming).toBe(false)
  expect(saved?.activeLeafId).toBe(turn.assistantMessageId)
  expect(await call('send', send)).toEqual(turn)
  await expect(steer({ commandId: randomUUID() })).rejects.toMatchObject({ code: 'STALE_RUN' })
  const next = await call('send', { ...send, remoteCommandId: randomUUID() })
  await expect(steer()).rejects.toMatchObject({ code: 'STALE_RUN' })
  await expect(steer({ expectedRunId: next.runId })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(engine.steer).toHaveBeenCalledTimes(2)
})

it('rejects missing fields, policy changes, stale, cron, cross-workspace, refused and approval-pending requests without a user message', async () => {
  const { engine, steer, snapshot } = await start()
  for (const bad of [{ expectedRunId: undefined }, { workspaceId: undefined }, { commandId: 'invalid' }, { prompt: ' ' },
    { prompt: 'x'.repeat(100001) }, { permissionMode: 'bypass' }, { model: {} }]) {
    await expect(steer(bad)).rejects.toBeTruthy()
  }
  await expect(steer({ expectedRunId: 'old' })).rejects.toMatchObject({ code: 'STALE_RUN' })
  await expect(steer({ workspaceId: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(steer({ sessionId: 'cron-task' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(engine.steer).not.toHaveBeenCalled()
  engine.steer.mockReturnValueOnce(false)
  await expect(steer()).rejects.toBeTruthy()
  engine.emit('event', { type: 'approval_required', request: { id: 'approval', toolName: 'test' } })
  await expect(steer()).rejects.toMatchObject({ code: 'APPROVAL_PENDING' })
  expect(engine.steer).toHaveBeenCalledOnce()
  expect(engine.respondApproval).not.toHaveBeenCalled()
  expect((await snapshot()).messages).toHaveLength(2)
  expect(events.some(item => item.event.type === 'turn_steered')).toBe(false)
})

it('requires every workspace image to load, disallows inline or external images, and binds retries to image metadata', async () => {
  const { engine, command, steer, snapshot } = await start()
  const img = await image('plot.png')
  const outside = join(root, 'external.png')
  await writeFile(outside, png)
  for (const path of [outside, join(workspace, 'missing.png')]) {
    await expect(steer({ attachments: [img, { ...img, id: randomUUID(), path }] })).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' })
  }
  await expect(steer({ attachments: [{ ...img, dataUrl: 'data:image/png;base64,' + png.toString('base64') }] })).rejects.toBeTruthy()
  expect(engine.steer).not.toHaveBeenCalled()
  const prompt = 'x'.repeat(20000) + '\n' + img.path
  await steer({ prompt, attachments: [img] })
  expect(engine.steer).toHaveBeenCalledWith({ id: command.commandId, prompt, images: [{ name: img.name, mimeType: img.mimeType, dataUrl: 'data:image/png;base64,' + png.toString('base64') }] })
  for (const change of [{ id: randomUUID() }, { size: 2 }, { path: outside }, { name: 'changed.png' }]) {
    await expect(steer({ prompt, attachments: [{ ...img, ...change }] })).rejects.toMatchObject({ code: 'CONFLICT' })
  }
  expect(engine.steer).toHaveBeenCalledOnce()
  expect((await snapshot()).messages[1].attachments).toEqual([img])
})

it('rechecks the target after file IO and never hands a late image to a reused engine', async () => {
  const { engine, steer, send, sessionId } = await start()
  const img = await image('slow.png')
  let resume!: () => void
  vi.spyOn(imageInputs, 'loadImageInputs').mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { resume = resolve })
    return [{ dataUrl: 'data:image/png;base64,' + png.toString('base64'), mimeType: 'image/png' }]
  })
  const late = steer({ attachments: [img] }).catch(error => error)
  await vi.waitFor(() => expect(resume).toBeTypeOf('function'))
  await call('abort', { sessionId, workspaceId })
  await call('send', { ...send, remoteCommandId: randomUUID() })
  resume()
  expect(await late).toMatchObject({ code: 'STALE_RUN' })
  expect(engine.steer).not.toHaveBeenCalled()
})

it('reopens an interrupted journal with the latest steer linked to the recovered assistant', async () => {
  const { command, steer, sessionId, turn } = await start()
  await steer()
  const copy = join(root, 'recovery')
  await cp(sessionDir, copy, { recursive: true })
  const recovered = new SessionStore(copy)
  await recovered.recoverInterruptedTurns(sessionId)
  const messages: ChatMessage[] = (await recovered.getSession(sessionId))!.messages
  expect(messages).toMatchObject([
    { id: turn.userMessageId },
    { id: 'steer_' + command.commandId, parentId: turn.userMessageId },
    { id: turn.assistantMessageId, parentId: 'steer_' + command.commandId, isStreaming: false }
  ])
  expect(messages.at(-1)?.content).toContain('Interrupted')
})

it('overlays a steer that arrived after a snapshot started reading the journal', async () => {
  const { command, steer, snapshot } = await start()
  const original = SessionStore.prototype.getSession
  let resume!: () => void
  vi.spyOn(SessionStore.prototype, 'getSession').mockImplementationOnce(async function (this: SessionStore, sessionId) {
    const record = await original.call(this, sessionId)
    await new Promise<void>(resolve => { resume = resolve })
    return record
  })
  const reading = snapshot()
  await vi.waitFor(() => expect(resume).toBeTypeOf('function'))
  await steer()
  resume()
  const session = await reading
  expect(session.messages).toMatchObject([
    { role: 'user' }, { id: 'steer_' + command.commandId }, { role: 'assistant', parentId: 'steer_' + command.commandId }
  ])
})

it('replays a receipt without another admission when the same run subsequently waits for approval', async () => {
  const { steer, engine } = await start()
  const ack = await steer()
  engine.emit('event', { type: 'approval_required', request: { id: 'new', toolName: 'test' } })
  expect(await steer()).toEqual(ack)
  await expect(steer({ commandId: randomUUID() })).rejects.toMatchObject({ code: 'APPROVAL_PENDING' })
  expect(engine.steer).toHaveBeenCalledOnce()
})

it('reports an uncertain write after admission and repairs the journal at commit without a second delivery', async () => {
  const { command, steer, engine, snapshot, sessionId } = await start()
  vi.spyOn(SessionStore.prototype, 'appendTurnSnapshot').mockRejectedValueOnce(new Error('Transient disk error'))
  for (let attempt = 0; attempt < 2; attempt++)
    await expect(steer()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(engine.steer).toHaveBeenCalledOnce()
  engine.finish('completed')
  await vi.waitFor(async () => expect((await snapshot()).runtime.runId).toBeUndefined())
  const saved = await new SessionStore(sessionDir).getSession(sessionId)
  expect(saved?.messages).toMatchObject([
    { role: 'user' }, { id: 'steer_' + command.commandId }, { role: 'assistant', parentId: 'steer_' + command.commandId }
  ])
})

it('rejects a phone send with an unavailable image before journaling, then accepts and deduplicates the repaired send', async () => {
  const { id: sessionId } = await call('session.create', { workspace, workspaceId, title: 'Photos' })
  const img = await image('send.png')
  const send = { sessionId, workspace, workspaceId, prompt: 'explain', remoteCommandId: randomUUID(), attachments: [img] }
  await rm(img.path)
  await expect(call('send', send)).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' })
  expect(engines.has(sessionId)).toBe(false)
  expect((await new SessionStore(sessionDir).getSession(sessionId))?.messages).toEqual([])
  await writeFile(img.path, png)
  const accepted = await call('send', send)
  await rm(img.path)
  expect(await call('send', send)).toEqual(accepted)
  for (const change of [{ id: randomUUID() }, { size: 2 }, { path: join(workspace, 'other.png') }, { name: 'other.png' }])
    await expect(call('send', { ...send, attachments: [{ ...img, ...change }] })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(engines.get(sessionId)?.run).toHaveBeenCalledOnce()
})

it('binds steering to the uploaded image bytes, rejects a partial manifest and never publishes private hashes', async () => {
  const { steer, engine, snapshot } = await start()
  const img = await image('review.png')
  const payload = { attachments: [img], uploadDigests: { [img.id]: digest(png) } }
  expect(replacement.length).toBe(png.length)
  await writeFile(img.path, replacement)
  expect(await imageInputs.loadImageInputs([img], workspace, false)).toHaveLength(1)
  await expect(steer(payload)).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' })
  await writeFile(img.path, png)
  for (const uploadDigests of [{}, { [randomUUID()]: digest(png) }, { ...payload.uploadDigests, [randomUUID()]: digest(png) }])
    await expect(steer({ ...payload, uploadDigests })).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' })
  expect(engine.steer).not.toHaveBeenCalled()
  const accepted = await steer(payload)
  await rm(img.path)
  expect(await steer(payload)).toEqual(accepted)
  await expect(steer({ ...payload, uploadDigests: { [img.id]: digest(replacement) } })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(engine.steer).toHaveBeenCalledOnce()
  expect(JSON.stringify([events, await snapshot()])).not.toContain(digest(png))
})

it('checks upload bytes before a fresh phone turn and returns a scoped receipt even if the image subsequently disappears', async () => {
  const { id: sessionId } = await call('session.create', { workspace, workspaceId, title: 'Uploads' })
  const img = await image('receipt.png')
  const commandId = randomUUID()
  const send = { sessionId, workspace, workspaceId, prompt: 'private prompt', remoteCommandId: commandId,
    attachments: [img], uploadDigests: { [img.id]: digest(png) } }
  const receipt = (extra = {}) => call('remote.receipt', { sessionId, workspaceId, commandId, ...extra })
  await writeFile(img.path, replacement)
  await expect(call('send', send)).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT' })
  expect(engines.has(sessionId)).toBe(false)
  expect(await receipt()).toBeNull()
  await writeFile(img.path, png)
  const accepted = await call('send', send)
  await rm(img.path)
  const expected = { ...accepted, remoteFingerprint: remoteTurnFingerprint(send) }
  expect(await receipt()).toEqual(expected)
  expect(await call('send', send)).toEqual(accepted)
  await expect(call('send', { ...send, uploadDigests: { [img.id]: digest(replacement) } })).rejects.toMatchObject({ code: 'CONFLICT' })
  const engine = engines.get(sessionId)!
  expect(engine.run).toHaveBeenCalledOnce()
  engine.finish('completed')
  await vi.waitFor(async () => expect((await call('remote.queueState', { sessionId, workspaceId })).runId).toBeUndefined())
  expect(await receipt()).toEqual(expected)
  expect(JSON.stringify([events, await new SessionStore(sessionDir).getSession(sessionId)])).not.toContain(digest(png))
})

it('does not leak a receipt to another workspace or session or create resources for unknown commands', async () => {
  const { sessionId, send, turn } = await start()
  const receipt = (extra = {}) => call('remote.receipt', { sessionId, workspaceId, commandId: send.remoteCommandId, ...extra })
  const other = await call('session.create', { workspace, workspaceId, title: 'Other' })
  const catalog = await call('workspace.catalog')
  await expect(receipt({ workspaceId: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(receipt({ sessionId: randomUUID() })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(receipt({ workspaceId: undefined })).rejects.toBeTruthy()
  await expect(receipt({ commandId: 'invalid' })).rejects.toBeTruthy()
  expect(await receipt({ sessionId: other.id })).toBeNull()
  expect(await receipt({ commandId: randomUUID() })).toBeNull()
  expect(await receipt()).toEqual({ ...turn, remoteFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await call('workspace.catalog')).toEqual(catalog)
  expect(engines.has(other.id)).toBe(false)
  const assertSession = WorkspaceController.prototype.assertSession
  vi.spyOn(WorkspaceController.prototype, 'assertSession').mockImplementationOnce(assertSession)
    .mockRejectedValueOnce(Object.assign(new Error('Session moved during lookup'), { code: 'FORBIDDEN' }))
  await expect(receipt()).rejects.toMatchObject({ code: 'FORBIDDEN' })
})

it('waits for successful admission before revealing a receipt during the journal write', async () => {
  const { id: sessionId } = await call('session.create', { workspace, workspaceId, title: 'Writing' })
  const commandId = randomUUID()
  const original = SessionStore.prototype.beginTurn
  let resume!: () => void
  vi.spyOn(SessionStore.prototype, 'beginTurn').mockImplementationOnce(async function (this: SessionStore, ...args) {
    await original.apply(this, args)
    await new Promise<void>(resolve => { resume = resolve })
  })
  const send = call('send', { sessionId, workspaceId, workspace, prompt: 'write', remoteCommandId: commandId })
  await vi.waitFor(() => expect(resume).toBeTypeOf('function'))
  const scope = vi.spyOn(WorkspaceController.prototype, 'assertSession')
  const lookup = vi.spyOn(SessionStore.prototype, 'findRemoteTurn')
  const receipt = call('remote.receipt', { sessionId, workspaceId, commandId })
  try {
    await vi.waitFor(() => expect(scope).toHaveBeenCalledWith(sessionId, workspaceId))
    await scope.mock.results[0].value
    expect(lookup).not.toHaveBeenCalled()
  } finally {
    resume()
  }
  const accepted = await send
  expect(await receipt).toEqual({ ...accepted, remoteFingerprint: expect.any(String) })
})
