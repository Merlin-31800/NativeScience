import React, { useState, useRef, useEffect, useMemo, memo, useCallback } from 'react'
import {
  ChevronDown,
  ThumbsUp,
  ThumbsDown,
  Copy,
  GitBranch,
  GitFork,
  ListPlus
} from 'lucide-react'
import { ChatMessage, MessageBlock } from '@shared/types'
import { StreamingText } from './StreamingText'
import { MarkdownRenderer } from './MarkdownRenderer'
import { ActionStepRow } from './ActionStepRow'
import { ToolStepGroup, type ToolStepGroupItem } from './ToolStepGroup'
import { formatWorkedMs } from '../utils/workedDuration'
export { formatWorkedMs, formatWorkedDuration } from '../utils/workedDuration'
import { CatAvatarBadge } from './cats/CatAvatarBadge'
import { CronTaskCard } from './CronTaskCard'
import { normalizeMessageBlocks } from '../utils/chatReducer'
import { ArtifactCard } from './ArtifactCard'
import { parseMessageWithArtifacts } from '../utils/artifactParser'
import { useArtifactStore } from '../stores/artifactStore'
import { useI18n } from '../i18n'
import { formatUsageLabel, formatUsageTitle } from '../utils/messageUsage'
import { ProjectBrowser } from './ProjectDetailDrawer'
import { DEFAULT_PROJECTS } from './projectData'

/** Marker emitted by an assistant response when the answer contains the
 * inline GitHub project showcase from the conversation body. */
export const PROJECT_BROWSER_MARKER = '<!-- nexus-project-browser -->'

export interface ThinkingBlockProps {
  id: string
  content: string
  isActivelyThinking: boolean
  isExpanded: boolean
  onToggle: () => void
  durationSeconds?: number
}

export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({
  content,
  isActivelyThinking,
  isExpanded,
  onToggle,
  durationSeconds
}) => {
  const { t } = useI18n()
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0)
  const startTimeRef = useRef<number | null>(null)
  const durationRef = useRef<number>(0)

  useEffect(() => {
    if (isActivelyThinking) {
      if (!startTimeRef.current) {
        startTimeRef.current = Date.now()
      }
      const timer = setInterval(() => {
        if (startTimeRef.current) {
          const diff = Math.max(1, Math.floor((Date.now() - startTimeRef.current) / 1000))
          setElapsedSeconds(diff)
          durationRef.current = diff
        }
      }, 500)
      return () => clearInterval(timer)
    } else {
      startTimeRef.current = null
    }
  }, [isActivelyThinking])

  return (
    <div className="group my-1 select-none">
      {/* 思考行头部 1:1 对齐 Claude: 14px/20px/450, 与 ActionStepRow 统一的轻量胶囊 */}
      <div
        onClick={onToggle}
        className="relative inline-flex items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-md text-[14px] leading-5 font-[450] text-[var(--nn-ink-muted)] cursor-pointer select-none transition-colors hover:text-[var(--nn-ink)] hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
      >
        <div className="flex items-center gap-1.5">
          {isActivelyThinking ? (
            <span className="w-1.5 h-1.5 rounded-full bg-[#c96442] animate-pulse shrink-0 shadow-[0_0_6px_rgba(201,100,66,0.5)]" />
          ) : (
            <svg className="w-3.5 h-3.5 text-[var(--nn-ink-muted)] shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <circle cx="12" cy="12" r="9"/>
              <path d="M12 7v5l3 3"/>
            </svg>
          )}

          {isActivelyThinking ? (
            <span className="text-[14px] leading-5 font-[450] thinking-shimmer-text flex items-center gap-1.5">
              <span>{t.thinking}</span>
              {elapsedSeconds > 0 && (
                <span className="text-[var(--nn-ink-tertiary)] font-normal">
                  ({elapsedSeconds}s)
                </span>
              )}
            </span>
          ) : (
            <span className="text-[14px] leading-5 font-[450] text-[var(--nn-ink-muted)] transition-colors group-hover:text-[var(--nn-ink)]">
              {(durationRef.current > 0 ? durationRef.current : (durationSeconds ?? 0)) > 0
                ? t.deepThoughtCompletedWithTime(
                    durationRef.current > 0 ? durationRef.current : (durationSeconds ?? 0)
                  )
                : t.deepThoughtCompleted}
            </span>
          )}

          <ChevronDown
            className={`w-3.5 h-3.5 text-[var(--nn-ink-tertiary)] transition-transform duration-150 ${
              isExpanded ? 'rotate-180' : ''
            }`}
          />
        </div>
      </div>

      {/* NN 规范:展开正文 ml-5 缩进 14px/20px muted/65 */}
      {isExpanded && (
        <div className="ml-5 mt-0.5 max-w-full text-sm leading-5 text-[var(--nn-ink-muted)] font-sans select-text whitespace-pre-wrap animate-in fade-in duration-150">
          {content ? (
            <div className="text-sm leading-5 select-text font-sans break-words">
              {content}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-[var(--nn-ink-tertiary)] italic text-sm py-0.5">
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-[#c96442] animate-pulse" />
              <span>正在组织思考逻辑...</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export interface ChatTimelineProcessToolStep {
  id: string
  name: string
  arguments: Record<string, unknown>
  status: 'running' | 'completed' | 'error'
  result?: { content: string; isError?: boolean }
  durationMs?: number
  duration_ms?: number
}

export interface ChatTimelineProcessData {
  thinking?: string
  thinkingDurationMs?: number
  toolSteps?: ChatTimelineProcessToolStep[]
}

function toToolStepGroupItems(steps: ChatTimelineProcessToolStep[]): ToolStepGroupItem[] {
  return steps.map(step => ({
    id: step.id,
    name: step.name,
    arguments: step.arguments,
    status: step.status,
    result: step.result,
    workedMs: step.durationMs ?? step.duration_ms,
  }))
}

export interface FormattedMessageTime {
  iso: string
  title: string
  label: string
}

/** Compact worked-time label: <1s, one decimal under 10s, integer seconds, Xm Ys, Xh Ym. */

/** Never returns Invalid Date: invalid/missing timestamps are skipped by callers. */
export function formatMessageTime(value: unknown): FormattedMessageTime | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && value.trim() === '') return null
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return {
    iso: date.toISOString(),
    title: date.toLocaleString(),
    label: `${hh}:${mm}`,
  }
}

interface ChatTimelineProps {
  messages: ChatMessage[]
  /** 官方 /branch 语义:从此消息创建分支会话并切换过去(原会话保留,可随时切回) */
  onBranchMessage?: (messageId: string) => void
  /** 官方 /fork 语义:从此消息复制出新会话,但留在当前会话继续 */
  onForkCopyMessage?: (messageId: string) => void
  /** Batch N3 explicit handoff: only rendered when the host supplies a handler. */
  onHandoffMessage?: (msg: ChatMessage) => void
  /** Orca group chat: quote-reply on an author message when supplied. */
  onReplyMessage?: (msg: ChatMessage) => void
  /** Lazy execution trace loader for messages carrying a runId (group chat). */
  onLoadProcess?: (msg: ChatMessage) => Promise<ChatTimelineProcessData>
  /**
   * 流式直显(计划 §8.2 打字机分级):由 pane 传入 !active——
   * 非聚焦/隐藏 pane 的流式文本跳过打字机插值,直接渲染全文。
   */
  streamInstant?: boolean
}

const ChatTimelineImpl: React.FC<ChatTimelineProps> = ({ messages, onBranchMessage, onForkCopyMessage, onHandoffMessage, onReplyMessage, onLoadProcess, streamInstant = false }) => {
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({})

  const toggleThinking = useCallback((id: string) => {
    setExpandedThinking((prev) => ({ ...prev, [id]: !prev[id] }))
  }, [])

  return (
    <div className="chat-content ns-timeline">
      {messages.map((msg) => (
        <MessageRow
          key={msg.id}
          msg={msg}
          expandedThinking={expandedThinking}
          onToggleThinking={toggleThinking}
          onBranchMessage={onBranchMessage}
          onForkCopyMessage={onForkCopyMessage}
          onHandoffMessage={onHandoffMessage}
          onReplyMessage={onReplyMessage}
          onLoadProcess={onLoadProcess}
          streamInstant={streamInstant}
        />
      ))}
    </div>
  )
}

interface MessageRowProps {
  msg: ChatMessage
  expandedThinking: Record<string, boolean>
  onToggleThinking: (id: string) => void
  onBranchMessage?: (messageId: string) => void
  onForkCopyMessage?: (messageId: string) => void
  /** Batch N3 explicit handoff: only rendered when the host supplies a handler. */
  onHandoffMessage?: (msg: ChatMessage) => void
  onReplyMessage?: (msg: ChatMessage) => void
  onLoadProcess?: (msg: ChatMessage) => Promise<ChatTimelineProcessData>
  streamInstant: boolean
}

/**
 * 助手文本块渲染（自动拦截并解析 <antArtifact> 标签，呈现 Claude 原生级独立产物卡片与画板联动）
 */
const AssistantTextBlock: React.FC<{
  content: string
  isStreaming: boolean
  streamInstant: boolean
}> = ({ content, isStreaming, streamInstant }) => {
  const enabled = useArtifactStore((s) => s.enabled)
  const projectMarkerIndex = content.indexOf(PROJECT_BROWSER_MARKER)

  if (projectMarkerIndex >= 0) {
    const before = content.slice(0, projectMarkerIndex)
    const after = content.slice(projectMarkerIndex + PROJECT_BROWSER_MARKER.length)
    const renderText = (text: string, key: string) => {
      if (!text) return null
      return isStreaming ? (
        <StreamingText key={key} content={text} isStreaming={true} instant={streamInstant} />
      ) : (
        <MarkdownRenderer key={key} content={text} isStreaming={false} />
      )
    }

    return (
      <div className="text-[16px] leading-[1.625] text-[#0b0b0b] dark:text-[#eceae6] my-2.5 font-claude-response font-normal select-text">
        {renderText(before, 'project-before')}
        <ProjectBrowser projects={DEFAULT_PROJECTS} />
        {renderText(after, 'project-after')}
      </div>
    )
  }

  const segments = useMemo(
    () => parseMessageWithArtifacts(content, isStreaming),
    [content, isStreaming]
  )

  // 各 identifier 的上帧完成态：仅「未完成→完成」翻转视为本次生成结束（历史回灌首轮即完成，不触发自动打开）
  const completionRef = useRef<Map<string, boolean>>(new Map())

  useEffect(() => {
    const store = useArtifactStore.getState()
    for (const seg of segments) {
      if (seg.type !== 'artifact') continue
      const existing = store.artifacts[seg.identifier]
      // 关闭 Artifacts：不新增、不更新历史；流式中的放行完成（避免半截产物永久卡在流式态）
      if (!enabled && !(existing && existing.isStreaming)) continue
      store.upsertArtifact({
        identifier: seg.identifier,
        title: seg.title,
        type: seg.artifactType,
        language: seg.language,
        content: seg.content,
        isStreaming: !seg.isComplete
      })
      const prevComplete = completionRef.current.get(seg.identifier)
      completionRef.current.set(seg.identifier, seg.isComplete)
      if (seg.isComplete && prevComplete === false && enabled && useArtifactStore.getState().autoOpen) {
        useArtifactStore.getState().openArtifact(seg.identifier)
      }
    }
  }, [segments, enabled])

  return (
    <div className="text-[16px] leading-[1.625] text-[#0b0b0b] dark:text-[#eceae6] my-2.5 font-claude-response font-normal select-text">
      {segments.map((seg, sIdx) => {
        if (seg.type === 'artifact') {
          if (!enabled) return null
          return (
            <ArtifactCard
              key={`${seg.identifier}_${sIdx}`}
              identifier={seg.identifier}
              title={seg.title}
              artifactType={seg.artifactType}
              language={seg.language}
              isComplete={seg.isComplete}
            />
          )
        }
        if (!seg.content) return null
        return isStreaming ? (
          <StreamingText key={sIdx} content={seg.content} isStreaming={true} instant={streamInstant} />
        ) : (
          <MarkdownRenderer key={sIdx} content={seg.content} isStreaming={false} />
        )
      })}
    </div>
  )
}

const UserAttachmentStrip: React.FC<{ attachments?: ChatMessage['attachments'] }> = ({ attachments }) => {
  if (!attachments?.length) return null
  const isSafeImageDataUrl = (value?: string): value is string =>
    Boolean(value && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+=*$/i.test(value))
  return (
    <div className="flex flex-wrap justify-end gap-1.5 mt-2">
      {attachments.map((attachment) => (
        <div key={attachment.id} className="flex items-center gap-1.5 rounded-lg border border-[#ddd7cd] dark:border-[#4a453e] bg-white/70 dark:bg-black/20 px-2 py-1 text-xs">
          {isSafeImageDataUrl(attachment.dataUrl) ? (
            <img src={attachment.dataUrl} alt={attachment.name} className="w-8 h-8 rounded object-cover" />
          ) : (
            <span aria-hidden>🖼️</span>
          )}
          <span className="max-w-[160px] truncate">{attachment.name}</span>
        </div>
      ))}
    </div>
  )
}

/**
 * 单消息渲染行(§8.2 memo 边界 = message 级):
 * chatReducer 对非活跃消息原样返回引用,流式更新时只有活跃行重渲染;
 * normalizeMessageBlocks 下沉到行内 useMemo,不再每帧对每条消息执行。
 */
const MessageRow = memo(
  ({ msg, expandedThinking, onToggleThinking, onBranchMessage, onForkCopyMessage, onHandoffMessage, onReplyMessage, onLoadProcess, streamInstant }: MessageRowProps) => {
    const blocks = useMemo(() => normalizeMessageBlocks(msg), [msg])
    const renderItems = useMemo(() => {
      const isCronTaskCard = (block: MessageBlock) =>
        block.type === 'tool' &&
        ['CronCreate', 'cron_create', 'schedule_cron'].includes(block.toolCall.name) &&
        Boolean(block.result) &&
        !block.result?.isError
      const toolSteps: ToolStepGroupItem[] = blocks
        .filter((block): block is Extract<MessageBlock, { type: 'tool' }> =>
          block.type === 'tool' && !isCronTaskCard(block)
        )
        .map(block => ({
          id: block.toolCall.id || block.id,
          name: block.toolCall.name,
          arguments: block.toolCall.arguments as Record<string, unknown>,
          status: block.status,
          result: block.result
            ? {
                content: block.result.isError
                  ? block.result.error || block.result.output || ''
                  : block.result.output || '',
                isError: Boolean(block.result.isError),
              }
            : undefined,
          workedMs: block.durationMs,
        }))
      type RenderItem =
        | { kind: 'block'; block: MessageBlock }
        | { kind: 'tool_group'; id: string; steps: ToolStepGroupItem[] }
      const items: RenderItem[] = []
      let emittedToolGroup = false
      for (const block of blocks) {
        if (block.type !== 'tool' || isCronTaskCard(block)) {
          items.push({ kind: 'block', block })
          continue
        }
        if (!emittedToolGroup) {
          items.push({ kind: 'tool_group', id: `tools-${block.id}`, steps: toolSteps })
          emittedToolGroup = true
        }
      }
      return items
    }, [blocks])
    const timeInfo = formatMessageTime(msg.timestamp)
    const hasWorkedMs =
      typeof msg.workedMs === 'number' && Number.isFinite(msg.workedMs) && msg.workedMs >= 0
    const canToggleProcess = hasWorkedMs && !!onLoadProcess && !!msg.runId

    const [processExpanded, setProcessExpanded] = useState(false)
    const [processLoading, setProcessLoading] = useState(false)
    const [processError, setProcessError] = useState<string | null>(null)
    const [processData, setProcessData] = useState<ChatTimelineProcessData | null>(null)
    const [processThinkingOpen, setProcessThinkingOpen] = useState(true)
    const processRequestSeq = useRef(0)

    useEffect(() => {
      return () => {
        processRequestSeq.current += 1
      }
    }, [])

    const loadProcess = useCallback(async () => {
      if (!onLoadProcess || !msg.runId) return
      const seq = ++processRequestSeq.current
      setProcessLoading(true)
      setProcessError(null)
      try {
        const data = await onLoadProcess(msg)
        if (seq !== processRequestSeq.current) return
        const toolSteps = Array.isArray(data?.toolSteps) ? data!.toolSteps : []
        setProcessData({
          thinking: typeof data?.thinking === 'string' ? data.thinking : '',
          thinkingDurationMs:
            typeof data?.thinkingDurationMs === 'number' && Number.isFinite(data.thinkingDurationMs)
              ? data.thinkingDurationMs
              : 0,
          toolSteps,
        })
      } catch (err) {
        if (seq !== processRequestSeq.current) return
        setProcessError(err instanceof Error && err.message ? err.message : '加载执行过程失败')
      } finally {
        if (seq === processRequestSeq.current) setProcessLoading(false)
      }
    }, [onLoadProcess, msg])

    const toggleProcess = () => {
      const next = !processExpanded
      setProcessExpanded(next)
      if (next && !processData && !processLoading) void loadProcess()
    }

    return (
      <div
        className="cv-auto space-y-4 group"
        data-role={msg.role}
        data-msg-id={msg.id}
        style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 72px' }}
      >
        {/* User Message: 独立柔和浅色胶囊气泡，区分出明确的人机提问与应答回合 */}
        {msg.role === 'user' && (
          <div className="group relative w-full flex justify-end items-end gap-1.5">
            <div className="ns-user select-text break-words whitespace-pre-wrap font-sans">
              {msg.content}
              <UserAttachmentStrip attachments={msg.attachments} />
            </div>
            {timeInfo && (
              <time
                data-testid="message-timestamp"
                dateTime={timeInfo.iso}
                title={timeInfo.title}
                className="shrink-0 pb-0.5 text-[11px] tabular-nums text-neutral-400 dark:text-neutral-500"
              >
                {timeInfo.label}
              </time>
            )}
            {/* Hover actions */}
            <div className="absolute right-0 -bottom-6 opacity-0 group-hover:opacity-100 focus-within:opacity-100 flex items-center gap-1 text-neutral-400 select-none transition-opacity bg-white/90 dark:bg-neutral-800/90 backdrop-blur-md px-1 py-0.5 rounded-lg shadow-xs z-10">
              <button
                type="button"
                onClick={() => navigator.clipboard.writeText(msg.content)}
                className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                title="复制内容"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                data-testid={`chat-branch-${msg.id}`}
                aria-label="从此处创建分支会话 (Branch)"
                onClick={() => onBranchMessage?.(msg.id)}
                className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                title="从此处创建分支会话 (Branch)"
              >
                <GitBranch className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                data-testid={`chat-fork-${msg.id}`}
                aria-label="复制到新会话，留在当前 (Fork)"
                onClick={() => onForkCopyMessage?.(msg.id)}
                className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                title="复制到新会话，留在当前 (Fork)"
              >
                <GitFork className="w-3.5 h-3.5" />
              </button>
              {onHandoffMessage && (
                <button
                  type="button"
                  data-testid="chat-handoff-button"
                  onClick={() => onHandoffMessage(msg)}
                  className="inline-flex items-center gap-1 px-1.5 py-1 rounded text-[11px] font-medium text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                  title="Hand off this message to a Cat / create task"
                >
                  <ListPlus className="w-3.5 h-3.5" />
                  <span>Hand off</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Assistant Message - Sequential Interleaved Stream */}
        {msg.role === 'assistant' && (
          <div className="space-y-2">
            {msg.authorName && (
              <div className="flex items-center justify-between gap-2">
                <div
                  data-testid="message-author-header"
                  className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-neutral-600 dark:text-neutral-300"
                >
                  {msg.authorAvatar ? (
                    <img
                      data-testid="message-author-avatar"
                      src={msg.authorAvatar}
                      alt={msg.authorName}
                      className="h-4 w-4 rounded-full object-cover"
                    />
                  ) : msg.authorId || msg.authorAvatarHash !== undefined ? (
                    <span data-testid="message-author-default-avatar" className="inline-flex shrink-0">
                      <CatAvatarBadge
                        avatarHash={msg.authorAvatarHash}
                        displayName={msg.authorName || msg.authorId || 'Cat'}
                        size={16}
                      />
                    </span>
                  ) : (
                    (() => {
                      const seed = msg.authorId || msg.authorName || 'cat'
                      let hash = 0
                      for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) % 360
                      const initial = (msg.authorName || 'C').trim().charAt(0).toUpperCase()
                      return (
                        <span
                          data-testid="message-author-icon"
                          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-semibold"
                          style={{
                            backgroundColor: `hsl(${hash} 62% 86%)`,
                            color: `hsl(${hash} 55% 30%)`,
                          }}
                        >
                          {initial}
                        </span>
                      )
                    })()
                  )}
                  <span data-testid="message-author-name" className="truncate">
                    {msg.authorName}
                  </span>
                  {hasWorkedMs && (
                    canToggleProcess ? (
                      <button
                        type="button"
                        data-testid="message-worked-toggle"
                        aria-expanded={processExpanded}
                        aria-label={`工作了 ${formatWorkedMs(msg.workedMs as number)}，查看执行过程`}
                        onClick={toggleProcess}
                        className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 font-normal text-[11px] text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
                      >
                        <span>工作了 {formatWorkedMs(msg.workedMs as number)}</span>
                        <span aria-hidden className="text-[10px] leading-none">
                          {processExpanded ? '⌵' : '>'}
                        </span>
                      </button>
                    ) : (
                      <span
                        data-testid="message-worked-time"
                        className="shrink-0 font-normal text-[11px] text-neutral-400 dark:text-neutral-500"
                      >
                        工作了 {formatWorkedMs(msg.workedMs as number)}
                      </span>
                    )
                  )}
                  {timeInfo && (
                    <time
                      data-testid="message-timestamp"
                      dateTime={timeInfo.iso}
                      title={timeInfo.title}
                      className="shrink-0 font-normal text-[11px] tabular-nums text-neutral-400 dark:text-neutral-500"
                    >
                      {timeInfo.label}
                    </time>
                  )}
                </div>
                {onReplyMessage && (
                  <button
                    type="button"
                    data-testid="chat-reply-button"
                    onClick={() => onReplyMessage(msg)}
                    className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-neutral-400 opacity-70 transition-colors hover:bg-neutral-100 hover:text-neutral-700 group-hover:opacity-100 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                    title="回复"
                    aria-label={`回复 ${msg.authorName}`}
                  >
                    ↩
                  </button>
                )}
              </div>
            )}
            {!msg.authorName && timeInfo && (
              <div className="flex justify-end">
                <time
                  data-testid="message-timestamp"
                  dateTime={timeInfo.iso}
                  title={timeInfo.title}
                  className="text-[11px] tabular-nums text-neutral-400 dark:text-neutral-500"
                >
                  {timeInfo.label}
                </time>
              </div>
            )}
            {canToggleProcess && processExpanded && (
              <div
                data-testid="message-process-panel"
                className="ml-5 rounded-md border border-neutral-200/80 bg-neutral-50/70 px-2.5 py-1.5 text-xs dark:border-neutral-700/70 dark:bg-neutral-800/40"
              >
                {processLoading ? (
                  <div data-testid="message-process-loading" className="flex items-center gap-1.5 py-1 text-neutral-500">
                    <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[#c96442]" />
                    <span>正在加载执行过程…</span>
                  </div>
                ) : processError ? (
                  <div data-testid="message-process-error" className="flex items-center gap-2 py-1 text-red-600 dark:text-red-400">
                    <span className="min-w-0 flex-1 truncate" title={processError}>
                      执行过程加载失败：{processError}
                    </span>
                    <button
                      type="button"
                      data-testid="message-process-retry"
                      onClick={() => void loadProcess()}
                      className="shrink-0 underline underline-offset-2"
                    >
                      重试
                    </button>
                  </div>
                ) : processData ? (
                  processData.thinking || (processData.toolSteps?.length ?? 0) > 0 ? (
                    <div className="space-y-1">
                      {processData.thinking && (
                        <ThinkingBlock
                          id={`${msg.id}-process-thinking`}
                          content={processData.thinking}
                          isActivelyThinking={false}
                          isExpanded={processThinkingOpen}
                          onToggle={() => setProcessThinkingOpen(prev => !prev)}
                          durationSeconds={
                            processData.thinkingDurationMs && processData.thinkingDurationMs > 0
                              ? Math.max(1, Math.round(processData.thinkingDurationMs / 1000))
                              : undefined
                          }
                        />
                      )}
                      {(processData.toolSteps ?? []).length > 0 && (
                        <ToolStepGroup steps={toToolStepGroupItems(processData.toolSteps ?? [])} />
                      )}
                    </div>
                  ) : (
                    <div data-testid="message-process-empty" className="py-1 text-neutral-500">
                      该回复未记录执行步骤
                    </div>
                  )
                ) : null}
              </div>
            )}
            {/* Empty placeholder pulse during initial connection before first token */}
            {msg.isStreaming && blocks.length === 0 && (
              <div className="flex items-center gap-2 py-2 text-neutral-400 text-xs">
                <span className="inline-block w-2 h-2 rounded-full bg-[#c96442] animate-ping" />
                <span>Agent 正在连接分析...</span>
              </div>
            )}

            {/* Interleaved Blocks: Ordered stream of text, tools, and thinking */}
            {renderItems.map((item, idx) => {
              if (item.kind === 'tool_group') {
                return <ToolStepGroup key={item.id} steps={item.steps} />
              }
              const block = item.block
              if (block.type === 'thinking') {
                const isActivelyThinking = !!msg.isStreaming && idx === renderItems.length - 1
                const isThinkingExpanded =
                  expandedThinking[block.id] !== undefined
                    ? expandedThinking[block.id]
                    : isActivelyThinking

                return (
                  <ThinkingBlock
                    key={block.id}
                    id={block.id}
                    content={block.content}
                    isActivelyThinking={isActivelyThinking}
                    isExpanded={isThinkingExpanded}
                    onToggle={() => onToggleThinking(block.id)}
                  />
                )
              }

              if (block.type === 'tool') {
                // CronCreate 成功 → 结构化任务卡（1:1 ZCode：标题/cron/下次运行/去定时任务）
                if (
                  ['CronCreate', 'cron_create', 'schedule_cron'].includes(block.toolCall.name) &&
                  block.result &&
                  !block.result.isError
                ) {
                  return (
                    <CronTaskCard
                      key={block.id}
                      args={block.toolCall.arguments as Record<string, unknown>}
                      result={block.result}
                    />
                  )
                }
                return (
                  <ActionStepRow
                    className="ns-step"
                    key={block.id}
                    toolCall={block.toolCall}
                    result={block.result}
                    status={block.status}
                    workedMs={block.durationMs}
                  />
                )
              }

              if (block.type === 'text') {
                const isLastBlock = idx === renderItems.length - 1
                const isActivelyStreaming = isLastBlock && !!msg.isStreaming

                return (
                  <AssistantTextBlock
                    key={block.id}
                    content={block.content || ''}
                    isStreaming={isActivelyStreaming}
                    streamInstant={streamInstant}
                  />
                )
              }

              return null
            })}

            {/* Footer Feedback Actions */}
            {!msg.isStreaming && msg.content && (
              <div className="ns-response-tools flex items-center justify-end gap-1 pt-2 text-neutral-400 select-none">
                {msg.usage && msg.usage.requests > 0 && (
                  <span
                    data-testid="message-usage"
                    className="mr-auto font-mono text-[11px] tabular-nums text-neutral-400 dark:text-neutral-500"
                    title={formatUsageTitle(msg.usage)}
                  >
                    {formatUsageLabel(msg.usage)}
                  </span>
                )}
                <button
                  type="button"
                  className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                  title="Good response"
                >
                  <ThumbsUp className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                  title="Bad response"
                >
                  <ThumbsDown className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => navigator.clipboard.writeText(msg.content)}
                  className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                  title="Copy message"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-testid={`chat-branch-${msg.id}`}
                  aria-label="从此处创建分支会话 (Branch)"
                  onClick={() => onBranchMessage?.(msg.id)}
                  className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                  title="从此处创建分支会话 (Branch)"
                >
                  <GitBranch className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-testid={`chat-fork-${msg.id}`}
                  aria-label="复制到新会话，留在当前 (Fork)"
                  onClick={() => onForkCopyMessage?.(msg.id)}
                  className="p-1 hover:text-neutral-600 dark:hover:text-neutral-200 rounded hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                  title="复制到新会话，留在当前 (Fork)"
                >
                  <GitFork className="w-3.5 h-3.5" />
                </button>
              {onHandoffMessage && (
                <button
                  type="button"
                  data-testid="chat-handoff-button"
                  onClick={() => onHandoffMessage(msg)}
                  className="inline-flex items-center gap-1 px-1.5 py-1 rounded text-[11px] font-medium text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
                  title="Hand off this message to a Cat / create task"
                >
                  <ListPlus className="w-3.5 h-3.5" />
                  <span>Hand off</span>
                </button>
              )}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }
)

export const ChatTimeline = memo(ChatTimelineImpl)



