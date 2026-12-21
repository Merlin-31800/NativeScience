// Types and contracts shared across Main, Preload, and Renderer

export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'tool_executing'
  | 'awaiting_confirmation'
  | 'error'
  | 'completed'

export type PermissionMode =
  | 'ask'
  | 'plan'
  | 'bypass'
  /** guarded = bypass 语义 + 危险命令单次确认（1:1 ZCode guarded / Codex on-request + full-access） */
  | 'guarded'

/** Verdict resolving a HITL approval request (1:1 Claude Code canUseTool result). */
export interface ApprovalVerdict {
  approved: boolean
  /** Reason for a denial, including requested plan revisions. */
  reason?: string
  /** User-edited tool arguments from the approval dialog (1:1 Claude Code updatedInput). */
  updatedInput?: Record<string, unknown>
  /**
   * Codex ReviewDecision 细化（可选；缺省时 approved=true 等价 'approved'）：
   * - 'approved-for-session'：本会话同类命令自动批准（ApprovalStore 缓存）
   * - 'approved-execpolicy-amendment'：批准并把 rulePrefix 追加为持久 allow 规则
   *   （.nexus/rules/default.rules，对齐 Codex append_amendment_and_update）
   */
  decision?: 'approved' | 'approved-for-session' | 'approved-execpolicy-amendment' | 'abort'
  /** decision='approved-execpolicy-amendment' 时的命令前缀。 */
  rulePrefix?: string[]
}

/**
 * Migrates legacy persisted mode strings to the three-mode system
 * ('default'/'acceptEdits' → 'ask', 'bypassPermissions' → 'bypass').
 * Unknown values fail closed to 'ask'.
 */
export function normalizePermissionMode(value: unknown): PermissionMode {
  if (value === 'ask' || value === 'plan' || value === 'bypass' || value === 'guarded') return value
  if (value === 'bypassPermissions') return 'bypass'
  return 'ask'
}

export interface ToolCallPayload {
  id: string
  name: string
  arguments: Record<string, unknown>
  requiresApproval?: boolean
  description?: string
}

/** Provider-neutral tool output blocks. Text remains the compatibility path. */
export type ToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; dataUrl: string; mimeType: string; name?: string; detail?: 'low' | 'high' | 'original' }

export interface ToolExecutionOutput {
  output?: string
  content?: ToolContentBlock[]
}

export type ToolExecutionResult = string | ToolExecutionOutput

/** Text fallback used by providers that cannot carry typed tool blocks. */
export function toolContentToText(content: ToolContentBlock[] | undefined): string {
  if (!content?.length) return ''
  return content
    .map((block) => {
      if (block.type === 'text') return block.text
      return `[image: ${block.name || block.mimeType}]`
    })
    .filter(Boolean)
    .join('\n')
}

export interface ToolResultPayload {
  toolCallId: string
  name: string
  output?: string
  error?: string
  /** Optional structured blocks; output remains populated for legacy consumers. */
  content?: ToolContentBlock[]
  isError: boolean
}

/** Durable user attachment metadata. Inline data is used only for images without a stable local path. */
export interface ChatAttachment {
  id: string
  type: 'image'
  name: string
  mimeType?: string
  size: number
  path?: string
  dataUrl?: string
}

/** Host-owned append-only composer history record. */
export interface ComposerHistoryRecord {
  sessionId: string
  ts: number
  text: string
  attachments: ChatAttachment[]
}

export interface ComposerHistoryLogMetadata {
  logId: string
  entryCount: number
}

export interface ComposerHistoryBatchCursor {
  logId: string
  endOffset: number
  expectedCount?: number
  anchorOffset?: number
  anchorLine?: string
  /** Byte position of anchorOffset in the append-only log (Codex byte_anchor). */
  byteAnchor?: number
}

export interface ComposerHistoryBatchEntry {
  offset: number
  entry: ComposerHistoryRecord | null
}

export interface ComposerHistoryBatch {
  logId: string
  entries: ComposerHistoryBatchEntry[]
  nextOlderCursor?: ComposerHistoryBatchCursor
  stale: boolean
}

export interface ApprovalRequest {
  id: string
  /** Acknowledgement only. The host will not execute ExitPlanMode or lift read-only access. */
  planReadOnly?: boolean
  /** Manual confirmation is required even when the local renderer normally auto-approves. */
  skipDesktopAutoApproval?: boolean
  /** Bind a manual response to the original turn when permission IDs are reused. */
  expectedRunId?: string
  toolCallId: string
  toolName: string
  arguments: Record<string, unknown>
  promptMessage: string
  timestamp: number
  /** Codex default_available_decisions：命令工具附带头 'approved-for-session'（信息性，驱动 UI 选项） */
  availableDecisions?: string[]
  /** 建议的持久化规则前缀（shellSplitLight 前 2 段），供「总是允许 <前缀>」按钮展示 */
  suggestedPrefix?: string[]
  /** 前缀命中 BANNED_PREFIX_SUGGESTIONS（过宽），持久化会被降级为会话级——UI 不展示持久化选项 */
  prefixBanned?: boolean
}

export type AgentEvent =
  | { type: 'turn_started'; runId: string; userMessageId: string; assistantMessageId: string; prompt: string; timestamp: number; attachments?: ChatAttachment[] }
  | { type: 'turn_steered'; runId: string; assistantMessageId: string; commandId: string; prompt: string; timestamp: number; attachments?: ChatAttachment[] }
  | { type: 'turn_snapshot'; runId: string; message: ChatMessage }
  | { type: 'status_change'; status: AgentStatus; message?: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'message_delta'; delta: string }
  | { type: 'tool_call_start'; toolCall: ToolCallPayload }
  | { type: 'tool_call_output'; toolCallId: string; chunk: string }
  | { type: 'tool_call_complete'; result: ToolResultPayload }
  | { type: 'approval_required'; request: ApprovalRequest }
  | { type: 'approval_resolved'; requestId: string; approved: boolean }
  | { type: 'token_usage'; promptTokens: number; completionTokens: number; totalTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  | { type: 'terminal_output'; chunk: string }
  | { type: 'memory_updated'; filename: string; name: string; memoryType: string }
  | { type: 'compacted'; savedTokens: number }
  | { type: 'error'; message: string; details?: string }
  /** 1:1 cc TodoWrite:清单更新(含全部完成/显式清空后的空数组 → UI 面板消失) */
  | { type: 'todo_updated'; todos: TodoItem[] }
  /** 上下文容量快照（随事件流实时下发；对齐 ZCode 把用量挂在会话状态下发） */
  | { type: 'context_usage'; usage: ContextUsage }

/** 上下文用量的来源分类（对齐 ZCode chat.contextUsage.breakdown.*）。 */
export type ContextUsageSource =
  | 'messages'
  | 'system_prompt'
  | 'meta_user_context'
  | 'skills'
  | 'tool_prompt'
  | 'system_tool_schemas'
  | 'mcp_tool_schemas'

export interface ContextUsageSegment {
  source: ContextUsageSource
  /** 该来源的字符数（ZCode 同样按 chars 聚合）。 */
  chars: number
}

/** 缓存命中统计（对齐 ZCode chat.contextUsage 的 cache 块）。 */
export interface ContextUsageCache {
  /** 平均缓存命中率 = totalCacheReadTokens / totalInputTokens；无数据为 null。 */
  hitRate: number | null
  totalInputTokens: number
  totalCacheReadTokens: number
  totalCacheWriteTokens: number
  /** 最近一次请求的命中率。 */
  latestHitRate: number | null
  /** 参与统计的请求数。 */
  requestCount: number
}

/** 上下文容量快照：已用/窗口 + 分来源用量 + 缓存命中统计。 */
export interface ContextUsage {
  used: number
  size: number
  breakdown: ContextUsageSegment[]
  cache?: ContextUsageCache
}

/** 1:1 cc todo item:content 祈使句 / activeForm 进行时文案 / status 三态 */
export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
}

export type MessageBlock =
  | { type: 'text'; id: string; content: string }
  | { type: 'thinking'; id: string; content: string }
  | {
      type: 'tool'
      id: string
      toolCall: ToolCallPayload
      result?: ToolResultPayload
      /** Bounded, transient progress for this running call only. */
      liveOutput?: string
      /** Client-measured or backend-provided tool duration for compact "完成 · Xs" rows. */
      durationMs?: number
      status: 'running' | 'completed' | 'error'
    }

/** 单条助手消息的 token 消耗（回合内多次模型调用累计；provider 未回传 usage 时为 undefined）。 */
export interface MessageUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 参与累计的模型请求次数。 */
  requests: number
}

export interface ChatMessage {
  id: string
  parentId?: string | null // Pointer to parent message in DAG chain (null for root)
  role: 'user' | 'assistant' | 'system'
  content: string
  attachments?: ChatAttachment[]
  thinking?: string
  toolCalls?: ToolCallPayload[]
  toolResults?: ToolResultPayload[]
  blocks?: MessageBlock[]
  timestamp: number
  isStreaming?: boolean
  /** 本条消息的 token 消耗（随 token_usage 事件累计）。 */
  usage?: MessageUsage
  /** Optional sender identity for shared/concurrent chat surfaces (e.g. group chats). */
  authorId?: string
  authorName?: string
  authorAvatar?: string
  /** Cat avatar hash/preset id so group chat can reuse the same CatAvatarBadge as the sidebar. */
  authorAvatarHash?: string | null
  /** Optional run id used to lazy-load this reply's execution trace on demand. */
  runId?: string
  /** Optional worked duration for compact group-chat author headers. */
  workedMs?: number
  /** Journal-derived terminal error code for sealed interrupted/unverifiable assistant messages. */
  errorCode?: 'INTERRUPTED' | 'UNVERIFIABLE' | string
}

export type ApiFormat = 'anthropic_messages' | 'chat_completions' | 'responses'

export interface ModelItem {
  id: string              // e.g. 'GLM-5.3', 'deepseek-chat', 'gpt-4o'
  name: string            // display name e.g. 'GLM-5.3', 'DeepSeek V3'
  tags?: string[]         // e.g. ['1M', '思考', '视觉', 'Fast']
  enabled: boolean        // default true
  /**
   * 模型上下文窗口（token）。缺省时由 tags 的 '1M' 推断，再退到 ProviderConfig
   * 级字段，最后落到压缩器默认窗口（128k）。
   */
  contextWindowTokens?: number
  /** Codex-style reasoning effort override and supported levels. */
  reasoningEffort?: string
  serviceTier?: string
  supportedReasoningEfforts?: string[]
  supportedServiceTiers?: string[]
}

export interface ModelProvider {
  id: string              // unique id, e.g. 'deepseek', 'z-ai-coding-plan', 'openai'
  name: string            // display name, e.g. 'Z.ai Coding Plan 2', 'DeepSeek'
  group?: 'preset' | 'custom' // 'preset' or 'custom'
  enabled: boolean        // toggle switch in provider header
  baseURL: string         // e.g. 'https://api.deepseek.com', 'https://api.z.ai/api/anthropic'
  apiKey: string          // API Key
  apiFormat: ApiFormat    // 'anthropic_messages' | 'chat_completions' | 'responses'
  models: ModelItem[]     // list of models configured under this provider
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max'

export interface ProviderConfig {
  memory?: import('./memory').MemoryPolicy
  activeProviderId?: string
  activeModelId?: string
  temperature?: number
  providers?: ModelProvider[]
  /** 全局兜底上下文窗口（token）；优先取 active model 的 `contextWindowTokens` 或 '1M' tag。 */
  contextWindowTokens?: number
  /** 思考强度；兼容旧配置中的字符串值。 */
  reasoningEffort?: ReasoningEffort | string
  serviceTier?: string

  // Legacy fields for backward compatibility
  providerType?: 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'ollama' | 'openai-compatible'
  apiKey?: string
  baseURL?: string
  model?: string
  anthropicApiKey?: string
  geminiApiKey?: string
  ollamaBaseURL?: string
}


export interface FileTreeNode {
  name: string
  path: string
  isDirectory: boolean
  children?: FileTreeNode[]
}

export interface SessionRecord {
  id: string
  workspaceId?: string
  title: string
  customTitle?: string
  workspacePath: string
  createdAt: number
  updatedAt: number
  activeLeafId?: string | null // Active leaf node in DAG chain
  tag?: string
  agentName?: string
  agentColor?: string
  mode?: 'coordinator' | 'normal'
  lastPrompt?: string
  forkedFrom?: {
    sessionId: string
    messageUuid: string
  }
  messages: ChatMessage[]
  /** Live Host state, returned by session:get; never written to the authoritative transcript. */
  runtime?: { status: AgentStatus; runId?: string; pendingApprovals?: ApprovalRequest[] }
  /** Journal header version is newer than this build: reads work, all mutations reject with journal_read_only. */
  readOnly?: boolean
  readOnlyReason?: 'journal_read_only'
  /** Last context-boundary entry anchored on the active leaf chain, if any. */
  contextBoundaryId?: string
  /** Lifecycle derived from the most recent journal turn. */
  lifecycle?: 'running' | 'completed' | 'failed' | 'interrupted' | 'unverifiable'
}

export interface SessionSummary {
  id: string
  workspaceId?: string
  title: string
  customTitle?: string
  workspacePath: string
  createdAt: number
  updatedAt: number
  messageCount: number
  activeLeafId?: string | null
  tag?: string
  agentName?: string
  agentColor?: string
  mode?: 'coordinator' | 'normal'
  lastPrompt?: string
  /** Journal header version is newer than this build; summary still lists the session. */
  readOnly?: boolean
  readOnlyReason?: 'journal_read_only'
  contextBoundaryId?: string
  lifecycle?: 'running' | 'completed' | 'failed' | 'interrupted' | 'unverifiable'
}

export interface ConnectivityResult {
  success: boolean
  latencyMs: number
  statusCode?: number
  error?: string
}

/** R10 (O1) 子代理工具活动条目(主进程 SubagentActivity 原样过 IPC)。 */
export interface SubagentUiActivity {
  tool_call_id?: string
  run_id?: string
  phase: 'start' | 'complete'
  tool_name: string
  summary: string
  is_error?: boolean
  duration_ms?: number
  at: number
}

/** R9 子代理 UI 线格式(跨会话聚合列表项,host subagents.list)。 */
export interface SubagentTrace {
  source?: 'host' | 'transcript'
  read_only?: boolean
  host_epoch?: string
  run_id?: string
  parent_agent_id?: string
  agent_path?: string
  workspace_root?: string
  model?: string
  provider_id?: string
  subscribed?: boolean
  pending_approval_count?: number
  queued_messages?: number
}

export type SubagentAction =
  | { action: 'send'; message: string }
  | { action: 'subscribe'; subscribed: boolean }
  | { action: 'interrupt' }
  | { action: 'approve'; requestId: string; approved: boolean }

export type SubagentCommand = SubagentAction & {
  sessionId: string
  agentId: string
  runId: string
}

export interface SubagentUiEntry extends SubagentTrace {
  agent_id: string
  agent_type: string
  task_name?: string
  status: 'pending' | 'running' | 'completed' | 'errored' | 'interrupted'
  created_at: number
  finished_at?: number
  session_id: string
  /** R10 (O1): 运行中的当前工具活动(start 态),停下即清除。 */
  current_activity?: SubagentUiActivity
}

/** R9 子代理 UI 详情(host subagents.detail)。 */
export interface SubagentUiDetail extends SubagentTrace {
  session_id?: string
  finished_at?: number
  pending_approvals?: (ApprovalRequest & { expires_at: number })[]
  active_tools?: SubagentUiActivity[]
  agent_id: string
  agent_type: string
  task_name?: string
  status: SubagentUiEntry['status']
  created_at: number
  final_message?: string
  error?: string
  messages: Array<{
    role: string
    content?: string
    toolCalls?: unknown[]
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
    tool_call_id?: string
  }>
  /** R10 (O1): 当前工具活动 + 最近完成的工具活动(环形,最多 20 条)。 */
  current_activity?: SubagentUiActivity
  recent_activity?: SubagentUiActivity[]
}

/** 自动化任务单次执行记录(权威存储 <workspace>/.nexus/runs.jsonl,host 单写者)。 */
export type CronRunStatus = 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled' | 'timed_out'
export interface CronRun {
  runId: string
  workspaceId?: string
  cronId: string
  trigger: 'cron' | 'manual'
  /** 每个任务独立会话 cron-<cronId>,执行详情即该会话转录 */
  sessionId: string
  status: CronRunStatus
  /** 调度目标时间；错过的一次性任务用此字段保留原计划时间。 */
  scheduledAt?: string
  /** 产生该 run 的 host 身份，用于崩溃恢复时区分仍存活的其他实例。 */
  ownerPid?: number
  ownerEpoch?: string
  /** Batch 6：run 终态时抓取的最终回复摘要（≤2000 字符），供邮件/历史展示 */
  summary?: string
  startedAt: string
  finishedAt?: string
  durationMs?: number
  /** 终态原因:error 文本 / 'aborted' / 'Session is busy' 等;不含凭证 */
  error?: string
}

/** SMTP 邮件通知配置(userData/mailer.json;QQ 邮箱 host=smtp.qq.com port=465 secure=true,authCode 为授权码而非登录密码) */
export interface MailerConfig {
  host: string
  port: number
  secure: boolean
  user: string
  authCode: string
  from?: string
  to: string
  enabled: boolean
}


export type TerminalSize = { cols: number; rows: number }
/** The workspace is checked against the desktop selection, never used as a shell path directly. */
export interface TerminalOpen extends TerminalSize {
  workspace: string
  workspaceId?: string
  slot: string
  viewId: string
  /** Omit to restore this tab, 'new' to start a shell, otherwise resume a detached ID. */
  target?: string
}
export type TerminalRef = { id: string; viewId: string }
export type TerminalSummary = { id: string; pid: number; attached: boolean; exitCode: number | null }
export type TerminalSnapshot = TerminalRef & TerminalSize & TerminalSummary & { seq: number; data: string }
export type TerminalEvent = TerminalRef & { seq: number } & (
  | { kind: 'output'; data: string }
  | { kind: 'exit'; exitCode: number }
)

export interface IElectronAPI {
  remote?: import('./remoteProtocol').RemoteDesktopAPI
  browser?: import('./browserAgent').BrowserAgentAPI
  // Agent Control
  /** Explicit null keeps an unscoped submission independent of later workspace switches. */
  sendMessage: (prompt: string, workspacePath?: string, sessionId?: string, displayPrompt?: string, attachments?: ChatAttachment[], workspaceId?: string | null) => Promise<import('./agentHostProtocol').AcceptedTurn | void>
  memoryProjects?: (cwd?: string) => Promise<import('./memory').MemoryProject[]>
  memoryFiles?: (projectId: string) => Promise<import('./memory').MemoryFile[]>
  memoryRead?: (projectId: string, path: string) => Promise<import('./memory').MemoryFileContent>
  memoryWrite?: (input: import('./memory').MemoryWriteInput) => Promise<import('./memory').MemoryFileContent>
  abort: (sessionId?: string) => Promise<void>
  respondApproval: (
    requestId: string,
    approved: boolean,
    reason?: string,
    updatedInput?: Record<string, unknown>,
    decision?: ApprovalVerdict['decision'],
    rulePrefix?: string[],
    sessionId?: string,
    expectedRunId?: string
  ) => Promise<boolean>
  /** 宿主可用性通知(fail-loud:启动失败降级可见,下次用户动作惰性重试) */
  onAgentHostStatus?: (callback: (status: { available: boolean; message?: string }) => void) => () => void
  switchModel: (modelId: string, providerId?: string) => Promise<boolean | void>
  setReasoningEffort?: (effort?: ReasoningEffort) => Promise<boolean | void>

  // Configuration
  getProviderConfig: () => Promise<ProviderConfig>
  saveProviderConfig: (config: ProviderConfig) => Promise<boolean>
  testProviderConnectivity?: (params: {
    baseURL: string
    apiKey?: string
    apiFormat: ApiFormat
    modelId?: string
  }) => Promise<ConnectivityResult>
  /** 模型可用性校验（下拉只展示确证可调用的模型）；宿主侧缓存 10 分钟，force 跳过缓存。 */
  getProviderAvailability?: (params?: { force?: boolean }) => Promise<
    import('./modelAvailability').AvailabilityReport
  >

  // Workspace
  getCurrentWorkspace: () => Promise<string>
  selectWorkspaceFolder: () => Promise<string | null>
  readWorkspaceFiles: (dirPath: string) => Promise<FileTreeNode[]>
  /** 引用跳转:把 file_path:line_number 形式的引用定位到文件(仅定位,不执行);相对路径按当前工作区解析 */
  revealPath?: (rawPath: string) => Promise<boolean>

  // Sessions Management (JSONL Append-Only Storage & Message DAG)
  // 整文件重写的 saveSession 已随 append-only 契约移除:转录一经存在只追加,
  // 宿主负责 beginTurn/snapshot/commit(见 src/main/host/entry.ts)。
  workspaceCatalog?: () => Promise<import('./workspaceCatalog').WorkspaceCatalog>
  sourceFiles?: import('./sourceFiles').SourceFileApi
  workspaceGit?: import('./remoteGit').DesktopGitApi
  workspaceAction?: (action: import('./workspaceCatalog').WorkspaceAction) => Promise<import('./workspaceCatalog').WorkspaceCatalog>
  activateWorkspace?: (id: string | null) => Promise<string>
  listSessions?: (workspacePath?: string, workspaceId?: string) => Promise<SessionSummary[]>
  getSession?: (id: string) => Promise<SessionRecord | null>
  createSession?: (title?: string, workspacePath?: string, workspaceId?: string) => Promise<SessionRecord>
  deleteSession?: (id: string) => Promise<boolean>
  appendMessage?: (sessionId: string, message: ChatMessage) => Promise<boolean>
  forkSession?: (sessionId: string, fromMessageId: string, newTitle?: string) => Promise<SessionRecord | null>
  setActiveBranch?: (sessionId: string, leafMessageId: string) => Promise<SessionRecord | null>
  renameSession?: (sessionId: string, newTitle: string) => Promise<boolean>
  setSessionTag?: (sessionId: string, tag: string) => Promise<boolean>
  getComposerHistory?: () => Promise<ComposerHistoryRecord[]>
  getComposerHistoryMetadata?: () => Promise<ComposerHistoryLogMetadata>
  lookupComposerHistory?: (logId: string, offset: number) => Promise<ComposerHistoryRecord | null>
  lookupComposerHistoryBatch?: (cursor: ComposerHistoryBatchCursor) => Promise<ComposerHistoryBatch>
  /** Read a bounded, validated local image for restoring a path-only composer preview. */
  readAttachmentImage?: (path: string) => Promise<{ ok: boolean; base64?: string; mime?: string; error?: string }>
  appendComposerHistory?: (sessionId: string, entry: Pick<ComposerHistoryRecord, 'text' | 'attachments'>) => Promise<boolean>
  migrateComposerHistory?: (sessionId: string, entries: Array<Pick<ComposerHistoryRecord, 'text' | 'attachments'>>) => Promise<boolean>

  // Event Listeners
  /** 批量事件通道:{sessionId, seq, event}[](S6 事件总线消费;seq 按会话单调) */
  onAgentEventBatch: (
    callback: (batch: Array<{ sessionId: string; seq: number; event: AgentEvent }>) => void
  ) => () => void
  /** 兼容签名:由批量通道派生(过渡期 App.tsx 零改动) */
  onAgentEvent: (callback: (event: AgentEvent) => void) => () => void
  openTerminal: (options: TerminalOpen) => Promise<TerminalSnapshot>
  listTerminals: (workspace: string, workspaceId?: string) => Promise<TerminalSummary[]>
  onTerminalData: (callback: (event: TerminalEvent) => void) => () => void
  sendTerminalInput: (ref: TerminalRef, data: string) => Promise<void>
  resizeTerminal: (ref: TerminalRef, size: TerminalSize) => Promise<void>
  clearTerminal: (ref: TerminalRef) => Promise<void>
  detachTerminal: (ref: TerminalRef) => Promise<void>
  terminateTerminal: (ref: TerminalRef) => Promise<void>
  onWordFocus?: (callback: (detail: { filePath: string }) => void) => () => void

  // Permission Mode
  setPermissionMode?: (mode: PermissionMode) => Promise<void>
  getPermissionMode?: () => Promise<PermissionMode>

  // Scheduled Cron Tasks
  listCronTasks?: (workspacePath?: string) => Promise<any[]>
  saveCronTask?: (task: any, workspacePath?: string, mode?: 'pause') => Promise<any>
  deleteCronTask?: (id: string, workspacePath?: string) => Promise<boolean>
  runCronTaskNow?: (id: string, workspacePath?: string) => Promise<{ ok: boolean; error?: string }>
  listCronRuns?: (cronId?: string, workspacePath?: string, limit?: number) => Promise<CronRun[]>
  /** Batch 5：NL 创建解析（host 侧轻量 LLM；失败/超时返回 {ok:false, reason}，由弹窗降级） */
  cronParseNatural?: (text: string) => Promise<{ ok: true; fields: Record<string, unknown>; unconfirmed: string[] } | { ok: false; reason: string }>
  // 邮件通知(自动化 run 结束推送;配置存 userData/mailer.json)
  getMailerConfig?: () => Promise<MailerConfig | null>
  saveMailerConfig?: (config: MailerConfig) => Promise<boolean>
  testMailerEmail?: () => Promise<{ ok: boolean; error?: string }>
  /** host 推送的 run 状态变化(开始/终态),驱动自动化页实时刷新 */
  onCronRunFinished: (callback: (run: CronRun) => void) => () => void
  /** 系统通知点击后跳转自动化视图并选中任务 */
  onCronNavigate: (callback: (detail: { cronId: string }) => void) => () => void
  /** 通用目录选择（不改全局工作区）；自动化任务产出目录等表单使用 */
  pickFolder?: () => Promise<string | null>

  // Artifact 市场(P0 内核;主进程 userData/artifacts-market 四件套,契约见 shared/artifactMarket)
  artifactsMarket?: {
    listMarketplaces: () => Promise<import('./artifactMarket').KnownMarketplace[]>
    listCatalog: (id: string) => Promise<{ manifest: import('./artifactMarket').MarketplaceManifest; sourceRoot: string | null } | null>
    addMarketplace: (input: { source: import('./artifactMarket').ArtifactSource; description?: string }) => Promise<import('./artifactMarket').MarketResult<{ id: string }>>
    removeMarketplace: (id: string) => Promise<import('./artifactMarket').MarketResult<true>>
    refreshMarketplace: (id: string) => Promise<import('./artifactMarket').MarketResult<{ pluginCount: number }>>
    install: (packRef: string) => Promise<import('./artifactMarket').MarketResult<import('./artifactMarket').InstalledPack>>
    uninstall: (id: string) => Promise<import('./artifactMarket').MarketResult<true>>
    setEnabled: (id: string, enabled: boolean) => Promise<import('./artifactMarket').MarketResult<import('./artifactMarket').InstalledPack>>
    listInstalled: () => Promise<import('./artifactMarket').InstalledPack[]>
    checkUpdates: () => Promise<Array<{ id: string; updateStatus: 'none' | 'update-available' }>>
    readPackArtifacts: (id: string) => Promise<import('./artifactMarket').MarketResult<import('./artifactMarket').PackArtifact[]>>
    publish: (input: {
      marketplaceDir: string
      pack: { name: string; version: string; description?: string; category?: string; artifacts: import('./artifactMarket').PackArtifact[] }
    }) => Promise<import('./artifactMarket').MarketResult<{ packDir: string }>>
  }

  // R9 Subagents(侧栏/子代理面板)
  listSubagents?: () => Promise<SubagentUiEntry[]>
  subagentDetail?: (sessionId: string, agentId: string) => Promise<SubagentUiDetail | null>
  subagentControl?: (input: SubagentCommand & { hostEpoch: string }) => Promise<void>

  // 上下文容量（模型旁的弹层：分来源用量 + 已用/窗口）
  contextUsage?: (sessionId: string) => Promise<ContextUsage | null>

  // 资料库(userData/library 本地文档库:文件夹 + word/markdown/文本等文件增删改查;相对路径 '/' 分隔)
  libraryList?: (dir?: string) => Promise<import('./library').LibraryEntry[]>
  libraryCreateFolder?: (dir: string, name: string) => Promise<import('./library').LibraryEntry>
  libraryCreateFile?: (
    dir: string,
    name: string,
    kind: import('./library').LibraryNewFileKind
  ) => Promise<import('./library').LibraryEntry>
  libraryRead?: (path: string) => Promise<import('./library').LibraryTextContent>
  libraryWrite?: (input: import('./library').LibraryWriteInput) => Promise<import('./library').LibraryTextContent>
  libraryRename?: (path: string, newName: string) => Promise<import('./library').LibraryEntry>
  libraryMove?: (path: string, toDir: string) => Promise<import('./library').LibraryEntry>
  /** 删除:默认进系统回收站;回收站不可用返回 503,经用户确认后以 permanent=true 永久删除 */
  libraryDelete?: (path: string, permanent?: boolean) => Promise<{ deleted: boolean }>
  /** 主进程弹多选文件框并把所选文件复制入库;取消返回空结果 */
  libraryImport?: (dir: string) => Promise<import('./library').LibraryImportResult>
  libraryReveal?: (path: string) => Promise<{ revealed: boolean }>
  /** 库内相对路径 → 绝对路径(供 Word 编辑器等打开) */
  libraryAbsPath?: (path: string) => Promise<string>

  // R7 MCP Servers (Settings → MCP Servers; 主进程转发到 agent host)
  listMcpServers?: () => Promise<McpServersOverview>
  saveMcpServerConfig?: (input: { name: string; scope: 'project' | 'user'; config: Record<string, unknown> }) => Promise<{ ok: boolean; applied?: string[] }>
  removeMcpServerConfig?: (input: { name: string; scope: 'project' | 'user' }) => Promise<{ ok: boolean; applied?: string[] }>
  reloadMcpServer?: (name: string) => Promise<{ ok: boolean; applied?: string[] }>
  toggleMcpServer?: (name: string) => Promise<{ ok: boolean; enabled: boolean; applied?: string[] }>
  disconnectMcpServer?: (name: string) => Promise<McpServersOverview>
}

/**
 * MCP server 规范化配置快照：由主进程随状态概览透传给设置面板，
 * 供编辑表单回填全部字段，避免保存时用空表单覆盖未展示字段（env/cwd/headers 等）。
 */
export interface McpServerConfigSnapshot {
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  alwaysLoad?: boolean
  enabled?: boolean
  timeoutMs?: number
}

/** MCP 设置面板数据：配置文件全量 server + 实时连接状态 + 配置诊断。 */
export interface McpServersOverview {
  statuses: Array<{
    name: string
    scope: 'project' | 'user'
    type: 'stdio' | 'http' | 'sse'
    status: 'connecting' | 'connected' | 'disconnected' | 'failed' | 'disabled'
    toolCount: number
    error?: string
    /** 规范化配置快照；配置无效或旧版状态源缺失时省略，面板需降级为空默认值。 */
    config?: McpServerConfigSnapshot
  }>
  diagnostics: Array<{ file: string; error: string }>
}

export interface IDocsAPI {
  openDocx: () => Promise<any>
  /** 仅弹文件选择框返回路径(word pane 工具条;实际打开由 tab retarget 驱动) */
  pickDocxPath?: () => Promise<string | null>
  openDocxPath: (path: string) => Promise<any>
  openDocxDecrypt: (path: string, password: string) => Promise<any>
  createBlankDoc: () => Promise<ArrayBuffer>
  saveDocx: (path: string, data: ArrayBuffer, auto?: boolean) => Promise<{ ok: boolean; path?: string; error?: string }>
  saveDocxAs: (defaultName: string, data: ArrayBuffer) => Promise<{ ok: boolean; path?: string; error?: string }>
  pickImage: () => Promise<{ base64: string; mime: string; name: string } | null>
  onMcpCommand?: (callback: (message: any) => void) => () => void
  reportMcpResult?: (result: any) => void
  signalMcpReady?: (info?: { path?: string | null }) => void
  onWordFileChanged?: (callback: (detail: { filePath: string }) => void) => () => void
}

declare global {
  interface Window {
    electronAPI: IElectronAPI
    docsApi?: IDocsAPI
  }
}
