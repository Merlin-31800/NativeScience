// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, waitFor, cleanup, act } from '@testing-library/react'
import type { CatsApprovalUpdatedEvent, CatsPendingApproval } from '../../src/shared/catsApproval'
import type { CatRecord } from '../../src/renderer/src/services/catsApi'

const mockCatsApi = vi.hoisted(() => ({
  getModels: vi.fn(),
  listCats: vi.fn(),
  listGroups: vi.fn(),
  getGroupDetail: vi.fn(),
  listCatDispatches: vi.fn(),
  createWorkspaceBinding: vi.fn(),
  listWorkspaceBindings: vi.fn(),
  updateCatConfig: vi.fn(),
  pauseCat: vi.fn(),
  archiveGroup: vi.fn(),
  sendChatMessage: vi.fn(),
  getChatMessages: vi.fn(),
  createCat: vi.fn(),
  writeSoul: vi.fn(),
  postGroupMessage: vi.fn(),
}))

const mockCatsMetaApi = vi.hoisted(() => ({
  isAvailable: vi.fn(),
  listCatMeta: vi.fn(),
  listGroupMeta: vi.fn(),
  deleteCatMeta: vi.fn(),
  deleteGroupMeta: vi.fn(),
  listTemplates: vi.fn(),
  reconcileOrphans: vi.fn(),
  getAvatarDataUrl: vi.fn(),
  upsertCatMeta: vi.fn(),
  uploadAvatar: vi.fn(),
}))

const mockCatsApprovalApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => true),
  listPending: vi.fn(),
  decide: vi.fn(),
  onUpdated: vi.fn(),
}))

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    catsApi: {
      ...actual.catsApi,
      ...mockCatsApi,
    },
    catsMetaApi: {
      ...actual.catsMetaApi,
      ...mockCatsMetaApi,
    },
    catsApprovalApi: {
      ...actual.catsApprovalApi,
      ...mockCatsApprovalApi,
    },
    getCatsSidecarStatus: vi.fn(async () => ({ state: 'ready' as const })),
  }
})

import { projectNeedsYouItems } from '../../src/renderer/src/components/cats/needsYouProjection'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'

function makeCat(catId: string, displayName: string): CatRecord {
  return {
    cat_id: catId,
    display_name: displayName,
    state: 'active',
    soul_sha256: null,
    provider: 'openai',
    provider_account_id: 'default',
    model: 'gpt-5',
    effort: 'medium',
    permission_mode: 'controlled',
    config_version: 1,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
    version: 1,
  }
}

function makePending(overrides: Partial<CatsPendingApproval> & Pick<CatsPendingApproval, 'approval_id' | 'run_id' | 'cat_id' | 'tool_name'>): CatsPendingApproval {
  return {
    tool_call_id: `tc-${overrides.approval_id}`,
    normalized_args_hash: 'hash-1',
    workspace_path: 'D:\\repo\\test',
    permission_mode: 'controlled',
    args_preview: '',
    created_at: 1000,
    expires_at: 121_000,
    status: 'pending',
    ...overrides,
  }
}

function setupElectron() {
  ;(window as unknown as { electronAPI: unknown }).electronAPI = {
    listSessions: vi.fn().mockResolvedValue([]),
    cats: {
      ensureStarted: vi.fn().mockResolvedValue({ state: 'ready' }),
      getStatus: vi.fn().mockResolvedValue({ state: 'ready' }),
      request: vi.fn(),
    },
  }
}

describe('Batch N1: Global Needs You Inbox', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    setupElectron()
    mockCatsMetaApi.isAvailable.mockReturnValue(false)
    mockCatsMetaApi.listCatMeta.mockResolvedValue([])
    mockCatsMetaApi.listGroupMeta.mockResolvedValue([])
    mockCatsApi.listGroups.mockResolvedValue({ groups: [], count: 0 })
    mockCatsApi.getChatMessages.mockResolvedValue({ items: [] })
  })

  afterEach(() => {
    cleanup()
  })

  it('projectNeedsYouItems deduplicates (run_id, approval_id), distinguishes question vs approval, and preserves IDs', () => {
    const catsById = new Map<string, CatRecord>([
      ['cat-alpha', makeCat('cat-alpha', 'Alpha')],
      ['cat-beta', makeCat('cat-beta', 'Beta')],
    ])

    const askItem = makePending({
      approval_id: 'req-q1',
      run_id: 'run-1',
      cat_id: 'cat-alpha',
      tool_name: 'AskUserQuestion',
      tool_args: {
        questions: [{ question: 'Which\n  env should we target?' }],
      },
      created_at: 2000,
    })

    const duplicateAskItem = { ...askItem }

    const writeItem = makePending({
      approval_id: 'req-a1',
      run_id: 'run-2',
      cat_id: 'cat-beta',
      tool_name: 'write_file',
      args_preview: 'path=src/app.ts (42 bytes)',
      created_at: 1000,
    })

    const fallbackQuestion = makePending({
      approval_id: 'req-q2',
      run_id: 'run-3',
      cat_id: 'cat-alpha',
      tool_name: 'AskUserQuestion',
      tool_args: {},
      created_at: 3000,
    })

    const nonPending = makePending({
      approval_id: 'req-done',
      run_id: 'run-4',
      cat_id: 'cat-alpha',
      tool_name: 'write_file',
      status: 'approved',
      created_at: 500,
    })

    const projected = projectNeedsYouItems(
      [askItem, duplicateAskItem, writeItem, fallbackQuestion, nonPending],
      catsById
    )

    expect(projected).toHaveLength(3)
    // FIFO by createdAt ascending: writeItem (1000), askItem (2000), fallbackQuestion (3000)
    expect(projected[0]).toMatchObject({
      id: 'run-2:req-a1',
      catId: 'cat-beta',
      catName: 'Beta',
      runId: 'run-2',
      requestId: 'req-a1',
      kind: 'approval',
      title: 'write_file: path=src/app.ts (42 bytes)',
      createdAt: 1000,
    })
    expect(projected[1]).toMatchObject({
      id: 'run-1:req-q1',
      catId: 'cat-alpha',
      catName: 'Alpha',
      runId: 'run-1',
      requestId: 'req-q1',
      kind: 'question',
      title: 'Which env should we target?',
      createdAt: 2000,
    })
    expect(projected[2]).toMatchObject({
      id: 'run-3:req-q2',
      catId: 'cat-alpha',
      catName: 'Alpha',
      runId: 'run-3',
      requestId: 'req-q2',
      kind: 'question',
      title: 'Waiting for your answer',
      createdAt: 3000,
    })
  })

  it('renders multi-Cat concurrent blockers in cats-needs-you-inbox with count 3 and per-Cat badges', async () => {
    const cats = [
      makeCat('cat-alpha', 'Alpha'),
      makeCat('cat-beta', 'Beta'),
      makeCat('cat-gamma', 'Gamma'),
    ]
    mockCatsApi.listCats.mockResolvedValue({ items: cats, count: cats.length })

    const pending: CatsPendingApproval[] = [
      makePending({
        approval_id: 'req-1',
        run_id: 'run-1',
        cat_id: 'cat-alpha',
        tool_name: 'AskUserQuestion',
        tool_args: { questions: [{ question: 'Target staging?' }] },
        created_at: 100,
      }),
      makePending({
        approval_id: 'req-2',
        run_id: 'run-2',
        cat_id: 'cat-beta',
        tool_name: 'AskUserQuestion',
        tool_args: { questions: [{ question: 'Run migrations?' }] },
        created_at: 200,
      }),
      makePending({
        approval_id: 'req-3',
        run_id: 'run-3',
        cat_id: 'cat-gamma',
        tool_name: 'write_file',
        args_preview: 'path=README.md (12 bytes)',
        created_at: 300,
      }),
    ]
    mockCatsApprovalApi.listPending.mockResolvedValue(pending)
    mockCatsApprovalApi.onUpdated.mockReturnValue(() => {})

    render(<Sidebar />)

    const inbox = await screen.findByTestId('cats-needs-you-inbox')
    expect(inbox).toBeTruthy()
    expect(screen.getByTestId('cats-needs-you-count').textContent).toBe('3')

    expect(screen.getByTestId('cats-needs-you-item-req-1')).toBeTruthy()
    expect(screen.getByTestId('cats-needs-you-item-req-2')).toBeTruthy()
    expect(screen.getByTestId('cats-needs-you-item-req-3')).toBeTruthy()
    expect(screen.getAllByTestId('cats-needs-you-kind-question')).toHaveLength(2)
    expect(screen.getAllByTestId('cats-needs-you-kind-approval')).toHaveLength(1)

    expect(screen.getByTestId('sidebar-cat-needs-you-cat-alpha').textContent).toBe('1')
    expect(screen.getByTestId('sidebar-cat-needs-you-cat-beta').textContent).toBe('1')
    expect(screen.getByTestId('sidebar-cat-needs-you-cat-gamma').textContent).toBe('1')
  })

  it('re-verifies stale item on click, navigates only when live, and updates on onUpdated', async () => {
    const cats = [makeCat('cat-alpha', 'Alpha'), makeCat('cat-beta', 'Beta')]
    mockCatsApi.listCats.mockResolvedValue({ items: cats, count: cats.length })

    const itemAlpha = makePending({
      approval_id: 'req-live',
      run_id: 'run-a',
      cat_id: 'cat-alpha',
      tool_name: 'AskUserQuestion',
      tool_args: { questions: [{ question: 'Pick a branch?' }] },
      created_at: 100,
    })
    const itemBeta = makePending({
      approval_id: 'req-stale',
      run_id: 'run-b',
      cat_id: 'cat-beta',
      tool_name: 'write_file',
      args_preview: 'path=out.txt (5 bytes)',
      created_at: 200,
    })

    let onUpdatedCb: ((payload: CatsApprovalUpdatedEvent) => void) | null = null
    mockCatsApprovalApi.onUpdated.mockImplementation(cb => {
      onUpdatedCb = cb
      return () => {}
    })
    mockCatsApprovalApi.listPending.mockImplementation(async (catId?: string) => {
      if (!catId) return [itemAlpha, itemBeta]
      if (catId === 'cat-beta') return [] // stale!
      if (catId === 'cat-alpha') return [itemAlpha] // live!
      return []
    })

    const onNavigateCats = vi.fn()
    render(<Sidebar onNavigateCats={onNavigateCats} />)

    await screen.findByTestId('cats-needs-you-item-req-stale')
    await screen.findByTestId('cats-needs-you-item-req-live')

    // Click stale item -> listPending('cat-beta') returns [] -> removed, no navigation
    fireEvent.click(screen.getByTestId('cats-needs-you-item-req-stale'))

    await waitFor(() => {
      expect(screen.queryByTestId('cats-needs-you-item-req-stale')).toBeNull()
    })
    expect(onNavigateCats).not.toHaveBeenCalled()
    expect(screen.getByTestId('cats-needs-you-count').textContent).toBe('1')

    // Click live item -> listPending('cat-alpha') returns [itemAlpha] -> navigates to cat-alpha
    fireEvent.click(screen.getByTestId('cats-needs-you-item-req-live'))

    await waitFor(() => {
      expect(onNavigateCats).toHaveBeenCalledWith({
        view: 'cats',
        catId: 'cat-alpha',
        tab: 'chat',
        title: 'Alpha',
      })
    })

    // Resolve via onUpdated -> inbox disappears
    act(() => {
      onUpdatedCb?.({ pending: [] })
    })

    await waitFor(() => {
      expect(screen.queryByTestId('cats-needs-you-inbox')).toBeNull()
    })
  })
})
