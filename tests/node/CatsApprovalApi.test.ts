import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  catsApprovalApi,
  type CatsApprovalDecideInput,
} from '../../src/renderer/src/services/catsApi'

describe('catsApprovalApi (B-06A bridge facade)', () => {
  const g = globalThis as unknown as { window?: unknown }
  let hadWindow = false
  let savedWindow: unknown

  beforeEach(() => {
    hadWindow = 'window' in g
    savedWindow = g.window
  })

  afterEach(() => {
    if (hadWindow) g.window = savedWindow
    else delete g.window
  })

  it('returns safe fallbacks when the electronAPI.catsApproval bridge is absent (top-level window.catsApproval is ignored)', async () => {
    const topLevelListHistory = vi.fn(async () => [])
    const topLevelCancel = vi.fn(async () => ({ ok: true }))
    g.window = {
      catsApproval: { listHistory: topLevelListHistory, cancel: topLevelCancel },
      electronAPI: {},
    }

    expect(catsApprovalApi.isAvailable()).toBe(false)
    await expect(catsApprovalApi.listPending('cat-1')).resolves.toEqual([])
    await expect(catsApprovalApi.listHistory('cat-1')).resolves.toEqual([])
    await expect(
      catsApprovalApi.decide({ approval_id: 'appr-1', decision: 'approve' })
    ).resolves.toBeNull()
    await expect(catsApprovalApi.cancel('appr-1')).resolves.toEqual({
      ok: false,
      error: 'approval_bridge_unavailable',
    })

    const onUpdated = vi.fn()
    const unsubscribe = catsApprovalApi.onUpdated(onUpdated)
    expect(typeof unsubscribe).toBe('function')
    expect(() => unsubscribe()).not.toThrow()
    expect(onUpdated).not.toHaveBeenCalled()

    expect(topLevelListHistory).not.toHaveBeenCalled()
    expect(topLevelCancel).not.toHaveBeenCalled()
  })

  it('returns safe fallbacks when window is unavailable', async () => {
    delete g.window

    expect(catsApprovalApi.isAvailable()).toBe(false)
    await expect(catsApprovalApi.listHistory('cat-1')).resolves.toEqual([])
    await expect(catsApprovalApi.cancel('appr-1')).resolves.toEqual({
      ok: false,
      error: 'approval_bridge_unavailable',
    })
  })

  it('tolerates an older preload bridge that lacks listHistory/cancel methods', async () => {
    g.window = { electronAPI: { catsApproval: {} } }

    expect(catsApprovalApi.isAvailable()).toBe(true)
    await expect(catsApprovalApi.listHistory('cat-old')).resolves.toEqual([])
    await expect(catsApprovalApi.cancel('appr-old')).resolves.toEqual({
      ok: false,
      error: 'approval_bridge_unavailable',
    })
  })

  it('forwards arguments and return values for listHistory/cancel (and keeps existing decide behavior)', async () => {
    const historyItem = {
      approval_id: 'appr-1',
      run_id: 'run-1',
      cat_id: 'cat-1',
      tool_call_id: 'tc-1',
      tool_name: 'write_file',
      normalized_args_hash: 'hash-1',
      workspace_path: '/tmp/ws',
      permission_mode: 'controlled',
      args_preview: '{}',
      created_at: 1766000000000,
      expires_at: 1766000300000,
      status: 'cancelled',
      cancel_reason: 'user',
    }
    const cancelResult = {
      ok: true,
      status: 'cancelled',
      cancel_reason: 'user',
      resolved_by: 'user',
    }
    const pendingItem = {
      ...historyItem,
      approval_id: 'appr-2',
      status: 'pending',
    }
    const decideInput: CatsApprovalDecideInput = {
      approval_id: 'appr-2',
      decision: 'approve',
    }
    const listHistory = vi.fn(async (catId?: string) => [
      { ...historyItem, ...(catId ? { cat_id: catId } : {}) },
    ])
    const cancel = vi.fn(async (_approvalId: string) => cancelResult)
    const decide = vi.fn(async (_input: CatsApprovalDecideInput) => pendingItem)
    g.window = {
      electronAPI: {
        catsApproval: {
          listHistory,
          cancel,
          decide,
        },
      },
    }

    await expect(catsApprovalApi.listHistory('cat-9')).resolves.toEqual([
      { ...historyItem, cat_id: 'cat-9' },
    ])
    expect(listHistory).toHaveBeenCalledTimes(1)
    expect(listHistory).toHaveBeenLastCalledWith('cat-9')

    await expect(catsApprovalApi.listHistory()).resolves.toEqual([historyItem])
    expect(listHistory).toHaveBeenCalledTimes(2)
    expect(listHistory).toHaveBeenLastCalledWith(undefined)

    await expect(catsApprovalApi.cancel('appr-1')).resolves.toBe(cancelResult)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith('appr-1')

    await expect(catsApprovalApi.decide(decideInput)).resolves.toBe(pendingItem)
    expect(decide).toHaveBeenCalledTimes(1)
    expect(decide).toHaveBeenCalledWith(decideInput)
  })

  it('propagates bridge rejections for listHistory/cancel consistently with decide', async () => {
    const decideInput: CatsApprovalDecideInput = {
      approval_id: 'appr-err',
      decision: 'reject',
    }
    g.window = {
      electronAPI: {
        catsApproval: {
          listHistory: vi.fn(async () => {
            throw new Error('list-history ipc failed')
          }),
          cancel: vi.fn(async () => {
            throw new Error('cancel ipc failed')
          }),
          decide: vi.fn(async () => {
            throw new Error('decide ipc failed')
          }),
        },
      },
    }

    await expect(catsApprovalApi.listHistory('cat-err')).rejects.toThrow('list-history ipc failed')
    await expect(catsApprovalApi.cancel('appr-err')).rejects.toThrow('cancel ipc failed')
    await expect(catsApprovalApi.decide(decideInput)).rejects.toThrow('decide ipc failed')
  })
})