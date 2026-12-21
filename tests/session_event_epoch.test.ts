import { describe, expect, it } from 'bun:test'
import { SessionEventBus } from '../src/renderer/src/utils/sessionEventBus'
import type { AgentEvent } from '../src/shared/types'

function start(runId: string): AgentEvent {
  return { type: 'turn_started', runId, userMessageId: `u-${runId}`, assistantMessageId: `a-${runId}`, prompt: runId, timestamp: 1 }
}
describe('Host epoch and run boundaries in renderer event delivery', () => {
  it('accepts restarted Host sequence 1 after crash sentinel and rejects a retired epoch', () => {
    const bus = new SessionEventBus()
    const received: AgentEvent[] = []
    bus.subscribe('s', (event) => received.push(event))
    bus.ingestBatch([
      { sessionId: 's', seq: 1, hostEpoch: 'old', event: start('r1') },
      { sessionId: 's', seq: Number.MAX_SAFE_INTEGER, hostEpoch: 'old', event: { type: 'status_change', status: 'error' } },
      { sessionId: 's', seq: 1, hostEpoch: 'new', event: start('r2') },
      { sessionId: 's', seq: 2, hostEpoch: 'old', event: { type: 'message_delta', delta: 'stale' } },
      { sessionId: 's', seq: 2, hostEpoch: 'new', runId: 'r2', event: { type: 'message_delta', delta: 'fresh' } }
    ])
    expect(received.filter((event) => event.type === 'message_delta')).toEqual([{ type: 'message_delta', delta: 'fresh' }])
  })
  it('rejects previous-run packets without poisoning the new run', () => {
    const bus = new SessionEventBus()
    const received: AgentEvent[] = []
    bus.subscribe('s', (event) => received.push(event))
    bus.ingestBatch([
      { sessionId: 's', seq: 1, hostEpoch: 'epoch', event: start('first') },
      { sessionId: 's', seq: 2, hostEpoch: 'epoch', event: start('second') },
      { sessionId: 's', seq: 3, hostEpoch: 'epoch', runId: 'first', event: { type: 'message_delta', delta: 'old' } },
      { sessionId: 's', seq: 4, hostEpoch: 'epoch', runId: 'second', event: { type: 'message_delta', delta: 'new' } }
    ])
    expect(received.filter((event) => event.type === 'message_delta')).toEqual([{ type: 'message_delta', delta: 'new' }])
  })
  it('tracks turns while a pane is closed so reopening does not adopt an old run', () => {
    const bus = new SessionEventBus()
    bus.ingestBatch([{ sessionId: 's', seq: 1, hostEpoch: 'epoch', event: start('new') }])
    const received: AgentEvent[] = []
    bus.subscribe('s', (event) => received.push(event))
    bus.ingestBatch([
      { sessionId: 's', seq: 2, hostEpoch: 'epoch', runId: 'old', event: { type: 'message_delta', delta: 'stale' } },
      { sessionId: 's', seq: 3, hostEpoch: 'epoch', runId: 'new', event: { type: 'message_delta', delta: 'current' } }
    ])
    expect(received).toEqual([{ type: 'message_delta', delta: 'current' }])
  })
})
