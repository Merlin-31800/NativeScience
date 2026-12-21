// @vitest-environment happy-dom
/**
 * Batch P3-2b:
 * - CatHomeChat fullBleed ns-response-tools exposes Branch (GitBranch) and Fork (GitFork)
 * - Branch seeds a new ordinary native chat session with transcript up to the clicked message
 * - Fork opens NewCatModal and passes transcript to the new Cat as its first prompt
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, waitFor, cleanup } from '@testing-library/react'

const mockCatsApi = vi.hoisted(() => ({
  getChatMessages: vi.fn(),
  getHostTraces: vi.fn(),
  getCat: vi.fn(),
  getModels: vi.fn(),
  createCat: vi.fn(),
  writeSoul: vi.fn(),
  createWorkspaceBinding: vi.fn(),
  sendChatMessage: vi.fn(),
}))
const mockApprovalApi = vi.hoisted(() => ({
  listPending: vi.fn(),
  onUpdated: vi.fn(),
}))
const mockMetaApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => false),
  listTemplates: vi.fn(),
  upsertCatMeta: vi.fn(),
  uploadAvatar: vi.fn(),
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
    openCatsEventStream: mockStream,
  }
})

import { CatHomeChat } from '../../src/renderer/src/components/cats/CatHomeChat'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'

const CAT = {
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

const MESSAGES = [
  {
    message_id: 'm-user',
    cat_id: 'cat-alpha',
    generation: 1,
    role: 'user' as const,
    client_message_id: null,
    run_id: 'run-1',
    status: 'completed' as const,
    content: 'First question about QC',
    checkpoint_seq: 1,
    created_at: '2026-12-17T00:00:01Z',
    updated_at: '2026-12-17T00:00:01Z',
  },
  {
    message_id: 'm-cat',
    cat_id: 'cat-alpha',
    generation: 1,
    role: 'assistant' as const,
    client_message_id: null,
    run_id: 'run-1',
    status: 'completed' as const,
    content: 'QC looks clean',
    checkpoint_seq: 2,
    created_at: '2026-12-17T00:00:02Z',
    updated_at: '2026-12-17T00:00:02Z',
  },
  {
    message_id: 'm-next',
    cat_id: 'cat-alpha',
    generation: 1,
    role: 'user' as const,
    client_message_id: null,
    run_id: 'run-2',
    status: 'completed' as const,
    content: 'LATER message must not be included',
    checkpoint_seq: 3,
    created_at: '2026-12-17T00:00:03Z',
    updated_at: '2026-12-17T00:00:03Z',
  },
]

describe('Batch P3-2b CatHomeChat Branch/Fork tools', () => {
  let appendMessage: ReturnType<typeof vi.fn>
  let createSession: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    createSession = vi.fn().mockResolvedValue({ id: 'sess-branch-1' })
    appendMessage = vi.fn().mockResolvedValue(true)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      createSession,
      appendMessage,
      sendMessage: vi.fn(),
    }
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: MESSAGES,
      active_run: null,
    })
    mockCatsApi.getHostTraces.mockResolvedValue({ traces: {} })
    mockCatsApi.getCat.mockResolvedValue({ cat: CAT })
    mockCatsApi.getModels.mockResolvedValue({
      providers: [],
      models: [],
      efforts: ['low', 'medium', 'high', 'max'],
      permission_modes: ['read_only', 'controlled', 'workspace_write'],
      trace: { correlation_id: 'c1' },
    })
    mockCatsApi.createCat.mockResolvedValue({
      cat: { ...CAT, cat_id: 'cat-fork', display_name: 'Forked Cat' },
    })
    mockCatsApi.writeSoul.mockResolvedValue({ version: 1 })
    mockCatsApi.createWorkspaceBinding.mockResolvedValue({ binding: {} })
    mockCatsApi.sendChatMessage.mockResolvedValue({
      user_message: { message_id: 'm-f', generation: 1 },
      assistant_message: { message_id: 'm-a', generation: 1 },
      run: { run_id: 'r-f', status: 'queued' },
    })
    mockApprovalApi.listPending.mockResolvedValue([])
    mockApprovalApi.onUpdated.mockReturnValue(() => undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it('renders Branch/Fork buttons in ns-response-tools and branches from the clicked message context', async () => {
    render(<CatHomeChat catId="cat-alpha" fullBleed />)
    const branchBtn = await screen.findByTestId('chat-branch-m-cat')
    const forkBtn = screen.getByTestId('chat-fork-m-cat')
    expect(branchBtn.closest('.ns-response-tools')).toBeTruthy()
    expect(forkBtn.closest('.ns-response-tools')).toBeTruthy()
    expect(branchBtn.querySelector('svg')).toBeTruthy()
    expect(forkBtn.querySelector('svg')).toBeTruthy()

    fireEvent.click(branchBtn)
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1))
    expect(appendMessage).toHaveBeenCalledTimes(2)
    const appended = appendMessage.mock.calls.map(call => call[1])
    expect(appended[0].content).toBe('First question about QC')
    expect(appended[1].content).toBe('QC looks clean')
    expect(appended.some((m: { content: string }) => m.content.includes('LATER'))).toBe(false)
    const panes = collectAllPanes(useLayoutStore.getState().layout.root)
    expect(
      panes.some(pane =>
        pane.tabs.some(
          tab => tab.target.kind === 'chat' && tab.target.sessionId === 'sess-branch-1'
        )
      )
    ).toBe(true)
  })

  it('Fork opens NewCatModal with prefilled name/banner/seed context and sends the edited seed', async () => {
    render(<CatHomeChat catId="cat-alpha" catDisplayName="Alpha Scholar" fullBleed />)
    fireEvent.click(await screen.findByTestId('chat-fork-m-cat'))
    const modal = await screen.findByTestId('new-cat-modal')
    expect(modal).toBeTruthy()

    // P2-2: name prefilled as `${sourceLabel} (Fork)` rendered in current locale (zh).
    const nameInput = screen.getByTestId('new-cat-name') as HTMLInputElement
    expect(nameInput.value).toBe('Alpha Scholar (分支)')
    const banner = screen.getByTestId('new-cat-fork-banner')
    expect(banner.textContent).toContain('Alpha Scholar')

    // P2-2: editable seed context is prefilled with the prior conversation (up to the clicked message).
    const seedInput = screen.getByTestId('new-cat-fork-prompt') as HTMLTextAreaElement
    expect(seedInput.value).toContain('First question about QC')
    expect(seedInput.value).toContain('QC looks clean')
    expect(seedInput.value).not.toContain('LATER message')

    // P2-2: user trims/edits the seed context before creating -> edited text is sent as the first message.
    fireEvent.change(seedInput, { target: { value: 'Edited seed: keep only the QC conclusion' } })
    expect(seedInput.value).toBe('Edited seed: keep only the QC conclusion')

    fireEvent.click(screen.getByTestId('new-cat-submit'))
    await waitFor(() => expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1))
    expect(mockCatsApi.createCat).toHaveBeenCalledWith(
      expect.objectContaining({ display_name: 'Alpha Scholar (分支)' })
    )
    const [catId, payload] = mockCatsApi.sendChatMessage.mock.calls[0]
    expect(catId).toBe('cat-fork')
    expect(payload.content).toBe('Edited seed: keep only the QC conclusion')
  })

  it('Fork allows clearing the seed context so creation sends no seed message', async () => {
    render(<CatHomeChat catId="cat-alpha" catDisplayName="Alpha Scholar" fullBleed />)
    fireEvent.click(await screen.findByTestId('chat-fork-m-cat'))
    const seedInput = (await screen.findByTestId('new-cat-fork-prompt')) as HTMLTextAreaElement
    expect(seedInput.value).toContain('First question about QC')

    fireEvent.change(seedInput, { target: { value: '' } })
    expect(seedInput.value).toBe('')
    fireEvent.click(screen.getByTestId('new-cat-submit'))

    await waitFor(() => expect(mockCatsApi.createCat).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId('new-cat-modal')).toBeNull())
    expect(mockCatsApi.sendChatMessage).not.toHaveBeenCalled()
  })
})