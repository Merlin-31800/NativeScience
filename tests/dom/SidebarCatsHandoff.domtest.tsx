// @vitest-environment happy-dom
/**
 * Phase 3 Slice P3-1:
 * - Sidebar session right-click "Hand off to Cat..." -> CatHandoffModal -> bind workspace + sendChatMessage + navigate
 * - Sidebar collapsible Bots & Groups tree -> search filter, "+" new cat, group click, cat Main chat click
 * - Safe when window.electronAPI.cats is undefined
 * - CatsWorkbench navigationTarget prop handling
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, waitFor, cleanup, act } from '@testing-library/react'
import type { SessionSummary } from '../../src/shared/types'

const mockCatsApi = vi.hoisted(() => ({
  isAvailable: vi.fn(
    (): boolean =>
      Boolean((window as unknown as { electronAPI?: { cats?: unknown } }).electronAPI?.cats)
  ),
  getModels: vi.fn(),
  listCats: vi.fn(),
  listGroups: vi.fn(),
  getGroupDetail: vi.fn(),
  listCatDispatches: vi.fn(),
  createWorkspaceBinding: vi.fn(),
  listWorkspaceBindings: vi.fn(),
  updateCatConfig: vi.fn(),
  pauseCat: vi.fn(),
  resumeCat: vi.fn(),
  deleteCat: vi.fn(),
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
  listGroupUserMessages: vi.fn(),
}))

const mockCatsRelayApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => false),
  getPrefs: vi.fn(),
  listTurns: vi.fn(),
}))

const mockCatsApprovalApi = vi.hoisted(() => ({
  listPending: vi.fn(async () => []),
  decide: vi.fn(),
  onUpdated: vi.fn(() => () => {}),
}))

const mockShowToast = vi.hoisted(() => vi.fn())

vi.mock('../../src/renderer/src/components/word/components/toast-bus', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/renderer/src/components/word/components/toast-bus')
  >('../../src/renderer/src/components/word/components/toast-bus')
  return { ...actual, showToast: mockShowToast }
})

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
    catsRelayApi: {
      ...actual.catsRelayApi,
      ...mockCatsRelayApi,
    },
    catsApprovalApi: {
      ...actual.catsApprovalApi,
      ...mockCatsApprovalApi,
    },
    getCatsSidecarStatus: vi.fn(async () => ({ state: 'ready' as const })),
  }
})

import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import { CatsWorkbench, type CatsNavigationTarget } from '../../src/renderer/src/components/cats'
import { NewCatModal } from '../../src/renderer/src/components/cats/NewCatModal'
import { CatGroupChatPane } from '../../src/renderer/src/workspace/pane-content/CatGroupChatPane'
import { registerBuiltinTabs } from '../../src/renderer/src/workspace/pane-content'
import { getTabRegistration, getTabTitle } from '../../src/renderer/src/workspace/tab-registry'
import {
  collectAllPanes,
  createDefaultLayout,
  equalTargets,
  normalizeLayout,
  openTabInLayout,
} from '../../src/renderer/src/workspace/layout-model'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'

const SAMPLE_SESSION: SessionSummary = {
  id: 'sess-1',
  title: 'Analyze RNA-seq pipeline',
  workspacePath: 'D:\\repo\\rna-seq',
  createdAt: 1000,
  updatedAt: 2000,
  messageCount: 4,
  lastPrompt: 'Check alignment QC metrics',
}

const ACTIVE_CAT_1 = {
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
  created_at: '2026-12-17T00:00:00Z',
  updated_at: '2026-12-17T00:00:00Z',
  version: 1,
}

const ACTIVE_CAT_2 = {
  ...ACTIVE_CAT_1,
  cat_id: 'cat-beta',
  display_name: 'Beta Coder',
  model: 'claude-sonnet',
}

const PAUSED_CAT = {
  ...ACTIVE_CAT_1,
  cat_id: 'cat-paused',
  display_name: 'Paused Cat',
  state: 'paused' as const,
}

const SAMPLE_GROUP = {
  group_id: 'grp-research',
  title: 'Research Squad',
  state: 'active' as const,
  max_hops: 3,
  allow_broadcast: false,
  created_at: '2026-12-17T00:00:00Z',
  updated_at: '2026-12-17T00:00:00Z',
}

function setupElectronWithCats(sessions: SessionSummary[] = [SAMPLE_SESSION]) {
  ;(window as unknown as { electronAPI: unknown }).electronAPI = {
    listSessions: vi.fn().mockResolvedValue(sessions),
    cats: {
      ensureStarted: vi.fn().mockResolvedValue({ state: 'ready' }),
      getStatus: vi.fn().mockResolvedValue({ state: 'ready' }),
      request: vi.fn(),
    },
  }
}

describe('Phase 3 Slice P3-1: Session Handoff & Sidebar Bots Tree', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()

    mockCatsApi.listCats.mockResolvedValue({
      items: [ACTIVE_CAT_1, ACTIVE_CAT_2, PAUSED_CAT],
      count: 3,
    })
    mockCatsApi.listGroups.mockResolvedValue({
      groups: [SAMPLE_GROUP],
      count: 1,
    })
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: SAMPLE_GROUP,
      members: [],
      messages: [],
    })
    mockCatsApi.listCatDispatches.mockResolvedValue({ dispatches: [] })
    mockCatsApi.createWorkspaceBinding.mockResolvedValue({
      binding: {
        binding_id: 'bind-1',
        cat_id: 'cat-beta',
        repo_path: SAMPLE_SESSION.workspacePath,
        base_ref: null,
      },
    })
    mockCatsApi.listWorkspaceBindings.mockResolvedValue({
      bindings: [
        {
          binding_id: 'bind-alpha',
          cat_id: 'cat-alpha',
          repo_path: 'D:\\repo\\alpha-ws',
          base_ref: 'main',
        },
      ],
    })
    mockCatsApi.updateCatConfig.mockResolvedValue({
      cat: { ...ACTIVE_CAT_1, display_name: 'Alpha Renamed', config_version: 2 },
    })
    mockCatsApi.pauseCat.mockImplementation(async (catId: string) => ({
      cat: { ...(catId === 'cat-paused' ? PAUSED_CAT : ACTIVE_CAT_1), state: 'paused' },
    }))
    mockCatsApi.resumeCat.mockImplementation(async (catId: string) => ({
      cat: { ...(catId === 'cat-paused' ? PAUSED_CAT : ACTIVE_CAT_1), state: 'active' },
    }))
    mockCatsApi.deleteCat.mockImplementation(async (catId: string) => ({
      deleted: true,
      cat_id: catId,
      state: 'retired',
    }))
    mockCatsApi.archiveGroup.mockResolvedValue({
      group: { ...SAMPLE_GROUP, state: 'archived' },
    })
    mockCatsApi.sendChatMessage.mockResolvedValue({
      user_message: { message_id: 'm1', content: 'ok' },
      assistant_message: { message_id: 'm2', content: '' },
      run: { run_id: 'r1', status: 'queued' },
    })
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [],
      active_run: null,
    })
    mockCatsApi.getModels.mockResolvedValue({
      providers: [],
      models: [],
      efforts: ['low', 'medium', 'high', 'max'],
      permission_modes: ['read_only', 'controlled', 'workspace_write'],
      trace: { correlation_id: 'c1' },
    })
    mockCatsApi.createCat.mockResolvedValue({
      cat: { ...ACTIVE_CAT_1, cat_id: 'cat-gamma', display_name: 'Gamma New' },
    })
    mockCatsApi.writeSoul.mockResolvedValue({ version: 1 })
    mockCatsApi.postGroupMessage.mockResolvedValue({
      message: { message_id: 'gm-default', body: 'ok' },
      deliveries: [],
      blocked: [],
    })
    mockCatsMetaApi.upsertCatMeta.mockResolvedValue({
      cat_id: 'cat-gamma',
      avatar_hash: 'preset:cat-nova',
    })
    mockCatsMetaApi.uploadAvatar.mockResolvedValue({
      avatar_hash: 'avatar-hash',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,AA==',
    })

    mockCatsRelayApi.isAvailable.mockReturnValue(false)
    mockCatsRelayApi.getPrefs.mockResolvedValue(null)
    mockCatsRelayApi.listTurns.mockResolvedValue([])
    mockCatsApprovalApi.listPending.mockResolvedValue([])
    mockCatsApprovalApi.onUpdated.mockReturnValue(() => {})
    mockCatsMetaApi.isAvailable.mockReturnValue(true)
    mockCatsMetaApi.listCatMeta.mockResolvedValue([
      {
        cat_id: 'cat-alpha',
        avatar_hash: 'preset:cat-researcher',
        template_id: null,
        template_version: null,
        role_description: 'Researcher',
        soul_pending: 0,
        updated_at: '2026-12-17T00:00:00Z',
      },
    ])
    mockCatsMetaApi.listTemplates.mockResolvedValue({ builtIn: [], custom: [] })
    mockCatsMetaApi.listGroupMeta.mockResolvedValue([])
    mockCatsMetaApi.deleteCatMeta.mockResolvedValue(true)
    mockCatsMetaApi.deleteGroupMeta.mockResolvedValue(true)
    mockCatsMetaApi.reconcileOrphans.mockResolvedValue({ removed: [] })
    mockCatsMetaApi.listGroupUserMessages.mockResolvedValue([])
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it('right-clicks a session -> Hand off to Cat -> binds workspace, sends chat message, and navigates to chat tab', async () => {
    setupElectronWithCats()
    const onNavigateCats = vi.fn()

    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={onNavigateCats}
      />
    )

    const sessionRow = await screen.findByText('Analyze RNA-seq pipeline')
    fireEvent.contextMenu(sessionRow)

    expect(screen.getByTestId('sidebar-session-context-menu')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('sidebar-session-context-menu')).toBeNull()

    // Re-open and click Hand off to Cat...
    fireEvent.contextMenu(sessionRow)
    fireEvent.click(screen.getByTestId('sidebar-handoff-to-cat'))

    expect(screen.getByTestId('cat-handoff-modal')).toBeTruthy()

    // Active cats loaded, paused cat excluded
    await screen.findByTestId('cat-handoff-option-cat-alpha')
    expect(screen.getByTestId('cat-handoff-option-cat-beta')).toBeTruthy()
    expect(screen.queryByTestId('cat-handoff-option-cat-paused')).toBeNull()

    // Message pre-filled with title, workspacePath, and summary
    const textarea = screen.getByTestId('cat-handoff-message') as HTMLTextAreaElement
    expect(textarea.value).toContain('Analyze RNA-seq pipeline')
    expect(textarea.value).toContain('D:\\repo\\rna-seq')
    expect(textarea.value).toContain('Check alignment QC metrics')

    // Select Beta Coder and confirm
    fireEvent.click(screen.getByTestId('cat-handoff-option-cat-beta'))
    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => {
      expect(mockCatsApi.createWorkspaceBinding).toHaveBeenCalledWith('cat-beta', {
        repo_path: 'D:\\repo\\rna-seq',
      })
      expect(mockCatsApi.sendChatMessage).toHaveBeenCalledWith(
        'cat-beta',
        expect.objectContaining({
          content: expect.stringContaining('Analyze RNA-seq pipeline'),
          client_message_id: expect.any(String),
        })
      )
      expect(onNavigateCats).toHaveBeenCalledWith({
        view: 'cats',
        catId: 'cat-beta',
        tab: 'chat',
      })
    })
  })

  it('still completes handoff when workspace binding fails (best-effort)', async () => {
    setupElectronWithCats()
    mockCatsApi.createWorkspaceBinding.mockRejectedValueOnce(new Error('already bound'))
    const onNavigateCats = vi.fn()

    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={onNavigateCats}
      />
    )

    const sessionRow = await screen.findByText('Analyze RNA-seq pipeline')
    fireEvent.contextMenu(sessionRow)
    fireEvent.click(screen.getByTestId('sidebar-handoff-to-cat'))
    await screen.findByTestId('cat-handoff-option-cat-alpha')
    fireEvent.click(screen.getByTestId('cat-handoff-confirm'))

    await waitFor(() => {
      expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1)
      expect(onNavigateCats).toHaveBeenCalledWith({
        view: 'cats',
        catId: 'cat-alpha',
        tab: 'chat',
      })
    })
  })

  it('renders Bots above sessions, toggles collapsible search, renders rich group/cat previews, and navigates on +, group, and cat chat clicks', async () => {
    setupElectronWithCats()
    const recentIso = new Date(Date.now() - 5 * 60_000).toISOString()
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: SAMPLE_GROUP,
      members: [
        {
          group_id: 'grp-research',
          cat_id: 'cat-alpha',
          role: 'owner',
          state: 'active',
          joined_at: recentIso,
          updated_at: recentIso,
        },
        {
          group_id: 'grp-research',
          cat_id: 'cat-beta',
          role: 'member',
          state: 'active',
          joined_at: recentIso,
          updated_at: recentIso,
        },
      ],
      messages: [
        {
          message_id: 'gm-1',
          group_id: 'grp-research',
          sender_cat_id: 'cat-alpha',
          body: 'Let us check QC metrics',
          mentions: [],
          delivered_to: ['cat-beta'],
          hop_count: 1,
          lineage_id: 'lin-1',
          parent_message_id: null,
          created_at: recentIso,
        },
      ],
    })
    mockCatsApi.getChatMessages.mockImplementation(async (catId: string) => ({
      generation: 1,
      messages:
        catId === 'cat-alpha'
          ? [
              {
                message_id: 'cm-1',
                cat_id: 'cat-alpha',
                generation: 1,
                role: 'assistant',
                client_message_id: null,
                run_id: null,
                status: 'completed',
                content: 'Alignment QC looks clean',
                checkpoint_seq: 1,
                created_at: recentIso,
                updated_at: recentIso,
              },
            ]
          : [],
      active_run: null,
    }))
    const onNavigateCats = vi.fn()

    const { container } = render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={onNavigateCats}
      />
    )

    const botsSection = screen.getByTestId('sidebar-bots-section')
    const sessionsEl = container.querySelector('.ns-sessions')
    expect(botsSection).toBeTruthy()
    expect(sessionsEl).toBeTruthy()
    // Bots section is positioned above sessions list
    expect(botsSection.compareDocumentPosition(sessionsEl!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    await screen.findByTestId('sidebar-bot-cat-cat-alpha')
    expect(screen.getByTestId('sidebar-bot-cat-cat-beta')).toBeTruthy()
    expect(screen.getByTestId('sidebar-cat-group-grp-research')).toBeTruthy()

    // Group clustered avatars & latest message preview
    await screen.findByTestId('sidebar-cat-group-cluster-grp-research')
    expect(screen.getByText(/2 (members|位成员).*Alpha Scholar: Let us check QC metrics/)).toBeTruthy()

    // Cat latest message preview & Home Chat sub-row with relative timestamp
    await screen.findByText('Alignment QC looks clean')
    const catChatBtn = screen.getByTestId('sidebar-bot-cat-chat-cat-alpha')
    expect(catChatBtn.textContent).toMatch(/主聊天|Home Chat/)
    expect(catChatBtn.textContent).toMatch(/5分钟|5m/)

    // Collapsible search toggle: hidden initially, opens on click, filters, and closes on second click
    expect(screen.queryByTestId('sidebar-bots-search')).toBeNull()
    fireEvent.click(screen.getByTestId('sidebar-bots-search-toggle'))
    const searchInput = screen.getByTestId('sidebar-bots-search')
    fireEvent.change(searchInput, { target: { value: 'Beta' } })
    expect(screen.queryByTestId('sidebar-bot-cat-cat-alpha')).toBeNull()
    expect(screen.getByTestId('sidebar-bot-cat-cat-beta')).toBeTruthy()
    expect(screen.queryByTestId('sidebar-cat-group-grp-research')).toBeNull()

    // Toggle search closed -> clears filter and restores all items
    fireEvent.click(screen.getByTestId('sidebar-bots-search-toggle'))
    expect(screen.queryByTestId('sidebar-bots-search')).toBeNull()
    expect(screen.getByTestId('sidebar-cat-group-grp-research')).toBeTruthy()

    // Click "+" -> opens popover menu -> click "New Cat" -> opens the lightweight centered New Cat modal
    fireEvent.click(screen.getByTestId('sidebar-bots-add'))
    expect(screen.getByTestId('sidebar-bots-add-menu')).toBeTruthy()
    fireEvent.click(screen.getByTestId('sidebar-bots-menu-new-cat'))
    const newCatModal = await screen.findByTestId('new-cat-modal')
    expect(newCatModal.getAttribute('role')).toBe('dialog')
    expect(onNavigateCats).not.toHaveBeenCalled()

    // Fill name + SOUL and submit with Ctrl+Enter -> creates Cat then opens its native cat_chat tab
    fireEvent.change(screen.getByTestId('new-cat-name'), { target: { value: 'Gamma New' } })
    fireEvent.change(screen.getByTestId('new-cat-soul'), { target: { value: 'Helpful gamma.' } })
    fireEvent.keyDown(screen.getByTestId('new-cat-name'), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onNavigateCats).toHaveBeenLastCalledWith({
      view: 'cats',
      catId: 'cat-gamma',
      tab: 'chat',
      title: 'Gamma New',
    }))
    expect(mockCatsApi.createCat).toHaveBeenCalledWith(expect.objectContaining({
      display_name: 'Gamma New',
      permission_mode: 'controlled',
    }))
    expect(mockCatsApi.writeSoul).toHaveBeenCalledWith(expect.objectContaining({ text: 'Helpful gamma.' }))
    expect(screen.queryByTestId('new-cat-modal')).toBeNull()

    // Click Group -> target carries groupId + title (App opens native cat_group_chat tab)
    fireEvent.click(screen.getByTestId('sidebar-cat-group-grp-research'))
    expect(onNavigateCats).toHaveBeenLastCalledWith({
      view: 'cats',
      groupId: 'grp-research',
      title: 'Research Squad',
    })

    // Click Cat Main chat sub-row -> catId, tab: 'chat', title
    fireEvent.click(screen.getByTestId('sidebar-bot-cat-chat-cat-alpha'))
    expect(onNavigateCats).toHaveBeenLastCalledWith({
      view: 'cats',
      catId: 'cat-alpha',
      tab: 'chat',
      title: 'Alpha Scholar',
    })

    // Click Cat row itself -> catId, tab: 'chat', title
    fireEvent.click(screen.getByText('Alpha Scholar'))
    expect(onNavigateCats).toHaveBeenLastCalledWith({
      view: 'cats',
      catId: 'cat-alpha',
      tab: 'chat',
      title: 'Alpha Scholar',
    })
  })

  it('aggregates the newest group reply into the Cat sidebar preview when newer than the main chat', async () => {
    setupElectronWithCats()
    const mainIso = new Date(Date.now() - 10 * 60_000).toISOString()
    const groupIso = new Date(Date.now() - 60_000).toISOString()
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: SAMPLE_GROUP,
      members: [
        {
          group_id: 'grp-research',
          cat_id: 'cat-alpha',
          role: 'owner',
          state: 'active',
          joined_at: mainIso,
          updated_at: mainIso,
        },
      ],
      messages: [
        {
          message_id: 'gm-human-mask',
          group_id: 'grp-research',
          sender_cat_id: 'cat-alpha',
          body: 'human message should not show',
          mentions: [],
          delivered_to: [],
          hop_count: 0,
          lineage_id: 'lin-h',
          parent_message_id: null,
          created_at: new Date(Date.now() - 30_000).toISOString(),
        },
        {
          message_id: 'gm-group-newest',
          group_id: 'grp-research',
          sender_cat_id: 'cat-alpha',
          body: 'Group-only newest reply summary',
          mentions: [],
          delivered_to: [],
          hop_count: 0,
          lineage_id: 'lin-g',
          parent_message_id: null,
          created_at: groupIso,
        },
      ],
    })
    mockCatsMetaApi.listGroupUserMessages.mockResolvedValue(['gm-human-mask'])
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        {
          message_id: 'cm-old',
          cat_id: 'cat-alpha',
          generation: 1,
          role: 'assistant',
          client_message_id: null,
          run_id: null,
          status: 'completed',
          content: 'Main chat older reply',
          checkpoint_seq: 1,
          created_at: mainIso,
          updated_at: mainIso,
        },
      ],
      active_run: null,
    })

    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={vi.fn()}
      />
    )

    await waitFor(() =>
      expect(screen.getByTestId('sidebar-bot-preview-cat-alpha').textContent).toBe(
        'Research Squad · Group-only newest reply summary'
      )
    )
    expect(screen.queryByTestId('sidebar-bot-preview-cat-alpha').textContent).not.toContain(
      'human message should not show'
    )
  })

  it('renders first-class sidebar-cat-group entry with member Needs You badge and opens the group on click', async () => {
    setupElectronWithCats()
    const recentIso = new Date(Date.now() - 60_000).toISOString()
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: SAMPLE_GROUP,
      members: [
        {
          group_id: 'grp-research',
          cat_id: 'cat-alpha',
          role: 'owner',
          state: 'active',
          joined_at: recentIso,
          updated_at: recentIso,
        },
        {
          group_id: 'grp-research',
          cat_id: 'cat-beta',
          role: 'member',
          state: 'active',
          joined_at: recentIso,
          updated_at: recentIso,
        },
      ],
      messages: [],
    })
    mockCatsApprovalApi.listPending.mockResolvedValue([
      {
        approval_id: 'appr-group-1',
        run_id: 'run-group-1',
        cat_id: 'cat-beta',
        tool_call_id: 'tool-1',
        tool_name: 'AskUserQuestion',
        normalized_args_hash: 'hash',
        workspace_path: 'D:\\repo\\rna-seq',
        permission_mode: 'controlled',
        args_preview: 'Question waiting',
        tool_args: { questions: [{ question: 'Continue?', header: 'Decision', options: [{ label: 'Yes', description: 'Go' }] }] },
        created_at: Date.now(),
        expires_at: Date.now() + 60_000,
        status: 'pending',
      },
    ])
    const onNavigateCats = vi.fn()

    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={onNavigateCats}
      />
    )

    const groupRow = await screen.findByTestId('sidebar-cat-group-grp-research')
    await waitFor(() =>
      expect(screen.getByTestId('sidebar-cat-group-needs-you-grp-research').textContent).toBe('1')
    )
    fireEvent.click(groupRow)
    expect(onNavigateCats).toHaveBeenCalledWith({
      view: 'cats',
      groupId: 'grp-research',
      title: 'Research Squad',
    })
  })

  it('stays safe and omits Bots section when window.electronAPI.cats is undefined', () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
    render(<Sidebar workspace="D:\\repo\\rna-seq" onNewConversation={() => {}} />)

    expect(mockCatsApi.isAvailable).toHaveBeenCalled()
    expect(screen.queryByTestId('sidebar-bots-section')).toBeNull()
    expect(mockCatsApi.listCats).not.toHaveBeenCalled()
  })

  it('gates the Bots section through catsApi.isAvailable() even when a raw bridge exists', async () => {
    setupElectronWithCats()
    mockCatsApi.isAvailable.mockReturnValue(false)
    try {
      render(<Sidebar workspace="D:\\repo\\rna-seq" onNewConversation={() => {}} />)
      await act(async () => {})

      expect(mockCatsApi.isAvailable).toHaveBeenCalled()
      expect(screen.queryByTestId('sidebar-bots-section')).toBeNull()
      expect(mockCatsApi.listCats).not.toHaveBeenCalled()
    } finally {
      mockCatsApi.isAvailable.mockImplementation(() =>
        Boolean((window as unknown as { electronAPI?: { cats?: unknown } }).electronAPI?.cats)
      )
    }
  })

  it('O3-M CatsWorkbench renders native full-screen chat routes and retires the 7-tab workbench', async () => {
    setupElectronWithCats()

    const { rerender } = render(
      <CatsWorkbench
        navigationTarget={{ key: 1, view: 'cats', catId: 'cat-beta', tab: 'chat' }}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('cats-fullbleed-chat')).toBeTruthy()
      expect(screen.getByTestId('cat-home-chat')).toBeTruthy()
      expect(screen.getByText('Beta Coder')).toBeTruthy()
    })
    expect(screen.queryByText('Cats Workbench')).toBeNull()
    expect(screen.queryByTestId('cats-config-version')).toBeNull()
    expect(screen.queryByTestId('sidebar-view-groups')).toBeNull()

    const groupTarget: CatsNavigationTarget = {
      key: 2,
      view: 'groups',
      groupId: 'grp-research',
      title: 'Research Squad',
    }
    rerender(<CatsWorkbench navigationTarget={groupTarget} />)

    await waitFor(() => {
      expect(screen.getByTestId('cats-fullbleed-group-chat')).toBeTruthy()
      expect(screen.getByTestId('cat-group-home-chat')).toBeTruthy()
      expect(mockCatsApi.getGroupDetail).toHaveBeenCalledWith('grp-research')
    })
    expect(screen.queryByTestId('cat-groups-panel')).toBeNull()
    expect(screen.queryByTestId('group-create-form')).toBeNull()
    expect(screen.queryByTestId('group-relay-mode-bar')).toBeNull()
  })

  it('O3-N removes the redundant top-level Cats nav while keeping per-Cat chat rows', async () => {
    setupElectronWithCats()
    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={() => {}}
      />
    )
    await screen.findByTestId('sidebar-bot-cat-cat-alpha')
    expect(screen.queryByTestId('nav-cats')).toBeNull()
    fireEvent.click(screen.getByTestId('nav-customize-trigger'))
    expect(screen.queryByTestId('nav-toggle-cats')).toBeNull()
    // 单个 Cat 的主聊天行仍在，可由它直达原生聊天/设置。
    expect(screen.getByTestId('sidebar-bot-cat-chat-cat-alpha')).toBeTruthy()
  })

  it('O3-M CatsWorkbench shows a clean zero-Cat empty state whose button opens NewCatModal', async () => {
    setupElectronWithCats()
    mockCatsApi.listCats.mockResolvedValue({ items: [], count: 0 })

    render(<CatsWorkbench navigationTarget={{ key: 1, view: 'cats' }} />)

    const empty = await screen.findByTestId('cats-empty-state')
    expect(empty.textContent).toContain('还没有 Cat')
    expect(screen.queryByText('Cats Workbench')).toBeNull()
    fireEvent.click(screen.getByTestId('cats-empty-new-cat'))
    await screen.findByTestId('new-cat-modal')
  })

  it('supports Bot right-click context menu actions, status indicators, and hides retired cats', async () => {
    setupElectronWithCats()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    mockCatsApi.listCats.mockResolvedValue({
      items: [
        ACTIVE_CAT_1,
        PAUSED_CAT,
        { ...ACTIVE_CAT_1, cat_id: 'cat-retired', display_name: 'Retired Cat', state: 'retired' as const },
      ],
      count: 3,
    })

    const onNavigateCats = vi.fn()
    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={onNavigateCats}
      />
    )

    const alphaRow = await screen.findByTestId('sidebar-bot-cat-cat-alpha')
    expect(screen.getByTestId('sidebar-bot-paused-cat-paused')).toBeTruthy()
    expect(screen.queryByTestId('sidebar-bot-cat-cat-retired')).toBeNull()

    // Right-click Bot -> all 7 menu items present
    fireEvent.contextMenu(alphaRow)
    expect(screen.getByTestId('sidebar-bot-context-menu')).toBeTruthy()
    expect(screen.getByTestId('bot-ctx-settings')).toBeTruthy()
    expect(screen.getByTestId('bot-ctx-rename')).toBeTruthy()
    expect(screen.getByTestId('bot-ctx-toggle-pause')).toBeTruthy()
    expect(screen.getByTestId('bot-ctx-copy-path')).toBeTruthy()
    expect(screen.getByTestId('bot-ctx-toggle-unread')).toBeTruthy()
    expect(screen.getByTestId('bot-ctx-toggle-mute')).toBeTruthy()
    expect(screen.getByTestId('bot-ctx-delete')).toBeTruthy()

    // 1) O3-M: Cat 设置... routes to the native Cat chat AND dispatches the direct sidebar settings signal.
    const settingsEvents: Array<{ catId?: string; title?: string }> = []
    const settingsListener = (event: Event) => {
      settingsEvents.push((event as CustomEvent<{ catId?: string; title?: string }>).detail)
    }
    window.addEventListener('cats:open-cat-settings', settingsListener)
    fireEvent.click(screen.getByTestId('bot-ctx-settings'))
    expect(onNavigateCats).toHaveBeenLastCalledWith({
      view: 'cats',
      catId: 'cat-alpha',
      tab: 'chat',
      title: 'Alpha Scholar',
    })
    expect(onNavigateCats).not.toHaveBeenCalledWith(expect.objectContaining({ tab: 'config' }))
    expect(settingsEvents).toEqual([{ catId: 'cat-alpha', title: 'Alpha Scholar' }])
    window.removeEventListener('cats:open-cat-settings', settingsListener)

    // 2) Rename inline -> Enter -> updateCatConfig
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-rename'))
    const renameInput = screen.getByTestId('sidebar-bot-rename-input-cat-alpha') as HTMLInputElement
    fireEvent.change(renameInput, { target: { value: 'Alpha Renamed' } })
    fireEvent.keyDown(renameInput, { key: 'Enter' })
    await waitFor(() => {
      expect(mockCatsApi.updateCatConfig).toHaveBeenCalledWith('cat-alpha', {
        display_name: 'Alpha Renamed',
        expected_config_version: 1,
      })
    })

    // 3) Copy path -> listWorkspaceBindings -> clipboard.writeText
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-copy-path'))
    await waitFor(() => {
      expect(mockCatsApi.listWorkspaceBindings).toHaveBeenCalledWith('cat-alpha')
      expect(writeText).toHaveBeenCalledWith('D:\\repo\\alpha-ws')
    })

    // 4) Mark as unread & Mute notifications -> indicators + localStorage
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-toggle-unread'))
    expect(screen.getByTestId('sidebar-bot-unread-cat-alpha')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem('nexus_cats_unread_ids') || '[]')).toContain('cat-alpha')

    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-toggle-mute'))
    expect(screen.getByTestId('sidebar-bot-muted-cat-alpha')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem('nexus_cats_muted_ids') || '[]')).toContain('cat-alpha')

    // 5) Pause bot -> pauseCat; paused bot exposes Resume and calls resumeCat
    mockShowToast.mockClear()
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-toggle-pause'))
    await waitFor(() => {
      expect(mockCatsApi.pauseCat).toHaveBeenCalledWith('cat-alpha')
    })
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-bot-paused-cat-alpha')).toBeTruthy()
    })
    expect(mockShowToast).not.toHaveBeenCalled()
    expect(screen.getAllByTestId('sidebar-cats-feedback')).toHaveLength(1)

    const pausedRow = screen.getByTestId('sidebar-bot-cat-cat-paused')
    fireEvent.contextMenu(pausedRow)
    const resumeButton = screen.getByTestId('bot-ctx-toggle-pause') as HTMLButtonElement
    expect(resumeButton.disabled).toBe(false)
    expect(resumeButton.textContent).toMatch(/恢复 Cat|Resume bot/)
    fireEvent.click(resumeButton)
    await waitFor(() => {
      expect(mockCatsApi.resumeCat).toHaveBeenCalledWith('cat-paused')
    })
    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-bot-paused-cat-paused')).toBeNull()
    })
    expect(mockShowToast).not.toHaveBeenCalled()
    expect(screen.getAllByTestId('sidebar-cats-feedback')).toHaveLength(1)
    expect(screen.getByTestId('sidebar-cats-feedback').textContent).toContain('Cat 已恢复')

    // 6) Delete bot -> explicit confirmation (cancel is a no-op), then real deleteCat + deleteCatMeta
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-delete'))
    const deleteDialog = screen.getByTestId('sidebar-cat-delete-confirm')
    expect(deleteDialog).toBeTruthy()
    // O3H-3: copy matches soft-retire semantics, not a destructive "cannot be undone" claim.
    expect(deleteDialog.textContent).toContain('后台保留审计记录')
    expect(deleteDialog.textContent).not.toContain('不可恢复')
    expect(mockCatsApi.deleteCat).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('sidebar-cat-delete-cancel'))
    expect(screen.queryByTestId('sidebar-cat-delete-confirm')).toBeNull()
    expect(mockCatsApi.deleteCat).not.toHaveBeenCalled()
    expect(mockCatsMetaApi.deleteCatMeta).not.toHaveBeenCalled()
    expect(screen.getByTestId('sidebar-bot-cat-cat-alpha')).toBeTruthy()

    const inventoryEvents: Event[] = []
    const inventoryListener = (event: Event) => inventoryEvents.push(event)
    window.addEventListener('cats:inventory-changed', inventoryListener)
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-delete'))
    fireEvent.click(screen.getByTestId('sidebar-cat-confirm-delete'))
    await waitFor(() => {
      expect(mockCatsApi.deleteCat).toHaveBeenCalledWith('cat-alpha')
      expect(mockCatsMetaApi.deleteCatMeta).toHaveBeenCalledWith('cat-alpha')
    })
    window.removeEventListener('cats:inventory-changed', inventoryListener)
    expect(mockCatsApi.pauseCat).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-bot-cat-cat-alpha')).toBeNull()
    })
    expect(screen.queryByTestId('sidebar-cat-delete-confirm')).toBeNull()
    expect(inventoryEvents.some(event => (event as CustomEvent).detail?.catId === 'cat-alpha')).toBe(true)
  })

  it('shows a real error and keeps the Cat when delete fails, without calling deleteCatMeta', async () => {
    setupElectronWithCats()
    mockCatsApi.deleteCat.mockRejectedValueOnce(new Error('delete exploded'))
    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={vi.fn()}
      />
    )

    const alphaRow = await screen.findByTestId('sidebar-bot-cat-cat-alpha')
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-delete'))
    fireEvent.click(screen.getByTestId('sidebar-cat-confirm-delete'))

    const feedback = await screen.findByTestId('sidebar-cats-feedback')
    expect(feedback.getAttribute('role')).toBe('alert')
    expect(feedback.textContent).toContain('delete exploded')
    expect(mockCatsApi.pauseCat).not.toHaveBeenCalled()
    expect(mockCatsMetaApi.deleteCatMeta).not.toHaveBeenCalled()
    expect(screen.getByTestId('sidebar-cat-delete-confirm')).toBeTruthy()
    expect(screen.getByTestId('sidebar-bot-cat-cat-alpha')).toBeTruthy()
  })

  it('safely exits focus when the deleted Cat is the currently focused cat_chat tab', async () => {
    setupElectronWithCats()
    let seq = 0
    const ids = {
      tab: () => `tab-del-${++seq}`,
      pane: () => `pane-del-${++seq}`,
      group: () => `grp-del-${++seq}`,
    }
    const base = createDefaultLayout({ kind: 'chat', sessionId: 'sess-1' }, ids).layout
    const withCat = openTabInLayout(
      base,
      { kind: 'cat_chat', catId: 'cat-alpha', title: 'Alpha Scholar' },
      {},
      ids
    )!
    useLayoutStore.setState({ layout: withCat })
    const deletedEvents: string[] = []
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: string }>).detail
      if (detail?.catId) deletedEvents.push(detail.catId)
    }
    window.addEventListener('cats:cat-deleted', listener)

    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={vi.fn()}
      />
    )
    const alphaRow = await screen.findByTestId('sidebar-bot-cat-cat-alpha')
    fireEvent.contextMenu(alphaRow)
    fireEvent.click(screen.getByTestId('bot-ctx-delete'))
    fireEvent.click(screen.getByTestId('sidebar-cat-confirm-delete'))

    await waitFor(() => expect(mockCatsApi.deleteCat).toHaveBeenCalledWith('cat-alpha'))
    window.removeEventListener('cats:cat-deleted', listener)
    await waitFor(() => {
      const tabs = collectAllPanes(useLayoutStore.getState().layout.root).flatMap(pane => pane.tabs)
      expect(tabs.some(tab => tab.target.kind === 'cat_chat' && tab.target.catId === 'cat-alpha')).toBe(false)
    })
    expect(deletedEvents).toContain('cat-alpha')
  })

  it('supports Group right-click context menu actions including Archive group', async () => {
    setupElectronWithCats()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const onNavigateCats = vi.fn()
    render(
      <Sidebar
        workspace="D:\\repo\\rna-seq"
        onNewConversation={() => {}}
        onNavigateCats={onNavigateCats}
      />
    )

    const groupRow = await screen.findByTestId('sidebar-cat-group-grp-research')
    fireEvent.contextMenu(groupRow)
    expect(screen.getByTestId('sidebar-group-context-menu')).toBeTruthy()
    expect(screen.getByTestId('group-ctx-open')).toBeTruthy()
    expect(screen.getByTestId('group-ctx-copy-id')).toBeTruthy()
    expect(screen.getByTestId('group-ctx-toggle-unread')).toBeTruthy()
    expect(screen.getByTestId('group-ctx-toggle-mute')).toBeTruthy()
    expect(screen.getByTestId('group-ctx-archive')).toBeTruthy()

    // Copy group ID
    fireEvent.click(screen.getByTestId('group-ctx-copy-id'))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('grp-research')
    })

    // Unread & mute indicators
    fireEvent.contextMenu(groupRow)
    fireEvent.click(screen.getByTestId('group-ctx-toggle-unread'))
    expect(screen.getByTestId('sidebar-group-unread-grp-research')).toBeTruthy()

    fireEvent.contextMenu(groupRow)
    fireEvent.click(screen.getByTestId('group-ctx-toggle-mute'))
    expect(screen.getByTestId('sidebar-group-muted-grp-research')).toBeTruthy()

    // Archive group
    fireEvent.contextMenu(groupRow)
    fireEvent.click(screen.getByTestId('group-ctx-archive'))
    await waitFor(() => {
      expect(mockCatsApi.archiveGroup).toHaveBeenCalledWith('grp-research')
      expect(mockCatsMetaApi.deleteGroupMeta).toHaveBeenCalledWith('grp-research')
    })
  })

  it('deduplicates and salvages cat_chat and cat_group_chat tabs in layout-model', () => {
    let seq = 0
    const ids = {
      tab: () => `tab-${++seq}`,
      pane: () => `pane-${++seq}`,
      group: () => `grp-${++seq}`,
    }

    expect(
      equalTargets(
        { kind: 'cat_chat', catId: 'cat-alpha', title: 'Alpha' },
        { kind: 'cat_chat', catId: 'cat-alpha', title: 'Alpha Renamed' }
      )
    ).toBe(true)
    expect(
      equalTargets(
        { kind: 'cat_chat', catId: 'cat-alpha' },
        { kind: 'cat_chat', catId: 'cat-beta' }
      )
    ).toBe(false)

    const initial = createDefaultLayout({ kind: 'chat', sessionId: 'sess-1' }, ids)
    const afterOpen = openTabInLayout(
      initial.layout,
      { kind: 'cat_chat', catId: 'cat-alpha', title: 'Alpha Scholar' },
      {},
      ids
    )!
    expect(collectAllPanes(afterOpen.root)[0].tabs).toHaveLength(2)

    // Opening the same cat_chat again should focus the existing tab, not duplicate it
    const afterReopen = openTabInLayout(
      afterOpen,
      { kind: 'cat_chat', catId: 'cat-alpha', title: 'Alpha Scholar' },
      {},
      ids
    )!
    const pane = collectAllPanes(afterReopen.root)[0]
    expect(pane.tabs).toHaveLength(2)
    expect(pane.focusedTabId).toBe(pane.tabs[1].tabId)

    // Persisted layout salvage preserves valid cat_chat tabs and drops invalid ones
    const salvaged = normalizeLayout(afterReopen)
    expect(salvaged).not.toBeNull()
    expect(collectAllPanes(salvaged!.root)[0].tabs.map((t) => t.target.kind)).toEqual(['chat', 'cat_chat'])

    // cat_group_chat: dedupe by groupId (title may change), persist valid and drop invalid
    expect(
      equalTargets(
        { kind: 'cat_group_chat', groupId: 'grp-research', title: 'Research Squad' },
        { kind: 'cat_group_chat', groupId: 'grp-research', title: 'Renamed Squad' }
      )
    ).toBe(true)
    expect(
      equalTargets(
        { kind: 'cat_group_chat', groupId: 'grp-research' },
        { kind: 'cat_group_chat', groupId: 'grp-other' }
      )
    ).toBe(false)

    const afterGroupOpen = openTabInLayout(
      initial.layout,
      { kind: 'cat_group_chat', groupId: 'grp-research', title: 'Research Squad' },
      {},
      ids
    )!
    const afterGroupReopen = openTabInLayout(
      afterGroupOpen,
      { kind: 'cat_group_chat', groupId: 'grp-research', title: 'Research Squad' },
      {},
      ids
    )!
    const groupTabs = collectAllPanes(afterGroupReopen.root)[0].tabs
    expect(groupTabs).toHaveLength(2)
    expect(groupTabs[1].target).toMatchObject({ kind: 'cat_group_chat', groupId: 'grp-research' })

    const raw = JSON.parse(JSON.stringify(afterGroupReopen))
    const findFirstPane = (node: any): any =>
      node?.kind === 'pane' ? node.pane : node?.group?.children?.map(findFirstPane).find(Boolean)
    const rawPane = findFirstPane(raw.root)
    rawPane.tabs.push({
      tabId: 'tab-invalid-group',
      target: { kind: 'cat_group_chat', groupId: '' },
      createdAt: Date.now(),
    })
    const salvagedGroup = normalizeLayout(raw)
    expect(salvagedGroup).not.toBeNull()
    expect(collectAllPanes(salvagedGroup!.root)[0].tabs.map((t) => t.target.kind)).toEqual([
      'chat',
      'cat_group_chat',
    ])
  })

  it('registers cat_group_chat native tab and renders CatGroupHomeChat fullscreen without management forms', async () => {
    setupElectronWithCats()
    registerBuiltinTabs()
    const recentIso = new Date().toISOString()
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: SAMPLE_GROUP,
      members: [
        {
          group_id: 'grp-research',
          cat_id: 'cat-alpha',
          role: 'owner',
          state: 'active',
          joined_at: recentIso,
          updated_at: recentIso,
        },
      ],
      messages: [
        {
          message_id: 'gm-home-1',
          group_id: 'grp-research',
          sender_cat_id: 'cat-alpha',
          body: 'Native group timeline hello',
          mentions: [],
          delivered_to: [],
          hop_count: 0,
          lineage_id: 'lin-home-1',
          parent_message_id: null,
          created_at: recentIso,
        },
      ],
    })

    expect(getTabRegistration('cat_group_chat')).toBeTruthy()
    expect(getTabTitle({ kind: 'cat_group_chat', groupId: 'grp-research', title: 'Research Squad' })).toBe(
      'Research Squad'
    )
    expect(getTabTitle({ kind: 'cat_group_chat', groupId: 'grp-research' })).toBe('Group grp-rese')

    render(
      <CatGroupChatPane
        target={{ kind: 'cat_group_chat', groupId: 'grp-research', title: 'Research Squad' }}
        active
        tabId="tab-group"
      />
    )

    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(mockCatsApi.getGroupDetail).toHaveBeenCalledWith('grp-research'))
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))
    expect(pane.className).toContain('chat-pane-container')
    expect(pane.className).toContain('ns-chat')
    expect(screen.getByTestId('chat-scroll')).toBeTruthy()
    expect(await screen.findByText('Native group timeline hello')).toBeTruthy()
    expect(screen.getAllByTestId('message-author-name').some(el => el.textContent === 'Alpha Scholar')).toBe(true)
    expect(screen.getByRole('textbox')).toBeTruthy()
    // Full-screen chat keeps native timeline + composer but hides workbench management surfaces.
    expect(screen.queryByTestId('cat-groups-panel')).toBeNull()
    expect(screen.queryByTestId('group-create-form')).toBeNull()
    expect(screen.queryByTestId('open-new-group-modal')).toBeNull()
    expect(screen.queryByTestId('dispatch-submit')).toBeNull()
  })

  it('fullscreen group chat surfaces send errors in the native chat error banner', async () => {
    setupElectronWithCats()
    registerBuiltinTabs()
    const recentIso = new Date().toISOString()
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: SAMPLE_GROUP,
      members: [
        {
          group_id: 'grp-research',
          cat_id: 'cat-alpha',
          role: 'owner',
          state: 'active',
          joined_at: recentIso,
          updated_at: recentIso,
        },
      ],
      messages: [],
    })
    mockCatsApi.postGroupMessage.mockRejectedValueOnce(new Error('group post failed: permission denied'))

    const { container } = render(
      <CatGroupChatPane
        target={{ kind: 'cat_group_chat', groupId: 'grp-research', title: 'Research Squad' }}
        active
        tabId="tab-group-feedback"
      />
    )

    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'fullscreen post retry' } })
    const sendButton = container.querySelector('.ns-send') as HTMLButtonElement
    expect(sendButton).toBeTruthy()
    fireEvent.click(sendButton)

    const alert = await screen.findByTestId('chat-error')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('group post failed: permission denied')
  })

  it('NewCatModal traps Tab/Shift+Tab focus without a cancel button', async () => {
    render(
      <>
        <button type="button" data-testid="background-action">
          Background
        </button>
        <NewCatModal onClose={vi.fn()} onCreated={vi.fn()} />
      </>
    )

    const modal = await screen.findByTestId('new-cat-modal')
    const nameInput = screen.getByTestId('new-cat-name') as HTMLInputElement
    expect(nameInput.required).toBe(true)
    expect(nameInput.getAttribute('aria-required')).toBe('true')

    const closeBtn = screen.getByTestId('new-cat-close') as HTMLButtonElement
    const submitBtn = screen.getByTestId('new-cat-submit') as HTMLButtonElement
    const backgroundAction = screen.getByTestId('background-action') as HTMLButtonElement
    expect(screen.queryByTestId('new-cat-cancel')).toBeNull()

    fireEvent.change(nameInput, { target: { value: 'Focus Trap Cat' } })
    expect(submitBtn.disabled).toBe(false)

    closeBtn.focus()
    fireEvent.keyDown(closeBtn, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(submitBtn)
    expect(modal.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(backgroundAction)

    submitBtn.focus()
    fireEvent.keyDown(submitBtn, { key: 'Tab' })
    expect(document.activeElement).toBe(closeBtn)
    expect(modal.contains(document.activeElement)).toBe(true)

    closeBtn.focus()
    fireEvent.keyDown(closeBtn, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(submitBtn)
    expect(modal.contains(document.activeElement)).toBe(true)
  })

  it('O3-O NewCatModal matches Orca 1:1: hero avatar popover, clean fields, columns, capsule bind, template menu and create shortcut', async () => {
    mockCatsMetaApi.listTemplates.mockResolvedValueOnce({
      builtIn: [
        {
          id: 'research-assistant',
          version: '1.0.0',
          name: { zh: '科研文献助手', en: 'Research Assistant' },
          description: { zh: '', en: '' },
          soulPrompt: { zh: '科研角色描述', en: 'Research persona' },
          defaultEffort: 'high',
          presetAvatarId: 'cat-researcher',
        },
      ],
      custom: [],
    })
    const onCreated = vi.fn()
    render(
      <NewCatModal
        onClose={vi.fn()}
        onCreated={onCreated}
        availableProjects={[{ id: 'rna', name: 'RNA Project', path: 'D:\\repo\\rna' }]}
      />
    )
    const modal = await screen.findByTestId('new-cat-modal')

    // 1. Minimal title row + faint close.
    expect(modal.textContent).toContain('新建 Cat')
    expect(screen.getByTestId('new-cat-close')).toBeTruthy()

    // 2. Hero: 64px avatar + pencil button; main UI has NO flat preset list/upload box/format hint.
    const hero = screen.getByTestId('new-cat-avatar-hero')
    expect(hero.querySelector('[data-testid^="cat-avatar-preset-"]')).toBeTruthy()
    expect(screen.getByTestId('new-cat-avatar-trigger')).toBeTruthy()
    expect(screen.getByTestId('new-cat-avatar-edit')).toBeTruthy()
    expect(screen.queryByTestId('new-cat-avatar-preset-list')).toBeNull()
    expect(screen.queryByTestId('new-cat-avatar-upload')).toBeNull()
    expect(modal.textContent).not.toContain('PNG, JPEG, or WebP')

    fireEvent.click(screen.getByTestId('new-cat-avatar-trigger'))
    const avatarPopover = await screen.findByTestId('new-cat-avatar-popover')
    const presetList = screen.getByTestId('new-cat-avatar-preset-list')
    const presetButtons = Array.from(presetList.querySelectorAll('button'))
    expect(presetButtons).toHaveLength(6)
    expect(presetButtons.filter(b => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1)
    expect(screen.getByTestId('new-cat-avatar-upload').getAttribute('accept')).toBe(
      'image/png,image/jpeg,image/webp'
    )
    expect(avatarPopover.textContent).toContain('上传自定义头像')
    expect(avatarPopover.textContent).toContain('2 MB')

    const otherPreset = presetButtons.find(b => b.getAttribute('aria-pressed') !== 'true')!
    fireEvent.click(otherPreset)
    expect(screen.queryByTestId('new-cat-avatar-popover')).toBeNull()
    expect(screen.queryByTestId('new-cat-avatar-preset-list')).toBeNull()
    expect(hero.querySelectorAll('[data-testid^="cat-avatar-preset-"]')).toHaveLength(1)

    // Large borderless name input + clean role textarea.
    const nameInput = screen.getByTestId('new-cat-name') as HTMLInputElement
    expect(nameInput.placeholder).toBe('名称')
    expect(nameInput.className).toContain('text-xl')
    expect(nameInput.className).toContain('font-semibold')
    expect(nameInput.className).toContain('border-transparent')
    expect(nameInput.className).toContain('focus:outline-none')
    const soulInput = screen.getByTestId('new-cat-soul') as HTMLTextAreaElement
    expect(soulInput.placeholder).toBe('它是谁，负责做什么')
    expect(modal.textContent).not.toContain('角色描述')

    // 4. Two-column compact row: computer + agent model selector.
    const computer = screen.getByTestId('new-cat-computer')
    expect(computer.textContent).toContain('本地 Windows')
    expect(screen.getByText('电脑')).toBeTruthy()
    expect(screen.getByText('智能体')).toBeTruthy()
    expect(
      screen.queryByTestId('new-cat-model') ?? screen.queryByTestId('new-cat-model-status')
    ).toBeTruthy()

    // No Cat ID input on the clean main view.
    expect(screen.queryByTestId('new-cat-id')).toBeNull()
    expect(modal.textContent).not.toContain('新 Cat ID')

    // 5. Dashed capsule bind button: exactly one icon plus, no literal "+".
    const bindToggle = screen.getByTestId('new-cat-bind-toggle')
    expect(bindToggle.textContent?.replace(/\s+/g, '')).toBe('关联到项目')
    expect(bindToggle.textContent).not.toContain('+')
    expect(bindToggle.className).toContain('border-dashed')
    expect(bindToggle.className).toContain('rounded-full')
    expect(bindToggle.querySelectorAll('svg')).toHaveLength(1)
    fireEvent.click(bindToggle)
    expect(await screen.findByTestId('new-cat-project-picker')).toBeTruthy()
    fireEvent.click(await screen.findByTestId('new-cat-project-option-rna'))
    expect(screen.getByTestId('new-cat-project-selected').textContent).toContain('D:\\repo\\rna')

    // 6. Footer: template popover fills name/soul/avatar; create button carries Ctrl ↵ badge; no cancel.
    expect(screen.queryByTestId('new-cat-cancel')).toBeNull()
    expect(modal.textContent).not.toContain('Ctrl+Enter')
    const templateTrigger = screen.getByTestId('new-cat-template')
    expect(templateTrigger.textContent).toContain('模板')
    fireEvent.click(templateTrigger)
    expect(await screen.findByTestId('new-cat-template-menu')).toBeTruthy()
    fireEvent.click(await screen.findByTestId('new-cat-template-option-research-assistant'))
    expect(screen.queryByTestId('new-cat-template-menu')).toBeNull()
    expect(nameInput.value).toBe('科研文献助手')
    expect(soulInput.value).toBe('科研角色描述')
    expect(
      hero.querySelector('[data-testid="cat-avatar-preset-cat-researcher"]')
    ).toBeTruthy()

    const submitBtn = screen.getByTestId('new-cat-submit')
    expect(submitBtn.textContent).toContain('创建')
    expect(screen.getByTestId('new-cat-submit-shortcut').textContent).toBe('Ctrl ↵')
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)
    await waitFor(() => expect(onCreated).toHaveBeenCalled())
  })

  it('O3-Q NewCatModal closes popovers outside/Esc without losing draft, keeps menus mutually exclusive, and adapts shortcut per platform', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform')
    Object.defineProperty(window.navigator, 'platform', { value: 'Win32', configurable: true })
    try {
      const onClose = vi.fn()
      const { unmount } = render(<NewCatModal onClose={onClose} onCreated={vi.fn()} />)
      await screen.findByTestId('new-cat-modal')
      const modal = screen.getByTestId('new-cat-modal')
      const nameInput = screen.getByTestId('new-cat-name') as HTMLInputElement
      fireEvent.change(nameInput, { target: { value: 'Draft Cat' } })

      // O-5: duplicate border-transparent class token removed.
      expect(nameInput.className.split(/\s+/).filter(c => c === 'border-transparent')).toHaveLength(1)
      expect(screen.getByTestId('new-cat-submit-shortcut').textContent).toBe('Ctrl ↵')

      // O-2: mutual exclusion between avatar popover and template menu.
      fireEvent.click(screen.getByTestId('new-cat-avatar-trigger'))
      expect(await screen.findByTestId('new-cat-avatar-popover')).toBeTruthy()
      fireEvent.click(screen.getByTestId('new-cat-template'))
      expect(screen.queryByTestId('new-cat-avatar-popover')).toBeNull()
      expect(await screen.findByTestId('new-cat-template-menu')).toBeTruthy()
      fireEvent.click(screen.getByTestId('new-cat-avatar-edit'))
      expect(await screen.findByTestId('new-cat-avatar-popover')).toBeTruthy()
      expect(screen.queryByTestId('new-cat-template-menu')).toBeNull()

      // Clicking inside keeps it open; clicking outside closes it.
      fireEvent.mouseDown(screen.getByTestId('new-cat-avatar-popover'))
      expect(screen.getByTestId('new-cat-avatar-popover')).toBeTruthy()
      fireEvent.mouseDown(document.body)
      await waitFor(() => expect(screen.queryByTestId('new-cat-avatar-popover')).toBeNull())
      expect(onClose).not.toHaveBeenCalled()
      expect(nameInput.value).toBe('Draft Cat')

      // O-2: Esc closes template menu first, second Esc closes the modal.
      fireEvent.click(screen.getByTestId('new-cat-template'))
      expect(await screen.findByTestId('new-cat-template-menu')).toBeTruthy()
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId('new-cat-template-menu')).toBeNull())
      expect(modal.isConnected).toBe(true)
      expect(onClose).not.toHaveBeenCalled()
      expect(nameInput.value).toBe('Draft Cat')
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)
      unmount()

      // O-3: macOS shows ⌘ ↵.
      Object.defineProperty(window.navigator, 'platform', { value: 'MacIntel', configurable: true })
      render(<NewCatModal onClose={vi.fn()} onCreated={vi.fn()} />)
      await screen.findByTestId('new-cat-modal')
      expect(screen.getByTestId('new-cat-submit-shortcut').textContent).toBe('⌘ ↵')
    } finally {
      if (originalPlatform) {
        Object.defineProperty(window.navigator, 'platform', originalPlatform)
      }
    }
  })

  it('NewCatModal auto-binds the first available provider/account/model and effort from the catalog', async () => {
    mockCatsApi.getModels.mockResolvedValueOnce({
      providers: [
        { provider: 'deepseek', provider_account_id: 'acct-main', available: true },
        { provider: 'offline-provider', provider_account_id: null, available: false },
      ],
      models: [
        {
          model: 'deepseek-chat',
          display_name: 'DeepSeek Chat',
          provider: 'deepseek',
          provider_account_id: 'acct-main',
          supported_efforts: ['medium', 'high'],
          supports_streaming: true,
          supports_tools: true,
          context_window: 64000,
          available: true,
        },
        {
          model: 'deepseek-reasoner',
          display_name: 'DeepSeek Reasoner',
          provider: 'deepseek',
          provider_account_id: 'acct-main',
          supported_efforts: ['high', 'max'],
          supports_streaming: true,
          supports_tools: true,
          context_window: 64000,
          available: true,
        },
        {
          model: 'offline-model',
          display_name: 'Offline Model',
          provider: 'offline-provider',
          provider_account_id: null,
          supported_efforts: [],
          supports_streaming: false,
          supports_tools: false,
          context_window: 8000,
          available: false,
        },
      ],
      efforts: ['medium', 'high', 'max'],
      permission_modes: ['read_only', 'controlled', 'workspace_write'],
      trace: { correlation_id: 'c-models' },
    })
    const onCreated = vi.fn()
    render(<NewCatModal onClose={vi.fn()} onCreated={onCreated} />)

    const modelSelect = (await screen.findByTestId('new-cat-model')) as HTMLSelectElement
    await waitFor(() => {
      expect(modelSelect.value).toBe('deepseek::acct-main::deepseek-chat')
    })
    expect(Array.from(modelSelect.options).map(o => o.value)).toEqual([
      'deepseek::acct-main::deepseek-chat',
      'deepseek::acct-main::deepseek-reasoner',
    ])

    fireEvent.change(screen.getByTestId('new-cat-name'), { target: { value: 'Bound Cat' } })
    fireEvent.click(screen.getByTestId('new-cat-submit'))

    await waitFor(() => {
      expect(mockCatsApi.createCat).toHaveBeenCalledWith(
        expect.objectContaining({
          display_name: 'Bound Cat',
          provider: 'deepseek',
          provider_account_id: 'acct-main',
          model: 'deepseek-chat',
          effort: 'medium',
        })
      )
      expect(onCreated).toHaveBeenCalledWith({ cat_id: 'cat-gamma', display_name: 'Gamma New' })
    })
  })

  it('NewCatModal degrades gracefully and still creates a Cat when the model catalog is unavailable', async () => {
    mockCatsApi.getModels.mockRejectedValueOnce(new Error('catalog service unavailable'))
    const onCreated = vi.fn()
    render(<NewCatModal onClose={vi.fn()} onCreated={onCreated} />)

    const status = await screen.findByTestId('new-cat-model-status')
    expect(status.textContent).toMatch(/unavailable|No available models|模型目录不可用/i)
    expect(screen.queryByTestId('new-cat-error')).toBeNull()

    fireEvent.change(screen.getByTestId('new-cat-name'), { target: { value: 'Degraded Cat' } })
    fireEvent.click(screen.getByTestId('new-cat-submit'))

    await waitFor(() => {
      expect(mockCatsApi.createCat).toHaveBeenCalledWith(
        expect.objectContaining({
          display_name: 'Degraded Cat',
          provider: null,
          provider_account_id: null,
          model: null,
          effort: null,
        })
      )
      expect(onCreated).toHaveBeenCalledWith({ cat_id: 'cat-gamma', display_name: 'Gamma New' })
    })
  })

  it('CatGroupChatPane updates active turn immediately from cats:group-turn-updated without waiting for polling', async () => {
    setupElectronWithCats()
    registerBuiltinTabs()
    let turnListener: ((turn: Record<string, unknown>) => void) | null = null
    const offTurnListener = vi.fn()
    ;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.catsRelay = {
      onTurnUpdated: vi.fn((callback: (turn: Record<string, unknown>) => void) => {
        turnListener = callback
        return offTurnListener
      }),
    }

    const baseTurn = {
      turn_id: 'turn-live-1',
      group_id: 'grp-research',
      trigger_message_id: 'gm-live-1',
      relay_mode: 'all_bots',
      member_snapshot: [{ cat_id: 'cat-alpha', display_name: 'Alpha Scholar', state: 'active' }],
      target_cat_ids: ['cat-alpha'],
      current_step: 1,
      max_steps: 2,
      token_budget: null,
      tokens_used: 0,
      cancel_epoch: 0,
      status: 'running',
      error: null,
      deadline_at: '2026-12-18T00:00:00Z',
      created_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-18T00:00:01Z',
    }
    mockCatsRelayApi.getPrefs.mockResolvedValue({
      group_id: 'grp-research',
      relay_mode: 'all_bots',
      max_steps: 2,
      token_budget: null,
      updated_at: '2026-12-18T00:00:00Z',
    })
    mockCatsRelayApi.listTurns.mockResolvedValue([baseTurn])

    render(
      <CatGroupChatPane
        target={{ kind: 'cat_group_chat', groupId: 'grp-research', title: 'Research Squad' }}
        active
        tabId="tab-group-live"
      />
    )

    await screen.findByTestId('group-turn-banner')
    expect(turnListener).toBeTruthy()
    expect(screen.queryByTestId('group-turn-step')).toBeNull()
    expect(screen.getByTestId('group-turn-banner').getAttribute('data-step')).toBe('1')
    expect(screen.getByTestId('group-turn-status').textContent).toMatch(/thinking|思考/i)

    // Main-process push advances the banner immediately (no timer needed).
    await act(async () => {
      turnListener!({
        ...baseTurn,
        current_step: 2,
        updated_at: '2026-12-18T00:00:02Z',
      })
    })
    await waitFor(() => expect(screen.getByTestId('group-turn-banner').getAttribute('data-step')).toBe('2'))
    expect(screen.getByTestId('group-turn-status').textContent).toMatch(/thinking|思考/i)

    // A stale out-of-order push must not roll the banner backwards.
    await act(async () => {
      turnListener!({
        ...baseTurn,
        current_step: 1,
        updated_at: '2026-12-18T00:00:01Z',
      })
    })
    expect(screen.getByTestId('group-turn-banner').getAttribute('data-step')).toBe('2')

    // Terminal push updates status and triggers a detail refresh (messages + turn list).
    const detailCallsBefore = mockCatsApi.getGroupDetail.mock.calls.length
    mockCatsRelayApi.listTurns.mockResolvedValue([
      { ...baseTurn, status: 'completed', current_step: 2, updated_at: '2026-12-18T00:00:03Z' },
    ])
    await act(async () => {
      turnListener!({
        ...baseTurn,
        status: 'completed',
        current_step: 2,
        updated_at: '2026-12-18T00:00:03Z',
      })
    })
    await waitFor(() => expect(mockCatsApi.getGroupDetail.mock.calls.length).toBeGreaterThan(detailCallsBefore))
    await waitFor(() => expect(screen.queryByTestId('group-turn-banner')).toBeNull())

    cleanup()
    expect(offTurnListener).toHaveBeenCalledTimes(1)
  })

  describe('P2-1 Sidebar inventory-changed debounce & incremental refresh', () => {
    async function renderSidebarSettled() {
      setupElectronWithCats()
      const view = render(
        <Sidebar workspace="D:\\repo\\rna-seq" onNewConversation={() => {}} />
      )
      await waitFor(() => expect(mockCatsApi.listCats).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(mockCatsApi.listGroups).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(mockCatsApi.getGroupDetail).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(mockCatsMetaApi.listGroupUserMessages).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(mockCatsApi.getChatMessages).toHaveBeenCalledTimes(3))
      await act(async () => {
        for (let i = 0; i < 4; i += 1) await Promise.resolve()
      })
      return view
    }

    function fireInventoryChanged(groupId?: string) {
      window.dispatchEvent(
        groupId
          ? new CustomEvent('cats:inventory-changed', { detail: { groupId } })
          : new CustomEvent('cats:inventory-changed')
      )
    }

    it('coalesces 3 { groupId } events within 300ms into one incremental detail refresh without listCats', async () => {
      const view = await renderSidebarSettled()
      const listCatsBefore = mockCatsApi.listCats.mock.calls.length
      const listGroupsBefore = mockCatsApi.listGroups.mock.calls.length
      const detailBefore = mockCatsApi.getGroupDetail.mock.calls.length
      const userMsgsBefore = mockCatsMetaApi.listGroupUserMessages.mock.calls.length

      vi.useFakeTimers()
      try {
        fireInventoryChanged('grp-research')
        await vi.advanceTimersByTimeAsync(100)
        fireInventoryChanged('grp-research')
        await vi.advanceTimersByTimeAsync(100)
        fireInventoryChanged('grp-research')
        await vi.advanceTimersByTimeAsync(100)
        expect(mockCatsApi.getGroupDetail).toHaveBeenCalledTimes(detailBefore)
        expect(mockCatsMetaApi.listGroupUserMessages).toHaveBeenCalledTimes(userMsgsBefore)

        await act(async () => {
          await vi.advanceTimersByTimeAsync(300)
          for (let i = 0; i < 4; i += 1) await Promise.resolve()
        })
        expect(mockCatsApi.getGroupDetail).toHaveBeenCalledTimes(detailBefore + 1)
        expect(mockCatsMetaApi.listGroupUserMessages).toHaveBeenCalledTimes(userMsgsBefore + 1)
        expect(mockCatsApi.listCats).toHaveBeenCalledTimes(listCatsBefore)
        expect(mockCatsApi.listGroups).toHaveBeenCalledTimes(listGroupsBefore)
      } finally {
        vi.useRealTimers()
      }
      view.unmount()
    })

    it('runs one full loadBots when incremental { groupId } and no-detail events are mixed', async () => {
      const view = await renderSidebarSettled()
      const listCatsBefore = mockCatsApi.listCats.mock.calls.length
      const listGroupsBefore = mockCatsApi.listGroups.mock.calls.length

      vi.useFakeTimers()
      try {
        fireInventoryChanged('grp-research')
        await vi.advanceTimersByTimeAsync(100)
        fireInventoryChanged()
        await vi.advanceTimersByTimeAsync(100)
        fireInventoryChanged('grp-research')
        await vi.advanceTimersByTimeAsync(100)
        expect(mockCatsApi.listCats).toHaveBeenCalledTimes(listCatsBefore)

        await act(async () => {
          await vi.advanceTimersByTimeAsync(300)
          for (let i = 0; i < 6; i += 1) await Promise.resolve()
        })
        expect(mockCatsApi.listCats).toHaveBeenCalledTimes(listCatsBefore + 1)
        expect(mockCatsApi.listGroups).toHaveBeenCalledTimes(listGroupsBefore + 1)
      } finally {
        vi.useRealTimers()
      }
      view.unmount()
    })

    it('does not fire any API call after unmount when a debounce timer was pending', async () => {
      const view = await renderSidebarSettled()
      const listCatsBefore = mockCatsApi.listCats.mock.calls.length
      const listGroupsBefore = mockCatsApi.listGroups.mock.calls.length
      const detailBefore = mockCatsApi.getGroupDetail.mock.calls.length
      const userMsgsBefore = mockCatsMetaApi.listGroupUserMessages.mock.calls.length
      const chatsBefore = mockCatsApi.getChatMessages.mock.calls.length

      vi.useFakeTimers()
      try {
        fireInventoryChanged('grp-research')
        fireInventoryChanged()
        view.unmount()
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500)
          for (let i = 0; i < 4; i += 1) await Promise.resolve()
        })
        expect(mockCatsApi.listCats).toHaveBeenCalledTimes(listCatsBefore)
        expect(mockCatsApi.listGroups).toHaveBeenCalledTimes(listGroupsBefore)
        expect(mockCatsApi.getGroupDetail).toHaveBeenCalledTimes(detailBefore)
        expect(mockCatsMetaApi.listGroupUserMessages).toHaveBeenCalledTimes(userMsgsBefore)
        expect(mockCatsApi.getChatMessages).toHaveBeenCalledTimes(chatsBefore)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('O3-C UI-8: polls pendingApprovals every 20s, skips hidden, keeps live events, and clears on unmount', async () => {
    setupElectronWithCats()
    let approvalCallback: ((payload: { pending?: unknown[] }) => void) | null = null
    mockCatsApprovalApi.listPending.mockResolvedValue([])
    mockCatsApprovalApi.onUpdated.mockImplementation((cb: (payload: { pending?: unknown[] }) => void) => {
      approvalCallback = cb
      return () => {}
    })

    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let setVisibility = (value: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => value,
      })
    }
    setVisibility('visible')

    vi.useFakeTimers()
    try {
      const view = render(
        <Sidebar workspace="D:\\repo\\rna-seq" onNewConversation={() => {}} />
      )
      await act(async () => {
        for (let i = 0; i < 12; i += 1) await Promise.resolve()
      })
      expect(mockCatsApprovalApi.listPending).toHaveBeenCalled()
      mockCatsApprovalApi.listPending.mockClear()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(19_999)
      })
      expect(mockCatsApprovalApi.listPending).toHaveBeenCalledTimes(0)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
        for (let i = 0; i < 4; i += 1) await Promise.resolve()
      })
      expect(mockCatsApprovalApi.listPending).toHaveBeenCalledTimes(1)

      setVisibility('hidden')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000)
        for (let i = 0; i < 4; i += 1) await Promise.resolve()
      })
      expect(mockCatsApprovalApi.listPending).toHaveBeenCalledTimes(1)

      setVisibility('visible')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000)
        for (let i = 0; i < 4; i += 1) await Promise.resolve()
      })
      expect(mockCatsApprovalApi.listPending).toHaveBeenCalledTimes(2)

      // Live event path still pushes pending arrays without waiting for the poll.
      mockCatsApprovalApi.listPending.mockClear()
      await act(async () => {
        approvalCallback?.({ pending: [] })
        for (let i = 0; i < 4; i += 1) await Promise.resolve()
      })
      expect(mockCatsApprovalApi.listPending).toHaveBeenCalledTimes(0)

      view.unmount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
        for (let i = 0; i < 4; i += 1) await Promise.resolve()
      })
      expect(mockCatsApprovalApi.listPending).toHaveBeenCalledTimes(0)
    } finally {
      vi.useRealTimers()
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor)
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (document as any).visibilityState
      }
    }
  })
})
