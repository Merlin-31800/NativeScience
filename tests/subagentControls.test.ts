import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { SubagentManager, type SubagentManagerOptions } from '../src/main/agent/subagents/SubagentManager'
import { loadBuiltInRolesOnly } from '../src/main/agent/subagents/roles'
import { listDiskSubagents, readSubagentDetail, writeSubagentMeta } from '../src/main/agent/subagents/transcript'
import { SubagentStateStore } from '../src/main/agent/subagents/SubagentStateStore'
import { subagentControlSchema } from '../src/main/agent/subagents/control'
import { createSubagentTools } from '../src/main/agent/subagents/subagentTools'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'
import { ApprovalStore } from '../src/main/agent/permissions/codexPolicy'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import type { ProviderConfig } from '../src/shared/types'

let root: string
const sessionId = 'test-session'
const managers: SubagentManager[] = []
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'native-science-subagents-')) })
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.closeAll()
  rmSync(root, { recursive: true, force: true })
})

function make(options: Partial<SubagentManagerOptions> = {}) {
  const manager = new SubagentManager({
    workspaceRoot: root, sessionId, transcriptDir: root, multiAgentV2: true,
    persistencePath: join(root, 'state.json'), roles: loadBuiltInRolesOnly(), toolRegistry: new ToolRegistry(),
    getProvider: () => new MockLLMProvider(),
    getExecutionContext: () => ({ permissionMode: 'ask', permissionEngine: new PermissionEngine() }),
    ...options,
  })
  managers.push(manager)
  return manager
}

function target(manager: SubagentManager, agentId: string) {
  return { sessionId, agentId, runId: manager.inspect(agentId)!.run_id! }
}

async function waitFor(condition: () => boolean) {
  const until = Date.now() + 2500
  while (!condition()) {
    if (Date.now() > until) throw new Error('expected state not reached')
    await Bun.sleep(5)
  }
}

describe('desktop subagent controls', () => {
  it('accepts only scoped actions, never permission overrides, cron follow-ups, or blank messages', async () => {
    const manager = make({ sessionId: 'cron-job' })
    const id = manager.spawn({ message: 'scheduled' }).agent_id
    await manager.wait([id], 1500)
    const request = { ...target(manager, id), sessionId: 'cron-job', action: 'send' as const, message: 'next', hostEpoch: 'host' }
    expect(subagentControlSchema.safeParse(request).success).toBeTrue()
    expect(subagentControlSchema.safeParse({ ...request, permissionMode: 'bypass' }).success).toBeFalse()
    expect(subagentControlSchema.safeParse({ ...request, message: '  ' }).success).toBeFalse()
    await expect(manager.control(request)).rejects.toThrow()
  })

  it('inspects an evicted task without reclaiming a slot, resumes it only on a valid command', async () => {
    const manager = make({ residencyLimit: 1 })
    const a = manager.spawn({ message: 'first' }).agent_id
    await manager.wait([a], 1500)
    const b = manager.spawn({ message: 'second' }).agent_id
    await manager.wait([b], 1500)
    const previous = target(manager, a)
    expect(manager.listForUi()).toHaveLength(2)
    expect(manager.inspect(a)?.read_only).toBeFalse()
    expect(manager.list()[0].agent_id).toBe(b)
    await expect(manager.control({ ...previous, action: 'send', message: 'invalid', runId: 'other' })).rejects.toThrow()
    expect(manager.list()[0].agent_id).toBe(b)
    await manager.control({ ...previous, action: 'send', message: 'continue' })
    await manager.wait([a], 1500)
    expect(manager.list()[0].agent_id).toBe(a)
    expect(manager.inspect(a)?.messages.some(m => m.content?.includes('continue'))).toBeTrue()
  })

  it('isolates V2 parent and sibling command grants while preserving the parent approval callback', async () => {
    let calls = 0
    let prompts = 0
    const registry = new ToolRegistry()
    const store = new ApprovalStore()
    const context = {
      permissionMode: 'ask' as const, permissionEngine: new PermissionEngine(), approvalStore: store,
      onApprovalRequired: async () => ({ approved: ++prompts === 1, decision: 'approved-for-session' as const }),
    }
    registry.registerTool({
      name: 'run_command', description: 'probe', parameters: z.object({ command: z.string() }), requiresApproval: () => true,
      execute: async () => { calls++; return 'ok' },
    })
    const manager = make({ toolRegistry: registry, getProvider: () => {
      const provider = new MockLLMProvider()
      provider.queueResponse({ toolCalls: [{ id: 'command', name: 'run_command', arguments: { command: 'echo test' } }] })
      provider.queueResponse({ content: 'done' })
      return provider
    } })
    for (const message of ['first', 'second']) {
      const { agent_id } = manager.spawn({ message }, context)
      await manager.wait([agent_id], 1500)
    }
    expect(prompts).toBe(2)
    expect(calls).toBe(1)
    expect(store.isApprovedForSession(ApprovalStore.commandKey('echo test', root))).toBeFalse()
  })

  it('routes explicit models by enabled provider, never falls back or reuses another provider key', async () => {
    const providerConfig = {
      activeProviderId: 'parent', activeModelId: 'default',
      providers: [
        { id: 'parent', enabled: true, apiKey: 'parent-key', models: [{ id: 'default', enabled: true }] },
        { id: 'child', enabled: true, apiKey: 'child-key', models: [{ id: 'different', enabled: true }] },
        { id: 'disabled', enabled: false, apiKey: 'disabled-key', models: [{ id: 'hidden', enabled: true }] },
        { id: 'missing', enabled: true, apiKey: '', models: [{ id: 'unavailable', enabled: true }] }
      ]
    } as ProviderConfig
    const seen: ProviderConfig[] = []
    const manager = make({ providerConfig, providerFactory: cfg => { seen.push(cfg); return new MockLLMProvider() } })
    const { agent_id } = manager.spawn({ message: 'child', model: 'different', parentAgentId: 'parent-1', parentPath: '/root/a' })
    await manager.wait([agent_id], 1500)
    expect(seen[0].activeProviderId).toBe('child')
    expect(manager.inspect(agent_id)).toMatchObject({
      source: 'host', provider_id: 'child', model: 'different', parent_agent_id: 'parent-1', workspace_root: root,
    })
    expect(() => manager.spawn({ message: 'disabled', model: 'hidden' })).toThrow()
    expect(() => manager.spawn({ message: 'no key', model: 'unavailable' })).toThrow()
    expect(seen).toHaveLength(1)
  })

  it('routes a nested follow-up approval to the child that actually requested the tool', async () => {
    const registry = new ToolRegistry()
    const executed: string[] = []
    registry.registerTool({
      name: 'run_command', description: 'probe', parameters: z.object({ command: z.string() }), requiresApproval: () => true,
      execute: async (_, ctx) => { executed.push(ctx.agentId!); return 'ok' },
    })
    const manager = make({
      toolRegistry: registry,
      getProvider: () => ({
        async chatStream(messages) {
          const prompt = messages.at(-1)?.content
          const toolCalls = prompt === '[follow-up task] delegate'
            ? [{ id: 'spawn', name: 'spawn_agent', arguments: { message: 'child task', task_name: 'nested' } }]
            : prompt === 'child task' ? [{ id: 'cmd', name: 'run_command', arguments: { command: 'echo test' } }] : []
          return { fullContent: toolCalls.length ? '' : 'done', fullThinking: '', toolCalls }
        },
      }),
    })
    for (const tool of createSubagentTools({ roles: loadBuiltInRolesOnly(), getManager: () => manager })) registry.registerTool(tool)
    const parent = manager.spawn({ message: 'parent' }).agent_id
    await manager.wait([parent], 1500)
    await manager.control({ ...target(manager, parent), action: 'send', message: 'delegate' })
    await manager.wait([parent], 1500)
    const child = manager.listForUi().find(item => item.task_name === 'nested')!
    expect(child.parent_agent_id).toBe(parent)
    await waitFor(() => Boolean(manager.inspect(child.agent_id)?.pending_approvals?.length) || !manager.hasRunning())
    const request = manager.inspect(child.agent_id)?.pending_approvals?.[0]
    expect(request).toBeDefined()
    await manager.control({ ...target(manager, child.agent_id), action: 'approve', approved: true, requestId: request!.id })
    await manager.wait([child.agent_id], 1500)
    expect(executed).toEqual([child.agent_id])
  })

  it('persists notification preferences and run identity, rejects stale or foreign commands', async () => {
    const notices: string[] = []
    const first = make({ notifyTerminal: n => notices.push(n.agent_id) })
    const a = first.spawn({ message: 'first', taskName: 'a' }).agent_id
    await first.wait([a], 1500)
    const old = target(first, a)
    expect(first.inspect(a)?.subscribed).toBe(true)
    await expect(first.control({ ...old, sessionId: 'other', action: 'subscribe', subscribed: false })).rejects.toThrow()
    await first.control({ ...old, action: 'subscribe', subscribed: false })
    const second = make({ notifyTerminal: n => notices.push(n.agent_id) })
    expect(second.inspect(a)?.subscribed).toBe(false)
    await second.control({ ...old, action: 'send', message: 'second' })
    await second.wait([a], 1500)
    expect(second.inspect(a)?.subscribed).toBe(false)
    expect(target(second, a).runId).not.toBe(old.runId)
    await expect(second.control({ ...old, action: 'send', message: 'second' })).rejects.toThrow()
    expect(notices).toEqual([a])
    await second.close(a)
    expect(second.inspect(a)).toMatchObject({ source: 'transcript', read_only: true, status: 'completed' })
    const disk = readSubagentDetail(root, sessionId, a)!
    expect(disk.messages.filter(m => m.content?.includes('second'))).toHaveLength(1)
    expect(disk.messages.filter(m => m.content === 'first')).toHaveLength(1)
    await expect(second.control({ ...old, action: 'interrupt' })).rejects.toThrow()
  })

  it('reconciles interrupted recoveries even when evicted and keeps the active task path unique', async () => {
    const state = new SubagentStateStore(join(root, 'state.json'))
    state.save(['a', 'b'].map((id, i) => ({
      agent_id: id, agent_type: 'general', agent_path: '/root/task_' + (i + 1), task_name: 'task_' + (i + 1),
      status: 'running', created_at: 101 + i, messages: [],
    })))
    const manager = make({ residencyLimit: 1 })
    expect((await manager.wait(['b'], 20)).results[0].status).toBe('interrupted')
    expect(manager.inspect('b')?.status).toBe('interrupted')
    expect(() => manager.spawn({ message: 'duplicate', taskName: 'task_1' })).toThrow()
    expect(manager.spawn({ message: 'unique' }).agent_path).toBe('/root/task_3')
  })

  it('pins the resolved catalog model when recovering a reasoning-only override', async () => {
    const seen: string[] = []
    const options: Partial<SubagentManagerOptions> = {
      providerConfig: {
        activeProviderId: 'local', activeModelId: 'before',
        providers: [{ id: 'local', enabled: true, apiKey: 'mock', models: [{ id: 'before', enabled: true }, { id: 'after', enabled: true }] }]
      } as ProviderConfig,
      providerFactory: cfg => { seen.push(cfg.activeModelId!); return new MockLLMProvider() },
    }
    const first = make(options)
    const id = first.spawn({ message: 'initial', reasoningEffort: 'high' }).agent_id
    await first.wait([id], 1500)
    const restored = make({ ...options, providerConfig: { ...options.providerConfig, activeModelId: 'after' } })
    expect(restored.inspect(id)?.read_only).toBeFalse()
    expect(seen).toEqual(['before', 'before'])
  })

  it('rejects invalid record identifiers before deriving a rollout path', () => {
    const state = new SubagentStateStore(join(root, 'state.json'))
    state.save([{ agent_id: '../other', agent_type: 'general', status: 'completed', created_at: 1, messages: [] }])
    expect(state.load()).toEqual([])
    expect(() => state.transcriptPath('../other')).toThrow()
  })

  it('never exposes a colliding session transcript and never shows a disk-only task as running', async () => {
    await writeSubagentMeta(root, 'sid/one', {
      session_id: 'sid/one', agent_id: 'agent', agent_type: 'general', created_at: 100, status: 'running',
    })
    expect(readSubagentDetail(root, 'sid_one', 'agent')).toBeNull()
    expect(readSubagentDetail(root, 'sid/one', 'agent')).toMatchObject({ status: 'interrupted', read_only: true })
    expect(listDiskSubagents(root)[0].status).toBe('interrupted')
  })

  it('keeps a late response from overwriting a resumed run after interruption', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let count = 0
    const manager = make({ getProvider: () => ({
      async chatStream() {
        const first = ++count === 1
        if (first) await gate
        return { fullContent: first ? 'late' : 'new', fullThinking: '', toolCalls: [] }
      },
    }) })
    const a = manager.spawn({ message: 'first' }).agent_id
    await waitFor(() => count === 1)
    await manager.interrupt(a)
    await manager.send(a, 'resume')
    await manager.wait([a], 1500)
    release()
    await Bun.sleep(20)
    expect(manager.inspect(a)?.messages.at(-1)?.content).toBe('new')
  })

  it('resumes tool activity and usage accounting after reload, without duplicate transcript messages', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({ name: 'probe', description: 'probe', parameters: z.object({}), requiresApproval: () => false, execute: async () => 'ok' })
    const first = make({ toolRegistry: registry })
    const id = first.spawn({ message: 'start' }).agent_id
    await first.wait([id], 1500)
    const mock = new MockLLMProvider()
    mock.queueResponse({ toolCalls: [{ id: 'call-1', name: 'probe', arguments: {} }] })
    mock.queueResponse({ content: 'done' })
    const restored = make({ toolRegistry: registry, getProvider: () => mock })
    await restored.send(id, 'continue')
    await restored.wait([id], 1500)
    expect(restored.inspect(id)?.recent_activity?.[0]).toMatchObject({ tool_call_id: 'call-1', tool_name: 'probe', phase: 'complete' })
    await restored.close(id)
    expect(readSubagentDetail(root, sessionId, id)?.recent_activity?.[0]?.tool_call_id).toBe('call-1')
  })

  it('isolates approvals by child and run, ignores sibling grants, rechecks policy and cleans up expiration and aborts', async () => {
    let mode: 'ask' | 'plan' = 'ask'
    const executed: string[] = []
    const registry = new ToolRegistry()
    const store = new ApprovalStore()
    store.record(ApprovalStore.commandKey('echo child', root), { type: 'approved-for-session' })
    registry.registerTool({
      name: 'run_command', description: 'probe', parameters: z.object({ command: z.string() }), requiresApproval: () => true,
      execute: async (_, ctx) => { executed.push(ctx.agentId!); return 'executed' },
    })
    const manager = make({
      toolRegistry: registry, approvalTimeoutMs: 300,
      getExecutionContext: () => ({ permissionMode: mode, permissionEngine: new PermissionEngine(), approvalStore: store }),
      getProvider: () => ({
        async chatStream(messages) {
          const ask = messages.at(-1)?.content?.includes('follow-up task')
          return { fullContent: ask ? '' : 'done', fullThinking: '', toolCalls: ask ? [{ id: 'same', name: 'run_command', arguments: { command: 'echo child' } }] : [] }
        },
      }),
    })
    const ids = [manager.spawn({ message: 'first' }).agent_id, manager.spawn({ message: 'second' }).agent_id]
    await Promise.all(ids.map(id => manager.wait([id], 1500)))
    async function ask(id: string) {
      await manager.control({ ...target(manager, id), action: 'send', message: 'request' })
      await waitFor(() => Boolean(manager.inspect(id)?.pending_approvals?.length))
      return { ...target(manager, id), action: 'approve' as const, requestId: manager.inspect(id)!.pending_approvals![0].id, approved: true }
    }
    const [a, b] = await Promise.all(ids.map(ask))
    await expect(manager.control({ ...a, requestId: b.requestId })).rejects.toThrow()
    await manager.control({ ...a, approved: false })
    await manager.control(b)
    await Promise.all(ids.map(id => manager.wait([id], 1500)))
    await expect(manager.control(b)).rejects.toThrow()
    expect(executed).toEqual([ids[1]])
    const restricted = await ask(ids[0])
    mode = 'plan'
    await expect(manager.control(restricted)).rejects.toThrow()
    await manager.wait([ids[0]], 1500)
    expect(executed).toEqual([ids[1]])
    mode = 'ask'
    const expiring = await ask(ids[0])
    await manager.wait([ids[0]], 1500)
    await expect(manager.control(expiring)).rejects.toThrow()
    const aborted = await ask(ids[0])
    await manager.interrupt(ids[0])
    await expect(manager.control(aborted)).rejects.toThrow()
    expect(manager.inspect(ids[0])?.pending_approvals).toEqual([])
    expect(executed).toEqual([ids[1]])
  })
})
