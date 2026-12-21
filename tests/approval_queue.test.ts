import { describe, expect, it } from 'bun:test'
import { appendApproval, removeApproval } from '../src/shared/approvalQueue'
import type { ApprovalRequest } from '../src/shared/types'

function request(id: string, toolName = 'Bash'): ApprovalRequest {
  return { id, toolCallId: `call-${id}`, toolName, arguments: { command: 'echo hi' }, promptMessage: `Allow ${id}?`, timestamp: 1 }
}

// cc-haha alignment: the permission queue is append-only FIFO with one
// resolver per entry (PermissionContext.ts:357-379, REPL.tsx:4529 renders
// queue[0]). Our single-slot Map keyed by sessionId overwrote the head of a
// second concurrent approval, leaking its promise forever (turn hang).
describe('approval FIFO queue (upstream PermissionContext alignment)', () => {
  it('appends in arrival order and keeps every entry reachable', () => {
    const queue = appendApproval(appendApproval([], request('a')), request('b'))
    expect(queue.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('never overwrites a pending entry: a duplicate id is ignored, first resolver wins', () => {
    const first = request('a')
    const queue = appendApproval([first], { ...request('a'), promptMessage: 'stale replay' })
    expect(queue).toHaveLength(1)
    expect(queue[0].promptMessage).toBe(first.promptMessage)
  })

  it('removes the answered entry wherever it sits; unknown ids leave the queue untouched', () => {
    const queue = appendApproval(appendApproval(appendApproval([], request('a')), request('b')), request('c'))
    expect(removeApproval(queue, 'b').map((item) => item.id)).toEqual(['a', 'c'])
    expect(removeApproval(queue, 'zzz').map((item) => item.id)).toEqual(['a', 'b', 'c'])
    expect(removeApproval([], 'a')).toEqual([])
  })

  it('does not mutate the input array (reducer-safe)', () => {
    const original = [request('a')]
    const next = appendApproval(original, request('b'))
    expect(original).toHaveLength(1)
    expect(next).toHaveLength(2)
    const after = removeApproval(next, 'a')
    expect(next.map((item) => item.id)).toEqual(['a', 'b'])
    expect(after.map((item) => item.id)).toEqual(['b'])
  })
})
