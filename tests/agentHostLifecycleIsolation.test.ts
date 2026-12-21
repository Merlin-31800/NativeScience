import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostEventEnvelope, HostMessage } from '../src/shared/agentHostProtocol'
import { AgentHostClient, type HostFork } from '../src/main/host/AgentHostClient'
import { SessionManager, type SessionEngineLike } from '../src/main/agent/SessionManager'

interface FakeEngineControl {
  sessionId: string
  options: Record<string, any>
  disposed: number
  aborted: number
  disposeDeferred?: { promise: Promise<void>; resolve: () => void }
  runDeferred?: { promise: Promise<{ reason: string }>; resolve: (v: { reason: string }) => void }
  engine: EventEmitter & Record<string, any>
}

const controlsBySession = new Map<string, FakeEngineControl[]>()
let nextDisposeIsSlowForSession: string | null = null

vi.mock('../src/main/session/SQLiteIndexService', () => {
  class SQLiteIndexService {
    async init(): Promise<void> {}
    async refresh(): Promise<void> {}
    async listSessions(): Promise<any[]> {
      return []
    }
    async search(): Promise<any[]> {
      return []
    }
    async close(): Promise<void> {}
  }
  return { SQLiteIndexService }
})

vi.mock('../src/main/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: (options: Record<string, any>) => {
      const ee = new EventEmitter() as EventEmitter & Record<string, any>
      let status = 'idle'
      let permissionMode = 'ask'
      let history: unknown[] = []

      const control: FakeEngineControl = {
        sessionId: options.sessionId,
        options,
        disposed: 0,
        aborted: 0,
        engine: ee,
      }
      const list = controlsBySession.get(options.sessionId) ?? []
      list.push(control)
      controlsBySession.set(options.sessionId, list)

      ee.getWorkspaceRoot = () => options.workspaceRoot
      ee.setConversationHistory = (msgs: unknown[]) => {
        history = [...msgs]
      }
      ee.getConversationHistory = () => history
      ee.setPermissionMode = (mode: string) => {
        permissionMode = mode
      }
      ee.getPermissionMode = () => permissionMode
      ee.getStatus = () => status
      ee.setSessionReadOnly = () => {}
      ee.addSessionWriteDeny = () => {}
      ee.clearSessionWriteDeny = () => {}
      ee.setSessionCronContext = () => {}
      ee.setSessionCronWriteBoundary = () => {}
      ee.setMaxSteps = () => {}
      ee.steer = () => false
      ee.abort = () => {
        control.aborted += 1
        status = 'idle'
        ee.emit('event', { type: 'status_change', status: 'idle', message: 'aborted' })
        control.runDeferred?.resolve({ reason: 'aborted' })
      }
      ee.respondApproval = () => {}
      ee.afterTurn = async () => {}
      ee.getToolRegistry = () => ({ getAllTools: () => [], getTool: () => undefined })
      ee.getMemoryManager = () => ({ invalidateCache: () => {} })
      ee.getContextUsage = () => null
      ee.subagentManager = undefined
      ee.dispose = async () => {
        control.disposed += 1
        if (nextDisposeIsSlowForSession === options.sessionId) {
          nextDisposeIsSlowForSession = null
          let resolve!: () => void
          const promise = new Promise<void>((r) => {
            resolve = r
          })
          control.disposeDeferred = { promise, resolve }
          await promise
        }
      }
      ee.run = async (prompt: string) => {
        status = 'thinking'
        ee.emit('event', { type: 'message_delta', delta: `start:${options.sessionId}:${prompt}` })
        let resolve!: (v: { reason: string }) => void
        const promise = new Promise<{ reason: string }>((r) => {
          resolve = r
        })
        control.runDeferred = { promise, resolve }
        const outcome = await promise
        status = 'idle'
        if (outcome.reason === 'completed') {
          ee.emit('event', { type: 'message_delta', delta: `:done:${options.sessionId}` })
          ee.emit('event', { type: 'status_change', status: 'completed' })
        }
        return outcome
      }
      return ee as any
    },
  }
})

const EPOCH = 'test-lifecycle-epoch'
const fakePort = new EventEmitter() as EventEmitter & { postMessage: (msg: any) => void }
const pendingResponses = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
const emittedBatches: HostEventEnvelope[][] = []
const emittedEvents: HostEventEnvelope[] = []
const clientForwarders = new Set<(msg: HostMessage) => void>()

fakePort.postMessage = (msg: HostMessage) => {
  for (const forward of clientForwarders) forward(msg)
  if (msg.type === 'response') {
    const entry = pendingResponses.get(msg.requestId)
    if (!entry) return
    pendingResponses.delete(msg.requestId)
    if (msg.error) entry.reject(Object.assign(new Error(msg.error.message), msg.error))
    else entry.resolve(msg.result)
  } else if (msg.type === 'events') {
    emittedBatches.push(msg.batch)
    for (const item of msg.batch) {
      emittedEvents.push(item)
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

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

describe('Batch C1-3: Engine Lifecycle & Multi-Cat Concurrency Isolation', () => {
  let tempRoot: string
  let workspaceDir: string
  let sessionDir: string
  let indexDir: string

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'nexus-host-lifecycle-'))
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
    emittedBatches.length = 0
    emittedEvents.length = 0
    clientForwarders.clear()
  })

  it('1. runs concurrent external Cat sessions (cat-a, cat-b) without cross-talk; cancelling cat-a leaves cat-b running to completion', async () => {
    const runA = await callHost<{ runId: string }>('turn.submit', {
      sessionId: 'cat-a',
      prompt: 'task-a',
      workspace: '',
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'none',
      executionScopeId: 'scope-a',
      catsPermissionMode: 'read_only',
    })
    const runB = await callHost<{ runId: string }>('turn.submit', {
      sessionId: 'cat-b',
      prompt: 'task-b',
      workspace: workspaceDir,
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'bound',
      executionScopeId: 'scope-b',
      catsPermissionMode: 'workspace_write',
    })

    await waitFor(
      () =>
        Boolean(controlsBySession.get('cat-a')?.at(-1)?.runDeferred) &&
        Boolean(controlsBySession.get('cat-b')?.at(-1)?.runDeferred),
      'both cat-a and cat-b engines running'
    )

    const ctrlA = controlsBySession.get('cat-a')!.at(-1)!
    const ctrlB = controlsBySession.get('cat-b')!.at(-1)!
    expect(ctrlA.options.catsPermissionMode).toBe('read_only')
    expect(ctrlB.options.catsPermissionMode).toBe('workspace_write')

    // Stale expectedRunId must reject without aborting cat-b
    await expect(
      callHost('abort', { sessionId: 'cat-b', expectedRunId: 'wrong-run-id' })
    ).rejects.toMatchObject({ code: 'STALE_RUN' })
    expect(ctrlB.aborted).toBe(0)

    // Cancel cat-a specifically
    await callHost('abort', { sessionId: 'cat-a', expectedRunId: runA.runId })
    expect(ctrlA.aborted).toBe(1)
    expect(ctrlB.aborted).toBe(0)

    await waitFor(
      () =>
        emittedEvents.some(
          (e) =>
            e.sessionId === 'cat-a' &&
            e.event?.type === 'status_change' &&
            e.event.status === 'idle'
        ),
      'cat-a idle status'
    )

    // cat-b is still active and finishes cleanly
    ctrlB.runDeferred!.resolve({ reason: 'completed' })
    await waitFor(
      () =>
        emittedEvents.some(
          (e) =>
            e.sessionId === 'cat-b' &&
            e.event?.type === 'status_change' &&
            e.event.status === 'completed'
        ),
      'cat-b completed status'
    )

    const catBEvents = emittedEvents.filter((e) => e.sessionId === 'cat-b')
    expect(catBEvents.some((e) => e.runId === runB.runId)).toBe(true)
    expect(catBEvents.some((e) => e.event?.type === 'message_delta' && e.event.delta.includes(':done:cat-b'))).toBe(true)
    expect(emittedEvents.some((e) => e.sessionId === 'cat-a' && e.event?.type === 'status_change' && e.event.status === 'completed')).toBe(false)
  })

  it('2. unsubscribing an event observer on AgentHostClient does NOT cancel or interrupt the active AgentHost run', async () => {
    const clientBatches: HostEventEnvelope[][] = []
    const hostBatches: HostEventEnvelope[][] = []

    const fakeFork: HostFork = (_entry, _argv, options) => {
      const child = new EventEmitter() as any
      const clientEpoch = options.env.NEXUS_HOST_EPOCH!
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      child.postMessage = (msg: any) => {
        if (msg.method === 'init') {
          setImmediate(() => {
            child.emit('message', {
              type: 'response',
              hostEpoch: clientEpoch,
              requestId: msg.requestId,
              result: { ready: true },
            })
          })
          return
        }
        if (msg.method === 'desktop.snapshot') {
          setImmediate(() => {
            child.emit('message', {
              type: 'response',
              hostEpoch: clientEpoch,
              requestId: msg.requestId,
              result: true,
            })
          })
          return
        }
        // Forward RPC to real in-process entry.ts port with EPOCH translation
        const onHostMsg = (hostMsg: HostMessage) => {
          if (hostMsg.type === 'response' && hostMsg.requestId === msg.requestId) {
            clientForwarders.delete(onHostMsg)
            child.emit('message', { ...hostMsg, hostEpoch: clientEpoch })
          }
        }
        clientForwarders.add(onHostMsg)
        fakePort.emit('message', {
          data: { ...msg, hostEpoch: EPOCH },
        })
      }
      clientForwarders.add((hostMsg: HostMessage) => {
        if (hostMsg.type === 'events') {
          child.emit('message', {
            type: 'events',
            hostEpoch: clientEpoch,
            batch: hostMsg.batch.map((b) => ({ ...b, hostEpoch: clientEpoch })),
          })
        }
      })
      setImmediate(() => child.emit('spawn'))
      return child
    }

    const client = new AgentHostClient(
      'unused-entry.js',
      {
        sessionDir,
        indexDir,
        workspaceRoot: workspaceDir,
        providerConfig: { providers: [], activeProviderId: '', activeModel: '' },
      },
      (batch) => hostBatches.push(batch),
      fakeFork
    )
    await client.ensureStarted()

    const unsubscribe = client.subscribeEvents((batch) => {
      clientBatches.push(batch)
    })

    await client.call('turn.submit', {
      sessionId: 'cat-unsub',
      prompt: 'keep-running',
      workspace: '',
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'none',
    })

    await waitFor(
      () => Boolean(controlsBySession.get('cat-unsub')?.at(-1)?.runDeferred),
      'cat-unsub running'
    )
    await waitFor(
      () => clientBatches.flat().some((e) => e.sessionId === 'cat-unsub' && e.event.type === 'turn_started'),
      'observer received turn_started'
    )

    const countBeforeUnsub = clientBatches.flat().length
    unsubscribe()

    // Complete the run after observer unsubscribed
    const ctrl = controlsBySession.get('cat-unsub')!.at(-1)!
    expect(ctrl.aborted).toBe(0)
    ctrl.runDeferred!.resolve({ reason: 'completed' })

    await waitFor(
      () =>
        hostBatches
          .flat()
          .some(
            (e) =>
              e.sessionId === 'cat-unsub' &&
              e.event.type === 'status_change' &&
              e.event.status === 'completed'
          ),
      'cat-unsub completed after observer unsubscribe'
    )

    // Unsubscribed observer received no events after unsubscribe
    expect(clientBatches.flat().length).toBe(countBeforeUnsub)
    expect(ctrl.aborted).toBe(0)
  })

  it('3. session.release is idempotent, respects Native sessions, and identity-checks slow dispose against newer turns', async () => {
    // 3a. Create and complete an external session and a native session
    await callHost('turn.submit', {
      sessionId: 'cat-release-ext',
      prompt: 'ext-1',
      workspace: '',
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'none',
    })
    await waitFor(() => Boolean(controlsBySession.get('cat-release-ext')?.at(-1)?.runDeferred), 'ext running')
    const extCtrl = controlsBySession.get('cat-release-ext')!.at(-1)!
    extCtrl.runDeferred!.resolve({ reason: 'completed' })
    await waitFor(
      () =>
        emittedEvents.some(
          (e) => e.sessionId === 'cat-release-ext' && e.event?.type === 'status_change' && e.event.status === 'completed'
        ),
      'ext completed'
    )

    await callHost('turn.submit', {
      sessionId: 'native-keep',
      prompt: 'native-1',
      workspace: workspaceDir,
    })
    await waitFor(() => Boolean(controlsBySession.get('native-keep')?.at(-1)?.runDeferred), 'native running')
    const nativeCtrl = controlsBySession.get('native-keep')!.at(-1)!
    nativeCtrl.runDeferred!.resolve({ reason: 'completed' })
    await waitFor(
      () =>
        emittedEvents.some(
          (e) => e.sessionId === 'native-keep' && e.event?.type === 'status_change' && e.event.status === 'completed'
        ),
      'native completed'
    )

    // Native session is never released by session.release
    await expect(callHost('session.release', { sessionId: 'native-keep' })).resolves.toEqual({
      released: false,
      reason: 'native_session',
    })
    expect(nativeCtrl.disposed).toBe(0)

    // External session releases cleanly and is idempotent
    await expect(callHost('session.release', { sessionId: 'cat-release-ext' })).resolves.toEqual({
      released: true,
    })
    expect(extCtrl.disposed).toBe(1)
    await expect(callHost('session.release', { sessionId: 'cat-release-ext' })).resolves.toEqual({
      released: false,
      reason: 'not_found',
    })
    expect(extCtrl.disposed).toBe(1)

    // 3b. Slow dispose from old session.release does NOT clobber a newer turn's engine
    await callHost('turn.submit', {
      sessionId: 'cat-slow',
      prompt: 'slow-1',
      workspace: '',
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'none',
    })
    await waitFor(() => Boolean(controlsBySession.get('cat-slow')?.at(-1)?.runDeferred), 'cat-slow 1 running')
    const slowCtrl1 = controlsBySession.get('cat-slow')!.at(-1)!
    slowCtrl1.runDeferred!.resolve({ reason: 'completed' })
    await waitFor(
      () =>
        emittedEvents.some(
          (e) => e.sessionId === 'cat-slow' && e.event?.type === 'status_change' && e.event.status === 'completed'
        ),
      'cat-slow 1 completed'
    )

    nextDisposeIsSlowForSession = 'cat-slow'
    const releasePromise = callHost('session.release', { sessionId: 'cat-slow' })
    await waitFor(() => Boolean(slowCtrl1.disposeDeferred), 'slow dispose started')

    // Start a brand-new turn on cat-slow while old engine dispose is still pending
    emittedEvents.length = 0
    await callHost('turn.submit', {
      sessionId: 'cat-slow',
      prompt: 'slow-2',
      workspace: '',
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'none',
    })
    await waitFor(() => Boolean(controlsBySession.get('cat-slow')?.[1]?.runDeferred), 'cat-slow 2 running')
    const slowCtrl2 = controlsBySession.get('cat-slow')![1]
    expect(slowCtrl2).not.toBe(slowCtrl1)

    // Finish old dispose; new engine must remain intact and complete normally
    slowCtrl1.disposeDeferred!.resolve()
    await expect(releasePromise).resolves.toEqual({ released: true })
    expect(slowCtrl2.disposed).toBe(0)

    slowCtrl2.runDeferred!.resolve({ reason: 'completed' })
    await waitFor(
      () =>
        emittedEvents.some(
          (e) => e.sessionId === 'cat-slow' && e.event?.type === 'status_change' && e.event.status === 'completed'
        ),
      'cat-slow 2 completed'
    )
    expect(slowCtrl2.disposed).toBe(0)

    // Busy session cannot be released mid-turn
    await callHost('turn.submit', {
      sessionId: 'cat-busy',
      prompt: 'busy',
      workspace: '',
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: 'none',
    })
    await waitFor(() => Boolean(controlsBySession.get('cat-busy')?.at(-1)?.runDeferred), 'cat-busy running')
    await expect(callHost('session.release', { sessionId: 'cat-busy' })).resolves.toEqual({
      released: false,
      reason: 'busy',
    })
    controlsBySession.get('cat-busy')!.at(-1)!.runDeferred!.resolve({ reason: 'completed' })
  })

  it('4. SessionManager.dropEngine is identity-checked and ignores late events from evicted engines', () => {
    const outbound: Array<{ sessionId: string; event: any }> = []
    const enginesBySession = new Map<string, EventEmitter & SessionEngineLike>()

    const makeFakeEngine = (): EventEmitter & SessionEngineLike => {
      const ee = new EventEmitter() as EventEmitter & SessionEngineLike
      ee.run = async () => ({ reason: 'completed' })
      ee.abort = () => {}
      ee.respondApproval = () => {}
      ee.setPermissionMode = () => {}
      ee.getPermissionMode = () => 'ask'
      ee.getStatus = () => 'idle'
      return ee
    }

    const mgr = new SessionManager({
      createEngine: (sessionId) => {
        const eng = makeFakeEngine()
        enginesBySession.set(sessionId, eng)
        return eng
      },
      onOutbound: (batch) => {
        for (const item of batch) outbound.push({ sessionId: item.sessionId, event: item.event })
      },
    })

    const e1 = mgr.ensureEngine('cat-x')
    expect(mgr.dropEngine('cat-x', makeFakeEngine())).toBe(false)
    expect(mgr.has('cat-x')).toBe(true)

    expect(mgr.dropEngine('cat-x', e1)).toBe(true)
    expect(mgr.has('cat-x')).toBe(false)

    const e2 = mgr.ensureEngine('cat-x')
    expect(e2).not.toBe(e1)

    // Late event from evicted e1 must be ignored; e2 event must pass
    e1.emit('event', { type: 'error', message: 'stale-from-e1' })
    e2.emit('event', { type: 'error', message: 'fresh-from-e2' })
    mgr.flushAll()

    expect(outbound).toHaveLength(1)
    expect(outbound[0].event.message).toBe('fresh-from-e2')
    mgr.dispose()
  })
})
