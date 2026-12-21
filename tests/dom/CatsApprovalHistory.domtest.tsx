// @vitest-environment happy-dom
/**
 * C2 (B4b) + F2: CatsApprovalHistory read-only history component.
 * - Shows non-pending history entries (expired timeout/interrupted, rejected, cancelled, consumed, approved-undelivered)
 *   with tool name, short cat/run ids, time and reason.
 * - Legacy rejected + resolved_by='cancel_run' is presented as 已取消（运行时取消） without rewriting storage.
 * - Empty list renders nothing (no placeholder); no IPC / failing IPC does not crash.
 * - Supports manual refresh and refreshes on bridge onUpdated events (unsubscribes on unmount).
 * - Read-only: no approve/reject/allow/skip/cancel controls, never calls decide.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  CatsApprovalHistory,
  presentApprovalHistoryItem,
} from '../../src/renderer/src/components/cats/CatsApprovalHistory'
import { catsApprovalApi } from '../../src/renderer/src/services/catsApi'
import type {
  CatsApprovalHistoryItem,
  CatsApprovalUpdatedEvent,
} from '../../src/shared/catsApproval'

interface ApprovalBridgeLike {
  listHistory?: (catId?: string) => Promise<CatsApprovalHistoryItem[]>
  listPending?: (catId?: string) => Promise<unknown[]>
  decide?: (input: unknown) => Promise<unknown>
  cancel?: (approvalId: string) => Promise<unknown>
  onUpdated?: (callback: (payload: CatsApprovalUpdatedEvent) => void) => () => void
}

const w = window as unknown as {
  catsApproval?: ApprovalBridgeLike
  electronAPI?: { catsApproval?: ApprovalBridgeLike }
}

const BASE_TIME = Date.UTC(2026, 11, 20, 10, 0, 0)

function makeItem(
  overrides: Partial<CatsApprovalHistoryItem> & { approval_id: string }
): CatsApprovalHistoryItem {
  return {
    run_id: 'run-1234567890abcdef',
    cat_id: 'cat-abcdef1234567890',
    tool_call_id: `tc-${overrides.approval_id}`,
    tool_name: 'write_file',
    normalized_args_hash: 'hash-1',
    workspace_path: 'D:\\Temp\\workspace',
    permission_mode: 'controlled',
    args_preview: 'path=a.txt (1 bytes)',
    created_at: BASE_TIME,
    expires_at: BASE_TIME + 120_000,
    status: 'expired',
    ...overrides,
  }
}

function visibleRowIds(): string[] {
  return screen
    .getAllByTestId(/^cats-approval-history-item-/)
    .map(node => node.getAttribute('data-testid') ?? '')
}

describe('CatsApprovalHistory (read-only approval/ask history)', () => {
  beforeEach(() => {
    cleanup()
    delete w.catsApproval
    delete w.electronAPI
  })

  afterEach(() => {
    cleanup()
    delete w.catsApproval
    delete w.electronAPI
    vi.restoreAllMocks()
  })

  it('renders expired(timeout/interrupted), rejected, consumed and approved-undelivered entries with reasons, sorted newest first, and hides pending', async () => {
    const decideSpy = vi.fn()
    const listHistory = vi.fn(async () => [
      // 故意乱序返回，组件应自行按 created_at 倒序展示。
      makeItem({
        approval_id: 'h-approved',
        tool_name: 'write_file',
        status: 'approved',
        created_at: BASE_TIME + 1_000,
        resolved_at: BASE_TIME + 1_500,
        resolved_by: 'user',
      }),
      makeItem({
        approval_id: 'h-timeout',
        tool_name: 'delete_file',
        status: 'expired',
        expired_reason: 'timeout',
        resolved_by: 'timeout',
        created_at: BASE_TIME + 4_000,
        resolved_at: BASE_TIME + 124_000,
      }),
      makeItem({
        approval_id: 'h-interrupted',
        tool_name: 'AskUserQuestion',
        run_id: 'run-deadbeefcafebabe',
        cat_id: 'cat-1111222233334444',
        status: 'expired',
        expired_reason: 'interrupted',
        resolved_by: 'restart',
        created_at: BASE_TIME + 5_000,
        resolved_at: BASE_TIME - 1_000,
      }),
      makeItem({
        approval_id: 'h-consumed',
        tool_name: 'edit_file',
        status: 'consumed',
        created_at: BASE_TIME + 2_000,
        resolved_at: BASE_TIME + 2_500,
        consumed_at: BASE_TIME + 3_000,
      }),
      makeItem({
        approval_id: 'h-rejected',
        tool_name: 'write_file',
        status: 'rejected',
        resolved_by: 'cancel_run',
        created_at: BASE_TIME + 3_000,
        resolved_at: BASE_TIME + 3_500,
      }),
      makeItem({
        approval_id: 'h-pending',
        status: 'pending',
        created_at: BASE_TIME + 6_000,
      }),
    ])
    w.electronAPI = { catsApproval: { listHistory, decide: decideSpy } }

    render(<CatsApprovalHistory catId="cat-1111222233334444" />)

    const section = await screen.findByTestId('cats-approval-history')
    expect(listHistory).toHaveBeenCalledTimes(1)
    expect(listHistory).toHaveBeenCalledWith('cat-1111222233334444')
    expect(section.textContent).toContain('最近 5 条')
    expect(screen.queryByTestId('cats-approval-history-item-h-pending')).toBeNull()

    // 按 created_at 倒序。
    expect(visibleRowIds()).toEqual([
      'cats-approval-history-item-h-interrupted',
      'cats-approval-history-item-h-timeout',
      'cats-approval-history-item-h-rejected',
      'cats-approval-history-item-h-consumed',
      'cats-approval-history-item-h-approved',
    ])

    const interrupted = screen.getByTestId('cats-approval-history-item-h-interrupted')
    expect(interrupted.getAttribute('data-status')).toBe('expired')
    expect(interrupted.getAttribute('data-expired-reason')).toBe('interrupted')
    expect(interrupted.getAttribute('data-resolved-by')).toBe('restart')
    expect(interrupted.textContent).toContain('上次未决已过期 (interrupted)')
    expect(interrupted.textContent).toContain('AskUserQuestion')
    expect(interrupted.textContent).toContain('cat:cat-1111…')
    expect(interrupted.textContent).toContain('run:run-dead…')
    expect(interrupted.textContent).toContain('2026-12-20 09:59:59')
    expect(interrupted.textContent).toContain('未自动放行')

    const timeout = screen.getByTestId('cats-approval-history-item-h-timeout')
    expect(timeout.getAttribute('data-expired-reason')).toBe('timeout')
    expect(timeout.textContent).toContain('审批超时已过期 (timeout)')
    expect(timeout.textContent).toContain('delete_file')
    expect(timeout.textContent).toContain('超过审批时限未处理')

    const rejected = screen.getByTestId('cats-approval-history-item-h-rejected')
    expect(rejected.getAttribute('data-status')).toBe('rejected')
    expect(rejected.textContent).toContain('已取消（运行时取消）')
    expect(rejected.textContent).not.toContain('已拒绝 (rejected)')
    expect(rejected.textContent).toContain('所属运行已取消')

    const consumed = screen.getByTestId('cats-approval-history-item-h-consumed')
    expect(consumed.textContent).toContain('已投递 (consumed)')
    expect(consumed.textContent).toContain('edit_file')
    expect(consumed.textContent).toContain('工具调用已拿到结果')

    const approved = screen.getByTestId('cats-approval-history-item-h-approved')
    expect(approved.textContent).toContain('已通过 · 待投递 (approved)')

    // 只读：唯一按钮是“刷新”，没有任何决策入口，也从未调用 decide。
    const buttons = screen.getAllByRole('button')
    expect(buttons.map(b => b.textContent)).toEqual(['刷新'])
    expect(buttons[0].getAttribute('data-testid')).toBe('cats-approval-history-refresh')
    expect(decideSpy).not.toHaveBeenCalled()
  })

  it('renders nothing for an empty list or pending-only list (no placeholder)', async () => {
    const listHistory = vi.fn(async () => [])
    w.electronAPI = { catsApproval: { listHistory } }
    const { container, unmount } = render(<CatsApprovalHistory catId="cat-empty" />)
    await waitFor(() => expect(listHistory).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('cats-approval-history')).toBeNull()
    expect(container.innerHTML).toBe('')
    unmount()

    const pendingOnly = vi.fn(async () => [
      makeItem({ approval_id: 'h-pending-only', status: 'pending' }),
    ])
    w.electronAPI = { catsApproval: { listHistory: pendingOnly } }
    const second = render(<CatsApprovalHistory />)
    await waitFor(() => expect(pendingOnly).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('cats-approval-history')).toBeNull()
    expect(second.container.innerHTML).toBe('')
  })

  it('re-fetches history when the refresh button is clicked', async () => {
    const older = makeItem({
      approval_id: 'h-old',
      status: 'expired',
      expired_reason: 'timeout',
      created_at: BASE_TIME + 1_000,
    })
    const newer = makeItem({
      approval_id: 'h-new',
      tool_name: 'AskUserQuestion',
      status: 'expired',
      expired_reason: 'interrupted',
      created_at: BASE_TIME + 9_000,
    })
    const listHistory = vi
      .fn<ApprovalBridgeLike['listHistory']>()
      .mockResolvedValueOnce([older])
      .mockResolvedValueOnce([older, newer])
    w.electronAPI = { catsApproval: { listHistory } }

    render(<CatsApprovalHistory catId="cat-refresh" />)
    await screen.findByTestId('cats-approval-history-item-h-old')
    expect(screen.queryByTestId('cats-approval-history-item-h-new')).toBeNull()
    expect(listHistory).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('cats-approval-history-refresh'))

    await screen.findByTestId('cats-approval-history-item-h-new')
    expect(listHistory).toHaveBeenCalledTimes(2)
    expect(listHistory).toHaveBeenLastCalledWith('cat-refresh')
    expect(visibleRowIds()).toEqual([
      'cats-approval-history-item-h-new',
      'cats-approval-history-item-h-old',
    ])
  })

  it('reloads on bridge onUpdated events and unsubscribes on unmount', async () => {
    let emitUpdate: ((payload: CatsApprovalUpdatedEvent) => void) | undefined
    const unsubscribe = vi.fn()
    const first = makeItem({
      approval_id: 'h-first',
      status: 'rejected',
      resolved_by: 'user',
      created_at: BASE_TIME + 1_000,
    })
    const second = makeItem({
      approval_id: 'h-second',
      status: 'expired',
      expired_reason: 'interrupted',
      resolved_by: 'restart',
      created_at: BASE_TIME + 2_000,
    })
    const listHistory = vi
      .fn<ApprovalBridgeLike['listHistory']>()
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([first, second])
    const onUpdated = vi.fn((cb: (payload: CatsApprovalUpdatedEvent) => void) => {
      emitUpdate = cb
      return unsubscribe
    })
    w.electronAPI = { catsApproval: { listHistory, onUpdated } }

    const { unmount } = render(<CatsApprovalHistory catId="cat-live" />)
    await screen.findByTestId('cats-approval-history-item-h-first')
    expect(onUpdated).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('cats-approval-history-item-h-second')).toBeNull()

    act(() => {
      emitUpdate?.({
        pending: [],
        updated: { ...second, status: 'expired', expired_reason: 'interrupted' },
      })
    })

    await screen.findByTestId('cats-approval-history-item-h-second')
    expect(listHistory).toHaveBeenCalledTimes(2)

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('uses window.electronAPI.catsApproval exclusively and degrades silently without IPC or when IPC fails', async () => {
    // 无 electronAPI 桥：即使顶层存在 window.catsApproval 也不读取，不崩、不占位。
    const topLevelOnly = vi.fn(async () => [])
    w.catsApproval = { listHistory: topLevelOnly }
    const bare = render(<CatsApprovalHistory catId="cat-none" />)
    await waitFor(() => expect(catsApprovalApi.isAvailable()).toBe(false))
    expect(topLevelOnly).not.toHaveBeenCalled()
    expect(bare.container.innerHTML).toBe('')
    bare.unmount()
    delete w.catsApproval

    // 旧 preload 缺少 listHistory：不崩、不占位。
    w.electronAPI = { catsApproval: {} }
    const missingMethod = render(<CatsApprovalHistory catId="cat-old" />)
    await waitFor(() => expect(screen.queryByTestId('cats-approval-history')).toBeNull())
    expect(missingMethod.container.innerHTML).toBe('')
    missingMethod.unmount()

    // 真实 preload 位置：window.electronAPI.catsApproval；顶层同名属性不被优先读取。
    const item = makeItem({
      approval_id: 'h-electron',
      status: 'expired',
      expired_reason: 'interrupted',
      resolved_by: 'restart',
    })
    const listHistory = vi.fn(async () => [item])
    const topLevelDecoy = vi.fn(async () => [item])
    w.catsApproval = { listHistory: topLevelDecoy }
    w.electronAPI = { catsApproval: { listHistory } }
    render(<CatsApprovalHistory catId="cat-electron" />)
    const row = await screen.findByTestId('cats-approval-history-item-h-electron')
    expect(row.textContent).toContain('上次未决已过期 (interrupted)')
    expect(listHistory).toHaveBeenCalledWith('cat-electron')
    expect(topLevelDecoy).not.toHaveBeenCalled()
    cleanup()

    // IPC 抛错：静默降级为空，不崩溃。
    const failing = vi.fn(async () => {
      throw new Error('ipc unavailable')
    })
    w.catsApproval = undefined
    w.electronAPI = { catsApproval: { listHistory: failing } }
    const failed = render(<CatsApprovalHistory catId="cat-fail" />)
    await waitFor(() => expect(failing).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('cats-approval-history')).toBeNull()
    expect(failed.container.innerHTML).toBe('')
  })

  it('renders cancelled entries with readable reason labels and keeps the history strictly read-only', async () => {
    const decideSpy = vi.fn()
    const cancelSpy = vi.fn()
    const listHistory = vi.fn(async () => [
      makeItem({
        approval_id: 'h-cancel-user',
        status: 'cancelled',
        resolved_by: 'user',
        cancel_reason: 'user',
        created_at: BASE_TIME + 5_000,
        resolved_at: BASE_TIME + 5_100,
      }),
      makeItem({
        approval_id: 'h-cancel-run',
        status: 'cancelled',
        resolved_by: 'cancel_run',
        cancel_reason: 'run_cancelled',
        created_at: BASE_TIME + 4_000,
        resolved_at: BASE_TIME + 4_100,
      }),
      makeItem({
        approval_id: 'h-cancel-shutdown',
        status: 'cancelled',
        resolved_by: 'shutdown',
        cancel_reason: 'shutdown',
        created_at: BASE_TIME + 3_000,
        resolved_at: BASE_TIME + 3_100,
      }),
      makeItem({
        approval_id: 'h-cancel-interrupted',
        status: 'cancelled',
        resolved_by: 'user',
        cancel_reason: 'interrupted',
        created_at: BASE_TIME + 2_000,
        resolved_at: BASE_TIME + 2_100,
      }),
      makeItem({
        approval_id: 'h-legacy-cancel-run',
        status: 'rejected',
        resolved_by: 'cancel_run',
        created_at: BASE_TIME + 1_000,
        resolved_at: BASE_TIME + 1_100,
      }),
    ])
    w.electronAPI = { catsApproval: { listHistory, decide: decideSpy, cancel: cancelSpy } }

    render(<CatsApprovalHistory catId="cat-cancelled" />)
    const section = await screen.findByTestId('cats-approval-history')
    expect(section.textContent).toContain('最近 5 条')

    const user = screen.getByTestId('cats-approval-history-item-h-cancel-user')
    expect(user.getAttribute('data-status')).toBe('cancelled')
    expect(user.getAttribute('data-cancel-reason')).toBe('user')
    expect(user.textContent).toContain('已取消 (cancelled)')
    expect(user.textContent).toContain('用户主动取消')

    const run = screen.getByTestId('cats-approval-history-item-h-cancel-run')
    expect(run.getAttribute('data-cancel-reason')).toBe('run_cancelled')
    expect(run.textContent).toContain('已取消（运行时取消）')
    expect(run.textContent).toContain('所属运行已取消')

    const shutdown = screen.getByTestId('cats-approval-history-item-h-cancel-shutdown')
    expect(shutdown.textContent).toContain('应用关闭时取消')

    const interrupted = screen.getByTestId('cats-approval-history-item-h-cancel-interrupted')
    expect(interrupted.textContent).toContain('进程中断时取消')

    const legacy = screen.getByTestId('cats-approval-history-item-h-legacy-cancel-run')
    expect(legacy.getAttribute('data-status')).toBe('rejected')
    expect(legacy.textContent).toContain('已取消（运行时取消）')
    expect(legacy.textContent).toContain('所属运行已取消')

    // 只读历史仍只有刷新按钮，没有取消/通过/拒绝等写入口。
    const buttons = screen.getAllByRole('button')
    expect(buttons.map(b => b.textContent)).toEqual(['刷新'])
    expect(buttons[0].getAttribute('data-testid')).toBe('cats-approval-history-refresh')
    expect(decideSpy).not.toHaveBeenCalled()
    expect(cancelSpy).not.toHaveBeenCalled()
  })

  it('presentApprovalHistoryItem labels every status and never treats pending as history', () => {
    expect(
      presentApprovalHistoryItem(
        makeItem({ approval_id: 'p1', status: 'expired', expired_reason: 'interrupted' })
      ).label
    ).toContain('上次未决已过期')
    expect(
      presentApprovalHistoryItem(
        makeItem({ approval_id: 'p2', status: 'expired', expired_reason: 'timeout' })
      ).label
    ).toContain('(timeout)')
    expect(
      presentApprovalHistoryItem(makeItem({ approval_id: 'p3', status: 'expired' })).label
    ).toContain('(expired)')
    expect(
      presentApprovalHistoryItem(
        makeItem({ approval_id: 'p4', status: 'rejected', resolved_by: 'user' })
      ).label
    ).toContain('(rejected)')
    expect(
      presentApprovalHistoryItem(makeItem({ approval_id: 'p5', status: 'consumed' })).label
    ).toContain('(consumed)')
    expect(
      presentApprovalHistoryItem(makeItem({ approval_id: 'p6', status: 'approved' })).label
    ).toContain('(approved)')
    expect(
      presentApprovalHistoryItem(
        makeItem({
          approval_id: 'p7',
          status: 'cancelled',
          resolved_by: 'user',
          cancel_reason: 'user',
        })
      )
    ).toEqual({ label: '已取消 (cancelled)', reason: '原因：用户主动取消' })
    expect(
      presentApprovalHistoryItem(
        makeItem({
          approval_id: 'p8',
          status: 'cancelled',
          resolved_by: 'cancel_run',
          cancel_reason: 'run_cancelled',
        })
      ).label
    ).toBe('已取消（运行时取消）')
    expect(
      presentApprovalHistoryItem(
        makeItem({ approval_id: 'p9', status: 'rejected', resolved_by: 'cancel_run' })
      ).label
    ).toBe('已取消（运行时取消）')
    expect(
      presentApprovalHistoryItem(
        makeItem({
          approval_id: 'p10',
          status: 'cancelled',
          resolved_by: 'shutdown',
          cancel_reason: 'shutdown',
        })
      ).reason
    ).toContain('应用关闭')
    expect(
      presentApprovalHistoryItem(
        makeItem({
          approval_id: 'p11',
          status: 'cancelled',
          resolved_by: 'user',
          cancel_reason: 'interrupted',
        })
      ).reason
    ).toContain('进程中断')
  })
})