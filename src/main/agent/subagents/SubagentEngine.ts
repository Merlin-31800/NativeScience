import { ToolRegistry } from '../tools/ToolRegistry'
import { query, type QueryTerminal } from '../../../agent/core/query'
import type { ILLMProvider, LLMMessage, LLMUsage } from '../providers/LLMProvider'
import { READ_ONLY_TOOLS } from '../permissions/PermissionEngine'
import type { PermissionEngine } from '../permissions/PermissionEngine'
import type { ApprovalStore } from '../permissions/codexPolicy'
import type { SandboxGuard } from '../sandbox/SandboxGuard'
import type { ApprovalRequest, ApprovalVerdict, PermissionMode } from '@shared/types'
import type { SubagentActivity, SubagentRunResult, SubagentType } from './types'
import {
  FORK_IDENTITY_HINT,
  LEGACY_SUBAGENT_TYPE_TO_ROLE,
  SUBAGENT_EXCLUDED_TOOLS,
  loadBuiltInRolesOnly,
  type AgentRoleConfig,
  SUBAGENT_COORDINATION_TOOLS,
} from './roles'

export interface SubagentEngineOptions {
  /** Legacy trio — still accepted; mapped onto built-in roles. */
  subagentType?: SubagentType
  /** R9 role (agent_type). When omitted, resolved from subagentType (default general). */
  role?: AgentRoleConfig
  workspaceRoot: string
  provider: ILLMProvider
  parentToolRegistry: ToolRegistry
  maxTurns?: number
  /** Parent's permission mode (threaded from ToolContext). Defaults to 'ask'. */
  permissionMode?: PermissionMode
  permissionEngine?: PermissionEngine
  approvalStore?: ApprovalStore
  sandboxGuard?: SandboxGuard
  /**
   * Parent's approval callback. Subagents cannot show UI themselves — when
   * absent, every ask FAILS CLOSED (auto-deny), mirroring Claude Code's
   * shouldAvoidPermissionPrompts for background agents.
   */
  onApprovalRequired?: (request: ApprovalRequest) => Promise<boolean | ApprovalVerdict>
  /** R9: parent history snapshot for fork_context spawns (system prompt stripped). */
  forkedMessages?: LLMMessage[]
  /** R9: mailbox drain — consumed at every model-request boundary. */
  getPendingInput?: () => LLMMessage[] | undefined
  /** R9: abort signal, threaded into the query loop (interrupt/close). */
  signal?: AbortSignal
  /**
   * R9: instruction sections inherited from the parent engine (project
   * instructions + skills list + memory — Codex AGENTS.md inheritance
   * semantics). Composed below the role instructions; role identity leads.
   */
  inheritedInstructions?: string
  promptCacheKey?: string
  preservePromptPrefix?: boolean
  restoredMessages?: LLMMessage[]
  agentPath?: string
  allowSubagentTools?: boolean
  forkTurns?: { fullHistory: boolean }
  reasoningEffort?: string
  serviceTier?: string
  agentId?: string
  onUsage?: (usage: LLMUsage) => void
  /**
   * R10 (O1): activity feed — tool_call_start/complete events extracted from
   * the query stream (previously discarded entirely). Best-effort; a throwing
   * observer never breaks the run.
   */
  onActivity?: (activity: SubagentActivity) => void
  /**
   * R10 (O2): full conversation snapshot published by query at every
   * model-request boundary (transcript persistence hook). Guarded like
   * onActivity.
   */
  onMessagesUpdated?: (messages: LLMMessage[]) => void
}

export class SubagentEngine {
  private role: AgentRoleConfig
  private workspaceRoot: string
  private provider: ILLMProvider
  private toolRegistry: ToolRegistry
  private conversationHistory: LLMMessage[] = []
  private maxTurns: number
  private permissionMode: PermissionMode
  private permissionEngine?: PermissionEngine
  private approvalStore?: ApprovalStore
  private sandboxGuard?: SandboxGuard
  private onApprovalRequired?: (request: ApprovalRequest) => Promise<boolean | ApprovalVerdict>
  private forkedMessages?: LLMMessage[]
  private getPendingInput?: () => LLMMessage[] | undefined
  private signal?: AbortSignal
  private inheritedInstructions?: string
  private promptCacheKey?: string
  private preservePromptPrefix: boolean
  private agentPath?: string
  private allowSubagentTools: boolean
  private forkMode: { fullHistory: boolean }
  private reasoningEffort?: string
  private serviceTier?: string
  private agentId?: string
  private onUsage?: (usage: LLMUsage) => void
  private onActivity?: (activity: SubagentActivity) => void
  private onMessagesUpdated?: (messages: LLMMessage[]) => void

  constructor(options: SubagentEngineOptions) {
    this.role =
      options.role ??
      loadBuiltInRolesOnly().get(
        LEGACY_SUBAGENT_TYPE_TO_ROLE[options.subagentType ?? 'General'] ?? 'general'
      )!
    this.workspaceRoot = options.workspaceRoot
    this.provider = options.provider
    this.maxTurns = this.role.maxTurns ?? options.maxTurns ?? 15
    this.permissionMode = options.permissionMode ?? 'ask'
    this.permissionEngine = options.permissionEngine
    this.approvalStore = options.approvalStore
    this.sandboxGuard = options.sandboxGuard
    this.onApprovalRequired = options.onApprovalRequired
    this.forkedMessages = options.forkedMessages
    this.getPendingInput = options.getPendingInput
    this.signal = options.signal
    this.inheritedInstructions = options.inheritedInstructions
    this.promptCacheKey = options.promptCacheKey
    this.preservePromptPrefix = options.preservePromptPrefix ?? true
    this.agentPath = options.agentPath
    this.allowSubagentTools = options.allowSubagentTools === true
    this.forkMode = options.forkTurns ?? { fullHistory: Boolean(options.forkedMessages?.length) }
    this.reasoningEffort = options.reasoningEffort
    this.serviceTier = options.serviceTier
    this.agentId = options.agentId
    this.onUsage = options.onUsage
    this.onActivity = options.onActivity
    this.onMessagesUpdated = options.onMessagesUpdated
    this.toolRegistry = new ToolRegistry()

    // Filter tools based on role capability. Roles may only REMOVE tools
    // (Codex "customize or reduce, never replace the parent's authority"):
    // 1) explore/plan built-ins are read-only;
    // 2) role `tools.deny` is subtractive;
    // 3) the multi-agent / background-task surface is structurally removed
    //    from every subagent (depth-1 guard).
    const readOnly = this.role.name === 'explore' || this.role.name === 'plan'
    const denied = new Set(this.role.tools?.deny ?? [])
    const allTools = options.parentToolRegistry.getAllTools()
    for (const tool of allTools) {
      if (SUBAGENT_EXCLUDED_TOOLS.has(tool.name) && !(this.allowSubagentTools && SUBAGENT_COORDINATION_TOOLS.has(tool.name))) continue
      if (readOnly && !READ_ONLY_TOOLS.has(tool.name)) continue
      if (denied.has(tool.name)) continue
      this.toolRegistry.registerTool(tool)
    }

    this.initSystemPrompt()
    if (options.restoredMessages?.length) {
      this.conversationHistory = [
        this.conversationHistory[0],
        ...options.restoredMessages.filter((message) => message.role !== 'system'),
      ]
    }
  }

  public getToolRegistry(): ToolRegistry {
    return this.toolRegistry
  }

  public getSystemPrompt(): string {
    return this.conversationHistory[0]?.content || ''
  }

  public getConversationHistory(): LLMMessage[] {
    return [...this.conversationHistory]
  }

  /** Replace the abort signal before a follow-up run (manager re-arms it). */
  public setSignal(signal: AbortSignal, execution?: Pick<SubagentEngineOptions, 'permissionMode' | 'permissionEngine' | 'approvalStore' | 'sandboxGuard' | 'onApprovalRequired'>): void {
    this.signal = signal
    if (execution) {
      this.permissionMode = execution.permissionMode ?? 'ask'
      this.permissionEngine = execution.permissionEngine
      this.approvalStore = execution.approvalStore
      this.sandboxGuard = execution.sandboxGuard
      this.onApprovalRequired = execution.onApprovalRequired
    }
  }

  /** Activity/transcript observers are best-effort: a throwing observer must
   * never break the run (same contract as the manager's safeProgress). */
  private safeEmit(emit: () => void): void {
    try {
      emit()
    } catch {
      // ignored
    }
  }

  private initSystemPrompt(): void {
    // Role identity leads; inherited parent instruction sections (project
    // instructions + skills + memory) follow — Codex threads AGENTS.md user/
    // thread instructions into every child (契约 §5.4 继承语义).
    // 不变量(Codex start.rs is_non_root_agent 对齐)：子代理只"读"继承记忆段，
    // 永不触发记忆抽取/整合——SubagentEngine 不接 MemoryHousekeeping/
    // MemoryExtractor；若未来接入必须传 rootSession: false。
    const roleInstructions =
      this.role.developerInstructions ?? 'You are a subagent executing a dedicated task.'
    const content = this.inheritedInstructions
      ? `${roleInstructions}\n\n---\n\n${this.inheritedInstructions}`
      : roleInstructions
    this.conversationHistory = [{ role: 'system', content }]
  }

  /**
   * Runs the subagent loop in isolation from the parent session.
   * Follow-up runs (send_message to a finished agent) continue the same history.
   */
  public async run(taskPrompt: string): Promise<SubagentRunResult> {
    const signal = this.signal
    if (signal?.aborted) return { reason: 'aborted', summary: '' }
    if (this.forkedMessages && this.forkedMessages.length > 0 && this.forkMode.fullHistory) {
      for (const m of this.forkedMessages) {
        if (m.role === 'system') continue
        this.conversationHistory.push(m)
      }
      // Keep the inherited prefix byte-stable. The transport sanitizer merges
      // adjacent user messages, so insert an empty assistant boundary before
      // the child identity/task when the parent ended on a user message.
      if (
        this.preservePromptPrefix &&
        this.conversationHistory[this.conversationHistory.length - 1]?.role === 'user'
      ) {
        this.conversationHistory.push({ role: 'assistant', content: '' })
      }
      this.conversationHistory.push({ role: 'user', content: FORK_IDENTITY_HINT })
      this.forkedMessages = undefined // only fork once, on the first run
    }
    this.conversationHistory.push({
      role: 'user',
      content: taskPrompt
    })

    const queryStream = query({
      messages: this.conversationHistory,
      toolRegistry: this.toolRegistry,
      provider: this.provider,
      workspaceRoot: this.workspaceRoot,
      // Inherit the parent's gate context instead of blanket bypass: the
      // restricted registry scopes explore/plan, and every ask still reaches
      // the parent's approval flow (or auto-denies when none exists).
      permissionMode: this.permissionMode,
      permissionEngine: this.permissionEngine,
      approvalStore: this.approvalStore,
      sandboxGuard: this.sandboxGuard,
      onApprovalRequired: async request => {
        if (signal?.aborted || !this.onApprovalRequired) return false
        const verdict = await this.onApprovalRequired(request)
        return signal?.aborted ? false : verdict
      },
      maxTurns: this.maxTurns,
      drainPendingInput: () => signal?.aborted ? undefined : this.getPendingInput?.(),
      signal,
      promptCacheKey: this.promptCacheKey,
      preservePromptPrefix: this.preservePromptPrefix,
      agentPath: this.agentPath,
      agentId: this.agentId,
      reasoningEffort: this.reasoningEffort,
      serviceTier: this.serviceTier,
      onMessagesUpdated: (messages) => {
        if (signal?.aborted) return
        this.conversationHistory = [...messages]
        this.safeEmit(() => this.onMessagesUpdated?.(messages))
      }
    })

    // R10 (O1): extract tool activity from the previously-discarded stream
    // events; everything else (deltas, status changes) stays ignored.
    const pendingStarts = new Map<string, { summary: string; startedAt: number }>()
    let terminal: QueryTerminal
    while (true) {
      const next = await queryStream.next()
      if (signal?.aborted) {
        if (!next.done) await queryStream.return?.({ reason: 'aborted', messages: this.conversationHistory })
        return { reason: 'aborted', summary: '' }
      }
      if (next.done) {
        terminal = next.value
        break
      }
      const event = next.value
      if (event.type === 'token_usage' && this.onUsage) {
        this.onUsage({
          promptTokens: event.promptTokens,
          completionTokens: event.completionTokens,
          cacheReadTokens: event.cacheReadTokens,
          cacheWriteTokens: event.cacheWriteTokens,
        })
      } else if (event.type === 'tool_call_start') {
        const summary = summarizeToolArguments(event.toolCall.arguments)
        pendingStarts.set(event.toolCall.id, { summary, startedAt: Date.now() })
        this.safeEmit(() =>
          this.onActivity?.({
            phase: 'start',
            tool_call_id: event.toolCall.id,
            tool_name: event.toolCall.name,
            summary,
            at: Date.now(),
          })
        )
      } else if (event.type === 'tool_call_complete') {
        const started = pendingStarts.get(event.result.toolCallId)
        pendingStarts.delete(event.result.toolCallId)
        this.safeEmit(() =>
          this.onActivity?.({
            phase: 'complete',
            tool_call_id: event.result.toolCallId,
            tool_name: event.result.name,
            summary: started?.summary ?? '',
            is_error: event.result.isError,
            duration_ms: started ? Date.now() - started.startedAt : undefined,
            at: Date.now(),
          })
        )
      }
    }

    this.conversationHistory = terminal.messages

    // R10 (O2): onMessagesUpdated only fires at model-request boundaries — the
    // final assistant turn never triggers one — so flush the terminal state
    // explicitly or the transcript would permanently miss its tail.
    this.safeEmit(() => this.onMessagesUpdated?.(this.conversationHistory))

    // Extract the final assistant message content; hard failures carry the
    // query's error text so waiters can diagnose them (instead of a
    // misleading "no textual summary").
    const lastAssistant = [...terminal.messages].reverse().find((m: LLMMessage) => m.role === 'assistant' && m.content)
    const summary =
      terminal.reason === 'error' && terminal.error
        ? terminal.error
        : lastAssistant?.content || 'Subagent completed task with no textual summary.'

    return {
      reason: terminal.reason === 'max_turns' ? 'error' : terminal.reason,
      summary
    }
  }
}

/** Short single-line digest of a tool call's arguments for the activity feed
 * (first meaningful string argument, else compact JSON; truncated). */
function summarizeToolArguments(args: Record<string, unknown> | undefined): string {
  const firstString = Object.values(args ?? {}).find(
    (v) => typeof v === 'string' && v.trim().length > 0
  )
  const raw = typeof firstString === 'string' ? firstString : JSON.stringify(args ?? {})
  const text = String(raw).replace(/\s+/g, ' ').trim()
  return text.length > 64 ? `${text.slice(0, 61)}…` : text
}
