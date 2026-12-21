import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostMessage } from '../../src/shared/agentHostProtocol'
import { CatsToolBroker } from '../../src/main/cats/CatsToolBroker'

const mcpMockState = vi.hoisted(() => ({
  managers: new Map<any, any>(),
  engineExecutes: [] as Array<{ name: string; workspaceRoot: string; args: any }>,
  runGates: new Map<string, { promise: Promise<void>; release: () => void }>(),
}))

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

vi.mock('../../src/main/agent/mcp', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent/mcp')>()
  return {
    ...actual,
    ensureMcpManager: () => {
      throw new Error('J2Y test: MCP bootstrap must not be reached')
    },
    getMcpManager: (registry: any) => mcpMockState.managers.get(registry),
    connectMcpServers: async () => {
      throw new Error('J2Y test: MCP bootstrap must not be reached')
    },
    closeMcpConnections: async () => undefined,
  }
})

vi.mock('../../src/main/agent', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: (options: any) => {
      const ee = new EventEmitter() as EventEmitter & Record<string, any>
      let status = 'idle'
      let permissionMode = 'ask'
      const makeTool = (name: string, serverName: string, toolName: string, readOnly: boolean) => ({
        name,
        description: `${name} test tool`,
        isMcp: true,
        mcpInfo: { serverName, toolName },
        mcpAnnotations: { readOnlyHint: readOnly },
        isReadOnly: () => readOnly,
        isDestructive: () => !readOnly,
        execute: async (args: any, context: any) => {
          mcpMockState.engineExecutes.push({ name, workspaceRoot: options.workspaceRoot, args, context })
          return `executed:${name}`
        },
      })
      const registry = {
        tools: [
          makeTool('mcp__ro__echo', 'ro', 'echo', true),
          makeTool('mcp__rw__write', 'rw', 'write', false),
        ],
        getAllTools: () => registry.tools,
        getTool: (name: string) => registry.tools.find((t: any) => t.name === name),
        registerTool: (tool: any) => {
          registry.tools = [...registry.tools.filter((t: any) => t.name !== tool.name), tool]
        },
        unregisterTool: () => true,
      }
      const manager = {
        workspaceRoot: options.workspaceRoot,
        refreshIfChanged: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      }
      mcpMockState.managers.set(registry, manager)
      ee.getWorkspaceRoot = () => options.workspaceRoot
      ee.setConversationHistory = () => {}
      ee.getConversationHistory = () => []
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
      ee.setExecutionContext = () => {}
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
        // J2AP/J2AI-07: tests hold a turn open while exercising turn-active mcp.catsCall.
        const gate = mcpMockState.runGates.get(options.sessionId)
        if (gate) await gate.promise
        ee.emit('event', { type: 'message_delta', delta: `ack:${prompt}` })
        status = 'idle'
        ee.emit('event', { type: 'status_change', status: 'completed' })
        return { reason: 'completed' }
      }
      return ee
    },
  }
})

describe('J2Y mcp.catsCall permission gate (host entry)', () => {
  it('requires run/cat/workspace-bound permission context and reuses the AgentHost MCP policy matrix', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'j2y-cats-call-gate-'))
    const workspaceDir = join(tempRoot, 'ws')
    const sessionDir = join(tempRoot, 'sessions')
    const indexDir = join(tempRoot, 'index')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })

    const EPOCH = 'j2y-gate-epoch'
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
        for (const item of msg.batch) emittedEvents.push({ sessionId: item.sessionId, event: item.event })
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
    const waitForTurnCompletion = async (sessionId: string, fromIndex = 0): Promise<void> => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const done = emittedEvents.slice(fromIndex).some(
          e =>
            e.sessionId === sessionId &&
            e.event?.type === 'status_change' &&
            ['completed', 'error', 'idle'].includes(e.event.status)
        )
        if (done) return
        await new Promise(r => setTimeout(r, 15))
      }
      throw new Error(`Timed out waiting for turn completion on ${sessionId}`)
    }
    const holdRun = (sessionId: string): (() => void) => {
      let release!: () => void
      const promise = new Promise<void>(resolve => {
        release = resolve
      })
      mcpMockState.runGates.set(sessionId, { promise, release })
      return () => {
        mcpMockState.runGates.delete(sessionId)
        release()
      }
    }

    process.env.NEXUS_HOST_EPOCH = EPOCH
    process.env.NEXUS_HOST_SMOKE = '1'
    ;(process as any).parentPort = fakePort
    try {
      await import('../../src/main/host/entry')
      await callHost('init', {
        sessionDir,
        indexDir,
        workspaceRoot: workspaceDir,
        providerConfig: { providers: [], activeProviderId: '', activeModel: '' },
      })

      // 1) Controlled mode + strict allowlist: shared matrix returns `ask` for
      // every MCP tool; the legacy one-shot RPC has no approval channel -> fail closed.
      const controlledMark = emittedEvents.length
      const releaseControlled = holdRun('gate-controlled')
      await callHost('turn.submit', {
        sessionId: 'gate-controlled',
        prompt: 'one',
        workspace: workspaceDir,
        executionScopeId: 'cat-p',
        executionRunId: 'run-p',
        catsPermissionMode: 'controlled',
        allowedMcpTools: [
          { server: 'ro', tool: 'echo', readOnly: true },
          { server: 'rw', tool: 'write', readOnly: false },
        ],
        toolAllowlist: ['mcp__ro__echo', 'mcp__rw__write'],
      })
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-p',
          cat_id: 'cat-p',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/requires approval in Cats controlled mode.*no approval channel/)
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__rw__write',
          run_id: 'run-p',
          cat_id: 'cat-p',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/requires approval in Cats controlled mode/)
      expect(mcpMockState.engineExecutes).toHaveLength(0)
      releaseControlled()
      await waitForTurnCompletion('gate-controlled', controlledMark)
      // J2AP/J2AI-07: once the turn ends its binding is no longer active.
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-p',
          cat_id: 'cat-p',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/permission context/)

      // 2) read_only mode: catalog read-only allowlisted tool auto-allows, while an
      // allowlisted tool not marked readOnly is denied by the same shared matrix.
      const readOnlyMark = emittedEvents.length
      const releaseReadOnly = holdRun('gate-readonly')
      await callHost('turn.submit', {
        sessionId: 'gate-readonly',
        prompt: 'two',
        workspace: workspaceDir,
        executionScopeId: 'cat-ro',
        executionRunId: 'run-ro',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [
          { server: 'ro', tool: 'echo', readOnly: true },
          { server: 'rw', tool: 'write', readOnly: false },
        ],
        toolAllowlist: ['mcp__ro__echo', 'mcp__rw__write'],
      })
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__rw__write',
          run_id: 'run-ro',
          cat_id: 'cat-ro',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/not catalog read-only/)
      expect(mcpMockState.engineExecutes).toHaveLength(0)

      const allowed = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__ro__echo',
        arguments: { msg: 'ok' },
        run_id: 'run-ro',
        cat_id: 'cat-ro',
        workspace_path: workspaceDir,
        tool_call_id: 'tc-ro',
      })
      expect(allowed.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes).toHaveLength(1)
      expect(mcpMockState.engineExecutes[0]).toMatchObject({
        name: 'mcp__ro__echo',
        args: { msg: 'ok' },
        context: { workspaceRoot: workspaceDir, sessionId: 'cats-tool-rpc', toolCallId: 'tc-ro' },
      })

      // Missing binding fields / wrong cat / wrong workspace are rejected as context errors.
      await expect(callHost('mcp.catsCall', { name: 'mcp__ro__echo', workspace_path: workspaceDir })).rejects.toThrow(/permission context/)
      await expect(
        callHost('mcp.catsCall', { name: 'mcp__ro__echo', run_id: 'run-ro', workspace_path: workspaceDir })
      ).rejects.toThrow(/permission context/)
      await expect(
        callHost('mcp.catsCall', { name: 'mcp__ro__echo', run_id: 'run-ro', cat_id: 'cat-wrong', workspace_path: workspaceDir })
      ).rejects.toThrow(/permission context/)
      await expect(
        callHost('mcp.catsCall', { name: 'mcp__ro__echo', run_id: 'run-ro', cat_id: 'cat-ro', workspace_path: tempRoot })
      ).rejects.toThrow(/workspace is not bound/)
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-ro',
          runId: 'run-other',
          cat_id: 'cat-ro',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/conflicting run_id/)
      expect(mcpMockState.engineExecutes).toHaveLength(1)
      releaseReadOnly()
      await waitForTurnCompletion('gate-readonly', readOnlyMark)
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-ro',
          cat_id: 'cat-ro',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/permission context/)

      // 3) PermissionEngine step-0 toolAllowlist is mirrored: allowlisted MCP tool
      // absent from the run's toolAllowlist is denied before execution.
      const allowlistMark = emittedEvents.length
      const releaseAllowlist = holdRun('gate-tool-allowlist')
      await callHost('turn.submit', {
        sessionId: 'gate-tool-allowlist',
        prompt: 'three',
        workspace: workspaceDir,
        executionScopeId: 'cat-tl',
        executionRunId: 'run-tl',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [{ server: 'ro', tool: 'echo', readOnly: true }],
        toolAllowlist: ['mcp__something_else'],
      })
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-tl',
          cat_id: 'cat-tl',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/not in the active tool allowlist/)
      expect(mcpMockState.engineExecutes).toHaveLength(1)
      releaseAllowlist()
      await waitForTurnCompletion('gate-tool-allowlist', allowlistMark)

      // 4) Non-allowlist legacy matrix (allowedMcpTools undefined): read-only tool is
      // allowed in controlled mode, non-readOnly tool still requires approval -> denied.
      const legacyMark = emittedEvents.length
      const releaseLegacy = holdRun('gate-legacy-matrix')
      await callHost('turn.submit', {
        sessionId: 'gate-legacy-matrix',
        prompt: 'four',
        workspace: workspaceDir,
        executionScopeId: 'cat-legacy',
        executionRunId: 'run-legacy',
        catsPermissionMode: 'controlled',
      })
      const legacyAllowed = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__ro__echo',
        run_id: 'run-legacy',
        cat_id: 'cat-legacy',
        workspace_path: workspaceDir,
      })
      expect(legacyAllowed.result).toBe('executed:mcp__ro__echo')
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__rw__write',
          run_id: 'run-legacy',
          cat_id: 'cat-legacy',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/requires approval in Cats controlled mode/)
      expect(mcpMockState.engineExecutes).toHaveLength(2)
      releaseLegacy()
      await waitForTurnCompletion('gate-legacy-matrix', legacyMark)

      // 4b) A new Cats turn on the same session replaces the previous binding;
      // while the new turn is active, the old run_id can no longer execute.
      const rerunMark = emittedEvents.length
      const releaseRerun = holdRun('gate-legacy-matrix')
      await callHost('turn.submit', {
        sessionId: 'gate-legacy-matrix',
        prompt: 'four-b',
        workspace: workspaceDir,
        executionScopeId: 'cat-legacy-2',
        executionRunId: 'run-legacy-2',
        catsPermissionMode: 'controlled',
      })
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-legacy',
          cat_id: 'cat-legacy',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/permission context/)
      const newRunAllowed = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__ro__echo',
        run_id: 'run-legacy-2',
        cat_id: 'cat-legacy-2',
        workspace_path: workspaceDir,
      })
      expect(newRunAllowed.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes).toHaveLength(3)
      releaseRerun()
      await waitForTurnCompletion('gate-legacy-matrix', rerunMark)

      // 5) A later non-Cats submission replacing the session engine clears the
      // previous run binding (stale run_id can no longer execute).
      const nonCatsMark = emittedEvents.length
      await callHost('turn.submit', { sessionId: 'gate-legacy-matrix', prompt: 'five', workspace: workspaceDir })
      await waitForTurnCompletion('gate-legacy-matrix', nonCatsMark)
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-legacy-2',
          cat_id: 'cat-legacy-2',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/permission context/)
      expect(mcpMockState.engineExecutes).toHaveLength(3)

      await callHost('shutdown').catch(() => undefined)
    } finally {
      delete (process as any).parentPort
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})

describe('J2Y CatsToolBroker defensive MCP binding', () => {
  it('forwards run/cat/permission context to the MCP bridge and denies MCP requests without workspace binding', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'j2y-broker-binding-'))
    try {
      const callTool = vi.fn(async () => 'ok')
      const listTools = vi.fn(async () => [
        {
          name: 'mcp__srv__lookup',
          server_name: 'srv',
          tool_name: 'lookup',
          description: 'lookup',
          annotations: { readOnlyHint: true },
          read_only: true,
          destructive: false,
        },
      ])
      const broker = new CatsToolBroker({ mcpBridge: { listTools, callTool } })
      const deadline = new Date(Date.now() + 60_000).toISOString()
      const okRes = await broker.execute({
        request_id: 'req-ok',
        run_id: 'run-1',
        cat_id: 'cat-1',
        workspace_path: workspaceDir,
        permission_mode: 'read_only',
        tool_id: 'mcp__srv__lookup',
        arguments: { q: 'x' },
        tool_call_id: 'tc-1',
        deadline,
      })
      expect(okRes.status).toBe('ok')
      expect(callTool).toHaveBeenCalledTimes(1)
      expect(callTool).toHaveBeenCalledWith('mcp__srv__lookup', { q: 'x' }, {
        workspaceRoot: expect.any(String),
        toolCallId: 'tc-1',
        runId: 'run-1',
        catId: 'cat-1',
        permissionMode: 'read_only',
      })

      callTool.mockClear()
      const denied = await broker.execute({
        request_id: 'req-no-ws',
        run_id: 'run-1',
        cat_id: 'cat-1',
        permission_mode: 'read_only',
        tool_id: 'mcp__srv__lookup',
        arguments: { q: 'x' },
        deadline,
      })
      expect(denied.status).toBe('denied')
      expect(callTool).not.toHaveBeenCalled()
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true })
    }
  })
})

describe('WP3 mcp.catsCall acts_for / explicit policy rule negatives', () => {
  it('refuses mcp.catsCall when the acts_for row is missing (forged payload cannot help) and when an explicit deny rule matches', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wp3-cats-call-negatives-'))
    const workspaceDir = join(tempRoot, 'ws')
    const sessionDir = join(tempRoot, 'sessions')
    const indexDir = join(tempRoot, 'index')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })
    const EPOCH = 'wp3-cats-call-negatives-epoch'
    const fakePort = new EventEmitter() as EventEmitter & { postMessage: (msg: any) => void }
    const pendingResponses = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
    fakePort.postMessage = (msg: HostMessage) => {
      if (msg.type === 'response') {
        const entry = pendingResponses.get(msg.requestId)
        if (!entry) return
        pendingResponses.delete(msg.requestId)
        if (msg.error) entry.reject(Object.assign(new Error(msg.error.message), msg.error))
        else entry.resolve(msg.result)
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
    const holdRun = (sessionId: string): (() => void) => {
      let release!: () => void
      const promise = new Promise<void>(resolve => {
        release = resolve
      })
      mcpMockState.runGates.set(sessionId, { promise, release })
      return () => {
        mcpMockState.runGates.delete(sessionId)
        release()
      }
    }

    process.env.NEXUS_HOST_EPOCH = EPOCH
    process.env.NEXUS_HOST_SMOKE = '1'
    ;(process as any).parentPort = fakePort
    const proto = EventEmitter.prototype as any
    const hadProto = Object.prototype.hasOwnProperty.call(proto, 'getPermissionEngine')
    const prevProto = proto.getPermissionEngine
    try {
      // Fresh module instance so entry binds its port listener to THIS fakePort
      // (the module-level listener from the first describe stays on its own port).
      vi.resetModules()
      await import('../../src/main/host/entry')
      await callHost('init', {
        sessionDir,
        indexDir,
        workspaceRoot: workspaceDir,
        providerConfig: { providers: [], activeProviderId: '', activeModel: '' },
      })

      // A) acts_for row deleted out from under a live binding -> fail closed before any tool execution.
      const releaseMissing = holdRun('gate-missing-acts')
      await callHost('turn.submit', {
        sessionId: 'gate-missing-acts',
        prompt: 'missing row',
        workspace: workspaceDir,
        executionScopeId: 'cat-missing',
        executionRunId: 'run-missing',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [{ server: 'ro', tool: 'echo', readOnly: true }],
        toolAllowlist: ['mcp__ro__echo'],
      })
      const metaDb = join(indexDir, '..', 'cats', 'host_meta.db')
      const { DatabaseSync } = await import('node:sqlite')
      const raw = new DatabaseSync(metaDb)
      const deleted = raw.prepare('DELETE FROM bot_conversation_acts_for WHERE session_id = ?').run('gate-missing-acts')
      raw.close()
      expect(Number(deleted.changes)).toBe(1)
      const executesBefore = mcpMockState.engineExecutes.length
      const refused = await callHost('mcp.catsCall', {
        name: 'mcp__ro__echo',
        run_id: 'run-missing',
        cat_id: 'cat-missing',
        workspace_path: workspaceDir,
        actsFor: 'owner',
        acts_for: 'owner',
      }).then(() => null, (e: any) => e)
      expect(refused).toBeTruthy()
      expect(refused.code).toBe('RPC_REFUSED')
      expect(refused.message).toBe('RPC access refused')
      expect(JSON.stringify(refused)).not.toMatch(/acts_for|missing|owner_only/)
      expect(mcpMockState.engineExecutes.length).toBe(executesBefore)
      releaseMissing()

      // B) explicit deny rule on the live PermissionEngine overrides the allowlist shortcut.
      const { PermissionEngine } = await import('../../src/main/agent/permissions/PermissionEngine')
      const denyPe = new PermissionEngine({
        rules: [{ ruleStr: 'mcp__ro__echo', behavior: 'deny', source: 'user' }],
      })
      proto.getPermissionEngine = () => denyPe
      const releaseDeny = holdRun('gate-deny-rule')
      await callHost('turn.submit', {
        sessionId: 'gate-deny-rule',
        prompt: 'deny rule',
        workspace: workspaceDir,
        executionScopeId: 'cat-deny',
        executionRunId: 'run-deny',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [{ server: 'ro', tool: 'echo', readOnly: true }],
        toolAllowlist: ['mcp__ro__echo'],
      })
      const beforeDeny = mcpMockState.engineExecutes.length
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-deny',
          cat_id: 'cat-deny',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/denied by explicit policy rule/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeDeny)
      releaseDeny()

      await callHost('shutdown').catch(() => undefined)
    } finally {
      if (hadProto) proto.getPermissionEngine = prevProto
      else delete proto.getPermissionEngine
      delete (process as any).parentPort
      rmSync(tempRoot, { recursive: true, force: true })
    }
  }, 20000)
})

describe('WP6B mcp.catsCall explicit deny rules match the real tool arguments', () => {
  it('hits argument-scoped deny rules via the RPC arguments object, leaves non-matches to the matrix, and tolerates malformed rules / engine failures as before', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wp6b-cats-call-arg-deny-'))
    const workspaceDir = join(tempRoot, 'ws')
    const sessionDir = join(tempRoot, 'sessions')
    const indexDir = join(tempRoot, 'index')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })
    const EPOCH = 'wp6b-cats-call-arg-deny-epoch'
    const fakePort = new EventEmitter() as EventEmitter & { postMessage: (msg: any) => void }
    const pendingResponses = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
    fakePort.postMessage = (msg: HostMessage) => {
      if (msg.type === 'response') {
        const entry = pendingResponses.get(msg.requestId)
        if (!entry) return
        pendingResponses.delete(msg.requestId)
        if (msg.error) entry.reject(Object.assign(new Error(msg.error.message), msg.error))
        else entry.resolve(msg.result)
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
    const callError = async (method: string, params: unknown): Promise<any> =>
      callHost(method, params).then(() => null, (e: any) => e)
    const releases: Array<() => void> = []
    const holdRun = (sessionId: string): void => {
      let release!: () => void
      const promise = new Promise<void>(resolve => {
        release = resolve
      })
      mcpMockState.runGates.set(sessionId, { promise, release })
      releases.push(() => {
        mcpMockState.runGates.delete(sessionId)
        release()
      })
    }

    process.env.NEXUS_HOST_EPOCH = EPOCH
    process.env.NEXUS_HOST_SMOKE = '1'
    ;(process as any).parentPort = fakePort
    const proto = EventEmitter.prototype as any
    const hadProto = Object.prototype.hasOwnProperty.call(proto, 'getPermissionEngine')
    const prevProto = proto.getPermissionEngine
    let activePe: any
    try {
      vi.resetModules()
      await import('../../src/main/host/entry')
      await callHost('init', {
        sessionDir,
        indexDir,
        workspaceRoot: workspaceDir,
        providerConfig: { providers: [], activeProviderId: '', activeModel: '' },
      })

      const { PermissionEngine } = await import('../../src/main/agent/permissions/PermissionEngine')
      proto.getPermissionEngine = () => activePe

      // read_only run: allowlisted readOnly echo auto-allows, rw write is denied by the matrix.
      holdRun('wp6b-ro')
      await callHost('turn.submit', {
        sessionId: 'wp6b-ro',
        prompt: 'wp6b read only',
        workspace: workspaceDir,
        executionScopeId: 'cat-wp6b-ro',
        executionRunId: 'run-wp6b-ro',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [
          { server: 'ro', tool: 'echo', readOnly: true },
          { server: 'rw', tool: 'write', readOnly: false },
        ],
        toolAllowlist: ['mcp__ro__echo', 'mcp__rw__write'],
      })
      const roCall = (extra: Record<string, unknown>) =>
        callHost('mcp.catsCall', {
          name: 'mcp__ro__echo',
          run_id: 'run-wp6b-ro',
          cat_id: 'cat-wp6b-ro',
          workspace_path: workspaceDir,
          ...extra,
        })

      // A1) Argument-scoped deny rules hit using the real `arguments` object
      // (file_path is what matchesPermissionRule reads for specifier rules).
      activePe = new PermissionEngine({
        rules: [
          { ruleStr: 'mcp__ro__echo(**/secrets/**)', behavior: 'deny', source: 'userSettings' },
          { ruleStr: 'mcp__ro__echo(private/**)', behavior: 'deny', source: 'projectSettings' },
        ],
      })
      const beforeA = mcpMockState.engineExecutes.length
      const deniedByPath = await callError('mcp.catsCall', {
        name: 'mcp__ro__echo',
        arguments: { file_path: '/ws/secrets/token.txt', note: 'keep' },
        run_id: 'run-wp6b-ro',
        cat_id: 'cat-wp6b-ro',
        workspace_path: workspaceDir,
      })
      expect(deniedByPath).toBeTruthy()
      expect(deniedByPath.code).toBe('CATS_MCP_DENIED')
      expect(deniedByPath.message).toMatch(/denied by explicit policy rule \(userSettings\)/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeA)

      // Alternative file-like argument field (`path`) also works.
      const deniedByAltPath = await callError('mcp.catsCall', {
        name: 'mcp__ro__echo',
        arguments: { path: 'private/key.pem' },
        run_id: 'run-wp6b-ro',
        cat_id: 'cat-wp6b-ro',
        workspace_path: workspaceDir,
      })
      expect(deniedByAltPath?.code).toBe('CATS_MCP_DENIED')
      expect(deniedByAltPath?.message).toMatch(/denied by explicit policy rule \(projectSettings\)/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeA)

      // A2) Same tool + different arguments that do not match the deny rule:
      // falls through to the allowlist/matrix and executes with the real args.
      const allowedRes = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__ro__echo',
        arguments: { file_path: '/ws/public/readme.md', n: 1 },
        run_id: 'run-wp6b-ro',
        cat_id: 'cat-wp6b-ro',
        workspace_path: workspaceDir,
      })
      expect(allowedRes.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes.length).toBe(beforeA + 1)
      expect(mcpMockState.engineExecutes[beforeA].args).toEqual({ file_path: '/ws/public/readme.md', n: 1 })

      // A3) Non-object `arguments` is coerced to {} before policy matching (cannot
      // smuggle a path via array/string) -> specifier rule does not hit, matrix allows.
      const beforeA3 = mcpMockState.engineExecutes.length
      const arrayArgs = await roCall({ arguments: ['/ws/secrets/token.txt'] })
      expect(arrayArgs.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes[beforeA3].args).toEqual({})
      const stringArgs = await roCall({ arguments: '/ws/secrets/token.txt' })
      expect(stringArgs.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes[beforeA3 + 1].args).toEqual({})

      // B) controlled run: same rule scoping distinguishes args for a tool the
      // matrix rejects; non-deny rules do not override the matrix.
      holdRun('wp6b-controlled')
      await callHost('turn.submit', {
        sessionId: 'wp6b-controlled',
        prompt: 'wp6b controlled',
        workspace: workspaceDir,
        executionScopeId: 'cat-wp6b-ctl',
        executionRunId: 'run-wp6b-ctl',
        catsPermissionMode: 'controlled',
        allowedMcpTools: [
          { server: 'ro', tool: 'echo', readOnly: true },
          { server: 'rw', tool: 'write', readOnly: false },
        ],
        toolAllowlist: ['mcp__ro__echo', 'mcp__rw__write'],
      })
      activePe = new PermissionEngine({
        rules: [{ ruleStr: 'mcp__rw__write(**/secrets/**)', behavior: 'deny', source: 'localSettings' }],
      })
      const ctlCall = (args: Record<string, unknown>) =>
        callHost('mcp.catsCall', {
          name: 'mcp__rw__write',
          arguments: args,
          run_id: 'run-wp6b-ctl',
          cat_id: 'cat-wp6b-ctl',
          workspace_path: workspaceDir,
        })
      const beforeB = mcpMockState.engineExecutes.length
      // Non-matching args -> explicit deny rule does not hit -> matrix requires approval.
      const approvalErr = await callError('mcp.catsCall', {
        name: 'mcp__rw__write',
        arguments: { file_path: '/ws/public/out.md' },
        run_id: 'run-wp6b-ctl',
        cat_id: 'cat-wp6b-ctl',
        workspace_path: workspaceDir,
      })
      expect(approvalErr?.code).toBe('CATS_MCP_APPROVAL_REQUIRED')
      expect(approvalErr?.message).toMatch(/requires approval in Cats controlled mode/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeB)
      // Matching args -> explicit deny wins before the matrix.
      const denyErr = await callError('mcp.catsCall', {
        name: 'mcp__rw__write',
        arguments: { file_path: '/ws/secrets/out.md' },
        run_id: 'run-wp6b-ctl',
        cat_id: 'cat-wp6b-ctl',
        workspace_path: workspaceDir,
      })
      expect(denyErr?.code).toBe('CATS_MCP_DENIED')
      expect(denyErr?.message).toMatch(/denied by explicit policy rule \(localSettings\)/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeB)
      // Non-deny rules (allow/ask) never bypass this gate's matrix check.
      activePe = new PermissionEngine({
        rules: [{ ruleStr: 'mcp__rw__write', behavior: 'allow', source: 'userSettings' }],
      })
      const allowRuleStillAsk = await callError('mcp.catsCall', {
        name: 'mcp__rw__write',
        arguments: {},
        run_id: 'run-wp6b-ctl',
        cat_id: 'cat-wp6b-ctl',
        workspace_path: workspaceDir,
      })
      expect(allowRuleStillAsk?.code).toBe('CATS_MCP_APPROVAL_REQUIRED')
      activePe = new PermissionEngine({
        rules: [{ ruleStr: 'mcp__rw__write', behavior: 'ask', source: 'userSettings' }],
      })
      const askRuleStillAsk = await callError('mcp.catsCall', {
        name: 'mcp__rw__write',
        arguments: {},
        run_id: 'run-wp6b-ctl',
        cat_id: 'cat-wp6b-ctl',
        workspace_path: workspaceDir,
      })
      expect(askRuleStillAsk?.code).toBe('CATS_MCP_APPROVAL_REQUIRED')
      expect(mcpMockState.engineExecutes.length).toBe(beforeB)

      // C) Malformed / hostile rules never false-deny or crash: every entry here
      // is malformed, non-deny, or targets another tool; the call still executes.
      activePe = {
        getRules: () => [
          null,
          42,
          'mcp__ro__echo',
          { behavior: 'deny' },
          { behavior: 'deny', ruleStr: 42 },
          { behavior: 'deny', ruleStr: '' },
          { behavior: 'deny', ruleStr: 'mcp__ro__echo([unclosed' },
          { behavior: 'deny', ruleStr: 'mcp__ro__echo(bad)trailing)' },
          { behavior: 'deny', ruleStr: 'mcp__ro__echo(nested(paren))' },
          { behavior: 'deny', ruleStr: 'mcp__ro__OTHER(*)' },
          { behavior: 'allow', ruleStr: 'mcp__ro__echo(**/secrets/**)', source: 'userSettings' },
          { behavior: 'ask', ruleStr: 'mcp__ro__echo(**/secrets/**)', source: 'userSettings' },
          { get behavior() { throw new Error('hostile behavior getter') }, ruleStr: 'mcp__ro__echo', source: 'userSettings' },
        ] as any,
      }
      const beforeC = mcpMockState.engineExecutes.length
      const tolerated = await roCall({ arguments: { file_path: '/ws/secrets/token.txt' } })
      expect(tolerated.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes.length).toBe(beforeC + 1)

      // Matcher exception (non-string file_path makes ruleParser throw) is swallowed
      // as matched=false -> matrix allows, no crash and no false deny.
      activePe = new PermissionEngine({
        rules: [{ ruleStr: 'mcp__ro__echo(**/secrets/**)', behavior: 'deny', source: 'userSettings' }],
      })
      const nonStringPath = await roCall({ arguments: { file_path: 123 } })
      expect(nonStringPath.result).toBe('executed:mcp__ro__echo')

      // D) A matching deny rule whose `source` getter throws still denies (falls back to "policy").
      activePe = {
        getRules: () => [
          {
            ruleStr: 'mcp__ro__echo(**/secrets/**)',
            behavior: 'deny',
            get source(): string {
              throw new Error('source unavailable')
            },
          },
        ],
      }
      const beforeD = mcpMockState.engineExecutes.length
      const brokenSource = await callError('mcp.catsCall', {
        name: 'mcp__ro__echo',
        arguments: { file_path: '/ws/secrets/token.txt' },
        run_id: 'run-wp6b-ro',
        cat_id: 'cat-wp6b-ro',
        workspace_path: workspaceDir,
      })
      expect(brokenSource?.code).toBe('CATS_MCP_DENIED')
      expect(brokenSource?.message).toMatch(/denied by explicit policy rule \(policy\)/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeD)

      // E) Missing getPermissionEngine keeps the pre-existing behavior (no explicit
      // rules -> matrix decides).
      proto.getPermissionEngine = undefined
      const missingAccessorBefore = mcpMockState.engineExecutes.length
      const missingAccessor = await roCall({ arguments: { file_path: '/ws/secrets/token.txt' } })
      expect(missingAccessor.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes.length).toBe(missingAccessorBefore + 1)

      // F) Throwing getPermissionEngine / getRules stays fail-closed (request rejected, nothing executed).
      proto.getPermissionEngine = () => {
        throw new Error('permission engine unavailable')
      }
      const beforeF = mcpMockState.engineExecutes.length
      const engineThrows = await callError('mcp.catsCall', {
        name: 'mcp__ro__echo',
        arguments: { file_path: '/ws/public/readme.md' },
        run_id: 'run-wp6b-ro',
        cat_id: 'cat-wp6b-ro',
        workspace_path: workspaceDir,
      })
      expect(engineThrows).toBeTruthy()
      expect(engineThrows.message).toMatch(/permission engine unavailable/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeF)

      activePe = {
        getRules: () => {
          throw new Error('rule table unavailable')
        },
      }
      proto.getPermissionEngine = () => activePe
      const beforeF2 = mcpMockState.engineExecutes.length
      const rulesThrow = await callError('mcp.catsCall', {
        name: 'mcp__ro__echo',
        arguments: { file_path: '/ws/public/readme.md' },
        run_id: 'run-wp6b-ro',
        cat_id: 'cat-wp6b-ro',
        workspace_path: workspaceDir,
      })
      expect(rulesThrow).toBeTruthy()
      expect(rulesThrow.message).toMatch(/rule table unavailable/)
      expect(mcpMockState.engineExecutes.length).toBe(beforeF2)

      // G) Empty rule table behaves exactly like before (matrix allow).
      activePe = new PermissionEngine({ rules: [] })
      const beforeG = mcpMockState.engineExecutes.length
      const emptyRules = await roCall({ arguments: { file_path: '/ws/public/readme.md' } })
      expect(emptyRules.result).toBe('executed:mcp__ro__echo')
      expect(mcpMockState.engineExecutes.length).toBe(beforeG + 1)

      for (const release of releases) release()
      await callHost('shutdown').catch(() => undefined)
    } finally {
      for (const release of releases) {
        try { release() } catch {}
      }
      await callHost('shutdown').catch(() => undefined)
      if (hadProto) proto.getPermissionEngine = prevProto
      else delete proto.getPermissionEngine
      delete (process as any).parentPort
      try { rmSync(tempRoot, { recursive: true, force: true }) } catch {}
    }
  }, 30000)
})
