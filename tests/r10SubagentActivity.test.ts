import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { z } from 'zod'
import { ToolRegistry, type AgentTool } from '../src/main/agent/tools/ToolRegistry'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import { SubagentEngine } from '../src/main/agent/subagents/SubagentEngine'
import { SubagentManager } from '../src/main/agent/subagents/SubagentManager'
import { loadBuiltInRolesOnly } from '../src/main/agent/subagents/roles'
import type { SubagentActivity } from '../src/main/agent/subagents/types'

function probeTool(extra: Partial<AgentTool<any>> = {}): AgentTool<any> {
  return {
    name: 'probe_tool',
    description: 'test probe tool',
    parameters: z.object({ query: z.string().optional() }).passthrough(),
    requiresApproval: () => false,
    execute: async () => 'probe ok',
    ...extra,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met within timeout')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('R10 SubagentActivity (契约-子代理系统R10 §5.1, B35–B38)', () => {
  let tempWorkspace: string

  beforeEach(() => {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r10-act-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tempWorkspace, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  it('B35 (engine): onActivity receives start→complete with argument digest and duration', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ toolCalls: [{ id: 't1', name: 'probe_tool', arguments: { query: 'hello world' } }] })
    mock.queueResponse({ content: 'done' })
    const registry = new ToolRegistry()
    registry.registerTool(probeTool())
    const activities: SubagentActivity[] = []
    const engine = new SubagentEngine({
      workspaceRoot: tempWorkspace,
      provider: mock,
      parentToolRegistry: registry,
      onActivity: (a) => activities.push(a),
    })
    const result = await engine.run('run the probe')
    expect(result.reason).toBe('completed')
    expect(activities.length).toBe(2)
    expect(activities[0].phase).toBe('start')
    expect(activities[0].tool_name).toBe('probe_tool')
    expect(activities[0].summary).toBe('hello world')
    expect(activities[1].phase).toBe('complete')
    expect(activities[1].tool_name).toBe('probe_tool')
    expect(activities[1].summary).toBe('hello world')
    expect(activities[1].is_error).toBe(false)
    expect(typeof activities[1].duration_ms).toBe('number')
    expect(activities[1].duration_ms as number).toBeGreaterThanOrEqual(0)
    expect(activities[1].at).toBeGreaterThanOrEqual(activities[0].at)
  })

  it('B36 (engine): a throwing activity observer never breaks the run', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ toolCalls: [{ id: 't1', name: 'probe_tool', arguments: { query: 'boom' } }] })
    mock.queueResponse({ content: 'still done' })
    const registry = new ToolRegistry()
    registry.registerTool(probeTool())
    const engine = new SubagentEngine({
      workspaceRoot: tempWorkspace,
      provider: mock,
      parentToolRegistry: registry,
      onActivity: () => {
        throw new Error('observer explosion')
      },
    })
    const result = await engine.run('run the probe')
    expect(result.reason).toBe('completed')
    expect(result.summary).toBe('still done')
  })

  it('B37 (manager): in-flight tool surfaces as current_activity, settles into recent_activity', async () => {
    let releaseTool!: () => void
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve
    })
    const mock = new MockLLMProvider()
    mock.queueResponse({ toolCalls: [{ id: 't1', name: 'gated_tool', arguments: { query: 'in flight' } }] })
    mock.queueResponse({ content: 'done' })
    const registry = new ToolRegistry()
    registry.registerTool(
      probeTool({ name: 'gated_tool', execute: async () => { await toolGate; return 'ok' } })
    )
    const manager = new SubagentManager({
      workspaceRoot: tempWorkspace,
      toolRegistry: registry,
      getProvider: () => mock,
      roles: loadBuiltInRolesOnly(),
    })
    const spawned = manager.spawn({ message: 'hold the gate' })
    // While the tool is blocked mid-run, inspect shows the live start activity.
    await waitFor(() => manager.inspect(spawned.agent_id)?.current_activity !== undefined)
    const live = manager.inspect(spawned.agent_id)
    expect(live?.current_activity?.phase).toBe('start')
    expect(live?.current_activity?.tool_name).toBe('gated_tool')
    expect(live?.current_activity?.summary).toBe('in flight')
    releaseTool()
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.timed_out).toBe(false)
    const settled = manager.inspect(spawned.agent_id)
    expect(settled?.current_activity).toBeUndefined()
    const completed = settled?.recent_activity ?? []
    expect(completed.length).toBe(1)
    expect(completed[0].phase).toBe('complete')
    expect(completed[0].tool_name).toBe('gated_tool')
    expect(completed[0].is_error).toBe(false)
    expect(typeof completed[0].duration_ms).toBe('number')
    // list() mirrors the field (undefined once nothing is in flight).
    expect('current_activity' in manager.list()[0]).toBe(true)
  })

  it('B38 (manager): a throwing onProgress mirror never breaks the lifecycle', async () => {
    const mock = new MockLLMProvider()
    mock.queueResponse({ toolCalls: [{ id: 't1', name: 'probe_tool', arguments: { query: 'mirror boom' } }] })
    mock.queueResponse({ content: 'done' })
    const registry = new ToolRegistry()
    registry.registerTool(probeTool())
    const manager = new SubagentManager({
      workspaceRoot: tempWorkspace,
      toolRegistry: registry,
      getProvider: () => mock,
      roles: loadBuiltInRolesOnly(),
    })
    const spawned = manager.spawn({ message: 'go' }, { onProgress: () => { throw new Error('mirror explosion') } })
    const outcome = await manager.wait([spawned.agent_id], 5000)
    expect(outcome.timed_out).toBe(false)
    expect(outcome.results[0].status).toBe('completed')
    const detail = manager.inspect(spawned.agent_id)
    expect(detail?.recent_activity?.length).toBe(1)
  })
})
