import { createHash } from 'node:crypto'
import type {
  AcceptedTurn,
  HostAllowedMcpTool,
  HostCatsPermissionMode,
  HostEventEnvelope,
  HostLLMMessage,
  HostTurnSubmission,
} from '../../shared/agentHostProtocol'
import { formatPersonDetail } from '../../shared/clientErrorRedaction'
import { CATS_FULL_ACCESS_RUNTIME_MODE } from '../../shared/permissionModes'
import { findActiveModelAndProvider } from '../../shared/models'
import { deriveProviderType } from '../../shared/providerType'
import type { AgentEvent, ProviderConfig, ReasoningEffort } from '../../shared/types'
import { toMcpToolName } from '../agent/mcp/register'
import {
  CatsApprovalBridge,
  buildArgsPreview,
  computeArgsHash,
} from './CatsApprovalBridge'
import {
  sanitizeApprovalActsForReference,
  sanitizeApprovalReferenceString,
  sanitizeApprovalRequestedMode,
} from './CatsApprovalStore'
import { CATS_ITEMS_TOOL_NAMES } from './CatsCollabTools'

export interface AgentHostLike {
  ensureStarted(): Promise<void>
  call<T = unknown>(method: string, params?: unknown): Promise<T>
  subscribeEvents(observer: (batch: HostEventEnvelope[]) => void): () => void
}

export interface CatsAgentHostRunnerOptions {
  agentHost: AgentHostLike
  approvalBridge: CatsApprovalBridge
  getProviderConfig: () => Promise<ProviderConfig>
}

/** P0D WP4: Cats 可接受的请求档位（旧 3 档 + 五档选择）。 */
export type CatsAgentPermissionModeInput =
  | HostCatsPermissionMode
  | 'own'
  | 'ask'
  | 'accept-edits'
  | 'auto'
  | 'full-access'

/**
 * P0D WP4: 请求体透传给 AgentHost 的引用扩展。
 * - `actsFor` 仅作引用：host 必须用本地 `bot_conversation_acts_for` 复核，绝不可信客户端值；
 * - `sessionIdRef` 仅作引用：权威会话标识仍是 submission.sessionId（由 catId/generation/scope 派生）。
 */
export interface CatsHostTurnSubmission extends HostTurnSubmission {
  actsFor?: string
  sessionIdRef?: string
}

export interface CatAgentRunRequest {
  runId: string
  catId: string
  generation: number
  catName?: string
  soulPrompt?: string
  capabilitySummary?: string
  workspacePath?: string | null
  permissionMode: CatsAgentPermissionModeInput
  /** P0D WP4: 请求体透传的 actsFor 引用（untrusted reference；仅审计/转发参考，绝不参与授权或升档）。 */
  actsFor?: unknown
  /** snake_case 兼容别名。 */
  acts_for?: unknown
  /** P0D WP4: 请求体透传的 sessionId 引用（untrusted reference；不得覆盖 runner 派生的权威 sessionId）。 */
  sessionId?: unknown
  /** snake_case 兼容别名。 */
  session_id?: unknown
  allowedTools?: string[]
  /** T5: structured MCP grants intersected by sidecar (Host ∩ Cat ∩ Workspace), frozen per run. */
  allowedMcpTools?: HostAllowedMcpTool[]
  /** T5: normalized skill name allowlist. */
  allowedSkills?: string[]
  history: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>
  prompt?: string
  provider?: string | null
  model?: string | null
  effort?: ReasoningEffort | string | null
  /** AgentHost transcript scope: private | connector | group:<id> | mail | auto:<id>. */
  sessionScope?: string
}

const SESSION_SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

/**
 * Scope ids that are not already URI-safe ASCII are mapped to a stable opaque
 * suffix instead of silently collapsing them into `private`. The same byte
 * level rule lives in sidecar `_normalize_session_scope` so TS/Python produce
 * identical `group:h_<16 hex>` / `auto:h_<16 hex>` scope tokens.
 * Path separators, traversal dots, control chars and shell meta chars remain
 * fail-closed (`private`).
 */
function isHashableSessionScopeId(id: string): boolean {
  if (!id) return false
  if (id.includes('/') || id.includes('\\') || id.includes('..') || id.includes(';')) return false
  for (let i = 0; i < id.length; i += 1) {
    const code = id.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

export function hashSessionScopeId(id: string): string {
  return createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Normalize a Cat run session scope fail-safe.
 * Known scopes `private`, `mail` and `connector` are kept; `group:<id>` / `auto:<id>` keep
 * safe ASCII ids unchanged, and map other legal ids (non-ASCII, spaces,
 * over-long) to a stable `h_<sha256[:16]>` suffix. Missing, malformed,
 * traversal, NUL/control or unknown scopes (including `connector:<x>`) fall back to `private`.
 */
export function normalizeSessionScope(scope?: unknown): string {
  if (typeof scope !== 'string') return 'private'
  const raw = scope.trim()
  if (!raw) return 'private'
  if (raw === 'private' || raw === 'mail' || raw === 'connector') return raw
  const colon = raw.indexOf(':')
  if (colon <= 0 || colon === raw.length - 1) return 'private'
  const kind = raw.slice(0, colon)
  const id = raw.slice(colon + 1)
  if (kind !== 'group' && kind !== 'auto') return 'private'
  if (SESSION_SCOPE_ID_RE.test(id)) return raw
  if (!isHashableSessionScopeId(id)) return 'private'
  return `${kind}:h_${hashSessionScopeId(id)}`
}

/**
 * Build the AgentHost sessionId for a Cat run.
 * `private` keeps the legacy `cats:<catId>:<generation>` id so existing private
 * chats remain compatible; every non-private scope gets its own suffix.
 */
export function buildCatAgentHostSessionId(
  catId: string,
  generation: number,
  scope?: string
): string {
  const base = `cats:${catId}:${generation}`
  const normalized = normalizeSessionScope(scope)
  return normalized === 'private' ? base : `${base}:${normalized}`
}

export type CatAgentRunEvent =
  | { type: 'delta'; delta: string }
  | { type: 'thinking'; delta: string }
  | {
      type: 'tool_step'
      step: {
        id: string
        name: string
        status: 'running' | 'completed' | 'error'
        args?: Record<string, unknown>
        output?: string
        error?: string
      }
    }
  | {
      type: 'usage'
      usage: {
        input: number
        output: number
        cacheRead: number
        cacheWrite: number
      }
    }

export interface CatAgentRunResult {
  status: 'completed' | 'cancelled' | 'failed'
  text: string
  error?: string
}

interface ActiveRun {
  runId: string
  sessionId: string
  hostRunId?: string
  cancelled: boolean
  settled: boolean
  cancel: (reason?: string) => void
}

const VALID_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'max'])

const WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Read',
  'LS',
  'Glob',
  'Grep',
  'Write',
  'Edit',
  'read_file',
  'view_file',
  'cat',
  'list_dir',
  'list_directory',
  'ls',
  'dir',
  'search_files',
  'grep_search',
  'grep',
  'find_by_name',
  'glob',
  'git_status',
  'write_file',
  'write_to_file',
  'create_file',
  'edit_file',
  'replace_file_content',
  'str_replace',
  'delete_file',
  'remove_file',
])

function isValidEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && VALID_EFFORTS.has(value)
}

export type CatsPermissionModeResolutionReason =
  | 'legacy_mode'
  | 'own_config_default'
  | 'mapped'
  | 'cats_full_access_runtime_downgrade'
  | 'unsupported_mode_fail_closed'

export interface CatsPermissionModeResolution {
  /** 原始请求档位（合法短 token 时保留，供审批审计 requested_mode；非法/非字符串为 null）。 */
  requested: string | null
  /** 生效 Cats 权限档（只会是 read_only / controlled / workspace_write）。 */
  effective: HostCatsPermissionMode
  /** 是否发生运行期降级（仅 Cats full-access → workspace_write）。 */
  downgraded: boolean
  reason: CatsPermissionModeResolutionReason
}

/**
 * P0D WP4 / §3.1：五档 → HostCatsPermissionMode 映射。
 * - 旧 3 档（read_only/controlled/workspace_write）原样透传；
 * - own → controlled（runner 无 catMeta 时取配置默认值 controlled）；
 * - ask / accept-edits → controlled（accept-edits 的编辑自动批准由上层策略实现，工具白名单不变）；
 * - auto → workspace_write；
 * - full-access → workspace_write（CATS_FULL_ACCESS_RUNTIME_MODE：运行期降级，绝不 yolo；Shell/越界写仍拒）；
 * - 未知 / 不支持 / 非字符串 / 原型名 → controlled（fail-closed）。
 */
export function resolveCatsPermissionMode(mode: unknown): CatsPermissionModeResolution {
  const requested = sanitizeApprovalRequestedMode(mode) ?? null
  if (mode === 'read_only' || mode === 'controlled' || mode === 'workspace_write') {
    return { requested, effective: mode, downgraded: false, reason: 'legacy_mode' }
  }
  if (mode === 'own') {
    return { requested, effective: 'controlled', downgraded: false, reason: 'own_config_default' }
  }
  if (mode === 'ask' || mode === 'accept-edits') {
    return { requested, effective: 'controlled', downgraded: false, reason: 'mapped' }
  }
  if (mode === 'auto') {
    return { requested, effective: 'workspace_write', downgraded: false, reason: 'mapped' }
  }
  if (mode === 'full-access') {
    return {
      requested,
      effective: CATS_FULL_ACCESS_RUNTIME_MODE,
      downgraded: true,
      reason: 'cats_full_access_runtime_downgrade',
    }
  }
  return { requested, effective: 'controlled', downgraded: false, reason: 'unsupported_mode_fail_closed' }
}

export function normalizePermissionMode(mode: unknown): HostCatsPermissionMode {
  return resolveCatsPermissionMode(mode).effective
}

/**
 * Wave 5A (B-PERM-CORE): explicit read/write classification for the 14 Items
 * tools (imported from CatsCollabTools so the allowlist cannot drift).
 * Read-only whitelist: items_list / items_show. All other items_* tools mutate
 * state and are denied in Cats read_only mode by PermissionEngine.
 */
export const CATS_ITEMS_READ_ONLY_TOOL_NAMES: readonly string[] = Object.freeze([
  'items_list',
  'items_show',
])
export const CATS_ITEMS_WRITE_TOOL_NAMES: readonly string[] = Object.freeze(
  CATS_ITEMS_TOOL_NAMES.filter(
    (name) => !(CATS_ITEMS_READ_ONLY_TOOL_NAMES as readonly string[]).includes(name)
  )
)
/** Cats read-only whitelist (used by read_only permission decisions). */
export const CATS_READ_ONLY_TOOL_NAMES: readonly string[] = Object.freeze([
  'list_cat_mail',
  'list_my_handoff_items',
  'todo_get',
  'list_automations',
  ...CATS_ITEMS_READ_ONLY_TOOL_NAMES,
])
/** Shell/command tools that must never appear in any Cats tool allowlist. */
export const CATS_SHELL_TOOL_NAMES: readonly string[] = Object.freeze([
  'Bash',
  'bash',
  'shell',
  'powershell',
  'PowerShell',
  'exec',
  'sh',
  'run_command',
])

export const CATS_BASE_TOOL_ALLOWLIST: readonly string[] = [
  'AskUserQuestion',
  'ask_cat',
  'handoff_cat',
  'reply_cat',
  'list_cat_mail',
  'list_my_handoff_items',
  'complete_handoff_item',
  'cat_todo_write',
  'todo_get',
  'send_feishu_message',
  'send_qq_email',
  'create_automation',
  'list_automations',
  'toggle_automation',
  // B-ITEMS-UI / P2-D: 14 canonical Orca Items tools (items_list .. items_reopen).
  ...CATS_ITEMS_TOOL_NAMES,
]

const CATS_BASE_TOOL_SET: ReadonlySet<string> = new Set(CATS_BASE_TOOL_ALLOWLIST)
const MCP_GRANT_PART_RE = /^[A-Za-z0-9_.-]{1,128}$/
const MCP_ALLOWED_TOOL_NAME_RE = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/
const MAX_POLICY_LIST_ITEMS = 256
const SKILL_NAME_MAX_CHARS = 128
// C0/C1 control chars (including NUL and DEL) are rejected everywhere in policy names.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * T5: strictly normalize structured MCP grants (camelCase or snake_case readOnly).
 * Invalid entries are dropped fail-closed; duplicates merge by `(server, tool)` and
 * any readOnly disagreement collapses to `readOnly: false`.
 */
export function normalizeCatsAllowedMcpTools(raw: unknown): HostAllowedMcpTool[] {
  if (!Array.isArray(raw)) return []
  const out: HostAllowedMcpTool[] = []
  const indexByKey = new Map<string, number>()
  for (const item of raw.slice(0, MAX_POLICY_LIST_ITEMS)) {
    if (!isPlainObject(item)) continue
    const server = item.server
    const tool = item.tool
    if (typeof server !== 'string' || !MCP_GRANT_PART_RE.test(server)) continue
    if (typeof tool !== 'string' || !MCP_GRANT_PART_RE.test(tool)) continue
    const readOnlyRaw = item.readOnly !== undefined ? item.readOnly : item.read_only
    // Non-boolean values (including strings/numbers) are treated as false, never truthy.
    const readOnly = readOnlyRaw === true
    const key = `${server}\u0000${tool}`
    const existingIndex = indexByKey.get(key)
    if (existingIndex === undefined) {
      indexByKey.set(key, out.length)
      out.push({ server, tool, readOnly })
    } else {
      const existing = out[existingIndex]
      if (existing.readOnly !== readOnly) existing.readOnly = false
    }
  }
  return out
}

/**
 * T5: strictly normalize skill names. Non-strings, empty/whitespace-only names,
 * over-long names, control characters and duplicates are dropped fail-closed.
 */
export function normalizeCatsAllowedSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw.slice(0, MAX_POLICY_LIST_ITEMS)) {
    if (typeof item !== 'string') continue
    if (item.length === 0 || item.length > SKILL_NAME_MAX_CHARS) continue
    if (item.trim().length === 0) continue
    if (CONTROL_CHAR_RE.test(item)) continue
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export function deriveCatsToolAllowlist(
  permissionMode: HostCatsPermissionMode,
  hasWorkspace: boolean,
  extraAllowedTools?: string[]
): string[] {
  const allow = new Set<string>(CATS_BASE_TOOL_ALLOWLIST)
  if (hasWorkspace) {
    allow.add('Read')
    allow.add('LS')
    allow.add('Glob')
    allow.add('Grep')
    if (permissionMode === 'controlled' || permissionMode === 'workspace_write') {
      allow.add('Write')
      allow.add('Edit')
      allow.add('MultiEdit')
      allow.add('NotebookEdit')
    }
  }
  if (Array.isArray(extraAllowedTools)) {
    for (const raw of extraAllowedTools) {
      if (typeof raw !== 'string') continue
      const toolName = raw.trim()
      if (!toolName || toolName.length > 128) continue
      if (CONTROL_CHAR_RE.test(toolName)) continue
      // T5: legacy extraAllowedTools can only re-state a base Cats tool or add a
      // canonically-shaped MCP tool name. Anything else (Bash/shell/Write/unknown)
      // is rejected fail-closed so the sidecar payload cannot widen builtin grants.
      const isBaseTool = CATS_BASE_TOOL_SET.has(toolName)
      const isMcpTool = MCP_ALLOWED_TOOL_NAME_RE.test(toolName)
      if (!isBaseTool && !isMcpTool) continue
      if (!hasWorkspace && WORKSPACE_TOOL_NAMES.has(toolName)) continue
      allow.add(toolName)
    }
  }
  return [...allow]
}

/**
 * T5: resolve structured MCP grants to canonical `mcp__<server>__<tool>` names.
 * If two different `(server, tool)` pairs sanitize to the same name, the ambiguous
 * name is NOT added and all colliding grants are dropped fail-closed, so the
 * host-facing allowlist and structured grant list never disagree.
 */
export function resolveCatsAllowedMcpToolNames(
  allowedMcpTools: HostAllowedMcpTool[]
): { names: string[]; grants: HostAllowedMcpTool[] } {
  const pairsByName = new Map<string, Set<string>>()
  for (const grant of allowedMcpTools) {
    const mapped = toMcpToolName(grant.server, grant.tool)
    let pairs = pairsByName.get(mapped)
    if (!pairs) {
      pairs = new Set<string>()
      pairsByName.set(mapped, pairs)
    }
    pairs.add(`${grant.server}\u0000${grant.tool}`)
  }
  const ambiguousNames = new Set<string>()
  for (const [mapped, pairs] of pairsByName) {
    if (pairs.size > 1) ambiguousNames.add(mapped)
  }
  if (ambiguousNames.size === 0) {
    return { names: [...pairsByName.keys()], grants: allowedMcpTools }
  }
  const keptGrants = allowedMcpTools.filter(grant => !ambiguousNames.has(toMcpToolName(grant.server, grant.tool)))
  const names = [...pairsByName.keys()].filter(name => !ambiguousNames.has(name))
  return { names, grants: keptGrants }
}

function resolveTurnProviderConfig(
  baseConfig: ProviderConfig,
  provider?: string | null,
  model?: string | null,
  effort?: ReasoningEffort | string | null
): ProviderConfig {
  const next: ProviderConfig = { ...baseConfig }
  const targetModel = typeof model === 'string' && model.trim() ? model.trim() : undefined
  const targetProvider = typeof provider === 'string' && provider.trim() ? provider.trim() : undefined
  if ((targetModel || targetProvider) && Array.isArray(baseConfig.providers)) {
    const active = findActiveModelAndProvider(baseConfig.providers, targetModel, targetProvider)
    if (active) {
      next.activeProviderId = active.provider.id
      next.activeModelId = active.model.id
      next.model = active.model.id
      next.baseURL = active.provider.baseURL
      next.apiKey = active.provider.apiKey
      next.providerType = deriveProviderType(active.provider)
    }
  }
  if (isValidEffort(effort)) {
    next.reasoningEffort = effort
  }
  return next
}

function splitPromptAndHistory(req: CatAgentRunRequest): {
  prompt: string
  initialMessages: HostLLMMessage[]
} {
  const filtered = (req.history ?? []).filter(
    m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
  )
  if (typeof req.prompt === 'string') {
    return {
      prompt: req.prompt,
      initialMessages: filtered.map(m => ({ role: m.role, content: m.content })),
    }
  }
  if (filtered.length > 0 && filtered[filtered.length - 1].role === 'user') {
    const last = filtered[filtered.length - 1]
    return {
      prompt: last.content,
      initialMessages: filtered.slice(0, -1).map(m => ({ role: m.role, content: m.content })),
    }
  }
  return {
    prompt: '',
    initialMessages: filtered.map(m => ({ role: m.role, content: m.content })),
  }
}

function isAgentHostCrashMessage(message: string | undefined): boolean {
  if (!message) return false
  return /Agent Host exited|Agent Host unavailable/i.test(message)
}

export class CatsAgentHostRunner {
  private readonly agentHost: AgentHostLike
  private readonly approvalBridge: CatsApprovalBridge
  private readonly getProviderConfig: () => Promise<ProviderConfig>
  private readonly activeRuns = new Map<string, ActiveRun>()

  constructor(options: CatsAgentHostRunnerOptions) {
    this.agentHost = options.agentHost
    this.approvalBridge = options.approvalBridge
    this.getProviderConfig = options.getProviderConfig
  }

  async startRun(
    req: CatAgentRunRequest,
    onEvent: (ev: CatAgentRunEvent) => void
  ): Promise<CatAgentRunResult> {
    const sessionId = buildCatAgentHostSessionId(req.catId, req.generation, req.sessionScope)
    const workspacePath = typeof req.workspacePath === 'string' ? req.workspacePath.trim() : ''
    const hasWorkspace = workspacePath.length > 0
    const permissionResolution = resolveCatsPermissionMode(req.permissionMode)
    const permissionMode = permissionResolution.effective
    const requestedModeRef = permissionResolution.requested ?? undefined
    // P0D WP4: 请求体透传的引用只做形状校验，绝不参与授权/升档；非法值直接丢弃（fail-closed）。
    const rawActsFor = req.actsFor !== undefined ? req.actsFor : req.acts_for
    const actsForRef = sanitizeApprovalActsForReference(rawActsFor)
    const rawSessionIdRef = req.sessionId !== undefined ? req.sessionId : req.session_id
    const sessionIdRef = sanitizeApprovalReferenceString(rawSessionIdRef)
    const { prompt, initialMessages } = splitPromptAndHistory(req)
    const normalizedMcpTools = normalizeCatsAllowedMcpTools(req.allowedMcpTools)
    const resolvedMcp = resolveCatsAllowedMcpToolNames(normalizedMcpTools)
    const normalizedSkills = normalizeCatsAllowedSkills(req.allowedSkills)
    const toolAllowlist = deriveCatsToolAllowlist(permissionMode, hasWorkspace, req.allowedTools)
    for (const mcpName of resolvedMcp.names) {
      if (!toolAllowlist.includes(mcpName)) toolAllowlist.push(mcpName)
    }
    // G4/T5: deferred MCP tools are only reachable through tool_search, so expose
    // it only when at least one authorized MCP name survived normalization/collision.
    if (resolvedMcp.names.length > 0 && !toolAllowlist.includes('tool_search')) {
      toolAllowlist.push('tool_search')
    }
    // G4/T5: Skill tool is visible only when the run actually has an allowed skill;
    // empty/absent allowedSkills must not expose it.
    if (normalizedSkills.length > 0 && !toolAllowlist.includes('Skill')) {
      toolAllowlist.push('Skill')
    }
    const baseConfig = await this.getProviderConfig()
    const providerConfig = resolveTurnProviderConfig(
      baseConfig,
      req.provider,
      req.model,
      req.effort
    )

    const submission: CatsHostTurnSubmission = {
      sessionId,
      executionScopeId: req.catId,
      // P0D WP4: reference-only passthrough; host re-verifies actsFor locally and keeps
      // `sessionId` authoritative even if the request body carries a forged hint.
      ...(actsForRef !== undefined ? { actsFor: actsForRef } : {}),
      ...(sessionIdRef !== undefined ? { sessionIdRef } : {}),
      executionRunId: req.runId,
      prompt,
      sessionPersistence: 'external',
      sessionIndexing: 'disabled',
      workspaceContext: hasWorkspace ? 'bound' : 'none',
      workspace: hasWorkspace ? workspacePath : '',
      systemPromptProfile: {
        kind: 'cats',
        ...(req.catName ? { catName: req.catName } : {}),
        ...(req.soulPrompt ? { soulPrompt: req.soulPrompt } : {}),
        ...(req.capabilitySummary ? { capabilitySummary: req.capabilitySummary } : {}),
      },
      catsPermissionMode: permissionMode,
      toolAllowlist,
      // Always send both arrays (even empty) so the host can distinguish
      // "not configured" from "explicitly empty" for Cats runs.
      allowedMcpTools: resolvedMcp.grants,
      allowedSkills: normalizedSkills,
      initialMessages,
      providerConfig,
      ...(isValidEffort(req.effort) ? { reasoningEffort: req.effort } : {}),
    }

    let accumulatedText = ''
    let finalSnapshotText: string | undefined
    let lastError: string | undefined
    let settled = false
    let unsubscribe: (() => void) | null = null
    const bufferedEnvelopes: HostEventEnvelope[] = []

    const activeRun: ActiveRun = {
      runId: req.runId,
      sessionId,
      cancelled: false,
      settled: false,
      cancel: () => {
        activeRun.cancelled = true
      },
    }
    this.activeRuns.set(req.runId, activeRun)

    return new Promise<CatAgentRunResult>(resolve => {
      const finish = (result: CatAgentRunResult): void => {
        if (settled) return
        settled = true
        activeRun.settled = true
        if (this.activeRuns.get(req.runId) === activeRun) {
          this.activeRuns.delete(req.runId)
        }
        try {
          unsubscribe?.()
        } catch {
          // best effort
        }
        unsubscribe = null
        if (result.status !== 'completed') {
          this.approvalBridge.cancelRunApprovals(req.runId)
        }
        resolve(result)
      }

      const handleApprovalRequired = async (
        request: Extract<AgentEvent, { type: 'approval_required' }>['request']
      ): Promise<void> => {
        const args = request.arguments ?? {}
        const decision = await this.approvalBridge.requestApproval({
          run_id: req.runId,
          cat_id: req.catId,
          tool_call_id: request.toolCallId || request.id,
          tool_name: request.toolName,
          normalized_args_hash: computeArgsHash(args),
          workspace_path: workspacePath,
          permission_mode: permissionMode,
          args_preview: buildArgsPreview(request.toolName, args),
          tool_args: args,
          // P0D WP4: 审计字段——权威 host sessionId / acts_for 引用 / 原始请求档位。
          session_id: sessionId,
          ...(actsForRef !== undefined ? { acts_for: actsForRef } : {}),
          ...(requestedModeRef !== undefined ? { requested_mode: requestedModeRef } : {}),
        })
        if (settled) return
        try {
          await this.agentHost.call('approval', {
            sessionId,
            ...(activeRun.hostRunId ? { expectedRunId: activeRun.hostRunId } : {}),
            requestId: request.id,
            verdict: {
              approved: decision.status === 'approved',
              ...(decision.status !== 'approved' ? { reason: `approval_${decision.status}` } : {}),
              ...(decision.updated_input ? { updatedInput: decision.updated_input } : {}),
            },
          })
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          if (decision.status === 'approved') {
            // P0D WP4: approved 结论回投失败——发 answered_undelivered 观测事件，
            // 不 consume、不改状态；AgentHost 未收到 verdict，工具不会执行。
            this.approvalBridge.reportApprovalDeliveryFailure(decision.approval_id, { error })
          }
          if (isAgentHostCrashMessage(msg)) {
            finish({ status: 'failed', text: accumulatedText, error: 'agent_host_crashed' })
          }
          return
        }
        if (decision.status === 'approved') {
          // approved 结论已成功投递给 AgentHost：用既有 verifyAndConsume 落盘 consumed_at
          // （已答→已投递）；失败不影响本轮，记录保持 approved 由超时/重启收敛。
          this.approvalBridge.verifyAndConsume(decision.approval_id, {
            run_id: req.runId,
            cat_id: req.catId,
            tool_call_id: request.toolCallId || request.id,
            tool_name: request.toolName,
            normalized_args_hash: computeArgsHash(args),
            workspace_path: workspacePath,
            permission_mode: permissionMode,
          })
        }
      }

      const processEvent = (ev: AgentEvent): void => {
        if (settled) return
        switch (ev.type) {
          case 'message_delta':
            accumulatedText += ev.delta
            onEvent({ type: 'delta', delta: ev.delta })
            break
          case 'thinking_delta':
            onEvent({ type: 'thinking', delta: ev.delta })
            break
          case 'tool_call_start':
            onEvent({
              type: 'tool_step',
              step: {
                id: ev.toolCall.id,
                name: ev.toolCall.name,
                status: 'running',
                args: ev.toolCall.arguments,
              },
            })
            break
          case 'tool_call_complete':
            onEvent({
              type: 'tool_step',
              step: {
                id: ev.result.toolCallId,
                name: ev.result.name,
                status: ev.result.isError ? 'error' : 'completed',
                ...(ev.result.output !== undefined ? { output: ev.result.output } : {}),
                ...(ev.result.error !== undefined ? { error: ev.result.error } : {}),
              },
            })
            break
          case 'token_usage':
            onEvent({
              type: 'usage',
              usage: {
                input: ev.promptTokens,
                output: ev.completionTokens,
                cacheRead: ev.cacheReadTokens ?? 0,
                cacheWrite: ev.cacheWriteTokens ?? 0,
              },
            })
            break
          case 'approval_required':
            void handleApprovalRequired(ev.request)
            break
          case 'turn_snapshot':
            if (typeof ev.message?.content === 'string') {
              finalSnapshotText = ev.message.content
            }
            break
          case 'error':
            lastError = ev.message
            break
          case 'status_change':
            if (ev.status === 'completed') {
              const text = accumulatedText || finalSnapshotText || ''
              finish({ status: 'completed', text })
            } else if (ev.status === 'idle') {
              if (activeRun.cancelled) {
                finish({ status: 'cancelled', text: accumulatedText })
              } else {
                const text = accumulatedText || finalSnapshotText || ''
                finish({ status: 'completed', text })
              }
            } else if (ev.status === 'error') {
              const errMsg = isAgentHostCrashMessage(ev.message)
                ? 'agent_host_crashed'
                : formatPersonDetail(ev.message || lastError || 'agent_host_error')
              finish({ status: 'failed', text: accumulatedText, error: errMsg })
            }
            break
          default:
            break
        }
      }

      const matchesEnvelope = (env: HostEventEnvelope): boolean => {
        if (env.sessionId !== sessionId) return false
        if (!activeRun.hostRunId) return false
        if (env.runId) return env.runId === activeRun.hostRunId
        if (env.event.type === 'turn_started') return env.event.runId === activeRun.hostRunId
        return true
      }

      unsubscribe = this.agentHost.subscribeEvents(batch => {
        if (settled) return
        for (const env of batch) {
          if (env.sessionId !== sessionId) continue
          if (!activeRun.hostRunId) {
            if (
              env.event.type === 'status_change' &&
              env.event.status === 'error' &&
              isAgentHostCrashMessage(env.event.message)
            ) {
              finish({ status: 'failed', text: accumulatedText, error: 'agent_host_crashed' })
              return
            }
            bufferedEnvelopes.push(env)
            continue
          }
          if (matchesEnvelope(env)) {
            processEvent(env.event)
            if (settled) return
          }
        }
      })

      void (async () => {
        try {
          await this.agentHost.ensureStarted()
          if (settled || activeRun.cancelled) {
            finish({ status: 'cancelled', text: accumulatedText })
            return
          }
          const accepted = await this.agentHost.call<AcceptedTurn>('send', submission)
          activeRun.hostRunId = accepted.runId
          for (const env of bufferedEnvelopes.splice(0, bufferedEnvelopes.length)) {
            if (matchesEnvelope(env)) {
              processEvent(env.event)
              if (settled) return
            }
          }
          if (activeRun.cancelled && !settled) {
            void this.agentHost
              .call('abort', { sessionId, expectedRunId: activeRun.hostRunId })
              .catch(() => undefined)
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          finish({
            status: 'failed',
            text: accumulatedText,
            error: isAgentHostCrashMessage(msg) ? 'agent_host_crashed' : formatPersonDetail(msg),
          })
        }
      })()
    })
  }

  async cancelRun(runId: string): Promise<boolean> {
    const active = this.activeRuns.get(runId)
    if (!active || active.settled) return false
    active.cancelled = true
    this.approvalBridge.cancelRunApprovals(runId)
    try {
      await this.agentHost.call('abort', {
        sessionId: active.sessionId,
        ...(active.hostRunId ? { expectedRunId: active.hostRunId } : {}),
      })
    } catch {
      // Best effort: if AgentHost crashed, its exit event or send rejection will settle the run.
    }
    return true
  }
}
