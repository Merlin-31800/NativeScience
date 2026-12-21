import { randomUUID } from 'crypto'
import type { ILLMProvider, LLMMessage } from '../providers/LLMProvider'
import type { ToolRegistry } from '../tools/ToolRegistry'
import type { PermissionEngine } from '../permissions/PermissionEngine'
import type { SandboxGuard } from '../sandbox/SandboxGuard'
import { ApprovalStore } from '../permissions/codexPolicy'
import type { ApprovalRequest, ApprovalVerdict, PermissionMode, ProviderConfig } from '@shared/types'
import type { SubagentCommand, SubagentTrace, SubagentUiDetail } from '@shared/types'
import { createProvider } from '../providers/ProviderFactory'
import { findActiveModelAndProvider } from '@shared/models'
import { SubagentEngine } from './SubagentEngine'
import { resolveRole, type AgentRoleConfig } from './roles'
import {
  SubagentStateStore,
  type PersistedSubagentRecord,
  type PersistedSubagentGraphEdge,
  type PersistedSubagentBudget,
} from './SubagentStateStore'
import type { LLMUsage } from '../providers/LLMProvider'
import type {
  SubagentActivity,
  SubagentListEntry,
  SubagentRunResult,
  SubagentSpawnRequest,
  SubagentStatus,
  SubagentWaitResult,
} from './types'
import {
  appendSubagentMessages,
  readSubagentDetail,
  readSubagentTranscript,
  writeSubagentMeta,
} from './transcript'

/** Codex config/mod.rs DEFAULT_AGENT_MAX_THREADS = 6. */
export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 6
/** Suggestion-list cap for model-override errors (nexus choice, not an upstream constant). */
export const MAX_MODEL_OVERRIDE_SUGGESTIONS = 5
/** R10 (O1): per-agent activity ring-buffer cap (recent tool events only). */
export const SUBAGENT_ACTIVITY_BUFFER = 20

// A replacement manager can recover a child while the previous instance is
// still flushing its final sidecar. The child UUID is stable across both.
const pendingWrites = new Map<string, Promise<void>>()

export interface SubagentManagerOptions {
  /** Upper bound on interactive, single-use desktop approval requests. */
  approvalTimeoutMs?: number
  workspaceRoot: string
  toolRegistry: ToolRegistry
  /** Active parent provider (fallback when no model override). */
  getProvider: () => ILLMProvider | undefined
  /** Provider config snapshot for per-spawn model overrides. */
  providerConfig?: ProviderConfig
  roles: Map<string, AgentRoleConfig>
  maxConcurrent?: number
  /** Enable Codex V2 semantics (task paths, recursion, execution/residency limits). */
  multiAgentV2?: boolean
  maxExecuting?: number
  residencyLimit?: number
  agentPath?: string
  /**
   * R9: inherited instruction sections (project instructions + skills list +
   * memory) snapshotted from the parent engine at spawn time (Codex AGENTS.md
   * inheritance semantics). Optional — legacy/standalone wiring skips it.
   */
  getInheritedInstructions?: () => string
  /**
   * R9: terminal-state notification hook (Codex V1 SubagentNotification).
   * Fired once when a run settles (completed/errored/interrupted), including
   * follow-up runs.
   */
  notifyTerminal?: (notification: SubagentTerminalNotification) => void
  /** Test seam: overrides ProviderFactory.createProvider for model overrides. */
  providerFactory?: (config: ProviderConfig) => ILLMProvider
  /** Stable prompt-cache identity for this root session tree. */
  promptCacheKey?: string
  /** Optional durable state file for terminal child recovery. */
  persistencePath?: string
  serviceTier?: string
  rolloutBudget?: {
    limit?: number
    samplingTokenWeight?: number
    prefillTokenWeight?: number
  }
  notifyStatus?: (notification: SubagentStatusNotification) => void
  runHook?: (event: SubagentHookEvent) => void | Promise<void>
  /** Rebind the current root permission/sandbox context when loading persisted agents. */
  getExecutionContext?: () => SubagentExecutionContext
  /**
   * R10 (O2): transcript persistence seam. When BOTH are provided, every
   * subagent conversation is appended to
   * `<transcriptDir>/subagents/<sessionId>/agent-<agentId>.jsonl` at each
   * model-request boundary and survives close/host restart (UI read-only
   * restore). Standalone/test wiring omits them → zero behavior change.
   */
  sessionId?: string
  transcriptDir?: string
}

export interface SubagentStatusNotification extends SubagentTerminalNotification {
  kind: 'started' | 'status' | 'completed'
  timestamp: number
}

export interface SubagentHookEvent {
  hook_event_name: 'SubagentStart' | 'SubagentStop'
  agent_id: string
  agent_type: string
  task_name?: string
  agent_path?: string
  status: SubagentStatus
  transcript_path?: string
  service_tier?: string
}

/** Terminal notification payload (Codex SubagentNotification: status, not content). */
export interface SubagentTerminalNotification {
  run_id?: string
  agent_id: string
  agent_type: string
  task_name?: string
  agent_path?: string
  status: SubagentStatus
}

/**
 * Per-spawn execution context threaded from the parent ToolContext (Codex
 * apply_spawn_agent_runtime_overrides: the live turn's permission state is
 * copied onto the child, and the child can never widen it).
 */
export interface SubagentExecutionContext {
  permissionMode?: PermissionMode
  permissionEngine?: PermissionEngine
  sandboxGuard?: SandboxGuard
  onApprovalRequired?: (request: ApprovalRequest) => Promise<boolean | ApprovalVerdict>
  onProgress?: (message: string) => void
  approvalStore?: ApprovalStore
}

interface SubagentRecord {
  runId: string
  desktopRun?: boolean
  providerId?: string
  subscribed: boolean
  activeTools: Map<string, SubagentActivity>
  pendingApprovals: Map<string, {
    request: ApprovalRequest & { expires_at: number }
    settle: (approved: boolean) => void
  }>
  id: string
  taskName?: string
  agentPath?: string
  agentType: string
  status: SubagentStatus
  finalMessage?: string
  error?: string
  createdAt: number
  finishedAt?: number
  engine: SubagentEngine
  abortController: AbortController
  execution?: SubagentExecutionContext
  /** Set by close(): no further runs may be started (guards the send/close race). */
  closing?: boolean
  mailbox: Array<{ sender: string; message: string }>
  runPromise?: Promise<void>
  waiters: Array<() => void>
  lastTouched: number
  parentAgentId?: string
  transcriptPath?: string
  model?: string
  reasoningEffort?: string
  serviceTier?: string
  /** R10 (O1): in-flight tool activity (cleared when the tool settles). */
  currentActivity?: SubagentActivity
  /** R10 (O1): ring buffer of completed tool activities (oldest dropped). */
  activityLog: SubagentActivity[]
  /** R10 (O2): messages already appended to the transcript; < 0 = disabled. */
  writtenCount: number
}

/**
 * Per-engine subagent registry & lifecycle (Codex AgentRegistry + control
 * layer, MAv1/MAv2 semantics): reserve-count concurrency limit, async spawn,
 * FIFO mailbox drained at model-request boundaries, follow-up on terminal
 * agents, wait/interrupt/close. Completed agents hold their concurrency slot
 * until closed — 1:1 with Codex v1 "Completed agents remain open and count
 * toward the concurrency limit until closed".
 */
export class SubagentManager {
  private records = new Map<string, SubagentRecord>()
  /** Terminal agents evicted from memory but still resumable from rollout/state. */
  private evicted = new Map<string, PersistedSubagentRecord>()
  private unavailable = new Set<string>()
  private maxConcurrent: number
  private maxExecuting: number
  private residencyLimit: number
  private readonly multiAgentV2: boolean
  private readonly rootAgentPath: string
  private nextTaskOrdinal = 1
  private options: SubagentManagerOptions
  private stateStore?: SubagentStateStore
  private graphEdges: PersistedSubagentGraphEdge[] = []
  private budgetUsed = 0
  private budgetLimit?: number
  private samplingTokenWeight: number
  private prefillTokenWeight: number

  constructor(options: SubagentManagerOptions) {
    this.options = options
    this.multiAgentV2 = options.multiAgentV2 === true
    this.maxConcurrent = options.maxConcurrent ?? (this.multiAgentV2 ? 4 : DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    this.maxExecuting = options.maxExecuting ?? (this.multiAgentV2 ? Math.max(1, this.maxConcurrent - 1) : this.maxConcurrent)
    this.residencyLimit = options.residencyLimit ?? (this.multiAgentV2 ? Math.max(1, this.maxConcurrent - 1) : this.maxConcurrent)
    this.rootAgentPath = options.agentPath ?? '/root'
    this.budgetLimit = options.rolloutBudget?.limit
    this.samplingTokenWeight = options.rolloutBudget?.samplingTokenWeight ?? 1
    this.prefillTokenWeight = options.rolloutBudget?.prefillTokenWeight ?? 1
    this.stateStore = options.persistencePath ? new SubagentStateStore(options.persistencePath) : undefined
    this.restorePersisted()
  }

  private restorePersisted(): void {
    if (!this.stateStore) return
    const snapshot = this.stateStore.loadSnapshot()
    this.graphEdges = snapshot.graph
    this.budgetUsed = snapshot.budget?.used ?? 0
    if (this.budgetLimit === undefined && snapshot.budget?.limit !== undefined) this.budgetLimit = snapshot.budget.limit
    if (snapshot.budget?.sampling_token_weight !== undefined) this.samplingTokenWeight = snapshot.budget.sampling_token_weight
    if (snapshot.budget?.prefill_token_weight !== undefined) this.prefillTokenWeight = snapshot.budget.prefill_token_weight
    for (const saved of snapshot.records) {
      // No execution survives host restart, including records outside residency.
      if (saved.status === 'running' || saved.status === 'pending') {
        saved.status = 'interrupted'
        saved.finished_at ??= Date.now()
      }
      saved.run_id ??= randomUUID()
      this.evicted.set(saved.agent_id, saved)
      if (this.records.size < this.residencyLimit) this.ensureLoaded(saved.agent_id)
    }
  }

  private persistState(): void {
    if (!this.stateStore) return
    const residentRecords = [...this.records.values()].map(record => this.persistedRecordOf(record))
    const records = [
      ...residentRecords,
      ...[...this.evicted.values()].filter((saved) => !this.records.has(saved.agent_id)),
    ]
    const budget: PersistedSubagentBudget = {
      limit: this.budgetLimit,
      used: this.budgetUsed,
      sampling_token_weight: this.samplingTokenWeight,
      prefill_token_weight: this.prefillTokenWeight,
    }
    try {
      this.stateStore.save(records, this.graphEdges, budget)
      for (const record of this.records.values()) {
        record.transcriptPath = this.stateStore.saveTranscript(record.id, {
          agent_id: record.id,
          status: record.status,
          messages: record.engine.getConversationHistory(),
        })
      }
    } catch (error) {
      // Keep lifecycle and permissions authoritative in memory. Do not print
      // session contents or provider configuration on a failed state flush.
      console.warn('[subagents] state flush failed', (error as NodeJS.ErrnoException)?.code ?? 'unknown')
    }
  }

  public graph(): PersistedSubagentGraphEdge[] {
    return this.graphEdges.map((edge) => ({ ...edge }))
  }

  public budget(): { limit?: number; used: number; remaining?: number } {
    return {
      limit: this.budgetLimit,
      used: this.budgetUsed,
      remaining: this.budgetLimit === undefined ? undefined : Math.max(0, this.budgetLimit - this.budgetUsed),
    }
  }

  public list(): SubagentListEntry[] {
    // Polling is observational. It must not reorder residency or evict a child.
    return [...this.records.values()].map(r => ({
      agent_id: r.id,
      agent_type: r.agentType,
      task_name: r.taskName,
      ...(r.agentPath ? { agent_path: r.agentPath } : {}),
      status: r.status,
      created_at: r.createdAt,
      finished_at: r.finishedAt,
      current_activity: r.currentActivity,
    }))
  }

  private trace(record: SubagentRecord): SubagentTrace {
    return {
      source: 'host', read_only: Boolean(record.closing), workspace_root: this.options.workspaceRoot,
      run_id: record.runId, parent_agent_id: record.parentAgentId, agent_path: record.agentPath,
      model: record.model ?? this.options.providerConfig?.activeModelId ?? this.options.providerConfig?.model,
      provider_id: record.providerId ?? this.options.providerConfig?.activeProviderId,
      subscribed: record.subscribed, pending_approval_count: record.pendingApprovals.size,
      queued_messages: record.mailbox.length,
    }
  }

  private savedTrace(saved: PersistedSubagentRecord): SubagentTrace {
    return {
      source: 'host', run_id: saved.run_id, agent_path: saved.agent_path,
      read_only: this.unavailable.has(saved.agent_id) || this.runningCount() >= Math.min(this.residencyLimit, this.maxExecuting),
      parent_agent_id: this.graphEdges.find(edge => edge.child_agent_id === saved.agent_id)?.parent_agent_id,
      workspace_root: this.options.workspaceRoot, model: saved.model, provider_id: saved.provider_id,
      subscribed: saved.subscribed ?? true, queued_messages: saved.mailbox?.length ?? 0,
    }
  }

  public listForUi(): (SubagentListEntry & SubagentTrace)[] {
    const resident = this.list().map(entry => ({ ...entry, ...this.trace(this.records.get(entry.agent_id)!) }))
    const saved = [...this.evicted.values()].map(record => ({
      agent_id: record.agent_id, agent_type: record.agent_type, status: record.status,
      task_name: record.task_name, created_at: record.created_at, finished_at: record.finished_at,
      ...this.savedTrace(record),
    }))
    return [...resident, ...saved]
  }

  public inspect(target: string): (SubagentUiDetail & { messages: LLMMessage[] }) | undefined {
    const record = this.records.get(target)
    if (record) {
      return {
        ...snapshotOf(record), ...this.trace(record),
        session_id: this.options.sessionId, created_at: record.createdAt, finished_at: record.finishedAt,
        messages: record.engine.getConversationHistory(),
        current_activity: record.currentActivity,
        active_tools: [...record.activeTools.values()],
        recent_activity: [...record.activityLog],
        pending_approvals: [...record.pendingApprovals.values()].map(entry => entry.request),
      }
    }
    const saved = this.evicted.get(target)
    if (saved) {
      return {
        ...snapshotFromPersisted(saved), ...this.savedTrace(saved),
        session_id: this.options.sessionId, created_at: saved.created_at, finished_at: saved.finished_at,
        messages: [...saved.messages], recent_activity: saved.recent_activity,
      }
    }
    const { transcriptDir, sessionId } = this.options
    if (!transcriptDir || !sessionId) return undefined
    return readSubagentDetail(transcriptDir, sessionId, target) ?? undefined
  }

  public hasRunning(): boolean { return this.runningCount() > 0 }

  /** The IPC boundary checks the host epoch and workspace before accepting
   * a command. A panel may have gone stale while that check was in flight. */
  public async control(input: SubagentCommand): Promise<void> {
    if (!this.options.sessionId || this.options.sessionId.startsWith('cron-') ||
      input.sessionId !== this.options.sessionId) throw new Error('Subagent is no longer available')
    let record = this.records.get(input.agentId)
    const saved = this.evicted.get(input.agentId)
    if (!record && saved && saved.run_id === input.runId && !this.savedTrace(saved).read_only) {
      if (input.action === 'subscribe') {
        saved.subscribed = input.subscribed
        this.persistState()
        return
      }
      if (input.action === 'send') record = this.ensureLoaded(input.agentId)
    }
    if (!record || record.closing || input.runId !== record.runId) {
      throw new Error('Subagent is no longer available')
    }
    if (input.action === 'subscribe') {
      record.subscribed = input.subscribed
      this.persistState()
      this.queueMetaWrite(record)
      return
    }
    if (input.action === 'interrupt') {
      await this.interrupt(record.id)
      return
    }
    if (input.action === 'approve') {
      const pending = record.pendingApprovals.get(input.requestId)
      if (!pending || record.abortController.signal.aborted || pending.request.expires_at <= Date.now()) {
        pending?.settle(false)
        throw new Error('Approval is no longer available')
      }
      if (input.approved) {
        // Plan/read-only policy may have changed while this prompt was open.
        // A rejected or failed policy lookup consumes the request as a denial.
        try {
          const context = this.options.getExecutionContext?.()
          const { toolName, arguments: args } = pending.request
          if (!context?.permissionMode || !context.permissionEngine?.evaluate(toolName, args, context.permissionMode).allowed) {
            throw new Error('Subagent approval blocked by current policy')
          }
        } catch (error) {
          pending.settle(false)
          throw error
        }
      }
      pending.settle(input.approved)
      return
    }
    const context = this.options.getExecutionContext?.()
    if (input.action !== 'send' || !input.message.trim() || !context?.permissionEngine ||
      !context.permissionMode || (record.status === 'running' && record.abortController.signal.aborted)) {
      throw new Error('No active permission context for this subagent')
    }
    // A follow-up can be issued long after the parent turn returned. Use
    // current policy and one-shot decisions, never a cached sibling grant.
    await this.send(record.id, input.message.trim(), 'user', {
      permissionMode: context.permissionMode,
      permissionEngine: context.permissionEngine,
      sandboxGuard: context.sandboxGuard,
    })
  }

  private requestDesktopApproval(record: SubagentRecord, request: ApprovalRequest): Promise<boolean> {
    const signal = record.abortController.signal
    if (signal.aborted || record.closing || record.status !== 'running') return Promise.resolve(false)
    const id = randomUUID()
    const timeout = this.options.approvalTimeoutMs ?? 10 * 60_000
    const expires_at = Date.now() + timeout
    return new Promise(resolve => {
      const settle = (approved: boolean) => {
        if (!record.pendingApprovals.delete(id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', deny)
        resolve(approved && !signal.aborted && !record.closing && Date.now() < expires_at)
      }
      const deny = () => settle(false)
      const timer = setTimeout(deny, timeout)
      record.pendingApprovals.set(id, { request: { ...request, id, expires_at }, settle })
      signal.addEventListener('abort', deny, { once: true })
    })
  }

  /**
   * Resolve a model for the child: spawn arg → role lock → parent provider.
   * Role locks win over the caller (Codex apply order: explicit overrides
   * first, then role overrides applied on top).
   */
  private resolveProvider(request: { model?: string; providerId?: string; reasoningEffort?: string }, role: AgentRoleConfig): { provider: ILLMProvider; providerId?: string } | undefined {
    const explicitModel = role.model ?? request.model
    const reasoningEffort = role.reasoningEffort ?? request.reasoningEffort
    if (request.providerId && !explicitModel) throw new Error('provider_id requires a model')
    if (!explicitModel && !reasoningEffort) {
      const provider = this.options.getProvider()
      return provider ? { provider } : undefined
    }
    const requested = explicitModel ?? this.options.providerConfig?.activeModelId ?? this.options.providerConfig?.model
    const config = this.options.providerConfig
    if (!config) {
      throw new Error(
        'Cannot override the subagent model: no provider configuration is available for this engine (custom provider).'
      )
    }
    if (!requested) {
      throw new Error('Cannot override subagent reasoning effort without an active model')
    }
    // Overrides must never mint an unauthenticated real provider from a
    // keyless fallback config (that would silently send task prompts to a
    // live external endpoint).
    const available = listAvailableModels(config)
    const candidates = (config.providers ?? []).filter(p => p.enabled !== false &&
      p.models?.some(m => m.id === requested && m.enabled !== false))
    const selected = request.providerId
      ? candidates.find(p => p.id === request.providerId)
      : candidates.find(p => p.id === config.activeProviderId) ?? candidates[0]
    if (!available.includes(requested) || (!selected && (request.providerId || config.providers?.length))) {
      const suggestions = available.slice(0, MAX_MODEL_OVERRIDE_SUGGESTIONS).join(', ')
      throw new Error(
        `Unknown model '${requested}' for spawn_agent.${available.length ? ` Available models include: ${suggestions}` : ''}`
      )
    }
    const model = selected?.models.find(m => m.id === requested && m.enabled !== false)
    // A stale model id must not send the task or fork history to a different
    // account. Only an explicit provider override can cross the Codex boundary.
    const codex = selected?.id === 'codex'
    if (!request.providerId && codex !== (config.activeProviderId === 'codex')) {
      throw new Error('Changing the Codex account route requires an explicit provider_id')
    }
    const invalidRoute = codex
      ? !findActiveModelAndProvider(config.providers, requested, 'codex')
      : selected?.apiFormat === 'codex_app_server'
    if (invalidRoute) {
      throw new Error('Invalid Codex provider or model configuration')
    }
    if (!codex && !(selected ? selected.apiKey : config.apiKey)?.trim() && selected?.id !== 'ollama') {
      throw new Error('Cannot override the subagent model: the selected provider has no API key')
    }
    if (reasoningEffort) {
      const supported = model?.supportedReasoningEfforts
      if (supported && !supported.includes(reasoningEffort)) {
        throw new Error(
          `Reasoning effort '${reasoningEffort}' is not supported for model '${requested}'. Supported reasoning efforts: ${supported.join(', ')}`
        )
      }
      if (!supported && !['low', 'medium', 'high', 'xhigh'].includes(reasoningEffort)) {
        throw new Error(`Unknown reasoning effort '${reasoningEffort}' for model '${requested}'`)
      }
    }
    if (this.options.serviceTier) {
      const supported = model?.supportedServiceTiers
      if (supported && !supported.includes(this.options.serviceTier)) {
        throw new Error(
          `Service tier '${this.options.serviceTier}' is not supported for model '${requested}'. Supported service tiers: ${supported.join(', ')}`
        )
      }
    }
    const provider = (this.options.providerFactory ?? createProvider)({
      ...(codex ? { providerType: 'codex' as const } : config),
      ...(selected && {
        activeProviderId: selected.id,
        // ProviderFactory otherwise falls back to the parent's first enabled model.
        providers: [{
          ...selected, enabled: true, models: [{ ...model!, enabled: true }],
          ...(codex && { apiKey: '', baseURL: '' }),
        }],
        apiKey: codex ? '' : selected.apiKey,
        baseURL: codex ? '' : selected.baseURL,
      }),
      activeModelId: requested,
      model: requested,
      reasoningEffort,
      serviceTier: this.options.serviceTier,
    })
    return { provider, providerId: selected?.id }
  }

  public spawn(
    request: SubagentSpawnRequest,
    execution?: SubagentExecutionContext
  ): { agent_id: string; agent_type: string; task_name?: string; agent_path?: string; status: SubagentStatus } {
    const roleName = request.agentType ?? 'general'
    const role = resolveRole(this.options.roles, roleName)
    if (!role) {
      throw new Error(`unknown agent_type '${roleName}'`)
    }
    // 1:1 Codex child_config.rs:167-173 — full-history forks inherit the
    // parent agent type; an explicit agent_type on a fork is rejected.
    const forkMode = resolveForkMode(request)
    if (forkMode.fullHistory && request.agentType) {
      throw new Error(
        'Full-history forked agents inherit the parent agent type; omit agent_type, or spawn without a full-history fork.'
      )
    }
    if (this.multiAgentV2 && request.forkContext !== undefined) {
      throw new Error('fork_context is not supported in MultiAgentV2; use fork_turns instead')
    }
    if (this.multiAgentV2 && request.forkTurns !== undefined && !request.taskName) {
      throw new Error('task_name is required for MultiAgentV2 spawn_agent')
    }
    const parentPath = request.parentPath ?? this.rootAgentPath
    const pathTaken = (path: string) => [...this.records.values()].some(r => r.agentPath === path) ||
      [...this.evicted.values()].some(saved => saved.agent_path === path)
    let taskName = request.taskName
    if (this.multiAgentV2 && taskName === undefined) {
      do { taskName = `task_${this.nextTaskOrdinal++}` } while (pathTaken(joinAgentPath(parentPath, taskName)))
    }
    if (taskName) validateTaskName(taskName)
    const agentPath = this.multiAgentV2 && taskName ? joinAgentPath(parentPath, taskName) : undefined
    if (agentPath && pathTaken(agentPath)) throw new Error(`task_name '${taskName}' is already active at ${agentPath}`)
    if (this.multiAgentV2) this.evictForResidency()
    if (this.records.size >= this.residencyLimit) {
      throw new Error(
        this.multiAgentV2
          ? `Agent residency limit reached (max ${this.residencyLimit}). Close or wait for an idle agent.`
          : `Agent limit reached (max ${this.maxConcurrent}). Close finished agents to free slots.`,
      )
    }
    if (this.multiAgentV2 && this.runningCount() >= this.maxExecuting) {
      throw new Error(`Agent execution limit reached (max ${this.maxExecuting}). Wait for an active agent to finish.`)
    }
    if (this.budgetLimit !== undefined && this.budgetUsed >= this.budgetLimit) {
      throw new Error(`Session rollout budget exhausted (limit ${this.budgetLimit})`)
    }

    const resolved = this.resolveProvider(request, role)
    if (!resolved) {
      throw new Error('No active LLM provider configured for subagent delegation')
    }

    const id = randomUUID()
    const abortController = new AbortController()
    // V2 children are interactive independent runs. Preserve V1's legacy
    // session cache contract but prevent grants from leaking across V2 peers.
    if (this.multiAgentV2 && execution?.approvalStore) {
      execution = { ...execution, approvalStore: new ApprovalStore() }
    }
    // A nested spawn can outlive its initiating pane turn. Attribute the
    // decision to the actual tool owner, not to a callback on the ancestor.
    const desktopRun = request.parentAgentId ? this.records.get(request.parentAgentId)?.desktopRun : false
    const childReasoningEffort = role.reasoningEffort ?? request.reasoningEffort
    const childServiceTier = this.options.serviceTier
    const record: SubagentRecord = {
      id,
      runId: randomUUID(),
      desktopRun,
      subscribed: true,
      providerId: resolved.providerId,
      activeTools: new Map(),
      pendingApprovals: new Map(),
      taskName,
      agentPath,
      agentType: role.name,
      status: 'pending',
      createdAt: Date.now(),
      abortController,
      execution,
      mailbox: [],
      waiters: [],
      lastTouched: Date.now(),
      parentAgentId: request.parentAgentId,
      transcriptPath: this.stateStore?.transcriptPath(id),
      model: role.model ?? request.model ?? (childReasoningEffort
        ? this.options.providerConfig?.activeModelId ?? this.options.providerConfig?.model
        : undefined),
      reasoningEffort: childReasoningEffort,
      serviceTier: childServiceTier,
      activityLog: [],
      writtenCount: 0,
      engine: new SubagentEngine({
        role,
        workspaceRoot: this.options.workspaceRoot,
        provider: resolved.provider,
        parentToolRegistry: this.options.toolRegistry,
        permissionMode: execution?.permissionMode,
        permissionEngine: execution?.permissionEngine,
        sandboxGuard: execution?.sandboxGuard,
        approvalStore: execution?.approvalStore,
        promptCacheKey: this.options.promptCacheKey,
        agentPath,
        agentId: id,
        allowSubagentTools: this.multiAgentV2,
        forkTurns: forkMode,
        reasoningEffort: childReasoningEffort,
        serviceTier: childServiceTier,
        onUsage: (usage) => this.consumeUsage(id, usage),
        onApprovalRequired: desktopRun ? approval => this.requestDesktopApproval(record, approval) : execution?.onApprovalRequired,
        forkedMessages: forkMode.fullHistory ? request.forkedMessages : undefined,
        getPendingInput: () => this.drainMailbox(id),
        signal: abortController.signal,
        inheritedInstructions: this.options.getInheritedInstructions?.() || undefined,
        onActivity: (activity) => this.recordActivity(record, activity),
        onMessagesUpdated: (messages) => this.persistTranscript(record, messages),
      }),
    }
    this.records.set(id, record)
    this.graphEdges.push({
      parent_agent_id: request.parentAgentId,
      child_agent_id: id,
      parent_path: request.parentPath ?? this.rootAgentPath,
      child_path: agentPath,
      status: 'open',
      created_at: record.createdAt,
    })
    this.persistState()
    this.emitStatus(record, 'started')
    // R10 (O2): pending sidecar first — a crash mid-run still leaves a
    // discoverable transcript directory.
    this.queueMetaWrite(record)
    this.safeProgress(record, 'spawned')
    record.runPromise = this.startRun(record, request.message)
    return { agent_id: id, agent_type: role.name, ...(taskName ? { task_name: taskName } : {}), ...(agentPath ? { agent_path: agentPath } : {}), status: record.status }
  }

  private async startRun(record: SubagentRecord, message: string): Promise<void> {
    record.status = 'running'
    record.lastTouched = Date.now()
    record.finalMessage = undefined
    record.error = undefined
    this.safeProgress(record, 'running')
    this.emitStatus(record, 'status')
    await this.invokeHook(record, 'SubagentStart')
    try {
      const result: SubagentRunResult = await Promise.race([
        record.engine.run(message),
        abortToReject(record.abortController.signal),
      ]).catch((err) => {
        // The abort race rejects first; the engine may also resolve with an
        // 'aborted' terminal — both mean the run was interrupted.
        if (record.abortController.signal.aborted) {
          return { reason: 'aborted' as const, summary: '' }
        }
        throw err
      })
      if (result.reason === 'completed') {
        record.status = 'completed'
        record.finalMessage = result.summary
      } else if (result.reason === 'aborted') {
        record.status = 'interrupted'
      } else {
        record.status = 'errored'
        record.error = result.summary || result.reason
      }
    } catch (err) {
      record.status = 'errored'
      record.error = err instanceof Error ? err.message : String(err)
    } finally {
      record.finishedAt = Date.now()
      record.lastTouched = record.finishedAt
      record.currentActivity = undefined
      record.activeTools.clear()
      for (const pending of record.pendingApprovals.values()) pending.settle(false)
      this.safeProgress(record, record.status)
      this.notifyWaiters(record)
      this.notifyTerminal(record)
      this.emitStatus(record, 'completed')
      this.persistState()
      this.queueMetaWrite(record)
      await this.invokeHook(record, 'SubagentStop')
    }
  }

  /** Terminal notification (Codex V1 SubagentNotification): status only —
   * content is collected via wait_agent. Best-effort, never breaks the loop. */
  private notifyTerminal(record: SubagentRecord): void {
    if (!record.subscribed) return
    try {
      this.options.notifyTerminal?.({
        agent_id: record.id,
        ...(this.multiAgentV2 ? { run_id: record.runId } : {}),
        agent_type: record.agentType,
        task_name: record.taskName,
        ...(record.agentPath ? { agent_path: record.agentPath } : {}),
        status: record.status,
      })
    } catch {
      // ignored
    }
  }

  /** Progress notifications are best-effort: a throwing observer must never
   * break the lifecycle state machine. */
  private safeProgress(record: SubagentRecord, phase: string): void {
    try {
      record.execution?.onProgress?.(`[subagent ${record.id}] ${phase}`)
    } catch {
      // ignored
    }
  }

  /**
   * R10 (O1): fold a tool activity into the record (current badge + ring
   * buffer) and mirror a one-line text onto the parent turn's onProgress
   * channel so legacy Agent-tool chat rows show live child activity.
   * Best-effort, same contract as safeProgress.
   */
  private recordActivity(record: SubagentRecord, activity: SubagentActivity): void {
    try {
      if (record.abortController.signal.aborted || record.status !== 'running') return
      activity = { ...activity, run_id: record.runId }
      const key = activity.tool_call_id ?? activity.tool_name
      if (activity.phase === 'start') {
        record.activeTools.set(key, activity)
        record.currentActivity = activity
      } else {
        record.activeTools.delete(key)
        record.currentActivity = [...record.activeTools.values()].at(-1)
        record.activityLog.push(activity)
        if (record.activityLog.length > SUBAGENT_ACTIVITY_BUFFER) record.activityLog.shift()
      }
      const tail =
        activity.phase === 'start'
          ? 'started'
          : `${activity.is_error ? 'failed' : 'done'}${
              activity.duration_ms !== undefined ? ` (${activity.duration_ms}ms)` : ''
            }`
      // Keep child tool inputs and command summaries in the local activity
      // detail. The progress line is also visible to remote subscribers.
      this.safeProgress(record, `tool ${tail}`)
    } catch {
      // ignored
    }
  }

  /**
   * R10 (O2): append the transcript tail at a model-request boundary.
   * A write failure disables further appends for this record (a partial line
   * must never be compounded) but never surfaces into the run.
   */
  private persistTranscript(record: SubagentRecord, messages: LLMMessage[]): void {
    const { transcriptDir, sessionId } = this.options
    if (!transcriptDir || !sessionId || record.writtenCount < 0) return
    try {
      record.writtenCount = appendSubagentMessages(
        transcriptDir,
        sessionId,
        record.id,
        messages,
        record.writtenCount
      )
    } catch (err) {
      console.warn(
        `[subagents] transcript append failed for ${record.id} (persistence disabled for this agent):`,
        err instanceof Error ? err.message : String(err)
      )
      record.writtenCount = -1
    }
  }

  /** Serialize sidecar writes per record (spawn 'pending' → run terminal). */
  private queueMetaWrite(record: SubagentRecord): void {
    if (!this.options.transcriptDir || !this.options.sessionId) return
    const next = (pendingWrites.get(record.id) ?? Promise.resolve())
      .then(() => this.persistMeta(record))
      .catch(() => {})
    pendingWrites.set(record.id, next)
    void next.finally(() => {
      if (pendingWrites.get(record.id) === next) pendingWrites.delete(record.id)
    })
  }

  private async persistMeta(record: SubagentRecord): Promise<void> {
    const { transcriptDir, sessionId } = this.options
    if (!transcriptDir || !sessionId) return
    try {
      await writeSubagentMeta(transcriptDir, sessionId, {
        ...this.trace(record),
        recent_activity: [...record.activityLog],
        agent_id: record.id,
        session_id: sessionId,
        agent_type: record.agentType,
        task_name: record.taskName,
        status: record.status,
        created_at: record.createdAt,
        finished_at: record.finishedAt,
        final_message: record.finalMessage,
        error: record.error,
      })
    } catch (err) {
      console.warn(
        `[subagents] transcript meta write failed for ${record.id}:`,
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  private drainMailbox(id: string): LLMMessage[] | undefined {
    const record = this.records.get(id)
    if (!record || record.mailbox.length === 0) return undefined
    const drained = record.mailbox.splice(0, record.mailbox.length)
    return drained.map((m) => ({
      role: 'user' as const,
      content: `[message from ${m.sender}] ${m.message}`,
    }))
  }

  /**
   * send_message: running/pending agents queue the mail (consumed before the
   * next model request); terminal agents get a follow-up run that continues
   * the same conversation history. Async on purpose: if the target's run was
   * just interrupted (abort fired, status not yet settled), we await the
   * settlement first so the message is never parked in a dying mailbox.
   */
  public async send(
    target: string,
    message: string,
    sender = 'parent',
    execution?: SubagentExecutionContext
  ): Promise<{ delivered: true; target_status: SubagentStatus }> {
    const evicted = this.evicted.get(target)
    let record = this.ensureLoaded(target)
    if (!record) {
      // Codex keeps queue-only mail in the tree mailbox while a recipient is
      // unloaded or cannot currently claim a residency slot.  Persist it so
      // a later lazy reload drains the message before the next model request.
      if (evicted) {
        evicted.mailbox = [...(evicted.mailbox ?? []), { sender, message }]
        this.persistState()
        return { delivered: true, target_status: evicted.status }
      }
      throw new Error(`Agent '${target}' not found`)
    }
    if (record.closing) {
      throw new Error(`Agent '${target}' is closing`)
    }
    if (
      (record.status === 'pending' || record.status === 'running') &&
      record.abortController.signal.aborted
    ) {
      await record.runPromise?.catch(() => {})
      record = this.records.get(target)
      if (!record) {
        throw new Error(`Agent '${target}' not found`)
      }
      if (record.closing) {
        throw new Error(`Agent '${target}' is closing`)
      }
    }
    if (record.status === 'pending' || record.status === 'running') {
      record.mailbox.push({ sender, message })
      this.persistState()
      return { delivered: true, target_status: record.status }
    }
    // Follow-up on a terminal agent (Codex followup_task semantics, v1 flavor).
    if (this.budgetLimit !== undefined && this.budgetUsed >= this.budgetLimit) {
      throw new Error(`Session rollout budget exhausted (limit ${this.budgetLimit})`)
    }
    if (this.multiAgentV2 && this.runningCount() >= this.maxExecuting) {
      throw new Error(`Agent execution limit reached (max ${this.maxExecuting}). Wait for an active agent to finish.`)
    }
    record.abortController = new AbortController()
    record.runId = randomUUID()
    record.desktopRun = sender === 'user' || this.records.get(sender)?.desktopRun === true
    const current = execution ?? record.execution
    const owner = record
    record.engine.setSignal(record.abortController.signal, record.desktopRun
      ? { ...current, approvalStore: undefined, onApprovalRequired: approval => this.requestDesktopApproval(owner, approval) }
      : this.multiAgentV2 && current ? { ...current, approvalStore: record.execution?.approvalStore } : current)
    record.status = 'running'
    record.lastTouched = Date.now()
    record.finishedAt = undefined
    this.safeProgress(record, 'follow-up task')
    record.runPromise = this.startRun(record, `[follow-up task] ${message}`)
    this.queueMetaWrite(record)
    this.persistState()
    return { delivered: true, target_status: record.status }
  }

  /** Wait until any target reaches a terminal status, or timeout. */
  public async wait(targets: string[], timeoutMs?: number): Promise<{ timed_out: boolean; results: SubagentWaitResult[] }> {
    const records: SubagentRecord[] = []
    const persistedResults: SubagentWaitResult[] = []
    for (const target of targets) {
      const resident = this.records.get(target)
      if (resident) {
        records.push(resident)
        continue
      }
      const saved = this.evicted.get(target)
      if (saved) {
        persistedResults.push(snapshotFromPersisted(saved))
        continue
      }
      throw new Error(`Agent '${target}' not found`)
    }
    if (persistedResults.length > 0) {
      return { timed_out: false, results: [...persistedResults, ...records.filter((r) => r.status !== 'running' && r.status !== 'pending').map(snapshotOf)] }
    }
    const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined
    const isTerminal = (r: SubagentRecord) =>
      r.status === 'completed' || r.status === 'errored' || r.status === 'interrupted'
    // One notify closure per wait() call, registered on every target and
    // always removed on exit — timed-out waits must not leak waiters or timers.
    const notifyRef: { resolve?: (value: boolean) => void } = {}
    const notify = () => notifyRef.resolve?.(true)
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    try {
      while (true) {
        const done = records.filter(isTerminal)
        if (done.length > 0) {
          const results = done.map(snapshotOf)
          // A caller can immediately close/recover the session after wait().
          // Do not let an older pending sidecar outlive the reported result.
          await Promise.all(done.map(record => pendingWrites.get(record.id)))
          return { timed_out: false, results }
        }
        const woke = new Promise<boolean>((resolve) => {
          notifyRef.resolve = resolve
          for (const r of records) r.waiters.push(notify)
        })
        let timeoutPromise: Promise<boolean> | undefined
        if (deadline !== undefined) {
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            return { timed_out: true, results: records.filter(isTerminal).map((r) => snapshotOf(r)) }
          }
          timeoutPromise = new Promise<boolean>((resolve) => {
            timeoutTimer = setTimeout(() => resolve(false), remaining)
          })
        }
        const signaled = await (timeoutPromise ? Promise.race([woke, timeoutPromise]) : woke)
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        if (!signaled) {
          return { timed_out: true, results: records.filter(isTerminal).map((r) => snapshotOf(r)) }
        }
      }
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      for (const r of records) {
        r.waiters = r.waiters.filter((w) => w !== notify)
      }
    }
  }

  public async interrupt(target: string): Promise<SubagentWaitResult> {
    const record = this.ensureLoaded(target)
    if (!record) {
      const saved = this.evicted.get(target)
      if (saved) return snapshotFromPersisted(saved)
      throw new Error(`Agent '${target}' not found`)
    }
    if (record.status === 'pending' || record.status === 'running') {
      record.abortController.abort()
      // Await the run's settlement so the returned status is the real
      // terminal state, not a stale 'running' snapshot.
      await record.runPromise?.catch(() => {})
    }
    // Local-handle snapshot: a concurrent close may have removed the record
    // while we awaited — report what happened to the run, not undefined.
    return snapshotOf(record)
  }

  public async close(target: string): Promise<SubagentWaitResult> {
    const record = this.records.get(target)
    if (!record) {
      const saved = this.evicted.get(target)
      if (!saved) throw new Error(`Agent '${target}' not found`)
      this.evicted.delete(target)
      this.unavailable.delete(target)
      const edge = this.graphEdges.find((candidate) => candidate.child_agent_id === target && candidate.status === 'open')
      if (edge) {
        edge.status = 'closed'
        edge.closed_at = Date.now()
      }
      this.persistState()
      await pendingWrites.get(target)
      return snapshotFromPersisted(saved)
    }
    // Guard the send/close race: once closing, no follow-up run may start,
    // so aborting + awaiting the current run is sufficient.
    record.closing = true
    if (record.status === 'pending' || record.status === 'running') {
      record.abortController.abort()
      // The race settles when the abort lands; the engine unwinds in the
      // background from there (query returns at its next checkpoint).
      await record.runPromise?.catch(() => {})
    }
    // Concurrent double-close: the other caller may have deleted the record
    // while we were awaiting — re-check instead of trusting the stale handle.
    if (!this.records.has(target)) {
      throw new Error(`Agent '${target}' not found`)
    }
    const closeSnapshot = snapshotOf(record)
    this.records.delete(target)
    const edge = this.graphEdges.find((candidate) => candidate.child_agent_id === target && candidate.status === 'open')
    if (edge) {
      edge.status = 'closed'
      edge.closed_at = Date.now()
    }
    this.persistState()
    this.safeProgress(record, 'closed')
    await pendingWrites.get(target)
    return closeSnapshot
  }

  public async closeAll(): Promise<void> {
    for (const id of [...this.records.keys()]) {
      await this.close(id).catch(() => {})
    }
    for (const id of [...this.evicted.keys()]) {
      await this.close(id).catch(() => {})
    }
  }

  private runningCount(): number {
    return [...this.records.values()].filter((record) => record.status === 'pending' || record.status === 'running').length
  }

  /** V2 residency evicts the least recently touched terminal child first. */
  private evictForResidency(): void {
    while (this.records.size >= this.residencyLimit) {
      const evictable = [...this.records.values()]
        .filter((record) => record.status === 'completed' || record.status === 'errored' || record.status === 'interrupted')
        .sort((a, b) => a.lastTouched - b.lastTouched)[0]
      if (!evictable) break
      const saved = this.persistedRecordOf(evictable)
      this.evicted.set(evictable.id, saved)
      if (this.stateStore) {
        evictable.transcriptPath = this.stateStore.saveTranscript(evictable.id, {
          agent_id: evictable.id,
          status: evictable.status,
          messages: evictable.engine.getConversationHistory(),
        })
      }
      this.records.delete(evictable.id)
    }
    this.persistState()
  }

  private persistedRecordOf(record: SubagentRecord): PersistedSubagentRecord {
    // Remember inherited account routes too. A follow-up after switching
    // the active model must not silently re-send a transcript to another host.
    const config = this.options.providerConfig
    const inherited = record.model ? undefined : config?.providers?.find(p =>
      p.id === config.activeProviderId && p.enabled &&
      p.models?.some(m => m.id === (config.activeModelId ?? config.model) && m.enabled),
    )
    const model = record.model ?? (inherited ? config?.activeModelId ?? config?.model : undefined)
    return {
      run_id: record.runId,
      subscribed: record.subscribed,
      provider_id: record.providerId ?? inherited?.id,
      recent_activity: [...record.activityLog],
      agent_id: record.id,
      agent_type: record.agentType,
      task_name: record.taskName,
      ...(record.agentPath ? { agent_path: record.agentPath } : {}),
      status: record.status,
      final_message: record.finalMessage,
      error: record.error,
      ...(model ? { model } : {}),
      ...(record.reasoningEffort ? { reasoning_effort: record.reasoningEffort } : {}),
      ...(record.serviceTier ? { service_tier: record.serviceTier } : {}),
      ...(record.mailbox.length ? { mailbox: [...record.mailbox] } : {}),
      created_at: record.createdAt,
      finished_at: record.finishedAt,
      messages: record.engine.getConversationHistory(),
    }
  }

  /** Rehydrate only on execution or host recovery. UI inspection is observational. */
  private ensureLoaded(target: string): SubagentRecord | undefined {
    const resident = this.records.get(target)
    if (resident) return resident
    const saved = this.evicted.get(target)
    if (!saved) return undefined
    const role = resolveRole(this.options.roles, saved.agent_type)
    // Older inherited transcripts have no recorded recipient. They cannot
    // be assumed to have been sent to the newly selected ChatGPT account.
    if (!role || (!saved.provider_id && this.options.providerConfig?.activeProviderId === 'codex')) {
      this.unavailable.add(target)
      return undefined
    }
    let resolved: ReturnType<SubagentManager['resolveProvider']>
    try {
      resolved = this.resolveProvider({ model: saved.model, providerId: saved.provider_id, reasoningEffort: saved.reasoning_effort }, role)
    } catch {
      this.unavailable.add(target)
      return undefined
    }
    if (!resolved) {
      this.unavailable.add(target)
      return undefined
    }
    if (this.records.size >= this.residencyLimit) this.evictForResidency()
    if (this.records.size >= this.residencyLimit) return undefined
    const abortController = new AbortController()
    const rootContext = this.options.getExecutionContext?.()
    const execution = this.multiAgentV2 && rootContext
      ? { ...rootContext, approvalStore: new ApprovalStore() }
      : rootContext
    const { transcriptDir, sessionId } = this.options
    const written = transcriptDir && sessionId ? readSubagentTranscript(transcriptDir, sessionId, saved.agent_id) : []
    const record: SubagentRecord = {
      id: saved.agent_id,
      runId: saved.run_id ?? randomUUID(),
      subscribed: saved.subscribed ?? true,
      providerId: resolved.providerId,
      activeTools: new Map(),
      pendingApprovals: new Map(),
      taskName: saved.task_name,
      agentPath: saved.agent_path,
      agentType: saved.agent_type,
      status: saved.status,
      finalMessage: saved.final_message,
      error: saved.error,
      createdAt: saved.created_at,
      finishedAt: saved.finished_at,
      abortController,
      execution,
      mailbox: saved.mailbox ? [...saved.mailbox] : [],
      waiters: [],
      lastTouched: Date.now(),
      parentAgentId: this.graphEdges.find((edge) => edge.child_agent_id === saved.agent_id)?.parent_agent_id,
      transcriptPath: this.stateStore?.transcriptPath(saved.agent_id),
      model: saved.model ?? role.model,
      reasoningEffort: saved.reasoning_effort ?? role.reasoningEffort,
      serviceTier: saved.service_tier ?? this.options.serviceTier,
      activityLog: saved.recent_activity?.slice(-SUBAGENT_ACTIVITY_BUFFER) ?? [],
      writtenCount: written.length,
      engine: new SubagentEngine({
        role,
        workspaceRoot: this.options.workspaceRoot,
        provider: resolved.provider,
        parentToolRegistry: this.options.toolRegistry,
        permissionMode: execution?.permissionMode,
        permissionEngine: execution?.permissionEngine,
        sandboxGuard: execution?.sandboxGuard,
        approvalStore: execution?.approvalStore,
        onApprovalRequired: execution?.onApprovalRequired,
        promptCacheKey: this.options.promptCacheKey,
        restoredMessages: saved.messages,
        agentId: saved.agent_id,
        agentPath: saved.agent_path,
        allowSubagentTools: this.multiAgentV2,
        reasoningEffort: saved.reasoning_effort ?? role.reasoningEffort,
        serviceTier: saved.service_tier ?? this.options.serviceTier,
        getPendingInput: () => this.drainMailbox(saved.agent_id),
        onUsage: usage => this.consumeUsage(record.id, usage),
        onActivity: activity => this.recordActivity(record, activity),
        onMessagesUpdated: messages => this.persistTranscript(record, messages),
        inheritedInstructions: this.options.getInheritedInstructions?.() || undefined,
      }),
    }
    this.evicted.delete(target)
    this.unavailable.delete(target)
    this.records.set(target, record)
    return record
  }

  private consumeUsage(agentId: string, usage: LLMUsage): void {
    const nonCachedInput = Math.max(0, (usage.promptTokens ?? 0) - (usage.cacheReadTokens ?? 0))
    this.budgetUsed +=
      Math.max(0, usage.completionTokens ?? 0) * this.samplingTokenWeight +
      nonCachedInput * this.prefillTokenWeight
    this.persistState()
    if (this.budgetLimit !== undefined && this.budgetUsed >= this.budgetLimit) {
      const record = this.records.get(agentId)
      if (record && (record.status === 'pending' || record.status === 'running')) {
        record.error = `Session rollout budget exhausted (limit ${this.budgetLimit})`
        record.abortController.abort()
      }
    }
  }

  private emitStatus(record: SubagentRecord, kind: SubagentStatusNotification['kind']): void {
    try {
      this.options.notifyStatus?.({
        kind,
        agent_id: record.id,
        agent_type: record.agentType,
        task_name: record.taskName,
        ...(record.agentPath ? { agent_path: record.agentPath } : {}),
        status: record.status,
        timestamp: Date.now(),
      })
    } catch {}
  }

  private async invokeHook(record: SubagentRecord, eventName: SubagentHookEvent['hook_event_name']): Promise<void> {
    try {
      await this.options.runHook?.({
        hook_event_name: eventName,
        agent_id: record.id,
        agent_type: record.agentType,
        task_name: record.taskName,
        ...(record.agentPath ? { agent_path: record.agentPath } : {}),
        status: record.status,
        transcript_path: record.transcriptPath,
        service_tier: this.options.serviceTier,
      })
    } catch {}
  }

  private notifyWaiters(record: SubagentRecord): void {
    const waiters = record.waiters.splice(0, record.waiters.length)
    for (const w of waiters) w()
  }
}

/** Result projection shared by wait/interrupt/close (local record handles). */
function snapshotOf(record: SubagentRecord): SubagentWaitResult {
  return {
    agent_id: record.id,
    agent_type: record.agentType,
    task_name: record.taskName,
    ...(record.agentPath ? { agent_path: record.agentPath } : {}),
    status: record.status,
    final_message: record.finalMessage,
    error: record.error,
  }
}

function snapshotFromPersisted(saved: PersistedSubagentRecord): SubagentWaitResult {
  return {
    agent_id: saved.agent_id,
    agent_type: saved.agent_type,
    task_name: saved.task_name,
    ...(saved.agent_path ? { agent_path: saved.agent_path } : {}),
    status: saved.status,
    final_message: saved.final_message,
    error: saved.error,
  }
}

function abortToReject(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new AbortError())
    signal.addEventListener('abort', () => reject(new AbortError()), { once: true })
  })
}

function validateTaskName(taskName: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(taskName)) {
    throw new Error('task_name must contain only letters, digits, underscores, or hyphens')
  }
}

function joinAgentPath(parent: string, taskName: string): string {
  const base = parent.startsWith('/') ? parent.replace(/\/+$/, '') : `/${parent.replace(/^\/+|\/+$/g, '')}`
  return `${base || '/root'}/${taskName}`
}

export interface ResolvedForkMode {
  fullHistory: boolean
}

export function resolveForkMode(request: Pick<SubagentSpawnRequest, 'forkContext' | 'forkTurns'>): ResolvedForkMode {
  if (request.forkContext !== undefined && request.forkTurns !== undefined) {
    throw new Error('fork_context is not supported in MultiAgentV2; use fork_turns instead')
  }
  if (request.forkTurns !== undefined) {
    const value = request.forkTurns.trim().toLowerCase()
    if (value === 'none') return { fullHistory: false }
    if (value === 'all' || value === '') return { fullHistory: true }
    // Codex V2 accepts a positive turn count for compatibility, but resolves
    // it to FullHistory; the count is not a truncation request.
    if (/^[1-9]\d*$/.test(value)) return { fullHistory: true }
    throw new Error('fork_turns must be `none`, `all`, or a positive integer string')
  }
  return { fullHistory: request.forkContext === true }
}

class AbortError extends Error {
  constructor() {
    super('aborted')
    this.name = 'AbortError'
  }
}

/** List selectable model ids from a ProviderConfig (multi-provider or legacy);
 * disabled models (enabled === false) are not selectable — Codex rejects
 * spawns on models the catalog marks unavailable instead of silently
 * substituting another model. */
export function listAvailableModels(config: ProviderConfig): string[] {
  const ids: string[] = []
  if (config.providers && config.providers.length > 0) {
    for (const p of config.providers) {
      if (p.enabled === false) continue
      for (const m of p.models ?? []) {
        if (m.enabled === false) continue
        ids.push(m.id)
      }
    }
  }
  if (config.model && !ids.includes(config.model)) ids.push(config.model)
  return ids
}
