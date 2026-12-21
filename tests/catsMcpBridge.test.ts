import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'
import { closeMcpConnections, ensureMcpManager, wrapMcpTool } from '../src/main/agent/mcp'
import { CatsApprovalBridge, computeArgsHash } from '../src/main/cats/CatsApprovalBridge'
import { CatsPermissionPolicy, type CatsToolRequest } from '../src/main/cats/CatsPermissionPolicy'
import { CatsToolBroker } from '../src/main/cats/CatsToolBroker'

function futureDeadline(msFromNow = 60_000): string {
  return new Date(Date.now() + msFromNow).toISOString()
}

function makeRequest(workspacePath: string, overrides: Partial<CatsToolRequest> = {}): CatsToolRequest {
  return {
    request_id: 'req-1',
    run_id: 'run-1',
    cat_id: 'cat-1',
    tool_call_id: 'call-1',
    workspace_path: workspacePath,
    permission_mode: 'read_only',
    tool_id: 'mcp__demo__lookup',
    arguments: { query: 'hello' },
    deadline: futureDeadline(),
    ...overrides,
  }
}

describe('CatsPermissionPolicy MCP matrix', () => {
  const policy = new CatsPermissionPolicy()

  it('read_only only allows readOnlyHint MCP tools and fails closed without metadata', () => {
    expect(policy.evaluateMcp('read_only', { readOnlyHint: true }, 'mcp__demo__lookup')).toEqual({
      allowed: true,
    })
    for (const meta of [
      { readOnlyHint: false, destructiveHint: false },
      { readOnlyHint: false, destructiveHint: true },
      {},
    ]) {
      const decision = policy.evaluateMcp('read_only', meta, 'mcp__demo__write')
      expect(decision.allowed).toBe(false)
      expect(decision.requiresApproval).toBeUndefined()
      expect(decision.code).toBe('permission_denied')
    }
    const noMeta = policy.evaluate('read_only', 'mcp__demo__lookup')
    expect(noMeta.allowed).toBe(false)
    expect(noMeta.code).toBe('unknown_tool')
  })

  it('controlled requires per-call approval for non-read-only MCP tools', () => {
    expect(policy.evaluateMcp('controlled', { readOnlyHint: true })).toEqual({ allowed: true })
    const decision = policy.evaluateMcp('controlled', { readOnlyHint: false, destructiveHint: false })
    expect(decision.allowed).toBe(false)
    expect(decision.requiresApproval).toBe(true)
    expect(decision.code).toBe('permission_denied')
  })

  it('workspace_write asks for all non-read-only MCP tools (including destructiveHint=false) and allows read-only', () => {
    expect(policy.evaluateMcp('workspace_write', { readOnlyHint: true })).toEqual({ allowed: true })
    for (const meta of [
      { readOnlyHint: false, destructiveHint: false },
      { readOnlyHint: false, destructiveHint: true },
      { readOnlyHint: false },
      {},
    ]) {
      const decision = policy.evaluateMcp('workspace_write', meta, 'mcp__demo__write')
      expect(decision.allowed).toBe(false)
      expect(decision.requiresApproval).toBe(true)
      expect(decision.code).toBe('permission_denied')
    }
  })
})

describe('CatsToolBroker dynamic MCP bridge', () => {
  let tempRoot: string
  let workspaceDir: string
  let registry: ToolRegistry
  let bridge: CatsApprovalBridge
  let broker: CatsToolBroker
  let lookupCalls: ReturnType<typeof vi.fn>
  let safeWriteCalls: ReturnType<typeof vi.fn>
  let destructiveCalls: ReturnType<typeof vi.fn>

  beforeEach(() => {
    const baseTmp = process.env.TEMP || os.tmpdir()
    tempRoot = fs.mkdtempSync(path.join(baseTmp, 'cats-mcp-test-'))
    workspaceDir = path.join(tempRoot, 'workspace')
    fs.mkdirSync(workspaceDir, { recursive: true })
    registry = new ToolRegistry()
    ensureMcpManager(registry, workspaceDir, { scopes: [] })

    lookupCalls = vi.fn(async (_name: string, args: Record<string, unknown>) => ({
      content: [{ type: 'text', text: `lookup:${String(args.query ?? '')}` }],
    }))
    safeWriteCalls = vi.fn(async () => ({ content: [{ type: 'text', text: 'safe-write-ok' }] }))
    destructiveCalls = vi.fn(async () => ({ content: [{ type: 'text', text: 'destructive-ok' }] }))

    registry.registerTool(
      wrapMcpTool(
        'demo',
        {
          name: 'lookup',
          description: 'Read-only lookup',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          annotations: { readOnlyHint: true },
        },
        lookupCalls
      )
    )
    registry.registerTool(
      wrapMcpTool(
        'demo',
        {
          name: 'safe_write',
          description: 'Non-destructive write',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        safeWriteCalls
      )
    )
    registry.registerTool(
      wrapMcpTool(
        'demo',
        {
          name: 'destroy',
          description: 'Destructive mutation',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        destructiveCalls
      )
    )

    bridge = new CatsApprovalBridge()
    broker = new CatsToolBroker({ approvalBridge: bridge, mcpRegistry: registry })
  })

  afterEach(async () => {
    bridge.dispose()
    await closeMcpConnections(registry).catch(() => undefined)
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('discovers connected MCP tools via getMcpManager(registry) and filters by permission mode', async () => {
    const all = await broker.listMcpTools()
    expect(all.map(t => t.name)).toEqual([
      'mcp__demo__destroy',
      'mcp__demo__lookup',
      'mcp__demo__safe_write',
    ])
    const readOnly = await broker.listMcpTools('read_only')
    expect(readOnly.map(t => t.name)).toEqual(['mcp__demo__lookup'])
    expect(readOnly[0]).toMatchObject({
      server_name: 'demo',
      tool_name: 'lookup',
      read_only: true,
      annotations: { readOnlyHint: true },
    })
    const controlled = await broker.listMcpTools('controlled')
    expect(controlled.map(t => t.name)).toEqual(all.map(t => t.name))
    const workspaceWrite = await broker.listMcpTools('workspace_write')
    expect(workspaceWrite.map(t => t.name)).toEqual(all.map(t => t.name))
  })

  it('denies non-read-only MCP tools in read_only without calling the server', async () => {
    const res = await broker.execute(
      makeRequest(workspaceDir, {
        permission_mode: 'read_only',
        tool_id: 'mcp__demo__destroy',
        arguments: { path: 'a.txt' },
      })
    )
    expect(res.status).toBe('denied')
    expect(res.error?.code).toBe('permission_denied')
    expect(res.audit_id).toMatch(/^audit_/)
    expect(destructiveCalls).not.toHaveBeenCalled()

    const unknown = await broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-unknown',
        permission_mode: 'read_only',
        tool_id: 'mcp__demo__missing',
      })
    )
    expect(unknown.status).toBe('denied')
    expect(unknown.error?.code).toBe('unknown_tool')
  })

  it('executes read-only MCP tools through the Tool RPC broker path', async () => {
    const res = await broker.execute(
      makeRequest(workspaceDir, {
        permission_mode: 'read_only',
        tool_id: 'mcp__demo__lookup',
        arguments: { query: 'native' },
      })
    )
    expect(res.status).toBe('ok')
    expect(res.result).toBe('lookup:native')
    expect(lookupCalls).toHaveBeenCalledTimes(1)
    expect(lookupCalls.mock.calls[0][0]).toBe('lookup')
    expect(lookupCalls.mock.calls[0][1]).toEqual({ query: 'native' })
  })

  it('controlled mode requires per-call Needs You approval bound to MCP tool name + args + workspace', async () => {
    const args = { path: 'notes.txt', content: 'mcp payload' }
    const firstPromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-ctrl-1',
        tool_call_id: 'call-ctrl-1',
        idempotency_key: 'idem-ctrl-1',
        permission_mode: 'controlled',
        tool_id: 'mcp__demo__safe_write',
        arguments: args,
      })
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const pending1 = bridge.listPending('cat-1')
    expect(pending1).toHaveLength(1)
    expect(pending1[0].tool_name).toBe('mcp__demo__safe_write')
    expect(pending1[0].permission_mode).toBe('controlled')
    expect(pending1[0].workspace_path).toBe(fs.realpathSync(workspaceDir))
    expect(pending1[0].normalized_args_hash).toBe(computeArgsHash(args))
    expect(pending1[0].args_preview).toContain('notes.txt')
    expect(safeWriteCalls).not.toHaveBeenCalled()

    bridge.decideApproval({ approval_id: pending1[0].approval_id, decision: 'approve' })
    const first = await firstPromise
    expect(first.status).toBe('ok')
    expect(first.result).toBe('safe-write-ok')
    expect(safeWriteCalls).toHaveBeenCalledTimes(1)

    // Replay of the consumed approval must be denied fail-closed.
    const replay = bridge.verifyAndConsume(pending1[0].approval_id, {
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'call-ctrl-1',
      tool_name: 'mcp__demo__safe_write',
      normalized_args_hash: pending1[0].normalized_args_hash,
      workspace_path: pending1[0].workspace_path,
      permission_mode: 'controlled',
    })
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.code).toBe('approval_replayed')

    // Second call still needs its own fresh approval (逐次审批).
    const secondPromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-ctrl-2',
        tool_call_id: 'call-ctrl-2',
        idempotency_key: 'idem-ctrl-2',
        permission_mode: 'controlled',
        tool_id: 'mcp__demo__safe_write',
        arguments: { path: 'second.txt' },
      })
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const pending2 = bridge.listPending('cat-1')
    expect(pending2).toHaveLength(1)
    expect(pending2[0].approval_id).not.toBe(pending1[0].approval_id)
    expect(safeWriteCalls).toHaveBeenCalledTimes(1)

    bridge.decideApproval({ approval_id: pending2[0].approval_id, decision: 'reject' })
    const second = await secondPromise
    expect(second.status).toBe('denied')
    expect(second.error?.code).toBe('approval_not_approved')
    expect(safeWriteCalls).toHaveBeenCalledTimes(1)
  })

  it('workspace_write requires approval for non-destructive and destructive MCP tools', async () => {
    const safePromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-safe-write',
        tool_call_id: 'call-safe-write',
        permission_mode: 'workspace_write',
        tool_id: 'mcp__demo__safe_write',
        arguments: { path: 'safe.txt' },
      })
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const safePending = bridge.listPending('cat-1')
    expect(safePending).toHaveLength(1)
    expect(safePending[0].tool_name).toBe('mcp__demo__safe_write')
    expect(safeWriteCalls).not.toHaveBeenCalled()
    bridge.decideApproval({ approval_id: safePending[0].approval_id, decision: 'approve' })
    const safe = await safePromise
    expect(safe.status).toBe('ok')
    expect(safe.result).toBe('safe-write-ok')
    expect(safeWriteCalls).toHaveBeenCalledTimes(1)

    const destructivePromise = broker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-destructive',
        tool_call_id: 'call-destructive',
        permission_mode: 'workspace_write',
        tool_id: 'mcp__demo__destroy',
        arguments: { path: 'victim.txt' },
      })
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const pending = bridge.listPending('cat-1')
    expect(pending).toHaveLength(1)
    expect(pending[0].tool_name).toBe('mcp__demo__destroy')
    expect(destructiveCalls).not.toHaveBeenCalled()
    bridge.decideApproval({ approval_id: pending[0].approval_id, decision: 'approve' })
    const destructive = await destructivePromise
    expect(destructive.status).toBe('ok')
    expect(destructive.result).toBe('destructive-ok')
  })

  it('workspace_write without an approval bridge denies approval_unavailable instead of dispatching', async () => {
    const noBridgeBroker = new CatsToolBroker({ mcpRegistry: registry })
    const res = await noBridgeBroker.execute(
      makeRequest(workspaceDir, {
        request_id: 'req-no-bridge',
        permission_mode: 'workspace_write',
        tool_id: 'mcp__demo__safe_write',
        arguments: { path: 'safe.txt' },
      })
    )
    expect(res.status).toBe('denied')
    expect(res.error?.code).toBe('approval_unavailable')
    expect(safeWriteCalls).not.toHaveBeenCalled()
  })

  it('supports an injected remote MCP bridge for host-proxied tools', async () => {
    const listTools = vi.fn(async () => [
      {
        name: 'mcp__remote__search',
        server_name: 'remote',
        tool_name: 'search',
        description: 'Remote search',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } },
        annotations: { readOnlyHint: true },
        read_only: true,
        destructive: false,
      },
    ])
    const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => ({
      content: [{ type: 'text', text: `remote:${String(args.q)}` }],
      isError: false,
    }))
    const remoteBroker = new CatsToolBroker({ mcpBridge: { listTools, callTool } })
    const listed = await remoteBroker.listMcpTools('read_only')
    expect(listed.map(t => t.name)).toEqual(['mcp__remote__search'])
    const res = await remoteBroker.execute(
      makeRequest(workspaceDir, {
        permission_mode: 'read_only',
        tool_id: 'mcp__remote__search',
        arguments: { q: 'cats' },
      })
    )
    expect(res.status).toBe('ok')
    expect(callTool).toHaveBeenCalledWith(
      'mcp__remote__search',
      { q: 'cats' },
      {
        workspaceRoot: fs.realpathSync(workspaceDir),
        toolCallId: 'call-1',
        // J2Y/NEW-01: MCP bridge dispatch forwards the run/cat/permission binding.
        runId: 'run-1',
        catId: 'cat-1',
        permissionMode: 'read_only',
      }
    )
    expect(res.result).toEqual({ content: [{ type: 'text', text: 'remote:cats' }], isError: false })
  })
})