// @vitest-environment happy-dom
/**
 * Batch N3: Explicit Handoff / Work Ledger
 * - ChatTimeline only renders handoff affordance when onHandoffMessage is supplied.
 * - CatHomeChat opens CatHandoffModal with source prefill, sends execution and creates an Item/Work.
 * - CatGroupHomeChat can hand off a group message and records source_group_id.
 * - CatItemsPanel renders owner/source/run/output/failure/status and supports explicit complete/cancel.
 * - Failed runs stay explicit failures (never silently completed); manual cancel/done wins over run status.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const mockCatsApi = vi.hoisted(() => ({
  getModels: vi.fn(),
  getCat: vi.fn(),
  getChatMessages: vi.fn(),
  getHostTraces: vi.fn(),
  sendChatMessage: vi.fn(),
  cancelRun: vi.fn(),
  forgetCat: vi.fn(),
  listCats: vi.fn(),
  listGroups: vi.fn(),
  getGroupDetail: vi.fn(),
  postGroupMessage: vi.fn(),
  createWorkspaceBinding: vi.fn(),
  listWorkspaceBindings: vi.fn(),
  prepareWorktree: vi.fn(),
  archiveWorktree: vi.fn(),
  getWorktreeStatus: vi.fn(),
  listHandoffItems: vi.fn(),
  createHandoffItem: vi.fn(),
  completeHandoffItem: vi.fn(),
  cancelHandoffItem: vi.fn(),
}))

const mockApprovalApi = vi.hoisted(() => ({
  listPending: vi.fn(async () => []),
  decide: vi.fn(),
  onUpdated: vi.fn(() => () => {}),
}))

const mockMetaApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => false),
  listCatMeta: vi.fn(async () => []),
  getAvatarDataUrl: vi.fn(async () => null),
}))

const mockRelayApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => false),
  getPrefs: vi.fn(),
  listTurns: vi.fn(async () => []),
  startTurn: vi.fn(),
  cancelTurn: vi.fn(),
}))

const mockStream = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsApprovalApi: { ...actual.catsApprovalApi, ...mockApprovalApi },
    catsMetaApi: { ...actual.catsMetaApi, ...mockMetaApi },
    catsRelayApi: { ...actual.catsRelayApi, ...mockRelayApi },
    openCatsEventStream: mockStream,
  }
})

import { ChatTimeline } from '../../src/renderer/src/components/ChatTimeline'
import { CatHomeChat } from '../../src/renderer/src/components/cats/CatHomeChat'
import { CatGroupHomeChat } from '../../src/renderer/src/components/cats/CatGroupHomeChat'
import { CatItemsPanel } from '../../src/renderer/src/components/cats/CatItemsPanel'
import { I18nProvider } from '../../src/renderer/src/i18n'
import { catsApi, CatsApiError, type ExplicitHandoffItem } from '../../src/renderer/src/services/catsApi'
import type { ChatMessage } from '../../src/shared/types'

const CAT_ALPHA = {
  cat_id: 'cat-alpha',
  display_name: 'Alpha Scholar',
  state: 'active' as const,
  soul_sha256: null,
  provider: 'openai',
  provider_account_id: 'default',
  model: 'gpt-5',
  effort: 'medium' as const,
  permission_mode: 'controlled' as const,
  config_version: 1,
  created_at: '2026-12-18T00:00:00Z',
  updated_at: '2026-12-18T00:00:00Z',
  version: 1,
}

const CAT_BETA = {
  ...CAT_ALPHA,
  cat_id: 'cat-beta',
  display_name: 'Beta Coder',
  model: 'claude-sonnet',
}

const GROUP = {
  group_id: 'grp-1',
  title: 'Research Squad',
  state: 'active' as const,
  max_hops: 3,
  allow_broadcast: false,
  created_at: '2026-12-18T00:00:00Z',
  updated_at: '2026-12-18T00:00:00Z',
}

const GROUP_DETAIL = {
  group: GROUP,
  members: [
    {
      group_id: 'grp-1',
      cat_id: 'cat-alpha',
      role: 'owner',
      state: 'active',
      joined_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-18T00:00:00Z',
    },
  ],
  messages: [
    {
      message_id: 'gm-1',
      group_id: 'grp-1',
      sender_cat_id: 'cat-alpha',
      body: 'Please investigate the failing ingestion check.',
      mentions: [],
      delivered_to: [],
      hop_count: 0,
      lineage_id: 'lin-1',
      parent_message_id: null,
      created_at: '2026-12-18T00:00:01Z',
    },
  ],
}

function makeItem(overrides: Partial<ExplicitHandoffItem> = {}): ExplicitHandoffItem {
  return {
    item_uid: 'item-1',
    cat_id: 'cat-alpha',
    title: 'Investigate latency',
    description: 'Investigate latency in ingest pipeline',
    state: 'working',
    version: 2,
    owner_kind: 'cat',
    owner_id: 'cat-alpha',
    owner_name: 'Alpha Scholar',
    source_cat_id: 'cat-alpha',
    source_group_id: null,
    source_message_id: 'm-user-1',
    worktree_repo_root: null,
    worktree_path: null,
    worktree_branch: null,
    run_id: 'run-1',
    run_status: 'completed',
    output_summary: 'Root cause identified in queue backpressure.',
    failure_reason: null,
    effective_status: 'completed',
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:01Z',
    terminal_at: null,
    ...overrides,
  }
}

function setupCatHomeMocks() {
  mockCatsApi.getCat.mockResolvedValue({ cat: CAT_ALPHA })
  mockCatsApi.getModels.mockResolvedValue({
    providers: [],
    models: [],
    efforts: ['low', 'medium', 'high', 'max'],
    permission_modes: ['read_only', 'controlled', 'workspace_write'],
    trace: { correlation_id: 'c1' },
  })
  mockCatsApi.getHostTraces.mockResolvedValue({ traces: {} })
  mockCatsApi.getChatMessages.mockResolvedValue({
    generation: 1,
    messages: [
      {
        message_id: 'm-user-1',
        cat_id: 'cat-alpha',
        generation: 1,
        role: 'user',
        client_message_id: null,
        run_id: null,
        status: 'committed',
        content: 'Investigate latency in ingest pipeline',
        created_at: '2026-12-18T00:00:00Z',
        updated_at: '2026-12-18T00:00:00Z',
      },
    ],
    active_run: null,
  })
  mockCatsApi.listCats.mockResolvedValue({ items: [CAT_ALPHA, CAT_BETA], count: 2 })
  mockCatsApi.listGroups.mockResolvedValue({ groups: [GROUP], count: 1 })
  mockCatsApi.createWorkspaceBinding.mockResolvedValue({ binding: {} })
  mockCatsApi.listWorkspaceBindings.mockResolvedValue({ bindings: [] })
  mockCatsApi.prepareWorktree.mockResolvedValue({
    path: 'D:\\data\\wt\\req-1',
    branch: 'nexus/req-1',
    repoRoot: 'D:\\repo',
  })
  mockCatsApi.archiveWorktree.mockResolvedValue({ archived: true })
  mockCatsApi.getWorktreeStatus.mockResolvedValue({ clean: true, summary: 'Clean working tree' })
  mockCatsApi.sendChatMessage.mockResolvedValue({
    user_message: { message_id: 'm-sent' },
    assistant_message: { message_id: 'm-asst' },
    run: { run_id: 'run-123', status: 'queued' },
  })
  mockCatsApi.createHandoffItem.mockImplementation(async (input: Record<string, unknown>) => ({
    item: makeItem({
      item_uid: 'item-created',
      title: String(input.title),
      description: String(input.description),
      source_cat_id: (input.source_cat_id as string | undefined) ?? null,
      source_group_id: (input.source_group_id as string | undefined) ?? null,
      source_message_id: (input.source_message_id as string | undefined) ?? null,
      worktree_repo_root: (input.worktree_repo_root as string | undefined) ?? null,
      worktree_path: (input.worktree_path as string | undefined) ?? null,
      worktree_branch: (input.worktree_branch as string | undefined) ?? null,
      run_id: (input.run_id as string | undefined) ?? null,
      run_status: 'queued',
      effective_status: 'working',
      output_summary: null,
    }),
  }))
}

describe('Batch N3 explicit handoff / work ledger', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()
    localStorage.setItem('nexus_language', 'en')
    delete (window as unknown as { catsItems?: unknown }).catsItems
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    mockMetaApi.isAvailable.mockReturnValue(false)
    mockMetaApi.listCatMeta.mockResolvedValue([])
    mockMetaApi.getAvatarDataUrl.mockResolvedValue(null)
    mockApprovalApi.listPending.mockResolvedValue([])
    mockApprovalApi.onUpdated.mockReturnValue(() => {})
    mockRelayApi.isAvailable.mockReturnValue(false)
    mockRelayApi.getPrefs.mockResolvedValue(null)
    mockRelayApi.listTurns.mockResolvedValue([])
    mockRelayApi.startTurn.mockResolvedValue(null)
    mockRelayApi.cancelTurn.mockResolvedValue(null)
    mockStream.mockResolvedValue(undefined)
    setupCatHomeMocks()
  })

  afterEach(() => {
    cleanup()
    delete (window as unknown as { catsItems?: unknown }).catsItems
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  it('renders ChatTimeline handoff button only when onHandoffMessage is provided', () => {
    const messages: ChatMessage[] = [
      {
        id: 'msg-u1',
        role: 'user',
        content: 'Check deployment status',
        timestamp: 1766000000000,
      },
    ]
    const { rerender } = render(
      <I18nProvider>
        <ChatTimeline messages={messages} />
      </I18nProvider>
    )
    expect(screen.queryByTestId('chat-handoff-button')).toBeNull()

    const onHandoffMessage = vi.fn()
    rerender(
      <I18nProvider>
        <ChatTimeline messages={messages} onHandoffMessage={onHandoffMessage} />
      </I18nProvider>
    )
    fireEvent.click(screen.getByTestId('chat-handoff-button'))
    expect(onHandoffMessage).toHaveBeenCalledTimes(1)
    expect(onHandoffMessage.mock.calls[0][0].id).toBe('msg-u1')
  })

  it('CatHomeChat opens the modal pre-filled from the message and creates an Item after sending execution', async () => {
    render(
      <I18nProvider>
        <CatHomeChat catId="cat-alpha" />
      </I18nProvider>
    )

    const handoffButtons = await screen.findAllByTestId('chat-handoff-button')
    fireEvent.click(handoffButtons[0])
    expect(screen.getByTestId('cat-handoff-modal')).toBeTruthy()
    await screen.findByTestId('cat-handoff-option-cat-beta')

    const titleInput = screen.getByTestId('cat-handoff-title') as HTMLInputElement
    const descInput = screen.getByTestId('cat-handoff-message') as HTMLTextAreaElement
    expect(titleInput.value).toContain('Investigate latency in ingest pipeline')
    expect(descInput.value).toContain('Investigate latency in ingest pipeline')

    fireEvent.change(titleInput, { target: { value: 'Latency follow-up' } })
    fireEvent.change(descInput, { target: { value: 'Trace queue backpressure and propose a fix.' } })
    fireEvent.click(screen.getByTestId('cat-handoff-option-cat-beta'))
    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => expect(mockCatsApi.createHandoffItem).toHaveBeenCalledTimes(1))
    expect(mockCatsApi.sendChatMessage).toHaveBeenCalledWith(
      'cat-beta',
      expect.objectContaining({
        content: expect.stringContaining('Latency follow-up'),
        client_message_id: expect.any(String),
      })
    )
    expect(mockCatsApi.createHandoffItem).toHaveBeenCalledWith(
      expect.objectContaining({
        cat_id: 'cat-beta',
        title: 'Latency follow-up',
        description: 'Trace queue backpressure and propose a fix.',
        owner_kind: 'cat',
        owner_id: 'cat-beta',
        owner_name: 'Beta Coder',
        source_cat_id: 'cat-alpha',
        source_message_id: 'm-user-1',
        run_id: 'run-123',
      })
    )
    await waitFor(() => expect(screen.queryByTestId('cat-handoff-modal')).toBeNull())
  })

  it('retries only the ledger creation after sendChatMessage succeeded, reusing the cached run_id', async () => {
    mockCatsApi.createHandoffItem.mockRejectedValueOnce(new Error('ledger 503'))

    render(
      <I18nProvider>
        <CatHomeChat catId="cat-alpha" />
      </I18nProvider>
    )

    const handoffButtons = await screen.findAllByTestId('chat-handoff-button')
    fireEvent.click(handoffButtons[0])
    await screen.findByTestId('cat-handoff-option-cat-beta')
    fireEvent.click(screen.getByTestId('cat-handoff-option-cat-beta'))
    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => expect(mockCatsApi.createHandoffItem).toHaveBeenCalledTimes(1))
    const errorBanner = await screen.findByTestId('cat-handoff-error')
    expect(errorBanner.textContent).toContain(
      'Message sent (Run started), but the ledger item could not be created. Click retry to create it: ledger 503'
    )
    expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('cat-handoff-modal')).toBeTruthy()

    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => expect(mockCatsApi.createHandoffItem).toHaveBeenCalledTimes(2))
    expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1)
    expect(mockCatsApi.createHandoffItem.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        cat_id: 'cat-beta',
        source_cat_id: 'cat-alpha',
        source_message_id: 'm-user-1',
        run_id: 'run-123',
      })
    )
    await waitFor(() => expect(screen.queryByTestId('cat-handoff-modal')).toBeNull())
  })

  it('CatGroupHomeChat opens handoff modal with group source and preserves source_group_id', async () => {
    mockCatsApi.listCats.mockResolvedValue({ items: [CAT_ALPHA], count: 1 })
    mockCatsApi.getGroupDetail.mockResolvedValue(GROUP_DETAIL)
    mockCatsApi.listGroups.mockResolvedValue({ groups: [GROUP], count: 1 })

    render(
      <I18nProvider>
        <CatGroupHomeChat groupId="grp-1" groupTitle="Research Squad" active />
      </I18nProvider>
    )

    const handoffButton = await screen.findByTestId('chat-handoff-button')
    fireEvent.click(handoffButton)
    expect(screen.getByTestId('cat-handoff-modal')).toBeTruthy()
    await screen.findByTestId('cat-handoff-option-cat-alpha')
    expect((screen.getByTestId('cat-handoff-message') as HTMLTextAreaElement).value).toContain(
      'failing ingestion check'
    )
    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))
    await waitFor(() => expect(mockCatsApi.createHandoffItem).toHaveBeenCalledTimes(1))
    expect(mockCatsApi.createHandoffItem).toHaveBeenCalledWith(
      expect.objectContaining({
        source_group_id: 'grp-1',
        source_message_id: 'gm-1',
        cat_id: 'cat-alpha',
      })
    )
  })

  it('offers an isolated worktree only for a workspace-bound target and reuses it on ledger retry', async () => {
    mockCatsApi.listWorkspaceBindings.mockImplementation(async (catId: string) => ({
      bindings:
        catId === 'cat-beta'
          ? [{ binding_id: 'b1', cat_id: 'cat-beta', repo_path: 'D:\\repo', base_ref: null }]
          : [],
    }))
    mockCatsApi.createHandoffItem.mockRejectedValueOnce(new Error('ledger 503'))

    render(
      <I18nProvider>
        <CatHomeChat catId="cat-alpha" />
      </I18nProvider>
    )

    const handoffButtons = await screen.findAllByTestId('chat-handoff-button')
    fireEvent.click(handoffButtons[0])
    await screen.findByTestId('cat-handoff-option-cat-beta')
    expect(screen.queryByTestId('cat-handoff-worktree-toggle')).toBeNull()

    fireEvent.click(screen.getByTestId('cat-handoff-option-cat-beta'))
    const toggle = await screen.findByTestId('cat-handoff-worktree-toggle')
    fireEvent.click(toggle)
    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => expect(mockCatsApi.prepareWorktree).toHaveBeenCalledTimes(1))
    expect(mockCatsApi.prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ repoRoot: 'D:\\repo', requestId: expect.any(String) })
    )
    await waitFor(() => expect(mockCatsApi.createHandoffItem).toHaveBeenCalledTimes(1))
    expect(mockCatsApi.sendChatMessage).toHaveBeenCalledWith(
      'cat-beta',
      expect.objectContaining({ workspace_path_override: 'D:\\data\\wt\\req-1' })
    )
    expect(screen.getByTestId('cat-handoff-error').textContent).toContain(
      'ledger item could not be created. Click retry to create it: ledger 503'
    )

    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => expect(mockCatsApi.createHandoffItem).toHaveBeenCalledTimes(2))
    expect(mockCatsApi.prepareWorktree).toHaveBeenCalledTimes(1)
    expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1)
    expect(mockCatsApi.createHandoffItem.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        worktree_repo_root: 'D:\\repo',
        worktree_path: 'D:\\data\\wt\\req-1',
        worktree_branch: 'nexus/req-1',
        run_id: 'run-123',
      })
    )
    await waitFor(() => expect(screen.queryByTestId('cat-handoff-modal')).toBeNull())
  })

  it('reuses the prepared worktree after sendChatMessage fails instead of preparing a second one', async () => {
    mockCatsApi.listWorkspaceBindings.mockImplementation(async (catId: string) => ({
      bindings:
        catId === 'cat-beta'
          ? [{ binding_id: 'b1', cat_id: 'cat-beta', repo_path: 'D:\\repo', base_ref: null }]
          : [],
    }))
    mockCatsApi.sendChatMessage.mockRejectedValueOnce(new Error('chat 502'))

    render(
      <I18nProvider>
        <CatHomeChat catId="cat-alpha" />
      </I18nProvider>
    )

    const handoffButtons = await screen.findAllByTestId('chat-handoff-button')
    fireEvent.click(handoffButtons[0])
    await screen.findByTestId('cat-handoff-option-cat-beta')
    fireEvent.click(screen.getByTestId('cat-handoff-option-cat-beta'))
    const toggle = await screen.findByTestId('cat-handoff-worktree-toggle')
    fireEvent.click(toggle)
    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => expect(mockCatsApi.prepareWorktree).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1))
    expect((await screen.findByTestId('cat-handoff-error')).textContent).toContain('chat 502')
    expect(mockCatsApi.createHandoffItem).not.toHaveBeenCalled()
    expect(screen.getByTestId('cat-handoff-modal')).toBeTruthy()

    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(mockCatsApi.createHandoffItem).toHaveBeenCalledTimes(1))
    expect(mockCatsApi.prepareWorktree).toHaveBeenCalledTimes(1)
    expect(mockCatsApi.sendChatMessage.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        workspace_path_override: 'D:\\data\\wt\\req-1',
      })
    )
    expect(mockCatsApi.createHandoffItem).toHaveBeenCalledWith(
      expect.objectContaining({
        worktree_repo_root: 'D:\\repo',
        worktree_path: 'D:\\data\\wt\\req-1',
        worktree_branch: 'nexus/req-1',
      })
    )
    await waitFor(() => expect(screen.queryByTestId('cat-handoff-modal')).toBeNull())
  })

  it('renders worktree branch badge, read-only status summary, and archives a terminal worktree with explicit errors', async () => {
    const terminal = makeItem({
      item_uid: 'item-wt',
      state: 'done',
      effective_status: 'done',
      version: 4,
      terminal_at: '2026-12-18T01:00:00Z',
      worktree_repo_root: 'D:\\repo',
      worktree_path: 'D:\\data\\wt\\req-1',
      worktree_branch: 'nexus/req-1',
    })
    // Wave 6A B-PRELOAD-UI: the panel reads through the typed window.catsItems
    // bridge only; the legacy handoff fallback was removed.
    const { bridge } = installItemsBridge()
    bridge.list.mockResolvedValue({
      ok: true,
      data: { ok: true, items: [terminal], count: 1, read_only: false, read_only_reason: null },
    })
    mockCatsApi.getWorktreeStatus.mockResolvedValue({
      clean: false,
      summary: ' M README.md\n 1 file changed',
    })
    mockCatsApi.archiveWorktree
      .mockRejectedValueOnce(new Error('Worktree has uncommitted changes'))
      .mockResolvedValueOnce({ archived: true })

    render(
      <I18nProvider>
        <CatItemsPanel catId="cat-alpha" />
      </I18nProvider>
    )

    const row = await screen.findByTestId('cat-item-item-wt')
    expect(screen.getByTestId('cat-item-worktree-branch-item-wt').textContent).toContain('nexus/req-1')

    fireEvent.click(screen.getByTestId('cat-item-worktree-status-item-wt'))
    await waitFor(() =>
      expect(mockCatsApi.getWorktreeStatus).toHaveBeenCalledWith({
        worktreePath: 'D:\\data\\wt\\req-1',
      })
    )
    expect((await screen.findByTestId('cat-item-worktree-summary-item-wt')).textContent).toContain(
      'README.md'
    )

    fireEvent.click(screen.getByTestId('cat-item-archive-worktree-item-wt'))
    expect((await screen.findByTestId('cat-item-worktree-error-item-wt')).textContent).toContain(
      'uncommitted changes'
    )
    expect(mockCatsApi.archiveWorktree).toHaveBeenCalledWith({
      repoRoot: 'D:\\repo',
      worktreePath: 'D:\\data\\wt\\req-1',
    })
    expect(screen.getByTestId('cat-item-item-wt')).toBeTruthy()

    fireEvent.click(screen.getByTestId('cat-item-archive-worktree-item-wt'))
    await screen.findByTestId('cat-item-worktree-archived-item-wt')
    expect(mockCatsApi.archiveWorktree).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('cat-item-archive-worktree-item-wt')).toBeNull()
  })

  it('CatItemsPanel shows ledger fields and explicit complete updates state', async () => {
    const active = makeItem()
    const done = makeItem({ state: 'done', effective_status: 'done', version: 3, terminal_at: '2026-12-18T01:00:00Z' })
    const { bridge } = installItemsBridge()
    bridge.list
      .mockResolvedValueOnce({ ok: true, data: { ok: true, items: [active], count: 1 } })
      .mockResolvedValue({ ok: true, data: { ok: true, items: [done], count: 1 } })
    bridge.done.mockResolvedValue({ ok: true, data: { item: done } })

    render(
      <I18nProvider>
        <CatItemsPanel catId="cat-alpha" />
      </I18nProvider>
    )

    const row = await screen.findByTestId('cat-item-item-1')
    expect(row.textContent).toContain('Investigate latency')
    expect(row.textContent).toContain('Alpha Scholar')
    expect(row.textContent).toContain('cat:cat-alpha')
    expect(row.textContent).toContain('message:m-user-1')
    expect(row.textContent).toContain('run-1')
    expect(screen.getByTestId('cat-item-output-item-1').textContent).toContain('queue backpressure')
    expect(row.getAttribute('data-effective-status')).toBe('completed')

    fireEvent.click(screen.getByTestId('cat-item-complete-item-1'))
    await waitFor(() =>
      expect(bridge.done).toHaveBeenCalledWith('item-1', { expected_version: 2 })
    )
    expect(mockCatsApi.completeHandoffItem).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('cat-item-item-1').getAttribute('data-state')).toBe('done'))
    expect(screen.queryByTestId('cat-item-complete-item-1')).toBeNull()
    expect(screen.queryByTestId('cat-item-cancel-item-1')).toBeNull()
  })

  it('failed run is shown with explicit failure reason, never silently completed; manual cancel survives run completion', async () => {
    const failed = makeItem({
      item_uid: 'item-failed',
      run_status: 'failed',
      output_summary: null,
      failure_reason: 'Provider rate limited (429)',
      effective_status: 'failed',
      version: 2,
    })
    const canceled = makeItem({
      item_uid: 'item-failed',
      run_status: 'completed',
      failure_reason: null,
      state: 'canceled',
      effective_status: 'canceled',
      version: 3,
      terminal_at: '2026-12-18T01:05:00Z',
    })
    const { bridge } = installItemsBridge()
    bridge.list
      .mockResolvedValueOnce({ ok: true, data: { ok: true, items: [failed], count: 1 } })
      .mockResolvedValue({ ok: true, data: { ok: true, items: [canceled], count: 1 } })
    mockCatsApi.cancelRun.mockResolvedValue({ run: { run_id: 'run-1', status: 'cancel_requested' } })
    bridge.cancel.mockResolvedValue({ ok: true, data: { item: canceled } })

    render(
      <I18nProvider>
        <CatItemsPanel catId="cat-alpha" />
      </I18nProvider>
    )

    const row = await screen.findByTestId('cat-item-item-failed')
    expect(row.getAttribute('data-effective-status')).toBe('failed')
    expect(row.textContent).not.toMatch(/Done|Completed/i)
    expect(screen.getByTestId('cat-item-failure-item-failed').textContent).toContain('429')
    expect(screen.queryByTestId('cat-item-complete-item-failed')).toBeNull()

    fireEvent.click(screen.getByTestId('cat-item-cancel-item-failed'))
    await waitFor(() =>
      expect(bridge.cancel).toHaveBeenCalledWith('item-failed', {
        expected_version: 2,
        reason: 'handoff_canceled_by_owner',
      })
    )
    expect(mockCatsApi.cancelHandoffItem).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('cat-item-item-failed').getAttribute('data-state')).toBe('canceled')
    )
    const finalRow = screen.getByTestId('cat-item-item-failed')
    expect(finalRow.getAttribute('data-effective-status')).toBe('canceled')
    expect(finalRow.getAttribute('data-run-id')).toBe('run-1')
    expect(screen.queryByTestId('cat-item-cancel-item-failed')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// P2-D (B-ITEMS-UI): typed window.catsItems IPC, read-only UI, item_changed
// re-read prompt, stale/snoozed/needs_you counts, and legacy ledger fallback.
// ---------------------------------------------------------------------------

function makeCanonicalItem(overrides: Record<string, unknown> = {}) {
  return {
    item_uid: 'ci-1',
    cat_id: 'cat-alpha',
    title: 'Canonical task',
    description: 'Canonical task description',
    state: 'working',
    status: 'working',
    version: 2,
    source: 'explicit_handoff',
    assignee_kind: 'bot',
    stale: false,
    snoozed: false,
    snoozed_until: null,
    read_only: false,
    read_only_reason: null,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:01Z',
    terminal_at: null,
    ...overrides,
  }
}

function installItemsBridge() {
  const bridge = {
    list: vi.fn(),
    show: vi.fn(),
    add: vi.fn(),
    set: vi.fn(),
    comment: vi.fn(),
    done: vi.fn(),
    cancel: vi.fn(),
    link: vi.fn(),
    unlink: vi.fn(),
    reassign: vi.fn(),
    snooze: vi.fn(),
    unsnooze: vi.fn(),
    decide: vi.fn(),
    reopen: vi.fn(),
    opened: vi.fn(),
    events: vi.fn(),
    listOwedMail: vi.fn(),
    markMailSent: vi.fn(),
  }
  const legacyRequest = vi.fn(async () => {
    throw new Error('legacy /api/cats path must not be used by typed Items methods')
  })
  ;(window as unknown as { catsItems?: unknown }).catsItems = bridge
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    cats: { request: legacyRequest },
  }
  return { bridge, legacyRequest }
}

const ITEM_ERROR_CODES: Array<{ code: string; status: number }> = [
  { code: 'item_changed', status: 409 },
  { code: 'item_closed', status: 409 },
  { code: 'not_found', status: 404 },
  { code: 'not_owner', status: 403 },
  { code: 'items_read_only', status: 409 },
  { code: 'items_unavailable', status: 503 },
  { code: 'item_has_open_work', status: 409 },
  { code: 'question_closed', status: 409 },
]

describe('P2-D typed Items IPC / read-only / item_changed / counts', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()
    localStorage.setItem('nexus_language', 'zh')
  })

  afterEach(() => {
    cleanup()
    delete (window as unknown as { catsItems?: unknown }).catsItems
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  it('uses typed window.catsItems list query (no renderer path/header) and shows read_only banner, counts, and disabled writes', async () => {
    const { bridge, legacyRequest } = installItemsBridge()
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    bridge.list.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        items: [
          makeCanonicalItem({
            item_uid: 'ci-1',
            title: 'Needs review',
            state: 'needs_you',
            status: 'needs_you',
            version: 3,
            stale: true,
          }),
          makeCanonicalItem({
            item_uid: 'ci-2',
            title: 'Snoozed task',
            state: 'working',
            status: 'working',
            snoozed: true,
            snoozed_until: future,
          }),
        ],
        count: 2,
        counts: { open: 2, needs_you: 1, stale: 1 },
        read_only: true,
        read_only_reason: 'cancel_requested',
      },
    })

    render(
      <I18nProvider>
        <CatItemsPanel catId="cat-alpha" />
      </I18nProvider>
    )

    const banner = await screen.findByTestId('cat-items-read-only-banner')
    expect(banner.textContent).toContain('只读')
    expect(banner.textContent).toContain('cancel_requested')
    expect(screen.getByTestId('cat-items-panel').getAttribute('data-read-only')).toBe('true')

    const listCalls = bridge.list.mock.calls
    expect(listCalls.length).toBeGreaterThanOrEqual(1)
    expect(listCalls[0][0]).toEqual({
      limit: 50,
      cat_id: 'cat-alpha',
      include_closed: true,
      include_snoozed: true,
    })
    expect(legacyRequest).not.toHaveBeenCalled()

    expect(screen.getByTestId('cat-items-count-needs-you').getAttribute('data-count')).toBe('1')
    expect(screen.getByTestId('cat-items-count-needs-you').textContent).toContain('需要你')
    expect(screen.getByTestId('cat-items-count-stale').getAttribute('data-count')).toBe('1')
    expect(screen.getByTestId('cat-items-count-stale').textContent).toContain('已过期')
    expect(screen.getByTestId('cat-items-count-snoozed').getAttribute('data-count')).toBe('1')
    expect(screen.getByTestId('cat-items-count-snoozed').textContent).toContain('已延后')
    expect(screen.getByTestId('cat-item-stale-ci-1')).toBeTruthy()
    expect(screen.getByTestId('cat-item-needs-you-ci-1')).toBeTruthy()
    expect(screen.getByTestId('cat-item-snoozed-ci-2')).toBeTruthy()

    const commentInput = screen.getByTestId('cat-item-comment-input-ci-1') as HTMLInputElement
    const commentBtn = screen.getByTestId('cat-item-comment-ci-1') as HTMLButtonElement
    const completeBtn = screen.getByTestId('cat-item-complete-ci-1') as HTMLButtonElement
    const cancelBtn = screen.getByTestId('cat-item-cancel-ci-1') as HTMLButtonElement
    expect(commentInput.disabled).toBe(true)
    expect(commentBtn.disabled).toBe(true)
    expect(completeBtn.disabled).toBe(true)
    expect(cancelBtn.disabled).toBe(true)

    fireEvent.change(commentInput, { target: { value: 'should not send' } })
    fireEvent.click(commentBtn)
    fireEvent.click(completeBtn)
    fireEvent.click(cancelBtn)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(bridge.comment).not.toHaveBeenCalled()
    expect(bridge.done).not.toHaveBeenCalled()
    expect(bridge.cancel).not.toHaveBeenCalled()
    expect(legacyRequest).not.toHaveBeenCalled()
  })

  it('writes via typed done/cancel/comment with expected_version when not read-only', async () => {
    const { bridge, legacyRequest } = installItemsBridge()
    bridge.list.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        items: [makeCanonicalItem({ item_uid: 'ci-w', version: 4 })],
        count: 1,
        counts: { open: 1, needs_you: 0, stale: 0 },
        read_only: false,
      },
    })
    bridge.comment.mockResolvedValue({
      ok: true,
      data: { ok: true, action: 'commented', version: 5, item: makeCanonicalItem({ version: 5 }) },
    })
    bridge.done.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        action: 'done',
        version: 5,
        item: makeCanonicalItem({ state: 'done', status: 'done', version: 5 }),
        event: { event_id: 'ev-done' },
      },
    })

    render(
      <I18nProvider>
        <CatItemsPanel catId="cat-alpha" />
      </I18nProvider>
    )

    await screen.findByTestId('cat-item-ci-w')
    fireEvent.change(screen.getByTestId('cat-item-comment-input-ci-w'), {
      target: { value: 'hello from renderer' },
    })
    const commentBtn = screen.getByTestId('cat-item-comment-ci-w') as HTMLButtonElement
    expect(commentBtn.disabled).toBe(false)
    fireEvent.click(commentBtn)
    await waitFor(() =>
      expect(bridge.comment).toHaveBeenCalledWith('ci-w', {
        text: 'hello from renderer',
        expected_version: 4,
      })
    )
    await waitFor(() =>
      expect((screen.getByTestId('cat-item-complete-ci-w') as HTMLButtonElement).disabled).toBe(false)
    )

    fireEvent.click(screen.getByTestId('cat-item-complete-ci-w'))
    await waitFor(() =>
      expect(bridge.done).toHaveBeenCalledWith('ci-w', { expected_version: 4 })
    )
    expect(legacyRequest).not.toHaveBeenCalled()
    await waitFor(() =>
      expect((screen.getByTestId('cat-item-cancel-ci-w') as HTMLButtonElement).disabled).toBe(false)
    )

    fireEvent.click(screen.getByTestId('cat-item-cancel-ci-w'))
    await waitFor(() =>
      expect(bridge.cancel).toHaveBeenCalledWith('ci-w', {
        expected_version: 4,
        reason: 'handoff_canceled_by_owner',
      })
    )
  })

  it('shows item_changed re-read prompt and reloads the list via typed bridge', async () => {
    const { bridge, legacyRequest } = installItemsBridge()
    bridge.list.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        items: [makeCanonicalItem({ item_uid: 'ci-c', version: 2 })],
        count: 1,
        counts: { open: 1, needs_you: 0, stale: 0 },
        read_only: false,
      },
    })
    bridge.done.mockResolvedValue({
      ok: false,
      error: {
        code: 'item_changed',
        message: 'expected_version 2 does not match current version 3',
        status: 409,
        details: { current_version: 3 },
      },
    })

    render(
      <I18nProvider>
        <CatItemsPanel catId="cat-alpha" />
      </I18nProvider>
    )

    await screen.findByTestId('cat-item-ci-c')
    fireEvent.click(screen.getByTestId('cat-item-complete-ci-c'))

    await waitFor(() =>
      expect(bridge.done).toHaveBeenCalledWith('ci-c', { expected_version: 2 })
    )
    const errorBox = await screen.findByTestId('cat-items-error')
    expect(errorBox.getAttribute('data-error-code')).toBe('item_changed')
    expect(errorBox.textContent).toContain('内容已变化，请刷新后重试')
    await waitFor(() => expect(bridge.list.mock.calls.length).toBeGreaterThanOrEqual(2))
    const reread = await screen.findByTestId('cat-items-reread')
    expect(reread.textContent).toContain('重新读取')

    const callsBefore = bridge.list.mock.calls.length
    fireEvent.click(reread)
    await waitFor(() => expect(bridge.list.mock.calls.length).toBeGreaterThan(callsBefore))
    await waitFor(() => expect(screen.queryByTestId('cat-items-error')).toBeNull())
    expect(legacyRequest).not.toHaveBeenCalled()
  })

  it('typed catsApi Items methods call window.catsItems directly and pass error codes through unchanged', async () => {
    const { bridge, legacyRequest } = installItemsBridge()
    const okItem = makeCanonicalItem({ item_uid: 'ci-api', version: 7 })
    const mutation = (action: string) => ({
      ok: true,
      data: {
        ok: true,
        action,
        version: 8,
        item: { ...okItem, version: 8 },
        event: { event_id: `ev-${action}` },
        events: [{ event_id: `ev-${action}` }],
      },
    })
    bridge.list.mockResolvedValue({
      ok: true,
      data: { ok: true, items: [okItem], count: 1, counts: { open: 1, needs_you: 0, stale: 0 }, read_only: false },
    })
    bridge.show.mockResolvedValue({
      ok: true,
      data: { ok: true, item: okItem, events: [], links: [], links_fingerprint: 'fp', mail_summary: { owed: 0, sent: 0 } },
    })
    bridge.add.mockResolvedValue(mutation('added'))
    bridge.set.mockResolvedValue(mutation('updated'))
    bridge.comment.mockResolvedValue(mutation('commented'))
    bridge.done.mockResolvedValue(mutation('done'))
    bridge.cancel.mockResolvedValue(mutation('canceled'))
    bridge.link.mockResolvedValue(mutation('linked'))
    bridge.unlink.mockResolvedValue(mutation('unlinked'))
    bridge.reassign.mockResolvedValue(mutation('reassigned'))
    bridge.snooze.mockResolvedValue(mutation('snoozed'))
    bridge.unsnooze.mockResolvedValue(mutation('unsnoozed'))
    bridge.reopen.mockResolvedValue(mutation('reopened'))
    bridge.decide.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        action: 'decided',
        version: 8,
        decision: 'approve',
        approval_event_id: 'q-approve',
        item: { ...okItem, version: 8 },
      },
    })
    bridge.opened.mockResolvedValue({ ok: true, data: { ...okItem, version: 8 } })
    bridge.events.mockResolvedValue({
      ok: true,
      data: { ok: true, events: [{ event_id: 'ev-1' }], next_cursor: null },
    })
    bridge.listOwedMail.mockResolvedValue({ ok: true, data: { ok: true, events: [] } })
    bridge.markMailSent.mockResolvedValue({ ok: true, data: { ok: true, event_id: 'ev-mail' } })

    await expect(catsApi.listItems('cat-x')).resolves.toMatchObject({ count: 1 })
    expect(bridge.list).toHaveBeenCalledWith({ limit: 50, cat_id: 'cat-x' })
    await catsApi.listItems('cat-x', 'needs_you', { include_closed: true })
    expect(bridge.list).toHaveBeenCalledWith({
      limit: 50,
      cat_id: 'cat-x',
      state: 'needs_you',
      include_closed: true,
    })

    await catsApi.showItem('ci-api', { limit: 10 })
    expect(bridge.show).toHaveBeenCalledWith('ci-api', { limit: 10 })
    await catsApi.addItem({ title: 'New task' }, 'idem-1')
    expect(bridge.add).toHaveBeenCalledWith({ title: 'New task' }, 'idem-1')
    await catsApi.setItem('ci-api', { expected_version: 7, title: 'Renamed' })
    expect(bridge.set).toHaveBeenCalledWith('ci-api', { expected_version: 7, title: 'Renamed' })
    await catsApi.commentItem('ci-api', { expected_version: 7, text: 'hi' })
    expect(bridge.comment).toHaveBeenCalledWith('ci-api', { expected_version: 7, text: 'hi' })
    await catsApi.doneItem('ci-api', { expected_version: 7 })
    expect(bridge.done).toHaveBeenCalledWith('ci-api', { expected_version: 7 })
    await catsApi.cancelItem('ci-api', { expected_version: 7, reason: 'nope' })
    expect(bridge.cancel).toHaveBeenCalledWith('ci-api', { expected_version: 7, reason: 'nope' })
    await catsApi.linkItem('ci-api', { expected_version: 7, kind: 'pr', ref: 'https://example.test/pr/1' })
    expect(bridge.link).toHaveBeenCalledWith('ci-api', {
      expected_version: 7,
      kind: 'pr',
      ref: 'https://example.test/pr/1',
    })
    await catsApi.unlinkItem('ci-api', { expected_version: 7, kind: 'pr', ref: 'https://example.test/pr/1' })
    expect(bridge.unlink).toHaveBeenCalled()
    await catsApi.reassignItem('ci-api', { expected_version: 7, assignee_kind: 'owner', assignee_id: null })
    expect(bridge.reassign).toHaveBeenCalledWith('ci-api', {
      expected_version: 7,
      assignee_kind: 'owner',
      assignee_id: null,
    })
    await catsApi.snoozeItem('ci-api', { expected_version: 7, days: 3 })
    expect(bridge.snooze).toHaveBeenCalledWith('ci-api', { expected_version: 7, days: 3 })
    await catsApi.unsnoozeItem('ci-api', { expected_version: 7 })
    expect(bridge.unsnooze).toHaveBeenCalledWith('ci-api', { expected_version: 7 })
    await catsApi.reopenItem('ci-api', { expected_version: 7, status: 'working' })
    expect(bridge.reopen).toHaveBeenCalledWith('ci-api', { expected_version: 7, status: 'working' })
    await catsApi.markOpened('ci-api')
    expect(bridge.opened).toHaveBeenCalledWith('ci-api', undefined)
    await catsApi.listItemEvents('ci-api', { limit: 5 })
    expect(bridge.events).toHaveBeenCalledWith('ci-api', { limit: 5 })
    await catsApi.listOwedMail({ limit: 5 })
    expect(bridge.listOwedMail).toHaveBeenCalledWith({ limit: 5 })
    await catsApi.markMailSent('ev-mail')
    expect(bridge.markMailSent).toHaveBeenCalledWith('ev-mail')

    const decided = await catsApi.decideItem('ci-api', { decision: 'approve', expected_version: 7 })
    expect(bridge.decide).toHaveBeenCalledWith('ci-api', { decision: 'approve', expected_version: 7 })
    expect(decided.decision).toBe('approve')
    expect(decided.approval_event_id).toBe('q-approve')
    expect(decided.version).toBe(8)
    expect(legacyRequest).not.toHaveBeenCalled()

    for (const { code, status } of ITEM_ERROR_CODES) {
      bridge.list.mockResolvedValueOnce({
        ok: false,
        error: { code, message: `mapped ${code}`, status, details: { code } },
      })
      await expect(catsApi.listItems('cat-x')).rejects.toMatchObject({
        name: 'CatsApiError',
        code,
        status,
        message: `mapped ${code}`,
        details: { code },
      })
    }
    await expect(
      catsApi.listItems('cat-x')
    ).resolves.toBeTruthy()
    expect(legacyRequest).not.toHaveBeenCalled()

    delete (window as unknown as { catsItems?: unknown }).catsItems
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    await expect(catsApi.listItems('cat-x')).rejects.toMatchObject({
      code: 'cats_items_bridge_unavailable',
    })
  })

  it('fails explicitly with Items IPC unavailable when the typed bridge is absent (no legacy fallback)', async () => {
    // No window.catsItems: Wave 6A B-PRELOAD-UI removed the legacy handoff
    // fallback, so the panel must surface an explicit degraded error instead
    // of silently reading through the deprecated window.cats.request shell.
    delete (window as unknown as { catsItems?: unknown }).catsItems
    delete (window as unknown as { electronAPI?: unknown }).electronAPI

    render(
      <I18nProvider>
        <CatItemsPanel catId="cat-alpha" />
      </I18nProvider>
    )

    const error = await screen.findByTestId('cat-items-error')
    expect(error.getAttribute('data-error-code')).toBe('cats_items_bridge_unavailable')
    expect(error.textContent).toContain('Items IPC 不可用')
    expect(screen.getByTestId('cat-items-panel').getAttribute('data-error-code')).toBe(
      'cats_items_bridge_unavailable'
    )
    expect(screen.queryByTestId('cat-item-item-1')).toBeNull()
    expect(mockCatsApi.listHandoffItems).not.toHaveBeenCalled()
    expect(mockCatsApi.completeHandoffItem).not.toHaveBeenCalled()
    expect(mockCatsApi.cancelHandoffItem).not.toHaveBeenCalled()
  })
})