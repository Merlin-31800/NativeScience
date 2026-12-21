import { memo } from 'react'
import { Copy, GitBranch, GitFork } from 'lucide-react'
import { MarkdownRenderer } from '../MarkdownRenderer'
import { ThinkingBlock } from '../ChatTimeline'
import { ToolStepGroup, type ToolStepGroupItem } from '../ToolStepGroup'
import { useCatsText } from '../../i18n/cats'
import { formatUsageLabel, formatUsageTitle } from '../../utils/messageUsage'
import type { CatsTraceUsage, CatsToolStepTrace, ChatMessageRecord } from '../../services/catsApi'

export type ChatTraceBlock =
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool_step'; id: string; step: CatsToolStepTrace }

/**
 * Run trace with the additional arrival-order list built live from SSE host.trace events.
 * Historical records loaded over REST do not carry `blocks` and fall back to
 * thinking-then-tool_steps (the pre-existing rendering order).
 */
export interface ChatRunTraceState {
  run_id: string
  thinking: string
  thinking_duration_ms: number
  usage?: CatsTraceUsage
  tool_steps?: CatsToolStepTrace[]
  blocks?: ChatTraceBlock[]
}

export function deriveTraceBlocks(
  trace: Pick<ChatRunTraceState, 'thinking' | 'tool_steps' | 'blocks'> | undefined
): ChatTraceBlock[] {
  if (!trace) return []
  if (trace.blocks) return trace.blocks
  const blocks: ChatTraceBlock[] = []
  if (trace.thinking) {
    blocks.push({ kind: 'thinking', id: 'thinking-0', text: trace.thinking })
  }
  for (const step of trace.tool_steps ?? []) {
    blocks.push({ kind: 'tool_step', id: `step-${step.id}`, step })
  }
  return blocks
}

export interface CatChatMessageRowProps {
  message: ChatMessageRecord
  fullBleed: boolean
  failureDetail: string | null
  runTrace?: ChatRunTraceState
  thinkingExpanded: boolean
  branchDisabled: boolean
  onToggleThinking: (messageId: string, nextExpanded: boolean) => void
  onBranch: (messageId: string) => void
  onFork: (messageId: string) => void
}

const roleLabel: Record<ChatMessageRecord['role'], string> = {
  user: 'You',
  assistant: 'Cat',
  system: 'System',
}

export const CatChatMessageRow = memo(function CatChatMessageRow({
  message,
  fullBleed,
  failureDetail,
  runTrace,
  thinkingExpanded,
  branchDisabled,
  onToggleThinking,
  onBranch,
  onFork,
}: CatChatMessageRowProps) {
  const t = useCatsText()
  const mine = message.role === 'user'
  const traceBlocks = deriveTraceBlocks(runTrace)
  const thinkingText = runTrace?.thinking ?? ''
  const isActivelyThinking =
    message.status === 'streaming' && thinkingText.length > 0 && !message.content
  const durationSeconds =
    runTrace && runTrace.thinking_duration_ms > 0
      ? Math.max(1, Math.round(runTrace.thinking_duration_ms / 1000))
      : undefined

  const renderTraceBlocks = () => {
    const thinkingBlocks = traceBlocks.filter(
      (block): block is Extract<ChatTraceBlock, { kind: 'thinking' }> => block.kind === 'thinking'
    )
    const toolSteps: ToolStepGroupItem[] = traceBlocks
      .filter(
        (block): block is Extract<ChatTraceBlock, { kind: 'tool_step' }> =>
          block.kind === 'tool_step'
      )
      .map(block => ({
        id: block.step.id,
        name: block.step.name,
        arguments: block.step.arguments,
        status: block.step.status,
        result: block.step.result,
        workedMs: block.step.duration_ms,
      }))
    const lastBlockId = traceBlocks[traceBlocks.length - 1]?.id
    return (
      <>
        {thinkingBlocks.map(block => (
          <ThinkingBlock
            key={block.id}
            id={`${message.message_id}-${block.id}`}
            content={block.text}
            isActivelyThinking={isActivelyThinking && block.id === lastBlockId}
            isExpanded={thinkingExpanded}
            durationSeconds={durationSeconds}
            onToggle={() => onToggleThinking(message.message_id, !thinkingExpanded)}
          />
        ))}
        {toolSteps.length > 0 && <ToolStepGroup steps={toolSteps} />}
      </>
    )
  }

  const isStreaming = message.status === 'streaming'
  const isAssistantMessage = !mine && message.role === 'assistant'
  const hasAssistantContent = message.content.length > 0
  const showStreamingPlaceholder =
    isStreaming && !hasAssistantContent && !thinkingText && traceBlocks.length === 0

  const streamingLiveProps = isStreaming
    ? ({ 'aria-live': 'polite' as const, 'aria-atomic': 'false' as const })
    : {}

  return (
    <div
      data-testid={`chat-message-${message.message_id}`}
      data-msg-id={message.message_id}
      data-role={message.role}
      style={{
        contentVisibility: 'auto',
        containIntrinsicSize: 'auto 72px',
        ...(fullBleed
          ? mine
            ? {
                alignSelf: 'flex-end',
                maxWidth: '78%',
                padding: '10px 16px',
                borderRadius: 18,
                backgroundColor: '#f4f3ef',
                color: '#1a1a1a',
              }
            : {
                alignSelf: 'flex-start',
                width: '100%',
                padding: '4px 0',
                color: '#1a1a1a',
              }
          : {
              alignSelf: mine ? 'flex-end' : 'flex-start',
              maxWidth: '88%',
              padding: '8px 11px',
              borderRadius: 10,
              backgroundColor: mine ? '#f5f5f5' : '#ffffff',
              border: '1px solid #ececec',
            }),
      }}
    >
      {fullBleed ? (
        <>
          <span data-testid={`chat-status-${message.message_id}`} className="sr-only">
            {message.status}
          </span>
          {mine ? (
            <div
              className="select-text"
              style={{ fontSize: 14, color: '#1a1a1a', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}
            >
              {message.content}
            </div>
          ) : (
            <div
              className="select-text text-[14px] leading-relaxed text-neutral-900 dark:text-neutral-100"
              {...streamingLiveProps}
            >
              {renderTraceBlocks()}
              <MarkdownRenderer
                content={
                  message.content ||
                  (message.status === 'streaming' && !thinkingText && traceBlocks.length === 0
                    ? '…'
                    : '')
                }
                isStreaming={message.status === 'streaming'}
              />
              {message.status !== 'streaming' && message.content && (
                <div className="ns-response-tools flex items-center justify-end gap-1 pt-2 text-neutral-400 select-none">
                  {runTrace?.usage && runTrace.usage.requests > 0 && (
                    <span
                      data-testid={`chat-usage-${message.message_id}`}
                      className="mr-auto font-mono text-[11px] tabular-nums text-neutral-400 dark:text-neutral-500"
                      title={formatUsageTitle(runTrace.usage)}
                    >
                      {formatUsageLabel(runTrace.usage)}
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid={`chat-branch-${message.message_id}`}
                    aria-label={t('Branch into a new chat')}
                    disabled={branchDisabled}
                    onClick={() => onBranch(message.message_id)}
                    className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors disabled:opacity-40"
                    title={t('Branch · new chat session')}
                  >
                    <GitBranch className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid={`chat-fork-${message.message_id}`}
                    aria-label={t('Fork into a new Cat')}
                    disabled={branchDisabled}
                    onClick={() => onFork(message.message_id)}
                    className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors disabled:opacity-40"
                    title={t('Fork · continue in a new Cat')}
                  >
                    <GitFork className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard?.writeText(message.content)}
                    className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                    title={t('Copy message')}
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3 }}>
            <span style={{ fontSize: 11, fontWeight: 600, color: '#525252' }}>
              {t(roleLabel[message.role] as 'You' | 'Cat' | 'System')}
            </span>
            <span
              data-testid={`chat-status-${message.message_id}`}
              style={{
                fontSize: 10,
                padding: '0 6px',
                borderRadius: 999,
                backgroundColor:
                  message.status === 'failed'
                    ? '#fef2f2'
                    : message.status === 'interrupted'
                      ? '#fffbeb'
                      : '#f5f5f5',
                color:
                  message.status === 'failed'
                    ? '#b91c1c'
                    : message.status === 'interrupted'
                      ? '#b45309'
                      : '#737373',
              }}
            >
              {message.status}
            </span>
          </div>
          {!mine && traceBlocks.length > 0 && (
            <div style={{ marginBottom: 4 }}>{renderTraceBlocks()}</div>
          )}
          {isAssistantMessage && hasAssistantContent ? (
            <div
              className="select-text"
              style={{ fontSize: 13, color: '#1a1a1a', lineHeight: 1.55 }}
              {...streamingLiveProps}
            >
              <MarkdownRenderer content={message.content} isStreaming={isStreaming} />
            </div>
          ) : (
            <div
              className="select-text"
              style={{ fontSize: 13, color: '#1a1a1a', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}
              {...streamingLiveProps}
            >
              {isAssistantMessage && showStreamingPlaceholder ? '…' : message.content}
            </div>
          )}
        </>
      )}
      {message.status === 'interrupted' && (
        <div
          data-testid={`chat-interrupted-${message.message_id}`}
          className="select-text"
          style={{ marginTop: 6, fontSize: 11, color: '#b45309' }}
        >
          {t('Reply interrupted — showing everything checkpointed before the stop.')}
        </div>
      )}
      {failureDetail && (
        <div
          data-testid={`chat-failure-${message.message_id}`}
          className="select-text"
          style={{
            marginTop: 6,
            padding: '6px 8px',
            borderRadius: 6,
            border: '1px solid #fecaca',
            backgroundColor: '#fef2f2',
            fontSize: 11,
            color: '#b91c1c',
            lineHeight: 1.5,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {t('Failure reason: {detail}', { detail: failureDetail })}
        </div>
      )}
    </div>
  )
})