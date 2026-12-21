import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { AgentHostClient } from '../../src/main/host/AgentHostClient'
import type { HostInit, HostTidyDraftMessage } from '../../src/shared/agentHostProtocol'

/**
 * Wave 6A B-TIDY-BRIDGE: AgentHostClient tidy-draft bridge.
 * The Agent Host publishes HostTidyDraftMessage; only the dedicated
 * onTidyDraft callback may see it (never events/observers/renderer), stale
 * epoch / other child messages are dropped, and a throwing consumer must not
 * break later response/events handling.
 */

class FakeHostChild extends EventEmitter {
  killed = false
  epoch = ''
  constructor() {
    super()
    setImmediate(() => this.emit('spawn'))
  }
  postMessage(message: any): void {
    if (message?.hostEpoch && !this.epoch) this.epoch = message.hostEpoch
    if (message?.type !== 'request') return
    queueMicrotask(() => {
      this.emit('message', {
        type: 'response',
        hostEpoch: message.hostEpoch,
        requestId: message.requestId,
        result: { ready: true },
      })
    })
  }
  kill(): void {
    this.killed = true
    setImmediate(() => this.emit('exit', 0))
  }
  push(message: unknown): void {
    this.emit('message', message)
  }
}

function makeClient(
  forkHost: (entry: string, argv: string[], options: any) => any
): { client: AgentHostClient; events: any[][] } {
  const init: HostInit = {
    sessionDir: 'x',
    indexDir: 'x',
    workspaceRoot: 'x',
    providerConfig: {} as any,
  }
  const events: any[][] = []
  const client = new AgentHostClient('agent-host.js', init, (batch) => events.push(batch), forkHost as any)
  return { client, events }
}

function makeDraft(overrides: Partial<HostTidyDraftMessage> = {}): HostTidyDraftMessage {
  return {
    type: 'tidy-draft',
    hostEpoch: 'epoch',
    sessionId: 'cats:cat-alpha:1',
    runId: 'run-tidy-1',
    turnKind: 'tidy-up',
    botOfTidyUp: true,
    status: 'draft',
    draft: 'MEMORY.md unchanged',
    ...overrides,
  }
}

describe('AgentHostClient tidy-draft bridge', () => {
  it('routes tidy-draft to onTidyDraft only and never to events/observers', async () => {
    const children: FakeHostChild[] = []
    const { client, events } = makeClient(() => {
      const child = new FakeHostChild()
      children.push(child)
      return child as any
    })
    await client.start()
    const child = children[0]

    const seen: HostTidyDraftMessage[] = []
    const onTidyDraft = vi.fn((message: HostTidyDraftMessage) => {
      seen.push(message)
    })
    client.onTidyDraft = onTidyDraft
    const observer = vi.fn()
    client.subscribeEvents(observer)

    const draftMessage = makeDraft({ hostEpoch: child.epoch })
    child.push(draftMessage)

    expect(onTidyDraft).toHaveBeenCalledTimes(1)
    expect(onTidyDraft).toHaveBeenCalledWith(draftMessage)
    expect(seen[0]).toEqual(draftMessage)
    // Not forwarded to renderer-facing event channels.
    expect(events).toEqual([])
    expect(observer).not.toHaveBeenCalled()

    // A failed tidy turn message is still delivered verbatim for main to handle.
    const failedMessage = makeDraft({
      hostEpoch: child.epoch,
      status: 'failed',
      code: 'tidyUpNoDraft',
      draft: undefined,
    })
    child.push(failedMessage)
    expect(onTidyDraft).toHaveBeenCalledTimes(2)
    expect(onTidyDraft).toHaveBeenLastCalledWith(failedMessage)
    expect(events).toEqual([])
    expect(observer).not.toHaveBeenCalled()

    await client.forceStop()
  })

  it('is a safe no-op without a callback and still processes later events', async () => {
    const children: FakeHostChild[] = []
    const { client, events } = makeClient(() => {
      const child = new FakeHostChild()
      children.push(child)
      return child as any
    })
    await client.start()
    const child = children[0]
    const observer = vi.fn()
    client.subscribeEvents(observer)

    child.push(makeDraft({ hostEpoch: child.epoch }))
    const batch = [
      {
        sessionId: 's1',
        runId: 'r1',
        hostEpoch: child.epoch,
        seq: 1,
        event: { type: 'status_change', status: 'idle' },
      },
    ]
    child.push({ type: 'events', hostEpoch: child.epoch, batch })

    expect(events).toEqual([batch])
    expect(observer).toHaveBeenCalledWith(batch)
    await client.forceStop()
  })

  it('drops tidy-draft from a stale epoch or from a non-current child', async () => {
    const children: FakeHostChild[] = []
    const { client, events } = makeClient(() => {
      const child = new FakeHostChild()
      children.push(child)
      return child as any
    })
    await client.start()
    const firstChild = children[0]
    const onTidyDraft = vi.fn()
    client.onTidyDraft = onTidyDraft

    // Stale epoch from the current child.
    firstChild.push(makeDraft({ hostEpoch: 'stale-epoch' }))
    expect(onTidyDraft).not.toHaveBeenCalled()

    // Restart forks a new child with a new epoch.
    await client.start()
    const secondChild = children[1]
    expect(secondChild.epoch).not.toBe('')
    expect(secondChild.epoch).not.toBe(firstChild.epoch)

    // Old child replaying with the current epoch is still rejected (child mismatch).
    firstChild.push(makeDraft({ hostEpoch: secondChild.epoch, runId: 'run-from-old-child' }))
    expect(onTidyDraft).not.toHaveBeenCalled()

    // Current child with the current epoch is delivered.
    const current = makeDraft({ hostEpoch: secondChild.epoch, runId: 'run-from-current-child' })
    secondChild.push(current)
    expect(onTidyDraft).toHaveBeenCalledTimes(1)
    expect(onTidyDraft).toHaveBeenCalledWith(current)
    expect(events).toEqual([])

    await client.forceStop()
  })

  it('isolates a throwing onTidyDraft so later response and events still work', async () => {
    const children: FakeHostChild[] = []
    const { client, events } = makeClient(() => {
      const child = new FakeHostChild()
      children.push(child)
      return child as any
    })
    await client.start()
    const child = children[0]
    const observer = vi.fn()
    client.subscribeEvents(observer)
    let calls = 0
    client.onTidyDraft = () => {
      calls++
      throw new Error('consumer exploded')
    }

    expect(() => child.push(makeDraft({ hostEpoch: child.epoch }))).not.toThrow()
    expect(calls).toBe(1)

    // A pending request still resolves after the callback threw.
    await expect(client.call('health')).resolves.toEqual({ ready: true })
    // Events still reach both the constructor callback and observers.
    const batch = [
      {
        sessionId: 's2',
        runId: 'r2',
        hostEpoch: child.epoch,
        seq: 2,
        event: { type: 'status_change', status: 'completed' },
      },
    ]
    child.push({ type: 'events', hostEpoch: child.epoch, batch })
    expect(events).toEqual([batch])
    expect(observer).toHaveBeenCalledWith(batch)

    // And a second tidy-draft is still delivered.
    child.push(makeDraft({ hostEpoch: child.epoch, runId: 'run-tidy-2' }))
    expect(calls).toBe(2)
    expect(events).toEqual([batch])
    await client.forceStop()
  })
})