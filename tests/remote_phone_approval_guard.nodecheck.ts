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
