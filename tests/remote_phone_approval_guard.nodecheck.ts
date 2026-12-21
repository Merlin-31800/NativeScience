// @vitest-environment happy-dom
import { createElement } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApprovalCard } from '../src/renderer/src/components/ApprovalCard'
import { appendApproval, removeApproval, shouldAutoApproveOnDesktop } from '../src/shared/approvalQueue'
import type { ApprovalRequest } from '../src/shared/types'

const local: ApprovalRequest = {
  id: 'local', toolCallId: 'call-a', toolName: 'Write',
  arguments: { path: 'note.md' }, promptMessage: 'Save?', timestamp: 1
}
const mobile: ApprovalRequest = { ...local, id: 'phone', toolCallId: 'call-b', skipDesktopAutoApproval: true }

describe('desktop handling of explicitly scoped phone permissions', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it.each([local, mobile])('offers changing the desktop mode exclusively for local approvals ($id)', request => {
    const setPermissionMode = vi.fn()
    const onRespond = vi.fn()
    vi.stubGlobal('electronAPI', { setPermissionMode })
    const view = render(createElement(ApprovalCard, { request, onRespond }))
    const full = view.queryByTestId('approval-option-full')
    expect(Boolean(full)).toBe(request === local)
    if (full) fireEvent.click(full)
    fireEvent.click(view.getByTestId('approval-confirm'))
    expect(onRespond.mock.calls[0][0]).toBe(true)
    if (request === local) expect(setPermissionMode).toHaveBeenCalledWith('bypass')
    else expect(setPermissionMode).not.toHaveBeenCalled()
  })

  it.each(['ask', 'plan', 'guarded', 'bypass'] as const)('never automatically accepts a protected request in %s', mode => {
    expect(shouldAutoApproveOnDesktop(mode, mobile)).toBe(false)
    expect(shouldAutoApproveOnDesktop(mode, local)).toBe(mode === 'bypass')
    expect(shouldAutoApproveOnDesktop(mode, { ...local, skipDesktopAutoApproval: false })).toBe(mode === 'bypass')
  })

  it('keeps the same manual approvals after snapshot recovery and duplicate live events', () => {
    const another = { ...mobile, id: 'another' }
    const incoming = [local, mobile, another]
    const manual = (request: ApprovalRequest) => !shouldAutoApproveOnDesktop('bypass', request)
    const restored = incoming.filter(manual)
    expect(restored).toEqual([mobile, another])

    const live = [...incoming, mobile].reduce<ApprovalRequest[]>((queue, request) =>
      manual(request) ? appendApproval(queue, request) : queue, [])
    expect(live).toEqual(restored)
    expect(removeApproval(live, mobile.id)).toEqual([another])
  })
})

describe('WP3 approval callback / remote error redaction', () => {
  const secret =
    'approval failed: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig token=sk-live-SECRET123 at C:\\Users\\alice\\secret.txt for alice@example.com'

  it('serializeHostError redacts secrets, paths and emails while preserving safe codes', async () => {
    const { serializeHostError } = await import('../src/shared/agentHostProtocol')
    const out = serializeHostError(Object.assign(new Error(secret), { code: 'upper ok?' }))
    expect(out.code).toBe('HOST_ERROR')
    expect(out.message.length).toBeLessThanOrEqual(512)
    expect(out.message).not.toMatch(/Bearer|eyJhbGciOiJIUzI1NiJ9|sk-live-SECRET123|alice|Users|example\.com/i)
    const again = serializeHostError(Object.assign(new Error(secret), { code: 'upper ok?' }))
    expect(again.message).toBe(out.message)
    const safe = serializeHostError(Object.assign(new Error('plain failure'), { code: 'OUTCOME_UNKNOWN' }))
    expect(safe.code).toBe('OUTCOME_UNKNOWN')
    expect(safe.message).toBe('plain failure')
    const conflict = serializeHostError(Object.assign(new Error('conflict'), { code: 'bad code!', status: 409 }))
    expect(conflict.code).toBe('CONFLICT')
    expect(conflict.message.length).toBeLessThanOrEqual(512)
    expect(serializeHostError(null)).toEqual({ code: 'HOST_ERROR', message: 'Error' })
  })

  it('RemoteBridge approval callback errors are redacted and untrusted devices stay blocked before host.call', async () => {
    const { RemoteBridge } = await import('../src/main/remote/RemoteBridge')
    const workspace = process.cwd()
    const makeBridge = (trusted: boolean) => {
      const calls: string[] = []
      const replies = new Map<string, any>()
      const host = {
        async ensureStarted() {},
        subscribeEvents: () => () => {},
        async call(method: string) {
          calls.push(method)
          if (method === 'approval') throw Object.assign(new Error(secret), { code: 'REMOTE_FAIL' })
          if (method === 'workspace.catalog') {
            return {
              hostId: 'h', projects: [{ id: 'p' }],
              workspaces: [{ id: 'ws-1', projectId: 'p', path: workspace }],
              sessionWorkspaces: { 'sess-1': 'ws-1' },
            }
          }
          return true
        },
      }
      const bridge = new RemoteBridge(
        host as any,
        () => [workspace],
        r => {
          if (r.type === 'response') replies.set(r.id, r)
        },
        () => ['ws-1'],
        () => ['ws-1'],
        { queue: { request: vi.fn() } as any, phoneId: 'phone-1', trusted: () => trusted },
      )
      const send = async (method: string, params: object) => {
        const id = globalThis.crypto.randomUUID()
        await bridge.receive({ id, version: 1, request: { method, params } })
        return replies.get(id)
      }
      return { bridge, calls, send }
    }

    const trusted = makeBridge(true)
    const reply = await trusted.send('approval.respond', {
      sessionId: 'sess-1', workspaceId: 'ws-1', expectedRunId: 'run-1', requestId: 'req-1', approved: true,
    })
    expect(trusted.calls).toContain('approval')
    expect(reply.error).toBeTruthy()
    expect(reply.error.message.length).toBeLessThanOrEqual(512)
    expect(reply.error.message).not.toMatch(/Bearer|eyJhbGciOiJIUzI1NiJ9|sk-live-SECRET123|alice|Users|example\.com/i)
    trusted.bridge.close()

    const untrusted = makeBridge(false)
    const blocked = await untrusted.send('turn.send', {
      sessionId: 'sess-1', workspaceId: 'ws-1', commandId: globalThis.crypto.randomUUID(), prompt: 'hi',
    })
    expect(blocked.error.code).toBe('FORBIDDEN')
    expect(untrusted.calls).toEqual([])
    untrusted.bridge.close()
  })
})
