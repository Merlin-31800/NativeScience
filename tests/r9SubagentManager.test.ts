import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { z } from 'zod'
import { ToolRegistry, type AgentTool } from '../src/main/agent/tools/ToolRegistry'
import { viewFileTool, writeToFileTool } from '../src/main/agent/tools/fileTools'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import type { ILLMProvider, LLMMessage } from '../src/main/agent/providers/LLMProvider'
import { SubagentEngine } from '../src/main/agent/subagents/SubagentEngine'
import { SubagentManager, resolveForkMode } from '../src/main/agent/subagents/SubagentManager'
import { loadBuiltInRolesOnly } from '../src/main/agent/subagents/roles'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import { ApprovalStore } from '../src/main/agent/permissions/codexPolicy'
import { createAgentTool } from '../src/main/agent/tools/agentTool'
import { createSubagentTools } from '../src/main/agent/subagents/subagentTools'

function passthroughTool(name: string, extra: Partial<AgentTool<any>> = {}): AgentTool<any> {
  return {
    name,
    description: `test tool ${name}`,
    parameters: z.object({}).passthrough(),
    requiresApproval: () => false,
    execute: async () => 'ok',
    ...extra,
  }
}

/** Provider whose first call blocks on a gate; records per-call messages. */
class GatedCapturingProvider implements ILLMProvider {
  public calls: LLMMessage[][] = []
  private gate: Promise<void>
  private releaseGate!: () => void
  private scripted: Array<{ content?: string; toolCalls?: Array<{ id: string; name: string; arguments: any }> }>
  constructor(scripted: Array<{ content?: string; toolCalls?: Array<{ id: string; name: string; arguments: any }> }>) {
    this.scripted = [...scripted]
    this.gate = new Promise((resolve) => {
      this.releaseGate = resolve
    })
  }
  release(): void {
    this.releaseGate()
  }
  async chatStream(messages: LLMMessage[]) {
    this.calls.push([...messages])
    if (this.calls.length === 1) await this.gate
    const resp = this.scripted.shift() ?? { content: 'Default mock response.' }
    return {
      fullThinking: '',
      fullContent: resp.content ?? '',
      toolCalls: (resp.toolCalls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      })),
    }
  }
}

class NeverResolvingProvider implements ILLMProvider {
  async chatStream(): Promise<never> {
    return new Promise(() => {}) as never
  }
}

class FirstCallThenBlockingProvider implements ILLMProvider {
  public calls: LLMMessage[][] = []
  private releaseGate!: () => void
  private gate = new Promise<void>((resolve) => { this.releaseGate = resolve })

  release(): void {
    this.releaseGate()
  }

  async chatStream(messages: LLMMessage[]) {
    this.calls.push([...messages])
    if (this.calls.length === 2) await this.gate
    return { fullThinking: '', fullContent: 'done', toolCalls: [] }
  }
}

describe('R9 SubagentManager (契约-子代理系统R9 §5.2–5.6, B5–B22)', () => {
  let tempWorkspace: string
  let registry: ToolRegistry

  beforeEach(() => {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r9-mgr-'))
    registry = new ToolRegistry()
    registry.registerTool(viewFileTool)
    registry.registerTool(writeToFileTool)
  })

  afterEach(() => {
    try {
      fs.rmSync(tempWorkspace, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  function makeManager(overrides: Partial<ConstructorParameters<typeof SubagentManager>[0]> = {}) {
    return new SubagentManager({
      workspaceRoot: tempWorkspace,
      toolRegistry: registry,
      getProvider: () => new MockLLMProvider(),
      roles: loadBuiltInRolesOnly(),
      ...overrides,
    })
  }

  it('B5/B9: spawn defaults to general and wait returns the final message', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'The answer is 42.' })
    const manager = makeManager({ getProvider: () => mock })
    const spawned = manager.spawn({ message: 'compute the answer' })
    expect(spawned.agent_type).toBe('general')
    expect(typeof spawned.agent_id).toBe('string')
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.timed_out).toBe(false)
    expect(outcome.results[0].status).toBe('completed')
    expect(outcome.results[0].final_message).toBe('The answer is 42.')
  })

  it('B32: subagents inherit parent instruction sections below the role identity (Codex AGENTS.md semantics)', async () => {
    const provider = new GatedCapturingProvider([{ content: 'done' }])
    const manager = makeManager({
      getProvider: () => provider,
      getInheritedInstructions: () => 'PROJECT RULES: always cite file paths.\nSKILLS: none',
    })
    const spawned = manager.spawn({ message: 'do the thing' })
    provider.release()
    await manager.wait([spawned.agent_id], 5000)
    expect(provider.calls.length).toBeGreaterThanOrEqual(1)
    const system = provider.calls[0][0]
    expect(system.role).toBe('system')
    // role identity leads, inherited sections follow
    expect(system.content.startsWith('You are an autonomous subagent')).toBe(true)
    expect(system.content).toContain('PROJECT RULES: always cite file paths.')
    expect(system.content).toContain('SKILLS: none')
    expect(system.content.indexOf('autonomous subagent')).toBeLessThan(system.content.indexOf('PROJECT RULES'))
    await manager.closeAll()
  })

  it('B32b: without getInheritedInstructions the system prompt stays exactly the role instructions (legacy wiring unchanged)', async () => {
    const provider = new GatedCapturingProvider([{ content: 'done' }])
    const manager = makeManager({ getProvider: () => provider })
    const spawned = manager.spawn({ message: 'do the thing' })
    provider.release()
    await manager.wait([spawned.agent_id], 5000)
    expect(provider.calls[0][0].content).toBe('You are an autonomous subagent executing a dedicated task.\nFocus exclusively on the delegated instructions and provide a complete summary of your results.')
    await manager.closeAll()
  })

  it('B33: terminal states fire notifyTerminal once per run with status only (Codex SubagentNotification)', async () => {
    const notifications: Array<{ agent_id: string; agent_type: string; task_name?: string; status: string }> = []
    const provider = new GatedCapturingProvider([{ content: 'first done' }, { content: 'second done' }])
    const manager = makeManager({ getProvider: () => provider, notifyTerminal: (n) => notifications.push(n) })
    const spawned = manager.spawn({ message: 'first task', taskName: 'note-me' })
    provider.release()
    await manager.wait([spawned.agent_id], 5000)
    expect(notifications.length).toBe(1)
    expect(notifications[0]).toEqual({
      agent_id: spawned.agent_id,
      agent_type: 'general',
      task_name: 'note-me',
      status: 'completed',
    })
    // follow-up run fires a second notification (per run, not per agent)
    await manager.send(spawned.agent_id, 'second half')
    await manager.wait([spawned.agent_id], 5000)
    expect(notifications.length).toBe(2)
    expect(notifications[1].status).toBe('completed')
    await manager.closeAll()
  })

  it('B34: inspect returns the snapshot plus the live child conversation for the UI pane', async () => {
    const provider = new GatedCapturingProvider([{ content: 'inspect-me' }])
    const manager = makeManager({ getProvider: () => provider })
    const spawned = manager.spawn({ message: 'task for inspect', taskName: 'inspect' })
    provider.release()
    await manager.wait([spawned.agent_id], 5000)
    const detail = manager.inspect(spawned.agent_id)
    expect(detail?.status).toBe('completed')
    expect(detail?.task_name).toBe('inspect')
    expect(detail?.agent_type).toBe('general')
    expect(detail?.messages.some((m) => m.content === 'task for inspect')).toBe(true)
    expect(detail?.messages.some((m) => m.content === 'inspect-me')).toBe(true)
    expect(manager.inspect('does-not-exist')).toBeUndefined()
    await manager.closeAll()
    expect(manager.inspect(spawned.agent_id)).toBeUndefined() // closed agents vanish
  })

  it('B6: unknown agent_type is rejected with the Codex-style message', () => {
    const manager = makeManager()
    expect(() => manager.spawn({ message: 'x', agentType: 'watson' })).toThrow(
      "unknown agent_type 'watson'"
    )
  })

  it('B7/B8: concurrency limit 6 counts finished agents until closed; close frees the slot', async () => {
    const mock = new MockLLMProvider()
    for (let i = 0; i < 6; i++) mock.queueResponse({ content: `result ${i}` })
    const manager = makeManager({ getProvider: () => mock })
    const ids: string[] = []
    for (let i = 0; i < 6; i++) {
      ids.push(manager.spawn({ message: `task ${i}` }).agent_id)
    }
    await manager.wait(ids, 5000)
    expect(() => manager.spawn({ message: 'one too many' })).toThrow('Agent limit reached (max 6)')
    await manager.close(ids[0])
    const seventh = manager.spawn({ message: 'seventh' })
    expect(typeof seventh.agent_id).toBe('string')
    await manager.closeAll()
  })

  it('B10: wait times out and reports already-terminal results', async () => {
    const manager = makeManager({ getProvider: () => new NeverResolvingProvider() })
    const spawned = manager.spawn({ message: 'never finishes' })
    const outcome = await manager.wait([spawned.agent_id], 50)
    expect(outcome.timed_out).toBe(true)
    expect(outcome.results).toEqual([])
    await manager.close(spawned.agent_id)
  })

  it('B11: mailbox messages are drained before the next model request', async () => {
    const target = path.join(tempWorkspace, 'note.txt')
    fs.writeFileSync(target, 'hello-subagent')
    const provider = new GatedCapturingProvider([
      { toolCalls: [{ id: 'c1', name: 'view_file', arguments: { path: target } }] },
      { content: 'done after mail' },
    ])
    const manager = makeManager({ getProvider: () => provider })
    const spawned = manager.spawn({ message: 'start work' })
    // Wait until the first model request is in flight, then queue mail.
    await new Promise((resolve) => setTimeout(resolve, 30))
    const delivered = await manager.send(spawned.agent_id, 'mid-run input')
    expect(delivered.target_status).toBe('running')
    provider.release()
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.results[0].status).toBe('completed')
    expect(provider.calls.length).toBe(2)
    const secondCall = provider.calls[1].map((m) => m.content ?? '').join('\n')
    expect(secondCall).toContain('[message from parent] mid-run input')
    await manager.closeAll()
  })

  it('B12: send_message to a finished agent triggers a follow-up run continuing the history', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'first done' })
    const manager = makeManager({ getProvider: () => mock })
    const spawned = manager.spawn({ message: 'first task' })
    await manager.wait([spawned.agent_id], 5000)
    mock.queueResponse({ content: 'second done' })
    await manager.send(spawned.agent_id, 'now do the second half')
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.results[0].status).toBe('completed')
    expect(outcome.results[0].final_message).toBe('second done')
    await manager.closeAll()
  })

  it('B13: interrupt moves a running agent to interrupted', async () => {
    const manager = makeManager({ getProvider: () => new NeverResolvingProvider() })
    const spawned = manager.spawn({ message: 'long work' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    manager.interrupt(spawned.agent_id)
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.results[0].status).toBe('interrupted')
    await manager.closeAll()
  })

  it('B14/B15: fork_context copies parent history without its system prompt, with the identity hint', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'child result' })
    const engine = new SubagentEngine({
      role: loadBuiltInRolesOnly().get('general'),
      workspaceRoot: tempWorkspace,
      provider: mock,
      parentToolRegistry: registry,
      forkedMessages: [
        { role: 'system', content: 'PARENT-SYSTEM-PROMPT' },
        { role: 'user', content: 'parent said X' },
        { role: 'assistant', content: 'parent reply Y' },
      ],
    })
    await engine.run('child task')
    const history = engine.getConversationHistory()
    const flat = history.map((m) => m.content ?? '').join('\n')
    expect(flat).toContain('parent said X')
    expect(flat).toContain('parent reply Y')
    expect(flat).toContain('newly spawned child agent')
    expect(flat).not.toContain('PARENT-SYSTEM-PROMPT')
  })

  it('B16: spawn model override reaches the provider factory with the requested model', async () => {
    let captured: any
    const manager = makeManager({
      getProvider: () => {
        throw new Error('parent provider should not be used on override')
      },
      providerConfig: {
        providers: [
          {
            id: 'p1',
            baseURL: 'http://localhost/v1',
            apiKey: 'k',
            apiFormat: 'chat_completions',
            models: [{ id: 'm1' }, { id: 'big-model' }],
          },
        ],
        activeModelId: 'm1',
        activeProviderId: 'p1',
      } as any,
      providerFactory: (cfg) => {
        captured = cfg
        return new MockLLMProvider()
      },
    })
    manager.spawn({ message: 'work', model: 'big-model' })
    expect(captured.activeModelId).toBe('big-model')
    await manager.closeAll()
  })

  it('B17: invalid model lists up to five available models', async () => {
    const manager = makeManager({
      providerConfig: {
        providers: [
          {
            id: 'p1',
            baseURL: 'http://localhost/v1',
            apiKey: 'k',
            apiFormat: 'chat_completions',
            models: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((id) => ({ id })),
          },
        ],
      } as any,
    })
    expect(() => manager.spawn({ message: 'x', model: 'nope' })).toThrow(/Unknown model 'nope'.*m1/)
    await manager.closeAll()
  })

  it('B18: a role-locked model wins over the spawn argument', async () => {
    const roles = loadBuiltInRolesOnly()
    roles.set('locked', {
      name: 'locked',
      description: 'locked to m1',
      model: 'm1',
    })
    let captured: any
    const manager = makeManager({
      roles,
      providerConfig: {
        providers: [
          { id: 'p1', baseURL: 'http://x', apiKey: 'k', apiFormat: 'chat_completions', models: [{ id: 'm1' }] },
        ],
      } as any,
      providerFactory: (cfg) => {
        captured = cfg
        return new MockLLMProvider()
      },
    })
    manager.spawn({ message: 'work', agentType: 'locked', model: 'm-different' })
    expect(captured.activeModelId).toBe('m1')
    await manager.closeAll()
  })

  it('B19: the multi-agent and background-task surface is structurally removed from children', () => {
    const parent = new ToolRegistry()
    parent.registerTool(viewFileTool)
    parent.registerTool(writeToFileTool)
    for (const name of ['Agent', 'spawn_agent', 'send_message', 'wait_agent', 'interrupt_agent', 'close_agent', 'list_agents', 'TaskCreate', 'CronCreate']) {
      parent.registerTool(passthroughTool(name))
    }
    const engine = new SubagentEngine({
      role: loadBuiltInRolesOnly().get('general'),
      workspaceRoot: tempWorkspace,
      provider: new MockLLMProvider(),
      parentToolRegistry: parent,
    })
    const child = engine.getToolRegistry()
    expect(child.getTool('view_file')).toBeDefined()
    for (const name of ['Agent', 'spawn_agent', 'send_message', 'wait_agent', 'TaskCreate', 'CronCreate']) {
      expect(child.getTool(name)).toBeUndefined()
    }
  })

  it('B20: explore stays read-only', () => {
    const engine = new SubagentEngine({
      role: loadBuiltInRolesOnly().get('explore'),
      workspaceRoot: tempWorkspace,
      provider: new MockLLMProvider(),
      parentToolRegistry: registry,
    })
    expect(engine.getToolRegistry().getTool('view_file')).toBeDefined()
    expect(engine.getToolRegistry().getTool('write_to_file')).toBeUndefined()
  })

  it('B21: without an approval callback every ask fails closed inside the child', async () => {
    let executed = false
    const parent = new ToolRegistry()
    parent.registerTool(viewFileTool)
    parent.registerTool(
      passthroughTool('danger', { requiresApproval: () => true, execute: async () => {
        executed = true
        return 'should not run'
      } })
    )
    const mock = new MockLLMProvider()
    mock.queueResponse({ toolCalls: [{ id: 'c1', name: 'danger', arguments: {} }] })
    mock.queueResponse({ content: 'gave up on the dangerous tool' })
    const engine = new SubagentEngine({
      role: loadBuiltInRolesOnly().get('general'),
      workspaceRoot: tempWorkspace,
      provider: mock,
      parentToolRegistry: parent,
      // No onApprovalRequired on purpose — fail-closed path.
    })
    const result = await engine.run('use the danger tool')
    expect(result.reason).toBe('completed')
    expect(executed).toBe(false)
  })

  it('B22: the legacy Agent tool keeps its synchronous surface on top of the manager', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ content: 'Discovered components in src/renderer: App.tsx, Sidebar.tsx' })
    const manager = makeManager({ getProvider: () => mock })
    const agentTool = createAgentTool({
      workspaceRoot: tempWorkspace,
      toolRegistry: registry,
      getProvider: () => mock,
      getManager: () => manager,
    })
    const out = await agentTool.execute(
      { subagent_type: 'Explore', prompt: 'Survey frontend components' },
      { workspaceRoot: tempWorkspace }
    )
    expect(out).toContain('[Subagent Explore Response (completed)]')
    expect(out).toContain('App.tsx')
  })

  it('B25: a disabled model is rejected instead of silently substituted', () => {
    const manager = makeManager({
      providerConfig: {
        providers: [
          {
            id: 'p1',
            baseURL: 'http://x',
            apiKey: 'k',
            apiFormat: 'chat_completions',
            models: [
              { id: 'm1', name: 'm1', enabled: true },
              { id: 'm2', name: 'm2', enabled: false },
            ],
          },
        ],
      } as any,
    })
    expect(() => manager.spawn({ message: 'x', model: 'm2' })).toThrow(/Unknown model 'm2'/)
    // enabled models still selectable
    const ok = makeManager({
      providerConfig: {
        providers: [
          {
            id: 'p1',
            baseURL: 'http://x',
            apiKey: 'k',
            apiFormat: 'chat_completions',
            models: [
              { id: 'm1', name: 'm1', enabled: true },
              { id: 'm2', name: 'm2', enabled: false },
            ],
          },
        ],
      } as any,
      providerFactory: () => new MockLLMProvider(),
    })
    expect(typeof ok.spawn({ message: 'x', model: 'm1' }).agent_id).toBe('string')
  })

  it('B26: fork_context rejects an explicit agent_type (Codex full-fork inheritance rule)', () => {
    const manager = makeManager()
    expect(() =>
      manager.spawn({ message: 'x', agentType: 'explore', forkContext: true, forkedMessages: [] })
    ).toThrow('Full-history forked agents inherit the parent agent type')
    // fork without agent_type is fine
    const spawned = manager.spawn({ message: 'x', forkContext: true, forkedMessages: [] })
    expect(spawned.agent_type).toBe('general')
  })

  it('B27: close interrupts a running agent, and post-close send/double-close both fail closed', async () => {
    const manager = makeManager({ getProvider: () => new NeverResolvingProvider() })
    const spawned = manager.spawn({ message: 'long work' })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const snapshot = await manager.close(spawned.agent_id)
    expect(snapshot.status).toBe('interrupted')

    let sendAfterClose = ''
    try {
      await manager.send(spawned.agent_id, 'too late')
    } catch (err) {
      sendAfterClose = String(err)
    }
    expect(sendAfterClose).toContain('not found')

    let doubleClose = ''
    try {
      await manager.close(spawned.agent_id)
    } catch (err) {
      doubleClose = String(err)
    }
    expect(doubleClose).toContain('not found')
  })

  it('B28: interrupt returns the settled terminal status, not a stale running snapshot', async () => {
    const manager = makeManager({ getProvider: () => new NeverResolvingProvider() })
    const spawned = manager.spawn({ message: 'long work' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const result = await manager.interrupt(spawned.agent_id)
    expect(result.status).toBe('interrupted')
    await manager.closeAll()
  })

  it('B28b: interrupt racing a concurrent close returns a snapshot, never undefined', async () => {
    const manager = makeManager({ getProvider: () => new NeverResolvingProvider() })
    const spawned = manager.spawn({ message: 'long work' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Same-tick concurrency: close runs its synchronous prefix (abort + await)
    // and interrupt awaits the same run promise; whoever resumes second must
    // still produce a well-formed result from the local record handle.
    const [closeOut, interruptOut] = await Promise.all([
      manager.close(spawned.agent_id),
      manager.interrupt(spawned.agent_id).catch((err) => err),
    ])
    expect(closeOut.status).toBe('interrupted')
    expect(interruptOut).toBeDefined()
    expect(interruptOut).not.toBeInstanceOf(Error)
    expect((interruptOut as any).status).toBe('interrupted')
    expect((interruptOut as any).agent_id).toBe(spawned.agent_id)
  })

  it('B27b: send issued in the closing window is refused with "is closing"', async () => {
    const manager = makeManager({ getProvider: () => new NeverResolvingProvider() })
    const spawned = manager.spawn({ message: 'long work' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // close() sets `closing` synchronously before its first await; a send
    // issued in the same tick (before close settles) must observe the guard.
    const closing = manager.close(spawned.agent_id)
    let message = ''
    try {
      await manager.send(spawned.agent_id, 'race the close')
    } catch (err) {
      message = String(err)
    }
    await closing
    expect(message).toContain('is closing')
  })

  it('B29: legacy Agent tool with an aborted parent signal returns aborted and interrupts the child', async () => {
    const manager = makeManager({ getProvider: () => new NeverResolvingProvider() })
    const agentTool = createAgentTool({
      workspaceRoot: tempWorkspace,
      toolRegistry: registry,
      getManager: () => manager,
    })
    // Already aborted before delegation: short-circuits without spawning.
    const dead = new AbortController()
    dead.abort()
    const early = await agentTool.execute(
      { subagent_type: 'Explore', prompt: 'x' },
      { workspaceRoot: tempWorkspace, signal: dead.signal }
    )
    expect(early).toContain('Response (aborted)')
    expect(manager.list()).toEqual([])

    // Aborted mid-wait: child gets interrupted, tool returns aborted form.
    const controller = new AbortController()
    const executing = agentTool.execute(
      { subagent_type: 'Explore', prompt: 'slow work' },
      { workspaceRoot: tempWorkspace, signal: controller.signal }
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort()
    const out = await executing
    expect(out).toContain('[Subagent Explore Response (aborted)]')
    expect(manager.list()).toEqual([]) // implicit close released the slot
  })

  it('B24: drainPendingInput defaults to zero impact on query behavior', async () => {
    const { query } = await import('../src/agent/core/query')
    const run = async (drain?: () => LLMMessage[] | undefined) => {
      const mock = new MockLLMProvider()
      mock.queueResponse({ content: 'final' })
      const stream = query({
        messages: [{ role: 'user', content: 'hi' }],
        toolRegistry: new ToolRegistry(),
        provider: mock,
        workspaceRoot: tempWorkspace,
        maxTurns: 3,
        drainPendingInput: drain,
      })
      let terminal: any
      while (true) {
        const next = await stream.next()
        if (next.done) {
          terminal = next.value
          break
        }
      }
      return terminal
    }
    const withoutHook = await run()
    const withNoopHook = await run(() => undefined)
    expect(withoutHook.reason).toBe('completed')
    expect(withNoopHook.reason).toBe('completed')
    expect(withNoopHook.messages.length).toBe(withoutHook.messages.length)
  })

  it('B31: onMessagesUpdated snapshots the conversation at every model-request boundary', async () => {
    const { query } = await import('../src/agent/core/query')
    const snapshots: LLMMessage[][] = []
    const registry = new ToolRegistry()
    registry.registerTool(passthroughTool('noop_tool'))
    const provider = new GatedCapturingProvider([
      { toolCalls: [{ id: 't1', name: 'noop_tool', arguments: {} }] },
      { content: 'final' },
    ])
    const stream = query({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
      ],
      toolRegistry: registry,
      provider,
      workspaceRoot: tempWorkspace,
      maxTurns: 5,
      onMessagesUpdated: (msgs) => snapshots.push(msgs),
    })
    provider.release() // gate only exists to prove ordering is not required here
    while (true) {
      const next = await stream.next()
      if (next.done) break
    }
    // 每次模型请求边界各投递一份快照;首份 = 初始消息,第二份含工具结果。
    expect(snapshots.length).toBe(2)
    expect(snapshots[0].map((m) => m.role)).toEqual(['system', 'user'])
    expect(snapshots[0][1]?.content).toBe('hello')
    expect(snapshots[1].some((m) => m.role === 'tool')).toBe(true)
    // 快照是稳定引用:query 后续迭代不回改已投递的数组
    expect(snapshots[0].length).toBe(2)
  })

  it('B12b: a follow-up run continues the same conversation history', async () => {
    const provider = new GatedCapturingProvider([{ content: 'first done' }, { content: 'second done' }])
    const manager = makeManager({ getProvider: () => provider })
    const spawned = manager.spawn({ message: 'first task' })
    provider.release() // let the first (gated) model call through
    await manager.wait([spawned.agent_id], 5000)
    await manager.send(spawned.agent_id, 'now do the second half')
    await manager.wait([spawned.agent_id], 5000)
    expect(provider.calls.length).toBe(2)
    const firstTurn = provider.calls[0].map((m) => m.content ?? '').join('\n')
    const secondTurn = provider.calls[1].map((m) => m.content ?? '').join('\n')
    expect(firstTurn).toContain('first task')
    expect(secondTurn).toContain('first done') // history continues…
    expect(secondTurn).toContain('[follow-up task] now do the second half') // …and the new task arrives
    await manager.closeAll()
  })

  it('B30: multi-agent coordination tools are not per-call gated in ask/plan modes (E2E-found fix)', () => {
    // The delegation surface itself has no side effects (the child's own tools
    // still pass the gates), mirroring Claude Code Task / Codex spawn_agent.
    const engine = new PermissionEngine()
    for (const name of ['Agent', 'spawn_agent', 'send_message', 'wait_agent', 'interrupt_agent', 'close_agent', 'list_agents']) {
      expect(engine.evaluate(name, {}, 'ask').allowed).toBe(true)
      expect(engine.evaluate(name, {}, 'plan').allowed).toBe(true)
    }
  })

  it('B19b: every excluded tool name is absent from child registries', () => {
    const parent = new ToolRegistry()
    parent.registerTool(viewFileTool)
    // 与 SUBAGENT_EXCLUDED_TOOLS 保持同步:后台进程工具已正名 BackgroundTask*,
    // 清单工具为 TodoWrite/TodoRead + Task 四件套
    const excluded = [
      'Agent', 'spawn_agent', 'send_message', 'wait_agent', 'interrupt_agent',
      'close_agent', 'list_agents',
      'BackgroundTaskCreate', 'BackgroundTaskList', 'BackgroundTaskOutput', 'BackgroundTaskStop',
      'CronCreate', 'CronList', 'CronDelete', 'CronUpdate',
      'TodoWrite', 'TodoRead', 'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList',
    ]
    for (const name of excluded) parent.registerTool(passthroughTool(name))
    const engine = new SubagentEngine({
      role: loadBuiltInRolesOnly().get('general'),
      workspaceRoot: tempWorkspace,
      provider: new MockLLMProvider(),
      parentToolRegistry: parent,
    })
    for (const name of excluded) {
      expect(engine.getToolRegistry().getTool(name)).toBeUndefined()
    }
  })

  it('P1: parent ApprovalStore is reused by the child query before HITL', async () => {
    const approvalStore = new ApprovalStore()
    const command = 'echo child-cache'
    approvalStore.record(ApprovalStore.commandKey(command, tempWorkspace), { type: 'approved-for-session' })
    let approvalCalls = 0
    const provider = new MockLLMProvider()
    provider.queueResponse({ toolCalls: [{ id: 'call-1', name: 'run_command', arguments: { command } }] })
    provider.queueResponse({ content: 'done' })
    const commandTool = passthroughTool('run_command', {
      execute: async () => 'command ok',
    })
    registry.registerTool(commandTool)
    const manager = makeManager({ getProvider: () => provider })
    const spawned = manager.spawn(
      { message: 'run the cached command' },
      {
        permissionMode: 'ask',
        permissionEngine: new PermissionEngine(),
        approvalStore,
        onApprovalRequired: async () => {
          approvalCalls += 1
          return false
        },
      },
    )
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.results[0].status).toBe('completed')
    expect(approvalCalls).toBe(0)
  })

  it('P1: child requests carry the tree prompt-cache key and preserve-fork flag', async () => {
    const calls: Array<{ key?: string; preserve?: boolean; messages: LLMMessage[] }> = []
    const provider: ILLMProvider = {
      async chatStream(messages, _tools, _onChunk, _signal, options) {
        calls.push({ key: options?.promptCacheKey, preserve: options?.preservePromptPrefix, messages: [...messages] })
        return { fullThinking: '', fullContent: 'done', toolCalls: [] }
      },
    }
    const manager = makeManager({ getProvider: () => provider, promptCacheKey: 'nexus:tree-p1' })
    const spawned = manager.spawn({ message: 'child task', forkContext: true, forkedMessages: [
      { role: 'system', content: 'parent system' },
      { role: 'user', content: 'parent task' },
    ] })
    await manager.wait([spawned.agent_id], 5000)
    expect(calls[0].key).toBe('nexus:tree-p1')
    expect(calls[0].preserve).toBe(true)
    expect(calls[0].messages.some((m) => m.content === 'parent task')).toBe(true)
  })

  it('P1: terminal subagents recover from the durable state file with history', async () => {
    const persistencePath = path.join(tempWorkspace, 'subagents.json')
    const provider = new MockLLMProvider()
    provider.queueResponse({ content: 'persisted result' })
    const first = makeManager({ getProvider: () => provider, persistencePath })
    const spawned = first.spawn({ message: 'persist this child' })
    await first.wait([spawned.agent_id], 5000)

    const second = makeManager({ persistencePath })
    const restored = second.list().find((entry) => entry.agent_id === spawned.agent_id)
    expect(restored?.status).toBe('completed')
    const detail = second.inspect(spawned.agent_id)
    expect(detail?.messages.some((message) => message.content === 'persist this child')).toBe(true)
    await second.close(spawned.agent_id)
  })

  it('P2: parses Codex V2 fork_turns and rejects invalid values', () => {
    expect(resolveForkMode({ forkTurns: 'none' })).toEqual({ fullHistory: false })
    expect(resolveForkMode({ forkTurns: 'all' })).toEqual({ fullHistory: true })
    expect(resolveForkMode({ forkTurns: '2' })).toEqual({ fullHistory: true })
    expect(() => resolveForkMode({ forkTurns: '0' })).toThrow('fork_turns must be')
    expect(() => resolveForkMode({ forkContext: true, forkTurns: 'all' })).toThrow('fork_context is not supported')
  })

  it('P2: V2 spawn schema requires task_name for canonical task paths', () => {
    const spawn = createSubagentTools({
      getManager: () => makeManager({ multiAgentV2: true }),
      roles: loadBuiltInRolesOnly(),
    }).find((tool) => tool.name === 'spawn_agent')!
    expect(spawn.parameters.safeParse({ message: 'missing path label' }).success).toBe(false)
    expect(spawn.parameters.safeParse({ message: 'has path label', task_name: 'child_1' }).success).toBe(true)
  })

  it('P2: V2 manager rejects the V1 fork_context field', () => {
    const manager = makeManager({ multiAgentV2: true })
    expect(() => manager.spawn({ message: 'bad v2 fork', taskName: 'bad_v2_fork', forkContext: true })).toThrow(
      'fork_context is not supported in MultiAgentV2',
    )
  })

  it('P2: numeric fork_turns uses Codex full-history compatibility semantics', async () => {
    const calls: LLMMessage[][] = []
    const provider: ILLMProvider = {
      async chatStream(messages) {
        calls.push([...messages])
        return { fullThinking: '', fullContent: 'done', toolCalls: [] }
      },
    }
    const manager = makeManager({ getProvider: () => provider, multiAgentV2: true })
    const spawned = manager.spawn({
      message: 'child task', taskName: 'latest', forkTurns: '1',
      forkedMessages: [
        { role: 'user', content: 'old turn' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'latest turn' },
        { role: 'assistant', content: 'latest answer' },
      ],
    })
    await manager.wait([spawned.agent_id], 5000)
    const joined = calls[0].map((message) => message.content ?? '').join('\n')
    expect(joined).toContain('latest turn')
    expect(joined).toContain('old turn')
    await manager.closeAll()
  })

  it('P2: V2 assigns canonical task paths and exposes recursive coordination tools', async () => {
    const parent = passthroughTool('spawn_agent')
    registry.registerTool(parent)
    const provider = new MockLLMProvider()
    provider.queueResponse({ content: 'child done' })
    const manager = makeManager({ getProvider: () => provider, multiAgentV2: true })
    const spawned = manager.spawn({ message: 'child', taskName: 'task_one', forkTurns: 'none', parentPath: '/root/parent' })
    expect(spawned.agent_path).toBe('/root/parent/task_one')
    const detail = manager.inspect(spawned.agent_id)
    expect(detail?.agent_path).toBe('/root/parent/task_one')
    // The child registry keeps V2 coordination tools; legacy children still remove them.
    const recursiveChild = new SubagentEngine({
      role: loadBuiltInRolesOnly().get('general'),
      workspaceRoot: tempWorkspace,
      provider: new MockLLMProvider(),
      parentToolRegistry: registry,
      allowSubagentTools: true,
    })
    expect(recursiveChild.getToolRegistry().getTool('spawn_agent')).toBeDefined()
    await manager.wait([spawned.agent_id], 5000)
    await manager.closeAll()
  })

  it('P2: V2 residency evicts the oldest terminal child and limits active execution', async () => {
    const provider = new MockLLMProvider()
    for (let i = 0; i < 4; i++) provider.queueResponse({ content: `done-${i}` })
    const manager = makeManager({ getProvider: () => provider, multiAgentV2: true, maxConcurrent: 4 })
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push(manager.spawn({ message: `task-${i}`, taskName: `task_${i}` }).agent_id)
    await manager.wait(ids, 5000)
    const fourth = manager.spawn({ message: 'task-3', taskName: 'task_3' })
    expect(manager.list()).toHaveLength(3)
    expect(manager.list().some((entry) => entry.agent_id === ids[0])).toBe(false)
    expect(fourth.agent_path).toBe('/root/task_3')
    expect(manager.graph().find((edge) => edge.child_agent_id === ids[0])?.status).toBe('open')
    const unloadedWait = await manager.wait([ids[0]], 100)
    expect(unloadedWait.results[0]?.status).toBe('completed')
    const reloaded = manager.inspect(ids[0])
    expect(reloaded?.agent_id).toBe(ids[0])
    expect(reloaded?.status).toBe('completed')
    await manager.closeAll()

    const blocked = makeManager({ getProvider: () => new NeverResolvingProvider(), multiAgentV2: true, maxExecuting: 1 })
    const running = blocked.spawn({ message: 'running', taskName: 'running' })
    expect(() => blocked.spawn({ message: 'blocked', taskName: 'blocked' })).toThrow('execution limit')
    await blocked.close(running.agent_id)
  })

  it('P3: send_message to an evicted child is retained in the tree mailbox until reload', async () => {
    const provider = new FirstCallThenBlockingProvider()
    const persistencePath = path.join(tempWorkspace, 'mailbox.json')
    const manager = makeManager({
      getProvider: () => provider,
      persistencePath,
      multiAgentV2: true,
      maxConcurrent: 2,
    })
    const first = manager.spawn({ message: 'first', taskName: 'first' })
    await manager.wait([first.agent_id], 5000)
    const second = manager.spawn({ message: 'second', taskName: 'second' })
    for (let attempt = 0; attempt < 50 && provider.calls.length < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 5))
    const queued = await manager.send(first.agent_id, 'deliver after reload', 'parent')
    expect(queued.target_status).toBe('completed')
    const persisted = JSON.parse(fs.readFileSync(persistencePath, 'utf8'))
    expect(persisted.records.find((record: any) => record.agent_id === first.agent_id).mailbox).toEqual([
      { sender: 'parent', message: 'deliver after reload' },
    ])
    await manager.close(second.agent_id)
    const followup = await manager.send(first.agent_id, 'resume')
    expect(followup.delivered).toBe(true)
    await manager.wait([first.agent_id], 5000)
    expect(provider.calls.flat().some((message) => message.content?.includes('deliver after reload'))).toBe(true)
    provider.release()
    await manager.closeAll()
  })

  it('P2: reasoning_effort is validated and forwarded to the child provider', async () => {
    const configs: any[] = []
    const config = {
      apiKey: 'k',
      model: 'parent',
      providers: [{ id: 'p', apiKey: 'k', models: [
        { id: 'reasoner', name: 'reasoner', enabled: true, supportedReasoningEfforts: ['low', 'high'] },
      ] }],
    } as any
    const manager = makeManager({
      providerConfig: config,
      providerFactory: (next) => {
        configs.push(next)
        return new MockLLMProvider()
      },
    })
    const spawned = manager.spawn({ message: 'reason', model: 'reasoner', reasoningEffort: 'high' })
    await manager.wait([spawned.agent_id], 5000)
    expect(configs[0].reasoningEffort).toBe('high')
    expect(() => manager.spawn({ message: 'bad', model: 'reasoner', reasoningEffort: 'xhigh' })).toThrow('not supported')
    await manager.closeAll()
  })

  it('P3: persisted child model/reasoning/service tier survive manager recovery', async () => {
    const persistencePath = path.join(tempWorkspace, 'provider-state.json')
    const configs: any[] = []
    const providerConfig = {
      apiKey: 'k',
      model: 'parent',
      providers: [{ id: 'p', apiKey: 'k', models: [
        { id: 'child', name: 'child', enabled: true, supportedReasoningEfforts: ['high'], supportedServiceTiers: ['priority'] },
      ] }],
    } as any
    const first = makeManager({
      persistencePath,
      providerConfig,
      serviceTier: 'priority',
      providerFactory: (config) => { configs.push(config); return new MockLLMProvider() },
    })
    const spawned = first.spawn({ message: 'persist provider selection', taskName: 'provider_state', model: 'child', reasoningEffort: 'high' })
    await first.wait([spawned.agent_id], 5000)

    const second = makeManager({
      persistencePath,
      providerConfig,
      serviceTier: 'priority',
      providerFactory: (config) => { configs.push(config); return new MockLLMProvider() },
    })
    await second.send(spawned.agent_id, 'continue with the same provider')
    await second.wait([spawned.agent_id], 5000)
    expect(configs.at(-1).model).toBe('child')
    expect(configs.at(-1).reasoningEffort).toBe('high')
    expect(configs.at(-1).serviceTier).toBe('priority')
    await second.closeAll()
  })

  it('P3: persists the spawn graph and closes edges with lifecycle', async () => {
    const persistencePath = path.join(tempWorkspace, 'graph.json')
    const manager = makeManager({ persistencePath, multiAgentV2: true })
    const spawned = manager.spawn({ message: 'graph child', taskName: 'graph_child', parentPath: '/root' })
    await manager.wait([spawned.agent_id], 5000)
    expect(manager.graph()).toEqual([
      expect.objectContaining({ child_agent_id: spawned.agent_id, child_path: '/root/graph_child', status: 'open' }),
    ])
    await manager.close(spawned.agent_id)
    expect(manager.graph()[0].status).toBe('closed')

    const restored = makeManager({ persistencePath, multiAgentV2: true })
    expect(restored.graph()[0].status).toBe('closed')
    await restored.closeAll()
  })

  it('P3: emits structured status notifications and SubagentStart/Stop hooks', async () => {
    const statuses: string[] = []
    const hooks: string[] = []
    const manager = makeManager({
      notifyStatus: (event) => statuses.push(`${event.kind}:${event.status}`),
      runHook: (event) => hooks.push(event.hook_event_name),
    })
    const spawned = manager.spawn({ message: 'hook child', taskName: 'hook_child' })
    await manager.wait([spawned.agent_id], 5000)
    expect(statuses.some((value) => value.startsWith('started:'))).toBe(true)
    expect(statuses.some((value) => value.startsWith('completed:'))).toBe(true)
    expect(hooks).toEqual(['SubagentStart', 'SubagentStop'])
    await manager.closeAll()
  })

  it('P3: hooks receive an independent rollout transcript file', async () => {
    const persistencePath = path.join(tempWorkspace, 'state.json')
    const events: any[] = []
    const manager = makeManager({ persistencePath, runHook: (event) => events.push(event) })
    const spawned = manager.spawn({ message: 'write rollout', taskName: 'rollout_hook' })
    await manager.wait([spawned.agent_id], 5000)
    const stop = events.find((event) => event.hook_event_name === 'SubagentStop')
    expect(stop?.transcript_path).toBe(path.join(tempWorkspace, 'rollouts', `${spawned.agent_id}.json`))
    expect(stop?.transcript_path).not.toBe(persistencePath)
    const transcript = JSON.parse(fs.readFileSync(stop.transcript_path, 'utf8'))
    expect(transcript.agent_id).toBe(spawned.agent_id)
    expect(transcript.messages.some((message: LLMMessage) => message.content === 'write rollout')).toBe(true)
    await manager.closeAll()
  })

  it('P3: charges the shared rollout budget using non-cached input and output tokens', async () => {
    const provider: ILLMProvider = {
      async chatStream() {
        return {
          fullThinking: '', fullContent: 'budgeted', toolCalls: [],
          usage: { promptTokens: 10, cacheReadTokens: 6, completionTokens: 2 },
        }
      },
    }
    const manager = makeManager({ getProvider: () => provider, multiAgentV2: true, rolloutBudget: { limit: 5 } })
    const spawned = manager.spawn({ message: 'consume budget', taskName: 'budget_child' })
    await manager.wait([spawned.agent_id], 5000)
    expect(manager.budget().used).toBe(6)
    expect(() => manager.spawn({ message: 'over budget', taskName: 'over_budget' })).toThrow('budget exhausted')
    await manager.closeAll()
  })

  it('P3: service tier is inherited by explicit child provider overrides', async () => {
    const configs: any[] = []
    const manager = makeManager({
      serviceTier: 'priority',
      providerConfig: { apiKey: 'k', model: 'parent', providers: [{ id: 'p', apiKey: 'k', models: [{ id: 'child', name: 'child', enabled: true }] }] } as any,
      providerFactory: (config) => { configs.push(config); return new MockLLMProvider() },
    })
    const spawned = manager.spawn({ message: 'tier child', model: 'child', taskName: 'tier_child' })
    await manager.wait([spawned.agent_id], 5000)
    expect(configs[0].serviceTier).toBe('priority')
    await manager.closeAll()
  })
})
