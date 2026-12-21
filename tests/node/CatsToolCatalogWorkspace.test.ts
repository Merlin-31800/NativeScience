import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostMessage } from '../../src/shared/agentHostProtocol'
import {
  CatsSidecarManager,
  parseCatsCatalogWorkspacePath,
  type CatsChildProcessLike,
} from '../../src/main/cats/CatsSidecarManager'

const mcpMockState = vi.hoisted(() => ({
  managers: new Map<any, any>(),
  ensureCalls: [] as Array<{ workspaceRoot: string; options: any }>,
  connectCalls: [] as Array<{ workspaceRoot: string; options: any }>,
  registered: new WeakSet<object>(),
  closeCalls: [] as any[],
  bootstrapExecutes: [] as Array<{ workspaceRoot: string; args: any; context: any }>,
  engineExecutes: [] as Array<{ workspaceRoot: string; args: any; context: any }>,
  partialFailureWorkspaces: new Set<string>(),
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
      if (!mcpMockState.managers.has(registry)) makeManager(registry, workspaceRoot, options)
      if (mcpMockState.partialFailureWorkspaces.has(workspaceRoot)) {
        if (!mcpMockState.registered.has(registry)) {
          mcpMockState.registered.add(registry)
          registry.registerTool({
            name: 'mcp__partial__ok',
            description: 'Partial-success MCP tool',
            isMcp: true,
            mcpInfo: { serverName: 'partial', toolName: 'ok' },
            mcpAnnotations: { readOnlyHint: true },
            isReadOnly: () => true,
            isDestructive: () => false,
            execute: async () => 'partial:ok',
          })
        }
        return {
          connected: ['partial'],
          skipped: [],
          failed: [{ name: 'broken', error: 'simulated partial failure' }],
          tools: ['mcp__partial__ok'],
          close: async () => undefined,
        }
      }
      if (!mcpMockState.registered.has(registry)) {
        mcpMockState.registered.add(registry)
        const leaf = workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || 'root'
        const server = leaf.replace(/[^A-Za-z0-9_-]/g, '_')
        registry.registerTool({
          name: `mcp__${server}__read`,
          description: `Read tool for ${leaf}`,
          isMcp: true,
          mcpInfo: { serverName: leaf, toolName: 'read' },
          mcpAnnotations: { readOnlyHint: true },
          isReadOnly: () => true,
          isDestructive: () => false,
          execute: async (args: any, context: any) => {
            mcpMockState.bootstrapExecutes.push({ workspaceRoot, args, context })
            return `bootstrap:${workspaceRoot}`
          },
        })
      }
      return { connected: [], skipped: [], failed: [], tools: [], close: async () => undefined }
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
        name: 'mcp__fs__read',
        description: 'Engine-owned same-named MCP tool',
        isMcp: true,
        mcpInfo: { serverName: 'fs', toolName: 'read' },
        mcpAnnotations: { readOnlyHint: true },
        isReadOnly: () => true,
        isDestructive: () => false,
        execute: async (args: any, context: any) => {
          mcpMockState.engineExecutes.push({ workspaceRoot: options.workspaceRoot, args, context })
          return `engine:${options.workspaceRoot}`
        },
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

class FakeChild extends EventEmitter implements CatsChildProcessLike {
  pid = 6262
  stdout = new Readable({ read() {} })
  stderr = new Readable({ read() {} })
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
  pushStdout(line: string): void {
    this.stdout.push(`${line}\n`)
  }
}

describe('H1A workspacePath validation + CatsSidecarManager tool-catalog passthrough', () => {
  it('parses workspacePath strictly: absent/empty fallback, absolute/drive valid, malformed invalid', () => {
    expect(parseCatsCatalogWorkspacePath(undefined)).toEqual({ valid: true })
    expect(parseCatsCatalogWorkspacePath(null)).toEqual({ valid: true })
    expect(parseCatsCatalogWorkspacePath('')).toEqual({ valid: true })
    expect(parseCatsCatalogWorkspacePath('   ')).toEqual({ valid: true })
    expect(parseCatsCatalogWorkspacePath('  D:\\repo  ')).toEqual({ valid: true, workspacePath: 'D:\\repo' })
    expect(parseCatsCatalogWorkspacePath('/workspace/a')).toEqual({ valid: true, workspacePath: '/workspace/a' })
    expect(parseCatsCatalogWorkspacePath('C:/repo')).toEqual({ valid: true, workspacePath: 'C:/repo' })
    expect(parseCatsCatalogWorkspacePath('\\\\server\\share')).toEqual({ valid: true, workspacePath: '\\\\server\\share' })
    expect(parseCatsCatalogWorkspacePath(42)).toEqual({ valid: false })
    expect(parseCatsCatalogWorkspacePath({ path: 'D:\\repo' })).toEqual({ valid: false })
    expect(parseCatsCatalogWorkspacePath('relative/path')).toEqual({ valid: false })
    expect(parseCatsCatalogWorkspacePath('C:relative')).toEqual({ valid: false })
    expect(parseCatsCatalogWorkspacePath('D:\\bad\u0000path')).toEqual({ valid: false })
    expect(parseCatsCatalogWorkspacePath('D:\\bad\npath')).toEqual({ valid: false })
    expect(parseCatsCatalogWorkspacePath('D:\\' + 'x'.repeat(4096))).toEqual({ valid: false })
  })

  it('forwards workspacePath to broker.listMcpTools and skill bridge, defaults on empty, and 400s invalid', async () => {
    const children: FakeChild[] = []
    const spawnMock = vi.fn((_command: string, _args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
      const child = new FakeChild()
      children.push(child)
      ;(child as any).__env = spawnOptions.env
      return child
    })
    const listMcpTools = vi.fn(async (_permissionMode?: string, workspacePath?: string) => [
      {
        name: 'mcp__srv__t',
        server_name: 'srv',
        tool_name: 't',
        description: '',
        read_only: true,
        destructive: false,
      },
    ])
    const fakeBroker = { listMcpTools, execute: vi.fn() }
    const listSkills = vi.fn(async (_workspacePath?: string) => [
      { name: 'demo', description: 'Demo skill', body: 'SECRET' },
    ])
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ token: 'tok', csrf: 'csrf', session: { id: 's' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ) as unknown as typeof fetch
    const manager = new CatsSidecarManager({
      dataDir: 'D:\\Temp\\cats-h1a-test',
      configPath: 'D:\\Temp\\cats-h1a-test\\agent-config.json',
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      catsRepoPath: 'D:\\workspace\\nexuscode\\cats',
      spawnFn: spawnMock as any,
      fetchFn,
      killTreeFn: async () => undefined,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      toolBroker: fakeBroker as any,
      skillCatalogBridge: { listSkills },
    })
    try {
      const started = manager.ensureStarted()
      const deadline = Date.now() + 3000
      while (children.length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
      const child = children[0]
      child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
      expect((await started).state).toBe('ready')
      const env = (child as any).__env as NodeJS.ProcessEnv
      const catalogUrl = env.CATS_TOOL_RPC_CATALOG_URL!
      const token = env.CATS_TOOL_RPC_TOKEN!
      const post = (body: unknown) =>
        fetch(catalogUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      // Explicit workspacePath reaches both bridges.
      const resB = await post({ permission_mode: 'read_only', workspacePath: '  D:\\ws-b  ' })
      expect(resB.status).toBe(200)
      const bodyB = await resB.json()
      expect(bodyB).toEqual({
        tools: [expect.objectContaining({ name: 'mcp__srv__t', read_only: true })],
        skills: [{ name: 'demo', description: 'Demo skill' }],
      })
      expect(listMcpTools).toHaveBeenLastCalledWith('read_only', 'D:\\ws-b')
      expect(listSkills).toHaveBeenLastCalledWith('D:\\ws-b')
      expect(JSON.stringify(bodyB)).not.toContain('SECRET')

      // Missing workspacePath keeps legacy calls (no extra argument behavior changes).
      listMcpTools.mockClear()
      listSkills.mockClear()
      const resDefault = await post({ permission_mode: 'read_only' })
      expect(resDefault.status).toBe(200)
      expect(listMcpTools).toHaveBeenCalledWith('read_only')
      expect(listMcpTools.mock.calls[0]).toEqual(['read_only'])
      expect(listSkills.mock.calls[0]).toEqual([])

      // Empty/whitespace workspacePath falls back to default (treated as absent).
      listMcpTools.mockClear()
      listSkills.mockClear()
      const resEmpty = await post({ workspacePath: '   ' })
      expect(resEmpty.status).toBe(200)
      expect(listMcpTools.mock.calls[0]).toEqual([undefined])
      expect(listSkills.mock.calls[0]).toEqual([])

      // Malformed workspacePath fails closed with 400 and never touches bridges.
      listMcpTools.mockClear()
      listSkills.mockClear()
      for (const bad of [123, { p: 'D:\\x' }, 'relative/path', 'C:relative', 'D:\\bad\u0000path', 'D:\\' + 'x'.repeat(4096)]) {
        const resBad = await post({ workspacePath: bad })
        expect(resBad.status).toBe(400)
        const bodyBad = await resBad.json()
        expect(bodyBad.error.code).toBe('invalid_workspace_path')
        expect(bodyBad.error.status).toBe(400)
      }
      expect(listMcpTools).not.toHaveBeenCalled()
      expect(listSkills).not.toHaveBeenCalled()
    } finally {
      await manager.dispose().catch(() => undefined)
      try {
        children[0]?.emit('exit', 0, null)
      } catch {
        // best effort
      }
    }
  })
})

describe('H1A host entry workspace-scoped skills + MCP catalogs', () => {
  it('separates skills by workspacePath, bootstraps MCP per workspace root, and never mixes engine tools across workspaces', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'h1a-host-ws-'))
    const workspaceA = join(tempRoot, 'ws-a')
    const workspaceB = join(tempRoot, 'ws-b')
    const sessionDir = join(tempRoot, 'sessions')
    const indexDir = join(tempRoot, 'index')
    const writeSkill = (workspace: string, name: string, description: string) => {
      mkdirSync(join(workspace, '.agents', 'skills', name), { recursive: true })
      writeFileSync(
        join(workspace, '.agents', 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\n---\nSECRET BODY ${name}\n`
      )
    }
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })
    writeSkill(workspaceA, 'skill-a', 'Skill A from ws-a')
    writeSkill(workspaceA, 'common', 'Common from A')
    writeSkill(workspaceB, 'skill-b', 'Skill B from ws-b')
    writeSkill(workspaceB, 'common', 'Common from B')

    const EPOCH = 'h1a-entry-epoch'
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
        workspaceRoot: workspaceA,
        providerConfig: { providers: [], activeProviderId: '', activeModel: '' },
      })
      expect((await callHost<{ sessions: number }>('health')).sessions).toBe(0)

      // Skills: default -> host workspace A; explicit B -> B; same-name description matches workspace.
      const defaultSkills = await callHost<{ skills: Array<{ name: string; description: string }> }>('skills.catsCatalog')
      expect(defaultSkills.skills.find(s => s.name === 'skill-a')?.description).toBe('Skill A from ws-a')
      expect(defaultSkills.skills.find(s => s.name === 'skill-b')).toBeUndefined()
      expect(defaultSkills.skills.find(s => s.name === 'common')?.description).toBe('Common from A')

      const skillsB = await callHost<{ skills: Array<{ name: string; description: string }> }>('skills.catsCatalog', {
        workspacePath: workspaceB,
      })
      expect(skillsB.skills.find(s => s.name === 'skill-b')?.description).toBe('Skill B from ws-b')
      expect(skillsB.skills.find(s => s.name === 'skill-a')).toBeUndefined()
      expect(skillsB.skills.find(s => s.name === 'common')?.description).toBe('Common from B')
      expect(JSON.stringify(skillsB)).not.toContain('SECRET')

      const skillsA = await callHost<{ skills: Array<{ name: string; description: string }> }>('skills.catsCatalog', {
        workspacePath: workspaceA,
      })
      expect(skillsA.skills.find(s => s.name === 'skill-a')?.description).toBe('Skill A from ws-a')
      expect(skillsA.skills.find(s => s.name === 'skill-b')).toBeUndefined()

      // Invalid workspacePath -> empty skills (fail-closed), no fallback to default.
      expect((await callHost<{ skills: any[] }>('skills.catsCatalog', { workspacePath: 'relative/path' })).skills).toEqual([])
      expect((await callHost<{ skills: any[] }>('skills.catsCatalog', { workspacePath: 99 })).skills).toEqual([])

      // Fresh host explicit workspace B: bootstrap uses B root (not default A) and is cached.
      const mcpB = await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: workspaceB })
      expect(mcpB.tools).toHaveLength(1)
      expect(mcpB.tools[0]).toMatchObject({ name: 'mcp__ws-b__read', server_name: 'ws-b', tool_name: 'read', read_only: true })
      expect(mcpMockState.connectCalls).toHaveLength(1)
      expect(mcpMockState.connectCalls[0].workspaceRoot).toBe(workspaceB)
      expect(mcpMockState.connectCalls[0].options?.scopes).toEqual(['project', 'user'])
      await callHost('mcp.catsTools', { workspacePath: workspaceB })
      expect(mcpMockState.connectCalls).toHaveLength(1)

      // J2Y/NEW-01: fresh host with zero engines has no permission context bound to
      // any run/cat/workspace -> every mcp.catsCall fails closed before touching
      // bootstrap registries or engines.
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ws-b__read',
          arguments: { p: 1 },
          workspace_path: workspaceB,
          tool_call_id: 'tc-b1',
        })
      ).rejects.toThrow(/permission context/)
      await expect(
        callHost('mcp.catsCall', { name: 'mcp__ws-a__read', arguments: { a: 1 }, workspace_path: workspaceA })
      ).rejects.toThrow(/permission context/)
      await expect(callHost('mcp.catsCall', { name: 'mcp__ws-a__read' })).rejects.toThrow(/permission context/)
      expect(mcpMockState.bootstrapExecutes).toHaveLength(0)
      expect(mcpMockState.engineExecutes).toHaveLength(0)
      expect(mcpMockState.connectCalls).toHaveLength(1)

      // Default catalog has its own cache keyed by default root A.
      const mcpDefault = await callHost<{ tools: any[] }>('mcp.catsTools', {})
      expect(mcpDefault.tools).toHaveLength(1)
      expect(mcpDefault.tools[0]).toMatchObject({ name: 'mcp__ws-a__read', server_name: 'ws-a', tool_name: 'read', read_only: true })
      expect(mcpMockState.connectCalls).toHaveLength(2)
      expect(mcpMockState.connectCalls[1].workspaceRoot).toBe(workspaceA)
      await callHost('mcp.catsTools', {})
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // H1E P3-3: ordinary spaces still fall back to the default root (same cached A bootstrap).
      const whitespaceCatalog = await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: '   ' })
      expect(whitespaceCatalog.tools).toHaveLength(1)
      expect(whitespaceCatalog.tools[0]).toMatchObject({ name: 'mcp__ws-a__read' })
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // Invalid mcp workspacePath -> [] and no connect.
      expect((await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: 'relative/path' })).tools).toEqual([])
      expect((await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: 42 })).tools).toEqual([])
      // H1E P3-3: control chars are rejected before trim; U+2028 also invalid.
      expect((await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: '\n' + workspaceB })).tools).toEqual([])
      expect((await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: workspaceB + '\u2028' })).tools).toEqual([])
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // Engine bound to workspace B via a Cats run context (J2Y): explicit B
      // catalog merges engine tools first plus bootstrap tools (engine wins on
      // same name), matching execution fallback.
      const bMark = emittedEvents.length
      const releaseB = holdRun('engine-session-b')
      const submitCatsRunB = await callHost('turn.submit', {
        sessionId: 'engine-session-b',
        prompt: 'hello',
        workspace: workspaceB,
        executionScopeId: 'cat-b',
        executionRunId: 'run-b',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [
          { server: 'fs', tool: 'read', readOnly: true },
          { server: 'ws-b', tool: 'read', readOnly: true },
        ],
      })
      expect(submitCatsRunB.runId).toBeTruthy()
      expect(createdEngines).toHaveLength(1)
      const engineMcpB = await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: workspaceB })
      expect(engineMcpB.tools).toHaveLength(2)
      expect(engineMcpB.tools.map(t => t.name)).toEqual(['mcp__fs__read', 'mcp__ws-b__read'])
      expect(engineMcpB.tools[0]).toMatchObject({ name: 'mcp__fs__read', server_name: 'fs', tool_name: 'read', read_only: true })
      expect(engineMcpB.tools[1]).toMatchObject({ name: 'mcp__ws-b__read', server_name: 'ws-b', tool_name: 'read', read_only: true })

      // H1C P2-1: the exact bootstrap tool listed by the B catalog executes in
      // the same B bootstrap registry once the call is bound to run-b/cat-b.
      const freshCallB1 = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__ws-b__read',
        arguments: { p: 1 },
        run_id: 'run-b',
        cat_id: 'cat-b',
        workspace_path: workspaceB,
        tool_call_id: 'tc-b1',
      })
      expect(freshCallB1.result).toBe(`bootstrap:${workspaceB}`)
      expect(mcpMockState.bootstrapExecutes).toHaveLength(1)
      expect(mcpMockState.bootstrapExecutes[0]).toMatchObject({
        workspaceRoot: workspaceB,
        args: { p: 1 },
        context: { workspaceRoot: workspaceB, sessionId: 'cats-tool-rpc', toolCallId: 'tc-b1' },
      })
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // camelCase workspacePath + camelCase runId/catId aliases normalize to the same path/context.
      const freshCallB2 = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__ws-b__read',
        arguments: { p: 2 },
        runId: 'run-b',
        catId: 'cat-b',
        workspacePath: workspaceB,
      })
      expect(freshCallB2.result).toBe(`bootstrap:${workspaceB}`)
      expect(mcpMockState.bootstrapExecutes).toHaveLength(2)
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // J2Y: bound context still enforces the run allowlist — a same-workspace engine
      // tool outside run-b's allowedMcpTools is denied before execute.
      createdEngines[0].registry.registerTool({
        name: 'mcp__extra__write',
        description: 'Engine tool outside the run allowlist',
        isMcp: true,
        mcpInfo: { serverName: 'extra', toolName: 'write' },
        mcpAnnotations: { readOnlyHint: false },
        isReadOnly: () => false,
        isDestructive: () => true,
        execute: async () => {
          throw new Error('denied tool must not execute')
        },
      })
      const engineBReadsBeforeDenied = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB).length
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__extra__write',
          arguments: { denied: true },
          run_id: 'run-b',
          cat_id: 'cat-b',
          workspace_path: workspaceB,
        })
      ).rejects.toThrow(/not in the active Cats MCP allowlist/)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(engineBReadsBeforeDenied)
      createdEngines[0].registry.tools = createdEngines[0].registry.tools.filter((t: any) => t.name !== 'mcp__extra__write')

      // Conflicting snake/camel run aliases fail closed.
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__ws-b__read',
          run_id: 'run-b',
          runId: 'run-other',
          cat_id: 'cat-b',
          workspace_path: workspaceB,
        })
      ).rejects.toThrow(/conflicting run_id/)

      const scopedAWithEngineB = await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: workspaceA })
      expect(scopedAWithEngineB.tools).toHaveLength(1)
      expect(scopedAWithEngineB.tools[0]).toMatchObject({ name: 'mcp__ws-a__read' })
      expect(scopedAWithEngineB.tools.some(t => t.name === 'mcp__fs__read')).toBe(false)
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // No-arg default retains legacy aggregation over existing engines.
      const legacyDefault = await callHost<{ tools: any[] }>('mcp.catsTools')
      expect(legacyDefault.tools).toHaveLength(1)
      expect(legacyDefault.tools[0]).toMatchObject({ name: 'mcp__fs__read' })

      // H1C P1-1 + J2Y: only engine B exists. Explicit A with run-b is rejected by the
      // workspace binding (and even after engine A exists it never executes on engine B).
      const engineBCountBeforeA = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB).length
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__fs__read',
          arguments: { ws: 'A' },
          run_id: 'run-b',
          cat_id: 'cat-b',
          workspace_path: workspaceA,
        })
      ).rejects.toThrow(/workspace is not bound/)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(engineBCountBeforeA)

      // Legacy no-workspace calls resolve against the default root A; run-b (bound to B)
      // must not use them (fail-closed, no engine executed).
      const engineBeforeLegacyDenied = mcpMockState.engineExecutes.length
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__fs__read',
          arguments: { legacy: true },
          run_id: 'run-b',
          cat_id: 'cat-b',
          tool_call_id: 'legacy-1',
        })
      ).rejects.toThrow(/workspace is not bound/)
      expect(mcpMockState.engineExecutes).toHaveLength(engineBeforeLegacyDenied)

      // Explicit B executes engine B and forwards the requested B workspace root + toolCallId.
      const engineBManager = mcpMockState.managers.get(createdEngines[0].registry)
      const engineBRefreshesBefore = engineBManager.refreshIfChanged.mock.calls.length
      const explicitEngineB = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read',
        arguments: { ws: 'B' },
        run_id: 'run-b',
        cat_id: 'cat-b',
        workspace_path: workspaceB,
        tool_call_id: 'tc-eng-b',
      })
      expect(explicitEngineB.result).toBe(`engine:${workspaceB}`)
      // H1E P3-2: explicit workspace engine execution refreshes tools/list_changed before lookup.
      expect(engineBManager.refreshIfChanged.mock.calls.length).toBe(engineBRefreshesBefore + 1)
      expect(mcpMockState.engineExecutes).toHaveLength(1)
      expect(mcpMockState.engineExecutes[0]).toMatchObject({
        workspaceRoot: workspaceB,
        args: { ws: 'B' },
        context: { workspaceRoot: workspaceB, sessionId: 'cats-tool-rpc', toolCallId: 'tc-eng-b' },
      })

      // Add engine A (Cats-bound run-a/cat-a) after engine B (order matters for the old first-match bug).
      const aMark = emittedEvents.length
      const releaseA = holdRun('engine-session-a')
      await callHost('turn.submit', {
        sessionId: 'engine-session-a',
        prompt: 'hi',
        workspace: workspaceA,
        executionScopeId: 'cat-a',
        executionRunId: 'run-a',
        catsPermissionMode: 'read_only',
        allowedMcpTools: [
          { server: 'fs', tool: 'read', readOnly: true },
          { server: 'ws-a', tool: 'read', readOnly: true },
        ],
      })
      expect(createdEngines).toHaveLength(2)

      // Two engines both register the same mcp__fs__read; explicit A hits engine A only, explicit B hits engine B only.
      const bBefore = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB).length
      const aBefore = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA).length
      const explicitEngineA = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read',
        arguments: { ws: 'A2' },
        run_id: 'run-a',
        cat_id: 'cat-a',
        workspace_path: workspaceA,
        tool_call_id: 'tc-eng-a',
      })
      expect(explicitEngineA.result).toBe(`engine:${workspaceA}`)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA)).toHaveLength(aBefore + 1)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(bBefore)
      expect(mcpMockState.engineExecutes.at(-1)).toMatchObject({
        workspaceRoot: workspaceA,
        args: { ws: 'A2' },
        context: { workspaceRoot: workspaceA, toolCallId: 'tc-eng-a' },
      })

      const aAfterExplicitA = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA).length
      const explicitEngineB2 = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read',
        arguments: { ws: 'B2' },
        run_id: 'run-b',
        cat_id: 'cat-b',
        workspace_path: workspaceB,
        tool_call_id: 'tc-eng-b2',
      })
      expect(explicitEngineB2.result).toBe(`engine:${workspaceB}`)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA)).toHaveLength(aAfterExplicitA)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(bBefore + 1)
      expect(mcpMockState.engineExecutes.at(-1)).toMatchObject({
        workspaceRoot: workspaceB,
        args: { ws: 'B2' },
        context: { workspaceRoot: workspaceB, toolCallId: 'tc-eng-b2' },
      })

      // Matching engine A lacks a bootstrap-only tool: fallback executes in A bootstrap registry.
      const bootstrapCountBefore = mcpMockState.bootstrapExecutes.length
      const fallbackToBootstrapA = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__ws-a__read',
        arguments: { fallback: true },
        run_id: 'run-a',
        cat_id: 'cat-a',
        workspace_path: workspaceA,
      })
      expect(fallbackToBootstrapA.result).toBe(`bootstrap:${workspaceA}`)
      expect(mcpMockState.bootstrapExecutes).toHaveLength(bootstrapCountBefore + 1)
      expect(mcpMockState.bootstrapExecutes.at(-1)).toMatchObject({
        workspaceRoot: workspaceA,
        args: { fallback: true },
        context: { workspaceRoot: workspaceA },
      })
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // H1E P2-1: with engine A present, explicit A catalog is the executable superset
      // (engine A tool first + bootstrap-only tool it can fall back to), no new connections.
      const catalogAWithEngine = await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: workspaceA })
      expect(catalogAWithEngine.tools.map(t => t.name)).toEqual(['mcp__fs__read', 'mcp__ws-a__read'])
      expect(mcpMockState.connectCalls).toHaveLength(2)

      // Missing tool stays fail-closed on explicit workspace; a bound run also cannot
      // execute on an engine belonging to another workspace.
      const engineCountBeforeMissing = mcpMockState.engineExecutes.length
      await expect(
        callHost('mcp.catsCall', { name: 'mcp__nope__x', run_id: 'run-b', cat_id: 'cat-b', workspace_path: workspaceB })
      ).rejects.toThrow(/not connected or not registered/)
      const engineBMissing = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB).length
      await expect(
        callHost('mcp.catsCall', { name: 'mcp__fs__read', run_id: 'run-a', cat_id: 'cat-a', workspace_path: workspaceB })
      ).rejects.toThrow(/workspace is not bound/)
      expect(mcpMockState.engineExecutes).toHaveLength(engineCountBeforeMissing)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(engineBMissing)

      // Legacy default (no workspace) resolves to default root A; with two engines it
      // traverses only the engine bound to run-a's workspace (engine A), never engine B.
      const engineABeforeLegacy = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA).length
      const legacyWithTwoEngines = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read',
        arguments: { legacy: 'two' },
        run_id: 'run-a',
        cat_id: 'cat-a',
      })
      expect(legacyWithTwoEngines.result).toBe(`engine:${workspaceA}`)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA)).toHaveLength(engineABeforeLegacy + 1)
      expect(mcpMockState.engineExecutes.at(-1)).toMatchObject({
        workspaceRoot: workspaceA,
        args: { legacy: 'two' },
        context: { workspaceRoot: workspaceA },
      })

      // H1E P3-1: empty snake field must not shadow valid camel workspacePath.
      const engineABeforeDual = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA).length
      const engineBBeforeDual = mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB).length
      const dualBlankSnake = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read',
        arguments: { dual: 'blank-snake' },
        run_id: 'run-a',
        cat_id: 'cat-a',
        workspace_path: '   ',
        workspacePath: workspaceA,
      })
      expect(dualBlankSnake.result).toBe(`engine:${workspaceA}`)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA)).toHaveLength(engineABeforeDual + 1)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(engineBBeforeDual)

      // Both fields non-empty with same canonical workspace is accepted.
      const dualSame = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read',
        arguments: { dual: 'same' },
        run_id: 'run-a',
        cat_id: 'cat-a',
        workspace_path: workspaceA,
        workspacePath: workspaceA,
      })
      expect(dualSame.result).toBe(`engine:${workspaceA}`)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA)).toHaveLength(engineABeforeDual + 2)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(engineBBeforeDual)

      // Both fields non-empty but conflicting canonical workspaces -> fail closed, no execution.
      await expect(
        callHost('mcp.catsCall', {
          name: 'mcp__fs__read',
          run_id: 'run-a',
          cat_id: 'cat-a',
          workspace_path: workspaceA,
          workspacePath: workspaceB,
        })
      ).rejects.toThrow(/Invalid Cats MCP workspace path/)
      // Non-string / invalid sibling fields fail closed even if the other field is valid.
      for (const badParams of [
        { workspace_path: 42, workspacePath: workspaceA },
        { workspace_path: workspaceA, workspacePath: { bad: true } },
        { workspace_path: 'relative/path', workspacePath: workspaceA },
      ]) {
        await expect(
          callHost('mcp.catsCall', { name: 'mcp__fs__read', run_id: 'run-a', cat_id: 'cat-a', ...badParams })
        ).rejects.toThrow(/Invalid Cats MCP workspace path/)
      }
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA)).toHaveLength(engineABeforeDual + 2)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(engineBBeforeDual)

      // Both fields blank still falls back to the legacy no-workspace traversal, which
      // is workspace-bound to run-a's default root A (engine A only).
      const dualBothBlank = await callHost<{ result: unknown }>('mcp.catsCall', {
        name: 'mcp__fs__read',
        arguments: { dual: 'both-blank' },
        run_id: 'run-a',
        cat_id: 'cat-a',
        workspace_path: '  ',
        workspacePath: '',
      })
      expect(dualBothBlank.result).toBe(`engine:${workspaceA}`)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceA)).toHaveLength(engineABeforeDual + 3)
      expect(mcpMockState.engineExecutes.filter(e => e.workspaceRoot === workspaceB)).toHaveLength(engineBBeforeDual)

      // H1E P3-3: control chars (C0/C1/U+2028/U+2029) rejected before trim; nothing executes.
      const engineBeforeControl = mcpMockState.engineExecutes.length
      const bootstrapBeforeControl = mcpMockState.bootstrapExecutes.length
      const connectBeforeControl = mcpMockState.connectCalls.length
      for (const badWorkspace of [
        '\n' + workspaceA,
        workspaceA + '\n',
        workspaceA + '\u007f',
        workspaceA + '\u0080',
        workspaceA + '\u009f',
        workspaceA + '\u2028',
        workspaceA + '\u2029',
      ]) {
        await expect(
          callHost('mcp.catsCall', { name: 'mcp__fs__read', run_id: 'run-b', cat_id: 'cat-b', workspace_path: badWorkspace })
        ).rejects.toThrow(/Invalid Cats MCP workspace path/)
      }
      expect((await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: '\n' + workspaceA })).tools).toEqual([])
      expect((await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: workspaceA + '\u2029' })).tools).toEqual([])
      expect(mcpMockState.engineExecutes).toHaveLength(engineBeforeControl)
      expect(mcpMockState.bootstrapExecutes).toHaveLength(bootstrapBeforeControl)
      expect(mcpMockState.connectCalls).toHaveLength(connectBeforeControl)

      // H1E P1-1 partial success: keep usable tool/server cached when failed summary has usable output.
      const partialWorkspace = join(tempRoot, 'ws-partial')
      mcpMockState.partialFailureWorkspaces.add(partialWorkspace)
      const connectsBeforePartial = mcpMockState.connectCalls.length
      const partialCatalog = await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: partialWorkspace })
      expect(partialCatalog.tools.map(t => t.name)).toEqual(['mcp__partial__ok'])
      expect(mcpMockState.connectCalls).toHaveLength(connectsBeforePartial + 1)
      const partialCatalogCached = await callHost<{ tools: any[] }>('mcp.catsTools', { workspacePath: partialWorkspace })
      expect(partialCatalogCached.tools.map(t => t.name)).toEqual(['mcp__partial__ok'])
      expect(mcpMockState.connectCalls).toHaveLength(connectsBeforePartial + 1)
      mcpMockState.partialFailureWorkspaces.delete(partialWorkspace)

      // J2AP/J2AI-07: release the held turns before shutdown; contexts expire on turn end.
      releaseB()
      await waitForTurnCompletion('engine-session-b', bMark)
      releaseA()
      await waitForTurnCompletion('engine-session-a', aMark)

      await callHost('shutdown').catch(() => undefined)
      const bootstrapRegistries = new Set(
        mcpMockState.closeCalls.filter(r => r && r !== createdEngines[0].registry && r !== createdEngines[1].registry)
      )
      expect(bootstrapRegistries.size).toBeGreaterThanOrEqual(2)
    } finally {
      delete (process as any).parentPort
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})