import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostMessage } from '../src/shared/agentHostProtocol'
import { SessionStore } from '../src/main/session/sessionStore'

interface FakeEngineRecord {
  sessionId: string
  workspaceRoot: string
  historyCalls: unknown[][]
  readOnlyCalls: boolean[]
  permissionModes: string[]
  disposed: number
  engine: EventEmitter & Record<string, any>
}

const indexedSessions = new Map<string, any>()
const refreshSpy = vi.fn(async (store: SessionStore) => {
  indexedSessions.clear()
  for (const s of await store.listSessions()) {
    indexedSessions.set(s.id, {
      id: s.id,
      title: s.title,
      workspacePath: s.workspacePath,
      updatedAt: s.updatedAt,
      createdAt: s.createdAt,
    })
  }
})

vi.mock('../src/main/session/SQLiteIndexService', () => {
  class SQLiteIndexService {
    async init(): Promise<void> {}
    async refresh(store: SessionStore): Promise<void> {
      return refreshSpy(store)
    }
    async listSessions(workspace?: string): Promise<any[]> {
      const all = [...indexedSessions.values()]
      return workspace ? all.filter((s) => s.workspacePath === workspace) : all
    }
    async search(): Promise<any[]> {
      return []
    }
    async close(): Promise<void> {}
  }
  return { SQLiteIndexService }
})

const createdEngines: FakeEngineRecord[] = []

vi.mock('../src/main/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: (options: { workspaceRoot: string; sessionId: string }) => {
      const ee = new EventEmitter() as EventEmitter & Record<string, any>
      let status = 'idle'
      let permissionMode = 'ask'
      let history: unknown[] = []
      const record: FakeEngineRecord = {
        sessionId: options.sessionId,
        workspaceRoot: options.workspaceRoot,
        historyCalls: [],
        readOnlyCalls: [],
        permissionModes: [],
        disposed: 0,
        engine: ee,
      }
      createdEngines.push(record)

      ee.getWorkspaceRoot = () => options.workspaceRoot
      ee.setConversationHistory = (msgs: unknown[]) => {
        history = [...msgs]
        record.historyCalls.push([...msgs])
      }
      ee.getConversationHistory = () => history
      ee.setPermissionMode = (mode: string) => {
        permissionMode = mode
        record.permissionModes.push(mode)
      }
      ee.getPermissionMode = () => permissionMode
      ee.getStatus = () => status
      ee.setSessionReadOnly = (v: boolean) => {
        record.readOnlyCalls.push(v)
      }
      ee.addSessionWriteDeny = () => {}
      ee.clearSessionWriteDeny = () => {}
      ee.setSessionCronContext = () => {}
      ee.setSessionCronWriteBoundary = () => {}
      ee.setMaxSteps = () => {}
      ee.steer = () => false
      ee.abort = () => {
        status = 'idle'
      }
      ee.respondApproval = () => {}
      ee.afterTurn = async () => {}
      ee.getToolRegistry = () => ({ getAllTools: () => [], getTool: () => undefined })
      ee.getMemoryManager = () => ({ invalidateCache: () => {} })
      ee.getContextUsage = () => null
      ee.subagentManager = undefined
      ee.dispose = async () => {
        record.disposed += 1
      }
      ee.run = async (prompt: string) => {
        status = 'thinking'
        ee.emit('event', { type: 'message_delta', delta: `ack:${prompt}` })
        status = 'idle'
        ee.emit('event', { type: 'status_change', status: 'completed' })
        return { reason: 'completed' }
      }
      return ee as any
    },
  }
})

const EPOCH = 'test-host-epoch'
const fakePort = new EventEmitter() as EventEmitter & { postMessage: (msg: any) => void }
const pendingResponses = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
const emittedEvents: Array<{ sessionId: string; event: any }> = []

fakePort.postMessage = (msg: HostMessage) => {
  if (msg.type === 'response') {
    const entry = pendingResponses.get(msg.requestId)
    if (!entry) return
    pendingResponses.delete(msg.requestId)
    if (msg.error) entry.reject(Object.assign(new Error(msg.error.message), msg.error))
    else entry.resolve(msg.result)
  } else if (msg.type === 'events') {
    for (const item of msg.batch) {
      emittedEvents.push({ sessionId: item.sessionId, event: item.event })
    }
  }
}

async function callHost<T = any>(method: string, params?: unknown): Promise<T> {
  const requestId = randomUUID()
  const promise = new Promise<T>((resolve, reject) => {
    pendingResponses.set(requestId, { resolve, reject })
  })
  fakePort.emit('message', {
    data: {
      type: 'request',
      protocolVersion: 1,
      hostEpoch: EPOCH,
      requestId,
      method,
      params,
    },
  })
  return promise
}

async function waitForTurnCompletion(sessionId: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const done = emittedEvents.some(
      (e) =>
        e.sessionId === sessionId &&
        e.event?.type === 'status_change' &&
        ['completed', 'error', 'idle'].includes(e.event.status)
    )
    if (done) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for turn completion on session ${sessionId}`)
}

describe('AgentHost orthogonal external context contract (Batch C1-1)', () => {
  let tempRoot: string
  let workspaceDir: string
  let sessionDir: string
  let indexDir: string

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'nexus-host-ext-'))
    workspaceDir = join(tempRoot, 'workspace')
    sessionDir = join(tempRoot, 'sessions')
    indexDir = join(tempRoot, 'index')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })

    process.env.NEXUS_HOST_EPOCH = EPOCH
    process.env.NEXUS_HOST_SMOKE = '1'
    ;(process as any).parentPort = fakePort

    await import('../src/main/host/entry')
    await callHost('init', {
      sessionDir,
      indexDir,
      workspaceRoot: workspaceDir,
      providerConfig: {
        providers: [],
        activeProviderId: '',
        activeModel: '',
      },
    })
  })

  afterAll(async () => {
    await callHost('shutdown').catch(() => undefined)
    rmSync(tempRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    emittedEvents.length = 0
    refreshSpy.mockClear()
    vi.restoreAllMocks()
  })

  it('keeps default native path unchanged (SessionStore + SQLiteIndexService + workspaces.admit)', async () => {
    const saveSpy = vi.spyOn(SessionStore.prototype, 'saveSession')
    const beginSpy = vi.spyOn(SessionStore.prototype, 'beginTurn')
    const commitSpy = vi.spyOn(SessionStore.prototype, 'commitTurn')

    await callHost('turn.submit', {
      sessionId: 'native-session-1',
      prompt: 'hello native',
      workspace: workspaceDir,
    })
    await waitForTurnCompletion('native-session-1')

    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(beginSpy).toHaveBeenCalledTimes(1)
    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(refreshSpy).toHaveBeenCalled()

    const catalog = await callHost('workspace.catalog')
    expect(catalog.sessionWorkspaces['native-session-1']).toBeTruthy()

    const listed = await callHost<Array<{ id: string }>>('session.list', { workspace: workspaceDir })
    expect(listed.some((s) => s.id === 'native-session-1')).toBe(true)
  })

  it('external persistence + disabled indexing skips SessionStore and SQLiteIndexService and hydrates initialMessages', async () => {
    const saveSpy = vi.spyOn(SessionStore.prototype, 'saveSession')
    const beginSpy = vi.spyOn(SessionStore.prototype, 'beginTurn')
    const commitSpy = vi.spyOn(SessionStore.prototype, 'commitTurn')
    const snapshotSpy = vi.spyOn(SessionStore.prototype, 'appendTurnSnapshot')
    const checkpointSpy = vi.spyOn(SessionStore.prototype, 'readModelCheckpoint')

    const initialMessages = [
      { role: 'user' as const, content: 'prior user turn' },
      { role: 'assistant' as const, content: 'prior assistant turn' },
    ]

    const countBefore = createdEngines.length
    await callHost('turn.submit', {
      sessionId: 'cat-ext-1',
      prompt: 'follow up',
      workspace: workspaceDir,
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'bound',
      initialMessages,
      executionScopeId: 'cat-alpha',
    })
    await waitForTurnCompletion('cat-ext-1')

    expect(saveSpy).not.toHaveBeenCalled()
    expect(beginSpy).not.toHaveBeenCalled()
    expect(commitSpy).not.toHaveBeenCalled()
    expect(snapshotSpy).not.toHaveBeenCalled()
    expect(checkpointSpy).not.toHaveBeenCalled()
    expect(refreshSpy).not.toHaveBeenCalled()

    // Bound workspace is still validated and recorded in workspace catalog
    const catalog = await callHost('workspace.catalog')
    expect(catalog.sessionWorkspaces['cat-ext-1']).toBeTruthy()

    // External session must not enter session.list
    const listed = await callHost<Array<{ id: string }>>('session.list', { workspace: workspaceDir })
    expect(listed.some((s) => s.id === 'cat-ext-1')).toBe(false)

    const engineRecord = createdEngines[countBefore]
    expect(engineRecord.sessionId).toBe('cat-ext-1')
    expect(engineRecord.historyCalls.at(-1)).toEqual(initialMessages)
  })

  it('workspaceContext none vs bound enforces workspace boundary and skips admit when none', async () => {
    await expect(
      callHost('turn.submit', {
        sessionId: 'bound-invalid-1',
        prompt: 'hi',
        workspace: 'relative/path',
        sessionPersistence: 'external',
        sessionIndexing: 'disabled',
        workspaceContext: 'bound',
      })
    ).rejects.toThrow(/absolute workspace/i)

    await expect(
      callHost('turn.submit', {
        sessionId: 'bound-missing-1',
        prompt: 'hi',
        sessionPersistence: 'external',
        sessionIndexing: 'disabled',
        workspaceContext: 'bound',
      })
    ).rejects.toThrow()

    const countBefore = createdEngines.length
    await callHost('turn.submit', {
      sessionId: 'no-ws-1',
      prompt: 'pure chat',
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'none',
    })
    await waitForTurnCompletion('no-ws-1')

    const catalog = await callHost('workspace.catalog')
    expect(catalog.sessionWorkspaces['no-ws-1']).toBeUndefined()

    const engineRecord = createdEngines[countBefore]
    expect(engineRecord.workspaceRoot).toBe('')
    expect(engineRecord.readOnlyCalls).toContain(true)
  })

  it('executionScopeId and permissionMode changes isolate and dispose cached AgentEngine', async () => {
    const startIdx = createdEngines.length

    await callHost('turn.submit', {
      sessionId: 'shared-cat-session',
      prompt: 'turn 1',
      workspace: workspaceDir,
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'bound',
      executionScopeId: 'cat-A',
      permissionMode: 'ask',
    })
    await waitForTurnCompletion('shared-cat-session')
    expect(createdEngines).toHaveLength(startIdx + 1)
    const engineA = createdEngines[startIdx]
    expect(engineA.disposed).toBe(0)

    emittedEvents.length = 0
    await callHost('turn.submit', {
      sessionId: 'shared-cat-session',
      prompt: 'turn 2',
      workspace: workspaceDir,
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'bound',
      executionScopeId: 'cat-B',
      permissionMode: 'ask',
    })
    await waitForTurnCompletion('shared-cat-session')
    expect(engineA.disposed).toBe(1)
    expect(createdEngines).toHaveLength(startIdx + 2)
    const engineBAsk = createdEngines[startIdx + 1]
    expect(engineBAsk.disposed).toBe(0)

    emittedEvents.length = 0
    await callHost('turn.submit', {
      sessionId: 'shared-cat-session',
      prompt: 'turn 3',
      workspace: workspaceDir,
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'bound',
      executionScopeId: 'cat-B',
      permissionMode: 'auto',
    })
    await waitForTurnCompletion('shared-cat-session')
    expect(engineBAsk.disposed).toBe(1)
    expect(createdEngines).toHaveLength(startIdx + 3)
    const engineBAuto = createdEngines[startIdx + 2]

    // Same scope + permissionMode reuses existing engine
    emittedEvents.length = 0
    await callHost('turn.submit', {
      sessionId: 'shared-cat-session',
      prompt: 'turn 4',
      workspace: workspaceDir,
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'bound',
      executionScopeId: 'cat-B',
      permissionMode: 'auto',
    })
    await waitForTurnCompletion('shared-cat-session')
    expect(engineBAuto.disposed).toBe(0)
    expect(createdEngines).toHaveLength(startIdx + 3)
  })
})
