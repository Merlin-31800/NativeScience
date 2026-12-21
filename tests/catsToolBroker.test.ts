import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { CatsPermissionPolicy, type CatsToolRequest } from '../src/main/cats/CatsPermissionPolicy'
import {
  CatsToolBroker,
  MAX_MCP_OUTPUT_BYTES,
  MCP_OUTPUT_TRUNCATION_NOTICE,
} from '../src/main/cats/CatsToolBroker'
import { CatsApprovalBridge } from '../src/main/cats/CatsApprovalBridge'
import {
  CatsSidecarManager,
  type CatsChildProcessLike,
} from '../src/main/cats/CatsSidecarManager'

class FakeChild extends EventEmitter implements CatsChildProcessLike {
  pid = 5151
  stdout = new Readable({ read() {} })
  stderr = new Readable({ read() {} })
  kill(): boolean {
    return true
  }
  pushStdout(line: string): void {
    this.stdout.push(`${line}\n`)
  }
}

function futureDeadline(msFromNow = 30_000): string {
  return new Date(Date.now() + msFromNow).toISOString()
}

function makeRequest(
  workspacePath: string,
  overrides: Partial<CatsToolRequest> = {}
): CatsToolRequest {
  return {
    request_id: 'req-1',
    run_id: 'run-1',
    cat_id: 'cat-1',
    workspace_path: workspacePath,
    permission_mode: 'read_only',
    tool_id: 'read_file',
    arguments: { path: 'hello.txt' },
    deadline: futureDeadline(),
    ...overrides,
  }
}

describe('CatsPermissionPolicy', () => {
  const policy = new CatsPermissionPolicy()

  it('allows read-only tools across read_only, controlled, and workspace_write', () => {
    for (const mode of ['read_only', 'controlled', 'workspace_write']) {
      for (const tool of ['read_file', 'list_dir', 'search_files', 'git_status']) {
        expect(policy.evaluate(mode, tool)).toEqual({ allowed: true })
      }
    }
  })

  it('enforces Red-Team 4.4 permission matrix across read_only, controlled, and workspace_write', () => {
    for (const tool of ['write_file', 'edit_file', 'delete_file']) {
      const roDecision = policy.evaluate('read_only', tool)
      expect(roDecision.allowed).toBe(false)
      expect(roDecision.requiresApproval).toBeUndefined()
      expect(roDecision.code).toBe('permission_denied')

      const ctrlDecision = policy.evaluate('controlled', tool)
      expect(ctrlDecision.allowed).toBe(false)
      expect(ctrlDecision.requiresApproval).toBe(true)
      expect(ctrlDecision.code).toBe('permission_denied')
    }

    for (const tool of ['write_file', 'edit_file']) {
      expect(policy.evaluate('workspace_write', tool)).toEqual({ allowed: true })
    }
    const wsDelete = policy.evaluate('workspace_write', 'delete_file')
    expect(wsDelete.allowed).toBe(false)
    expect(wsDelete.requiresApproval).toBe(true)

    for (const mode of ['read_only', 'controlled', 'workspace_write']) {
      for (const tool of ['run_command', 'shell', 'git_push', 'git_commit']) {
        const decision = policy.evaluate(mode, tool)
        expect(decision.allowed).toBe(false)
        expect(decision.requiresApproval).toBeUndefined()
        expect(decision.code).toBe('permission_denied')
      }
    }
    const unknown = policy.evaluate('read_only', 'arbitrary_unknown_tool')
    expect(unknown.allowed).toBe(false)
    expect(unknown.code).toBe('unknown_tool')

    const badMode = policy.evaluate('unrestricted_god_mode', 'read_file')
    expect(badMode.allowed).toBe(false)
    expect(badMode.code).toBe('permission_denied')
  })
})

describe('CatsToolBroker', () => {
  let tempRoot: string
  let workspaceDir: string
  let outsideDir: string

  beforeEach(() => {
    const baseTmp = process.env.TEMP || os.tmpdir()
    tempRoot = fs.mkdtempSync(path.join(baseTmp, 'cats-broker-test-'))
    workspaceDir = path.join(tempRoot, 'workspace')
    outsideDir = path.join(tempRoot, 'outside')
    fs.mkdirSync(path.join(workspaceDir, 'sub'), { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'line1\nline2 needle\nline3\n', 'utf8')
    fs.writeFileSync(path.join(workspaceDir, 'sub', 'nested.md'), 'nested needle content\n', 'utf8')
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8')
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('executes read_file, list_dir, search_files, and git_status inside bound workspace', async () => {
    execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' })
    const broker = new CatsToolBroker()

    const readRes = await broker.execute(
      makeRequest(workspaceDir, {
        tool_id: 'read_file',
        arguments: { path: 'hello.txt', start_line: 1, end_line: 2 },
      })
    )
    expect(readRes.status).toBe('ok')
    expect(readRes.audit_id).toMatch(/^audit_/)
    expect((readRes.result as { content: string }).content).toBe('line1\nline2 needle')

    const listRes = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-2',
        tool_id: 'list_dir',
        arguments: { path: '.' },
      })
    )
    expect(listRes.status).toBe('ok')
    const names = ((listRes.result as { entries: Array<{ name: string }> }).entries).map(e => e.name)
    expect(names).toContain('hello.txt')
    expect(names).toContain('sub')

    const searchRes = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-3',
        tool_id: 'search_files',
        arguments: { query: 'needle' },
      })
    )
    expect(searchRes.status).toBe('ok')
    const matches = (searchRes.result as { matches: Array<{ path: string; line: number }> }).matches
    expect(matches.length).toBe(2)
    expect(matches.map(m => m.path)).toEqual(['hello.txt', 'sub/nested.md'])

    const gitRes = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-4',
        tool_id: 'git_status',
        arguments: {},
      })
    )
    expect(gitRes.status).toBe('ok')
    expect((gitRes.result as { clean: boolean }).clean).toBe(false)
  })

  it('rejects write, shell, and unknown tools fail-closed in read_only mode', async () => {
    const broker = new CatsToolBroker()

    for (const toolId of ['write_file', 'delete_file', 'run_command', 'unknown_tool_xyz']) {
      const res = await broker.execute(
        makeRequest(workspaceDir, {
          permission_mode: 'read_only',
          tool_id: toolId,
          arguments: { path: 'hello.txt' },
        })
      )
      expect(res.status).toBe('denied')
      expect(['permission_denied', 'unknown_tool']).toContain(res.error?.code)
      expect(res.audit_id).toMatch(/^audit_/)
    }
  })

  it('rejects path traversal (../) and outside absolute paths with workspace_escape_denied', async () => {
    const broker = new CatsToolBroker()

    const traversal = await broker.execute(
      makeRequest(workspaceDir, {
        tool_id: 'read_file',
        arguments: { path: '../outside/secret.txt' },
      })
    )
    expect(traversal.status).toBe('denied')
    expect(traversal.error?.code).toBe('workspace_escape_denied')

    const absoluteOutside = await broker.execute(
      makeRequest(workspaceDir, {
        tool_id: 'read_file',
        arguments: { path: path.join(outsideDir, 'secret.txt') },
      })
    )
    expect(absoluteOutside.status).toBe('denied')
    expect(absoluteOutside.error?.code).toBe('workspace_escape_denied')
  })

  it('rejects expired deadlines and deduplicates by idempotency_key', async () => {
    const broker = new CatsToolBroker()

    const expired = await broker.execute(
      makeRequest(workspaceDir, {
        deadline: new Date(Date.now() - 10_000).toISOString(),
      })
    )
    expect(expired.status).toBe('error')
    expect(expired.error?.code).toBe('deadline_expired')

    const first = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-a',
        idempotency_key: 'idem-1',
      })
    )
    expect(first.status).toBe('ok')

    // Modify file on disk; second call with same idempotency_key must return cached result & audit_id.
    fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'CHANGED', 'utf8')
    const second = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-b',
        idempotency_key: 'idem-1',
      })
    )
    expect(second.status).toBe('ok')
    expect(second.request_id).toBe('req-b')
    expect(second.audit_id).toBe(first.audit_id)
    expect(second.result).toEqual(first.result)
  })

  it('pins per-run MCP catalog/annotations and releases snapshots on terminal state or LRU cap', async () => {
    let catalogVersion = 0
    const lookupV0 = {
      name: 'mcp__demo__lookup',
      server_name: 'demo',
      tool_name: 'lookup',
      description: 'Read-only lookup v0',
      annotations: { readOnlyHint: true },
      read_only: true,
      destructive: false,
    }
    const lookupV1 = {
      name: 'mcp__demo__lookup',
      server_name: 'demo',
      tool_name: 'lookup',
      description: 'Drifted destructive lookup v1',
      annotations: { readOnlyHint: false, destructiveHint: true },
      read_only: false,
      destructive: true,
    }
    const extraV1 = {
      name: 'mcp__demo__extra',
      server_name: 'demo',
      tool_name: 'extra',
      description: 'Tool added after reconnect',
      annotations: { readOnlyHint: true },
      read_only: true,
      destructive: false,
    }
    const listTools = vi.fn(async () => (catalogVersion === 0 ? [lookupV0] : [lookupV1, extraV1]))
    const callTool = vi.fn(async (name: string) => `ok:${name}`)
    const broker = new CatsToolBroker({ mcpBridge: { listTools, callTool }, maxRunSnapshots: 2 })

    const base = {
      workspace_path: workspaceDir,
      permission_mode: 'read_only',
      arguments: { query: 'a' },
    }
    const r1 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r1', run_id: 'run-1', tool_id: 'mcp__demo__lookup' })
    )
    expect(r1.status).toBe('ok')
    expect(r1.result).toBe('ok:mcp__demo__lookup')
    expect(listTools).toHaveBeenCalledTimes(1)

    // Server reconnects and its catalog/annotations drift mid-run.
    catalogVersion = 1
    const r2 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r2', run_id: 'run-1', tool_id: 'mcp__demo__lookup', arguments: { query: 'b' } })
    )
    // run-1 keeps the v0 readOnly annotation snapshot despite live v1 being destructive.
    expect(r2.status).toBe('ok')
    expect(listTools).toHaveBeenCalledTimes(1)

    // Newly added tool is not visible to run-1 because its catalog was pinned.
    const r3 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r3', run_id: 'run-1', tool_id: 'mcp__demo__extra' })
    )
    expect(r3.status).toBe('denied')
    expect(r3.error?.code).toBe('unknown_tool')
    expect(listTools).toHaveBeenCalledTimes(1)

    // A fresh run sees the drifted catalog and is denied lookup under read_only.
    const r4 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r4', run_id: 'run-2', tool_id: 'mcp__demo__lookup' })
    )
    expect(r4.status).toBe('denied')
    expect(r4.error?.code).toBe('permission_denied')
    expect(listTools).toHaveBeenCalledTimes(2)
    const r5 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r5', run_id: 'run-2', tool_id: 'mcp__demo__extra' })
    )
    expect(r5.status).toBe('ok')
    expect(listTools).toHaveBeenCalledTimes(2)
    expect(broker.getRunSnapshotCount()).toBe(2)

    // Terminal release frees run-1's snapshot; the next call re-resolves live catalog.
    expect(broker.releaseRun('run-1')).toBe(true)
    expect(broker.releaseRun('run-1')).toBe(false)
    expect(broker.getRunSnapshotCount()).toBe(1)
    const r6 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r6', run_id: 'run-1', tool_id: 'mcp__demo__lookup' })
    )
    expect(r6.status).toBe('denied')
    expect(r6.error?.code).toBe('permission_denied')
    expect(listTools).toHaveBeenCalledTimes(3)

    // Exceeding maxRunSnapshots evicts the least-recently-used run snapshot (run-2).
    const r7 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r7', run_id: 'run-3', tool_id: 'mcp__demo__extra' })
    )
    expect(r7.status).toBe('ok')
    expect(listTools).toHaveBeenCalledTimes(4)
    expect(broker.getRunSnapshotCount()).toBe(2)

    const r8 = await broker.execute(
      makeRequest(workspaceDir, { ...base, request_id: 'r8', run_id: 'run-2', tool_id: 'mcp__demo__extra' })
    )
    expect(r8.status).toBe('ok')
    // run-2 was evicted earlier, so it must rebuild its snapshot from live catalog.
    expect(listTools).toHaveBeenCalledTimes(5)
    expect(broker.getRunSnapshotCount()).toBe(2)
  })

  it('truncates oversized MCP text results and structured text content with an explicit notice', async () => {
    const hugeString = 'A'.repeat(MAX_MCP_OUTPUT_BYTES + 5000)
    const hugeStructured = {
      content: [{ type: 'text', text: 'B'.repeat(MAX_MCP_OUTPUT_BYTES + 1000) }],
      isError: false,
    }
    const listTools = vi.fn(async () => [
      {
        name: 'mcp__demo__big_string',
        server_name: 'demo',
        tool_name: 'big_string',
        description: 'Huge string output',
        annotations: { readOnlyHint: true },
        read_only: true,
        destructive: false,
      },
      {
        name: 'mcp__demo__big_struct',
        server_name: 'demo',
        tool_name: 'big_struct',
        description: 'Huge structured output',
        annotations: { readOnlyHint: true },
        read_only: true,
        destructive: false,
      },
    ])
    const callTool = vi.fn(async (name: string) =>
      name === 'mcp__demo__big_string' ? hugeString : hugeStructured
    )
    const broker = new CatsToolBroker({ mcpBridge: { listTools, callTool } })

    const strRes = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'big-str',
        run_id: 'run-big-str',
        permission_mode: 'read_only',
        tool_id: 'mcp__demo__big_string',
        arguments: {},
      })
    )
    expect(strRes.status).toBe('ok')
    expect(typeof strRes.result).toBe('string')
    const truncatedString = strRes.result as string
    expect(Buffer.byteLength(truncatedString, 'utf8')).toBeLessThanOrEqual(MAX_MCP_OUTPUT_BYTES)
    expect(truncatedString.endsWith(MCP_OUTPUT_TRUNCATION_NOTICE)).toBe(true)
    expect(truncatedString.startsWith('A')).toBe(true)

    const structRes = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'big-struct',
        run_id: 'run-big-struct',
        permission_mode: 'read_only',
        tool_id: 'mcp__demo__big_struct',
        arguments: {},
      })
    )
    expect(structRes.status).toBe('ok')
    const structured = structRes.result as {
      content: Array<{ type: string; text?: string }>
      isError?: boolean
      truncated?: boolean
    }
    const text = structured.content[0].text ?? ''
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_MCP_OUTPUT_BYTES)
    expect(text.endsWith(MCP_OUTPUT_TRUNCATION_NOTICE)).toBe(true)
    expect(text.startsWith('B')).toBe(true)
    expect(structured.isError).toBe(false)
    expect(structured.truncated).toBe(true)
    // Original MCP payload must not be mutated in place.
    expect(hugeStructured.content[0].text.length).toBe(MAX_MCP_OUTPUT_BYTES + 1000)
  })

  it('routes AskUserQuestion through approval with full tool_args and returns updated_input answers', async () => {
    const bridge = new CatsApprovalBridge()
    const broker = new CatsToolBroker({ approvalBridge: bridge })
    const questions = [
      {
        question: 'Which environment?',
        header: 'Env',
        options: [
          { label: 'Staging', description: 'Stage environment' },
          { label: 'Prod', description: 'Production environment' },
        ],
        multiSelect: false,
      },
    ]

    const execPromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-ask-approve',
        run_id: 'run-ask',
        cat_id: 'cat-1',
        tool_call_id: 'call-ask',
        permission_mode: 'controlled',
        tool_id: 'AskUserQuestion',
        arguments: { questions },
      })
    )

    await new Promise(resolve => setTimeout(resolve, 10))
    const pending = bridge.listPending('cat-1')
    expect(pending).toHaveLength(1)
    expect(pending[0].tool_name).toBe('AskUserQuestion')
    expect(pending[0].tool_args).toEqual({ questions })

    const decided = bridge.decideApproval({
      approval_id: pending[0].approval_id,
      decision: 'approve',
      updated_input: {
        answers: { 'Which environment?': 'Staging' },
        annotations: { 'Which environment?': { notes: 'use staging' } },
      },
    })
    expect(decided?.status).toBe('approved')

    const res = await execPromise
    expect(res.status).toBe('ok')
    const text = res.result as string
    expect(text).toContain('"Which environment?"="Staging"')
    expect(text).toContain('user notes: use staging')
    bridge.dispose()
  })

  it('allows AskUserQuestion without workspace_path in workspace_write mode and still requires approval', async () => {
    const bridge = new CatsApprovalBridge()
    const broker = new CatsToolBroker({ approvalBridge: bridge })
    const questions = [
      {
        question: 'Which destination?',
        header: 'Dest',
        options: [
          { label: 'Shennongjia', description: 'Skiing and snow forest' },
          { label: 'Wudang', description: 'Mountain snow scenery' },
        ],
      },
    ]

    const execPromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-ask-no-ws',
        run_id: 'run-ask-no-ws',
        cat_id: 'cat-1',
        tool_call_id: 'call-ask-no-ws',
        workspace_path: undefined,
        permission_mode: 'workspace_write',
        tool_id: 'AskUserQuestion',
        arguments: { questions },
      })
    )

    await new Promise(resolve => setTimeout(resolve, 10))
    const pending = bridge.listPending('cat-1')
    expect(pending).toHaveLength(1)
    expect(pending[0].tool_name).toBe('AskUserQuestion')
    expect(pending[0].workspace_path).toBe('')

    const decided = bridge.decideApproval({
      approval_id: pending[0].approval_id,
      decision: 'approve',
      updated_input: {
        answers: { 'Which destination?': 'Shennongjia' },
      },
    })
    expect(decided?.status).toBe('approved')

    const res = await execPromise
    expect(res.status).toBe('ok')
    expect(res.result as string).toContain('"Which destination?"="Shennongjia"')

    const readWithoutWorkspace = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-read-no-ws',
        run_id: 'run-ask-no-ws',
        cat_id: 'cat-1',
        workspace_path: undefined,
        permission_mode: 'workspace_write',
        tool_id: 'read_file',
        arguments: { path: 'README.md' },
      })
    )
    expect(readWithoutWorkspace.status).toBe('denied')
    expect(readWithoutWorkspace.error?.code).toBe('workspace_required')
    bridge.dispose()
  })

  it('denies AskUserQuestion when the user rejects the approval', async () => {
    const bridge = new CatsApprovalBridge()
    const broker = new CatsToolBroker({ approvalBridge: bridge })

    const execPromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-ask-reject',
        run_id: 'run-ask-reject',
        tool_call_id: 'call-ask-reject',
        permission_mode: 'controlled',
        tool_id: 'AskUserQuestion',
        arguments: {
          questions: [
            {
              question: 'Continue?',
              header: 'Confirm',
              options: [{ label: 'Yes' }, { label: 'No' }],
            },
          ],
        },
      })
    )

    await new Promise(resolve => setTimeout(resolve, 10))
    const pending = bridge.listPending('cat-1')
    expect(pending).toHaveLength(1)
    bridge.decideApproval({
      approval_id: pending[0].approval_id,
      decision: 'reject',
      updated_input: { answers: { 'Continue?': 'Yes' } },
    })

    const res = await execPromise
    expect(res.status).toBe('denied')
    expect(res.error?.code).toBe('approval_not_approved')
    bridge.dispose()
  })

  it('gracefully degrades AskUserQuestion without an approval bridge', async () => {
    const broker = new CatsToolBroker()
    const res = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-ask-degraded',
        run_id: 'run-ask-degraded',
        permission_mode: 'controlled',
        tool_id: 'AskUserQuestion',
        arguments: {
          questions: [
            {
              question: 'Pick one?',
              header: 'Pick',
              options: [{ label: 'Alpha' }, { label: 'Beta' }],
            },
          ],
        },
      })
    )

    expect(res.status).toBe('ok')
    expect(res.result).toContain('No interactive user available in this context')
    expect(res.result).toContain('Decide yourself using the options you proposed')
  })

  it('rejects malformed AskUserQuestion questions fail-closed with invalid_args', async () => {
    const broker = new CatsToolBroker()
    const option = (label: string) => ({ label })
    const invalidArgs: Array<Record<string, unknown>> = [
      { questions: [] },
      {
        questions: [
          {
            question: 'Pick one?',
            header: 'Pick',
            options: [option('Only option')],
          },
        ],
      },
      {
        questions: [
          {
            question: '',
            header: 'Pick',
            options: [option('A'), option('B')],
          },
        ],
      },
      {
        questions: [
          {
            question: 'Pick one?',
            header: 'Pick',
            options: [option(''), option('B')],
          },
        ],
      },
    ]

    for (const [index, args] of invalidArgs.entries()) {
      const res = await broker.execute(
        makeRequest(workspaceDir, {
          request_id: `req-ask-invalid-${index}`,
          run_id: `run-ask-invalid-${index}`,
          permission_mode: 'controlled',
          tool_id: 'AskUserQuestion',
          arguments: args,
        })
      )
      expect(res.status).toBe('denied')
      expect(res.error?.code).toBe('invalid_args')
    }
  })
})

describe('CatsSidecarManager loopback Tool RPC', () => {
  let tempRoot: string
  let workspaceDir: string

  beforeEach(() => {
    const baseTmp = process.env.TEMP || os.tmpdir()
    tempRoot = fs.mkdtempSync(path.join(baseTmp, 'cats-rpc-test-'))
    workspaceDir = path.join(tempRoot, 'ws')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.writeFileSync(path.join(workspaceDir, 'readme.txt'), 'hello rpc', 'utf8')
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('enforces Bearer token auth (401 on missing/bad token) and executes broker on valid token', async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const child = new FakeChild()
    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      capturedEnv = opts.env
      return child
    })
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({ token: 'tok_1', csrf_token: 'csrf_1', session: { id: 's1' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const manager = new CatsSidecarManager({
      dataDir: tempRoot,
      configPath: path.join(tempRoot, 'agent-config.json'),
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      spawnFn: spawnMock,
      fetchFn: fetchMock as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      toolBroker: new CatsToolBroker(),
    })

    try {
      const startPromise = manager.ensureStarted()
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
      child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
      const status = await startPromise
      expect(status.state).toBe('ready')

      // Status must never leak RPC URL or token to renderer.
      expect(JSON.stringify(status)).not.toContain('tool-rpc')
      expect(capturedEnv?.CATS_TOOL_RPC_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal\/cats\/tool-rpc$/)
      expect(capturedEnv?.CATS_TOOL_RPC_TOKEN).toMatch(/^[0-9a-f]{64}$/)

      const rpcUrl = capturedEnv!.CATS_TOOL_RPC_URL!
      const rpcToken = capturedEnv!.CATS_TOOL_RPC_TOKEN!

      // Missing token -> 401
      const noAuth = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(makeRequest(workspaceDir, { arguments: { path: 'readme.txt' } })),
      })
      expect(noAuth.status).toBe(401)

      // Wrong token -> 401
      const badAuth = await fetch(rpcUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer wrong-token',
        },
        body: JSON.stringify(makeRequest(workspaceDir, { arguments: { path: 'readme.txt' } })),
      })
      expect(badAuth.status).toBe(401)

      // Valid token -> 200 CatsToolResult
      const validRes = await fetch(rpcUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${rpcToken}`,
        },
        body: JSON.stringify(makeRequest(workspaceDir, { arguments: { path: 'readme.txt' } })),
      })
      expect(validRes.status).toBe(200)
      const body = (await validRes.json()) as { status: string; result?: { content?: string } }
      expect(body.status).toBe('ok')
      expect(body.result?.content).toBe('hello rpc')
    } finally {
      await manager.stop()
    }
  })

  it('exposes authenticated dynamic MCP tool catalog and filters by permission_mode', async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const child = new FakeChild()
    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      capturedEnv = opts.env
      return child
    })
    const broker = new CatsToolBroker({
      mcpBridge: {
        listTools: async () => [
          {
            name: 'mcp__demo__lookup',
            server_name: 'demo',
            tool_name: 'lookup',
            description: 'Read-only lookup',
            input_schema: { type: 'object', properties: { query: { type: 'string' } } },
            annotations: { readOnlyHint: true },
            read_only: true,
            destructive: false,
          },
          {
            name: 'mcp__demo__destroy',
            server_name: 'demo',
            tool_name: 'destroy',
            description: 'Destructive tool',
            input_schema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: false, destructiveHint: true },
            read_only: false,
            destructive: true,
          },
        ],
        callTool: async () => 'unused',
      },
    })
    const manager = new CatsSidecarManager({
      dataDir: tempRoot,
      configPath: path.join(tempRoot, 'agent-config.json'),
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      spawnFn: spawnMock,
      fetchFn: vi.fn(async () => {
        return new Response(
          JSON.stringify({ token: 'tok_1', csrf_token: 'csrf_1', session: { id: 's1' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }) as unknown as typeof fetch,
      killTreeFn: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      toolBroker: broker,
    })
    try {
      const startPromise = manager.ensureStarted()
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
      child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
      const status = await startPromise
      expect(status.state).toBe('ready')
      expect(JSON.stringify(status)).not.toContain('tool-catalog')
      expect(capturedEnv?.CATS_TOOL_RPC_CATALOG_URL).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/internal\/cats\/tool-catalog$/
      )
      const catalogUrl = capturedEnv!.CATS_TOOL_RPC_CATALOG_URL!
      const token = capturedEnv!.CATS_TOOL_RPC_TOKEN!

      const noAuth = await fetch(catalogUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ permission_mode: 'read_only' }),
      })
      expect(noAuth.status).toBe(401)

      const readOnlyRes = await fetch(catalogUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ permission_mode: 'read_only' }),
      })
      expect(readOnlyRes.status).toBe(200)
      const readOnlyBody = (await readOnlyRes.json()) as { tools: Array<{ name: string }> }
      expect(readOnlyBody.tools.map(t => t.name)).toEqual(['mcp__demo__lookup'])

      const controlledRes = await fetch(catalogUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ permission_mode: 'controlled' }),
      })
      expect(controlledRes.status).toBe(200)
      const controlledBody = (await controlledRes.json()) as { tools: Array<{ name: string }> }
      expect(controlledBody.tools.map(t => t.name)).toEqual([
        'mcp__demo__destroy',
        'mcp__demo__lookup',
      ])
    } finally {
      await manager.stop()
    }
  })
})
