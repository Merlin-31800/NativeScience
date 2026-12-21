// @vitest-environment happy-dom
/**
 * Batch P3-1 renderer regression suite:
 * - R1: chat.delta racing ahead of POST /chat response must not clobber streamed text,
 *       must keep user message before its assistant message, and must not revert terminal
 *       message/run state (no stuck run bar / stuck streaming badge).
 * - R2: React.memo message rows skip unchanged completed messages while another row streams.
 * - R3: streaming deltas are coalesced per frame/30ms and aria-live is scoped to the
 *       streaming node only, never the whole chat-messages list.
 * - R4: thinking / tool_steps render in arrival order inside the message row.
 */
import React, { Profiler } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, waitFor, cleanup, act } from '@testing-library/react'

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
  onUpdated: vi.fn(),
}))
const mockStream = vi.hoisted(() => vi.fn())
const usageSpy = vi.hoisted(() => ({
  label: vi.fn(),
  title: vi.fn(),
}))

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

vi.mock('../../src/renderer/src/utils/messageUsage', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/utils/messageUsage')>(
    '../../src/renderer/src/utils/messageUsage'
  )
  return {
    ...actual,
    formatUsageLabel: (usage: Parameters<typeof actual.formatUsageLabel>[0]) => {
      usageSpy.label(usage)
      return actual.formatUsageLabel(usage)
    },
    formatUsageTitle: (usage: Parameters<typeof actual.formatUsageTitle>[0]) => {
      usageSpy.title(usage)
      return actual.formatUsageTitle(usage)
    },
  }
})

import { CatHomeChat } from '../../src/renderer/src/components/cats/CatHomeChat'
import { I18nProvider } from '../../src/renderer/src/i18n'

interface StreamHandlers {
  onDelta?: (event: Record<string, unknown>) => void
  onMessage?: (event: Record<string, unknown>) => void
  onRunUpdated?: (event: Record<string, unknown>) => void
  onHostTrace?: (event: Record<string, unknown>) => void
  onResyncRequired?: () => void
  onError?: (error: unknown) => void
}

let streamHandlers: StreamHandlers | null = null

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

function messageRecord(overrides: Record<string, unknown>) {
  return {
    message_id: 'm-1',
    cat_id: 'cat-alpha',
    generation: 1,
    role: 'user',
    client_message_id: null,
    run_id: 'run-1',
    status: 'completed',
    content: '',
    checkpoint_seq: 1,
    created_at: '2026-12-17T00:00:00Z',
    updated_at: '2026-12-17T00:00:00Z',
    ...overrides,
  }
}

function runRecord(overrides: Record<string, unknown>) {
  return {
    run_id: 'run-1',
    cat_id: 'cat-alpha',
    generation: 1,
    status: 'running',
    provider: 'openai',
    model: 'gpt-5',
    effort: 'medium',
    error_message: null,
    interrupted_reason: null,
    created_at: '2026-12-17T00:00:00Z',
    updated_at: '2026-12-17T00:00:00Z',
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

function chatTree(options: { fullBleed?: boolean; active?: boolean } = {}) {
  return (
    <I18nProvider>
      <CatHomeChat
        catId="cat-alpha"
        fullBleed={options.fullBleed}
        active={options.active}
      />
    </I18nProvider>
  )
}

function renderChat(options: { fullBleed?: boolean; active?: boolean } = {}) {
  return render(chatTree(options))
}

describe('Batch P3-1 CatHomeChat renderer regressions', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()
    localStorage.setItem('nexus_language', 'en')
    streamHandlers = null
    mockStream.mockImplementation(async (_catId: string, handlers: StreamHandlers) => {
      streamHandlers = handlers
    })
    mockApprovalApi.listPending.mockResolvedValue([])
    mockApprovalApi.onUpdated.mockReturnValue(() => undefined)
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
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  function getMessageRow(id: string): HTMLElement | null {
    return document.querySelector(`[data-msg-id="${id}"]`) as HTMLElement | null
  }

  async function findMessageRow(id: string): Promise<HTMLElement> {
    let found: HTMLElement | null = null
    await waitFor(() => {
      found = getMessageRow(id)
      expect(found).toBeTruthy()
    })
    return found!
  }

  function getTimeline(): HTMLElement {
    const el = document.querySelector('.ns-timeline') as HTMLElement | null
    expect(el).toBeTruthy()
    return el!
  }

  function getScrollEl(): HTMLElement {
    const el = document.querySelector('.chat-scroll') as HTMLElement | null
    expect(el).toBeTruthy()
    return el!
  }

  async function startSend(content: string) {
    fireEvent.change(screen.getByPlaceholderText(/Message this cat/), { target: { value: content } })
    fireEvent.click(screen.getByTitle('Send'))
    await waitFor(() => expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1))
  }

  it('R1: chat.delta beating POST /chat keeps streamed text and puts user before assistant', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({ message_id: 'm-old-u', role: 'user', run_id: 'run-old', content: 'Earlier question' }),
        messageRecord({
          message_id: 'm-old-a',
          role: 'assistant',
          run_id: 'run-old',
          content: 'Earlier answer',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })
    const sendDeferred = deferred<unknown>()
    mockCatsApi.sendChatMessage.mockReturnValue(sendDeferred.promise)

    renderChat()
    await findMessageRow('m-old-a')
    expect(streamHandlers).toBeTruthy()

    await startSend('Hello cat')

    // SSE delta overtakes POST /chat response.
    await act(async () => {
      streamHandlers!.onDelta!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message_id: 'm-assistant',
        delta: 'Streamed ',
      })
      streamHandlers!.onDelta!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message_id: 'm-assistant',
        delta: 'text',
      })
    })
    await waitFor(() =>
      expect(getMessageRow('m-assistant')?.textContent).toContain('Streamed text')
    )

    // Late POST response carries an empty assistant snapshot and a running run.
    await act(async () => {
      sendDeferred.resolve({
        user_message: messageRecord({
          message_id: 'm-user',
          role: 'user',
          run_id: 'run-1',
          status: 'completed',
          content: 'Hello cat',
          generation: 2,
        }),
        assistant_message: messageRecord({
          message_id: 'm-assistant',
          role: 'assistant',
          run_id: 'run-1',
          status: 'streaming',
          content: '',
          generation: 2,
          checkpoint_seq: 2,
        }),
        run: runRecord({ run_id: 'run-1', status: 'running', generation: 2 }),
      })
      await Promise.resolve()
    })

    await findMessageRow('m-user')
    const ids = Array.from(
      getTimeline().querySelectorAll('[data-msg-id]')
    ).map(el => el.getAttribute('data-msg-id'))
    expect(ids).toEqual(['m-old-u', 'm-old-a', 'm-user', 'm-assistant'])
    expect(getMessageRow('m-assistant')?.textContent).toContain('Streamed text')

    // The row must still be streaming so later deltas keep landing.
    await act(async () => {
      streamHandlers!.onDelta!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message_id: 'm-assistant',
        delta: ' more',
      })
    })
    await waitFor(() =>
      expect(getMessageRow('m-assistant')?.textContent).toContain(
        'Streamed text more'
      )
    )
  })

  it('R1: terminal SSE state arriving before POST /chat is not reverted into stuck running/streaming', async () => {
    const sendDeferred = deferred<unknown>()
    mockCatsApi.sendChatMessage.mockReturnValue(sendDeferred.promise)

    renderChat()
    await waitFor(() => expect(streamHandlers).toBeTruthy())
    await startSend('Hello cat')

    await act(async () => {
      streamHandlers!.onDelta!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message_id: 'm-assistant',
        delta: 'Hello ',
      })
    })
    await waitFor(() =>
      expect(getMessageRow('m-assistant')?.textContent).toContain('Hello ')
    )

    await act(async () => {
      streamHandlers!.onRunUpdated!({
        cat_id: 'cat-alpha',
        run: runRecord({ run_id: 'run-1', status: 'running' }),
      })
      streamHandlers!.onMessage!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message: messageRecord({
          message_id: 'm-assistant',
          role: 'assistant',
          run_id: 'run-1',
          status: 'completed',
          content: 'Hello final',
          checkpoint_seq: 2,
        }),
      })
      streamHandlers!.onRunUpdated!({
        cat_id: 'cat-alpha',
        run: runRecord({ run_id: 'run-1', status: 'completed' }),
      })
    })
    await waitFor(() =>
      expect(getMessageRow('m-assistant')?.querySelector('.ns-response-tools')).toBeTruthy()
    )
    expect(screen.queryByTitle('Stop generation')).toBeNull()

    // Stale POST response: empty streaming assistant + running run must be ignored.
    await act(async () => {
      sendDeferred.resolve({
        user_message: messageRecord({
          message_id: 'm-user',
          role: 'user',
          run_id: 'run-1',
          status: 'completed',
          content: 'Hello cat',
        }),
        assistant_message: messageRecord({
          message_id: 'm-assistant',
          role: 'assistant',
          run_id: 'run-1',
          status: 'streaming',
          content: '',
          checkpoint_seq: 2,
        }),
        run: runRecord({ run_id: 'run-1', status: 'running' }),
      })
      await Promise.resolve()
    })

    await findMessageRow('m-user')
    expect(getMessageRow('m-assistant')?.querySelector('.ns-response-tools')).toBeTruthy()
    expect(getMessageRow('m-assistant')?.textContent).toContain('Hello final')
    expect(screen.queryByTitle('Stop generation')).toBeNull()
    const ids = Array.from(
      getTimeline().querySelectorAll('[data-msg-id]')
    ).map(el => el.getAttribute('data-msg-id'))
    expect(ids.indexOf('m-user')).toBeGreaterThanOrEqual(0)
    expect(ids.indexOf('m-user')).toBeLessThan(ids.indexOf('m-assistant'))
  })

  it('R1: terminal chat.message alone clears the active run so a stale POST cannot leave the run bar stuck', async () => {
    const sendDeferred = deferred<unknown>()
    mockCatsApi.sendChatMessage.mockReturnValue(sendDeferred.promise)

    renderChat()
    await waitFor(() => expect(streamHandlers).toBeTruthy())
    await startSend('Hello cat')

    await act(async () => {
      streamHandlers!.onRunUpdated!({
        cat_id: 'cat-alpha',
        run: runRecord({ run_id: 'run-1', status: 'running' }),
      })
      streamHandlers!.onMessage!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message: messageRecord({
          message_id: 'm-assistant',
          role: 'assistant',
          run_id: 'run-1',
          status: 'completed',
          content: 'Done without run.updated',
          checkpoint_seq: 2,
        }),
      })
    })
    await waitFor(() =>
      expect(getMessageRow('m-assistant')?.querySelector('.ns-response-tools')).toBeTruthy()
    )
    expect(screen.queryByTitle('Stop generation')).toBeNull()

    await act(async () => {
      sendDeferred.resolve({
        user_message: messageRecord({
          message_id: 'm-user',
          role: 'user',
          run_id: null,
          status: 'completed',
          content: 'Hello cat',
        }),
        assistant_message: messageRecord({
          message_id: 'm-assistant',
          role: 'assistant',
          run_id: 'run-1',
          status: 'streaming',
          content: '',
          checkpoint_seq: 2,
        }),
        run: runRecord({ run_id: 'run-1', status: 'running' }),
      })
      await Promise.resolve()
    })

    await findMessageRow('m-user')
    expect(getMessageRow('m-assistant')?.querySelector('.ns-response-tools')).toBeTruthy()
    expect(getMessageRow('m-assistant')?.textContent).toContain(
      'Done without run.updated'
    )
    expect(screen.queryByTitle('Stop generation')).toBeNull()
    // user_message.run_id is null here: pair ordering must still hold via message ids.
    const ids = Array.from(
      getTimeline().querySelectorAll('[data-msg-id]')
    ).map(el => el.getAttribute('data-msg-id'))
    expect(ids.indexOf('m-user')).toBeGreaterThanOrEqual(0)
    expect(ids.indexOf('m-user')).toBeLessThan(ids.indexOf('m-assistant'))
  })

  it('R3: coalesces rapid deltas into few commits and scopes aria-live to the streaming node', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({ message_id: 'm-old-u', role: 'user', run_id: 'run-old', content: 'Q' }),
        messageRecord({
          message_id: 'm-old-a',
          role: 'assistant',
          run_id: 'run-old',
          content: 'A',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })

    let commits = 0
    render(
      <I18nProvider>
        <Profiler
          id="cat-home-chat"
          onRender={() => {
            commits += 1
          }}
        >
          <CatHomeChat catId="cat-alpha" />
        </Profiler>
      </I18nProvider>
    )
    await findMessageRow('m-old-a')
    expect(streamHandlers).toBeTruthy()

    const container = getTimeline()
    expect(container.getAttribute('aria-live')).toBeNull()
    expect(container.getAttribute('role')).toBeNull()
    expect(getMessageRow('m-old-a')?.querySelector('[aria-live]')).toBeNull()

    commits = 0
    const burstCount = 24
    await act(async () => {
      for (let i = 0; i < burstCount; i += 1) {
        streamHandlers!.onDelta!({
          cat_id: 'cat-alpha',
          run_id: 'run-1',
          message_id: 'm-assistant',
          delta: 'x',
        })
      }
    })
    await waitFor(() =>
      expect(getMessageRow('m-assistant')?.textContent).toContain(
        'x'.repeat(burstCount)
      )
    )
    expect(commits).toBeGreaterThanOrEqual(1)
    expect(commits).toBeLessThanOrEqual(3)

    const streamingRow = getMessageRow('m-assistant')!
    expect(streamingRow.getAttribute('data-role')).toBe('assistant')
    expect(streamingRow.querySelector('.ns-response-tools')).toBeNull()

    await act(async () => {
      streamHandlers!.onMessage!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message: messageRecord({
          message_id: 'm-assistant',
          role: 'assistant',
          run_id: 'run-1',
          status: 'completed',
          content: 'done',
          checkpoint_seq: 2,
        }),
      })
    })
    await waitFor(() =>
      expect(getMessageRow('m-assistant')?.querySelector('.ns-response-tools')).toBeTruthy()
    )
  })

  it('R2: memoized rows do not re-render unchanged completed messages while another row streams', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({
          message_id: 'm-old-a',
          role: 'assistant',
          run_id: 'run-old',
          content: 'Old answer',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })
    mockCatsApi.getHostTraces.mockResolvedValue({
      traces: {
        'run-old': {
          run_id: 'run-old',
          thinking: '',
          thinking_duration_ms: 0,
          usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, requests: 1 },
        },
      },
    })

    renderChat({ fullBleed: true })
    await screen.findByTestId('message-usage')
    await waitFor(() => expect(usageSpy.label).toHaveBeenCalled())
    const baselineCalls = usageSpy.label.mock.calls.length

    await act(async () => {
      streamHandlers!.onDelta!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message_id: 'm-stream',
        delta: 'chunk',
      })
    })
    await waitFor(() =>
      expect(getMessageRow('m-stream')?.textContent).toContain('chunk')
    )
    expect(usageSpy.label.mock.calls.length).toBe(baselineCalls)
  })

  it('R4: renders thinking and tool_steps in arrival order inside the message row', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({
          message_id: 'm-live',
          role: 'assistant',
          run_id: 'run-live',
          status: 'streaming',
          content: '',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })

    renderChat({ fullBleed: true })
    await findMessageRow('m-live')
    expect(streamHandlers).toBeTruthy()

    await act(async () => {
      streamHandlers!.onHostTrace!({
        cat_id: 'cat-alpha',
        run_id: 'run-live',
        thinking_delta: 'first thought ',
      })
    })
    await act(async () => {
      streamHandlers!.onHostTrace!({
        cat_id: 'cat-alpha',
        run_id: 'run-live',
        tool_step: {
          id: 'step-1',
          name: 'read_file',
          arguments: { path: 'README.md' },
          status: 'running',
        },
      })
    })
    await act(async () => {
      streamHandlers!.onHostTrace!({
        cat_id: 'cat-alpha',
        run_id: 'run-live',
        thinking_delta: 'second thought',
      })
    })

    const row = getMessageRow('m-live')!
    const orderedBlocks = Array.from(row.querySelectorAll('.group.my-1.select-none, .ns-step'))
    expect(orderedBlocks.length).toBe(3)
    expect(orderedBlocks[1].classList.contains('ns-step')).toBe(true)
    expect(orderedBlocks[2].textContent).toContain('second thought')
    // Expand first ThinkingBlock to verify its content too
    fireEvent.click(orderedBlocks[0].firstElementChild!)
    expect(orderedBlocks[0].textContent).toContain('first thought ')

    // Later status update for the same step must update in place, not jump after the second thought.
    await act(async () => {
      streamHandlers!.onHostTrace!({
        cat_id: 'cat-alpha',
        run_id: 'run-live',
        tool_step: {
          id: 'step-1',
          name: 'read_file',
          arguments: { path: 'README.md' },
          status: 'completed',
          result: { content: 'ok' },
        },
      })
    })
    const rowAfter = getMessageRow('m-live')!
    const stepAfter = rowAfter.querySelector('.ns-step')
    const secondAfter = Array.from(rowAfter.querySelectorAll('*')).find(
      el => el.textContent === 'second thought'
    )
    expect(rowAfter.querySelectorAll('.ns-step').length).toBe(1)
    expect(stepAfter!).toBeTruthy()
    expect(secondAfter!).toBeTruthy()
    const DOCUMENT_POSITION_FOLLOWING = 4
    expect(
      stepAfter!.compareDocumentPosition(secondAfter!) & DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('P4-2: fullBleed composer attaches a text file summary/path and sends it with the message', async () => {
    mockCatsApi.sendChatMessage.mockResolvedValue({
      user_message: messageRecord({ message_id: 'm-att-u', run_id: 'run-att', content: 'Please review' }),
      assistant_message: messageRecord({
        message_id: 'm-att-a',
        role: 'assistant',
        run_id: 'run-att',
        status: 'streaming',
        content: '',
        checkpoint_seq: 2,
      }),
      run: runRecord({ run_id: 'run-att', status: 'queued' }),
    })
    renderChat({ fullBleed: true })
    const attachButton = await screen.findByTitle('Add attachment or skills')
    expect(attachButton).toBeTruthy()

    const textFile = new File(
      ['line one\nline two\n' + 'x'.repeat(600)],
      'notes.txt',
      { type: 'text/plain' }
    )
    Object.defineProperty(textFile, 'path', { value: 'D:\\repo\\notes.txt' })
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [textFile] } })

    await screen.findByText('notes.txt')
    expect(document.querySelector('.ns-attachments')?.textContent).toContain('notes.txt')

    fireEvent.change(screen.getByPlaceholderText(/Message this cat/), { target: { value: 'Please review' } })
    fireEvent.click(screen.getByTitle('Send'))

    await waitFor(() => expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1))
    const payload = mockCatsApi.sendChatMessage.mock.calls[0][1] as { content: string }
    expect(payload.content).toContain('Please review')
    expect(payload.content).toContain('Text file: notes.txt')
    expect(payload.content).toContain('D:\\repo\\notes.txt')
    expect(payload.content).toContain('Summary: line one line two')
    expect(payload.content).toContain('…')
    expect(payload.content.length).toBeLessThan(1200)
    await waitFor(() => expect(document.querySelector('.ns-attachments')).toBeNull())
  })

  it('P4-2: fullBleed composer pastes an image reference, allows removal, and sends it', async () => {
    mockCatsApi.sendChatMessage.mockResolvedValue({
      user_message: messageRecord({ message_id: 'm-img-u', run_id: 'run-img', content: '[Attachment references]' }),
      assistant_message: messageRecord({
        message_id: 'm-img-a',
        role: 'assistant',
        run_id: 'run-img',
        status: 'streaming',
        content: '',
        checkpoint_seq: 2,
      }),
      run: runRecord({ run_id: 'run-img', status: 'queued' }),
    })
    renderChat({ fullBleed: true })
    const textarea = await screen.findByPlaceholderText(/Message this cat/)
    const imageFile = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' })
    const pasteImage = () =>
      fireEvent.paste(textarea, {
        clipboardData: {
          items: [{ type: 'image/png', getAsFile: () => imageFile }],
          files: [],
        },
      })

    pasteImage()
    await waitFor(() => expect(document.querySelector('.ns-attachments img[alt="shot.png"]')).toBeTruthy())

    fireEvent.click(screen.getByTitle('移除图片'))
    expect(document.querySelector('.ns-attachments')).toBeNull()

    pasteImage()
    await waitFor(() => expect(document.querySelector('.ns-attachments img[alt="shot.png"]')).toBeTruthy())
    fireEvent.click(screen.getByTitle('Send'))
    await waitFor(() => expect(mockCatsApi.sendChatMessage).toHaveBeenCalledTimes(1))
    const imagePayload = mockCatsApi.sendChatMessage.mock.calls[0][1] as { content: string }
    expect(imagePayload.content).toContain('Image: shot.png')
    expect(imagePayload.content).toContain('image/png')
    expect(imagePayload.content).not.toContain('data:image/')
    await waitFor(() => expect(document.querySelector('.ns-attachments')).toBeNull())
  })

  it('P6-4: inactive pane with no active run releases the SSE subscription after 5s and reconnects with REST resync on wake', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({ message_id: 'm-old-u', role: 'user', run_id: 'run-old', content: 'Earlier question' }),
        messageRecord({
          message_id: 'm-old-a',
          role: 'assistant',
          run_id: 'run-old',
          content: 'Earlier answer',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })
    const signals: AbortSignal[] = []
    let streamCalls = 0
    mockStream.mockImplementation(async (_catId: string, handlers: StreamHandlers, signal: AbortSignal) => {
      streamCalls += 1
      streamHandlers = handlers
      signals.push(signal)
    })

    const view = renderChat({ fullBleed: true, active: true })
    await findMessageRow('m-old-a')
    await waitFor(() => expect(streamCalls).toBe(1))
    expect(signals[0].aborted).toBe(false)
    const scrollEl = getScrollEl()
    scrollEl.scrollTop = 42

    vi.useFakeTimers()
    view.rerender(chatTree({ fullBleed: true, active: false }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4999)
    })
    expect(signals[0].aborted).toBe(false)
    expect(streamCalls).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(signals[0].aborted).toBe(true)
    expect(streamCalls).toBe(1)
    // Component stays mounted; message DOM, composer state, and scroll position are preserved.
    expect(getMessageRow('m-old-a')?.textContent).toContain('Earlier answer')
    expect(screen.getByPlaceholderText(/Message this cat/)).toBeTruthy()
    expect(getScrollEl().scrollTop).toBe(42)

    vi.useRealTimers()
    const historyCallsBeforeWake = mockCatsApi.getChatMessages.mock.calls.length
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({ message_id: 'm-old-u', role: 'user', run_id: 'run-old', content: 'Earlier question' }),
        messageRecord({
          message_id: 'm-old-a',
          role: 'assistant',
          run_id: 'run-old',
          content: 'Recovered answer after wake',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })

    await act(async () => {
      view.rerender(chatTree({ fullBleed: true, active: true }))
    })
    await waitFor(() => expect(streamCalls).toBe(2))
    expect(signals[1].aborted).toBe(false)
    await waitFor(() =>
      expect(mockCatsApi.getChatMessages.mock.calls.length).toBeGreaterThan(historyCallsBeforeWake)
    )
    await screen.findByText(/Recovered answer after wake/)
  })

  it('P6-4: terminal run.updated with missing local usage backfills getHostTraces exactly once per run', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({ message_id: 'm-u', role: 'user', run_id: 'run-1', content: 'Question' }),
        messageRecord({
          message_id: 'm-a',
          role: 'assistant',
          run_id: 'run-1',
          status: 'streaming',
          content: 'Final answer',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })
    mockCatsApi.getHostTraces.mockResolvedValue({ traces: {} })

    renderChat({ fullBleed: true })
    await findMessageRow('m-a')
    await waitFor(() => expect(mockCatsApi.getHostTraces).toHaveBeenCalledTimes(1))
    expect(streamHandlers).toBeTruthy()
    expect(screen.queryByTestId('message-usage')).toBeNull()

    mockCatsApi.getHostTraces.mockResolvedValue({
      traces: {
        'run-1': {
          run_id: 'run-1',
          thinking: 'reconciled thought',
          thinking_duration_ms: 120,
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, requests: 1 },
        },
      },
    })

    await act(async () => {
      streamHandlers!.onRunUpdated!({
        cat_id: 'cat-alpha',
        run: runRecord({ run_id: 'run-1', status: 'completed' }),
      })
    })
    await waitFor(() => expect(mockCatsApi.getHostTraces).toHaveBeenCalledTimes(2))
    await act(async () => {
      streamHandlers!.onMessage!({
        cat_id: 'cat-alpha',
        run_id: 'run-1',
        message: messageRecord({
          message_id: 'm-a',
          role: 'assistant',
          run_id: 'run-1',
          status: 'completed',
          content: 'Final answer',
          checkpoint_seq: 2,
        }),
      })
    })
    await screen.findByTestId('message-usage')
    expect(mockCatsApi.getHostTraces).toHaveBeenLastCalledWith('cat-alpha')

    // Duplicate terminal event (or SSE replay) must not trigger another reconciliation fetch.
    await act(async () => {
      streamHandlers!.onRunUpdated!({
        cat_id: 'cat-alpha',
        run: runRecord({ run_id: 'run-1', status: 'completed' }),
      })
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mockCatsApi.getHostTraces).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('message-usage')).toBeTruthy()
  })

  it('P6-Fix1: message row root uses content-visibility auto class (cv-auto)', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({ message_id: 'm-u', role: 'user', run_id: 'run-1', content: 'Hello' }),
        messageRecord({
          message_id: 'm-a',
          role: 'assistant',
          run_id: 'run-1',
          content: 'Hi there',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })

    renderChat()
    const row = await findMessageRow('m-a')
    expect(row.classList.contains('cv-auto')).toBe(true)
  })

  it('P6-Fix1: auto-scroll and stick detection are rAF-coalesced, layout-read deferred, and cancelled on unmount', async () => {
    mockCatsApi.getChatMessages.mockResolvedValue({
      generation: 1,
      messages: [
        messageRecord({ message_id: 'm-old-u', role: 'user', run_id: 'run-old', content: 'Q' }),
        messageRecord({
          message_id: 'm-old-a',
          role: 'assistant',
          run_id: 'run-old',
          content: 'A',
          checkpoint_seq: 2,
        }),
      ],
      active_run: null,
    })

    const originalRaf = window.requestAnimationFrame
    const originalCancel = window.cancelAnimationFrame
    let nextRafId = 1
    const pendingRafs = new Map<number, FrameRequestCallback>()
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    })
    const cancelSpy = vi.fn((id: number) => {
      pendingRafs.delete(id)
    })
    window.requestAnimationFrame = rafSpy as typeof window.requestAnimationFrame
    window.cancelAnimationFrame = cancelSpy as typeof window.cancelAnimationFrame
    const flushOneFrame = () => {
      const callbacks = Array.from(pendingRafs.values())
      pendingRafs.clear()
      act(() => {
        for (const cb of callbacks) cb(0)
      })
    }
    const flushAllFrames = () => {
      let guard = 0
      while (pendingRafs.size > 0 && guard < 20) {
        flushOneFrame()
        guard += 1
      }
    }
    const emitMessageUpdate = async (content: string) => {
      await act(async () => {
        streamHandlers!.onMessage!({
          cat_id: 'cat-alpha',
          run_id: 'run-old',
          message: messageRecord({
            message_id: 'm-old-a',
            role: 'assistant',
            run_id: 'run-old',
            content,
            checkpoint_seq: 2,
          }),
        })
      })
    }

    let view: ReturnType<typeof renderChat> | null = null
    try {
      view = renderChat({ fullBleed: true })
      await findMessageRow('m-old-a')
      expect(streamHandlers).toBeTruthy()
      flushAllFrames()
      expect(pendingRafs.size).toBe(0)

      const scrollEl = view.container.querySelector('.chat-scroll') as HTMLElement
      expect(scrollEl).toBeTruthy()
      let scrollHeightReads = 0
      let currentScrollHeight = 500
      Object.defineProperty(scrollEl, 'scrollHeight', {
        configurable: true,
        get: () => {
          scrollHeightReads += 1
          return currentScrollHeight
        },
      })
      Object.defineProperty(scrollEl, 'clientHeight', {
        configurable: true,
        get: () => 200,
      })
      scrollEl.scrollTop = 0
      rafSpy.mockClear()
      cancelSpy.mockClear()
      scrollHeightReads = 0

      // 三个独立 commit 落在同一帧前：只允许登记一个滚动 rAF，且 commit/effect 阶段不得读取 scrollHeight。
      await emitMessageUpdate('A1')
      await emitMessageUpdate('A2')
      await emitMessageUpdate('A3')
      expect(rafSpy).toHaveBeenCalledTimes(1)
      expect(scrollHeightReads).toBe(0)
      expect(scrollEl.scrollTop).toBe(0)
      flushOneFrame()
      expect(scrollHeightReads).toBe(1)
      expect(scrollEl.scrollTop).toBe(500)
      // content-visibility 把占位高度换成真实高度后，下一帧 settle 校验须再次对齐。
      expect(pendingRafs.size).toBe(1)
      currentScrollHeight = 900
      flushOneFrame()
      expect(scrollHeightReads).toBe(2)
      expect(scrollEl.scrollTop).toBe(900)
      expect(pendingRafs.size).toBe(1)
      flushAllFrames()
      expect(scrollHeightReads).toBeGreaterThan(2)
      expect(scrollEl.scrollTop).toBe(900)
      expect(pendingRafs.size).toBe(0)

      // onScroll 只登记检测意图，rAF 内读取几何并更新贴底状态；离开底部后不再触发自动滚动。
      rafSpy.mockClear()
      scrollHeightReads = 0
      scrollEl.scrollTop = 50
      fireEvent.scroll(scrollEl)
      expect(rafSpy).toHaveBeenCalledTimes(1)
      expect(scrollHeightReads).toBe(0)
      flushOneFrame()
      expect(scrollHeightReads).toBe(1)
      rafSpy.mockClear()
      await emitMessageUpdate('A4')
      expect(rafSpy).not.toHaveBeenCalled()
      expect(scrollEl.scrollTop).toBe(50)

      // 回到底部重新启用跟随，然后在下一次 rAF 触发前卸载：必须取消待执行 rAF。
      scrollEl.scrollTop = 700
      fireEvent.scroll(scrollEl)
      expect(rafSpy).toHaveBeenCalledTimes(1)
      flushOneFrame()
      rafSpy.mockClear()
      cancelSpy.mockClear()
      await emitMessageUpdate('A5')
      expect(rafSpy).toHaveBeenCalledTimes(1)
      const pendingId = Array.from(pendingRafs.keys())[0]
      expect(pendingId).toBeGreaterThan(0)
      view.unmount()
      view = null
      expect(cancelSpy).toHaveBeenCalledWith(pendingId)
      expect(pendingRafs.size).toBe(0)
    } finally {
      if (view) view.unmount()
      window.requestAnimationFrame = originalRaf
      window.cancelAnimationFrame = originalCancel
    }
  })
})