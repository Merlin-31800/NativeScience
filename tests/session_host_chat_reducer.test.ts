import { describe, expect, it } from 'bun:test'
import { chatReducer, createInitialChatState, resolveLoadedSessionRuntime } from '../src/shared/chatReducer'
import type { AgentEvent, SessionRecord } from '../src/shared/types'

describe('Host and renderer use canonical turn identities', () => {
  const started: AgentEvent = { type: 'turn_started', runId: 'run', userMessageId: 'u', assistantMessageId: 'a', prompt: 'hello', timestamp: 100 }
  it('produces identical block IDs independently and ignores repeated accepted turns', () => {
    const events: AgentEvent[] = [started, { type: 'thinking_delta', delta: 'reason' }, { type: 'message_delta', delta: 'answer' }]
    const host = events.reduce(chatReducer, createInitialChatState())
    const renderer = events.reduce(chatReducer, createInitialChatState())
    expect(host).toEqual(renderer)
    expect(host.messages.map((message) => message.id)).toEqual(['u', 'a'])
    expect(chatReducer(host, started)).toEqual(host)
  })
  it('resumes a live history snapshot and adopts its canonical final replacement', () => {
    const state = chatReducer(createInitialChatState(), started)
    const live = chatReducer(state, { type: 'message_delta', delta: 'one' })
    const restored = chatReducer(createInitialChatState(), { type: 'load_history', messages: live.messages, resumeLive: true })
    expect(restored.activeTurnId).toBe('a')
    const continued = chatReducer(restored, { type: 'message_delta', delta: ' two' })
    expect(continued.messages[1].content).toBe('one two')
    const final = chatReducer(continued, { type: 'turn_snapshot', runId: 'run', message: { ...continued.messages[1], content: 'final', isStreaming: false } })
    expect(final.activeTurnId).toBeNull()
    expect(final.messages[1].content).toBe('final')
  })
  it('does not lose events arriving while historical load is in flight', () => {
    const live = chatReducer(chatReducer(createInitialChatState(), started), { type: 'message_delta', delta: 'fresh' })
    const merged = chatReducer(live, { type: 'load_history', messages: [{ ...live.messages[1], content: 'old' }], preserveLive: true })
    expect(merged.messages.find((message) => message.id === 'a')?.content).toBe('fresh')
  })
  it('restores a reopened approval queue (all pending, in order) and rejects a load made stale by a newer turn or terminal event', () => {
    const request = (id: string) => ({ id, toolCallId: `tool-${id}`, toolName: 'Bash', arguments: {}, promptMessage: `Approve ${id}?`, timestamp: 100 })
    const snapshot: SessionRecord = {
      id: 'session', title: 'title', workspacePath: 'D:/workspace', createdAt: 100, updatedAt: 100,
      messages: chatReducer(createInitialChatState(), started).messages,
      runtime: { status: 'awaiting_confirmation', pendingApprovals: [request('first'), request('second')] }
    }
    expect(resolveLoadedSessionRuntime(snapshot, 4, 4)).toEqual({ status: 'awaiting_confirmation', pendingApprovals: [request('first'), request('second')] })
    // The snapshot was requested before turn_started / approval resolution arrived.
    expect(resolveLoadedSessionRuntime(snapshot, 4, 5)).toBeNull()
    const finalSnapshot: SessionRecord = { ...snapshot, runtime: { status: 'completed' } }
    expect(resolveLoadedSessionRuntime(finalSnapshot, 5, 5)).toEqual({ status: 'completed', pendingApprovals: [] })
    expect(resolveLoadedSessionRuntime({ ...snapshot, runtime: undefined }, 4, 4)?.status).toBe('thinking')
  })
})
