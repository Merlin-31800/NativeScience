// @vitest-environment happy-dom
/**
 * Cats AskUserQuestion & Tool Approval Native Alignment:
 * - When pendingApprovals.length > 0, ApprovalCard replaces the composer input box in-place
 *   (no yellow cats-needs-you-panel wrapper), and the composer returns once responded.
 * - Submitting an AskUserQuestion answer sends decision 'approve' with updated_input containing answers.
 * - Skipping sends decision 'reject' without updated_input.
 * - Ordinary tool approvals (e.g. write_file) also reuse native ApprovalCard in-place.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'

const mockCatsApi = vi.hoisted(() => ({
  getChatMessages: vi.fn(),
  getHostTraces: vi.fn(),
  getCat: vi.fn(),
  getModels: vi.fn(),
  sendChatMessage: vi.fn(),
  cancelRun: vi.fn(),
  forgetCat: vi.fn(),
}))
const mockApprovalApi = vi.hoisted(() => ({
  listPending: vi.fn(),
  decide: vi.fn(),
  onUpdated: vi.fn(),
}))
const mockStream = vi.hoisted(() => vi.fn())

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsApprovalApi: { ...actual.catsApprovalApi, ...mockApprovalApi },
    openCatsEventStream: mockStream,
  }
})

import { CatHomeChat } from '../../src/renderer/src/components/cats/CatHomeChat'
import { I18nProvider } from '../../src/renderer/src/i18n'
import type { CatsPendingApproval } from '../../src/renderer/src/services/catsApi'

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
  created_at: '2026-12-18T00:00:00Z',
  updated_at: '2026-12-18T00:00:00Z',
  version: 1,
}

const ASK_QUESTIONS = [
  {
    question: 'Pick a framework',
    header: 'Framework',
    options: [
      { label: 'React', description: 'Component UI' },
      { label: 'Vue', description: 'Progressive UI' },
    ],
    multiSelect: false,
  },
]

function pendingApproval(overrides: Partial<CatsPendingApproval> & { approval_id: string }): CatsPendingApproval {
  return {
    run_id: 'run-1',
    cat_id: 'cat-alpha',
    tool_call_id: `tc-${overrides.approval_id}`,
    tool_name: 'write_file',
    normalized_args_hash: 'hash-1',
    workspace_path: '/tmp/cats-workspace',
    permission_mode: 'controlled',
    args_preview: '{}',
    created_at: 1766000000000,
    expires_at: 1766000300000,
    status: 'pending',
    ...overrides,
  }
}

function renderChat() {
  return render(
    <I18nProvider>
      <CatHomeChat catId="cat-alpha" />
    </I18nProvider>
  )
}

interface ApprovalCancelBridgeLike {
  cancel?: (approvalId: string) => Promise<{
    ok: boolean
    status?: string
    cancel_reason?: string
    resolved_by?: string
    error?: string
  }>
}

const w = window as unknown as {
  catsApproval?: ApprovalCancelBridgeLike
  electronAPI?: { catsApproval?: ApprovalCancelBridgeLike }
}

describe('Cats AskUserQuestion ApprovalCard integration', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    delete w.catsApproval
    delete w.electronAPI
    localStorage.clear()
    localStorage.setItem('nexus_language', 'en')
    mockStream.mockResolvedValue(undefined)
    mockCatsApi.getChatMessages.mockResolvedValue({ generation: 1, messages: [], active_run: null })
    mockCatsApi.getHostTraces.mockResolvedValue({ traces: {} })
    mockCatsApi.getCat.mockResolvedValue({ cat: CAT })
    mockCatsApi.getModels.mockResolvedValue({
      providers: [],
      models: [],
      efforts: ['low', 'medium', 'high', 'max'],
      permission_modes: ['read_only', 'controlled', 'workspace_write'],
      trace: { correlation_id: 'c1' },
    })
    mockCatsApi.sendChatMessage.mockResolvedValue(null)
    mockApprovalApi.listPending.mockResolvedValue([])
    mockApprovalApi.decide.mockResolvedValue(null)
    mockApprovalApi.onUpdated.mockReturnValue(() => undefined)
  })

  afterEach(() => {
    cleanup()
    delete w.catsApproval
    delete w.electronAPI
  })

  it('renders native ApprovalCard question options for AskUserQuestion and submits answers', async () => {
    const askItem = pendingApproval({
      approval_id: 'appr-ask-1',
      tool_name: 'AskUserQuestion',
      tool_args: { questions: ASK_QUESTIONS },
      args_preview: JSON.stringify({ questions: ASK_QUESTIONS }),
    })
    mockApprovalApi.listPending.mockResolvedValueOnce([askItem]).mockResolvedValueOnce([])

    renderChat()

    const card = await screen.findByTestId('agent-permission-card')
    expect(screen.queryByTestId('cats-needs-you-panel')).toBeNull()
    expect(screen.queryByTestId('cats-approval-card-appr-ask-1')).toBeNull()
    expect(screen.queryByPlaceholderText(/Message this cat/)).toBeNull()
    expect(card.textContent).toContain('Pick a framework')
    expect(card.textContent).toContain('React')
    expect(card.textContent).toContain('Vue')
    expect(card.querySelector('[data-testid="approval-single-radio"]')).toBeTruthy()

    const initialConfirm = screen.getByTestId('approval-confirm') as HTMLButtonElement
    expect(initialConfirm.disabled).toBe(true)

    const firstChoice = screen.getAllByTestId('approval-option-choice')[0]
    fireEvent.click(firstChoice)
    expect(screen.queryByTestId('approval-selected-summary')).toBeNull()
    expect(firstChoice.getAttribute('aria-selected')).toBe('true')
    const confirm = screen.getByTestId('approval-confirm') as HTMLButtonElement
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)

    await waitFor(() => expect(mockApprovalApi.decide).toHaveBeenCalledTimes(1))
    expect(mockApprovalApi.decide).toHaveBeenCalledWith({
      approval_id: 'appr-ask-1',
      decision: 'approve',
      updated_input: {
        questions: ASK_QUESTIONS,
        answers: { 'Pick a framework': 'React' },
      },
    })
    await waitFor(() => expect(screen.queryByTestId('agent-permission-card')).toBeNull())
    expect(screen.getByPlaceholderText(/Message this cat/)).toBeTruthy()
  })

  it('sends decision reject when the AskUserQuestion card is skipped', async () => {
    const askItem = pendingApproval({
      approval_id: 'appr-ask-reject',
      tool_name: 'AskUserQuestion',
      tool_args: { questions: ASK_QUESTIONS },
      args_preview: JSON.stringify({ questions: ASK_QUESTIONS }),
    })
    mockApprovalApi.listPending.mockResolvedValueOnce([askItem]).mockResolvedValueOnce([])

    renderChat()
    await screen.findByTestId('agent-permission-card')

    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))

    await waitFor(() => expect(mockApprovalApi.decide).toHaveBeenCalledTimes(1))
    expect(mockApprovalApi.decide).toHaveBeenCalledWith({
      approval_id: 'appr-ask-reject',
      decision: 'reject',
    })
    expect(mockApprovalApi.decide.mock.calls[0][0]).not.toHaveProperty('updated_input')
  })

  it('prefills the automation prompt and focuses the composer at the end on sidebar guide event', async () => {
    renderChat()
    const textarea = (await screen.findByPlaceholderText(/Message this cat/i)) as HTMLTextAreaElement

    act(() => {
      window.dispatchEvent(
        new CustomEvent('nexus:cat-composer-prefill', {
          detail: { catId: 'other-cat', text: 'wrong cat' },
        })
      )
    })
    expect(textarea.value).toBe('')

    act(() => {
      window.dispatchEvent(
        new CustomEvent('nexus:cat-composer-prefill', {
          detail: { catId: 'cat-alpha', text: '设置一个自动化，用于' },
        })
      )
    })
    await waitFor(() => expect(textarea.value).toBe('设置一个自动化，用于'))
    expect(document.activeElement).toBe(textarea)
    expect(textarea.selectionStart).toBe('设置一个自动化，用于'.length)
    expect(textarea.selectionEnd).toBe('设置一个自动化，用于'.length)
  })

  it('renders native ApprovalCard in-place for ordinary tools as well without yellow wrapper', async () => {
    const writeItem = pendingApproval({
      approval_id: 'appr-write-1',
      tool_name: 'write_file',
      args_preview: '{"path":"notes.md","content":"hello"}',
    })
    const askItem = pendingApproval({
      approval_id: 'appr-ask-mixed',
      tool_name: 'AskUserQuestion',
      tool_args: { questions: ASK_QUESTIONS },
      args_preview: JSON.stringify({ questions: ASK_QUESTIONS }),
    })
    mockApprovalApi.listPending.mockResolvedValueOnce([writeItem, askItem]).mockResolvedValueOnce([])

    renderChat()

    const card = await screen.findByTestId('agent-permission-card')
    expect(screen.queryByTestId('cats-needs-you-panel')).toBeNull()
    expect(screen.queryByTestId('cats-approval-card-appr-write-1')).toBeNull()
    expect(screen.queryByPlaceholderText(/Message this cat/)).toBeNull()
    expect(card.textContent).toContain('write_file')
    expect(card.textContent).toContain('{"path":"notes.md","content":"hello"}')
    expect(card.textContent).toContain('+1 pending')

    fireEvent.click(screen.getByTestId('approval-option-allow'))
    await waitFor(() =>
      expect(mockApprovalApi.decide).toHaveBeenCalledWith({
        approval_id: 'appr-write-1',
        decision: 'approve',
      })
    )
    await waitFor(() => expect(screen.queryByTestId('agent-permission-card')).toBeNull())
    expect(screen.getByPlaceholderText(/Message this cat/)).toBeTruthy()
  })

  it('shows a cancel button only for pending asks, calls catsApprovalApi.cancel via the preload bridge, and folds the card with a light notice', async () => {
    localStorage.setItem('nexus_language', 'zh')
    const cancel = vi.fn().mockResolvedValue({
      ok: true,
      status: 'cancelled',
      cancel_reason: 'user',
      resolved_by: 'user',
    })
    const topLevelCancel = vi.fn()
    w.catsApproval = { cancel: topLevelCancel }
    w.electronAPI = { catsApproval: { cancel } }
    const askItem = pendingApproval({
      approval_id: 'appr-cancel-1',
      tool_name: 'AskUserQuestion',
      tool_args: { questions: ASK_QUESTIONS },
      args_preview: JSON.stringify({ questions: ASK_QUESTIONS }),
    })
    mockApprovalApi.listPending.mockResolvedValueOnce([askItem]).mockResolvedValueOnce([])

    renderChat()
    await screen.findByTestId('agent-permission-card')
    const cancelButton = screen.getByTestId('cat-approval-cancel') as HTMLButtonElement
    expect(cancelButton.textContent).toBe('取消')
    expect(cancelButton.disabled).toBe(false)

    fireEvent.click(cancelButton)

    await waitFor(() => expect(cancel).toHaveBeenCalledWith('appr-cancel-1'))
    await waitFor(() => expect(screen.queryByTestId('agent-permission-card')).toBeNull())
    expect(topLevelCancel).not.toHaveBeenCalled()
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('cat-approval-cancel')).toBeNull()
    expect(document.querySelector('textarea')).toBeTruthy()
    await waitFor(() =>
      expect(screen.getByTestId('cat-approval-cancel-notice').textContent).toContain('已取消')
    )
    expect(mockApprovalApi.decide).not.toHaveBeenCalled()
  })

  it('degrades gracefully with a light notice when cancel is unavailable or rejects, keeping the pending card and decide path intact', async () => {
    const askItem = pendingApproval({
      approval_id: 'appr-cancel-fail',
      tool_name: 'write_file',
      args_preview: '{"path":"a.txt"}',
    })
    mockApprovalApi.listPending.mockResolvedValue([askItem])
    const topLevelCancel = vi.fn()
    w.catsApproval = { cancel: topLevelCancel }
    renderChat()
    await screen.findByTestId('agent-permission-card')

    // No electronAPI bridge at all (a top-level window.catsApproval decoy must be ignored):
    // click must not throw; card stays and a light notice explains unavailability.
    fireEvent.click(screen.getByTestId('cat-approval-cancel'))
    await waitFor(() =>
      expect(screen.getByTestId('cat-approval-cancel-notice').textContent).toMatch(/unavailable/i)
    )
    expect(topLevelCancel).not.toHaveBeenCalled()
    expect(screen.getByTestId('agent-permission-card')).toBeTruthy()
    expect(mockApprovalApi.decide).not.toHaveBeenCalled()

    // Older preload bridge without a cancel method: service returns approval_bridge_unavailable.
    cleanup()
    delete w.catsApproval
    w.electronAPI = { catsApproval: {} }
    renderChat()
    await screen.findByTestId('agent-permission-card')
    fireEvent.click(screen.getByTestId('cat-approval-cancel'))
    await waitFor(() =>
      expect(screen.getByTestId('cat-approval-cancel-notice').textContent).toMatch(/unavailable/i)
    )
    expect(screen.getByTestId('agent-permission-card')).toBeTruthy()
    expect(mockApprovalApi.decide).not.toHaveBeenCalled()

    cleanup()
    const rejecting = vi.fn().mockRejectedValue(new Error('ipc failed'))
    w.electronAPI = { catsApproval: { cancel: rejecting } }
    renderChat()
    await screen.findByTestId('agent-permission-card')
    fireEvent.click(screen.getByTestId('cat-approval-cancel'))
    await waitFor(() => expect(rejecting).toHaveBeenCalledWith('appr-cancel-fail'))
    await waitFor(() =>
      expect(screen.getByTestId('cat-approval-cancel-notice').textContent).toMatch(/Failed to cancel/i)
    )
    expect(screen.getByTestId('agent-permission-card')).toBeTruthy()
    expect(mockApprovalApi.decide).not.toHaveBeenCalled()
  })

  it('handles an already-terminal cancel response by refreshing away the stale card without overwriting its status', async () => {
    const cancel = vi.fn().mockResolvedValue({
      ok: false,
      status: 'approved',
      resolved_by: 'user',
    })
    w.electronAPI = { catsApproval: { cancel } }
    const staleItem = pendingApproval({
      approval_id: 'appr-stale-terminal',
      tool_name: 'write_file',
    })
    mockApprovalApi.listPending.mockResolvedValueOnce([staleItem]).mockResolvedValueOnce([])

    renderChat()
    await screen.findByTestId('agent-permission-card')
    fireEvent.click(screen.getByTestId('cat-approval-cancel'))

    await waitFor(() => expect(cancel).toHaveBeenCalledWith('appr-stale-terminal'))
    await waitFor(() => expect(screen.queryByTestId('agent-permission-card')).toBeNull())
    expect(screen.getByTestId('cat-approval-cancel-notice').textContent).toContain('approved')
    expect(mockApprovalApi.decide).not.toHaveBeenCalled()
  })
})