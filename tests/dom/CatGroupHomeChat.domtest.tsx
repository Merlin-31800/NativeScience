// @vitest-environment happy-dom
/**
 * Batch N2: CatGroupHomeChat
 * - Native ChatTimeline renders different Cat senders with names and avatars.
 * - Composer @mention candidates are structured and passed to catsRelayApi.startTurn.
 * - Pending AskUserQuestion from a group member renders ApprovalCard in-place at the bottom
 *   and names the waiting Cat.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { formatWorkedMs, formatWorkedDuration } from '../../src/renderer/src/components/ChatTimeline'
import { ActionStepRow } from '../../src/renderer/src/components/ActionStepRow'
import { ToolStepGroup, type ToolStepGroupItem } from '../../src/renderer/src/components/ToolStepGroup'
import { describeLiveAction, formatToolStepsSummary } from '../../src/renderer/src/utils/toolStepPresentation'

const mockCatsApi = vi.hoisted(() => ({
  listCats: vi.fn(),
  getGroupDetail: vi.fn(),
  postGroupMessage: vi.fn(),
  getHostTraces: vi.fn(),
}))
const mockCatsMetaApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => true),
  listCatMeta: vi.fn(),
  getAvatarDataUrl: vi.fn(),
  listGroupUserMessages: vi.fn(),
  markGroupUserMessage: vi.fn(),
  listGroupMessageDurations: vi.fn(),
  listGroupMessageRuns: vi.fn(),
}))
const mockCatsRelayApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => true),
  getPrefs: vi.fn(),
  listTurns: vi.fn(),
  startTurn: vi.fn(),
  cancelTurn: vi.fn(),
}))
const mockApprovalApi = vi.hoisted(() => ({
  listPending: vi.fn(),
  decide: vi.fn(),
  onUpdated: vi.fn(),
}))
const mockOpenCatsEventStream = vi.hoisted(() => vi.fn())

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    openCatsEventStream: mockOpenCatsEventStream,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsMetaApi: { ...actual.catsMetaApi, ...mockCatsMetaApi },
    catsRelayApi: { ...actual.catsRelayApi, ...mockCatsRelayApi },
    catsApprovalApi: { ...actual.catsApprovalApi, ...mockApprovalApi },
  }
})

import { CatGroupHomeChat } from '../../src/renderer/src/components/cats/CatGroupHomeChat'
import { I18nProvider } from '../../src/renderer/src/i18n'
import type { CatsPendingApproval } from '../../src/renderer/src/services/catsApi'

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

const MEMBERS = [
  {
    group_id: 'grp-1',
    cat_id: 'cat-alpha',
    role: 'owner',
    state: 'active',
    joined_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
  },
  {
    group_id: 'grp-1',
    cat_id: 'cat-beta',
    role: 'member',
    state: 'active',
    joined_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
  },
]

const GROUP_DETAIL = {
  group: GROUP,
  members: MEMBERS,
  messages: [
    {
      message_id: 'gm-1',
      group_id: 'grp-1',
      sender_cat_id: 'cat-alpha',
      body: 'Hello from Alpha',
      mentions: [],
      delivered_to: [],
      hop_count: 0,
      lineage_id: 'lin-1',
      parent_message_id: null,
      created_at: '2026-12-18T00:00:01Z',
    },
    {
      message_id: 'gm-2',
      group_id: 'grp-1',
      sender_cat_id: 'cat-beta',
      body: 'Hi from Beta',
      mentions: [],
      delivered_to: [],
      hop_count: 0,
      lineage_id: 'lin-2',
      parent_message_id: null,
      created_at: '2026-12-18T00:00:02Z',
    },
  ],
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
    run_id: 'run-group-1',
    cat_id: 'cat-beta',
    tool_call_id: `tc-${overrides.approval_id}`,
    tool_name: 'AskUserQuestion',
    normalized_args_hash: 'hash-1',
    workspace_path: '/tmp/cats-workspace',
    permission_mode: 'controlled',
    args_preview: JSON.stringify({ questions: ASK_QUESTIONS }),
    tool_args: { questions: ASK_QUESTIONS },
    created_at: 1766000000000,
    expires_at: 1766000300000,
    status: 'pending',
    ...overrides,
  }
}

function makeTurn(overrides: Record<string, unknown> = {}) {
  return {
    turn_id: 'turn-group-1',
    group_id: 'grp-1',
    trigger_message_id: 'gm-sent-1',
    relay_mode: 'mentions_only',
    member_snapshot: [],
    target_cat_ids: ['cat-beta'],
    current_step: 0,
    max_steps: 4,
    token_budget: null,
    tokens_used: 0,
    cancel_epoch: 0,
    status: 'running',
    error: null,
    deadline_at: '2026-12-18T00:05:00Z',
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
    ...overrides,
  }
}

function renderGroupChat() {
  return render(
    <I18nProvider>
      <CatGroupHomeChat groupId="grp-1" groupTitle="Research Squad" />
    </I18nProvider>
  )
}

describe('Batch N2: CatGroupHomeChat', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()
    localStorage.setItem('nexus_language', 'en')

    mockCatsApi.listCats.mockResolvedValue({ items: [CAT_ALPHA, CAT_BETA], count: 2 })
    mockCatsApi.getGroupDetail.mockResolvedValue(GROUP_DETAIL)
    mockCatsApi.postGroupMessage.mockResolvedValue({
      message: {
        message_id: 'gm-sent-1',
        group_id: 'grp-1',
        sender_cat_id: 'cat-alpha',
        body: '@Beta Coder please review',
        mentions: ['cat-beta'],
        delivered_to: ['cat-beta'],
        hop_count: 1,
        lineage_id: 'lin-sent-1',
        parent_message_id: null,
        created_at: '2026-12-18T00:01:00Z',
      },
      deliveries: [],
      blocked: [],
    })

    mockCatsMetaApi.isAvailable.mockReturnValue(true)
    mockCatsMetaApi.listCatMeta.mockResolvedValue([
      {
        cat_id: 'cat-alpha',
        avatar_hash: 'a'.repeat(64),
        template_id: null,
        template_version: null,
        soul_pending: 0,
        metadata_pending: 0,
        updated_at: '2026-12-18T00:00:00Z',
      },
      {
        cat_id: 'cat-beta',
        avatar_hash: 'b'.repeat(64),
        template_id: null,
        template_version: null,
        soul_pending: 0,
        metadata_pending: 0,
        updated_at: '2026-12-18T00:00:00Z',
      },
    ])
    mockCatsMetaApi.getAvatarDataUrl.mockImplementation(async (hash: string) =>
      hash.startsWith('a') ? 'data:image/png;base64,AAAA' : 'data:image/png;base64,BBBB'
    )
    mockCatsMetaApi.listGroupUserMessages.mockResolvedValue([])
    mockCatsMetaApi.markGroupUserMessage.mockResolvedValue(undefined)
    mockCatsMetaApi.listGroupMessageDurations.mockResolvedValue({})
    mockCatsMetaApi.listGroupMessageRuns.mockResolvedValue({})
    mockCatsApi.getHostTraces.mockResolvedValue({ traces: {} })

    mockCatsRelayApi.isAvailable.mockReturnValue(true)
    mockCatsRelayApi.getPrefs.mockResolvedValue({
      group_id: 'grp-1',
      relay_mode: 'mentions_only',
      max_steps: 4,
      token_budget: null,
      updated_at: '2026-12-18T00:00:00Z',
    })
    mockCatsRelayApi.listTurns.mockResolvedValue([])
    mockCatsRelayApi.startTurn.mockResolvedValue(makeTurn())
    mockCatsRelayApi.cancelTurn.mockResolvedValue(null)

    mockApprovalApi.listPending.mockResolvedValue([])
    mockApprovalApi.decide.mockResolvedValue(null)
    mockApprovalApi.onUpdated.mockReturnValue(() => {})
    mockOpenCatsEventStream.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it('maps group messages to native ChatTimeline with distinct sender names and avatars', async () => {
    renderGroupChat()

    await screen.findByText('Hello from Alpha')
    await screen.findByText('Hi from Beta')

    await waitFor(() => {
      const names = screen.getAllByTestId('message-author-name').map(el => el.textContent)
      expect(names).toEqual(['Alpha Scholar', 'Beta Coder'])
    })

    await waitFor(() => {
      const avatars = screen.getAllByTestId('message-author-avatar')
      expect(avatars).toHaveLength(2)
      expect(avatars[0].getAttribute('src')).toBe('data:image/png;base64,AAAA')
      expect(avatars[1].getAttribute('src')).toBe('data:image/png;base64,BBBB')
    })
  })

  it('turns @mention candidates into structured mentions passed to catsRelayApi.startTurn', async () => {
    const { container } = renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    fireEvent.click(screen.getByTestId('group-reply-target-trigger'))
    fireEvent.click(screen.getByTestId('group-reply-target-mentions-only'))
    expect(screen.getByTestId('group-reply-target-trigger').textContent).toContain('Only when mentioned')

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: '@Be' } })
    const mentionButton = await screen.findByTestId('mention-session')
    expect(mentionButton.textContent).toContain('Beta Coder')
    fireEvent.click(mentionButton)
    expect((textarea as HTMLTextAreaElement).value).toBe('@Beta Coder ')

    fireEvent.change(textarea, { target: { value: '@Beta Coder please review' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      // B1/F1: upstream POST carries only sender + shape-defused body; relay startTurn is the sole mentions consumer.
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: '@\u200BBeta Coder please review',
      })
      expect(mockCatsRelayApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          groupId: 'grp-1',
          triggerMessageId: 'gm-sent-1',
          messageText: '@Beta Coder please review',
          senderCatId: 'cat-alpha',
          isHumanTrigger: true,
          mentions: ['cat-beta'],
          relayMode: 'mentions_only',
        })
      )
    })
    // The typed message is cleared while the relay turn keeps running in the background.
    expect((textarea as HTMLTextAreaElement).value).toBe('')
    expect(screen.getByTestId('group-turn-status').textContent).toMatch(/thinking|思考/i)
    expect(screen.queryByTestId('group-turn-step')).toBeNull()
    expect(container.querySelector('.chat-scroll')).toBeTruthy()
  })

  it('maps human group messages to right-aligned user bubbles and supports Orca author header + quote reply', async () => {
    mockCatsApi.getGroupDetail.mockResolvedValue({
      ...GROUP_DETAIL,
      messages: [
        {
          message_id: 'gm-user-1',
          group_id: 'grp-1',
          sender_cat_id: 'cat-alpha',
          client_message_id: 'group-user-1',
          body: 'Question from the human owner',
          mentions: [],
          delivered_to: [],
          hop_count: 0,
          lineage_id: 'lin-u1',
          parent_message_id: null,
          created_at: '2026-12-18T00:00:00Z',
        },
        ...GROUP_DETAIL.messages.map((message, index) =>
          index === 0 ? { ...message, duration_ms: 12400 } : message
        ),
      ],
    })
    const { container } = renderGroupChat()
    await screen.findByText('Question from the human owner')

    const userRow = container.querySelector('[data-role="user"]')
    expect(userRow?.textContent).toContain('Question from the human owner')
    expect(container.querySelectorAll('[data-role="user"]')).toHaveLength(1)
    expect(screen.getAllByTestId('message-author-name').map(el => el.textContent)).toEqual([
      'Alpha Scholar',
      'Beta Coder',
    ])
    const workedTime = screen.getAllByTestId('message-worked-time')[0].textContent ?? ''
    expect(workedTime).toContain('工作了 12s')
    expect(workedTime).not.toContain('<1s')

    const replyButtons = screen.getAllByTestId('chat-reply-button')
    expect(replyButtons).toHaveLength(2)
    fireEvent.click(replyButtons[1])
    const quote = await screen.findByTestId('group-reply-quote')
    expect(quote.textContent).toContain('Reply Beta Coder: Hi from Beta')

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'Sounds good, go ahead' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'Sounds good, go ahead',
      })
      expect(mockCatsMetaApi.markGroupUserMessage).toHaveBeenCalledWith('grp-1', 'gm-sent-1')
      expect(mockCatsRelayApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          groupId: 'grp-1',
          relayMode: 'mentions_only',
          mentions: ['cat-beta'],
          messageText: expect.stringContaining('[Replying to Beta Coder: Hi from Beta]'),
        })
      )
    })
    await waitFor(() => expect(screen.queryByTestId('group-reply-quote')).toBeNull())
  })

  it('prefers upstream duration_ms, falls back to host step_ms, and hides unknown worked time (G1-8)', async () => {
    mockCatsApi.getGroupDetail.mockResolvedValue({
      ...GROUP_DETAIL,
      messages: [
        {
          ...GROUP_DETAIL.messages[0],
          message_id: 'gm-upstream',
          body: 'Upstream duration message',
          duration_ms: 5000,
        },
        {
          ...GROUP_DETAIL.messages[1],
          message_id: 'gm-local',
          body: 'Host step duration message',
        },
        {
          ...GROUP_DETAIL.messages[1],
          message_id: 'gm-unknown',
          body: 'No duration message',
        },
      ],
    })
    mockCatsMetaApi.listGroupMessageDurations.mockResolvedValue({
      'gm-upstream': 99000,
      'gm-local': 12400,
    })

    renderGroupChat()
    await screen.findByText('Upstream duration message')
    await screen.findByText('Host step duration message')
    await screen.findByText('No duration message')

    await waitFor(() => expect(screen.getAllByTestId('message-worked-time')).toHaveLength(2))
    const texts = screen.getAllByTestId('message-worked-time').map(el => el.textContent ?? '')
    // Upstream duration_ms wins over the local map; local step_ms is used as fallback.
    expect(texts[0]).toContain('工作了 5.0s')
    expect(texts[0]).not.toContain('99s')
    expect(texts[1]).toContain('工作了 12s')
    expect(screen.queryByText(/<1s/)).toBeNull()
  })

  it('does not fake worked time when neither upstream nor host duration exists (G1-8)', async () => {
    renderGroupChat()
    await screen.findByText('Hello from Alpha')
    await screen.findByText('Hi from Beta')
    await waitFor(() => expect(mockCatsMetaApi.listGroupMessageDurations).toHaveBeenCalledWith('grp-1'))
    expect(screen.queryAllByTestId('message-worked-time')).toHaveLength(0)
    expect(screen.queryByText(/<1s/)).toBeNull()
  })

  it('ignores @mentions inside a reply quote header and accepts CJK-adjacent mentions (G1-3/G1-6)', async () => {
    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    fireEvent.click(screen.getByTestId('group-reply-target-trigger'))
    fireEvent.click(screen.getByTestId('group-reply-target-mentions-only'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, {
      target: { value: '[Replying to Alpha Scholar: hi @Alpha Scholar] @Beta Coder请处理' },
    })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: '[Replying to Alpha Scholar: hi @\u200BAlpha Scholar] @\u200BBeta Coder请处理',
      })
      expect(mockCatsRelayApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({ mentions: ['cat-beta'], senderCatId: 'cat-alpha' })
      )
    })
  })

  it('reloads host-only human marker from listGroupUserMessages without client_message_id metadata', async () => {
    mockCatsMetaApi.listGroupUserMessages.mockResolvedValue(['gm-host-marker'])
    mockCatsApi.getGroupDetail.mockResolvedValue({
      ...GROUP_DETAIL,
      messages: [
        ...GROUP_DETAIL.messages,
        {
          message_id: 'gm-host-marker',
          group_id: 'grp-1',
          sender_cat_id: 'cat-alpha',
          body: 'Marker-only user prompt',
          mentions: [],
          delivered_to: [],
          hop_count: 0,
          lineage_id: 'lin-u2',
          parent_message_id: null,
          created_at: '2026-12-18T00:00:03Z',
        },
      ],
    })

    const first = renderGroupChat()
    await screen.findByText('Marker-only user prompt')
    await waitFor(() => expect(first.container.querySelectorAll('[data-role="user"]')).toHaveLength(1))
    first.unmount()

    const reloaded = renderGroupChat()
    await screen.findByText('Marker-only user prompt')
    await waitFor(() => {
      const userRows = reloaded.container.querySelectorAll('[data-role="user"]')
      expect(userRows).toHaveLength(1)
      expect(userRows[0].textContent).toContain('Marker-only user prompt')
    })
  })

  it('broadcasts messages without any @mention to all active members via all_bots', async () => {
    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'What are your workspaces?' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'What are your workspaces?',
      })
      expect(mockCatsRelayApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          groupId: 'grp-1',
          relayMode: 'all_bots',
          mentions: [],
          messageText: 'What are your workspaces?',
        })
      )
    })
  })

  it('fixes the composer inside the viewport layout, hides model selector, and directs replies to a chosen Cat (G3)', async () => {
    const { container } = renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    expect(pane.className).toContain('flex')
    expect(pane.className).toContain('h-full')
    expect(pane.className).toContain('min-h-0')
    expect(pane.className).toContain('flex-1')
    expect(pane.className).toContain('flex-col')
    expect(pane.className).toContain('overflow-hidden')
    const scroll = container.querySelector('.chat-scroll')
    expect(scroll?.className).toContain('min-h-0')
    expect(scroll?.className).toContain('flex-1')
    expect(scroll?.className).toContain('overflow-y-auto')
    expect(screen.queryByTestId('model-selector-trigger')).toBeNull()

    const trigger = screen.getByTestId('group-reply-target-trigger')
    expect(trigger.textContent).toContain('Reply: All Cats')
    fireEvent.click(trigger)
    expect(screen.getByTestId('group-reply-target-menu').textContent).toContain('Who replies to your message')
    expect(screen.getByTestId('group-reply-target-all').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('group-reply-target-mentions-only').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('group-reply-target-avatar-cat-alpha').getAttribute('src')).toBe(
      'data:image/png;base64,AAAA'
    )
    expect(screen.getByTestId('group-reply-target-avatar-cat-beta').getAttribute('src')).toBe(
      'data:image/png;base64,BBBB'
    )

    fireEvent.click(screen.getByTestId('group-reply-target-cat-cat-beta'))
    expect(trigger.textContent).toContain('Reply: Beta Coder')
    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'Please answer directly' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'Please answer directly',
      })
      expect(mockCatsRelayApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({ mentions: ['cat-beta'], relayMode: 'mentions_only' })
      )
    })
  })

  it('all Cats mode broadcasts with all_bots even when the body contains an @mention (G3)', async () => {
    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: '@Beta Coder please all weigh in' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: '@\u200BBeta Coder please all weigh in',
      })
      expect(mockCatsRelayApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({ mentions: [], relayMode: 'all_bots' })
      )
    })
  })

  it('renders native ApprovalCard in place of the composer and names the waiting Cat', async () => {
    const askItem = pendingApproval({ approval_id: 'appr-group-ask-1', cat_id: 'cat-beta' })
    mockApprovalApi.listPending.mockResolvedValueOnce([askItem]).mockResolvedValueOnce([])

    renderGroupChat()

    const card = await screen.findByTestId('agent-permission-card')
    expect(card.textContent).toContain('Pick a framework')
    expect(card.querySelector('[data-testid="approval-single-radio"]')).toBeTruthy()
    const waitingLabel = screen.getByTestId('cat-group-approval-cat-name')
    expect(waitingLabel.textContent).toContain('Waiting for')
    expect(waitingLabel.textContent).toContain('Beta Coder')
    expect(screen.queryByTestId('cat-approval-cancel')).toBeNull()
    expect(screen.queryByPlaceholderText('Message the group, @ mention a Cat')).toBeNull()

    fireEvent.click(screen.getAllByTestId('approval-option-choice')[0])
    fireEvent.click(screen.getByTestId('approval-confirm'))

    await waitFor(() =>
      expect(mockApprovalApi.decide).toHaveBeenCalledWith({
        approval_id: 'appr-group-ask-1',
        decision: 'approve',
        updated_input: {
          questions: ASK_QUESTIONS,
          answers: { 'Pick a framework': 'React' },
        },
      })
    )
    await waitFor(() => expect(screen.queryByTestId('agent-permission-card')).toBeNull())
    expect(mockApprovalApi.listPending).toHaveBeenCalledTimes(2)
    expect(screen.getByPlaceholderText('Message the group, @ mention a Cat')).toBeTruthy()
  })

  it('hides the permission mode selector in group chat while keeping the model selector hidden (G3-1)', async () => {
    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    expect(screen.queryByTestId('permission-mode-selector')).toBeNull()
    expect(screen.queryByTestId('model-selector-trigger')).toBeNull()
    expect(screen.getByPlaceholderText('Message the group, @ mention a Cat')).toBeTruthy()
  })

  it('shows a light hint and does not silently post when mentions_only body has no @mention (G3-2)', async () => {
    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    fireEvent.click(screen.getByTestId('group-reply-target-trigger'))
    fireEvent.click(screen.getByTestId('group-reply-target-mentions-only'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'hello team, no mention here' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    const alert = await screen.findByTestId('chat-error')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toMatch(/will not wake any member|不会唤醒任何成员/i)
    expect(alert.textContent).toContain('@')
    expect(mockCatsApi.postGroupMessage).not.toHaveBeenCalled()
    expect(mockCatsRelayApi.startTurn).not.toHaveBeenCalled()
  })

  it('O3-C UI-3: toggles worked process, reuses ThinkingBlock/ActionStepRow, and handles empty/error retry', async () => {
    mockCatsApi.getGroupDetail.mockResolvedValue({
      ...GROUP_DETAIL,
      messages: [
        {
          ...GROUP_DETAIL.messages[0],
          message_id: 'gm-process',
          duration_ms: 2500,
          body: 'Reply with trace',
        },
        {
          ...GROUP_DETAIL.messages[1],
          message_id: 'gm-empty-trace',
          duration_ms: 500,
          body: 'Reply with empty trace',
        },
      ],
    })
    mockCatsMetaApi.listGroupMessageDurations.mockResolvedValue({
      'gm-process': 2500,
      'gm-empty-trace': 500,
    })
    mockCatsMetaApi.listGroupMessageRuns.mockResolvedValue({
      'gm-process': 'run-alpha-1',
      'gm-empty-trace': 'run-beta-empty',
    })
    mockCatsApi.getHostTraces.mockImplementation(async (catId: string) => {
      if (catId === 'cat-alpha') {
        return {
          traces: {
            'run-alpha-1': {
              run_id: 'run-alpha-1',
              thinking: 'Checking the repository layout before answering.',
              thinking_duration_ms: 1200,
              tool_steps: [
                {
                  id: 'step-1',
                  name: 'read_file',
                  arguments: { path: 'README.md' },
                  status: 'completed',
                  result: { content: 'read ok' },
                },
              ],
            },
          },
        }
      }
      return {
        traces: {
          'run-beta-empty': {
            run_id: 'run-beta-empty',
            thinking: '',
            thinking_duration_ms: 0,
            tool_steps: [],
          },
        },
      }
    })

    renderGroupChat()
    await screen.findByText('Reply with trace')
    await screen.findByText('Reply with empty trace')

    const toggles = await screen.findAllByTestId('message-worked-toggle')
    expect(toggles).toHaveLength(2)
    expect(toggles[0].getAttribute('aria-expanded')).toBe('false')
    expect(toggles[0].textContent).toContain('工作了 2.5s')
    // Static worked time is gone once the toggle is provided.
    expect(screen.queryAllByTestId('message-worked-time')).toHaveLength(0)

    fireEvent.click(toggles[0])
    expect(toggles[0].getAttribute('aria-expanded')).toBe('true')
    const panel = await screen.findByTestId('message-process-panel')
    await waitFor(() => expect(panel.textContent).toContain('Checking the repository layout before answering.'))
    await waitFor(() => expect(panel.textContent).toContain('README.md'))
    expect(mockCatsApi.getHostTraces).toHaveBeenCalledWith('cat-alpha')
    expect(panel.querySelector('[data-testid="message-process-error"]')).toBeNull()

    fireEvent.click(toggles[0])
    expect(toggles[0].getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('message-process-panel')).toBeNull()
    // Collapsing and reopening does not refetch the already loaded trace.
    fireEvent.click(toggles[0])
    await waitFor(() => expect(screen.getByTestId('message-process-panel').textContent).toContain('README.md'))
    expect(mockCatsApi.getHostTraces).toHaveBeenCalledTimes(1)

    // Empty execution record gives clear copy instead of a blank panel.
    fireEvent.click(toggles[1])
    expect(await screen.findByTestId('message-process-empty')).toBeTruthy()
    expect(screen.getByTestId('message-process-empty').textContent).toContain('未记录执行步骤')
  })

  it('O3-C UI-3: shows loading and error states and retries the trace request', async () => {
    mockCatsApi.getGroupDetail.mockResolvedValue({
      ...GROUP_DETAIL,
      messages: [{ ...GROUP_DETAIL.messages[0], message_id: 'gm-retry', duration_ms: 1000 }],
    })
    mockCatsMetaApi.listGroupMessageDurations.mockResolvedValue({ 'gm-retry': 1000 })
    mockCatsMetaApi.listGroupMessageRuns.mockResolvedValue({ 'gm-retry': 'run-retry' })
    let rejectFirst: (err: Error) => void = () => {}
    mockCatsApi.getHostTraces
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject
          })
      )
      .mockResolvedValueOnce({
        traces: {
          'run-retry': {
            run_id: 'run-retry',
            thinking: 'Retry trace loaded',
            thinking_duration_ms: 0,
            tool_steps: [],
          },
        },
      })

    renderGroupChat()
    await screen.findByText('Hello from Alpha')
    const toggle = await screen.findByTestId('message-worked-toggle')
    fireEvent.click(toggle)
    expect(screen.getByTestId('message-process-loading')).toBeTruthy()

    rejectFirst(new Error('trace store offline'))
    const errorBox = await screen.findByTestId('message-process-error')
    expect(errorBox.textContent).toContain('trace store offline')
    fireEvent.click(screen.getByTestId('message-process-retry'))

    await waitFor(() =>
      expect(screen.getByTestId('message-process-panel').textContent).toContain('Retry trace loaded')
    )
    expect(mockCatsApi.getHostTraces).toHaveBeenCalledTimes(2)
  })

  it('O3-C UI-6: renders compact HH:mm timestamps for users and assistants and skips invalid time', async () => {
    const validCreatedAt = new Date(2026, 11, 18, 9, 5).toISOString()
    mockCatsApi.getGroupDetail.mockResolvedValue({
      ...GROUP_DETAIL,
      messages: [
        {
          ...GROUP_DETAIL.messages[0],
          message_id: 'gm-user-time',
          client_message_id: 'group-user-1',
          body: 'User timestamp body',
          created_at: validCreatedAt,
        },
        {
          ...GROUP_DETAIL.messages[0],
          message_id: 'gm-assistant-time',
          body: 'Assistant timestamp body',
          created_at: validCreatedAt,
        },
        {
          ...GROUP_DETAIL.messages[1],
          message_id: 'gm-invalid-time',
          body: 'Missing timestamp body',
          created_at: '',
        },
      ],
    })

    const { container } = renderGroupChat()
    await screen.findByText('User timestamp body')
    await screen.findByText('Assistant timestamp body')
    await screen.findByText('Missing timestamp body')

    const times = await screen.findAllByTestId('message-timestamp')
    expect(times).toHaveLength(2)
    expect(times[0].tagName).toBe('TIME')
    expect(times[0].textContent).toBe('09:05')
    expect(times[0].getAttribute('dateTime')).toBe(new Date(validCreatedAt).toISOString())
    expect(times[0].getAttribute('title')).toBeTruthy()
    expect(times[1].textContent).toBe('09:05')
    expect(container.textContent).not.toContain('Invalid Date')
    expect(Number.isNaN(new Date(times[0].getAttribute('dateTime') ?? '').getTime())).toBe(false)
  })

  it('O3-C UI-7: group preset/uploaded Cat avatars reuse the sidebar source instead of letter dots', async () => {
    mockCatsMetaApi.listCatMeta.mockResolvedValue([
      {
        cat_id: 'cat-alpha',
        avatar_hash: 'preset:cat-nova',
        template_id: null,
        template_version: null,
        soul_pending: 0,
        metadata_pending: 0,
        updated_at: '2026-12-18T00:00:00Z',
      },
      {
        cat_id: 'cat-beta',
        avatar_hash: 'b'.repeat(64),
        template_id: null,
        template_version: null,
        soul_pending: 0,
        metadata_pending: 0,
        updated_at: '2026-12-18T00:00:00Z',
      },
    ])

    renderGroupChat()
    await screen.findByText('Hello from Alpha')
    await screen.findByText('Hi from Beta')

    await waitFor(() => {
      expect(screen.getByTestId('cat-avatar-preset-cat-nova')).toBeTruthy()
      const img = screen.getAllByTestId('message-author-avatar')
      expect(img).toHaveLength(1)
      expect(img[0].getAttribute('src')).toBe('data:image/png;base64,BBBB')
    })
    // Both Cat authors resolve through CatAvatarBadge/img, never fallback letter dots.
    expect(screen.queryByTestId('message-author-icon')).toBeNull()
    expect(mockCatsMetaApi.getAvatarDataUrl).toHaveBeenCalledTimes(1)
    expect(mockCatsMetaApi.getAvatarDataUrl).toHaveBeenCalledWith('b'.repeat(64))
  })

  it('O3-D UI-4: @ mention popup shows Cat avatars and supports ArrowUp/Down, Tab/Enter, Escape and no-match close', async () => {
    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))
    await waitFor(() => expect(pane.getAttribute('data-cats-loaded')).toBe('true'))
    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat') as HTMLTextAreaElement

    fireEvent.change(textarea, { target: { value: '@' } })
    const popup = await screen.findByTestId('mention-popup')
    expect(popup.getAttribute('role')).toBe('listbox')
    const options = Array.from(popup.querySelectorAll('[role="option"]')) as HTMLButtonElement[]
    expect(options).toHaveLength(2)
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    expect(options[1].getAttribute('aria-selected')).toBe('false')
    expect(options[0].textContent).toContain('Alpha Scholar')
    expect(options[1].textContent).toContain('Beta Coder')

    await waitFor(() => {
      expect(screen.getByTestId('mention-avatar-cat-alpha')).toBeTruthy()
      expect(screen.getByTestId('mention-avatar-cat-beta')).toBeTruthy()
    })

    fireEvent.keyDown(textarea, { key: 'ArrowDown' })
    expect(options[0].getAttribute('aria-selected')).toBe('false')
    expect(options[1].getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    expect(options[0].getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(textarea, { key: 'Tab' })
    expect(textarea.value).toBe('@Alpha Scholar ')
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).toBeNull())

    // Non-space prefix gets a leading space; Enter inserts instead of sending.
    fireEvent.change(textarea, { target: { value: 'hi@Be' } })
    await screen.findByTestId('mention-popup')
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(textarea.value).toBe('hi @Beta Coder ')
    expect(mockCatsApi.postGroupMessage).not.toHaveBeenCalled()

    // No match hides the popup instead of showing an empty shell.
    fireEvent.change(textarea, { target: { value: '@NoSuchCat' } })
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).toBeNull())

    // Escape closes while keeping the typed text; typing again reopens.
    fireEvent.change(textarea, { target: { value: '@' } })
    await screen.findByTestId('mention-popup')
    fireEvent.keyDown(textarea, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).toBeNull())
    expect(textarea.value).toBe('@')
    fireEvent.change(textarea, { target: { value: '@Al' } })
    await screen.findByTestId('mention-popup')
  })

  it('F1: send with @ shape-defuses a newly added member cat_id without any pre-send getGroupDetail refresh', async () => {
    const timeline: string[] = []
    mockCatsApi.getGroupDetail.mockImplementation(async () => {
      timeline.push('detail')
      // The loaded snapshot never contains cat-new (member added later server-side).
      return GROUP_DETAIL
    })
    mockCatsApi.postGroupMessage.mockImplementation(
      async (_groupId: string, payload: { sender_cat_id: string; body: string }) => {
        timeline.push('post')
        return {
          message: {
            message_id: 'gm-sent-f1',
            group_id: 'grp-1',
            sender_cat_id: payload.sender_cat_id,
            body: payload.body,
            mentions: [],
            delivered_to: [],
            hop_count: 0,
            lineage_id: 'lin-f1',
            parent_message_id: null,
            created_at: '2026-12-18T00:01:00Z',
          },
          deliveries: [],
          blocked: [],
        }
      }
    )

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'cc @cat-new please look' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'cc @\u200Bcat-new please look',
      })
    })
    // Initial load -> POST -> post-success detail reload: no extra pre-send GET.
    expect(timeline.slice(0, 3)).toEqual(['detail', 'post', 'detail'])
    // Relay contract unchanged: raw message text + all_bots default reply scope.
    expect(mockCatsRelayApi.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'grp-1',
        messageText: 'cc @cat-new please look',
        senderCatId: 'cat-alpha',
        relayMode: 'all_bots',
      })
    )
  })

  it('F1: sending a body without @ does not refresh group members beyond the post-success reload', async () => {
    const timeline: string[] = []
    mockCatsApi.getGroupDetail.mockImplementation(async () => {
      timeline.push('detail')
      return GROUP_DETAIL
    })
    mockCatsApi.postGroupMessage.mockImplementation(
      async (_groupId: string, payload: { sender_cat_id: string; body: string }) => {
        timeline.push('post')
        return {
          message: {
            message_id: 'gm-sent-f1-plain',
            group_id: 'grp-1',
            sender_cat_id: payload.sender_cat_id,
            body: payload.body,
            mentions: [],
            delivered_to: [],
            hop_count: 0,
            lineage_id: 'lin-f1-plain',
            parent_message_id: null,
            created_at: '2026-12-18T00:01:00Z',
          },
          deliveries: [],
          blocked: [],
        }
      }
    )

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'plain update without at' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'plain update without at',
      })
    })
    expect(timeline.slice(0, 3)).toEqual(['detail', 'post', 'detail'])
  })

  it('F1: relay_mode off still posts the message but never calls startTurn, and the menu explains all-Cats replies', async () => {
    mockCatsRelayApi.getPrefs.mockResolvedValue({
      group_id: 'grp-1',
      relay_mode: 'off',
      max_steps: 4,
      token_budget: null,
      updated_at: '2026-12-18T00:00:00Z',
    })

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    // Non-error notice is shown while relay is off (default test locale is en).
    const notice = await screen.findByTestId('group-relay-off-notice')
    expect(notice.textContent).toContain('Group auto-reply is off')
    expect(notice.getAttribute('role')).not.toBe('alert')

    // Default reply target stays "All Cats", now annotated that every active member replies once.
    const trigger = screen.getByTestId('group-reply-target-trigger')
    expect(trigger.textContent).toContain('Reply: All Cats')
    fireEvent.click(trigger)
    expect(screen.getByTestId('group-reply-target-all').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('group-reply-target-all-hint').textContent).toContain('Triggers one reply from every active member')

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'ping everyone' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'ping everyone',
      })
    })
    expect(mockCatsRelayApi.startTurn).not.toHaveBeenCalled()
    expect(screen.queryByTestId('chat-error')).toBeNull()
  })

  it('F1: relay_mode off hard-gates startTurn even when a specific Cat or mentions_only scope is selected', async () => {
    mockCatsRelayApi.getPrefs.mockResolvedValue({
      group_id: 'grp-1',
      relay_mode: 'off',
      max_steps: 4,
      token_budget: null,
      updated_at: '2026-12-18T00:00:00Z',
    })

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    fireEvent.click(screen.getByTestId('group-reply-target-trigger'))
    fireEvent.click(screen.getByTestId('group-reply-target-cat-cat-beta'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: '@Beta Coder please answer' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: '@\u200BBeta Coder please answer',
      })
    })
    expect(mockCatsRelayApi.startTurn).not.toHaveBeenCalled()
    expect(screen.queryByTestId('chat-error')).toBeNull()

    // After send, scope resets to all; switching to mentions_only is still gated off.
    await waitFor(() => expect(screen.getByTestId('group-reply-target-trigger').textContent).toContain('Reply: All Cats'))
    fireEvent.click(screen.getByTestId('group-reply-target-trigger'))
    fireEvent.click(screen.getByTestId('group-reply-target-mentions-only'))
    fireEvent.change(textarea, { target: { value: 'second ping @cat-beta' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'second ping @\u200Bcat-beta',
      })
    })
    expect(mockCatsRelayApi.startTurn).not.toHaveBeenCalled()
    expect(screen.queryByTestId('chat-error')).toBeNull()
  })

  it('F11/F1-02: unresolved getPrefs fails closed — posts the message but never calls startTurn', async () => {
    mockCatsRelayApi.getPrefs.mockReturnValue(new Promise(() => {}))

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'prefs still loading' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'prefs still loading',
      })
    })
    expect(mockCatsRelayApi.startTurn).not.toHaveBeenCalled()
    expect(screen.queryByTestId('chat-error')).toBeNull()
  })

  it('F11/F1-02: rejected getPrefs fails closed — posts the message but never calls startTurn', async () => {
    mockCatsRelayApi.getPrefs.mockRejectedValue(new Error('prefs unavailable'))

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))

    const textarea = screen.getByPlaceholderText('Message the group, @ mention a Cat')
    fireEvent.change(textarea, { target: { value: 'prefs failed' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(mockCatsApi.postGroupMessage).toHaveBeenCalledWith('grp-1', {
        sender_cat_id: 'cat-alpha',
        body: 'prefs failed',
      })
    })
    expect(mockCatsRelayApi.startTurn).not.toHaveBeenCalled()
    expect(screen.queryByTestId('chat-error')).toBeNull()
  })

  it('O3-D formatWorkedMs: rounds to one decimal before the 10s threshold', () => {
    expect(formatWorkedMs(-1)).toBe('')
    expect(formatWorkedMs(Number.NaN)).toBe('')
    expect(formatWorkedMs(0)).toBe('<1s')
    expect(formatWorkedMs(500)).toBe('<1s')
    expect(formatWorkedMs(999)).toBe('<1s')
    expect(formatWorkedMs(1000)).toBe('1.0s')
    expect(formatWorkedMs(1200)).toBe('1.2s')
    expect(formatWorkedMs(5000)).toBe('5.0s')
    expect(formatWorkedMs(9999)).toBe('10s')
    expect(formatWorkedMs(10000)).toBe('10s')
    expect(formatWorkedMs(12400)).toBe('12s')
  })

  it('O3-J formatWorkedMs/Duration: 1m 57s, whole minutes and 1h 5m boundaries', () => {
    expect(formatWorkedDuration(58000)).toBe('58s')
    expect(formatWorkedDuration(117000)).toBe('1m 57s')
    expect(formatWorkedDuration(120000)).toBe('2m')
    expect(formatWorkedDuration(60000)).toBe('1m')
    expect(formatWorkedDuration(3660000)).toBe('1h 1m')
    expect(formatWorkedDuration(3900000)).toBe('1h 5m')
    expect(formatWorkedDuration(3600000)).toBe('1h')
    expect(formatWorkedDuration(3599000)).toBe('59m 59s')
    expect(formatWorkedDuration(3599999)).toBe('1h')
    expect(formatWorkedMs(117000)).toBe('1m 57s')
  })

  it('O3-J tool summary: aggregates mixed tool categories and toggles detail rows', () => {
    const steps: ToolStepGroupItem[] = [
      { id: 's1', name: 'Read', arguments: { file_path: 'a.ts' }, status: 'completed', workedMs: 1200 },
      { id: 's2', name: 'Grep', arguments: { query: 'foo' }, status: 'completed', workedMs: 12000 },
      { id: 's3', name: 'Bash', arguments: { command: 'npm test' }, status: 'completed', workedMs: 58000 },
      { id: 's4', name: 'execute', arguments: { command: 'gh api repos/a/b' }, status: 'completed' },
      { id: 's5', name: 'WebSearch', arguments: { query: 'orca cats' }, status: 'completed' },
      { id: 's6', name: 'Edit', arguments: { file_path: 'b.ts' }, status: 'completed' },
    ]
    expect(formatToolStepsSummary(steps)).toBe(
      '已读取 2 个文件、已运行 2 条命令、已搜索网页 1 次、已编辑 1 个文件'
    )
    expect(describeLiveAction('Bash', { command: 'gh api repos/nexus/cats' })).toBe(
      'execute: gh api repos/nexus/cats'
    )
    expect(describeLiveAction('Read', { file_path: 'src/app.ts' })).toBe('read: src/app.ts')
    expect(describeLiveAction('WebSearch', { query: 'orca cats' })).toBe('search: orca cats')
    render(<ToolStepGroup steps={steps} />)
    const toggle = screen.getByTestId('tool-step-summary-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toContain(
      '已读取 2 个文件、已运行 2 条命令、已搜索网页 1 次、已编辑 1 个文件'
    )
    expect(screen.queryByTestId('tool-step-summary-details')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('tool-step-summary-details')).toBeTruthy()
    const rows = screen.getAllByTestId('action-step-row')
    expect(rows).toHaveLength(6)
    expect(rows[2].textContent).toContain('完成 · 58s')
    expect(rows[0].textContent).toContain('完成 · 1.2s')
    // Clicking a detail row preserves full args/output expansion.
    fireEvent.click(rows[2])
    expect(screen.getByText('调用参数:')).toBeTruthy()
    expect(screen.getAllByText(/npm test/).length).toBeGreaterThanOrEqual(2)
    fireEvent.click(toggle)
    expect(screen.queryByTestId('tool-step-summary-details')).toBeNull()
  })

  it('O3-J ActionStepRow: single-line completed duration and live running command preview', () => {
    const { rerender } = render(
      <ActionStepRow
        toolCall={{ id: 'cmd-1', name: 'Bash', arguments: { command: 'gh api repos/nexus/cats' } }}
        status="completed"
        workedMs={58000}
      />
    )
    expect(screen.getByTestId('action-step-title').textContent).toContain('gh api repos/nexus/cats')
    expect(screen.getByTestId('action-step-meta').textContent).toBe('完成 · 58s')
    expect(screen.getByTestId('action-step-title').className).toContain('truncate')
    expect(screen.getByTestId('action-step-title').className).toContain('whitespace-nowrap')

    rerender(
      <ActionStepRow
        toolCall={{ id: 'cmd-2', name: 'Bash', arguments: { command: 'npm run test:e2e -- --reporter=line' } }}
        status="running"
        runningCount={2}
      />
    )
    expect(screen.getByTestId('action-step-title').textContent).toBe(
      '正在运行 2 条命令 npm run test:e2e -- --reporter=line'
    )
    expect(screen.getByTestId('action-step-row').getAttribute('data-status')).toBe('running')
    expect(screen.queryByTestId('action-step-meta')).toBeNull()

    rerender(
      <ActionStepRow
        toolCall={{ id: 'read-1', name: 'Read', arguments: { file_path: 'src/app.ts' } }}
        status="running"
      />
    )
    expect(screen.getByTestId('action-step-title').textContent).toBe(
      '正在运行 1 个文件 src/app.ts'
    )
  })

  it('reuses the Cats SSE stream to render a failed run as a normal timeline bubble with the shared failure prompt', async () => {
    const handlersByCat = new Map<string, any>()
    mockOpenCatsEventStream.mockImplementation((catId: string, handlers: any) => {
      handlersByCat.set(catId, handlers)
      return new Promise<void>(() => {})
    })
    mockCatsRelayApi.listTurns.mockResolvedValue([makeTurn({ status: 'running' })])

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))
    await waitFor(() => expect(handlersByCat.has('cat-beta')).toBe(true))
    expect(mockOpenCatsEventStream.mock.calls.map(call => call[0]).sort()).toEqual(['cat-alpha', 'cat-beta'])

    const beta = handlersByCat.get('cat-beta')
    const base = {
      cat_id: 'cat-beta',
      generation: 2,
      checkpoint_seq: 0,
      created_at: '2026-12-18T00:00:05Z',
      updated_at: '2026-12-18T00:00:06Z',
    }
    await act(async () => {
      beta.onMessage({
        cat_id: 'cat-beta',
        run_id: 'run-group-fail-1',
        message: {
          ...base,
          message_id: 'msg-cat-user-1',
          role: 'user',
          client_message_id: 'relay-turn-group-1-cat-beta',
          run_id: 'run-group-fail-1',
          status: 'committed',
          content: 'please review',
        },
      })
      beta.onRunUpdated({
        cat_id: 'cat-beta',
        run: {
          run_id: 'run-group-fail-1',
          cat_id: 'cat-beta',
          generation: 2,
          status: 'failed',
          provider: 'openai',
          model: 'gpt-5',
          effort: 'medium',
          error_message: 'provider HTTP 429: insufficient quota api_key=sk-secret12345678',
          interrupted_reason: null,
          created_at: '2026-12-18T00:00:05Z',
          updated_at: '2026-12-18T00:00:06Z',
        },
      })
      beta.onMessage({
        cat_id: 'cat-beta',
        run_id: 'run-group-fail-1',
        message: {
          ...base,
          message_id: 'msg-cat-assistant-1',
          role: 'assistant',
          client_message_id: null,
          run_id: 'run-group-fail-1',
          status: 'failed',
          content: '',
        },
      })
    })

    await waitFor(() => {
      expect(pane.textContent).toContain('Failure reason: provider HTTP 429: insufficient quota')
    })
    expect(pane.textContent).not.toContain('sk-secret12345678')
    expect(screen.queryByTestId('chat-error')).toBeNull()
    const names = screen.getAllByTestId('message-author-name').map(el => el.textContent)
    expect(names).toEqual(['Alpha Scholar', 'Beta Coder', 'Beta Coder'])
  })

  it('ignores SSE runs that do not belong to the active group turn (Home Chat / older turns stay out of the group timeline)', async () => {
    const handlersByCat = new Map<string, any>()
    mockOpenCatsEventStream.mockImplementation((catId: string, handlers: any) => {
      handlersByCat.set(catId, handlers)
      return new Promise<void>(() => {})
    })
    mockCatsRelayApi.listTurns.mockResolvedValue([makeTurn({ status: 'running' })])

    renderGroupChat()
    const pane = await screen.findByTestId('cat-group-home-chat')
    await waitFor(() => expect(pane.getAttribute('data-loaded')).toBe('true'))
    await waitFor(() => expect(handlersByCat.has('cat-beta')).toBe(true))

    const beta = handlersByCat.get('cat-beta')
    const base = {
      cat_id: 'cat-beta',
      generation: 1,
      checkpoint_seq: 0,
      created_at: '2026-12-18T00:00:05Z',
      updated_at: '2026-12-18T00:00:06Z',
    }
    const failedRun = (runId: string, errorMessage: string) => ({
      cat_id: 'cat-beta',
      run: {
        run_id: runId,
        cat_id: 'cat-beta',
        generation: 1,
        status: 'failed',
        provider: 'openai',
        model: 'gpt-5',
        effort: 'medium',
        error_message: errorMessage,
        interrupted_reason: null,
        created_at: '2026-12-18T00:00:05Z',
        updated_at: '2026-12-18T00:00:06Z',
      },
    })
    const userMessage = (messageId: string, clientMessageId: string, runId: string) => ({
      cat_id: 'cat-beta',
      run_id: runId,
      message: {
        ...base,
        message_id: messageId,
        role: 'user',
        client_message_id: clientMessageId,
        run_id: runId,
        status: 'committed',
        content: 'prompt',
      },
    })

    await act(async () => {
      // Unrelated single-Cat Home Chat run on the same Cat.
      beta.onMessage(userMessage('m-home', 'home-msg-1', 'run-home-1'))
      beta.onRunUpdated(failedRun('run-home-1', 'home chat failure'))
      // Relay run from an earlier group turn.
      beta.onMessage(userMessage('m-old', 'relay-turn-group-0-cat-beta', 'run-old-turn'))
      beta.onRunUpdated(failedRun('run-old-turn', 'older group failure'))
      // Current group turn failure on the same stream.
      beta.onMessage(userMessage('m-cur', 'relay-turn-group-1-cat-beta', 'run-group-fail-2'))
      beta.onRunUpdated(failedRun('run-group-fail-2', 'current group failure'))
    })

    await waitFor(() => expect(pane.textContent).toContain('Failure reason: current group failure'))
    expect(pane.textContent).not.toContain('home chat failure')
    expect(pane.textContent).not.toContain('older group failure')
    expect(screen.queryByTestId('chat-error')).toBeNull()
  })
})
