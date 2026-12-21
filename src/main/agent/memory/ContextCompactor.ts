import type { LLMMessage, ILLMProvider } from '../providers/LLMProvider'
import { sanitizeConversationHistory } from '../utils/messageSanitizer'

/**
 * 压缩子系统（1:1 对齐 Codex codex-rs/core/src/compact.rs + session/context_window.rs 语义，
 * 2026-10 main 分支持证）：
 *
 * - 阈值：auto-compact limit = min(用户覆盖, 90% × context window)
 *   （openai_models.rs auto_compact_token_limit：`(w * 9) / 10`，配置值再被钳到 ≤90%）；
 *   硬顶 full limit = effective_context_window_percent（默认 95%）× 窗口。
 * - 触发点：turn 前（AgentEngine.runTurn）/ turn 中每个采样步完成后（query 循环）/ 手动
 *   /compact；turn 后阈值默认 0（关闭，对齐 model_post_turn_compact_threshold_percent 默认）。
 * - 摘要：真实 LLM 调用，SUMMARIZATION_PROMPT 逐字对齐
 *   codex-rs/prompts/templates/compact/prompt.md；摘要 = SUMMARY_PREFIX（逐字对齐
 *   summary_prefix.md）+ 模型输出，以 user 角色注入新历史末尾
 *   （context-fragments COMPACTION_SUMMARY_KIND = "compaction.summary" 的 role 语义）。
 * - 历史重建：只保留真实用户消息（过滤旧摘要），从最新到最旧装填至
 *   COMPACT_USER_MESSAGE_MAX_TOKENS（20_000，compact.rs L63）预算，超预算截断；
 *   空摘要回退 "(no summary available)"（compact.rs L807-811 原文）。
 * - 压缩请求失败 → 上抛（调用方 warn 并保留原历史，对齐 turn.rs "Post-turn compaction
 *   failed; preserving the completed turn"）。
 *
 * 宿主差异（已在设计文档记录）：nexus 无 rollout/窗口 UUID 链与远端 V2/TokenBudget 路径；
 * token 计量为字符近似（Codex approx_token_count 同为字符近似法）。
 */

export interface ContextCompactorOptions {
  /** 模型上下文窗口（Codex: resolved_context_window = context_window ?? max）。默认 128k。 */
  contextWindowTokens?: number
  /** 用户配置的 auto-compact 上限（Codex: model_auto_compact_token_limit），被钳到 ≤90% 窗口。 */
  autoCompactTokenLimit?: number
  /** 硬顶百分比（Codex: effective_context_window_percent，默认 95）。 */
  effectiveContextWindowPercent?: number
  /** turn 后压缩阈值百分比（Codex: model_post_turn_compact_threshold_percent，默认 0=关闭）。 */
  postTurnCompactThresholdPercent?: number
  /** 自定义摘要 prompt（Codex: config.compact_prompt 覆盖内置模板）。 */
  compactPrompt?: string
  llmProvider?: ILLMProvider
  /**
   * 工具 schema 的 token 估算（每次请求都随 messages 一起发送，必须计入阈值）。
   * 未提供时按 0 计——仅适用于纯消息场景（单测）。
   */
  toolsTokenEstimate?: () => number
  /** @deprecated 旧绝对阈值（cc 时代）；等价于 autoCompactTokenLimit。 */
  thresholdTokens?: number
  /** @deprecated 旧"保留最近 N 轮"参数（cc 时代）；Codex 重建语义按 20k token 预算装填。 */
  preserveRecentRounds?: number
}

/** Codex openai_models.rs:534-545 — auto limit = (window * 9) / 10，配置只能更低。 */
export const AUTO_COMPACT_PERCENT = 90
/** Codex config 默认 effective_context_window_percent = 95。 */
export const DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95
/** Codex compact.rs:63 — 重建历史时保留用户消息的 token 预算。 */
export const COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000
/** Codex 默认窗口（nexus 无模型目录，取通用默认）。 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000
/** Codex compact.rs:807-811 — 空摘要回退原文。 */
export const NO_SUMMARY_PLACEHOLDER = '(no summary available)'

/** 逐字对齐 codex-rs/prompts/templates/compact/prompt.md（含尾换行；
 * 基准快照见 docs/codex-alignment/reference/compact-prompt.md，测试与其做字节级 diff）。 */
export const SUMMARIZATION_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.
`

/** 逐字对齐 codex-rs/prompts/templates/compact/summary_prefix.md
 * （基准快照见 docs/codex-alignment/reference/summary-prefix.md，测试与其做字节级 diff）。 */
export const SUMMARY_PREFIX = `Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:`

export const DEFAULT_PRESERVE_RECENT_ROUNDS = 2
export const TOOL_RESULT_CLEARED_MESSAGE = '[Old tool result content cleared]'

export const COMPACTABLE_TOOLS = new Set<string>([
  // 匹配用 toLowerCase()，因此正名键写小写形式（R5 修正：'Bash' 大写键无效）
  'read',
  'write',
  'edit',
  'webfetch',
  'view_file',
  'read_file',
  'cat',
  'run_command',
  'bash',
  'powershell',
  'exec',
  'sh',
  'grep_search',
  'grep',
  'find_by_name',
  'glob',
  'list_dir',
  'list_directory',
  'ls',
  'search_web',
  'read_url_content',
  'write_to_file',
  'replace_file_content'
])

/**
 * Fast token estimation heuristic.
 * Distinguishes CJK characters (~1.5 chars/token) and ASCII/code (~3.5 chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjkCount = 0
  let nonCjkCount = 0

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    // Common CJK ranges: 0x4E00-0x9FFF, 0x3400-0x4DBF, 0xF900-0xFAFF
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      cjkCount++
    } else {
      nonCjkCount++
    }
  }

  const cjkTokens = Math.ceil(cjkCount / 1.5)
  const nonCjkTokens = Math.ceil(nonCjkCount / 3.5)
  return cjkTokens + nonCjkTokens
}

/**
 * Calculates estimated token usage across all messages in history.
 */
export function estimateConversationTokens(messages: LLMMessage[]): number {
  let total = 0
  for (const msg of messages) {
    total += 4 // overhead per message
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content)
    }
    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        total += 10
        total += estimateTokens(tc.function.name)
        total += estimateTokens(tc.function.arguments)
      }
    }
  }
  return total
}

export interface ContextWindowTokenStatus {
  activeContextTokens: number
  autoCompactTokenLimit: number
  fullContextWindowLimit: number
  tokenLimitReached: boolean
  /** turn 后压缩阈值（默认 0=关闭；对齐 turn_end_compaction_threshold_reached）。 */
  postTurnThresholdReached: boolean
}

/** is_summary_message（compact.rs:621-623）：以 SUMMARY_PREFIX 前缀识别旧摘要。 */
export function isSummaryMessage(message: LLMMessage): boolean {
  return typeof message.content === 'string' && message.content.startsWith(SUMMARY_PREFIX + '\n')
}

/**
 * sanitize 传输层（messageSanitizer Phase 3）把摘要合并进相邻 user 消息后，旧摘要以
 * "\n\nSUMMARY_PREFIX\n" 后缀残留于合并消息——下一轮压缩时 isSummaryMessage 的前缀
 * 判定不再命中，旧摘要会被误当真实用户消息保留。收集用户消息前按该合并标记剥除
 * 尾部摘要（合并格式与 Phase 3 的 `\n\n` 拼接一一对应；Codex 分立 item 无此问题）。
 */
export const SUMMARY_MERGE_MARKER = `\n\n${SUMMARY_PREFIX}\n`

/** 剥除 user 消息内容中被传输层合并进来的旧摘要后缀；无标记则原样返回。 */
export function stripTrailingSummary(content: string): string {
  const idx = content.lastIndexOf(SUMMARY_MERGE_MARKER)
  return idx === -1 ? content : content.slice(0, idx)
}

export class ContextCompactor {
  private readonly contextWindowTokens: number
  private readonly autoCompactTokenLimit: number
  private readonly effectiveContextWindowPercent: number
  private readonly postTurnCompactThresholdPercent: number
  private readonly compactPrompt: string
  private readonly llmProvider?: ILLMProvider
  private readonly toolsTokenEstimate?: () => number
  /** @deprecated 仅 microcompact 辅助层使用（宿主附加层，非 Codex 语义）。 */
  private preserveRecentRounds: number

  constructor(options?: ContextCompactorOptions) {
    this.contextWindowTokens = options?.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS
    const configuredLimit = options?.autoCompactTokenLimit ?? options?.thresholdTokens
    // Codex: context_limit = window*9/10；配置值 min(limit, context_limit)（只能更低）
    const defaultLimit = Math.floor((this.contextWindowTokens * AUTO_COMPACT_PERCENT) / 100)
    this.autoCompactTokenLimit = configuredLimit !== undefined ? Math.min(configuredLimit, defaultLimit) : defaultLimit
    this.effectiveContextWindowPercent = options?.effectiveContextWindowPercent ?? DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT
    this.postTurnCompactThresholdPercent = options?.postTurnCompactThresholdPercent ?? 0
    this.compactPrompt = options?.compactPrompt ?? SUMMARIZATION_PROMPT
    this.llmProvider = options?.llmProvider
    this.toolsTokenEstimate = options?.toolsTokenEstimate
    this.preserveRecentRounds = options?.preserveRecentRounds ?? DEFAULT_PRESERVE_RECENT_ROUNDS
  }

  /** 工具 schema 的 token 估算（异常时按 0，不影响压缩判定）。 */
  private toolsTokens(): number {
    try {
      return Math.max(0, this.toolsTokenEstimate?.() ?? 0)
    } catch {
      return 0
    }
  }

  /**
   * 阈值状态（1:1 context_window.rs context_window_token_status_with_config）：
   * token_limit_reached = scope_tokens >= auto_limit || active >= full_limit(95%)。
   */
  public tokenStatus(messages: LLMMessage[]): ContextWindowTokenStatus {
    // 工具 schema 每次都随请求发送，计入 active context（否则压缩触发偏晚）
    const activeContextTokens = estimateConversationTokens(messages) + this.toolsTokens()
    const fullContextWindowLimit = Math.floor(
      (this.contextWindowTokens * this.effectiveContextWindowPercent) / 100
    )
    const tokenLimitReached =
      activeContextTokens >= this.autoCompactTokenLimit || activeContextTokens >= fullContextWindowLimit
    const postTurnThresholdReached =
      this.postTurnCompactThresholdPercent > 0 &&
      (tokenLimitReached ||
        activeContextTokens * 100 >= fullContextWindowLimit * this.postTurnCompactThresholdPercent)
    return {
      activeContextTokens,
      autoCompactTokenLimit: this.autoCompactTokenLimit,
      fullContextWindowLimit,
      tokenLimitReached,
      postTurnThresholdReached,
    }
  }

  public needsCompaction(messages: LLMMessage[]): boolean {
    return this.tokenStatus(messages).tokenLimitReached
  }

  /**
   * 辅助层（宿主附加，非 Codex 语义）：清空旧轮次工具结果以延缓触发真压缩。
   * Codex 对应物是"工具输出入历史时截断"（record-time truncation，nexus 由
   * ToolResultStorage 落盘预览承担）；本层保留作为零成本第一道闸。
   */
  public microcompactToolResults(
    messages: LLMMessage[],
    keepRecentRounds?: number
  ): {
    compacted: boolean
    messages: LLMMessage[]
    clearedCount: number
    savedTokens: number
  } {
    const keepRounds = keepRecentRounds ?? this.preserveRecentRounds
    const initialTokens = estimateConversationTokens(messages)

    // Locate boundary where recent user rounds begin
    const nonSystem = messages.filter((m) => m.role !== 'system')
    let userCount = 0
    let cutoffIdx = nonSystem.length

    for (let i = nonSystem.length - 1; i >= 0; i--) {
      if (nonSystem[i].role === 'user') {
        userCount++
        if (userCount === keepRounds) {
          cutoffIdx = i
          break
        }
      }
    }

    if (cutoffIdx <= 0) {
      return { compacted: false, messages, clearedCount: 0, savedTokens: 0 }
    }

    // Identify tool_use ids belonging to recent rounds that should NOT be cleared
    const recentMessages = nonSystem.slice(cutoffIdx)
    const protectedToolCallIds = new Set<string>()
    for (const msg of recentMessages) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          protectedToolCallIds.add(tc.id)
        }
      }
    }

    let clearedCount = 0
    const updatedMessages: LLMMessage[] = messages.map((msg) => {
      // Only process tool messages that appear prior to the cutoff
      if (msg.role === 'tool' && msg.tool_call_id) {
        if (!protectedToolCallIds.has(msg.tool_call_id)) {
          // Check if tool is compactable
          const toolName = msg.name || ''
          const isCompactable = !toolName || COMPACTABLE_TOOLS.has(toolName.toLowerCase())
          if (isCompactable && msg.content !== TOOL_RESULT_CLEARED_MESSAGE) {
            clearedCount++
            return {
              ...msg,
              content: TOOL_RESULT_CLEARED_MESSAGE
            }
          }
        }
      }
      return msg
    })

    if (clearedCount === 0) {
      return { compacted: false, messages, clearedCount: 0, savedTokens: 0 }
    }

    const finalTokens = estimateConversationTokens(updatedMessages)
    const savedTokens = Math.max(0, initialTokens - finalTokens)

    return {
      compacted: true,
      messages: updatedMessages,
      clearedCount,
      savedTokens
    }
  }

  /**
   * 压缩主路径（1:1 run_compact_task_inner_impl + build_compacted_history）。
   * 失败上抛（调用方保留原历史）；force 用于手动 /compact（Codex CompactionTrigger::Manual）。
   */
  public async compactHistory(
    messages: LLMMessage[],
    options?: { force?: boolean }
  ): Promise<{
    compacted: boolean
    messages: LLMMessage[]
    savedTokens: number
  }> {
    const initialTokens = estimateConversationTokens(messages)
    if (!options?.force && !this.needsCompaction(messages)) {
      return { compacted: false, messages, savedTokens: 0 }
    }

    const systemMsg = messages.find((m) => m.role === 'system')
    const nonSystem = messages.filter((m) => m.role !== 'system')
    // Codex：摘要源为压缩前历史的最后一条 assistant 消息 / PostTurn 用压缩响应
    // 的最后一条 assistant 消息——nexus 统一取压缩 LLM 响应全文（等价于后者）。
    const summaryText = await this.summarizeViaLlm(messages)

    const newHistory = buildCompactedHistory(systemMsg, nonSystem, summaryText)
    const finalTokens = estimateConversationTokens(newHistory)
    return {
      compacted: true,
      // 传输层映射：chat-completions/Anthropic 要求严格角色交替，sanitize 会把
      // Codex 分立的连续 user 项（保留消息 + 摘要）合并为单条 user 消息——
      // 内容逐字保留，与 Codex Responses API 分立 item 等价。
      messages: sanitizeConversationHistory(newHistory),
      savedTokens: Math.max(0, initialTokens - finalTokens),
    }
  }

  /**
   * Codex compact.rs:276-281：克隆全量历史 + SUMMARIZATION_PROMPT 作为 user 输入发给
   * 模型；摘要 = 响应的 assistant 输出。无 provider（纯单测场景）时退化为确定性抽取
   * （宿主兜底，已记录为与 Codex 的差异：Codex 始终有模型）。
   */
  private async summarizeViaLlm(messages: LLMMessage[]): Promise<string> {
    if (this.llmProvider) {
      const request: LLMMessage[] = [...messages, { role: 'user', content: this.compactPrompt }]
      const result = await this.llmProvider.chatStream(request, [], () => {})
      const summary = (result.fullContent ?? '').trim()
      if (summary) return summary
      throw new Error('Compaction completed without an assistant summary')
    }
    return this.extractDeterministicSummary(messages)
  }

  /** 无 LLM 时的确定性抽取兜底（宿主附加；主路径为 LLM 摘要）。 */
  private extractDeterministicSummary(messages: LLMMessage[]): string {
    const goals: string[] = []
    const toolsUsed: string[] = []
    const keyActions: string[] = []

    for (const msg of messages) {
      if (msg.role === 'user' && msg.content && !isSummaryMessage(msg)) {
        goals.push(msg.content.split('\n')[0].slice(0, 150))
      } else if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          toolsUsed.push(tc.function.name)
        }
      } else if (msg.role === 'tool' && msg.content) {
        if (msg.name && ['write_to_file', 'replace_file_content', 'Write', 'Edit'].includes(msg.name)) {
          keyActions.push(`Modified file via ${msg.name}`)
        }
      }
    }

    const uniqueTools = Array.from(new Set(toolsUsed))
    const recentGoals = goals.slice(-5)

    const lines = [
      `• Primary user objectives: ${recentGoals.join('; ') || 'General coding/task assistance'}`,
      `• Tools executed: ${uniqueTools.length > 0 ? uniqueTools.join(', ') : 'None'}`,
      `• Key actions taken: ${keyActions.length > 0 ? keyActions.slice(-5).join('; ') : 'Analyzed repository and responded to user queries'}`
    ]

    return lines.join('\n')
  }
}

/**
 * 压缩后历史重建（1:1 build_compacted_history_with_limit, compact.rs:714-804）：
 * 1. 只收真实用户消息（collect_annotated_user_messages），过滤独立摘要消息
 *    （is_summary_message）+ 剥除传输层合并残留的旧摘要后缀（stripTrailingSummary）
 * 2. 从最新到最旧装填，预算 COMPACT_USER_MESSAGE_MAX_TOKENS；超预算截断并停止
 * 3. 摘要以 user 角色追加在末尾（SUMMARY_PREFIX + 摘要，role="user"，
 *    content_kind="compaction.summary" 语义）
 * 4. system 前缀保留在最前（assemble_compaction_history）
 */
export function buildCompactedHistory(
  systemMsg: LLMMessage | undefined,
  nonSystem: LLMMessage[],
  summaryText: string
): LLMMessage[] {
  // 只收真实用户消息：过滤独立摘要消息（is_summary_message），并剥除传输层合并进
  // 相邻 user 消息的旧摘要后缀（见 stripTrailingSummary）；剥除后为空的视为纯摘要残留丢弃
  const userMessages = nonSystem
    .filter((m) => m.role === 'user' && !isSummaryMessage(m))
    .map((m) => ({
      ...m,
      content: stripTrailingSummary(typeof m.content === 'string' ? m.content : ''),
    }))
    .filter((m) => m.content.trim() !== '')

  const retained: LLMMessage[] = []
  let budget = COMPACT_USER_MESSAGE_MAX_TOKENS
  // 从最新到最旧装填（user_messages.iter().rev()）
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const msg = userMessages[i]
    const content = typeof msg.content === 'string' ? msg.content : ''
    const tokens = estimateTokens(content)
    if (tokens <= budget) {
      retained.push({ ...msg, content })
      budget -= tokens
      continue
    }
    if (budget > 0) {
      // 超剩余预算：截断后装填并停止（mark_retained_sources_incomplete 语义）
      retained.push({ ...msg, content: truncateToTokens(content, budget) })
    }
    break
  }
  // 恢复时间顺序
  retained.reverse()

  const summary = summaryText && summaryText.trim() ? summaryText : NO_SUMMARY_PLACEHOLDER
  const summaryMessage: LLMMessage = {
    role: 'user',
    content: `${SUMMARY_PREFIX}\n${summary}`,
  }

  const history: LLMMessage[] = []
  if (systemMsg) history.push(systemMsg)
  history.push(...retained, summaryMessage)
  return history
}

/** 按剩余 token 预算截断文本（Codex truncate_annotated_text 的字符近似版）。 */
function truncateToTokens(text: string, tokenBudget: number): string {
  if (estimateTokens(text) <= tokenBudget) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (estimateTokens(text.slice(0, mid)) <= tokenBudget) lo = mid + 1
    else hi = mid
  }
  return text.slice(0, Math.max(0, lo - 1))
}
