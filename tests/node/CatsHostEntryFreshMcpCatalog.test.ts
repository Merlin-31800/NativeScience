import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostMessage } from '../../src/shared/agentHostProtocol'

const mcpMockState = vi.hoisted(() => ({
  managers: new Map<any, any>(),
  ensureCalls: [] as Array<{ workspaceRoot: string; options: any }>,
  connectCalls: [] as Array<{ workspaceRoot: string; options: any }>,
  registered: new WeakSet<object>(),
  failConnect: false,
  failSummary: false,
  closeCalls: [] as any[],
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
  const makeManager = (registry: any, workspaceRoot: string, options: any) => {
    const manager = {
      workspaceRoot,
      options,
      refreshCalls: 0,
      refreshIfChanged: vi.fn(async () => {
        manager.refreshCalls += 1
      }),
      connectAll: vi.fn(async () => ({ connected: [], skipped: [], failed: [], tools: [], close: async () => undefined })),
      reloadServer: vi.fn(async () => 'connected'),
      close: vi.fn(async () => undefined),
    }
    mcpMockState.managers.set(registry, manager)
    return manager
  }
  return {
    ...actual,
    ensureMcpManager: (registry: any, workspaceRoot: string, options?: any) => {
      const existing = mcpMockState.managers.get(registry)
      if (existing && existing.workspaceRoot === workspaceRoot) return existing
      mcpMockState.ensureCalls.push({ workspaceRoot, options })
      return makeManager(registry, workspaceRoot, options)
    },
    getMcpManager: (registry: any) => mcpMockState.managers.get(registry),
    connectMcpServers: async (workspaceRoot: string, registry: any, options?: any) => {
      mcpMockState.connectCalls.push({ workspaceRoot, options })
      if (mcpMockState.failConnect) throw new Error('simulated MCP bootstrap failure')
      if (!mcpMockState.managers.has(registry)) makeManager(registry, workspaceRoot, options)
      if (mcpMockState.failSummary) {
        // Real connectAll() shape: failures are isolated into the summary, not thrown.
        return {
          connected: [],
          skipped: [],
          failed: [{ name: 'fs', error: 'simulated connectAll server failure' }],
          tools: [],
          close: async () => undefined,
        }
      }
      if (!mcpMockState.registered.has(registry)) {
        mcpMockState.registered.add(registry)
        registry.registerTool({
          name: 'mcp__fs__read_file',
          description: 'Read a file from fs server',
          isMcp: true,
          mcpInfo: { serverName: 'fs', toolName: 'read_file' },
          mcpAnnotations: { readOnlyHint: true },
          isReadOnly: () => true,
          isDestructive: () => false,
          execute: async () => 'ok',
        })
      }
      return { connected: ['fs'], skipped: [], failed: [], tools: ['mcp__fs__read_file'], close: async () => undefined }
    },
    closeMcpConnections: async (registry?: any) => {
      mcpMockState.closeCalls.push(registry)
      if (registry && mcpMockState.managers.has(registry)) {
        const manager = mcpMockState.managers.get(registry)
        await manager.close?.()
        mcpMockState.managers.delete(registry)
      }
    },
  }
})

const createdEngines: any[] = []

vi.mock('../../src/main/agent', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: (options: any) => {
      const ee = new EventEmitter() as EventEmitter & Record<string, any>
      let status = 'idle'
      let permissionMode = 'ask'
      let history: unknown[] = []
      const engineTool = {
        name: 'mcp__engine__tool',
        description: 'Engine-owned MCP tool',
        isMcp: true,
        mcpInfo: { serverName: 'engine', toolName: 'tool' },
        mcpAnnotations: { readOnlyHint: false },
        isReadOnly: () => false,
        isDestructive: () => true,
        execute: async () => '',
      }
      const registry = {
        tools: [engineTool],
        getAllTools: () => registry.tools,
        getTool: (name: string) => registry.tools.find(t => t.name === name),
        registerTool: (tool: any) => {
          registry.tools = [...registry.tools.filter(t => t.name !== tool.name), tool]
        },
        unregisterTool: () => true,
      }
      const manager = {
        workspaceRoot: options.workspaceRoot,
        refreshIfChanged: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      }
      mcpMockState.managers.set(registry, manager)
      createdEngines.push({ options, registry })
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
        // J2AP/J2AI-07: keep the turn active while mcp.catsCall is exercised.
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

describe('G6A fresh host Cats MCP catalog bootstrap', () => {
  it('bootstraps real MCP discovery when engines are empty, caches it, fails closed then retries, and prioritizes existing engines', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'g6a-host-mcp-'))
    const workspaceDir = join(tempRoot, 'workspace')
    const sessionDir = join(tempRoot, 'sessions')
    const indexDir = join(tempRoot, 'index')
    mkdirSync(join(workspaceDir, '.agents', 'skills', 'g6a-probe'), { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })
    writeFileSync(
      join(workspaceDir, '.agents', 'skills', 'g6a-probe', 'SKILL.md'),
      '---\nname: g6a-probe\ndescription: Fresh host catalog probe\n---\nSECRET BODY\n'
    )

    const EPOCH = 'g6a-entry-epoch'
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

      // Fresh host: zero engines.
      const healthBefore = await callHost<{ sessions: number }>('health')
      expect(healthBefore.sessions).toBe(0)

      // Fresh host skills catalog still works before any engine exists.
      const skillsRes = await callHost<{ skills: Array<{ name: string; description: string }> }>('skills.catsCatalog')
      const probe = skillsRes.skills.find(s => s.name === 'g6a-probe')
      expect(probe).toEqual({ name: 'g6a-probe', description: 'Fresh host catalog probe' })

      // First bootstrap attempt fails -> existing [] semantics, no poisoned cache.
      mcpMockState.failConnect = true
      const failedTools = await callHost<{ tools: any[] }>('mcp.catsTools')
      expect(failedTools.tools).toEqual([])
      expect(mcpMockState.connectCalls).toHaveLength(1)
      expect(mcpMockState.connectCalls[0].workspaceRoot).toBe(workspaceDir)
      expect(mcpMockState.connectCalls[0].options?.scopes).toEqual(['project', 'user'])
      expect(mcpMockState.ensureCalls[0]?.options?.scopes).toEqual(['project', 'user'])

      // H1E P1-1: real connectAll() failure shape resolves with a failed summary
      // (no usable connection/tool). It must still clean the cache/manager and
      // let the next request reconnect from scratch.
      mcpMockState.failConnect = false
      mcpMockState.failSummary = true
      const failedSummaryTools = await callHost<{ tools: any[] }>('mcp.catsTools')
      expect(failedSummaryTools.tools).toEqual([])
      expect(mcpMockState.connectCalls).toHaveLength(2)
      expect(mcpMockState.closeCalls.length).toBeGreaterThanOrEqual(2)

      // J2Y/NEW-01: a fresh host has no run/cat/workspace permission context, so
      // mcp.catsCall fails closed BEFORE touching bootstrap/MCP connections.
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__fs__read_file',
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/permission context/)
      expect(mcpMockState.connectCalls).toHaveLength(2)
      expect(mcpMockState.closeCalls.length).toBeGreaterThanOrEqual(2)

      // Retry succeeds: bootstrap registry now yields real tool metadata (no engine created).
      mcpMockState.failSummary = false
      const freshTools = await callHost<{ tools: any[] }>('mcp.catsTools')
      expect(freshTools.tools).toHaveLength(1)
      expect(freshTools.tools[0]).toMatchObject({
        name: 'mcp__fs__read_file',
        server_name: 'fs',
        tool_name: 'read_file',
        read_only: true,
        destructive: false,
      })
      expect(mcpMockState.connectCalls).toHaveLength(3)
      expect(mcpMockState.closeCalls.length).toBeGreaterThanOrEqual(2)
      expect((await callHost<{ sessions: number }>('health')).sessions).toBe(0)

      // Even after a successful bootstrap, fresh-host execution is denied without a bound run.
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__fs__read_file',
          arguments: { path: 'probe.txt' },
          workspace_path: workspaceDir,
        })
      ).rejects.toThrow(/permission context/)
      expect(mcpMockState.connectCalls).toHaveLength(3)

      // Create a Cats-bound engine: mcp.catsCall now requires the matching
      // run_id/cat_id/workspace + allowlist permission context captured at submit.
      // J2AP/J2AI-07: hold the turn open so the binding is active for the calls below.
      const turnMark = emittedEvents.length
      const releaseTurn = holdRun('engine-session-1')
      await callHost('turn.submit', {
        sessionId: 'engine-session-1',
        prompt: 'hello',
        workspace: workspaceDir,
        executionScopeId: 'cat-g6a',
        executionRunId: 'run-g6a',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [{ server: 'fs', tool: 'read_file', readOnly: true }],
        toolAllowlist: ['mcp__fs__read_file'],
      })
      expect(createdEngines).toHaveLength(1)

      // Unbound / mismatched cat id is rejected fail-closed without execution.
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__fs__read_file',
          arguments: { path: 'probe.txt' },
          workspace_path: workspaceDir,
          run_id: 'run-g6a',
          cat_id: 'cat-other',
        })
      ).rejects.toThrow(/permission context/)

      // Retried bootstrap is executable through the same workspace-scoped path when bound.
      const freshExecute = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read_file',
        arguments: { path: 'probe.txt' },
        workspace_path: workspaceDir,
        run_id: 'run-g6a',
        cat_id: 'cat-g6a',
      })
      expect(freshExecute.result).toBe('ok')
      expect(mcpMockState.connectCalls).toHaveLength(3)

      // Subsequent catalog RPC reuses cached bootstrap (no extra connect).
      const cachedTools = await callHost<{ tools: any[] }>('mcp.catsTools')
      expect(cachedTools.tools).toHaveLength(1)
      expect(mcpMockState.connectCalls).toHaveLength(3)

      // Existing engine path takes priority and is not replaced by bootstrap.
      const engineTools = await callHost<{ tools: any[] }>('mcp.catsTools')
      expect(engineTools.tools).toHaveLength(1)
      expect(engineTools.tools[0]).toMatchObject({
        name: 'mcp__engine__tool',
        server_name: 'engine',
        tool_name: 'tool',
        read_only: false,
        destructive: true,
      })
      expect(engineTools.tools.some(t => t.name === 'mcp__fs__read_file')).toBe(false)
      expect(mcpMockState.connectCalls).toHaveLength(3)

      // J2AP/J2AI-07: after the turn ends the bound context expires.
      releaseTurn()
      await waitForTurnCompletion('engine-session-1', turnMark)
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__fs__read_file',
          arguments: { path: 'probe.txt' },
          workspace_path: workspaceDir,
          run_id: 'run-g6a',
          cat_id: 'cat-g6a',
        })
      ).rejects.toThrow(/permission context/)

      await callHost('shutdown').catch(() => undefined)
      // Shutdown closes bootstrap registry connections (and engine registry closes via engine dispose path).
      expect(mcpMockState.closeCalls.some(r => r !== createdEngines[0].registry)).toBe(true)
    } finally {
      delete (process as any).parentPort
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})