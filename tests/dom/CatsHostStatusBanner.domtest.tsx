// @vitest-environment happy-dom
/**
 * Wave 6A B-PRELOAD-UI: CatsHostStatusBanner + typed host / tidy / memory wrappers.
 *
 * Covers:
 * - ready / read-only / disconnected (rejected getStatus and missing bridge) banner states
 * - host status push updates through onStatusChanged
 * - unsubscribe on unmount and ignoring late responses after unmount
 * - catsTidyApi / catsMemoryApi / catsHostApi envelope handling: ok -> data,
 *   ok:false -> CatsApiError preserving code/status/message (no re-concatenation)
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup, act } from '@testing-library/react'
import { I18nProvider } from '../../src/renderer/src/i18n'
import { CatsHostStatusBanner } from '../../src/renderer/src/components/cats/CatsHostStatusBanner'
import {
  catsHostApi,
  catsMemoryApi,
  catsTidyApi,
  CatsApiError,
} from '../../src/renderer/src/services/catsApi'

type StatusPayload = { readOnly: boolean; schemaVersion: number | null }

function setElectronCats(cats: unknown): void {
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = { cats }
}

function installCatsBridge(overrides: Record<string, unknown> = {}) {
  const cats = {
    tidy: {
      get: vi.fn(),
      runs: vi.fn(),
      now: vi.fn(),
      undo: vi.fn(),
      ...(overrides.tidy as Record<string, unknown> | undefined),
    },
    memory: {
      history: vi.fn(),
      undo: vi.fn(),
      ...(overrides.memory as Record<string, unknown> | undefined),
    },
    host: {
      getStatus: vi.fn(async (): Promise<StatusPayload> => ({ readOnly: false, schemaVersion: 3 })),
      onStatusChanged: vi.fn(() => vi.fn()),
      ...(overrides.host as Record<string, unknown> | undefined),
    },
    setCatPermissionMode: vi.fn(),
    ...(overrides.cats as Record<string, unknown> | undefined),
  }
  setElectronCats(cats)
  return cats
}

function renderBanner() {
  return render(
    <I18nProvider>
      <CatsHostStatusBanner />
    </I18nProvider>
  )
}

beforeEach(() => {
  localStorage.setItem('nexus_language', 'zh')
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
})

afterEach(() => {
  cleanup()
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  vi.restoreAllMocks()
})

describe('CatsHostStatusBanner (Wave 6A B-PRELOAD-UI)', () => {
  it('shows ready state from getStatus and subscribes to status changes', async () => {
    const unsubscribe = vi.fn()
    const host = {
      getStatus: vi.fn(async (): Promise<StatusPayload> => ({ readOnly: false, schemaVersion: 3 })),
      onStatusChanged: vi.fn(() => unsubscribe),
    }
    setElectronCats({ host })

    const view = renderBanner()
    await waitFor(() => {
      expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe('ready')
    })

    const banner = screen.getByTestId('cats-host-status-banner')
    expect(banner.getAttribute('data-readonly')).toBe('false')
    expect(banner.getAttribute('role')).toBe('status')
    expect(banner.textContent).toContain('Cats Host 运行正常')
    expect(screen.getByTestId('cats-host-status-schema').textContent).toBe('Schema v3')
    expect(host.getStatus).toHaveBeenCalledTimes(1)
    expect(host.onStatusChanged).toHaveBeenCalledTimes(1)
    expect(typeof host.onStatusChanged.mock.calls[0][0]).toBe('function')

    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('renders a prominent read-only alert when the host reports readOnly', async () => {
    setElectronCats({
      host: {
        getStatus: vi.fn(async (): Promise<StatusPayload> => ({ readOnly: true, schemaVersion: 7 })),
        onStatusChanged: vi.fn(() => vi.fn()),
      },
    })

    renderBanner()
    await waitFor(() => {
      expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe(
        'read-only'
      )
    })

    const banner = screen.getByTestId('cats-host-status-banner')
    expect(banner.getAttribute('data-readonly')).toBe('true')
    expect(banner.getAttribute('role')).toBe('alert')
    expect(banner.getAttribute('aria-live')).toBe('assertive')
    expect(banner.textContent).toContain('只读模式')
    expect(screen.getByTestId('cats-host-status-schema').textContent).toBe('Schema v7')
  })

  it('follows onStatusChanged pushes from ready to read-only and back', async () => {
    let push: ((payload: StatusPayload) => void) | null = null
    setElectronCats({
      host: {
        getStatus: vi.fn(async (): Promise<StatusPayload> => ({ readOnly: false, schemaVersion: 1 })),
        onStatusChanged: vi.fn((cb: (payload: StatusPayload) => void) => {
          push = cb
          return vi.fn()
        }),
      },
    })

    renderBanner()
    await waitFor(() => {
      expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe('ready')
    })
    expect(push).not.toBeNull()

    act(() => {
      push?.({ readOnly: true, schemaVersion: 2 })
    })
    expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe('read-only')
    expect(screen.getByTestId('cats-host-status-schema').textContent).toBe('Schema v2')

    act(() => {
      push?.({ readOnly: false, schemaVersion: 3 })
    })
    expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe('ready')
    expect(screen.getByTestId('cats-host-status-schema').textContent).toBe('Schema v3')
  })

  it('keeps a newer status push even when the initial getStatus resolves later with an older snapshot', async () => {
    let push: ((payload: StatusPayload) => void) | null = null
    let resolveStatus: ((payload: StatusPayload) => void) | null = null
    setElectronCats({
      host: {
        getStatus: vi.fn(
          () =>
            new Promise<StatusPayload>(resolve => {
              resolveStatus = resolve
            })
        ),
        onStatusChanged: vi.fn((cb: (payload: StatusPayload) => void) => {
          push = cb
          return vi.fn()
        }),
      },
    })

    renderBanner()
    await waitFor(() => {
      expect(push).not.toBeNull()
      expect(resolveStatus).not.toBeNull()
    })

    act(() => {
      push?.({ readOnly: true, schemaVersion: 5 })
    })
    expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe('read-only')

    await act(async () => {
      resolveStatus?.({ readOnly: false, schemaVersion: 4 })
      await Promise.resolve()
    })
    expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe('read-only')
    expect(screen.getByTestId('cats-host-status-schema').textContent).toBe('Schema v5')
  })

  it('fails closed to disconnected when getStatus rejects', async () => {
    setElectronCats({
      host: {
        getStatus: vi.fn(async () => {
          throw new Error('cats-host:status unavailable')
        }),
        onStatusChanged: vi.fn(() => vi.fn()),
      },
    })

    renderBanner()
    await waitFor(() => {
      expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe(
        'disconnected'
      )
    })

    const banner = screen.getByTestId('cats-host-status-banner')
    expect(banner.getAttribute('data-readonly')).toBe('false')
    expect(banner.getAttribute('role')).toBe('status')
    expect(banner.textContent).toContain('无法连接 Cats Host')
    expect(screen.queryByTestId('cats-host-status-schema')).toBeNull()
  })

  it('shows disconnected when the preload host bridge is missing', async () => {
    renderBanner()
    await waitFor(() => {
      expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe(
        'disconnected'
      )
    })
    expect(screen.getByTestId('cats-host-status-banner').textContent).toContain('无法连接 Cats Host')
  })

  it('unsubscribes on unmount and ignores late getStatus resolution', async () => {
    let resolveStatus: ((payload: StatusPayload) => void) | null = null
    const unsubscribe = vi.fn()
    setElectronCats({
      host: {
        getStatus: vi.fn(
          () =>
            new Promise<StatusPayload>(resolve => {
              resolveStatus = resolve
            })
        ),
        onStatusChanged: vi.fn(() => unsubscribe),
      },
    })

    const view = renderBanner()
    await waitFor(() => {
      expect(resolveStatus).not.toBeNull()
    })
    expect(screen.getByTestId('cats-host-status-banner').getAttribute('data-state')).toBe('loading')

    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveStatus?.({ readOnly: true, schemaVersion: 9 })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('cats-host-status-banner')).toBeNull()
  })
})

describe('catsTidyApi / catsMemoryApi / catsHostApi wrappers (Wave 6A B-PRELOAD-UI)', () => {
  it('unwraps successful passthrough envelopes into data', async () => {
    const tidyResult = { ok: true, applied: true, status: 'applied', run_id: 'run-1', writes: [] }
    const runsResponse = { ok: true, cat_id: 'cat-1', runs: [{ run_id: 'run-1' }], count: 1 }
    const historyResponse = { cat_id: 'cat-1', items: [{ row_id: 'memory/facts.md@2' }], count: 1 }
    const undoResponse = { ok: true, row_id: 'memory/facts.md@2', restored_version: 1 }
    const cats = installCatsBridge({
      tidy: {
        get: vi.fn(async () => ({ ok: true, status: 200, data: runsResponse })),
        now: vi.fn(async () => ({ ok: true, status: 200, data: tidyResult })),
      },
      memory: {
        history: vi.fn(async () => ({ ok: true, status: 200, data: historyResponse })),
        undo: vi.fn(async () => ({ ok: true, status: 200, data: undoResponse })),
      },
    })

    await expect(catsTidyApi.get('cat-1', 5)).resolves.toEqual(runsResponse)
    expect(cats.tidy.get).toHaveBeenCalledWith('cat-1', 5)

    await expect(catsTidyApi.now('cat-1', { trigger: 'manual' })).resolves.toEqual(tidyResult)
    expect(cats.tidy.now).toHaveBeenCalledWith('cat-1', { trigger: 'manual' })

    await expect(catsMemoryApi.history('cat-1', 10)).resolves.toEqual(historyResponse)
    expect(cats.memory.history).toHaveBeenCalledWith('cat-1', 10)

    await expect(
      catsMemoryApi.undo('cat-1', { row_id: 'memory/facts.md@2' })
    ).resolves.toEqual(undoResponse)
    expect(cats.memory.undo).toHaveBeenCalledWith('cat-1', { row_id: 'memory/facts.md@2' })
  })

  it('preserves envelope code/status/message/details when tidy undo fails with ok:false', async () => {
    const payload = {
      ok: false,
      status: 'not_found',
      code: 'tidy_run_not_found',
      failure_code: 'tidyUpNoOps',
    }
    installCatsBridge({
      tidy: {
        undo: vi.fn(async () => ({
          ok: false,
          status: 404,
          error: { code: 'tidy_run_not_found', message: 'tidy run not found' },
          data: payload,
        })),
      },
    })

    const failure = await catsTidyApi.undo('cat-1', { run_id: 'run-missing' }).catch(err => err)
    expect(failure).toBeInstanceOf(CatsApiError)
    expect(failure.status).toBe(404)
    expect(failure.code).toBe('tidy_run_not_found')
    expect(failure.message).toBe('tidy run not found')
    expect(failure.details).toEqual(payload)
  })

  it('preserves envelope code/status when memory history reports memory_unavailable', async () => {
    installCatsBridge({
      memory: {
        history: vi.fn(async () => ({
          ok: false,
          status: 503,
          error: { code: 'memory_unavailable', message: 'Memory files backend is unavailable' },
        })),
      },
    })

    const failure = await catsMemoryApi.history('cat-1').catch(err => err)
    expect(failure).toBeInstanceOf(CatsApiError)
    expect(failure.status).toBe(503)
    expect(failure.code).toBe('memory_unavailable')
    expect(failure.message).toBe('Memory files backend is unavailable')
  })

  it('rejects explicitly when the Cats bridge or a sub-bridge is missing', async () => {
    expect(catsTidyApi.isAvailable()).toBe(false)
    const noBridge = await catsTidyApi.now('cat-1').catch(err => err)
    expect(noBridge).toBeInstanceOf(CatsApiError)
    expect(noBridge.status).toBe(503)
    expect(noBridge.code).toBe('cats_bridge_unavailable')

    // Simulate an older preload that only exposes the legacy cats surface.
    setElectronCats({ getStatus: vi.fn(), request: vi.fn() })
    expect(catsTidyApi.isAvailable()).toBe(false)
    expect(catsMemoryApi.isAvailable()).toBe(false)
    expect(catsHostApi.isAvailable()).toBe(false)
    const missingSub = await catsTidyApi.now('cat-1').catch(err => err)
    expect(missingSub).toBeInstanceOf(CatsApiError)
    expect(missingSub.status).toBe(503)
    expect(missingSub.code).toBe('cats_host_bridge_unavailable')
  })

  it('normalizes host status and preserves coded rejections from setCatPermissionMode', async () => {
    const cats = installCatsBridge({
      host: {
        getStatus: vi.fn(async () => ({ readOnly: false })),
        onStatusChanged: vi.fn(() => vi.fn()),
      },
    })

    await expect(catsHostApi.getStatus()).resolves.toEqual({ readOnly: false, schemaVersion: null })

    const coded = Object.assign(new Error('permission mode is not allowed'), {
      code: 'invalid_permission_mode',
      status: 400,
    })
    cats.setCatPermissionMode.mockRejectedValueOnce(coded)
    const failure = await catsHostApi.setCatPermissionMode('cat-1', 'auto').catch(err => err)
    expect(failure).toBeInstanceOf(CatsApiError)
    expect(failure.status).toBe(400)
    expect(failure.code).toBe('invalid_permission_mode')
    expect(failure.message).toBe('permission mode is not allowed')
    expect(cats.setCatPermissionMode).toHaveBeenCalledWith('cat-1', 'auto')

    cats.setCatPermissionMode.mockResolvedValueOnce({
      ok: true,
      cat_id: 'cat-1',
      permission_mode: 'auto',
    })
    await expect(catsHostApi.setCatPermissionMode('cat-1', 'auto')).resolves.toEqual({
      ok: true,
      cat_id: 'cat-1',
      permission_mode: 'auto',
    })
  })

  it('normalizes ok:false refusal results from setCatPermissionMode into CatsApiError', async () => {
    const cats = installCatsBridge()
    cats.setCatPermissionMode.mockResolvedValueOnce({
      ok: false,
      status: 403,
      error: { code: 'cats_ipc_forbidden', message: 'RPC_META is not allowed for this session' },
    })

    const failure = await catsHostApi.setCatPermissionMode('cat-1', 'full-access').catch(err => err)
    expect(failure).toBeInstanceOf(CatsApiError)
    expect(failure.status).toBe(403)
    expect(failure.code).toBe('cats_ipc_forbidden')
    expect(failure.message).toBe('RPC_META is not allowed for this session')
  })
})