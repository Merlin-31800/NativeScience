import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostMessage } from '../../src/shared/agentHostProtocol'
import { serializeHostError } from '../../src/shared/agentHostProtocol'
import { RemoteBridge, decideRemoteBridgeRpcAccess, type RemoteHostClient } from '../../src/main/remote/RemoteBridge'
import type { RemoteTaskQueue } from '../../src/main/remote/RemoteTaskQueue'

// ---------------------------------------------------------------------------
// In-memory stand-in for CatsHostMetaStore (host_meta.db). Node 20 vitest
// workers cannot dlopen the Electron-compiled better-sqlite3 ABI, so the fake
// lets these tests exercise the real entry gate decisions deterministically.
// ---------------------------------------------------------------------------
const metaMock = vi.hoisted(() => ({
  rows: new Map<
    string,
    { sessionId: string; catId: string; actsFor: string; source: string; triggeredBy: string | null; listHolder: string | null; createdAt: number; updatedAt: number; generation: number }
  >(),
  upserts: [] as Array<Record<string, unknown>>,
  settings: { agentPermissionDefault: 'own', agentPermissionOverrides: {} as Record<string, string> },
  catMeta: new Map<string, Record<string, unknown>>(),
}))

vi.mock('../../src/main/cats/CatsHostMetaStore', () => {
  class CatsHostMetaStore {
    constructor(_options: { dataDir: string }) {}
    init(): void {}
    isReadOnly(): boolean {
      return false
    }
    getActsFor(sessionId: string) {
      return metaMock.rows.get(sessionId) ?? null
    }
    upsertActsFor(input: {
      sessionId: string
      catId: string
      actsFor?: string
      source?: string
      triggeredBy?: string | null
      listHolder?: string | null
    }) {
      metaMock.upserts.push(input)
      const existing = metaMock.rows.get(input.sessionId)
      const row = {
        sessionId: input.sessionId,
        catId: input.catId,
        actsFor: input.actsFor ?? existing?.actsFor ?? 'member:unknown',
        triggeredBy: input.triggeredBy ?? null,
        listHolder: input.listHolder ?? null,
        source: input.source ?? 'local',
        createdAt: existing?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        generation: (existing?.generation ?? 0) + 1,
      }
      metaMock.rows.set(input.sessionId, row)
      return row
    }
    getPermissionSettings() {
      return metaMock.settings
    }
    getCatMeta(catId: string) {
      return metaMock.catMeta.get(catId) ?? null
    }
    close(): void {}
  }
  return { CatsHostMetaStore }
})

vi.mock('../../src/main/session/SQLiteIndexService', () => {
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

const engineMock = vi.hoisted(() => ({
  runModes: new Map<string, 'text' | 'tool-deny'>() as Map<string, 'text' | 'tool-deny'>,
  engines: new Map<string, any>(),
}))

vi.mock('../../src/main/agent', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: (options: any) => {
      const ee = new EventEmitter() as EventEmitter & Record<string, any>
      let status = 'idle'
      let permissionMode = 'ask'
      let readOnly = false
      const permissionModeHistory: string[] = []
      const readOnlyHistory: boolean[] = []
      const tools: any[] = []
      const registry = {
        getAllTools: () => tools,
        getTool: (name: string) => tools.find(t => t.name === name),
        registerTool: (tool: any) => {
          tools.push(tool)
        },
        unregisterTool: () => true,
      }
      const rules: any[] = []
      const permissionEngine = {
        getRules: () => rules,
        setWorkspaceRoot: () => {},
        setSessionEditAutoApprove: () => {},
      }
      ee.getWorkspaceRoot = () => options.workspaceRoot
      ee.setConversationHistory = () => {}
      ee.getConversationHistory = () => []
      ee.setPermissionMode = (mode: string) => {
        permissionMode = mode
        permissionModeHistory.push(mode)
      }
      ee.getPermissionMode = () => permissionMode
      ee.getStatus = () => status
      ee.setSessionReadOnly = (value: boolean) => {
        readOnly = value
        readOnlyHistory.push(value)
      }
      ee.isSessionReadOnly = () => readOnly
      ee.addSessionWriteDeny = () => {}
      ee.clearSessionWriteDeny = () => {}
      ee.setSessionCronContext = () => {}
      ee.setSessionCronWriteBoundary = () => {}
      ee.setMaxSteps = () => {}
      ee.setExecutionContext = () => {}
      ee.getPermissionEngine = () => permissionEngine
      ee.steer = () => false
      ee.abort = () => {
        status = 'idle'
      }
      ee.respondApproval = () => {}
      ee.afterTurn = async () => {}
      ee.getToolRegistry = () => registry
      ee.getMemoryManager = () => ({ invalidateCache: () => {} })
      ee.getContextUsage = () => null
      ee.subagentManager = undefined
      ee.dispose = async () => {}
      ee.run = async (prompt: string) => {
        status = 'thinking'
        ee.emit('event', { type: 'message_delta', delta: `ack:${prompt}` })
        status = 'idle'
        ee.emit('event', { type: 'status_change', status: 'completed' })
        return { reason: 'completed' }
      }
      engineMock.engines.set(options.sessionId, { ee, options, rules, permissionModeHistory, readOnlyHistory })
      return ee
    },
  }
})

describe('WP3 host RPC audience gate (entry.dispatch)', () => {
  let tempRoot = ''
  let workspaceDir = ''
  const EPOCH = 'audience-gate-epoch'
  const fakePort = new EventEmitter() as EventEmitter & { postMessage: (msg: any) => void }
  const pendingResponses = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  const logMessages: any[] = []

  fakePort.postMessage = (msg: HostMessage) => {
    if (msg.type === 'response') {
      const entry = pendingResponses.get(msg.requestId)
      if (!entry) return
      pendingResponses.delete(msg.requestId)
      if (msg.error) entry.reject(Object.assign(new Error(msg.error.message), msg.error))
      else entry.resolve(msg.result)
    } else if ((msg as any).type === 'log') {
      logMessages.push(msg)
    }
  }

  const callHost = async <T = any>(method: string, params?: unknown): Promise<T> => {
    const requestId = randomUUID()
    const promise = new Promise<T>((resolve, reject) => pendingResponses.set(requestId, { resolve, reject }))
    fakePort.emit('message', {
      data: { type: 'request', protocolVersion: 1, hostEpoch: EPOCH, requestId, method, params },
    })
    return promise
  }

  const seed = (sessionId: string, catId: string, actsFor: string) => {
    metaMock.rows.set(sessionId, {
      sessionId, catId, actsFor, source: 'test', triggeredBy: null, listHolder: null, createdAt: 1, updatedAt: 1, generation: 1,
    })
  }

  const expectRefused = async (method: string, params: unknown) => {
    const error = await callHost(method, params).then(
      () => null,
      (e: any) => e,
    )
    expect(error).toBeTruthy()
    expect(error.code).toBe('RPC_REFUSED')
    // Audience metadata never leaks to the caller.
    expect(error.message).toBe('RPC access refused')
    expect(JSON.stringify(error)).not.toMatch(/owner_only|acts_for_missing|cat_mismatch|rpc_not_declared|remote_/)
    return error
  }

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'wave5b-entry-gate-'))
    workspaceDir = join(tempRoot, 'ws')
    const sessionDir = join(tempRoot, 'sessions')
    const indexDir = join(tempRoot, 'index')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })
    process.env.NEXUS_HOST_EPOCH = EPOCH
    process.env.NEXUS_HOST_SMOKE = '1'
    ;(process as any).parentPort = fakePort
    await import('../../src/main/host/entry')
    await callHost('init', {
      sessionDir,
      indexDir,
      workspaceRoot: workspaceDir,
      providerConfig: { providers: [], activeProviderId: '', activeModel: '' },
    })
  })

  afterAll(async () => {
    await callHost('shutdown').catch(() => undefined)
    delete (process as any).parentPort
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('refuses undeclared RPC methods before dispatch and records an audit log', async () => {
    const before = logMessages.length
    await expectRefused('cats.undeclared.probe', {})
    await expectRefused('not.a.real.method', { sessionId: 'x' })
    const audits = logMessages.slice(before).filter(m => m.code === 'rpc_refused')
    expect(audits.length).toBe(2)
    expect(audits[0].message).toBe('cats.undeclared.probe: rpc_not_declared')
    // Still alive: lifecycle frames bypass the RPC gate.
    await expect(callHost('health')).resolves.toMatchObject({ pid: expect.any(Number) })
  })

  it('refuses a member session on accountWide and on other-owner host methods, but allows shared reads (filtered)', async () => {
    seed('sess-member', 'cat-1', 'member:m1')
    await expectRefused('cats.connector.grant.save', { sessionId: 'sess-member', catId: 'cat-1' })
    await expectRefused('cats.account.list', { sessionId: 'sess-member', catId: 'cat-1' })
    // Generic hostList method with a member row on its own session is not owner-scoped.
    await expectRefused('health', { sessionId: 'sess-member' })
    // Shared read is allowed through the gate in filtered mode (dispatch then reports unknown method in this build).
    const shared = await callHost('cats.memory.history', { sessionId: 'sess-member', catId: 'cat-1' }).then(
      () => null,
      (e: any) => e,
    )
    expect(shared.code).not.toBe('RPC_REFUSED')
    expect(String(shared.message)).toContain('Unknown Host method')
  })

  it('fails closed when the acts_for row is missing: writes/viewers refused, shared read-only allowed', async () => {
    // No row for sess-ghost.
    await expectRefused('cats.approval.decide', { sessionId: 'sess-ghost', catId: 'cat-1' })
    await expectRefused('cats.tidy.now', { sessionId: 'sess-ghost', catId: 'cat-1' })
    await expectRefused('cats.activity.list', { sessionId: 'sess-ghost', catId: 'cat-1' })
    // Shared read-only projection is still allowed (filtered) for a missing row.
    const shared = await callHost('cats.memory.history', { sessionId: 'sess-ghost', catId: 'cat-1' }).then(
      () => null,
      (e: any) => e,
    )
    expect(shared.code).not.toBe('RPC_REFUSED')
    expect(String(shared.message)).toContain('Unknown Host method')
  })

  it('refuses cross-cat access (row cat differs from requested cat)', async () => {
    seed('sess-owner-a', 'cat-a', 'owner')
    await expectRefused('cats.tidy.now', { sessionId: 'sess-owner-a', catId: 'cat-b' })
    // Same-cat owner passes the gate (handler is absent in this build → unknown method, not RPC_REFUSED).
    const ok = await callHost('cats.tidy.now', { sessionId: 'sess-owner-a', catId: 'cat-a' }).then(
      () => null,
      (e: any) => e,
    )
    expect(ok.code).not.toBe('RPC_REFUSED')
  })

  it('ignores forged actsFor/acts_for in the payload (member and missing rows cannot escalate to owner)', async () => {
    seed('sess-member', 'cat-1', 'member:m1')
    await expectRefused('cats.connector.grant.save', {
      sessionId: 'sess-member', catId: 'cat-1', actsFor: 'owner', acts_for: 'owner', callerCatId: 'cat-1',
    })
    await expectRefused('cats.tidy.now', {
      sessionId: 'sess-ghost-2', catId: 'cat-1', actsFor: 'owner', acts_for: 'owner',
    })
    await expectRefused('cats.memory.undo', {
      sessionId: 'sess-ghost-2', catId: 'cat-1', actsFor: 'owner',
    })
    // The forged payload was never persisted as a binding.
    expect(metaMock.upserts.some(u => u.sessionId === 'sess-ghost-2')).toBe(false)
    expect(metaMock.rows.get('sess-ghost-2')).toBeUndefined()
  })

  it('local desktop submit bootstraps an owner acts_for row once and resolves permissions via the resolver', async () => {
    expect(metaMock.rows.has('sess-new-owner')).toBe(false)
    const accepted = await callHost<{ runId: string }>('turn.submit', {
      sessionId: 'sess-new-owner',
      prompt: 'hello',
      workspace: workspaceDir,
      executionScopeId: 'cat-bootstrap',
      catsPermissionMode: 'read_only',
    })
    expect(metaMock.rows.get('sess-new-owner')).toMatchObject({ catId: 'cat-bootstrap', actsFor: 'owner' })
    expect(accepted.runId).toEqual(expect.any(String))
    // Wait for the turn to settle so the engine fingerprint/permission assertions are stable.
    await new Promise(r => setTimeout(r, 80))
    const created = engineMock.engines.get('sess-new-owner')
    expect(created.options.catsPermissionMode).toBe('read_only')
    expect(created.readOnlyHistory).toContain(true)
    // Invalid strict launch patch is rejected before a turn is reserved.
    await expect(
      callHost('turn.submit', {
        sessionId: 'sess-new-owner-2', prompt: 'x', workspace: workspaceDir, launchPermission: { permissionMode: 'owner', unknownKey: 1 },
      }),
    ).rejects.toBeTruthy()
    expect(metaMock.rows.has('sess-new-owner-2')).toBe(false)
  })
})

describe('WP3 remote gateway audience + error redaction', () => {
  const workspace = process.cwd()
  const secretMessage =
    'boom Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig token=sk-live-SECRET123 at C:\\Users\\alice\\secret.txt for alice@example.com'

  function fixture(throwOn: (method: string) => boolean, trusted = true) {
    const calls: string[] = []
    const replies = new Map<string, any>()
    const host: RemoteHostClient = {
      async ensureStarted() {},
      subscribeEvents: () => () => {},
      async call<T>(method: string): Promise<T> {
        calls.push(method)
        if (throwOn(method)) throw Object.assign(new Error(secretMessage), { code: 'REMOTE_FAIL' })
        if (method === 'workspace.catalog') {
          return {
            hostId: 'h', projects: [{ id: 'p' }],
            workspaces: [{ id: 'ws-1', projectId: 'p', path: workspace }],
            sessionWorkspaces: { 'sess-1': 'ws-1' },
          } as T
        }
        return true as T
      },
    }
    const bridge = new RemoteBridge(
      host,
      () => [workspace],
      r => {
        if (r.type === 'response') replies.set(r.id, r)
      },
      () => ['ws-1'],
      () => ['ws-1'],
      { queue: { request: vi.fn() } as unknown as RemoteTaskQueue, phoneId: 'phone-1', trusted: () => trusted },
    )
    const send = async (method: string, params: object) => {
      const id = randomUUID()
      await bridge.receive({ id, version: 1, request: { method, params } })
      return { id, reply: replies.get(id) }
    }
    return { bridge, calls, replies, send }
  }

  it('decision helper: remote never reaches mcp.catsCall / accountWide / undeclared envelopes', () => {
    const trusted = { deviceTrusted: true, workspaceGranted: true, actsFor: 'owner' as const }
    expect(decideRemoteBridgeRpcAccess('mcp.catsCall', trusted)).toMatchObject({ allowed: false, reason: 'remote_cats_call' })
    expect(decideRemoteBridgeRpcAccess('cats.connector.grant.save', trusted)).toMatchObject({ allowed: false })
    expect(decideRemoteBridgeRpcAccess('cats.connector.grant.save', trusted).reason).not.toBe('rpc_not_declared')
    expect(decideRemoteBridgeRpcAccess('mcp.credentials.list', trusted)).toMatchObject({ allowed: false })
    expect(decideRemoteBridgeRpcAccess('no.such.envelope', trusted)).toMatchObject({ allowed: false, reason: 'rpc_not_declared' })
    expect(decideRemoteBridgeRpcAccess('turn.send', trusted)).toMatchObject({ allowed: true })
    expect(decideRemoteBridgeRpcAccess('turn.send', { ...trusted, deviceTrusted: false })).toMatchObject({ allowed: false, reason: 'device_untrusted' })
    expect(decideRemoteBridgeRpcAccess('turn.send', { ...trusted, actsFor: 'member:m1' })).toMatchObject({ allowed: false })
    expect(decideRemoteBridgeRpcAccess('session.get', { ...trusted, actsFor: 'member:m1' })).toMatchObject({ allowed: true, verdict: 'filtered' })
  })

  it('remote mcp.catsCall is refused before host.call and error replies are redacted (≤512, idempotent)', async () => {
    const f = fixture(method => method !== 'workspace.catalog')
    const raw = await f.send('mcp.catsCall', { name: 'mcp__x__y', run_id: 'r', cat_id: 'c' })
    expect(raw.reply.error.code).toBe('INVALID_REQUEST')
    expect(f.calls).toEqual([])

    const first = await f.send('capabilities.get', {})
    const second = await f.send('capabilities.get', {})
    expect(first.reply.error.code).toBe('REMOTE_FAIL')
    const message: string = first.reply.error.message
    expect(message.length).toBeLessThanOrEqual(512)
    expect(message).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(message).not.toContain('Bearer')
    expect(message).not.toContain('sk-live-SECRET123')
    expect(message).not.toContain('alice')
    expect(message).not.toContain('C:\\Users')
    expect(message).not.toContain('alice@example.com')
    expect(second.reply.error.message).toBe(message) // idempotent redaction
    f.bridge.close()
  })

  it('approval callback errors are redacted and untrusted devices are stopped before any host work', async () => {
    const f = fixture(method => method === 'approval')
    const { reply } = await f.send('approval.respond', {
      sessionId: 'sess-1', workspaceId: 'ws-1', expectedRunId: 'run-1', requestId: 'req-1', approved: true,
    })
    expect(f.calls).toContain('approval')
    expect(reply.error.code).toBe('REMOTE_FAIL')
    expect(reply.error.message).not.toContain('sk-live-SECRET123')
    expect(reply.error.message).not.toContain('Bearer')
    expect(reply.error.message.length).toBeLessThanOrEqual(512)

    const untrusted = fixture(() => false, false)
    const refused = await untrusted.send('turn.send', { sessionId: 'sess-1', workspaceId: 'ws-1', commandId: randomUUID(), prompt: 'hi' })
    expect(refused.reply.error.code).toBe('FORBIDDEN')
    expect(untrusted.calls).toEqual([])
    f.bridge.close()
    untrusted.bridge.close()
  })

  it('serializeHostError redacts secrets/paths/emails, caps at 512 chars and sanitizes codes', () => {
    const out = serializeHostError(Object.assign(new Error(secretMessage), { code: 'upper ok?' }))
    expect(out.code).toBe('HOST_ERROR')
    expect(out.message.length).toBeLessThanOrEqual(512)
    expect(out.message).not.toMatch(/Bearer|sk-live-SECRET123|alice@example\.com|alice/i)
    const long = serializeHostError(Object.assign(new Error('x'.repeat(2000)), { code: 'OUTCOME_UNKNOWN' }))
    expect(long.code).toBe('OUTCOME_UNKNOWN')
    expect(long.message.length).toBeLessThanOrEqual(512)
    expect(serializeHostError(null)).toEqual({ code: 'HOST_ERROR', message: 'Error' })
  })
})