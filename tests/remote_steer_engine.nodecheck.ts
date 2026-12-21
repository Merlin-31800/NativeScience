import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'
import type { ILLMProvider, LLMMessage, LLMStreamResult } from '../src/main/agent/providers/LLMProvider'
import type { AgentEvent } from '../src/shared/types'

vi.mock('@shared/types', () => import('../src/shared/types'))
vi.mock('../src/renderer/src/components/word/ai/protocol', () => ({ OPS_GUIDE: '', HTML_RULES: '' }))

const answer = (fullContent: string): LLMStreamResult => ({ fullContent, fullThinking: '', toolCalls: [] })
const note = { id: 'a', prompt: 'focus on 2025' }

async function fixture(stream: ILLMProvider['chatStream'], maxSteps = 5) {
  const workspace = await mkdtemp(join(tmpdir(), 'nexus-steer-'))
  const requests: LLMMessage[][] = []
  const signals: (AbortSignal | undefined)[] = []
  const engine = new AgentEngine({
    workspaceRoot: workspace,
    customMemoryDir: join(workspace, '.nexus', 'memory'),
    memoryPolicy: { extractMemoriesEnabled: false },
    maxSteps,
    permissionMode: 'ask',
    customProvider: {
      chatStream(messages, tools, chunk, signal, options) {
        requests.push(messages)
        signals.push(signal)
        return stream(messages, tools, chunk, signal, options)
      }
    }
  })
  onTestFinished(async () => {
    await engine.dispose()
    await rm(workspace, { recursive: true, force: true })
  })
  const events: AgentEvent[] = []
  engine.on('event', e => events.push(e))
  return { engine, requests, signals, events }
}

it('continues the same no-tool stream with ordered user input, images and an unchanged request prefix', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let first = true
  const { engine, requests, signals, events } = await fixture(async (_, __, chunk) => {
    if (!first) return answer('revised')
    first = false
    chunk({ content: 'draft' })
    started.resolve()
    await release.promise
    return answer('draft')
  })
  const rejected: boolean[] = []
  engine.on('event', (event: AgentEvent) => {
    if (event.type === 'status_change' && event.status === 'completed') {
      rejected.push(engine.steer({ id: 'late', prompt: 'missed' }))
    }
  })
  expect(engine.steer(note)).toBe(false)
  const run = engine.run('summarize')
  await started.promise
  const original = structuredClone(requests[0])
  const image = { name: 'chart.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' }
  try {
    expect(engine.steer(note)).toBe(true)
    expect(engine.steer(note)).toBe(false)
    expect(engine.steer({ id: 'b', prompt: '', images: [image] })).toBe(true)
    image.name = 'changed.png'
    expect(requests).toHaveLength(1)
  } finally {
    release.resolve()
  }
  const terminal = await run
  expect(terminal.reason).toBe('completed')
  expect(requests).toHaveLength(2)
  expect(requests[0]).toEqual(original)
  expect(requests[1].slice(0, original.length)).toEqual(original)
  expect(requests[1].slice(original.length)).toMatchObject([
    { role: 'assistant', content: 'draft' },
    { role: 'user', content: note.prompt },
    { role: 'user', images: [{ name: 'chart.png' }] }
  ])
  expect(signals[1]).toBe(signals[0])
  expect(signals[0]?.aborted).toBe(false)
  expect(terminal.messages.at(-1)?.content).toBe('revised')
  expect(events.filter(e => e.type === 'message_delta').map(e => e.delta)).toEqual(['draft', 'revised'])
  expect(rejected.length).toBeGreaterThan(0)
  expect(rejected.every(value => !value)).toBe(true)
  expect(engine.steer(note)).toBe(false)
})

it('waits for tool results and retains the approval decision, including a missing tool', async () => {
  let first = true
  const { engine, requests } = await fixture(async () => {
    if (!first) return answer('done')
    first = false
    return { ...answer('checking'), toolCalls: [
      { id: 'one', name: 'probe', arguments: {} },
      { id: 'two', name: 'missing', arguments: {} }
    ] }
  })
  const execute = vi.fn(async () => 'unexpected')
  engine.getToolRegistry().registerTool({
    name: 'probe', description: 'approval fixture', parameters: z.object({}),
    checkPermissions: async () => ({ behavior: 'ask' }), execute
  })
  const accepted: boolean[] = []
  engine.on('event', (event: AgentEvent) => {
    if (event.type !== 'approval_required') return
    accepted.push(engine.steer(note))
    engine.respondApproval(event.request.id, false)
  })
  expect((await engine.run('run checks')).reason).toBe('completed')
  expect(accepted).toEqual([true])
  expect(execute).not.toHaveBeenCalled()
  expect(engine.getPermissionMode()).toBe('ask')
  expect(requests).toHaveLength(2)
  const tail = requests[1].slice(-4)
  expect(tail.map(m => m.role)).toEqual(['assistant', 'tool', 'tool', 'user'])
  expect(tail[0].tool_calls?.map(c => c.id)).toEqual(['one', 'two'])
  expect(tail.slice(1, 3).map(m => m.tool_call_id).sort()).toEqual(['one', 'two'])
  expect(tail[3].content).toBe(note.prompt)
})

it('delivers through the final available request and refuses anything arriving after its dispatch', async () => {
  const accepted: boolean[] = []
  const { engine, requests } = await fixture(async () => {
    accepted.push(engine.steer({ id: 'too-late', prompt: 'extra' }))
    return answer('final')
  }, 1)
  engine.on('event', (event: AgentEvent) => {
    if (event.type === 'status_change' && event.status === 'thinking') accepted.push(engine.steer(note))
  })
  expect((await engine.run('ask')).reason).toBe('completed')
  expect(accepted).toEqual([true, false])
  expect(requests).toHaveLength(1)
  expect(requests[0].at(-1)).toMatchObject({ role: 'user', content: note.prompt })
})

it('drains after compaction and reserves a delivered ID even while more guidance is allowed', async () => {
  const accepted: boolean[] = []
  let compacted = false
  const { engine, requests } = await fixture(async () => {
    if (requests.length === 1) {
      accepted.push(engine.steer(note))
      return answer('draft')
    }
    if (requests.length === 2) {
      accepted.push(engine.steer(note), engine.steer({ id: 'c', prompt: 'include limits' }))
    }
    return answer('revised')
  })
  const compactor = engine.getCompactor()
  vi.spyOn(compactor, 'needsCompaction').mockImplementation(history => !compacted && history.at(-1)?.content === 'draft')
  vi.spyOn(compactor, 'compactHistory').mockImplementation(async history => {
    compacted = true
    accepted.push(engine.steer({ id: 'b', prompt: 'include methods' }))
    return { compacted: true, messages: [...history], savedTokens: 1 }
  })
  expect((await engine.run('initial')).reason).toBe('completed')
  expect(accepted).toEqual([true, true, false, true])
  expect(requests).toHaveLength(3)
  expect(requests[1].slice(-2).map(m => m.content)).toEqual([note.prompt, 'include methods'])
  expect(requests[2].at(-1)?.content).toBe('include limits')
})

it('does not insert an empty assistant block when the steered stream returned no content', async () => {
  const { engine, requests } = await fixture(async () => {
    if (requests.length > 1) return answer('done')
    engine.steer(note)
    return answer('')
  })
  expect((await engine.run('initial')).reason).toBe('completed')
  expect(requests).toHaveLength(2)
  expect(requests[1].at(-1)?.content).toBe(note.prompt)
  expect(requests[1].some(m => m.role === 'assistant' && !m.content && !m.tool_calls?.length)).toBe(false)
})

it('bounds input and keeps IDs reserved after delivery without waking on subagent notifications alone', async () => {
  const accepted: boolean[] = []
  let first = true
  const { engine, requests } = await fixture(async () => {
    if (first) {
      first = false
      accepted.push(engine.steer({ id: 'blank', prompt: '  ' }), engine.steer({ id: '', prompt: 'text' }))
      for (let n = 0; n < 17; n++) accepted.push(engine.steer({ id: String(n), prompt: 'item ' + n }))
    } else {
      accepted.push(engine.steer({ id: '0', prompt: 'duplicate' }))
      engine.queueSubagentNotification('later')
    }
    return answer('reply')
  })
  expect((await engine.run('ask')).reason).toBe('completed')
  expect(accepted).toEqual([false, false, ...Array(16).fill(true), false, false])
  expect(requests).toHaveLength(2)
  expect(requests[1].slice(-16).map(m => m.content)).toEqual(Array.from({ length: 16 }, (_, n) => 'item ' + n))
  expect(engine.takeSubagentNotifications()).toEqual([{ role: 'user', content: 'later' }])
})

it.each(['aborted', 'error'])('does not leak undelivered input after a run is %s', async reason => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let first = true
  const { engine, requests } = await fixture(async () => {
    if (!first) return answer('new')
    first = false
    started.resolve()
    await release.promise
    throw new Error('provider failed')
  })
  const duringError: boolean[] = []
  engine.on('event', (event: AgentEvent) => {
    if (event.type === 'error') duringError.push(engine.steer({ id: 'late', prompt: 'late' }))
  })
  const run = engine.run('initial')
  await started.promise
  try {
    expect(engine.steer(note)).toBe(true)
    if (reason === 'aborted') {
      engine.abort()
      expect(engine.steer({ id: 'late', prompt: 'late' })).toBe(false)
    }
  } finally {
    release.resolve()
  }
  expect((await run).reason).toBe(reason)
  if (reason === 'error') expect(duringError).toEqual([false])
  expect(engine.steer(note)).toBe(false)
  expect((await engine.run('next')).reason).toBe('completed')
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests[1])).not.toContain(note.prompt)
})
