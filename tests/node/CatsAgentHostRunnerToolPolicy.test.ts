import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  CatsAgentHostRunner,
  deriveCatsToolAllowlist,
  normalizeCatsAllowedMcpTools,
  normalizeCatsAllowedSkills,
  resolveCatsAllowedMcpToolNames,
  type AgentHostLike,
  type CatAgentRunRequest,
} from '../../src/main/cats/CatsAgentHostRunner'
import { CatsApprovalBridge } from '../../src/main/cats/CatsApprovalBridge'
import {
  CatsSidecarManager,
  normalizeCatsSkillCatalog,
  parseCatsAgentRunPolicy,
  type CatsChildProcessLike,
} from '../../src/main/cats/CatsSidecarManager'
import type { HostEventEnvelope, HostMessage, HostTurnSubmission } from '../../src/shared/agentHostProtocol'
import type { ProviderConfig } from '../../src/shared/types'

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

vi.mock('../../src/main/agent', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/agent')>()
  return {
    ...actual,
    createDefaultAgentEngine: vi.fn(() => {
      throw new Error('G2 catalog test does not create engines')
    }),
  }
})

const providerConfig: ProviderConfig = {
  model: 'deepseek-chat',
  temperature: 0.2,
  providers: [],
}

interface RunnerHarness {
  runner: CatsAgentHostRunner
  approvalBridge: CatsApprovalBridge
  submissions: HostTurnSubmission[]
}

function createRunnerHarness(): RunnerHarness {
  const submissions: HostTurnSubmission[] = []
  const observers = new Set<(batch: HostEventEnvelope[]) => void>()
  let counter = 0
  const agentHost: AgentHostLike = {
    ensureStarted: vi.fn(async () => undefined),
    call: vi.fn(async (method: string, params?: unknown) => {
      if (method !== 'send') return true as any
      const submission = params as HostTurnSubmission
      submissions.push(submission)
      counter += 1
      const hostRunId = `host-run-${counter}`
      setTimeout(() => {
        for (const observer of [...observers]) {
          observer([
            {
              sessionId: submission.sessionId,
              runId: hostRunId,
              hostEpoch: 'e1',
              seq: 1,
              event: { type: 'status_change', status: 'completed' },
            },
          ])
        }
      }, 0)
      return {
        runId: hostRunId,
        userMessageId: `u-${counter}`,
        assistantMessageId: `a-${counter}`,
        timestamp: Date.now(),
      } as any
    }),
    subscribeEvents(observer) {
      observers.add(observer)
      return () => {
        observers.delete(observer)
      }
    },
  }
  const approvalBridge = new CatsApprovalBridge()
  const runner = new CatsAgentHostRunner({
    agentHost,
    approvalBridge,
    getProviderConfig: async () => providerConfig,
  })
  return { runner, approvalBridge, submissions }
}

function baseRequest(overrides: Partial<CatAgentRunRequest> = {}): CatAgentRunRequest {
  return {
    runId: 'run-policy-1',
    catId: 'cat-policy',
    generation: 1,
    workspacePath: 'D:\\repo',
    permissionMode: 'read_only',
    history: [],
    prompt: 'hello',
    ...overrides,
  }
}

describe('CatsAgentHostRunner T5 tool/skill policy channel', () => {
  it('maps structured server:tool grants to canonical mcp__ names and forwards normalized policy arrays', async () => {
    const h = createRunnerHarness()
    await h.runner.startRun(
      baseRequest({
        allowedMcpTools: [
          { server: 'github', tool: 'list_issues', readOnly: true },
          { server: 'doc.ops', tool: 'read-page', readOnly: false },
        ],
        allowedSkills: ['research', 'writing', 'research'],
      }),
      () => undefined
    )
    const submission = h.submissions[0]
    expect(submission.toolAllowlist).toContain('mcp__github__list_issues')
    expect(submission.toolAllowlist).toContain('mcp__doc_ops__read-page')
    expect(submission.toolAllowlist).toContain('tool_search')
    expect(submission.toolAllowlist).toContain('Skill')
    expect(submission.allowedMcpTools).toEqual([
      { server: 'github', tool: 'list_issues', readOnly: true },
      { server: 'doc.ops', tool: 'read-page', readOnly: false },
    ])
    expect(submission.allowedSkills).toEqual(['research', 'writing'])
    h.approvalBridge.dispose()
  })

  it('G4: conditional tool_search / Skill exposure matches authorized MCP and skill sets', async () => {
    const h = createRunnerHarness()

    // Case 1: authorized fs:read_file + allowedSkills=['review'] -> all three present.
    await h.runner.startRun(
      baseRequest({
        allowedMcpTools: [{ server: 'fs', tool: 'read_file', readOnly: true }],
        allowedSkills: ['review'],
      }),
      () => undefined
    )
    const both = h.submissions[0]
    expect(both.toolAllowlist).toContain('mcp__fs__read_file')
    expect(both.toolAllowlist).toContain('tool_search')
    expect(both.toolAllowlist).toContain('Skill')
    expect(both.allowedMcpTools).toEqual([{ server: 'fs', tool: 'read_file', readOnly: true }])
    expect(both.allowedSkills).toEqual(['review'])

    // Case 2: authorized MCP + empty skills -> tool_search yes, Skill no.
    await h.runner.startRun(
      baseRequest({
        allowedMcpTools: [{ server: 'fs', tool: 'read_file', readOnly: true }],
        allowedSkills: [],
      }),
      () => undefined
    )
    const mcpOnly = h.submissions[1]
    expect(mcpOnly.toolAllowlist).toContain('mcp__fs__read_file')
    expect(mcpOnly.toolAllowlist).toContain('tool_search')
    expect(mcpOnly.toolAllowlist).not.toContain('Skill')
    expect(mcpOnly.allowedSkills).toEqual([])

    // Case 3: no MCP + allowedSkills=['review'] -> Skill yes, tool_search no.
    await h.runner.startRun(
      baseRequest({ allowedMcpTools: [], allowedSkills: ['review'] }),
      () => undefined
    )
    const skillOnly = h.submissions[2]
    expect(skillOnly.toolAllowlist).toContain('Skill')
    expect(skillOnly.toolAllowlist).not.toContain('tool_search')
    expect(skillOnly.allowedMcpTools).toEqual([])
    expect(skillOnly.allowedSkills).toEqual(['review'])

    // Case 4: both empty -> neither conditional tool; base allowlist unchanged shape.
    await h.runner.startRun(baseRequest({ allowedMcpTools: [], allowedSkills: [] }), () => undefined)
    const neither = h.submissions[3]
    expect(neither.toolAllowlist).not.toContain('tool_search')
    expect(neither.toolAllowlist).not.toContain('Skill')
    expect(neither.toolAllowlist).not.toContain('mcp__fs__read_file')
    expect(neither.toolAllowlist).toEqual([
      'AskUserQuestion',
      'ask_cat',
      'handoff_cat',
      'reply_cat',
      'list_cat_mail',
      'list_my_handoff_items',
      'complete_handoff_item',
      'cat_todo_write',
      'todo_get',
      'send_feishu_message',
      'send_qq_email',
      'create_automation',
      'list_automations',
      'toggle_automation',
      'items_list',
      'items_show',
      'items_add',
      'items_set',
      'items_comment',
      'items_done',
      'items_cancel',
      'items_link',
      'items_unlink',
      'items_reassign',
      'items_snooze',
      'items_unsnooze',
      'items_decide',
      'items_reopen',
      'Read',
      'LS',
      'Glob',
      'Grep',
    ])

    // Colliding grants that all fail closed must not leak tool_search either.
    await h.runner.startRun(
      baseRequest({
        allowedMcpTools: [
          { server: 'a.b', tool: 'c', readOnly: true },
          { server: 'a_b', tool: 'c', readOnly: true },
        ],
        allowedSkills: [],
      }),
      () => undefined
    )
    const collisionOnly = h.submissions[4]
    expect(collisionOnly.toolAllowlist).not.toContain('tool_search')
    expect(collisionOnly.toolAllowlist).not.toContain('Skill')
    h.approvalBridge.dispose()
  })

  it('sends empty allowedMcpTools/allowedSkills arrays when not configured (explicit empty vs missing)', async () => {
    const h = createRunnerHarness()
    await h.runner.startRun(baseRequest(), () => undefined)
    const submission = h.submissions[0]
    expect(submission.allowedMcpTools).toEqual([])
    expect(submission.allowedSkills).toEqual([])
    h.approvalBridge.dispose()
  })

  it('drops sanitize-colliding MCP grants fail-closed from both allowlist and structured grants', async () => {
    const h = createRunnerHarness()
    await h.runner.startRun(
      baseRequest({
        allowedMcpTools: [
          { server: 'a.b', tool: 'c', readOnly: true },
          { server: 'a_b', tool: 'c', readOnly: true },
          { server: 'ok', tool: 't', readOnly: true },
        ],
      }),
      () => undefined
    )
    const submission = h.submissions[0]
    expect(submission.toolAllowlist).not.toContain('mcp__a_b__c')
    expect(submission.toolAllowlist).toContain('mcp__ok__t')
    expect(submission.allowedMcpTools).toEqual([{ server: 'ok', tool: 't', readOnly: true }])
    expect(resolveCatsAllowedMcpToolNames([
      { server: 'a.b', tool: 'c' },
      { server: 'a_b', tool: 'c' },
    ])).toEqual({ names: [], grants: [] })
    h.approvalBridge.dispose()
  })

  it('rejects forged builtins/Bash/shell/control chars/empty/invalid mcp names in legacy allowedTools', async () => {
    const h = createRunnerHarness()
    const allowlist = deriveCatsToolAllowlist('read_only', true, [
      'Bash',
      'shell',
      '',
      '   ',
      'AskUserQuestion',
      'mcp__srv__tool',
      'mcp__srv__bad name',
      'mcp____tool',
      'mcp__srv__tool\u0000',
      'UnknownTool',
      'Write',
      'Read',
    ])
    expect(allowlist).toContain('AskUserQuestion')
    expect(allowlist).toContain('mcp__srv__tool')
    expect(allowlist).toContain('Read')
    expect(allowlist).not.toContain('Write')
    for (const bad of ['Bash', 'shell', 'UnknownTool', '', 'mcp__srv__bad name', 'mcp____tool', 'mcp__srv__tool\u0000']) {
      expect(allowlist).not.toContain(bad)
    }

    await h.runner.startRun(
      baseRequest({
        allowedMcpTools: [
          { server: 'bad server', tool: 'x', readOnly: true },
          { server: 'ok', tool: 'x\n', readOnly: true },
          { server: '', tool: 'x' },
          { server: 's', tool: 't', readOnly: 'yes' as any },
          null as any,
          'raw-object' as any,
        ],
        allowedSkills: ['good', '', 'bad\u0001name', 'x'.repeat(129), 42 as any, 'good', '   '],
      }),
      () => undefined
    )
    const submission = h.submissions[0]
    expect(submission.toolAllowlist).not.toContain('Bash')
    expect(submission.toolAllowlist).not.toContain('shell')
    expect(submission.allowedMcpTools).toEqual([{ server: 's', tool: 't', readOnly: false }])
    expect(submission.allowedSkills).toEqual(['good'])
    expect(normalizeCatsAllowedMcpTools([{ server: 's'.repeat(129), tool: 't' }])).toEqual([])
    expect(normalizeCatsAllowedSkills(['ok', 'ok', 'a\nb'])).toEqual(['ok'])
    h.approvalBridge.dispose()
  })

  it('keeps !hasWorkspace restriction (no workspace tools) while still allowing base + MCP tools', async () => {
    const h = createRunnerHarness()
    await h.runner.startRun(
      baseRequest({
        workspacePath: null,
        permissionMode: 'workspace_write',
        allowedTools: ['Read', 'Write', 'AskUserQuestion'],
        allowedMcpTools: [{ server: 'srv', tool: 'read', readOnly: true }],
      }),
      () => undefined
    )
    const submission = h.submissions[0]
    expect(submission.workspaceContext).toBe('none')
    expect(submission.toolAllowlist).not.toContain('Read')
    expect(submission.toolAllowlist).not.toContain('Write')
    expect(submission.toolAllowlist).toContain('AskUserQuestion')
    expect(submission.toolAllowlist).toContain('mcp__srv__read')
    h.approvalBridge.dispose()
  })

  it('merges duplicate MCP grants and collapses readOnly conflicts to false', () => {
    const normalized = normalizeCatsAllowedMcpTools([
      { server: 'srv', tool: 't', readOnly: true },
      { server: 'srv', tool: 't', readOnly: true },
      { server: 'srv', tool: 'u', readOnly: true },
      { server: 'srv', tool: 'u', readOnly: false },
      { server: 'srv', tool: 'v', readOnly: 'true' },
    ])
    expect(normalized).toEqual([
      { server: 'srv', tool: 't', readOnly: true },
      { server: 'srv', tool: 'u', readOnly: false },
      { server: 'srv', tool: 'v', readOnly: false },
    ])
  })
})

describe('CatsSidecarManager T5 policy parsing + catalog bridge', () => {
  it('parses camelCase and snake_case allowedMcpTools/allowedSkills symmetrically', () => {
    const camel = parseCatsAgentRunPolicy({
      allowedMcpTools: [{ server: 's', tool: 't', readOnly: true }],
      allowedSkills: ['alpha', 'beta'],
    })
    const snake = parseCatsAgentRunPolicy({
      allowed_mcp_tools: [{ server: 's', tool: 't', read_only: true }],
      allowed_skills: ['alpha', 'beta'],
    })
    expect(camel).toEqual(snake)
    expect(camel).toEqual({
      allowedMcpTools: [{ server: 's', tool: 't', readOnly: true }],
      allowedSkills: ['alpha', 'beta'],
    })
  })

  it('filters invalid entries, dedupes and enforces the 256-item cap fail-closed', () => {
    const parsed = parseCatsAgentRunPolicy({
      allowedMcpTools: [
        { server: 's', tool: 'a', readOnly: 'nope' },
        { server: 's', tool: 'a', readOnly: true },
        { server: 'bad server', tool: 'x' },
        { server: '../x', tool: 'x' },
        { server: 's', tool: 'x'.repeat(129) },
        { server: 's', tool: 'b', read_only: true },
        'garbage',
      ],
      allowedSkills: ['a', 'a', 42, 'b\u0007', 'x'.repeat(129), '', 'b'],
    })
    expect(parsed.allowedMcpTools).toEqual([
      { server: 's', tool: 'a', readOnly: false },
      { server: 's', tool: 'b', readOnly: true },
    ])
    expect(parsed.allowedSkills).toEqual(['a', 'b'])

    const manyTools = Array.from({ length: 300 }, (_, i) => ({ server: 's', tool: `t${i}`, readOnly: true }))
    const manySkills = Array.from({ length: 300 }, (_, i) => `skill-${i}`)
    const capped = parseCatsAgentRunPolicy({ allowedMcpTools: manyTools, allowedSkills: manySkills })
    expect(capped.allowedMcpTools).toHaveLength(256)
    expect(capped.allowedSkills).toHaveLength(256)

    const nonArray = parseCatsAgentRunPolicy({ allowedMcpTools: { server: 's', tool: 't' }, allowedSkills: 'x' })
    expect(nonArray).toEqual({ allowedMcpTools: [], allowedSkills: [] })
  })

  it('normalizes skills catalog entries to {name, description} only, deduped', () => {
    const raw = [
      { name: 'demo', description: 'Demo skill', body: 'SECRET BODY', path: 'C:\\secret\\SKILL.md' },
      { name: 'demo', description: 'duplicate' },
      { name: '', description: 'empty' },
      { name: 'bad\u0000name', description: 'ctrl' },
      null,
    ]
    const out = normalizeCatsSkillCatalog(raw)
    expect(out).toEqual([{ name: 'demo', description: 'Demo skill' }])
    expect(JSON.stringify(out)).not.toContain('SECRET')
  })
})

class FakeChild extends EventEmitter implements CatsChildProcessLike {
  pid = 5252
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

describe('AgentHost entry skills.catsCatalog', () => {
  it('returns discovered skill metadata (no body), deduped, using first-wins system-prompt names', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'g2-host-skills-'))
    const workspaceDir = join(tempRoot, 'workspace')
    const sessionDir = join(tempRoot, 'sessions')
    const indexDir = join(tempRoot, 'index')
    mkdirSync(join(workspaceDir, '.agents', 'skills', 'g2-catalog-probe'), { recursive: true })
    mkdirSync(join(workspaceDir, '.claude', 'skills', 'g2-catalog-probe'), { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(indexDir, { recursive: true })
    writeFileSync(
      join(workspaceDir, '.agents', 'skills', 'g2-catalog-probe', 'SKILL.md'),
      '---\nname: g2-catalog-probe\ndescription: Primary catalog skill\n---\nSECRET SKILL BODY\n'
    )
    writeFileSync(
      join(workspaceDir, '.claude', 'skills', 'g2-catalog-probe', 'SKILL.md'),
      '---\nname: g2-catalog-probe\ndescription: Duplicate lower-priority skill\n---\nSECRET LOWER BODY\n'
    )

    const EPOCH = 'g2-entry-epoch'
    const fakePort = new EventEmitter() as EventEmitter & { postMessage: (msg: any) => void }
    const pendingResponses = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
    fakePort.postMessage = (msg: HostMessage) => {
      if (msg.type !== 'response') return
      const entry = pendingResponses.get(msg.requestId)
      if (!entry) return
      pendingResponses.delete(msg.requestId)
      if (msg.error) entry.reject(Object.assign(new Error(msg.error.message), msg.error))
      else entry.resolve(msg.result)
    }
    const callHost = async <T = any>(method: string, params?: unknown): Promise<T> => {
      const requestId = randomUUID()
      const promise = new Promise<T>((resolve, reject) => pendingResponses.set(requestId, { resolve, reject }))
      fakePort.emit('message', {
        data: { type: 'request', protocolVersion: 1, hostEpoch: EPOCH, requestId, method, params },
      })
      return promise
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
      const res = await callHost<{ skills: Array<Record<string, unknown>> }>('skills.catsCatalog')
      expect(Array.isArray(res.skills)).toBe(true)
      const demo = res.skills.find(s => s.name === 'g2-catalog-probe')
      expect(demo).toBeDefined()
      expect(Object.keys(demo!).sort()).toEqual(['description', 'name'])
      expect(demo!.description).toBe('Primary catalog skill')
      expect(res.skills.filter(s => s.name === 'g2-catalog-probe')).toHaveLength(1)
      expect(JSON.stringify(res)).not.toContain('SECRET')
      expect(JSON.stringify(res)).not.toContain('Duplicate lower-priority skill')
      await callHost('shutdown').catch(() => undefined)
    } finally {
      delete (process as any).parentPort
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})

describe('CatsSidecarManager T5 loopback endpoints', () => {
  it('J2Y: agentHost mode registers no tool-catalog/tool-rpc routes even when a legacy toolBroker is passed; agent-run uses its own token', async () => {
    const children: FakeChild[] = []
    const spawnMock = vi.fn((_command: string, _args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
      const child = new FakeChild()
      children.push(child)
      ;(child as any).__env = spawnOptions.env
      return child
    })
    const capturedRuns: CatAgentRunRequest[] = []
    const fakeRunner = {
      startRun: vi.fn(async (req: CatAgentRunRequest) => {
        capturedRuns.push(req)
        return { status: 'completed', text: 'ok' }
      }),
      cancelRun: vi.fn(async () => true),
    }
    const fakeBroker = {
      listMcpTools: vi.fn(async () => [
        { name: 'mcp__srv__t', server_name: 'srv', tool_name: 't', description: '', read_only: true, destructive: false },
      ]),
      execute: vi.fn(),
    }
    const listSkills = vi.fn(async () => [{ name: 'demo', description: 'Demo skill', body: 'SECRET BODY' }])
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ token: 'tok', csrf: 'csrf', session: { id: 's' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ) as unknown as typeof fetch
    const manager = new CatsSidecarManager({
      dataDir: 'D:\\Temp\\cats-t5-test',
      configPath: 'D:\\Temp\\cats-t5-test\\agent-config.json',
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      catsRepoPath: 'D:\\workspace\\nexuscode\\cats',
      spawnFn: spawnMock as any,
      fetchFn,
      killTreeFn: async () => undefined,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      toolBroker: fakeBroker as any,
      agentHostRunner: fakeRunner as any,
      skillCatalogBridge: { listSkills },
    })
    try {
      const started = manager.ensureStarted()
      const deadline = Date.now() + 3000
      while (children.length === 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 10))
      }
      const child = children[0]
      expect(child).toBeTruthy()
      child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
      expect((await started).state).toBe('ready')
      const env = (child as any).__env as NodeJS.ProcessEnv
      const agentRunUrl = env.CATS_AGENT_RUN_URL!
      const runToken = env.CATS_AGENT_RUN_TOKEN!
      expect(agentRunUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal\/cats\/agent-run$/)
      expect(runToken).toMatch(/^[0-9a-f]{64}$/)
      // Legacy tool RPC credentials must not be injected in agentHost mode.
      expect(env.CATS_TOOL_RPC_URL).toBeUndefined()
      expect(env.CATS_TOOL_RPC_TOKEN).toBeUndefined()
      expect(env.CATS_TOOL_RPC_CATALOG_URL).toBeUndefined()

      const origin = new URL(agentRunUrl).origin
      for (const legacyPath of ['/internal/cats/tool-catalog', '/internal/cats/tool-rpc']) {
        const res = await fetch(`${origin}${legacyPath}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ permission_mode: 'read_only', run_id: 'r0', cat_id: 'c0', tool_id: 'write_file' }),
        })
        expect(res.status).toBe(404)
        await res.text()
      }
      expect(fakeBroker.listMcpTools).not.toHaveBeenCalled()
      expect(fakeBroker.execute).not.toHaveBeenCalled()
      expect(listSkills).not.toHaveBeenCalled()

      const runRes = await fetch(agentRunUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          run_id: 'r1',
          cat_id: 'c1',
          permission_mode: 'read_only',
          allowed_mcp_tools: [
            { server: 'srv', tool: 't', read_only: true },
            { server: 'bad server', tool: 'x', read_only: true },
          ],
          allowed_skills: ['demo', 'demo', 'bad\u0001'],
          history: [],
          prompt: 'hi',
        }),
      })
      expect(runRes.status).toBe(200)
      await runRes.text()
      expect(capturedRuns).toHaveLength(1)
      expect(capturedRuns[0].allowedMcpTools).toEqual([{ server: 'srv', tool: 't', readOnly: true }])
      expect(capturedRuns[0].allowedSkills).toEqual(['demo'])
    } finally {
      await manager.dispose().catch(() => undefined)
      try {
        children[0]?.emit('exit', 0, null)
      } catch {
        // best effort
      }
    }
  })

  it('standalone (no agentHostRunner) still serves /internal/cats/tool-catalog with {tools, skills}, tolerates skills failure', async () => {
    const children: FakeChild[] = []
    const spawnMock = vi.fn((_command: string, _args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
      const child = new FakeChild()
      children.push(child)
      ;(child as any).__env = spawnOptions.env
      return child
    })
    const fakeBroker = {
      listMcpTools: vi.fn(async () => [
        { name: 'mcp__srv__t', server_name: 'srv', tool_name: 't', description: '', read_only: true, destructive: false },
      ]),
      execute: vi.fn(),
    }
    const listSkills = vi.fn(async () => [
      { name: 'demo', description: 'Demo skill', body: 'SECRET BODY' },
      { name: 'demo', description: 'dup' },
    ])
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ token: 'tok', csrf: 'csrf', session: { id: 's' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ) as unknown as typeof fetch
    const manager = new CatsSidecarManager({
      dataDir: 'D:\\Temp\\cats-t5-standalone-test',
      configPath: 'D:\\Temp\\cats-t5-standalone-test\\agent-config.json',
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
      while (children.length === 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 10))
      }
      const child = children[0]
      expect(child).toBeTruthy()
      child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
      expect((await started).state).toBe('ready')
      const env = (child as any).__env as NodeJS.ProcessEnv
      const catalogUrl = env.CATS_TOOL_RPC_CATALOG_URL!
      const token = env.CATS_TOOL_RPC_TOKEN!
      expect(catalogUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal\/cats\/tool-catalog$/)
      expect(token).toMatch(/^[0-9a-f]{64}$/)
      // No agentHostRunner -> no agent-run endpoint/token in the environment.
      expect(env.CATS_AGENT_RUN_URL).toBeUndefined()
      expect(env.CATS_AGENT_RUN_CANCEL_URL).toBeUndefined()
      expect(env.CATS_AGENT_RUN_TOKEN).toBeUndefined()
      expect(env.CATS_AGENT_HOST_MODE).toBe('0')

      const catalogRes = await fetch(catalogUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ permission_mode: 'read_only' }),
      })
      expect(catalogRes.status).toBe(200)
      const catalog = await catalogRes.json()
      expect(catalog.tools).toHaveLength(1)
      expect(catalog.skills).toEqual([{ name: 'demo', description: 'Demo skill' }])
      expect(JSON.stringify(catalog)).not.toContain('SECRET')

      listSkills.mockRejectedValueOnce(new Error('discovery failed'))
      const failedSkillsRes = await fetch(catalogUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      const failedCatalog = await failedSkillsRes.json()
      expect(failedCatalog.tools).toHaveLength(1)
      expect(failedCatalog.skills).toEqual([])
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