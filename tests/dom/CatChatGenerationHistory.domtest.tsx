// @vitest-environment happy-dom
// Batch D2: Chat generation history list / read-only recap UI tests.
// Covers: descending order + current marker + previews, historical selection
// fetches getChatMessages(catId, generation) read-only, 404 fallback to current,
// empty generation list, 503 error state, no-API degradation, refresh after
// new session / external session-changed.
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'

const mockCatsApi = vi.hoisted(() => ({
  getCat: vi.fn(),
  getChatMessages: vi.fn(),
  getChatGenerations: vi.fn(),
  getCatActivity: vi.fn(),
  getModels: vi.fn(),
  listWorkspaceBindings: vi.fn(),
  listCatAutomations: vi.fn(),
  listCatConnectors: vi.fn(),
  getCatsMemory: vi.fn(),
  forgetCat: vi.fn(),
  listGroups: vi.fn(),
  getGroupDetail: vi.fn(),
  listHandoffItems: vi.fn(),
  listCatFiles: vi.fn(),
  getCatAutomations: vi.fn(),
}))

const mockMetaApi = vi.hoisted(() => ({
  getCatMeta: vi.fn(),
  getAvatarDataUrl: vi.fn(),
  getCatPreferences: vi.fn(),
  listGroupUserMessages: vi.fn(),
}))

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsMetaApi: { ...actual.catsMetaApi, ...mockMetaApi },
  }
})

vi.mock('../../src/renderer/src/components/Sidebar', () => ({ Sidebar: () => null }))
vi.mock('../../src/renderer/src/components/BrowserDock', () => ({ BrowserDock: () => null }))
vi.mock('../../src/renderer/src/components/TerminalView', () => ({ TerminalView: () => null }))
vi.mock('../../src/renderer/src/components/SettingsModal', () => ({ SettingsModal: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactsModal', () => ({ ArtifactsModal: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactsGalleryView', () => ({
  ArtifactsGalleryView: () => null,
}))
vi.mock('../../src/renderer/src/components/ScheduledTasksView', () => ({
  ScheduledTasksView: () => null,
}))
vi.mock('../../src/renderer/src/components/SubagentsView', () => ({ SubagentsView: () => null }))
vi.mock('../../src/renderer/src/components/WordWorkbenchView', () => ({
  WordWorkbenchView: () => null,
}))
vi.mock('../../src/renderer/src/components/LibraryView', () => ({ LibraryView: () => null }))
vi.mock('../../src/renderer/src/components/cats', () => ({ CatsWorkbench: () => null }))
vi.mock('../../src/renderer/src/components/RightAuxiliaryBar', () => ({
  RightAuxiliaryBar: () => null,
}))
vi.mock('../../src/renderer/src/components/ArtifactCanvas', () => ({ ArtifactCanvas: () => null }))
vi.mock('../../src/renderer/src/components/word/components/toast-bus', () => ({
  showToast: vi.fn(),
  setToastEmitter: vi.fn(),
}))
vi.mock('../../src/renderer/src/components/word/components/toast', () => ({ ToastHost: () => null }))
vi.mock('../../src/renderer/src/workspace/SplitRenderer', () => ({ SplitRenderer: () => null }))
vi.mock('../../src/renderer/src/workspace/pane-content', () => ({ registerBuiltinTabs: vi.fn() }))
vi.mock('../../src/renderer/src/workspace/WorkspaceDnd', () => ({
  WorkspaceDnd: ({ children }: { children?: React.ReactNode }) => children ?? null,
  SidebarDropZone: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))
vi.mock('../../src/renderer/src/utils/perfProbe', () => ({
  installFrameProbe: vi.fn(() => ({})),
  uninstallFrameProbe: vi.fn(),
}))

import { CatRightSidebar } from '../../src/renderer/src/components/cats/CatRightSidebar'
import { CatsApiError, catsApi, type ChatMessageRecord } from '../../src/renderer/src/services/catsApi'
import { I18nProvider } from '../../src/renderer/src/i18n'

const CAT = {
  cat_id: 'cat-o1',
  display_name: 'O1 Tester',
  state: 'active' as 'active' | 'paused' | 'retired',
  soul_sha256: null,
  provider: 'anthropic',
  provider_account_id: 'default',
  model: 'sonnet',
  effort: 'medium' as const,
  permission_mode: 'controlled' as const,
  config_version: 3,
  created_at: '2026-12-18T00:00:00Z',
  updated_at: '2026-12-18T01:00:00Z',
  version: 2,
}

const PREFS = {
  cat_id: 'cat-o1',
  memory_maintenance_enabled: true,
  stale_after_days: 7 as const,
  who_can_ask: 'owner_only' as const,
  notifications: {
    muted: false,
    needs_permission: true,
    task_completed: true,
    task_failed: true,
  },
  updated_at: '',
}

function message(
  message_id: string,
  generation: number,
  role: 'user' | 'assistant',
  content: string,
  created_at: string
): ChatMessageRecord {
  return {
    message_id,
    cat_id: 'cat-o1',
    generation,
    role,
    client_message_id: null,
    run_id: null,
    status: 'completed',
    content,
    checkpoint_seq: 1,
    created_at,
    updated_at: created_at,
  }
}

const CURRENT_MESSAGES: ChatMessageRecord[] = [
  message('c1', 3, 'user', 'Current question gen3', '2026-12-19T00:01:00Z'),
  message('c2', 3, 'assistant', 'Latest answer summary', '2026-12-19T00:02:00Z'),
]

const LEGACY_MESSAGES: ChatMessageRecord[] = [
  message('m1', 1, 'user', 'First session question', '2026-12-18T00:01:00Z'),
  message('m2', 1, 'assistant', 'First session answer', '2026-12-18T00:02:00Z'),
  message('m3', 2, 'user', 'Latest question', '2026-12-18T00:03:00Z'),
  message('m4', 2, 'assistant', 'Latest answer summary', '2026-12-18T00:04:00Z'),
]

const GENERATIONS = [
  // Deliberately unsorted on the wire to verify the UI sorts descending.
  {
    generation: 1,
    current: false,
    message_count: 2,
    first_user_preview: 'First question gen1',
    last_assistant_preview: 'First answer gen1',
    state: 'completed',
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:05:00Z',
  },
  {
    generation: 3,
    current: true,
    message_count: 4,
    first_user_preview: 'Current question gen3',
    last_assistant_preview: 'Latest answer summary',
    state: 'active',
    created_at: '2026-12-19T00:00:00Z',
    updated_at: '2026-12-19T00:10:00Z',
  },
  {
    generation: 2,
    current: false,
    message_count: 3,
    first_user_preview: null,
    last_assistant_preview: 'assistant reply gen2',
    state: 'completed',
    created_at: '2026-12-18T12:00:00Z',
    updated_at: '2026-12-18T12:30:00Z',
  },
]

function renderSidebar() {
  return render(
    <I18nProvider>
      <CatRightSidebar catId="cat-o1" onClose={vi.fn()} onDeleted={vi.fn()} />
    </I18nProvider>
  )
}

async function openChatTab() {
  await waitFor(() => expect(screen.getByTestId('cat-sidebar-tab-chat')).toBeTruthy())
  fireEvent.click(screen.getByTestId('cat-sidebar-tab-chat'))
  await waitFor(() => expect(screen.getByTestId('cat-sidebar-chat')).toBeTruthy())
}

function listedGenerations(): string[] {
  return Array.from(
    document.querySelectorAll('[data-testid="cat-sidebar-session-list"] button[data-generation]')
  ).map(el => el.getAttribute('data-testid') ?? '')
}

describe('CatRightSidebar chat generation history (Batch D2)', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()

    mockCatsApi.getCat.mockResolvedValue({ cat: { ...CAT }, trace: {} })
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 3,
      messages: CURRENT_MESSAGES,
      active_run: null,
    })
    mockCatsApi.getChatGenerations.mockResolvedValue({ cat_id: 'cat-o1', generations: GENERATIONS })
    mockCatsApi.getCatActivity.mockResolvedValue({ cat_id: 'cat-o1', audit_events: [], runs: [] })
    mockCatsApi.getModels.mockResolvedValue({
      providers: [{ provider: 'anthropic', provider_account_id: 'default', available: true }],
      models: [],
      efforts: ['low', 'medium', 'high'],
      permission_modes: ['read_only', 'controlled', 'workspace_write'],
    })
    mockCatsApi.listWorkspaceBindings.mockResolvedValue({ bindings: [] })
    mockCatsApi.listCatAutomations.mockResolvedValue({ automations: [], count: 0 })
    mockCatsApi.listCatConnectors.mockResolvedValue({ connectors: [], count: 0 })
    mockCatsApi.getCatsMemory.mockResolvedValue({ soul: '', memory: '', files: {}, facts: [] })
    mockCatsApi.getCatAutomations.mockResolvedValue({
      cat_id: 'cat-o1',
      scheduled_jobs: [],
      pr_watches: [],
    })
    mockCatsApi.forgetCat.mockResolvedValue({
      cat_id: 'cat-o1',
      previous_generation: 3,
      generation: 4,
    })
    mockCatsApi.listGroups.mockResolvedValue({ groups: [] })
    mockCatsApi.getGroupDetail.mockResolvedValue(null)
    mockCatsApi.listHandoffItems.mockResolvedValue({ cat_id: 'cat-o1', items: [] })
    mockCatsApi.listCatFiles.mockResolvedValue({ cat_id: 'cat-o1', path: '', entries: [] })

    mockMetaApi.getCatMeta.mockResolvedValue(null)
    mockMetaApi.getAvatarDataUrl.mockResolvedValue(null)
    mockMetaApi.getCatPreferences.mockResolvedValue({
      ...PREFS,
      notifications: { ...PREFS.notifications },
    })
    mockMetaApi.listGroupUserMessages.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
  })

  it('lists persisted generations descending with current marker, counts, previews and time', async () => {
    renderSidebar()
    await openChatTab()

    await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-3')).toBeTruthy())

    // Descending order regardless of server wire order.
    expect(listedGenerations()).toEqual([
      'cat-sidebar-session-3',
      'cat-sidebar-session-2',
      'cat-sidebar-session-1',
    ])

    const current = screen.getByTestId('cat-sidebar-session-3')
    expect(current.getAttribute('data-current')).toBe('true')
    expect(current.getAttribute('data-readonly')).toBe('false')
    expect(current.getAttribute('data-selected')).toBe('true')
    expect(current.textContent).toContain('Session · generation 3')
    expect(current.textContent).toContain('4 messages')
    expect(screen.getByTestId('cat-sidebar-session-3-badge').textContent).toBe('Current')
    expect(screen.getByTestId('cat-sidebar-session-3-preview').textContent).toContain(
      'Current question gen3'
    )
    expect(screen.getByTestId('cat-sidebar-session-3-time').textContent.length).toBeGreaterThan(0)

    const historical2 = screen.getByTestId('cat-sidebar-session-2')
    expect(historical2.getAttribute('data-current')).toBe('false')
    expect(historical2.getAttribute('data-readonly')).toBe('true')
    expect(historical2.getAttribute('data-selected')).toBe('false')
    expect(screen.getByTestId('cat-sidebar-session-2-badge').textContent).toBe('History · read-only')
    // first_user_preview null -> falls back to last_assistant_preview.
    expect(screen.getByTestId('cat-sidebar-session-2-preview').textContent).toContain(
      'assistant reply gen2'
    )
    expect(historical2.textContent).toContain('3 messages')

    const historical1 = screen.getByTestId('cat-sidebar-session-1')
    expect(historical1.getAttribute('data-readonly')).toBe('true')
    expect(screen.getByTestId('cat-sidebar-session-1-preview').textContent).toContain(
      'First question gen1'
    )

    // List came from the persisted API, default current timeline still fetched without generation.
    expect(mockCatsApi.getChatGenerations).toHaveBeenCalledWith('cat-o1')
    expect(mockCatsApi.getChatMessages).toHaveBeenCalledWith('cat-o1')
  })

  it('clicking a historical generation fetches it with generation param and renders read-only recap', async () => {
    mockCatsApi.getChatMessages.mockImplementation(async (_catId: string, generation?: number) => {
      if (generation === 2) {
        return {
          generation: 2,
          messages: [
            message('h1', 2, 'user', 'Historical question gen2', '2026-12-18T12:00:00Z'),
            message('h2', 2, 'assistant', 'Historical answer gen2', '2026-12-18T12:01:00Z'),
          ],
          active_run: null,
        }
      }
      return { generation: 3, messages: CURRENT_MESSAGES, active_run: null }
    })
    const onSelected = vi.fn()
    window.addEventListener('nexus:cat-session-selected', onSelected)
    try {
      renderSidebar()
      await openChatTab()
      await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-2')).toBeTruthy())

      fireEvent.click(screen.getByTestId('cat-sidebar-session-2'))

      await waitFor(() =>
        expect(screen.getByTestId('cat-sidebar-history-message-h1')).toBeTruthy()
      )
      expect(mockCatsApi.getChatMessages).toHaveBeenCalledWith('cat-o1', 2)
      expect(screen.getByTestId('cat-sidebar-session-2').getAttribute('data-selected')).toBe('true')
      expect(screen.getByTestId('cat-sidebar-session-2').getAttribute('data-viewing')).toBe('true')
      expect(onSelected).toHaveBeenCalledTimes(1)
      expect((onSelected.mock.calls[0][0] as CustomEvent).detail).toEqual({
        catId: 'cat-o1',
        generation: 2,
      })

      const viewer = screen.getByTestId('cat-sidebar-history-viewer')
      expect(viewer.getAttribute('data-generation')).toBe('2')
      expect(viewer.getAttribute('data-readonly')).toBe('true')
      expect(viewer.textContent).toContain('Generation 2 · history · read-only')
      expect(viewer.textContent).toContain('Historical question gen2')
      expect(viewer.textContent).toContain('Historical answer gen2')
      // Read-only recap: no composer/input inside the viewer, only the back button.
      expect(viewer.querySelector('textarea, input, [contenteditable="true"]')).toBeNull()
      const buttons = Array.from(viewer.querySelectorAll('button'))
      expect(buttons.map(btn => btn.getAttribute('data-testid'))).toEqual([
        'cat-sidebar-history-back',
      ])
      // Historical fetch must not reload/overwrite the current timeline request.
      expect(mockCatsApi.getChatMessages).toHaveBeenCalledTimes(2)

      // Back to current generation closes the recap panel without another fetch.
      fireEvent.click(screen.getByTestId('cat-sidebar-history-back'))
      await waitFor(() => expect(screen.queryByTestId('cat-sidebar-history-viewer')).toBeNull())
      expect(screen.getByTestId('cat-sidebar-session-3').getAttribute('data-selected')).toBe('true')
      expect(mockCatsApi.getChatMessages).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener('nexus:cat-session-selected', onSelected)
    }
  })

  it('404 chat_generation_not_found refreshes generations and falls back to current', async () => {
    const refreshed = [
      { ...GENERATIONS[1] }, // generation 3 current
      { ...GENERATIONS[0] }, // generation 1
    ]
    mockCatsApi.getChatGenerations
      .mockResolvedValueOnce({ cat_id: 'cat-o1', generations: GENERATIONS })
      .mockResolvedValue({ cat_id: 'cat-o1', generations: refreshed })
    mockCatsApi.getChatMessages.mockImplementation(async (_catId: string, generation?: number) => {
      if (generation === 2) {
        throw new CatsApiError(404, 'chat_generation_not_found', 'chat generation 2 not found')
      }
      return { generation: 3, messages: CURRENT_MESSAGES, active_run: null }
    })

    renderSidebar()
    await openChatTab()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-2')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cat-sidebar-session-2'))

    await waitFor(() =>
      expect(screen.getByTestId('cat-sidebar-history-notice').textContent).toContain(
        'returned to the current session'
      )
    )
    await waitFor(() => expect(screen.queryByTestId('cat-sidebar-session-2')).toBeNull())
    expect(screen.getByTestId('cat-sidebar-history-notice').textContent).toContain('no longer exists')
    expect(screen.queryByTestId('cat-sidebar-history-viewer')).toBeNull()
    expect(screen.getByTestId('cat-sidebar-session-3').getAttribute('data-selected')).toBe('true')
    expect(screen.getByTestId('cat-sidebar-session-1')).toBeTruthy()
    expect(mockCatsApi.getChatGenerations.mock.calls.length).toBeGreaterThanOrEqual(2)
    // Sidebar did not crash and hint remains intact.
    expect(screen.getByTestId('cat-sidebar-chat-hint').textContent).toBe(
      'Only this Cat’s Home Chat sessions are shown here; group chats and Feishu connector messages are not listed, while QQ and automation task messages may still appear in Home Chat sessions and count toward previews and totals.'
    )
  })

  it('renders an empty state for an empty generation list without fabricating generation 1', async () => {
    mockCatsApi.getChatGenerations.mockResolvedValue({ cat_id: 'cat-o1', generations: [] })

    renderSidebar()
    await openChatTab()

    await waitFor(() => expect(screen.getByTestId('cat-sidebar-sessions-empty')).toBeTruthy())
    expect(screen.getByTestId('cat-sidebar-sessions-empty').textContent).toContain('No historical sessions')
    expect(screen.getByTestId('cat-sidebar-session-list')).toBeTruthy()
    expect(screen.queryByTestId('cat-sidebar-session-1')).toBeNull()
    expect(screen.queryByTestId('cat-sidebar-session-2')).toBeNull()
    // Current timeline behavior untouched: generation from getChatMessages still shown.
    expect(screen.getByTestId('cat-sidebar-chat-home-row').textContent).toContain(
      'Latest answer summary'
    )
  })

  it('503 on historical fetch shows a lightweight error state without fabricating messages', async () => {
    mockCatsApi.getChatMessages.mockImplementation(async (_catId: string, generation?: number) => {
      if (generation === 1) {
        throw new CatsApiError(503, 'cats_sidecar_unavailable', 'sidecar unavailable')
      }
      return { generation: 3, messages: CURRENT_MESSAGES, active_run: null }
    })

    renderSidebar()
    await openChatTab()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-1')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cat-sidebar-session-1'))

    await waitFor(() => expect(screen.getByTestId('cat-sidebar-history-error')).toBeTruthy())
    const viewer = screen.getByTestId('cat-sidebar-history-viewer')
    expect(screen.getByTestId('cat-sidebar-history-error').textContent).toContain(
      'Failed to load historical session'
    )
    expect(viewer.querySelector('[data-testid^="cat-sidebar-history-message-"]')).toBeNull()
    expect(screen.queryByTestId('cat-sidebar-history-messages')).toBeNull()
    expect(viewer.textContent).not.toContain('Current question gen3')
    // Still read-only, no composer.
    expect(viewer.querySelector('textarea, input')).toBeNull()
  })

  it('degrades to legacy messages-derived sessions when getChatGenerations is not available', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 2,
      messages: LEGACY_MESSAGES,
      active_run: null,
    })
    const api = catsApi as unknown as Record<string, unknown>
    const saved = api.getChatGenerations
    delete api.getChatGenerations
    try {
      renderSidebar()
      await openChatTab()

      await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-2')).toBeTruthy())
      expect(screen.getByTestId('cat-sidebar-session-1')).toBeTruthy()
      expect(screen.getByTestId('cat-sidebar-session-2').getAttribute('data-selected')).toBe(
        'true'
      )
      expect(mockCatsApi.getChatGenerations).not.toHaveBeenCalled()
      expect(screen.queryByTestId('cat-sidebar-generations-unavailable')).toBeNull()

      fireEvent.click(screen.getByTestId('cat-sidebar-session-1'))
      expect(screen.getByTestId('cat-sidebar-session-1').getAttribute('data-selected')).toBe(
        'true'
      )
      // Degraded mode keeps the legacy behaviour: no generation-query fetch.
      expect(mockCatsApi.getChatMessages).toHaveBeenCalledTimes(1)
      expect(mockCatsApi.getChatMessages).toHaveBeenCalledWith('cat-o1')
      expect(screen.queryByTestId('cat-sidebar-history-viewer')).toBeNull()
    } finally {
      api.getChatGenerations = saved
    }
  })

  it('degrades to messages-derived list with a note when the generations API rejects (503)', async () => {
    mockCatsApi.getChatGenerations.mockRejectedValue(
      new CatsApiError(503, 'chat_generations_unavailable', 'chat generations unavailable')
    )
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 2,
      messages: LEGACY_MESSAGES,
      active_run: null,
    })

    renderSidebar()
    await openChatTab()

    await waitFor(() =>
      expect(screen.getByTestId('cat-sidebar-generations-unavailable')).toBeTruthy()
    )
    expect(screen.getByTestId('cat-sidebar-session-2')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-session-1')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-generations-unavailable').textContent).toContain(
      'Historical session list is unavailable'
    )
  })

  it('refreshes generations after new session and on external session-changed events', async () => {
    let phase: 'init' | 'afterNew' | 'external' = 'init'
    const gen4 = {
      generation: 4,
      current: true,
      message_count: 0,
      first_user_preview: null,
      last_assistant_preview: null,
      state: 'active',
      created_at: '2026-12-20T00:00:00Z',
      updated_at: '2026-12-20T00:00:00Z',
    }
    const gen5 = {
      generation: 5,
      current: true,
      message_count: 1,
      first_user_preview: 'External new session',
      last_assistant_preview: null,
      state: 'active',
      created_at: '2026-12-20T01:00:00Z',
      updated_at: '2026-12-20T01:00:00Z',
    }
    mockCatsApi.getChatGenerations.mockImplementation(async () => {
      if (phase === 'external') {
        return { cat_id: 'cat-o1', generations: [gen5, ...GENERATIONS] }
      }
      if (phase === 'afterNew') {
        return { cat_id: 'cat-o1', generations: [gen4, ...GENERATIONS] }
      }
      return { cat_id: 'cat-o1', generations: GENERATIONS }
    })
    mockCatsApi.forgetCat.mockImplementation(async () => {
      phase = 'afterNew'
      return { cat_id: 'cat-o1', previous_generation: 3, generation: 4 }
    })

    renderSidebar()
    await openChatTab()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-3')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cat-sidebar-new-session'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-4')).toBeTruthy())
    expect(mockCatsApi.forgetCat).toHaveBeenCalledWith('cat-o1')
    expect(screen.getByTestId('cat-sidebar-session-4').getAttribute('data-current')).toBe('true')

    const callsBefore = mockCatsApi.getChatGenerations.mock.calls.length
    phase = 'external'
    act(() => {
      window.dispatchEvent(
        new CustomEvent('nexus:cat-session-changed', {
          detail: { catId: 'cat-o1', generation: 5 },
        })
      )
    })
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-session-5')).toBeTruthy())
    expect(mockCatsApi.getChatGenerations.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(screen.getByTestId('cat-sidebar-session-5').getAttribute('data-current')).toBe('true')
  })
})