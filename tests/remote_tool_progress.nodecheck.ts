import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import { SubagentManager } from '../src/main/agent/subagents/SubagentManager'
import { loadBuiltInRolesOnly } from '../src/main/agent/subagents/roles'
import { buildSubagentExecutionContext } from '../src/main/agent/subagents/subagentTools'
import type { ToolContext } from '../src/main/agent/tools/ToolRegistry'
import { SessionStore } from '../src/main/session/sessionStore'
import { chatReducer, createInitialChatState, startUserTurn } from '../src/shared/chatReducer'
import type { AgentEvent } from '../src/shared/types'

// Use the production module under the alias used by the main-process build.
vi.mock('@shared/types', () => import('../src/shared/types'))
vi.mock('../src/renderer/src/components/word/ai/protocol', () => ({ OPS_GUIDE: '', HTML_RULES: '' }))

async function fixture(ids: string[], execute: (context: ToolContext) => Promise<string>) {
  const workspace = await mkdtemp(join(tmpdir(), 'nexus-tool-progress-'))
  let first = true
  const engine = new AgentEngine({
    workspaceRoot: workspace,
    customMemoryDir: join(workspace, '.nexus', 'memory'),
    memoryPolicy: { extractMemoriesEnabled: false },
    permissionMode: 'bypass',
    customProvider: {
      async chatStream() {
        const toolCalls = first ? ids.map(id => ({ id, name: id === 'missing' ? 'missing' : 'demo', arguments: {} })) : []
        first = false
        return { fullThinking: '', fullContent: toolCalls.length ? '' : 'done', toolCalls }
      }
    }
  })
  onTestFinished(async () => {
    await engine.dispose()
    await rm(workspace, { recursive: true, force: true })
  })
  engine.getToolRegistry().registerTool({
    name: 'demo',
    description: 'progress fixture',
    parameters: z.object({}),
    isReadOnly: () => true,
    checkPermissions: async (_, context) => ({ behavior: context.toolCallId === 'denied' ? 'deny' : 'allow' }),
    execute: (_, context) => execute(context)
  })
  const events: AgentEvent[] = []
  engine.on('event', event => events.push(event))
  return { engine, events, outputs: () => events.filter(event => event.type === 'tool_call_output') }
}

it('coalesces public progress while two tools run, flushes the tail before completion and leaves terminal output alone', async () => {
  const pending = Promise.withResolvers<void>()
  const contexts = new Map<string, ToolContext>()
  const { engine, events, outputs } = await fixture(['a', 'b'], async context => {
    const id = context.toolCallId!
    contexts.set(id, context)
    context.emitTerminalOutput?.('terminal-' + id)
    for (let n = 0; n < 100; n++) context.onProgress?.(id + n + '\n')
    await pending.promise
    context.onProgress?.('x'.repeat(10_000) + 'tail-' + id)
    return 'final-' + id
  })
  const run = engine.run('test')
  try {
    await vi.waitFor(() => expect(outputs()).toHaveLength(2))
    expect(events.some(event => event.type === 'tool_call_complete')).toBe(false)
    for (const id of ['a', 'b']) {
      expect(outputs().find(event => event.toolCallId === id)?.chunk).toBe(
        Array.from({ length: 100 }, (_, n) => id + n + '\n').join('')
      )
      expect(events).toContainEqual({ type: 'terminal_output', chunk: 'terminal-' + id })
    }
  } finally {
    pending.resolve()
    await run
  }
  for (const id of ['a', 'b']) {
    const [first, last] = outputs().filter(event => event.toolCallId === id)
    const start = events.findIndex(e => e.type === 'tool_call_start' && e.toolCall.id === id)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(start).toBeLessThan(events.indexOf(first))
    expect(events.indexOf(last)).toBeLessThan(events.findIndex(e => e.type === 'tool_call_complete' && e.result.toolCallId === id))
    expect(last.chunk.length).toBeLessThanOrEqual(4096)
    expect(last.chunk.endsWith('tail-' + id + '\n')).toBe(true)
    contexts.get(id)?.onProgress?.('late')
  }
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(outputs()).toHaveLength(4)
  expect(JSON.stringify(engine.getConversationHistory())).not.toContain('tail-')
})

it('does not publish progress for unavailable tools or calls denied by tool policy', async () => {
  const execute = vi.fn(async () => 'unreachable')
  const { engine, events, outputs } = await fixture(['missing', 'denied'], execute)
  await engine.run('test')
  expect(execute).not.toHaveBeenCalled()
  expect(events.filter(e => e.type === 'tool_call_complete' && e.result.isError)).toHaveLength(2)
  expect(outputs()).toEqual([])
})

it('mirrors subagent phases without exposing its task, command, result or private argument summary', async () => {
  let localSummary: string | undefined
  const { engine, outputs } = await fixture(['parent'], async context => {
    const provider = new MockLLMProvider()
    provider.queueResponse({ toolCalls: [{ id: 'inner', name: 'probe', arguments: { command: 'private-command' } }] })
    provider.queueResponse({ content: 'private-answer' })
    const registry = engine.getToolRegistry()
    registry.registerTool({
      name: 'probe', description: 'local probe', parameters: z.object({ command: z.string() }),
      execute: async () => 'private-output'
    })
    const manager = new SubagentManager({
      workspaceRoot: context.workspaceRoot, toolRegistry: registry,
      getProvider: () => provider, roles: loadBuiltInRolesOnly()
    })
    const { agent_id } = manager.spawn({ message: 'private-prompt', taskName: 'private_task' }, buildSubagentExecutionContext(context))
    await manager.wait([agent_id], 5000)
    localSummary = manager.inspect(agent_id)?.recent_activity?.[0]?.summary
    await manager.close(agent_id)
    return 'final'
  })
  await engine.run('test')
  expect(localSummary).toBe('private-command')
  const preview = outputs().map(event => event.chunk).join('')
  expect(preview).toContain('started')
  expect(preview).toContain('done')
  expect(preview).not.toContain('private')
})

it('discards queued progress on abort and ignores a delayed callback', async () => {
  const executing = Promise.withResolvers<ToolContext>()
  const { engine, outputs } = await fixture(['cancel'], async context => {
    context.onProgress?.('pending')
    executing.resolve(context)
    await new Promise(resolve => context.signal!.addEventListener('abort', resolve, { once: true }))
    return 'cancelled'
  })
  const turn = engine.run('test')
  const context = await executing.promise
  engine.abort()
  expect((await turn).reason).toBe('aborted')
  context.onProgress?.('late')
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(outputs()).toEqual([])
})

function started() {
  let state = startUserTurn(createInitialChatState(), 'test', 'turn')
  for (const id of ['a', 'b']) {
    state = chatReducer(state, { type: 'tool_call_start', toolCall: { id, name: 'demo', arguments: {} } })
  }
  return state
}

const output = (toolCallId: string, chunk: string): AgentEvent => ({ type: 'tool_call_output', toolCallId, chunk })

it('keeps the in-memory preview out of durable snapshots and final journal messages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-progress-journal-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const store = new SessionStore(root)
  const { id } = await store.createSession('Progress', root)
  const assistant = chatReducer(started(), output('a', 'transient-progress')).messages[1]
  await store.beginTurn(id, 'test', { runId: 'run', userMessageId: 'user', assistantMessageId: assistant.id, timestamp: assistant.timestamp })
  await store.appendTurnSnapshot(id, 'run', assistant)
  await store.commitTurn(id, 'run', assistant, [], 'aborted')
  const journal = await readFile((await store.findSessionFilePath(id))!, 'utf8')
  expect(journal).not.toContain('transient-progress')
  expect(journal).not.toContain('"liveOutput"')
  expect((await store.getSession(id))?.messages[1].blocks).toMatchObject([{ id: 'a' }, { id: 'b' }])
  expect(assistant.blocks![0]).toMatchObject({ liveOutput: 'transient-progress' })
})

it('bounds a resumed preview without leaving a partial emoji at the cut', () => {
  const state = started()
  const block = state.messages[1].blocks![0]
  if (block.type !== 'tool') throw new Error('expected tool')
  block.liveOutput = '🧪' + 'x'.repeat(4095)
  const restored = chatReducer(createInitialChatState(), { type: 'load_history', messages: state.messages, resumeLive: true })
  expect(restored.messages[1].blocks![0]).toMatchObject({ liveOutput: 'x'.repeat(4095) })
})

it('retains only the recent text of each live tool and ignores unbound or late chunks', () => {
  const initial = started()
  for (const event of [output('missing', 'bad'), output('a', ''), { type: 'terminal_output', chunk: 'unbound' } as const]) {
    expect(chatReducer(initial, event)).toBe(initial)
  }
  let state = chatReducer(initial, output('a', 'x'.repeat(10_000)))
  state = chatReducer(state, output('b', 'other'))
  state = chatReducer(state, output('a', 'tail'))
  expect(state.messages[1].blocks).toMatchObject([{ liveOutput: 'x'.repeat(4092) + 'tail' }, { liveOutput: 'other' }])
  expect(initial.messages[1].blocks![0]).not.toHaveProperty('liveOutput')
  for (const isError of [true, false]) {
    const done = chatReducer(state, { type: 'tool_call_complete', result: { toolCallId: 'a', name: 'demo', isError } })
    expect(done.messages[1].blocks![0]).not.toHaveProperty('liveOutput')
    expect(done.messages[1].blocks![1]).toMatchObject({ liveOutput: 'other' })
    expect(chatReducer(done, output('a', 'late'))).toBe(done)
  }
})

it('resumes a live snapshot but clears previews on cancellation, errors, history sealing and turn changes', () => {
  const state = chatReducer(started(), output('a', 'running'))
  const resumed = chatReducer(createInitialChatState(), { type: 'load_history', messages: state.messages, resumeLive: true })
  expect(chatReducer(resumed, output('a', '…')).messages[1].blocks![0]).toMatchObject({ liveOutput: 'running…' })
  for (const sealed of [
    chatReducer(state, { type: 'status_change', status: 'idle' }),
    chatReducer(state, { type: 'status_change', status: 'error' }),
    chatReducer(state, { type: 'status_change', status: 'completed' }),
    chatReducer(state, { type: 'error', message: 'failed' }),
    chatReducer(state, { type: 'turn_snapshot', runId: 'run', message: { ...state.messages[1], isStreaming: false } }),
    chatReducer(state, { type: 'local_note', text: 'note' }),
    chatReducer(state, { type: 'load_history', messages: state.messages }),
    startUserTurn(state, 'next', 'next')
  ]) {
    expect(sealed.messages[1].blocks![0]).not.toHaveProperty('liveOutput')
    expect(chatReducer(sealed, output('a', 'late'))).toBe(sealed)
  }
})
