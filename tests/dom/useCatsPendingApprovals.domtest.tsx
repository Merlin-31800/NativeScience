// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import type { CatsPendingApproval } from '../../src/shared/catsApproval'

const mockApprovalApi = vi.hoisted(() => ({
  isAvailable: vi.fn(),
  listPending: vi.fn(),
  decide: vi.fn(),
  cancel: vi.fn(),
  onUpdated: vi.fn(),
}))

vi.mock('../../src/renderer/src/services/catsApi', () => ({
  catsApprovalApi: mockApprovalApi,
}))

import {
  useCatsPendingApprovals,
  type CatsPendingApprovalsScope,
} from '../../src/renderer/src/components/cats/useCatsPendingApprovals'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function pendingApproval(
  approval_id: string,
  cat_id = 'cat-alpha',
  overrides: Partial<CatsPendingApproval> = {}
): CatsPendingApproval {
  return {
    run_id: `run-${approval_id}`,
    cat_id,
    approval_id,
    tool_call_id: `tc-${approval_id}`,
    tool_name: 'write_file',
    normalized_args_hash: `hash-${approval_id}`,
    workspace_path: '/tmp/cats-workspace',
    permission_mode: 'controlled',
    args_preview: '{}',
    created_at: 1766000000000,
    expires_at: 1766000300000,
    status: 'pending',
    ...overrides,
  }
}

function ids(list: CatsPendingApproval[]): string[] {
  return list.map(item => item.approval_id)
}

describe('useCatsPendingApprovals', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockApprovalApi.isAvailable.mockReturnValue(true)
    mockApprovalApi.listPending.mockResolvedValue([])
    mockApprovalApi.decide.mockResolvedValue(null)
    mockApprovalApi.cancel.mockResolvedValue({ ok: true, status: 'cancelled' })
    mockApprovalApi.onUpdated.mockReturnValue(() => {})
  })

  it('cat scope loads listPending(catId), filters to that cat pending rows, and unsubscribes on unmount', async () => {
    const request = deferred<CatsPendingApproval[]>()
    mockApprovalApi.listPending.mockReturnValueOnce(request.promise)
    const off = vi.fn()
    mockApprovalApi.onUpdated.mockReturnValue(off)

    const { result, unmount } = renderHook(() =>
      useCatsPendingApprovals({ kind: 'cat', catId: 'cat-alpha' } satisfies CatsPendingApprovalsScope)
    )

    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(1)
    expect(mockApprovalApi.listPending.mock.calls[0]).toEqual(['cat-alpha'])
    await waitFor(() => expect(result.current.loading).toBe(true))

    await act(async () => {
      request.resolve([
        pendingApproval('a1', 'cat-alpha'),
        pendingApproval('b1', 'cat-beta'),
        pendingApproval('a2', 'cat-alpha', { status: 'approved' }),
      ])
      await request.promise
    })

    expect(result.current.loading).toBe(false)
    expect(ids(result.current.pendingApprovals)).toEqual(['a1'])
    expect(mockApprovalApi.onUpdated).toHaveBeenCalledTimes(1)

    unmount()
    expect(off).toHaveBeenCalledTimes(1)
  })

  it('group scope calls listPending() with no cat scope and filters exactly by sorted unique member ids', async () => {
    mockApprovalApi.listPending.mockResolvedValue([
      pendingApproval('a1', 'cat-alpha'),
      pendingApproval('b1', 'cat-beta'),
      pendingApproval('g1', 'cat-gamma'),
      pendingApproval('a2', 'cat-alpha', { status: 'rejected' }),
    ])

    const { result, rerender } = renderHook(
      ({ memberIds }: { memberIds: string[] }) =>
        useCatsPendingApprovals({ kind: 'group', memberIds }),
      { initialProps: { memberIds: ['cat-beta', 'cat-alpha', 'cat-alpha'] } }
    )

    await waitFor(() => expect(ids(result.current.pendingApprovals)).toEqual(['a1', 'b1']))
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(1)
    expect(mockApprovalApi.listPending.mock.calls[0]).toEqual([])

    // Same set in another order / duplicates must not reload or leak non-members.
    rerender({ memberIds: ['cat-alpha', 'cat-beta'] })
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(1)
    expect(ids(result.current.pendingApprovals)).toEqual(['a1', 'b1'])
  })

  it('discards a stale list response after the scope changes', async () => {
    const first = deferred<CatsPendingApproval[]>()
    const second = deferred<CatsPendingApproval[]>()
    mockApprovalApi.listPending.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const { result, rerender } = renderHook(
      ({ catId }: { catId: string }) => useCatsPendingApprovals({ kind: 'cat', catId }),
      { initialProps: { catId: 'cat-alpha' } }
    )
    expect(mockApprovalApi.listPending.mock.calls[0]).toEqual(['cat-alpha'])

    rerender({ catId: 'cat-beta' })
    expect(mockApprovalApi.listPending.mock.calls[1]).toEqual(['cat-beta'])

    await act(async () => {
      second.resolve([pendingApproval('b1', 'cat-beta')])
      await second.promise
    })
    expect(ids(result.current.pendingApprovals)).toEqual(['b1'])

    await act(async () => {
      first.resolve([pendingApproval('a1', 'cat-alpha')])
      await first.promise
    })
    expect(ids(result.current.pendingApprovals)).toEqual(['b1'])
  })

  it('locks decisions per approval id: unrelated approvals proceed, same approval is busy, then reconciles', async () => {
    const a1 = pendingApproval('A')
    const b1 = pendingApproval('B')
    const pendingA = deferred<CatsPendingApproval | null>()
    mockApprovalApi.listPending
      .mockResolvedValueOnce([a1, b1])
      .mockResolvedValueOnce([a1])
      .mockResolvedValueOnce([])
    mockApprovalApi.decide
      .mockImplementationOnce(() => pendingA.promise)
      .mockResolvedValueOnce(null)

    const { result } = renderHook(() =>
      useCatsPendingApprovals({ kind: 'cat', catId: 'cat-alpha' })
    )
    await waitFor(() => expect(ids(result.current.pendingApprovals)).toEqual(['A', 'B']))

    let decisionA!: Promise<{ status: string; error?: unknown }>
    act(() => {
      decisionA = result.current.handleDecision('A', 'approve')
    })
    await waitFor(() => expect(result.current.isDeciding('A')).toBe(true))
    expect(result.current.decidingApprovalId).toBe('A')
    expect(result.current.decidingApprovalIds).toEqual(['A'])
    expect(result.current.isApprovalBusy('A')).toBe(true)
    expect(result.current.isApprovalBusy('B')).toBe(false)

    await expect(result.current.handleDecision('A', 'reject')).resolves.toEqual({ status: 'busy' })
    await expect(result.current.handleCancel('A')).resolves.toEqual({ status: 'busy' })
    expect(mockApprovalApi.decide).toHaveBeenCalledTimes(1)
    expect(mockApprovalApi.cancel).not.toHaveBeenCalled()

    let resultB: { status: string } | undefined
    await act(async () => {
      resultB = await result.current.handleDecision('B', 'approve')
    })
    expect(resultB).toEqual({ status: 'ok' })
    expect(mockApprovalApi.decide).toHaveBeenCalledTimes(2)
    expect(mockApprovalApi.decide).toHaveBeenNthCalledWith(1, {
      approval_id: 'A',
      decision: 'approve',
    })
    expect(mockApprovalApi.decide).toHaveBeenNthCalledWith(2, {
      approval_id: 'B',
      decision: 'approve',
    })
    // B folded and reconciled to [A], while A is still independently in flight.
    await waitFor(() => expect(ids(result.current.pendingApprovals)).toEqual(['A']))
    expect(result.current.isDeciding('A')).toBe(true)
    expect(result.current.isDeciding('B')).toBe(false)
    expect(result.current.decidingApprovalIds).toEqual(['A'])

    let resultA: { status: string } | undefined
    await act(async () => {
      pendingA.resolve(null)
      resultA = await decisionA
    })
    expect(resultA).toEqual({ status: 'ok' })
    await waitFor(() => expect(result.current.pendingApprovals).toEqual([]))
    expect(result.current.decidingApprovalIds).toEqual([])
    expect(result.current.decidingApprovalId).toBeNull()
    expect(result.current.isApprovalBusy('A')).toBe(false)
  })

  it('keeps the card and returns a structured error when decide rejects', async () => {
    const a1 = pendingApproval('A')
    const error = new Error('decide failed')
    mockApprovalApi.listPending.mockResolvedValueOnce([a1])
    mockApprovalApi.decide.mockRejectedValueOnce(error)

    const { result } = renderHook(() =>
      useCatsPendingApprovals({ kind: 'cat', catId: 'cat-alpha' })
    )
    await waitFor(() => expect(ids(result.current.pendingApprovals)).toEqual(['A']))

    let outcome: { status: string; error?: unknown } | undefined
    await act(async () => {
      outcome = await result.current.handleDecision('A', 'approve')
    })
    expect(outcome).toEqual({ status: 'error', error })
    expect(ids(result.current.pendingApprovals)).toEqual(['A'])
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(1)
    expect(result.current.decidingApprovalIds).toEqual([])
  })

  it('cancel success optimistically folds the card and keeps success even if calibration fails', async () => {
    const a1 = pendingApproval('A')
    const b1 = pendingApproval('B')
    mockApprovalApi.listPending
      .mockResolvedValueOnce([a1, b1])
      .mockRejectedValueOnce(new Error('refresh failed'))
    mockApprovalApi.cancel.mockResolvedValueOnce({ ok: true, status: 'cancelled' })

    const { result } = renderHook(() =>
      useCatsPendingApprovals({ kind: 'cat', catId: 'cat-alpha' })
    )
    await waitFor(() => expect(ids(result.current.pendingApprovals)).toEqual(['A', 'B']))

    let outcome: { status: string } | undefined
    await act(async () => {
      outcome = await result.current.handleCancel('A')
    })
    expect(outcome).toEqual({ status: 'cancelled' })
    expect(mockApprovalApi.cancel).toHaveBeenCalledWith('A')
    expect(ids(result.current.pendingApprovals)).toEqual(['B'])
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(2)
    expect(result.current.cancellingApprovalIds).toEqual([])
    expect(result.current.isApprovalBusy('A')).toBe(false)
  })

  it('group scope exposes handleCancel through the shared no-arg pending API', async () => {
    mockApprovalApi.listPending
      .mockResolvedValueOnce([pendingApproval('G', 'cat-alpha')])
      .mockResolvedValueOnce([])
    mockApprovalApi.cancel.mockResolvedValueOnce({ ok: true, status: 'cancelled' })

    const { result } = renderHook(() =>
      useCatsPendingApprovals({ kind: 'group', memberIds: ['cat-alpha'] })
    )
    await waitFor(() => expect(ids(result.current.pendingApprovals)).toEqual(['G']))

    let outcome: { status: string } | undefined
    await act(async () => {
      outcome = await result.current.handleCancel('G')
    })
    expect(outcome).toEqual({ status: 'cancelled' })
    expect(mockApprovalApi.cancel).toHaveBeenCalledWith('G')
    expect(mockApprovalApi.listPending.mock.calls[0]).toEqual([])
    expect(ids(result.current.pendingApprovals)).toEqual([])
  })

  it('cancel maps unavailable/terminal/error results without mutating on unavailable or reject', async () => {
    const a1 = pendingApproval('A')
    const stale = pendingApproval('S')
    mockApprovalApi.listPending
      .mockResolvedValueOnce([a1])
      .mockResolvedValueOnce([])
    mockApprovalApi.isAvailable.mockReturnValueOnce(false)
    mockApprovalApi.cancel.mockResolvedValueOnce({ ok: false, status: 'approved' })

    const { result } = renderHook(() =>
      useCatsPendingApprovals({ kind: 'cat', catId: 'cat-alpha' })
    )
    await waitFor(() => expect(ids(result.current.pendingApprovals)).toEqual(['A']))

    let unavailable: { status: string } | undefined
    await act(async () => {
      unavailable = await result.current.handleCancel('A')
    })
    expect(unavailable).toEqual({ status: 'unavailable' })
    expect(mockApprovalApi.cancel).not.toHaveBeenCalled()
    expect(ids(result.current.pendingApprovals)).toEqual(['A'])

    let terminal: { status: string; approvalStatus?: string } | undefined
    await act(async () => {
      terminal = await result.current.handleCancel('A')
    })
    expect(terminal).toEqual({ status: 'terminal', approvalStatus: 'approved' })
    expect(mockApprovalApi.cancel).toHaveBeenCalledWith('A')
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(2)
    expect(result.current.pendingApprovals).toEqual([])

    // Bridge-unavailable token and thrown reject both map to error/unavailable without a card fold.
    mockApprovalApi.listPending.mockResolvedValueOnce([stale])
    const rejectedError = new Error('ipc failed')
    mockApprovalApi.cancel.mockRejectedValueOnce(rejectedError)
    // Reset by mounting a fresh hook so initial listPending + lock state are clean.
    const fresh = renderHook(() =>
      useCatsPendingApprovals({ kind: 'cat', catId: 'cat-alpha' })
    )
    await waitFor(() => expect(ids(fresh.result.current.pendingApprovals)).toEqual(['S']))

    let rejected: { status: string; error?: unknown } | undefined
    await act(async () => {
      rejected = await fresh.result.current.handleCancel('S')
    })
    expect(rejected).toEqual({ status: 'error', error: rejectedError })
    expect(ids(fresh.result.current.pendingApprovals)).toEqual(['S'])

    mockApprovalApi.cancel.mockResolvedValueOnce({
      ok: false,
      error: 'approval_bridge_unavailable',
    })
    let bridgeUnavailable: { status: string } | undefined
    await act(async () => {
      bridgeUnavailable = await fresh.result.current.handleCancel('S')
    })
    expect(bridgeUnavailable).toEqual({ status: 'unavailable' })
    expect(ids(fresh.result.current.pendingApprovals)).toEqual(['S'])
  })

  it('reloads on onUpdated, ignores stale reloads by sequence, and stops reacting after unmount', async () => {
    let callback: ((payload: { pending?: CatsPendingApproval[] }) => void) | null = null
    const off = vi.fn()
    mockApprovalApi.onUpdated.mockImplementation((fn: typeof callback) => {
      callback = fn
      return off
    })
    mockApprovalApi.listPending.mockResolvedValueOnce([])

    const { result, unmount } = renderHook(() =>
      useCatsPendingApprovals({ kind: 'cat', catId: 'cat-alpha' })
    )
    await waitFor(() => expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(result.current.loading).toBe(false))

    const firstReload = deferred<CatsPendingApproval[]>()
    const secondReload = deferred<CatsPendingApproval[]>()
    mockApprovalApi.listPending
      .mockReturnValueOnce(firstReload.promise)
      .mockReturnValueOnce(secondReload.promise)

    act(() => {
      callback?.({ pending: [] })
    })
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(2)
    act(() => {
      callback?.({ pending: [] })
    })
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(3)

    await act(async () => {
      secondReload.resolve([pendingApproval('B')])
      await secondReload.promise
    })
    expect(ids(result.current.pendingApprovals)).toEqual(['B'])

    await act(async () => {
      firstReload.resolve([pendingApproval('A')])
      await firstReload.promise
    })
    expect(ids(result.current.pendingApprovals)).toEqual(['B'])

    unmount()
    expect(off).toHaveBeenCalledTimes(1)
    const callsAfterUnmount = mockApprovalApi.listPending.mock.calls.length
    act(() => {
      callback?.({ pending: [] })
    })
    expect(mockApprovalApi.listPending.mock.calls.length).toBe(callsAfterUnmount)
  })
})