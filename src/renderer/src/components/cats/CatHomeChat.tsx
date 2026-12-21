import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChatTimeline } from '../ChatTimeline'
import { FloatingInputDock } from '../FloatingInputDock'
import { ApprovalCard } from '../ApprovalCard'
import { CatsApprovalHistory } from './CatsApprovalHistory'
import { NewCatModal } from './NewCatModal'
import { CatHandoffModal } from './CatHandoffModal'
import { deriveTraceBlocks, type ChatRunTraceState, type ChatTraceBlock } from './CatChatMessageRow'
import { useI18n } from '../../i18n'
import { useLayoutStore } from '../../workspace/layout-store'
import { formatAttachmentSize, type ComposerAttachment } from '../../types/composerAttachments'
import type {
  ApprovalRequest,
  ChatMessage,
  MessageBlock,
  ModelItem,
  ModelProvider,
  PermissionMode,
  ReasoningEffort,
} from '@shared/types'
import { selectAvailableModelGroups, type AvailabilityReport } from '@shared/modelAvailability'
import {
  catsApi,
  openCatsEventStream,
  type CatRecord,
  type CatRunRecord,
  type CatRunStatus,
  type CatsApprovalDecision,
  type CatsEffort,
  type CatsHostTraceEvent,
  type CatsModelsResponse,
  type CatsPermissionMode,
  type ChatHistoryResponse,
  type ChatMessageRecord,
  type ChatMessageStatus,
  type CatsToolStepTrace,
} from '../../services/catsApi'
import { describeLiveAction } from '../../utils/toolStepPresentation'
import { isActiveCatRunStatus, isTerminalCatRunStatus } from './catsRunStatus'

function catsPermissionToNative(mode: CatsPermissionMode): PermissionMode {
  if (mode === 'read_only') return 'plan'
  if (mode === 'workspace_write') return 'bypass'
  return 'guarded'
}

function nativePermissionToCats(mode: PermissionMode): CatsPermissionMode {
  if (mode === 'plan') return 'read_only'
  if (mode === 'bypass') return 'workspace_write'
  return 'controlled'
}

// 与 CatsWorkbench 对齐的 ModelSelector 外部目录适配契约：
// - (provider, provider_account_id) 编码进 ModelProvider.id（`provider::account`，空账户表示 null）；
// - 仅在目录匹配/展示时让 null 账户与目录 'default' 对齐；写回时仍严格区分 null 与 'default'。
function sameCatalogAccount(a: string | null, b: string | null): boolean {
  return (a ?? 'default') === (b ?? 'default')
}

function providerOptionKey(provider: string, account: string | null): string {
  return `${provider}::${account === null ? '' : account}`
}

function providerOptionLabel(provider: string, account: string | null): string {
  return account === null || account === 'default' ? provider : `${provider} (${account})`
}

function splitProviderOptionKey(value: string): { provider: string | null; accountId: string | null } {
  if (!value) return { provider: null, accountId: null }
  const separator = value.indexOf('::')
  if (separator < 0) return { provider: value, accountId: null }
  const provider = value.slice(0, separator)
  const account = value.slice(separator + 2)
  return { provider: provider || null, accountId: account === '' ? null : account }
}

function providerChoices(
  catalog: CatsModelsResponse | null,
  current: { provider: string | null; provider_account_id: string | null } | null
): CatsModelsResponse['providers'] {
  const list = catalog ? catalog.providers.filter(p => p.available) : []
  if (
    current?.provider &&
    !list.some(
      p => p.provider === current.provider && sameCatalogAccount(p.provider_account_id, current.provider_account_id)
    )
  ) {
    // 当前 Cat 绑定的账户已不可用时仍展示原值（含 null），避免选择器静默错位。
    return [
      ...list,
      { provider: current.provider, provider_account_id: current.provider_account_id ?? null, available: false },
    ]
  }
  return list
}

function catalogModelInfo(
  catalog: CatsModelsResponse | null,
  provider: string | null,
  account: string | null,
  model: string | null
): CatsModelsResponse['models'][number] | undefined {
  if (!catalog || !provider || !model) return undefined
  return catalog.models.find(
    m => m.model === model && m.provider === provider && sameCatalogAccount(m.provider_account_id, account)
  )
}

function providerSelectKeyFor(
  catalog: CatsModelsResponse | null,
  provider: string | null,
  account: string | null
): string | undefined {
  if (!provider) return undefined
  const matched = providerChoices(catalog, { provider, provider_account_id: account }).find(
    p => p.provider === provider && sameCatalogAccount(p.provider_account_id, account)
  )
  return matched
    ? providerOptionKey(matched.provider, matched.provider_account_id)
    : providerOptionKey(provider, account)
}

/**
 * 把 Cats 模型目录适配为原生 ModelSelector 的 ModelProvider[]：
 * - 多账户按 (provider, provider_account_id) 分组，`anthropic::work` 不会被折叠掉；
 * - 当前绑定账户/模型不在可用目录时兜底保留一条，防止触发器空白或选错账户。
 */
function buildCatsModelProviders(
  catalog: CatsModelsResponse | null,
  current: { provider: string | null; provider_account_id: string | null; model: string | null } | null,
  nativeProviders?: ModelProvider[] | null,
  nativeAvailability?: AvailabilityReport | null
): ModelProvider[] {
  const nativeById = new Map((nativeProviders ?? []).map(p => [p.id, p]))
  const availableByProvider = new Map<string, Set<string>>()
  if (nativeProviders && nativeProviders.length > 0 && nativeAvailability) {
    const activeForFilter = {
      modelId: current?.model ?? undefined,
      providerId: current?.provider ?? undefined,
    }
    for (const g of selectAvailableModelGroups(nativeProviders, nativeAvailability, activeForFilter)) {
      availableByProvider.set(
        g.provider.id,
        new Set(g.models.map(m => m.id))
      )
    }
  }

  const result: ModelProvider[] = []
  for (const p of providerChoices(catalog, current)) {
    const id = providerOptionKey(p.provider, p.provider_account_id)
    const nativeP = nativeById.get(p.provider)
    const isCurrentGroup =
      current?.provider === p.provider &&
      sameCatalogAccount(current?.provider_account_id ?? null, p.provider_account_id)

    if (nativeAvailability && nativeP && !isCurrentGroup && !availableByProvider.has(p.provider)) {
      continue
    }

    const nativeModelById = new Map((nativeP?.models ?? []).map(m => [m.id, m]))
    const allowedModels = availableByProvider.get(p.provider)

    const items: ModelItem[] = (catalog?.models ?? [])
      .filter(
        m => m.available && m.provider === p.provider && sameCatalogAccount(m.provider_account_id, p.provider_account_id)
      )
      .filter(m => {
        const isCurrentModel = isCurrentGroup && current?.model === m.model
        if (isCurrentModel || !nativeAvailability || !allowedModels) return true
        return allowedModels.has(m.model)
      })
      .map(m => {
        const nm = nativeModelById.get(m.model)
        return {
          id: m.model,
          name: nm?.name || m.display_name || m.model,
          tags: nm?.tags,
          enabled: true,
          supportedReasoningEfforts: m.supported_efforts as ReasoningEffort[],
        }
      })

    if (isCurrentGroup && current?.model && !items.some(m => m.id === current.model)) {
      const info = catalogModelInfo(catalog, p.provider, p.provider_account_id, current.model)
      const nm = nativeModelById.get(current.model)
      items.push({
        id: current.model,
        name: nm?.name || info?.display_name || current.model,
        tags: nm?.tags,
        enabled: true,
        supportedReasoningEfforts: (info?.supported_efforts ?? []) as ReasoningEffort[],
      })
    }

    if (items.length === 0 && !isCurrentGroup) continue

    const isDefaultAcct = !p.provider_account_id || p.provider_account_id === 'default'
    result.push({
      id,
      name: isDefaultAcct
        ? (nativeP?.name || providerOptionLabel(p.provider, p.provider_account_id))
        : `${nativeP?.name || p.provider} (${p.provider_account_id})`,
      group: nativeP?.group ?? 'custom',
      enabled: nativeP?.enabled ?? true,
      baseURL: nativeP?.baseURL ?? '',
      apiKey: nativeP?.apiKey ?? '',
      apiFormat: nativeP?.apiFormat ?? 'chat_completions',
      models: items,
    })
  }
  return result
}
import { redactFailureMessage } from './redact'
import { formatCatsError } from './errors'
import { useCatsPendingApprovals } from './useCatsPendingApprovals'
import { useCatsText, type CatsTextFn } from '../../i18n/cats'

export { redactFailureMessage } from './redact'

interface CatHomeChatProps {
  catId: string
  fullBleed?: boolean
  catDisplayName?: string
  modelLabel?: string
  permissionMode?: string
  /** Whether this retained pane/tab is currently visible; idle background panes release SSE. */
  active?: boolean
}

const IDLE_SSE_SUSPEND_MS = 5_000

const MAX_ATTACHMENT_SUMMARY_CHARS = 400

function sanitizeAttachmentLabel(value: string, maxLength = 180): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

function summarizeAttachmentText(text: string): string {
  const normalized = text
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
  const singleLine = normalized.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= MAX_ATTACHMENT_SUMMARY_CHARS) return singleLine
  return `${singleLine.slice(0, MAX_ATTACHMENT_SUMMARY_CHARS).trimEnd()}…`
}

function revokeAttachmentPreview(att: ComposerAttachment): void {
  if (att.type !== 'image' || !att.previewUrl || !att.previewUrl.startsWith('blob:')) return
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(att.previewUrl)
    }
  } catch {
    // Best-effort cleanup only.
  }
}

function buildAttachmentMessageBlock(attachments: ComposerAttachment[], t: CatsTextFn): string {
  if (attachments.length === 0) return ''
  const lines: string[] = [t('[Attachment references]')]
  for (const att of attachments) {
    if (att.type === 'snippet') {
      lines.push(
        `- ${t('Snippet')}: ${sanitizeAttachmentLabel(att.name, 160)} (${t('{lines} lines, {chars} chars', {
          lines: att.lineCount,
          chars: att.charCount,
        })})`
      )
      if (att.content) {
        lines.push(`  ${t('Summary')}: ${summarizeAttachmentText(att.content)}`)
      }
      continue
    }
    const meta = [formatAttachmentSize(att.size)]
    if (att.type === 'image') {
      const mimeType = att.file?.type || att.mimeType
      if (mimeType) meta.push(sanitizeAttachmentLabel(mimeType, 60))
    }
    if (att.path) meta.push(`${t('path')}: ${sanitizeAttachmentLabel(att.path, 260)}`)
    const kindLabel = att.type === 'image' ? t('Image') : t('Text file')
    lines.push(`- ${kindLabel}: ${sanitizeAttachmentLabel(att.name, 160)} (${meta.join(', ')})`)
    if (att.type === 'file' && att.textContent) {
      lines.push(`  ${t('Summary')}: ${summarizeAttachmentText(att.textContent)}`)
    }
  }
  return lines.join('\n')
}

function toNativeChatMessage(
  m: ChatMessageRecord,
  runTrace: ChatRunTraceState | undefined,
  linkedRun: CatRunRecord | undefined,
  t: CatsTextFn
): ChatMessage {
  const failureReason = linkedRun?.error_message
  const failureDetail =
    m.status === 'failed' &&
    linkedRun?.status === 'failed' &&
    typeof failureReason === 'string' &&
    failureReason.trim().length > 0
      ? redactFailureMessage(failureReason.trim())
      : null

  const traceBlocks = deriveTraceBlocks(runTrace)
  const blocks: MessageBlock[] = []

  for (const block of traceBlocks) {
    if (block.kind === 'thinking') {
      blocks.push({
        type: 'thinking',
        id: `${m.message_id}-${block.id}`,
        content: block.text,
      })
    } else {
      const step = block.step
      blocks.push({
        type: 'tool',
        id: block.id,
        toolCall: {
          id: step.id,
          name: step.name,
          arguments: step.arguments,
        },
        result: step.result
          ? {
              toolCallId: step.id,
              name: step.name,
              content: [{ type: 'text', text: step.result.content }],
              isError: Boolean(step.result.isError),
            }
          : undefined,
        status: step.status,
        durationMs: step.duration_ms,
      })
    }
  }

  const extraLines: string[] = []
  if (m.status === 'interrupted') {
    extraLines.push(t('Reply interrupted — showing everything checkpointed before the stop.'))
  }
  if (failureDetail) {
    extraLines.push(t('Failure reason: {detail}', { detail: failureDetail }))
  }
  const effectiveContent =
    extraLines.length > 0
      ? m.content
        ? `${m.content}\n\n${extraLines.join('\n\n')}`
        : extraLines.join('\n\n')
      : m.content

  if (effectiveContent) {
    blocks.push({
      type: 'text',
      id: `tx_${m.message_id}`,
      content: effectiveContent,
    })
  }

  const parsedTs = Date.parse(m.created_at)
  return {
    id: m.message_id,
    role: m.role === 'system' ? 'assistant' : m.role,
    content: effectiveContent,
    thinking: runTrace?.thinking || undefined,
    blocks: blocks.length > 0 ? blocks : undefined,
    timestamp: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
    isStreaming: m.status === 'streaming',
    usage: runTrace?.usage,
  }
}

function isCatsEffort(value: string): value is CatsEffort {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'max'
}



function describeStreamError(err: unknown, t: CatsTextFn): string {
  const reason = redactFailureMessage(err instanceof Error ? err.message : t('unknown error'))
  return t('Live updates stopped ({reason}). Reopen Home Chat or switch tabs to retry.', { reason })
}

function makeBranchMessageId(prefix: string, index: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`
}

function buildBranchTranscript(
  messages: ChatMessageRecord[],
  throughMessageId: string,
  catLabel: string,
  t: CatsTextFn
): { transcript: string; included: ChatMessageRecord[] } {
  const index = messages.findIndex(m => m.message_id === throughMessageId)
  const included = (index >= 0 ? messages.slice(0, index + 1) : messages).filter(
    m => typeof m.content === 'string' && m.content.trim().length > 0
  )
  const transcript = included
    .map(m => {
      const speaker = m.role === 'user' ? t('User') : m.role === 'assistant' ? catLabel : t('System')
      return `### ${speaker}\n${m.content.trim()}`
    })
    .join('\n\n')
  return { transcript, included }
}

interface PendingDelta {
  cat_id: string
  message_id: string
  run_id: string
  delta: string
}

const STREAM_FLUSH_MAX_MS = 30
// content-visibility 在滚动后会把占位行换成真实高度；写完贴底后继续校验若干帧，避免停在半路。
const SCROLL_SETTLE_MAX_FRAMES = 8

const TERMINAL_MESSAGE_STATUSES: ReadonlySet<ChatMessageStatus> = new Set<ChatMessageStatus>([
  'completed',
  'failed',
  'interrupted',
])

const RUN_STATUS_RANK: Record<CatRunStatus, number> = {
  queued: 0,
  claimed: 1,
  running: 2,
  cancel_requested: 3,
  cancelled: 4,
  interrupted: 4,
  completed: 4,
  failed: 4,
}

/** 迟到的旧快照（空内容或更短前缀）不得覆盖已到达的流式文本。 */
function pickRicherContent(existingContent: string, incomingContent: string): string {
  if (!incomingContent) return existingContent
  if (!existingContent) return incomingContent
  if (existingContent.length > incomingContent.length) return existingContent
  return incomingContent
}

function pickMergedMessageStatus(
  existing: ChatMessageStatus,
  incoming: ChatMessageStatus
): ChatMessageStatus {
  if (TERMINAL_MESSAGE_STATUSES.has(existing)) {
    return TERMINAL_MESSAGE_STATUSES.has(incoming) ? incoming : existing
  }
  if (TERMINAL_MESSAGE_STATUSES.has(incoming)) return incoming
  // 已进入 streaming 的消息不接受非流式的旧状态回退，否则后续 delta 会被丢弃、界面卡死。
  if (existing === 'streaming' && incoming !== 'streaming') return existing
  return incoming
}

function sameMessage(a: ChatMessageRecord, b: ChatMessageRecord): boolean {
  return (
    a.message_id === b.message_id &&
    a.cat_id === b.cat_id &&
    a.generation === b.generation &&
    a.role === b.role &&
    a.client_message_id === b.client_message_id &&
    a.run_id === b.run_id &&
    a.status === b.status &&
    a.content === b.content &&
    a.checkpoint_seq === b.checkpoint_seq &&
    a.created_at === b.created_at &&
    a.updated_at === b.updated_at
  )
}

function mergeMessageRecord(existing: ChatMessageRecord, incoming: ChatMessageRecord): ChatMessageRecord {
  const incomingContent = typeof incoming.content === 'string' ? incoming.content : ''
  const incomingStatus = (incoming.status ?? existing.status) as ChatMessageStatus
  const content = pickRicherContent(existing.content ?? '', incomingContent)
  const status = pickMergedMessageStatus(existing.status, incomingStatus)
  const merged: ChatMessageRecord = { ...existing, ...incoming, content, status }
  return sameMessage(merged, existing) ? existing : merged
}

/** 保证同一 run 的 user 消息始终排在 assistant 消息之前（即使 assistant 占位先到）。 */
function enforceUserBeforeAssistant(list: ChatMessageRecord[], runId: string | null | undefined): ChatMessageRecord[] {
  if (!runId) return list
  const assistantIdx = list.findIndex(m => m.run_id === runId && m.role === 'assistant')
  if (assistantIdx < 0) return list
  const userIdx = list.findIndex(m => m.run_id === runId && m.role === 'user')
  if (userIdx < 0 || userIdx < assistantIdx) return list
  const next = list.slice()
  const [userMessage] = next.splice(userIdx, 1)
  next.splice(assistantIdx, 0, userMessage)
  return next
}

function upsertMessageOrdered(list: ChatMessageRecord[], message: ChatMessageRecord): ChatMessageRecord[] {
  const index = list.findIndex(item => item.message_id === message.message_id)
  let next: ChatMessageRecord[]
  let existingRunId: string | null = null
  if (index < 0) {
    next = [...list, message]
  } else {
    const existing = list[index]
    existingRunId = existing.run_id
    const merged = mergeMessageRecord(existing, message)
    if (merged === existing) return list
    next = list.slice()
    next[index] = merged
  }
  const runIds = new Set<string>()
  if (message.run_id) runIds.add(message.run_id)
  if (existingRunId) runIds.add(existingRunId)
  for (const runId of runIds) next = enforceUserBeforeAssistant(next, runId)
  return next
}

function placeMessageBefore(
  list: ChatMessageRecord[],
  beforeId: string | null | undefined,
  afterId: string | null | undefined
): ChatMessageRecord[] {
  if (!beforeId || !afterId) return list
  const afterIndex = list.findIndex(m => m.message_id === afterId)
  if (afterIndex < 0) return list
  const beforeIndex = list.findIndex(m => m.message_id === beforeId)
  if (beforeIndex < 0 || beforeIndex < afterIndex) return list
  const next = list.slice()
  const [beforeMessage] = next.splice(beforeIndex, 1)
  next.splice(afterIndex, 0, beforeMessage)
  return next
}

function applySendResponse(list: ChatMessageRecord[], res: {
  user_message: ChatMessageRecord
  assistant_message: ChatMessageRecord
  run: CatRunRecord | null
}): ChatMessageRecord[] {
  let next = upsertMessageOrdered(list, res.user_message)
  next = upsertMessageOrdered(next, res.assistant_message)
  const runIds = new Set<string>()
  for (const runId of [res.user_message?.run_id, res.assistant_message?.run_id, res.run?.run_id]) {
    if (runId) runIds.add(runId)
  }
  for (const runId of runIds) next = enforceUserBeforeAssistant(next, runId)
  // run_id 可能缺失/不一致时，仍按 send 响应的成对消息 id 保证 user 在 assistant 之前。
  next = placeMessageBefore(next, res.user_message?.message_id, res.assistant_message?.message_id)
  return next
}

function inferTerminalRunFromMessage(
  message: ChatMessageRecord,
  catId: string
): CatRunRecord | null {
  if (message.role !== 'assistant' || !message.run_id) return null
  if (!TERMINAL_MESSAGE_STATUSES.has(message.status)) return null
  const status: CatRunStatus =
    message.status === 'completed' ? 'completed' : message.status === 'failed' ? 'failed' : 'interrupted'
  return {
    run_id: message.run_id,
    cat_id: catId,
    generation: message.generation,
    status,
    provider: null,
    model: null,
    effort: null,
    error_message: null,
    interrupted_reason: null,
    created_at: message.created_at,
    updated_at: message.updated_at,
  }
}

function mergeRunRecord(existing: CatRunRecord | undefined, incoming: CatRunRecord): CatRunRecord {
  if (!existing) return incoming
  const existingTerminal = isTerminalCatRunStatus(existing.status)
  const incomingTerminal = isTerminalCatRunStatus(incoming.status)
  if (existingTerminal && !incomingTerminal) return existing
  if (!existingTerminal && incomingTerminal) return incoming
  if (existingTerminal && incomingTerminal && existing.status === incoming.status) {
    // 由终态消息推断出的合成 run 记录缺少 provider/model/error 详情，真实 run.updated 优先；
    // 反向也不能让合成记录覆盖已有的真实详情。
    const existingHasDetails =
      existing.provider !== null ||
      existing.model !== null ||
      existing.error_message !== null ||
      existing.interrupted_reason !== null
    const incomingHasDetails =
      incoming.provider !== null ||
      incoming.model !== null ||
      incoming.error_message !== null ||
      incoming.interrupted_reason !== null
    if (!existingHasDetails && incomingHasDetails) return incoming
    if (existingHasDetails && !incomingHasDetails) return existing
  }
  if (!existingTerminal && !incomingTerminal) {
    const existingRank = RUN_STATUS_RANK[existing.status] ?? 0
    const incomingRank = RUN_STATUS_RANK[incoming.status] ?? 0
    if (incomingRank < existingRank) return existing
  }
  const existingTime = Date.parse(existing.updated_at ?? '')
  const incomingTime = Date.parse(incoming.updated_at ?? '')
  if (Number.isFinite(existingTime) && Number.isFinite(incomingTime) && incomingTime < existingTime) {
    return existing
  }
  if (
    existing.status === incoming.status &&
    existing.updated_at === incoming.updated_at &&
    existing.error_message === incoming.error_message &&
    existing.interrupted_reason === incoming.interrupted_reason &&
    existing.provider === incoming.provider &&
    existing.model === incoming.model &&
    existing.effort === incoming.effort
  ) {
    return existing
  }
  return incoming
}

function findRunningToolStep(trace: ChatRunTraceState | undefined): CatsToolStepTrace | null {
  if (!trace) return null
  if (trace.blocks) {
    for (let i = trace.blocks.length - 1; i >= 0; i -= 1) {
      const block = trace.blocks[i]
      if (block.kind === 'tool_step' && block.step.status === 'running') return block.step
    }
  }
  const steps = trace.tool_steps ?? []
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i].status === 'running') return steps[i]
  }
  return null
}

function applyHostTraceEvent(
  prev: Record<string, ChatRunTraceState>,
  event: CatsHostTraceEvent,
  now: number = Date.now()
): Record<string, ChatRunTraceState> {
  const runId = event.run_id
  if (!runId) return prev
  const hasThinking = Boolean(event.thinking_delta)
  const hasStep = Boolean(event.tool_step)
  const hasUsage = event.usage !== undefined
  const hasDuration = typeof event.thinking_duration_ms === 'number'
  if (!hasThinking && !hasStep && !hasUsage && !hasDuration) return prev
  const cur = prev[runId]
  const base: ChatRunTraceState = cur ?? {
    run_id: runId,
    thinking: '',
    thinking_duration_ms: 0,
  }
  let blocks: ChatTraceBlock[] = base.blocks ? base.blocks.slice() : deriveTraceBlocks(base)
  let thinking = base.thinking
  if (event.thinking_delta) {
    thinking = base.thinking + event.thinking_delta
    const lastIndex = blocks.length - 1
    const last = lastIndex >= 0 ? blocks[lastIndex] : undefined
    if (last && last.kind === 'thinking') {
      blocks[lastIndex] = { ...last, text: last.text + event.thinking_delta }
    } else {
      blocks.push({
        kind: 'thinking',
        id: `thinking-${blocks.length}`,
        text: event.thinking_delta,
      })
    }
  }
  let toolSteps = base.tool_steps
  if (event.tool_step) {
    const incoming = event.tool_step
    const existingSteps = base.tool_steps ?? []
    const stepIndex = existingSteps.findIndex(s => s.id === incoming.id)
    const existingStep = stepIndex >= 0 ? existingSteps[stepIndex] : undefined
    const startedAt =
      incoming.started_at_ms ??
      existingStep?.started_at_ms ??
      (incoming.status === 'running' ? now : undefined)
    const nextStep: CatsToolStepTrace = { ...incoming }
    if (startedAt !== undefined) nextStep.started_at_ms = startedAt
    const durationMs =
      incoming.duration_ms ??
      existingStep?.duration_ms ??
      (incoming.status !== 'running' && startedAt !== undefined
        ? Math.max(1, now - startedAt)
        : undefined)
    if (durationMs !== undefined) nextStep.duration_ms = durationMs
    toolSteps =
      stepIndex >= 0
        ? existingSteps.map((s, i) => (i === stepIndex ? nextStep : s))
        : [...existingSteps, nextStep]
    const blockIndex = blocks.findIndex(b => b.kind === 'tool_step' && b.step.id === incoming.id)
    if (blockIndex >= 0) {
      const block = blocks[blockIndex]
      if (block.kind === 'tool_step') {
        blocks[blockIndex] = { ...block, step: nextStep }
      }
    } else {
      blocks.push({ kind: 'tool_step', id: `step-${incoming.id}`, step: nextStep })
    }
  }
  const next: ChatRunTraceState = {
    ...base,
    run_id: runId,
    thinking,
    thinking_duration_ms:
      typeof event.thinking_duration_ms === 'number'
        ? event.thinking_duration_ms
        : base.thinking_duration_ms,
    usage: event.usage ?? base.usage,
    tool_steps: toolSteps,
    blocks,
  }
  return { ...prev, [runId]: next }
}

function applyDeltaBatch(
  list: ChatMessageRecord[],
  batch: PendingDelta[],
  generation: number | null
): ChatMessageRecord[] {
  if (batch.length === 0) return list
  let next = list
  for (const item of batch) {
    const index = next.findIndex(m => m.message_id === item.message_id)
    if (index < 0) {
      const now = new Date().toISOString()
      next = [
        ...next,
        {
          message_id: item.message_id,
          cat_id: item.cat_id,
          generation: generation ?? 0,
          role: 'assistant',
          client_message_id: null,
          run_id: item.run_id,
          status: 'streaming',
          content: item.delta,
          checkpoint_seq: 0,
          created_at: now,
          updated_at: now,
        },
      ]
      continue
    }
    const existing = next[index]
    if (existing.status !== 'streaming' || !item.delta) continue
    next = next.slice()
    next[index] = {
      ...existing,
      content: existing.content + item.delta,
      updated_at: new Date().toISOString(),
    }
  }
  return next
}

interface ClientMessageIdController {
  /** 同内容重试复用同一幂等键；换内容自动换 key。 */
  resolve: (content: string) => string
  /** 发送成功后清空 pending：下一次同文发送必须使用新的 client_message_id。 */
  commit: () => void
}

function useClientMessageId(): ClientMessageIdController {
  const pendingRef = useRef<{ content: string; clientMessageId: string } | null>(null)
  const resolve = useCallback((content: string) => {
    const pending = pendingRef.current
    if (pending && pending.content === content) return pending.clientMessageId
    const clientMessageId = `gui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    pendingRef.current = { content, clientMessageId }
    return clientMessageId
  }, [])
  const commit = useCallback(() => {
    pendingRef.current = null
  }, [])
  return { resolve, commit }
}

export function CatHomeChat({
  catId,
  fullBleed: _fullBleed = false,
  catDisplayName,
  modelLabel: _modelLabel,
  permissionMode: _permissionMode,
  active = true,
}: CatHomeChatProps) {
  const t = useCatsText()
  const { lang, t: nativeT } = useI18n()
  const [messages, setMessages] = useState<ChatMessageRecord[]>([])
  const [activeRun, setActiveRun] = useState<CatRunRecord | null>(null)
  const runActive = activeRun !== null && isActiveCatRunStatus(activeRun.status)
  const [streamSuspended, setStreamSuspended] = useState(false)
  // 已见到的 Run 记录（history.active_run / send / cancel / SSE run.updated 回放），
  // 用于把 failed Run 的 error_message 关联回对应的失败消息气泡。
  const [runsById, setRunsById] = useState<Record<string, CatRunRecord>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [composerFocusSignal, setComposerFocusSignal] = useState<number | undefined>(undefined)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [canceling, setCanceling] = useState(false)
  const {
    pendingApprovals,
    isApprovalBusy,
    handleDecision: decidePendingApproval,
    handleCancel: cancelPendingApproval,
  } = useCatsPendingApprovals({ kind: 'cat', catId }, { trackLoading: false })
  const [handoffMessage, setHandoffMessage] = useState<ChatMessage | null>(null)
  const [approvalCancelNotice, setApprovalCancelNotice] = useState<string | null>(null)
  const [catRecord, setCatRecord] = useState<CatRecord | null>(null)
  const [modelsCatalog, setModelsCatalog] = useState<CatsModelsResponse | null>(null)
  const [nativeProviders, setNativeProviders] = useState<ModelProvider[] | null>(null)
  const [nativeAvailability, setNativeAvailability] = useState<AvailabilityReport | null>(null)
  const [savingConfig, setSavingConfig] = useState(false)
  const [tracesByRun, setTracesByRun] = useState<Record<string, ChatRunTraceState>>({})
  const [branchNotice, setBranchNotice] = useState<string | null>(null)
  const [forkContext, setForkContext] = useState<{ prompt: string; sourceLabel: string } | null>(null)
  const branchInFlightRef = useRef(false)

  // 原生 ModelSelector 外部目录适配：providers/currentProviderId/effortOptions 均稳定 memo，
  // 避免每次渲染生成新引用触发 ModelSelector 内部 setLoadedProviders 循环。
  const currentProviderSelectKey = useMemo(
    () => providerSelectKeyFor(modelsCatalog, catRecord?.provider ?? null, catRecord?.provider_account_id ?? null),
    [modelsCatalog, catRecord?.provider, catRecord?.provider_account_id]
  )
  const homeModelProviders = useMemo(
    () =>
      buildCatsModelProviders(
        modelsCatalog,
        catRecord
          ? {
              provider: catRecord.provider,
              provider_account_id: catRecord.provider_account_id,
              model: catRecord.model,
            }
          : null,
        nativeProviders,
        nativeAvailability
      ),
    [
      modelsCatalog,
      catRecord?.provider,
      catRecord?.provider_account_id,
      catRecord?.model,
      nativeProviders,
      nativeAvailability,
    ]
  )
  const selectedModelInfo = useMemo(
    () =>
      catalogModelInfo(
        modelsCatalog,
        catRecord?.provider ?? null,
        catRecord?.provider_account_id ?? null,
        catRecord?.model ?? null
      ),
    [modelsCatalog, catRecord?.provider, catRecord?.provider_account_id, catRecord?.model]
  )
  const nativeEffortOptions = useMemo(() => {
    if (!selectedModelInfo) return undefined
    const labelFor = (effort: string): string => {
      if (effort === 'low') return nativeT.effortFast
      if (effort === 'medium') return nativeT.effortStandard
      if (effort === 'high') return nativeT.effortDeep
      return effort
    }
    return [
      { value: undefined as string | undefined, label: nativeT.effortFollow },
      ...selectedModelInfo.supported_efforts.map(e => ({ value: e as string, label: labelFor(e) })),
    ]
  }, [selectedModelInfo, nativeT.effortFollow, nativeT.effortFast, nativeT.effortStandard, nativeT.effortDeep])

  // 同步锁：同一 tick 连点 Send 只允许一次 POST。
  const sendingRef = useRef(false)
  const { resolve: resolveClientMessageId, commit: commitClientMessageId } = useClientMessageId()
  const generationRef = useRef<number | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const attachmentsRef = useRef<ComposerAttachment[]>([])
  const stickToBottomRef = useRef(true)
  const runsByIdRef = useRef<Record<string, CatRunRecord>>({})
  const tracesByRunRef = useRef<Record<string, ChatRunTraceState>>({})
  const lastLiveActionRef = useRef<string | null>(null)
  const emitLiveAction = useCallback(
    (actionText: string | null) => {
      if (lastLiveActionRef.current === actionText) return
      lastLiveActionRef.current = actionText
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId, actionText },
        })
      )
    },
    [catId]
  )
  useEffect(() => {
    lastLiveActionRef.current = null
    return () => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId, actionText: null },
        })
      )
    }
  }, [catId])
  useEffect(() => {
    if (lastLiveActionRef.current !== null && !runActive) emitLiveAction(null)
  }, [runActive, emitLiveAction])
  const usageReconcileAttemptedRef = useRef<Set<string>>(new Set())
  const streamWasAsleepRef = useRef(false)
  // R3 流式 delta 合帧缓冲：rAF 对齐首帧，30ms 超时作为后台标签页/无 rAF 环境的兜底上限。
  const pendingDeltasRef = useRef<Map<string, PendingDelta>>(new Map())
  const flushRafRef = useRef<number | null>(null)
  const flushTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flushScheduledRef = useRef(false)
  // P6-Fix1 滚动贴底合帧：effect 与 onScroll 只登记意图，每帧最多一次 rAF，
  // 在回调内先读完布局几何再写 scrollTop，避免每次流式 commit 强制同步布局。
  const scrollRafRef = useRef<number | null>(null)
  const pendingScrollFrameRef = useRef({
    autoScroll: false,
    measureBottom: false,
    verifySettle: false,
  })
  const scrollSettleFramesRef = useRef(0)
  const lastAutoScrollTopRef = useRef<number | null>(null)
  const flushScrollFrameRef = useRef<() => void>(() => undefined)

  const clearFlushHandle = useCallback(() => {
    if (flushRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(flushRafRef.current)
      flushRafRef.current = null
    }
    if (flushTimeoutRef.current !== null) {
      clearTimeout(flushTimeoutRef.current)
      flushTimeoutRef.current = null
    }
    flushScheduledRef.current = false
  }, [])

  const cancelPendingDeltas = useCallback(() => {
    clearFlushHandle()
    pendingDeltasRef.current.clear()
  }, [clearFlushHandle])

  const flushPendingDeltas = useCallback(() => {
    clearFlushHandle()
    if (pendingDeltasRef.current.size === 0) return
    const batch = Array.from(pendingDeltasRef.current.values())
    pendingDeltasRef.current.clear()
    setMessages(prev => applyDeltaBatch(prev, batch, generationRef.current))
  }, [clearFlushHandle])

  const scheduleFlush = useCallback(() => {
    if (flushScheduledRef.current) return
    flushScheduledRef.current = true
    const run = () => {
      flushScheduledRef.current = false
      flushPendingDeltas()
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      flushRafRef.current = window.requestAnimationFrame(run)
    }
    flushTimeoutRef.current = setTimeout(run, STREAM_FLUSH_MAX_MS)
  }, [flushPendingDeltas])

  const requestScrollRaf = useCallback(() => {
    if (scrollRafRef.current !== null) return
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      scrollRafRef.current = window.requestAnimationFrame(() => {
        flushScrollFrameRef.current()
      })
    } else {
      flushScrollFrameRef.current()
    }
  }, [])

  const flushScrollFrame = useCallback(() => {
    scrollRafRef.current = null
    const pending = pendingScrollFrameRef.current
    pendingScrollFrameRef.current = {
      autoScroll: false,
      measureBottom: false,
      verifySettle: false,
    }
    const el = scrollContainerRef.current
    if (!el) {
      scrollSettleFramesRef.current = 0
      lastAutoScrollTopRef.current = null
      return
    }

    const stickBefore = stickToBottomRef.current
    const shouldAutoScroll = pending.autoScroll && stickBefore
    const needsMeasure = pending.measureBottom || pending.verifySettle
    const needsRead = needsMeasure || shouldAutoScroll
    let scrollHeight = 0
    let clientHeight = 0
    let nearBottom = true
    // 读写分离：先完成本帧所有布局读取，再执行唯一一次写。
    if (needsRead) {
      scrollHeight = el.scrollHeight
      clientHeight = el.clientHeight
    }
    if (needsMeasure) {
      nearBottom = scrollHeight - el.scrollTop - clientHeight < 80
    }
    const autoTargetTop = Math.max(0, scrollHeight - clientHeight)

    let ownGrowthRealign = false
    if (pending.measureBottom) {
      // content-visibility 会在滚动后把占位高度换成真实高度；若 scrollTop 仍停留在
      // 最近一次自动贴底位置（80px 迟滞带内），视作自身布局增长，不误判成用户上滑。
      const isOwnAutoScrollGrowth =
        !nearBottom &&
        stickBefore &&
        lastAutoScrollTopRef.current !== null &&
        el.scrollTop >= lastAutoScrollTopRef.current - 80
      if (nearBottom) {
        stickToBottomRef.current = true
      } else if (isOwnAutoScrollGrowth) {
        ownGrowthRealign = true
      } else {
        stickToBottomRef.current = false
        lastAutoScrollTopRef.current = null
        scrollSettleFramesRef.current = 0
      }
    }

    const shouldRealignVerify =
      pending.verifySettle && !nearBottom && stickToBottomRef.current
    if (
      stickToBottomRef.current &&
      (shouldAutoScroll || ownGrowthRealign || shouldRealignVerify)
    ) {
      el.scrollTop = scrollHeight
      lastAutoScrollTopRef.current = autoTargetTop
      scrollSettleFramesRef.current = SCROLL_SETTLE_MAX_FRAMES
      pendingScrollFrameRef.current.verifySettle = true
      requestScrollRaf()
    } else if (pending.verifySettle && stickToBottomRef.current && nearBottom) {
      scrollSettleFramesRef.current = Math.max(0, scrollSettleFramesRef.current - 1)
      if (scrollSettleFramesRef.current > 0) {
        pendingScrollFrameRef.current.verifySettle = true
        requestScrollRaf()
      }
    } else if (!stickToBottomRef.current) {
      scrollSettleFramesRef.current = 0
    }
  }, [requestScrollRaf])

  flushScrollFrameRef.current = flushScrollFrame

  const scheduleScrollFrame = useCallback(
    (flags: { autoScroll?: boolean; measureBottom?: boolean }) => {
      if (flags.autoScroll) {
        if (!stickToBottomRef.current) return
        pendingScrollFrameRef.current.autoScroll = true
      }
      if (flags.measureBottom) {
        pendingScrollFrameRef.current.measureBottom = true
      }
      requestScrollRaf()
    },
    [requestScrollRaf]
  )

  const handleScroll = useCallback(() => {
    scheduleScrollFrame({ measureBottom: true })
  }, [scheduleScrollFrame])

  useEffect(() => {
    scheduleScrollFrame({ autoScroll: true })
  }, [messages, tracesByRun, scheduleScrollFrame])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(scrollRafRef.current)
        }
        scrollRafRef.current = null
      }
      pendingScrollFrameRef.current = {
        autoScroll: false,
        measureBottom: false,
        verifySettle: false,
      }
      scrollSettleFramesRef.current = 0
      lastAutoScrollTopRef.current = null
    }
  }, [])

  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])

  useEffect(() => {
    tracesByRunRef.current = tracesByRun
  }, [tracesByRun])

  useEffect(() => {
    return () => {
      attachmentsRef.current.forEach(revokeAttachmentPreview)
    }
  }, [])

  const clearAttachments = useCallback(() => {
    setAttachments(prev => {
      prev.forEach(revokeAttachmentPreview)
      return []
    })
  }, [])

  const rememberRun = useCallback((run: CatRunRecord | null | undefined) => {
    if (!run || typeof run.run_id !== 'string' || run.run_id.length === 0) return
    const prev = runsByIdRef.current
    const merged = mergeRunRecord(prev[run.run_id], run)
    if (prev[run.run_id] === merged) return
    const next = { ...prev, [run.run_id]: merged }
    runsByIdRef.current = next
    setRunsById(next)
  }, [])

  const applyRunUpdate = useCallback(
    (run: CatRunRecord | null | undefined) => {
      if (!run || typeof run.run_id !== 'string' || run.run_id.length === 0) return
      rememberRun(run)
      const merged = runsByIdRef.current[run.run_id] ?? run
      setActiveRun(prev => {
        if (prev && prev.run_id === merged.run_id) {
          const next = mergeRunRecord(prev, merged)
          return next === prev ? prev : next
        }
        return merged
      })
    },
    [rememberRun]
  )

  const applyHistory = useCallback(
    (history: ChatHistoryResponse) => {
      generationRef.current = history.generation
      setMessages(history.messages)
      if (history.active_run) {
        applyRunUpdate(history.active_run)
      } else {
        setActiveRun(null)
      }
    },
    [applyRunUpdate]
  )

  const load = useCallback(async () => {
    cancelPendingDeltas()
    setLoading(true)
    setError(null)
    try {
      const [history, tracesRes] = await Promise.all([
        catsApi.getChatMessages(catId),
        typeof catsApi.getHostTraces === 'function'
          ? catsApi.getHostTraces(catId).catch(() => null)
          : Promise.resolve(null),
      ])
      applyHistory(history)
      if (tracesRes?.traces && typeof tracesRes.traces === 'object') {
        const incomingTraces: Record<string, ChatRunTraceState> = {}
        for (const [runId, trace] of Object.entries(tracesRes.traces as Record<string, ChatRunTraceState>)) {
          incomingTraces[runId] = trace
        }
        tracesByRunRef.current = incomingTraces
        setTracesByRun(incomingTraces)
      }
    } catch (err) {
      setError(formatCatsError(err, t))
    } finally {
      setLoading(false)
    }
  }, [catId, applyHistory, cancelPendingDeltas, t])

  useEffect(() => {
    const onSessionChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: string }>).detail
      if (detail?.catId && detail.catId !== catId) return
      void load()
    }
    window.addEventListener('nexus:cat-session-changed', onSessionChanged)
    return () => window.removeEventListener('nexus:cat-session-changed', onSessionChanged)
  }, [catId, load])

  // Batch G2: sidebar automation guide prefills this Cat's composer.
  useEffect(() => {
    const onPrefill = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: string; text?: string }>).detail
      if (detail?.catId && detail.catId !== catId) return
      const text = typeof detail?.text === 'string' && detail.text ? detail.text : t('Set up an automation to')
      setInput(text)
      setComposerFocusSignal(prev => (typeof prev === 'number' ? prev + 1 : 1))
    }
    window.addEventListener('nexus:cat-composer-prefill', onPrefill)
    return () => window.removeEventListener('nexus:cat-composer-prefill', onPrefill)
  }, [catId, t])

  // Run 终态且本地 trace 缺 usage 时，回源 getHostTraces 对账一次（每 run 至多一次）。
  const reconcileRunTraceUsage = useCallback(
    async (runId: string) => {
      if (!runId) return
      if (tracesByRunRef.current[runId]?.usage) return
      if (usageReconcileAttemptedRef.current.has(runId)) return
      if (typeof catsApi.getHostTraces !== 'function') return
      usageReconcileAttemptedRef.current.add(runId)
      try {
        const res = await catsApi.getHostTraces(catId)
        const remote = res?.traces?.[runId] as ChatRunTraceState | undefined
        if (!remote) return
        setTracesByRun(prev => {
          const cur = prev[runId]
          if (cur?.usage) return prev
          const mergedThinking = cur?.thinking || remote.thinking || ''
          const mergedDuration =
            cur?.thinking_duration_ms || remote.thinking_duration_ms || 0
          const mergedSteps =
            cur?.tool_steps && cur.tool_steps.length > 0
              ? cur.tool_steps
              : remote.tool_steps
          const mergedUsage = cur?.usage ?? remote.usage
          const shouldRebuildBlocks =
            !cur?.blocks ||
            cur.blocks.length === 0 ||
            (!cur.thinking && mergedThinking.length > 0)
          const base: ChatRunTraceState = {
            ...remote,
            ...(cur ?? {}),
            run_id: runId,
            thinking: mergedThinking,
            thinking_duration_ms: mergedDuration,
            tool_steps: mergedSteps,
            usage: mergedUsage,
          }
          const merged: ChatRunTraceState = shouldRebuildBlocks
            ? {
                ...base,
                blocks: deriveTraceBlocks({
                  thinking: mergedThinking,
                  tool_steps: mergedSteps,
                }),
              }
            : base
          const next = { ...prev, [runId]: merged }
          tracesByRunRef.current = next
          return next
        })
      } catch {
        // 对账是 best-effort：失败不打断聊天 UI，也不重复请求。
      }
    },
    [catId]
  )

  // 历史 + 认证 SSE：catId 变化或卸载必须 abort，避免连接泄漏与跨 Cat 串流。
  useEffect(() => {
    const controller = new AbortController()
    cancelPendingDeltas()
    setMessages([])
    generationRef.current = null
    setActiveRun(null)
    setRunsById({})
    runsByIdRef.current = {}
    setTracesByRun({})
    tracesByRunRef.current = {}
    emitLiveAction(null)
    usageReconcileAttemptedRef.current = new Set()
    streamWasAsleepRef.current = false
    setStreamSuspended(false)
    stickToBottomRef.current = true
    lastAutoScrollTopRef.current = null
    setInput('')
    clearAttachments()
    void load()

    Promise.all([
      catsApi.getCat(catId).catch(() => null),
      catsApi.getModels().catch(() => null),
      window.electronAPI?.getProviderConfig?.().catch(() => null) ?? Promise.resolve(null),
      window.electronAPI?.getProviderAvailability?.().catch(() => null) ?? Promise.resolve(null),
    ]).then(([catRes, modelsRes, providerCfg, availabilityRes]) => {
      if (controller.signal.aborted) return
      if (catRes?.cat) setCatRecord(catRes.cat)
      if (modelsRes) setModelsCatalog(modelsRes)
      if (providerCfg?.providers) setNativeProviders(providerCfg.providers)
      if (availabilityRes) setNativeAvailability(availabilityRes)
    })

    return () => {
      cancelPendingDeltas()
      controller.abort()
    }
  }, [catId, load, cancelPendingDeltas, clearAttachments, emitLiveAction])

  // 空闲休眠：pane 不可见（active=false）且无活跃 Run 连续 5s 后释放 SSE 订阅（不销毁 DOM/状态），
  // 重新可见（active=true）或出现活跃 Run 时立即取消休眠并重连。
  useEffect(() => {
    if (active || runActive) {
      setStreamSuspended(false)
      return
    }
    const timer = setTimeout(() => {
      streamWasAsleepRef.current = true
      setStreamSuspended(true)
    }, IDLE_SSE_SUSPEND_MS)
    return () => clearTimeout(timer)
  }, [active, runActive])

  // SSE 订阅生命周期独立于历史重置：streamSuspended 时 abort 释放；唤醒后重连并回源增量同步。
  useEffect(() => {
    if (streamSuspended) return
    const controller = new AbortController()
    if (streamWasAsleepRef.current) {
      streamWasAsleepRef.current = false
      void load()
    }
    void openCatsEventStream(
      catId,
      {
        onDelta: event => {
          if (event.cat_id !== catId) return
          const pending = pendingDeltasRef.current.get(event.message_id)
          if (pending) {
            pending.delta += event.delta
          } else {
            pendingDeltasRef.current.set(event.message_id, {
              cat_id: event.cat_id,
              message_id: event.message_id,
              run_id: event.run_id,
              delta: event.delta,
            })
          }
          scheduleFlush()
        },
        onMessage: event => {
          if (event.cat_id !== catId) return
          flushPendingDeltas()
          setMessages(prev => upsertMessageOrdered(prev, event.message))
          if (event.message.role === 'assistant' && event.message.status !== 'streaming') {
            emitLiveAction(null)
          }
          const inferredTerminalRun = inferTerminalRunFromMessage(event.message, event.cat_id)
          if (inferredTerminalRun) applyRunUpdate(inferredTerminalRun)
        },
        onRunUpdated: event => {
          if (event.cat_id !== catId) return
          if (isTerminalCatRunStatus(event.run.status)) {
            flushPendingDeltas()
            void reconcileRunTraceUsage(event.run.run_id)
            emitLiveAction(null)
          }
          applyRunUpdate(event.run)
        },
        onHostTrace: event => {
          if (event.cat_id !== catId || !event.run_id) return
          const next = applyHostTraceEvent(tracesByRunRef.current, event)
          tracesByRunRef.current = next
          setTracesByRun(next)
          const runningStep = findRunningToolStep(next[event.run_id])
          emitLiveAction(
            runningStep ? describeLiveAction(runningStep.name, runningStep.arguments) : null
          )
        },
        // SSE 只是通知：收到 resync 一律回源 REST 取真值。
        onResyncRequired: () => {
          cancelPendingDeltas()
          void load()
        },
        onError: err => {
          // 主进程的上游 SSE 为单次生命周期：onSseError 上报即连接已终止（不会自动重连），
          // openCatsEventStream 会立即关闭订阅并在此提示用户重新进入 Home Chat / 切换 Tab 重试。
          setError(describeStreamError(err, t))
        },
      },
      controller.signal
    ).catch(() => {
      // abort / 会话重签失败：UI 已由 load() 的错误通道或下一次重连带出。
    })

    return () => {
      cancelPendingDeltas()
      controller.abort()
    }
  }, [
    catId,
    streamSuspended,
    load,
    t,
    applyRunUpdate,
    cancelPendingDeltas,
    flushPendingDeltas,
    scheduleFlush,
    reconcileRunTraceUsage,
    emitLiveAction,
  ])

  const handleApprovalDecision = useCallback(
    async (
      approvalId: string,
      decision: CatsApprovalDecision,
      updatedInput?: Record<string, unknown>
    ) => {
      setApprovalCancelNotice(null)
      const result = await decidePendingApproval(approvalId, decision, updatedInput)
      if (result.status === 'error') {
        setError(formatCatsError(result.error, t))
      }
    },
    [decidePendingApproval, t]
  )

  const handleApprovalCancel = useCallback(
    async (approvalId: string) => {
      setApprovalCancelNotice(null)
      const outcome = await cancelPendingApproval(approvalId)
      if (outcome.status === 'unavailable') {
        setApprovalCancelNotice(
          t('Cancel is unavailable in this environment. Use Approve or Reject instead.')
        )
      } else if (outcome.status === 'cancelled') {
        setApprovalCancelNotice(t('Cancelled'))
      } else if (outcome.status === 'terminal') {
        setApprovalCancelNotice(
          t('Request already {status}; cannot cancel', { status: outcome.approvalStatus })
        )
      } else if (outcome.status === 'error') {
        setApprovalCancelNotice(t('Failed to cancel. Please retry.'))
      }
    },
    [cancelPendingApproval, t]
  )

  const handleNativeModelChange = async (modelId: string, encodedProviderId?: string) => {
    if (!catRecord || savingConfig) return
    const decoded =
      encodedProviderId !== undefined
        ? splitProviderOptionKey(encodedProviderId)
        : { provider: catRecord.provider, accountId: catRecord.provider_account_id }
    const nextProvider = decoded.provider ?? catRecord.provider
    let nextAccount = decoded.accountId
    // 目录对齐时 null 账户会显示在 'default' 目录项下；同 provider 同目录组切换模型保留 null 语义。
    if (
      catRecord.provider_account_id === null &&
      nextProvider === catRecord.provider &&
      sameCatalogAccount(nextAccount, catRecord.provider_account_id)
    ) {
      nextAccount = null
    }
    const matched = catalogModelInfo(modelsCatalog, nextProvider, nextAccount, modelId)
    const supported = matched?.supported_efforts ?? []
    const nextEffort: CatsEffort | null =
      catRecord.effort && supported.includes(catRecord.effort) ? catRecord.effort : null
    setSavingConfig(true)
    setError(null)
    try {
      const res = await catsApi.updateCatConfig(catRecord.cat_id, {
        provider: nextProvider,
        provider_account_id: nextAccount,
        model: modelId,
        effort: nextEffort,
        expected_config_version: catRecord.config_version,
      })
      setCatRecord(res.cat)
      window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
    } catch (err) {
      setError(formatCatsError(err, t))
      const fresh = await catsApi.getCat(catId).catch(() => null)
      if (fresh?.cat) setCatRecord(fresh.cat)
    } finally {
      setSavingConfig(false)
    }
  }

  const handleNativeEffortSelect = async (effort?: ReasoningEffort | string) => {
    if (!catRecord || savingConfig) return
    setSavingConfig(true)
    setError(null)
    const nextEffort: CatsEffort | null =
      typeof effort === 'string' && isCatsEffort(effort)
        ? selectedModelInfo
          ? selectedModelInfo.supported_efforts.includes(effort)
            ? effort
            : null
          : effort
        : null
    try {
      const res = await catsApi.updateCatConfig(catRecord.cat_id, {
        effort: nextEffort,
        expected_config_version: catRecord.config_version,
      })
      setCatRecord(res.cat)
      window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
    } catch (err) {
      setError(formatCatsError(err, t))
      const fresh = await catsApi.getCat(catId).catch(() => null)
      if (fresh?.cat) setCatRecord(fresh.cat)
    } finally {
      setSavingConfig(false)
    }
  }

  const handleQuickPermissionChange = async (mode: CatsPermissionMode) => {
    if (!catRecord || savingConfig) return
    setSavingConfig(true)
    setError(null)
    try {
      const res = await catsApi.updateCatConfig(catRecord.cat_id, {
        permission_mode: mode,
        expected_config_version: catRecord.config_version,
      })
      setCatRecord(res.cat)
      window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
    } catch (err) {
      setError(formatCatsError(err, t))
      const fresh = await catsApi.getCat(catId).catch(() => null)
      if (fresh?.cat) setCatRecord(fresh.cat)
    } finally {
      setSavingConfig(false)
    }
  }

  const handleBranchMessage = async (messageId: string) => {
    if (branchInFlightRef.current) return
    const label = catDisplayName || catRecord?.display_name || catId
    const { transcript, included } = buildBranchTranscript(messages, messageId, label, t)
    if (!transcript.trim() || included.length === 0) return
    type BranchApi = {
      createSession?: (
        title?: string,
        workspacePath?: string,
        workspaceId?: string
      ) => Promise<{ id?: string } | null | undefined>
      appendMessage?: (sessionId: string, message: Record<string, unknown>) => Promise<unknown>
      sendMessage?: (...args: unknown[]) => Promise<unknown>
    }
    const api = (window as unknown as { electronAPI?: BranchApi }).electronAPI
    if (!api?.createSession) {
      setBranchNotice(t('Creating a new chat session is unavailable here.'))
      return
    }
    branchInFlightRef.current = true
    setBranchNotice(null)
    try {
      const titleSource = included.find(m => m.role === 'user' && m.content.trim())?.content.trim() || label
      const title = `${t('Branch')} · ${titleSource.slice(0, 32)}`
      const created = await api.createSession(title)
      if (!created?.id) throw new Error(t('No session id returned'))
      const newSessionId = created.id
      const baseTime = Date.now()
      if (typeof api.appendMessage === 'function') {
        for (let i = 0; i < included.length; i += 1) {
          const m = included[i]
          if (!m.content.trim()) continue
          const timestamp = Date.parse(m.created_at)
          await api.appendMessage(newSessionId, {
            id: makeBranchMessageId('cat-branch', i),
            role: m.role === 'system' ? 'system' : m.role,
            content: m.content,
            timestamp: Number.isFinite(timestamp) ? timestamp : baseTime + i,
          })
        }
      } else if (typeof api.sendMessage === 'function') {
        await api.sendMessage(transcript, undefined, newSessionId, transcript)
      }
      useLayoutStore.getState().openTab({ kind: 'chat', sessionId: newSessionId })
      window.dispatchEvent(new CustomEvent('nexus-sessions-changed'))
      setBranchNotice(t('Created a new chat session with this context.'))
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      setBranchNotice(t('Failed to branch into a new chat: {detail}', { detail }))
    } finally {
      branchInFlightRef.current = false
    }
  }

  const handleForkToNewCat = (messageId: string) => {
    const label = catDisplayName || catRecord?.display_name || catId
    const { transcript } = buildBranchTranscript(messages, messageId, label, t)
    if (!transcript.trim()) return
    const prompt = t('Below is the prior conversation from Cat "{cat}". Please continue from this context:\n\n{transcript}', {
      cat: label,
      transcript,
    })
    setForkContext({ prompt, sourceLabel: label })
  }

  const handleSend = async () => {
    const content = input.trim()
    if ((!content && attachments.length === 0) || sendingRef.current) return
    sendingRef.current = true
    setError(null)
    try {
      const pendingAttachments = attachments.slice()
      const attachmentBlock = buildAttachmentMessageBlock(pendingAttachments, t)
      const outgoingContent = attachmentBlock
        ? content
          ? `${content}\n\n${attachmentBlock}`
          : attachmentBlock
        : content
      const clientMessageId = resolveClientMessageId(outgoingContent)
      stickToBottomRef.current = true
      const res = await catsApi.sendChatMessage(catId, {
        content: outgoingContent,
        client_message_id: clientMessageId,
      })
      // F1：成功落库后立即清空幂等键缓存——连续两次发送同文必须产生两个不同 client_message_id。
      commitClientMessageId()
      generationRef.current = res.user_message.generation
      // R1：先冲刷已缓冲的流式 delta 再合并 POST 响应；merge 保留已到文本/终态，并修正 user→assistant 顺序。
      flushPendingDeltas()
      setMessages(prev => applySendResponse(prev, res))
      applyRunUpdate(res.run)
      setInput('')
      clearAttachments()
    } catch (err) {
      setError(formatCatsError(err, t))
    } finally {
      sendingRef.current = false
    }
  }

  const handleCancel = async () => {
    if (!activeRun || canceling) return
    setCanceling(true)
    setError(null)
    try {
      const res = await catsApi.cancelRun(catId, activeRun.run_id)
      applyRunUpdate(res.run)
    } catch (err) {
      setError(formatCatsError(err, t))
    } finally {
      setCanceling(false)
    }
  }

  // R2：行组件只拿稳定回调与稳定引用；实际处理函数通过 ref 取最新闭包，保证 memo 行在流式期间不被全量重渲染。
  const branchHandlerRef = useRef(handleBranchMessage)
  branchHandlerRef.current = handleBranchMessage
  const forkHandlerRef = useRef(handleForkToNewCat)
  forkHandlerRef.current = handleForkToNewCat
  const handleRowBranch = useCallback((messageId: string) => {
    void branchHandlerRef.current(messageId)
  }, [])
  const handleRowFork = useCallback((messageId: string) => {
    forkHandlerRef.current(messageId)
  }, [])

  const nativeMsgCacheRef = useRef<
    Map<
      string,
      {
        record: ChatMessageRecord
        trace?: ChatRunTraceState
        run?: CatRunRecord
        chatMsg: ChatMessage
      }
    >
  >(new Map())

  const nativeMessages = useMemo<ChatMessage[]>(() => {
    const prevCache = nativeMsgCacheRef.current
    const nextCache = new Map<
      string,
      {
        record: ChatMessageRecord
        trace?: ChatRunTraceState
        run?: CatRunRecord
        chatMsg: ChatMessage
      }
    >()
    const result = messages.map(m => {
      const runTrace = m.run_id ? tracesByRun[m.run_id] : undefined
      const linkedRun = m.run_id ? runsById[m.run_id] : undefined
      const cached = prevCache.get(m.message_id)
      if (cached && cached.record === m && cached.trace === runTrace && cached.run === linkedRun) {
        nextCache.set(m.message_id, cached)
        return cached.chatMsg
      }
      const chatMsg = toNativeChatMessage(m, runTrace, linkedRun, t)
      nextCache.set(m.message_id, { record: m, trace: runTrace, run: linkedRun, chatMsg })
      return chatMsg
    })
    nativeMsgCacheRef.current = nextCache
    return result
  }, [messages, tracesByRun, runsById, t])

  const empty = !loading && nativeMessages.length === 0
  const welcomeTitle = catDisplayName || catRecord?.display_name || t('Home Chat')
  const composerPlaceholder = catDisplayName
    ? `${catDisplayName} · ${t('Message this cat…')}`
    : t('Message this cat…')

  return (
    <div
      className="flex flex-col h-full min-h-0 chat-pane-container ns-chat"
      data-empty={empty}
      data-testid="cat-home-chat"
    >
      {error && (
        <div
          data-testid="chat-error"
          role="alert"
          className="chat-content shrink-0 mt-2 px-3 py-2 rounded-lg border border-red-200 bg-red-50 text-[13px] text-red-700 select-text"
        >
          {error}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="chat-scroll flex-1 relative overflow-y-auto"
      >
        {loading ? (
          <div data-testid="chat-loading" className="chat-content py-6 text-sm text-neutral-500">
            {t('Loading conversation…')}
          </div>
        ) : empty ? (
          <div className="ns-welcome">
            <h1>{welcomeTitle}</h1>
          </div>
        ) : (
          <ChatTimeline
            messages={nativeMessages}
            onBranchMessage={handleRowBranch}
            onForkCopyMessage={handleRowFork}
            onHandoffMessage={setHandoffMessage}
            streamInstant={!active}
          />
        )}
      </div>

      {pendingApprovals.length > 0 && pendingApprovals[0] ? (
        /* 有待审批时卡片顶替输入框（同一位置二选一），响应后输入框原位恢复 */
        <div className="chat-content pb-4 shrink-0">
          <ApprovalCard
            key={JSON.stringify([catId, pendingApprovals[0].run_id, pendingApprovals[0].approval_id])}
            request={
              {
                id: pendingApprovals[0].approval_id,
                expectedRunId: pendingApprovals[0].run_id,
                toolCallId: pendingApprovals[0].tool_call_id,
                toolName: pendingApprovals[0].tool_name,
                arguments: pendingApprovals[0].tool_args ?? {},
                promptMessage:
                  pendingApprovals[0].tool_name === 'AskUserQuestion'
                    ? ''
                    : (pendingApprovals[0].args_preview ?? ''),
                timestamp: pendingApprovals[0].created_at,
                skipDesktopAutoApproval: true,
              } satisfies ApprovalRequest
            }
            pendingBehind={pendingApprovals.length - 1}
            onRespond={(approved, _reason, updatedInput) => {
              const answered = pendingApprovals[0]
              void handleApprovalDecision(
                answered.approval_id,
                approved ? 'approve' : 'reject',
                updatedInput
              )
            }}
            lang={lang}
          />
          <div className="mt-2 flex items-center justify-end">
            <button
              type="button"
              data-testid="cat-approval-cancel"
              disabled={isApprovalBusy(pendingApprovals[0].approval_id)}
              onClick={() => {
                const answered = pendingApprovals[0]
                if (answered) void handleApprovalCancel(answered.approval_id)
              }}
              className="rounded border border-neutral-200 px-2.5 py-1 text-[12px] text-neutral-600 hover:bg-neutral-100 disabled:opacity-50"
            >
              {isApprovalBusy(pendingApprovals[0].approval_id)
                ? t('Cancelling…')
                : t('Cancel')}
            </button>
          </div>
        </div>
      ) : (
        <FloatingInputDock
          active={active}
          sessionId={catId}
          focusSignal={composerFocusSignal}
          promptInput={input}
          attachments={attachments}
          onAttachmentsChange={setAttachments}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void handleSend()
            }
          }}
          onSend={() => void handleSend()}
          onAbort={() => void handleCancel()}
          onScrollToBottom={() => {
            stickToBottomRef.current = true
            scheduleScrollFrame({ autoScroll: true })
          }}
          currentModelId={catRecord?.model ?? ''}
          currentProviderId={currentProviderSelectKey}
          providers={homeModelProviders}
          externalCatalog
          effortOptions={nativeEffortOptions}
          reasoningEffort={(catRecord?.effort ?? undefined) as ReasoningEffort | undefined}
          onEffortSelect={eff => void handleNativeEffortSelect(eff)}
          onModelChange={(modelId, providerId) => void handleNativeModelChange(modelId, providerId)}
          permissionMode={catRecord ? catsPermissionToNative(catRecord.permission_mode) : 'guarded'}
          onPermissionModeChange={mode => void handleQuickPermissionChange(nativePermissionToCats(mode))}
          onOpenSettings={() =>
            window.dispatchEvent(new CustomEvent('nexus:open-settings', { detail: { tab: 'model' } }))
          }
          status={runActive ? 'thinking' : 'idle'}
          composerPlaceholder={composerPlaceholder}
        />
      )}

      {/* C2 (B4b): 只读审批/提问历史（expired/rejected/cancelled/consumed 等）；空列表不占位，无 IPC 静默降级 */}
      <CatsApprovalHistory catId={catId} refreshSignal={pendingApprovals.length} />

      {approvalCancelNotice && (
        <div
          data-testid="cat-approval-cancel-notice"
          role="status"
          className="chat-content shrink-0 pb-2 text-[11px] text-neutral-500"
        >
          {approvalCancelNotice}
        </div>
      )}

      {branchNotice && (
        <div
          data-testid="cat-chat-branch-notice"
          role="status"
          className="chat-content shrink-0 pb-2 text-[11px] text-neutral-500"
        >
          {branchNotice}
        </div>
      )}

      {forkContext && (
        <NewCatModal
          initialName={`${forkContext.sourceLabel} (${t('Fork')})`}
          initialPrompt={forkContext.prompt}
          forkSourceLabel={forkContext.sourceLabel}
          onClose={() => setForkContext(null)}
          onCreated={cat => {
            setForkContext(null)
            window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
            useLayoutStore.getState().openTab({
              kind: 'cat_chat',
              catId: cat.cat_id,
              title: cat.display_name,
            })
          }}
        />
      )}
      {handoffMessage && (
        <CatHandoffModal
          source={{
            catId,
            messageId: handoffMessage.id,
            messageText: handoffMessage.content,
            sessionTitle: catDisplayName || catRecord?.display_name || undefined,
          }}
          defaultOwnerCatId={catId}
          onClose={() => setHandoffMessage(null)}
          onSuccess={() => {
            setHandoffMessage(null)
            window.dispatchEvent(new CustomEvent('cats:handoff-items-changed', { detail: { catId } }))
          }}
        />
      )}
    </div>
  )
}

