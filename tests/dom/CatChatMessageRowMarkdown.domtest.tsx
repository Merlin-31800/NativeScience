// @vitest-environment jsdom
/**
 * P5-4 / C2: non-fullBleed CatChatMessageRow reuses MarkdownRenderer for assistant messages.
 *
 * - assistant messages render Markdown (bold / list / fenced code block)
 * - unsanitized script tags and inline event handlers are stripped by MarkdownRenderer/DOMPurify
 * - user messages stay literal pre-wrap text and are not parsed as Markdown
 * - streaming rows keep aria-live semantics and an empty streaming placeholder
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { CatChatMessageRow, type CatChatMessageRowProps } from '../../src/renderer/src/components/cats/CatChatMessageRow'
import type { ChatMessageRecord } from '../../src/renderer/src/services/catsApi'
import { I18nProvider } from '../../src/renderer/src/i18n'

function makeMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    message_id: 'msg-1',
    cat_id: 'cat-1',
    generation: 1,
    role: 'assistant',
    client_message_id: null,
    run_id: null,
    status: 'completed',
    content: '',
    checkpoint_seq: 0,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
    ...overrides,
  }
}

function renderRow(
  message: ChatMessageRecord,
  overrides: Partial<CatChatMessageRowProps> = {}
): ReturnType<typeof render> {
  const props: CatChatMessageRowProps = {
    message,
    fullBleed: false,
    failureDetail: null,
    thinkingExpanded: false,
    branchDisabled: false,
    onToggleThinking: vi.fn(),
    onBranch: vi.fn(),
    onFork: vi.fn(),
    ...overrides,
  }
  return render(
    <I18nProvider>
      <CatChatMessageRow {...props} />
    </I18nProvider>
  )
}

describe('CatChatMessageRow non-fullBleed MarkdownRenderer reuse', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('nexus_language', 'en')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('renders assistant Markdown as bold, list, and fenced code block HTML', () => {
    renderRow(
      makeMessage({
        message_id: 'md-assistant',
        role: 'assistant',
        content: '**Bold answer**\n\n- alpha\n- beta\n\n```ts\nconst answer = 42\n```',
      })
    )

    const row = screen.getByTestId('chat-message-md-assistant')
    expect(row.querySelector('.nexus-markdown')).toBeTruthy()
    expect(row.querySelector('strong')?.textContent).toBe('Bold answer')
    expect(Array.from(row.querySelectorAll('li')).map(li => li.textContent)).toEqual(['alpha', 'beta'])
    expect(row.querySelector('pre code')?.textContent).toBe('const answer = 42')
  })

  it('sanitizes script tags and inline event handlers in rendered assistant Markdown', () => {
    renderRow(
      makeMessage({
        message_id: 'md-xss',
        role: 'assistant',
        content:
          'Safe text <script>window.__xss = 1</script><img src="x" onerror="window.__xss = 2" />',
      })
    )

    const row = screen.getByTestId('chat-message-md-xss')
    expect(row.textContent).toContain('Safe text')
    expect(row.querySelector('script')).toBeNull()
    expect(row.innerHTML.toLowerCase()).not.toContain('<script')
    expect(row.innerHTML.toLowerCase()).not.toContain('onerror')
  })

  it('keeps user messages as literal pre-wrap text without Markdown parsing', () => {
    renderRow(
      makeMessage({
        message_id: 'md-user',
        role: 'user',
        content: '**not bold**\n\n- not a list\nliteral <script>tag</script>',
      })
    )

    const row = screen.getByTestId('chat-message-md-user')
    expect(row.querySelector('.nexus-markdown')).toBeNull()
    expect(row.querySelector('strong')).toBeNull()
    expect(row.querySelector('li')).toBeNull()
    expect(row.textContent).toContain('**not bold**')
    expect(row.textContent).toContain('- not a list')
    expect(row.textContent).toContain('literal <script>tag</script>')

    const body = Array.from(row.querySelectorAll('div')).find(el =>
      el.textContent?.includes('**not bold**')
    ) as HTMLElement | undefined
    expect(body).toBeTruthy()
    expect(body?.style.whiteSpace).toBe('pre-wrap')
  })

  it('preserves aria-live on streaming assistant rows and renders Markdown', () => {
    renderRow(
      makeMessage({
        message_id: 'md-streaming',
        role: 'assistant',
        status: 'streaming',
        content: 'Streaming **answer**',
      })
    )

    const row = screen.getByTestId('chat-message-md-streaming')
    const live = row.querySelector('[aria-live="polite"]')
    expect(live).toBeTruthy()
    expect(live?.getAttribute('aria-atomic')).toBe('false')
    expect(live?.textContent).toContain('Streaming')
    expect(row.querySelector('strong')?.textContent).toBe('answer')
  })

  it('keeps the streaming placeholder for empty assistant content outside fullBleed mode', () => {
    renderRow(
      makeMessage({
        message_id: 'md-streaming-empty',
        role: 'assistant',
        status: 'streaming',
        content: '',
      })
    )

    const row = screen.getByTestId('chat-message-md-streaming-empty')
    const live = row.querySelector('[aria-live="polite"]')
    expect(live).toBeTruthy()
    expect(live?.textContent).toBe('…')
  })

  it('marks message text, thinking content, and status banners select-text while keeping response toolbar select-none', () => {
    // fullBleed assistant with thinking + response tools
    renderRow(
      makeMessage({
        message_id: 'sel-full-assistant',
        role: 'assistant',
        status: 'interrupted',
        content: 'Assistant **markdown** reply',
      }),
      {
        fullBleed: true,
        failureDetail: 'Network timeout',
        thinkingExpanded: true,
        runTrace: {
          run_id: 'run-1',
          thinking: 'Step-by-step reasoning',
          thinking_duration_ms: 1200,
        },
      }
    )

    const fullAssistantRow = screen.getByTestId('chat-message-sel-full-assistant')
    const markdownEl = fullAssistantRow.querySelector('.nexus-markdown')
    expect(markdownEl?.closest('.select-text')).toBeTruthy()
    expect(markdownEl?.closest('.select-none')).toBeNull()

    const tools = fullAssistantRow.querySelector('.ns-response-tools')
    expect(tools?.classList.contains('select-none')).toBe(true)

    const thinkingBody = Array.from(fullAssistantRow.querySelectorAll('.select-text')).find(el =>
      el.textContent?.includes('Step-by-step reasoning')
    )
    expect(thinkingBody).toBeTruthy()

    expect(screen.getByTestId('chat-interrupted-sel-full-assistant').classList.contains('select-text')).toBe(true)
    expect(screen.getByTestId('chat-failure-sel-full-assistant').classList.contains('select-text')).toBe(true)

    // fullBleed user message
    renderRow(
      makeMessage({
        message_id: 'sel-full-user',
        role: 'user',
        content: 'Full bleed user prompt',
      }),
      { fullBleed: true }
    )
    const fullUserRow = screen.getByTestId('chat-message-sel-full-user')
    const fullUserBody = Array.from(fullUserRow.querySelectorAll('.select-text')).find(el =>
      el.textContent?.includes('Full bleed user prompt')
    )
    expect(fullUserBody).toBeTruthy()

    // workbench (non-fullBleed) assistant & user messages
    renderRow(
      makeMessage({
        message_id: 'sel-wb-assistant',
        role: 'assistant',
        content: 'Workbench markdown',
      }),
      { fullBleed: false }
    )
    const wbAssistantRow = screen.getByTestId('chat-message-sel-wb-assistant')
    expect(wbAssistantRow.querySelector('.nexus-markdown')?.closest('.select-text')).toBeTruthy()

    renderRow(
      makeMessage({
        message_id: 'sel-wb-user',
        role: 'user',
        content: 'Workbench user prompt',
      }),
      { fullBleed: false }
    )
    const wbUserRow = screen.getByTestId('chat-message-sel-wb-user')
    const wbUserBody = Array.from(wbUserRow.querySelectorAll('.select-text')).find(el =>
      el.textContent?.includes('Workbench user prompt')
    )
    expect(wbUserBody).toBeTruthy()
  })
})