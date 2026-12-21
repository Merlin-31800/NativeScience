import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { query } from '../../src/agent/core/query'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { MockLLMProvider } from '../../src/main/agent/providers/LLMProvider'
import { CatsSidecarManager, type CatsChildProcessLike } from '../../src/main/cats/CatsSidecarManager'

class FakeChild extends EventEmitter implements CatsChildProcessLike {
  pid = 7331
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

describe('J2AP item 2: query.ts forwards MCP metadata to PermissionEngine.evaluate', () => {
  it('passes mcpAnnotations-derived mcpMeta for mcp__ tools', async () => {
    const registry = new ToolRegistry()
    const execute = vi.fn(async () => 'ok')
    registry.registerTool({
      name: 'mcp__srv__ro',
      description: 'read-only annotated tool',
      parameters: z.object({}),
      isMcp: true,
      mcpAnnotations: { readOnlyHint: true, destructiveHint: false },
      isReadOnly: () => true,
      isDestructive: () => false,
      execute,
    } as any)
    const provider = new MockLLMProvider()
    provider.queueResponse({ thinking: 'call', toolCalls: [{ id: 'tc1', name: 'mcp__srv__ro', arguments: {} }] })
    provider.queueResponse({ thinking: 'done', content: 'done' })
    const evaluate = vi.fn(() => ({ allowed: true, requiresApproval: false, behavior: 'allow' as const }))
    for await (const _event of query({
      messages: [{ role: 'user', content: 'go' }],
      toolRegistry: registry,
      provider,
      workspaceRoot: process.cwd(),
      permissionEngine: { evaluate } as any,
      permissionMode: 'ask',
    })) {
      // drain
    }
    expect(evaluate).toHaveBeenCalledWith('mcp__srv__ro', expect.any(Object), 'ask', {
      mcpMeta: { readOnlyHint: true, destructiveHint: false },
    })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('falls back to isReadOnly/isDestructive when mcpAnnotations is absent, and leaves non-MCP calls unchanged', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({
      name: 'mcp__srv__fallback',
      description: 'no annotations',
      parameters: z.object({}),
      isMcp: true,
      isReadOnly: () => true,
      isDestructive: () => false,
      execute: async () => 'ok',
    } as any)
    registry.registerTool({
      name: 'echo_plain',
      description: 'plain tool',
      parameters: z.object({}),
      isReadOnly: () => true,
      execute: async () => 'plain',
    } as any)
    const provider = new MockLLMProvider()
    provider.queueResponse({
      thinking: 'call',
      toolCalls: [
        { id: 'tc1', name: 'mcp__srv__fallback', arguments: {} },
        { id: 'tc2', name: 'echo_plain', arguments: {} },
      ],
    })
    provider.queueResponse({ thinking: 'done', content: 'done' })
    const evaluate = vi.fn(() => ({ allowed: true, requiresApproval: false, behavior: 'allow' as const }))
    for await (const _event of query({
      messages: [{ role: 'user', content: 'go' }],
      toolRegistry: registry,
      provider,
      workspaceRoot: process.cwd(),
      permissionEngine: { evaluate } as any,
      permissionMode: 'ask',
    })) {
      // drain
    }
    expect(evaluate).toHaveBeenCalledWith('mcp__srv__fallback', expect.any(Object), 'ask', {
      mcpMeta: { readOnly: true, destructive: false },
    })
    const plainCall = evaluate.mock.calls.find(call => call[0] === 'echo_plain')
    expect(plainCall).toBeDefined()
    expect(plainCall).toHaveLength(3)
  })
})

describe('J2AP item 3: stop()/in-flight startup generation guard', () => {
  const createManager = (spawnFn: any, extra: Record<string, unknown> = {}) =>
    new CatsSidecarManager({
      dataDir: 'D:\\Temp\\cats-j2ap-test',
      configPath: 'D:\\Temp\\cats-j2ap-test\\agent-config.json',
      scriptPath: 'D:\\repo\\sidecar\\cats_host.py',
      catsRepoPath: 'D:\\workspace\\nexuscode\\cats',
      spawnFn,
      fetchFn: vi.fn(async () => new Response(JSON.stringify({ token: 't', csrf: 'c', session: { id: 's' } }), { status: 200, headers: { 'content-type': 'application/json' } })) as any,
      killTreeFn: async () => undefined,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      toolBroker: { listMcpTools: vi.fn(async () => []), execute: vi.fn() } as any,
      ...extra,
    })

  it('stop() during a pending loopback bind never spawns the sidecar afterwards', async () => {
    const spawnMock = vi.fn()
    const manager = createManager(spawnMock)
    const starting = manager.ensureStarted()
    await manager.stop()
    const status = await starting
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(spawnMock).not.toHaveBeenCalled()
    expect(status.state).toBe('stopped')
    expect(manager.getStatus().state).toBe('stopped')
  })

  it('late cats_ready after stop() cannot flip status back to ready', async () => {
    let child: FakeChild | null = null
    const spawnMock = vi.fn(() => {
      child = new FakeChild()
      return child
    })
    const manager = createManager(spawnMock)
    const starting = manager.ensureStarted()
    const deadline = Date.now() + 2000
    while (!child && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    expect(child).not.toBeNull()
    await manager.stop()
    child!.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(manager.getStatus().state).toBe('stopped')
    child!.emit('exit', 0, null)
    const status = await starting
    expect(status.state).toBe('stopped')
  })
})