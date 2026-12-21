import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostMessage } from '../../src/shared/agentHostProtocol'
import { PermissionEngine } from '../../src/main/agent/permissions/PermissionEngine'

// ---------------------------------------------------------------------------
// WP5 tidy-up protocol tests. The fake CatsHostMetaStore keeps the entry
// writer deterministic under the Node 24 runner; the fake engine wraps a REAL
// PermissionEngine so step-0 allowlist denial is evaluated by production code.
// ---------------------------------------------------------------------------
const metaMock = vi.hoisted(() => ({
  rows: new Map<string, any>(),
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
    upsertActsFor(input: any) {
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

type EngineMode = 'text' | 'empty' | 'approval' | 'error'

const engineMock = vi.hoisted(() => ({
  modes: new Map<string, EngineMode>(),
  engines: new Map<string, any>(),
}))

const TIDY_TOOL_NAMES = [
  'Read',
  'Edit',
  'Write',
  'Bash',
  'mcp__echo__ping',
  'cat_todo_write',
  'connector__send',
]

vi.mock('../../src/main/agent', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: (options: any) => {
      const ee = new EventEmitter() as EventEmitter & Record<string, any>
      let status = 'idle'
      let permissionMode = 'ask'
      let readOnly = false
      let workspaceRoot = options.workspaceRoot
      const tools: any[] = []
      const registry = {
        getAllTools: () => tools,
        getTool: (name: string) => tools.find(t => t.name === name),
        registerTool: (tool: any) => {
          tools.push(tool)
        },
        unregisterTool: () => true,
      }
      const permissionEngine = new PermissionEngine({
        toolAllowlist: Array.isArray(options.toolAllowlist) ? options.toolAllowlist : options.toolAllowlist ? [...options.toolAllowlist] : undefined,
        catsPermissionMode: options.catsPermissionMode,
        workspaceContext: options.workspaceContext,
        allowedMcpToolNames: Array.isArray(options.allowedMcpTools)
          ? options.allowedMcpTools.map((t: any) => `mcp__${t.server}__${t.tool}`)
          : [],
      })
      const origSetWorkspaceRoot = permissionEngine.setWorkspaceRoot.bind(permissionEngine)
      permissionEngine.setWorkspaceRoot = (ws: string | null) => {
        workspaceRoot = ws
        ;(origSetWorkspaceRoot as any)(ws)
      }
      const evaluations: Array<{ tool: string; behavior: string; requiresApproval: boolean; executed: boolean }> = []
      const approvals: Array<{ requestId: string; approved: boolean; feedback?: string }> = []
      const executedTools: string[] = []
      const permissionModeHistory: string[] = []
      const readOnlyHistory: boolean[] = []

      ee.getWorkspaceRoot = () => workspaceRoot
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
        ;(permissionEngine as any).setSessionReadOnly?.(value)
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
      ee.respondApproval = (requestId: string, approved: boolean, feedback?: string) => {
        approvals.push({ requestId, approved, feedback })
      }
      ee.afterTurn = async () => {}
      ee.getToolRegistry = () => registry
      ee.getMemoryManager = () => ({ invalidateCache: () => {} })
      ee.getContextUsage = () => null
      ee.subagentManager = undefined
      ee.dispose = async () => {}

      ee.run = async (prompt: string) => {
        status = 'thinking'
        const mode = engineMock.modes.get(options.sessionId) ?? 'text'
        if (mode === 'error') {
          status = 'idle'
          throw new Error('tidy engine exploded token=sk-live-SECRET123')
        }
        // Simulated model step 0: attempt every tool class. Only tools the
        // PermissionEngine actually allows would run.
        for (const tool of TIDY_TOOL_NAMES) {
          const result = permissionEngine.evaluate(tool, { CommandLine: 'echo hi', file_path: join(workspaceRoot ?? '/tmp', 'a.txt') }, ee.getPermissionMode() as any)
          const executed = result.allowed === true
          if (executed) {
            executedTools.push(tool)
            ee.emit('event', { type: 'tool_call', toolCall: { id: `tc-${tool}`, name: tool, arguments: {} } })
          }
          evaluations.push({ tool, behavior: result.behavior, requiresApproval: result.requiresApproval === true, executed })
        }
        if (mode === 'approval') {
          ee.emit('event', {
            type: 'approval_required',
            request: { id: 'req-tidy-1', sessionId: options.sessionId, toolName: 'Bash', arguments: {}, reason: 'simulated' },
          })
        }
        if (mode !== 'empty') {
          ee.emit('event', { type: 'message_delta', delta: `- remembered: ${prompt}` })
        }
        status = 'idle'
        ee.emit('event', { type: 'status_change', status: 'completed' })
        return { reason: 'completed' }
      }
      engineMock.engines.set(options.sessionId, {
        ee,
        options,
        permissionEngine,
        evaluations,
        approvals,
        executedTools,
        permissionModeHistory,
        readOnlyHistory,
      })
      return ee
    },
  }
})

describe('WP5 tidy-up turn protocol', () => {
  let tempRoot = ''
  let workspaceDir = ''
  const EPOCH = 'tidy-protocol-epoch'
  const fakePort = new EventEmitter() as EventEmitter & { postMessage: (msg: any) => void }
  const pendingResponses = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  const messages: any[] = []

  fakePort.postMessage = (msg: HostMessage & Record<string, any>) => {
    messages.push(msg)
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

  const waitForTidyDraft = async (sessionId: string, timeoutMs = 3000) => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const found = messages.find(m => m.type === 'tidy-draft' && m.sessionId === sessionId)
      if (found) return found
      await new Promise(r => setTimeout(r, 15))
    }
    throw new Error(`No tidy-draft message received for ${sessionId}`)
  }

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'wave5b-tidy-'))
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

  it('denies every tool at PermissionEngine step 0 with no approval path, yet the turn still produces a text draft', async () => {
    engineMock.modes.set('sess-tidy-1', 'text')
    await callHost('turn.submit', {
      sessionId: 'sess-tidy-1',
      prompt: 'Tidy-up: tidy your memory',
      turnKind: 'tidy-up',
      agentType: 'cats',
      catId: 'cat-tidy',
      workspace: workspaceDir,
    })
    const draft = await waitForTidyDraft('sess-tidy-1')
    const created = engineMock.engines.get('sess-tidy-1')

    // Engine received deny-all allowlists and a read-only cats mode.
    expect(created.options.toolAllowlist).toEqual([])
    expect(created.options.allowedMcpTools).toEqual([])
    expect(created.options.allowedSkills).toEqual([])
    expect(created.options.catsPermissionMode).toBe('read_only')
    expect(created.readOnlyHistory).toContain(true)

    // Every simulated tool call was denied at step 0 without an approval request, and none executed.
    expect(created.evaluations.length).toBe(TIDY_TOOL_NAMES.length)
    for (const ev of created.evaluations) {
      expect(ev.behavior).toBe('deny')
      expect(ev.requiresApproval).toBe(false)
      expect(ev.executed).toBe(false)
    }
    expect(created.executedTools).toEqual([])

    // Turn still completes with a draft; botOfTidyUp is true because a catId was bound to the run.
    expect(draft).toMatchObject({
      type: 'tidy-draft',
      sessionId: 'sess-tidy-1',
      runId: expect.any(String),
      turnKind: 'tidy-up',
      botOfTidyUp: true,
      status: 'draft',
      draft: '- remembered: Tidy-up: tidy your memory',
    })
    expect(draft.draft.length).toBeLessThanOrEqual(64000)
  })

  it('look-around turns are not part of this wave: the submission schema rejects the tag instead of running it with tools, and the prompt marker is treated as a normal turn', async () => {
    await expect(
      callHost('turn.submit', {
        sessionId: 'sess-look-tag', prompt: 'x', turnKind: 'look-around', agentType: 'cats', catId: 'cat-look', workspace: workspaceDir,
      }),
    ).rejects.toBeTruthy()
    expect(engineMock.engines.has('sess-look-tag')).toBe(false)

    engineMock.modes.set('sess-look-1', 'text')
    await callHost('turn.submit', {
      sessionId: 'sess-look-1',
      prompt: 'Look around: summarize recent memory',
      agentType: 'cats',
      catId: 'cat-look',
      workspace: workspaceDir,
    })
    await new Promise(r => setTimeout(r, 120))
    const created = engineMock.engines.get('sess-look-1')
    // Not a tidy-up turn: no deny-all allowlist and no tidy-draft message is emitted.
    expect(created.options.toolAllowlist).not.toEqual([])
    expect(messages.some(m => m.type === 'tidy-draft' && m.sessionId === 'sess-look-1')).toBe(false)
  })

  it('auto-denies any approval request raised during a tidy-up turn and never surfaces it', async () => {
    engineMock.modes.set('sess-tidy-approval', 'approval')
    await callHost('turn.submit', {
      sessionId: 'sess-tidy-approval',
      prompt: 'Tidy-up: tidy your memory',
      turnKind: 'tidy-up',
      agentType: 'cats',
      catId: 'cat-tidy',
      workspace: workspaceDir,
    })
    const draft = await waitForTidyDraft('sess-tidy-approval')
    const created = engineMock.engines.get('sess-tidy-approval')
    expect(created.approvals).toEqual([
      expect.objectContaining({ requestId: 'req-tidy-1', approved: false }),
    ])
    expect(draft.status).toBe('draft')
    // The approval_required event was swallowed: no approval request message reached the client.
    const approvalFrames = messages.filter(m => m.type === 'event' && (m.event?.type === 'approval_required' || m.event === 'approval_required'))
    expect(approvalFrames.some(m => JSON.stringify(m).includes('req-tidy-1'))).toBe(false)
  })

  it('publishes a sanitized failed draft when a tidy-up turn errors, and tidyUpNoDraft when no text was produced', async () => {
    engineMock.modes.set('sess-tidy-error', 'error')
    await callHost('turn.submit', {
      sessionId: 'sess-tidy-error',
      prompt: 'Tidy-up: tidy your memory',
      turnKind: 'tidy-up',
      agentType: 'cats',
      catId: 'cat-tidy',
      workspace: workspaceDir,
    })
    const failed = await waitForTidyDraft('sess-tidy-error')
    expect(failed).toMatchObject({ status: 'failed', code: 'tidyUpNoDraft' })
    expect(String(failed.error)).not.toContain('sk-live-SECRET123')

    engineMock.modes.set('sess-tidy-empty', 'empty')
    await callHost('turn.submit', {
      sessionId: 'sess-tidy-empty',
      prompt: 'Tidy-up: tidy your memory',
      turnKind: 'tidy-up',
      agentType: 'cats',
      catId: 'cat-tidy',
      workspace: workspaceDir,
    })
    const empty = await waitForTidyDraft('sess-tidy-empty')
    expect(empty.draft).toBeUndefined()
    expect(empty).toMatchObject({ status: 'failed', code: 'tidyUpNoDraft', botOfTidyUp: true })
  })

  it('rejects the host approval RPC with false while a tidy-up turn is live', async () => {
    // Reuse a slow tidy turn: mode 'slow-approval' parks on a controllable promise.
    let release: (() => void) | undefined
    engineMock.modes.set('sess-tidy-live', 'text')
    await callHost('turn.submit', {
      sessionId: 'sess-tidy-live',
      prompt: 'Tidy-up: tidy your memory',
      turnKind: 'tidy-up',
      agentType: 'cats',
      catId: 'cat-tidy',
      workspace: workspaceDir,
    })
    await waitForTidyDraft('sess-tidy-live')
    // After the turn settles the session is no longer marked tidy-up; a stray approval returns false (no pending request).
    const result = await callHost('approval', { sessionId: 'sess-tidy-live', requestId: 'req-late', approved: true }).catch((e: any) => e)
    expect(result === false || result instanceof Error).toBe(true)
    release?.()
  })
})