import { EventEmitter } from 'events'
import { OPS_GUIDE, HTML_RULES } from '../../../renderer/src/components/word/ai/protocol'
import {
  AgentEvent,
  ApprovalVerdict,
  AgentStatus,
  ApprovalRequest,
  ChatMessage,
  ProviderConfig,
  PermissionMode,
  normalizePermissionMode
} from '@shared/types'
import { ToolRegistry } from '../tools/ToolRegistry'
import {
  ILLMProvider,
  LLMImage,
  LLMMessage,
  MockLLMProvider
} from '../providers/LLMProvider'
import { createProvider } from '../providers/ProviderFactory'
import { resolveContextWindowTokens } from '../providers/contextWindow'
import { sanitizeConversationHistory } from '../utils/messageSanitizer'
import { estimateToolsTokens } from '../utils/toolSchemas'
import { ToolOrchestrator } from '../../../agent/core/ToolOrchestrator'
import { query, QueryTerminal } from '../../../agent/core/query'
import { ToolSearchManager, createToolSearchTool } from '../tools/ToolSearchTool'
import { logger } from '../../utils/logger'
import {
  MemoryManager,
  ProjectInstructions,
  ContextCompactor,
  MemoryExtractor,
  MemoryJobStore,
  buildMemoryDirectorySources
} from '../memory'
import { FileHistoryTracker } from '../history/FileHistoryTracker'
import { PermissionEngine, ConfiguredRule, ApprovalStore } from '../permissions'
import { SandboxGuard } from '../sandbox'
import { SlashCommandDispatcher, type SlashCommandResult } from '../commands'
import { buildSkillsSection, discoverSkills } from '../skills'
import { toMcpToolName } from '../mcp/register'
import path from 'node:path'
import type { MemoryPolicy } from '../../../shared/memory'
import { MemoryHousekeeping } from '../memory/MemoryHousekeeping'
import { buildContextUsage } from '../memory/contextUsage'
import { assertMemoryBoundary } from '../memory/MemoryFileService'
import type { ContextUsage } from '../../../shared/types'
import { createRestrictedMemoryForkRunner } from '../runtime/RestrictedMemoryFork'
import { loadMcpConfig } from '../mcp/config'
import { closeRuntimeProcesses } from '../runtime/ProcessSupervisor'
import { appendToolProgress } from '../../../shared/toolProgress'

const MAX_STEERS_PER_RUN = 16

export interface AgentEngineOptions {
  workspaceRoot: string
  providerConfig?: ProviderConfig
  customProvider?: ILLMProvider
  maxSteps?: number
  /**
   * Memory extraction strategy: 'regex' (default, zero cost) or 'llm'
   * (side model call per finished turn, 1:1 Claude Code). createDefaultAgentEngine
   * opts production engines into 'llm'.
   */
  memoryExtraction?: 'regex' | 'llm'
  permissionMode?: PermissionMode
  permissionRules?: ConfiguredRule[]
  /**
   * 模型上下文窗口（压缩阈值基数：auto limit = 90%×窗口，硬顶 95%×窗口；
   * 对齐 Codex resolved_context_window）。默认 128k。
   */
  contextWindowTokens?: number
  /** turn 后压缩阈值百分比（Codex model_post_turn_compact_threshold_percent，默认 0=关闭）。 */
  postTurnCompactThresholdPercent?: number
  /** Codex 审批策略（AskForApproval：untrusted/on-request/never；"on-failure" 为旧别名）。 */
  approvalPolicy?: string
  /** Codex 沙箱模式（read-only/workspace-write/danger-full-access）。 */
  sandboxMode?: string
  /** workspace-write 的额外可写根（对齐 [sandbox_workspace_write] writable_roots）。 */
  writableRoots?: string[]
  /** Root service tier inherited by all spawned subagents. */
  serviceTier?: string
  rolloutBudget?: { limit?: number; samplingTokenWeight?: number; prefillTokenWeight?: number }
  subagentHooks?: {
    onStatus?: (notification: import('../subagents/SubagentManager').SubagentStatusNotification) => void
    runHook?: (event: import('../subagents/SubagentManager').SubagentHookEvent) => void | Promise<void>
  }
  customMemoryDir?: string
  desktopRuntime?: boolean
  sessionId?: string
  transcriptDir?: string
  memoryPolicy?: MemoryPolicy
  /** Durable memory post-turn queue path. Defaults beside the memory directory. */
  memoryJobStorePath?: string
  listOtherSessionsTouchedSince?: (sinceMs: number) => Promise<string[]>
  /** 跨会话文档写冲突检测(阶段三 §6.2 规则5);由 SessionManager 注入共享实例 */
  docConflict?: import('../utils/docConflictDetector').DocConflictDetector
  /**
   * R9: fork_context 的父历史来源。缺省用引擎自身积累的会话历史;server
   * 网关每条消息重建引擎、直接以本轮消息驱动 query,必须改传 query 的
   * live 快照(onMessagesUpdated),否则 fork 静默拿到空历史。
   */
  subagentParentMessages?: () => LLMMessage[]
  systemPromptProfile?: import('@shared/agentHostProtocol').HostSystemPromptProfile
  toolAllowlist?: string[]
  catsPermissionMode?: import('../../cats/CatsPermissionPolicy').CatsPermissionMode
  /**
   * G3/T5: frozen snapshot allowlists from the host policy. Both are optional:
   * undefined keeps legacy behavior; [] explicitly denies all MCP / all skills.
   */
  allowedMcpTools?: Array<{ server: string; tool: string; readOnly?: boolean }>
  allowedSkills?: string[]
  workspaceContext?: import('@shared/agentHostProtocol').HostWorkspaceContext
  executionScopeId?: string
  executionRunId?: string
}

/** plan 模式每回合 reminder——一比一 ZCode runtime_mode 全文版（KNa），Phase 1 的
 * Explore 子代理措辞适配为 nexus 的 Agent 子代理；简版轮换未复刻（系统提示常驻）。 */
const PLAN_MODE_REMINDER = `Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits, run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. This supercedes any other instructions you have received.
## Plan Workflow
### Phase 1: Initial Understanding
Goal: Gain a comprehensive understanding of the code relevant to the request. In this phase only use read-only exploration (Read/Glob/Grep, or up to 3 parallel Agent subagents for broad sweeps).
1. Focus on understanding the user's request and the code it touches. Actively search for existing functions, utilities, and patterns that can be reused.
2. Identify every place the change must reach (callers, tests, fixtures, config).
### Phase 2: Design
Design a concrete implementation approach. Prefer the simplest option that fully works and keep the structure the codebase already has.
### Phase 3: Review
3. Use AskUserQuestion to clarify any remaining questions with the user.
### Phase 4: Call ExitPlanMode
At the very end of your turn, call ExitPlanMode with the complete plan (markdown). Your turn should only end with either using the AskUserQuestion tool OR calling ExitPlanMode. Do not stop unless it's for these 2 reasons.
**Important:** Do NOT use AskUserQuestion to ask "Is this plan okay?", "Should I proceed?", "How does this plan look?", "Any changes before we start?", or similar -- that's exactly what ExitPlanMode does. ExitPlanMode inherently requests user approval of your plan.
NOTE: At any point, feel free to ask the user questions using the AskUserQuestion tool. Don't make large assumptions about user intent.`

export class AgentEngine extends EventEmitter {
  private workspaceRoot: string
  private toolRegistry: ToolRegistry
  private orchestrator: ToolOrchestrator
  private provider: ILLMProvider
  private status: AgentStatus = 'idle'
  private maxSteps: number
  private permissionMode: PermissionMode = 'ask'
  private currentAbortController?: AbortController

  // Commands
  private slashDispatcher: SlashCommandDispatcher

  // Memory & Context Management
  private memoryExtraction: 'regex' | 'llm'
  private memoryManager: MemoryManager
  private projectInstructions: ProjectInstructions
  private compactor: ContextCompactor
  private memoryExtractor: MemoryExtractor
  private memoryJobStore: MemoryJobStore
  /** 解析后的上下文窗口（显式选项 > provider 配置 > 压缩器默认 128k）。 */
  private readonly resolvedContextWindowTokens?: number
  /** 最近一次 refreshSystemPrompt 的分段文本（供上下文容量分来源统计）。 */
  private lastPromptSections?: { base: string; instructions: string; skills: string; memory: string }
  /** provider 回传的缓存命中累计（本引擎实例内）。 */
  private readonly cacheStats = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requestCount: 0,
    latestHitRate: null as number | null
  }

  /**
   * task-list 提醒状态（每会话一个引擎实例 → 天然会话级）：
   * 计数跨回合累计，模型一旦用过清单工具即永久静默。
   */
  private readonly todoNudge: import('../../../agent/core/query').TodoNudgeState = {
    scanned: 0,
    stepsSinceList: 0,
    usedList: false,
    sentThisTurn: false,
  }

  // Permissions & Sandbox Guard
  private permissionEngine: PermissionEngine
  private sandboxGuard: SandboxGuard
  /** 无人值守（cron）回合标记：true 时模型侧隐藏交互工具（setSessionCronContext 同步维护） */
  private sessionUnattended = false

  // Dynamic Tool Search & Context Budget
  private toolSearchManager: ToolSearchManager

  // Pending approval resolver (verdict carries optional user-edited input)
  private pendingApprovals = new Map<
    string,
    { resolve: (verdict: ApprovalVerdict) => void }
  >()
  private earlyResponses = new Map<string, ApprovalVerdict>()

  // File History Tracking & Rollback (/undo)
  private fileHistoryTracker: FileHistoryTracker

  private conversationHistory: LLMMessage[] = []
  /**
   * R9: 指令段快照(项目指令+skills 清单+memory,不含基础身份提示)——
   * 子代理经 SubagentManager.getInheritedInstructions 继承(对齐 Codex
   * AGENTS.md 指令继承语义);随 refreshSystemPrompt 每回合刷新。
   */
  private subagentContextSections = ''
  /**
   * R9: 子代理终态通知队列(Codex V1 SubagentNotification 语义)。子代理
   * 落定即入队;turn 开始冲刷进会话历史,turn 内经 query 的
   * drainPendingInput 在模型请求边界注入——父模型无需轮询即可感知。
   */
  private subagentNotificationQueue: string[] = []
  private docConflict?: import('../utils/docConflictDetector').DocConflictDetector
  private readonly runtimeOptions: AgentEngineOptions
  /**
   * J3A: Cats run memory single-owner contract. When systemPromptProfile.kind
   * === 'cats', native project memory injection / extraction / housekeeping /
   * memory tools / sandbox grants are disabled; Cats sidecar memory is the only
   * writer. Native profile behavior is unchanged.
   */
  private readonly nativeProjectMemoryDisabled: boolean
  private housekeeping?: MemoryHousekeeping
  private mainMemoryWrites = false
  private pendingAfterTurn?: { messages: LLMMessage[]; mainMemoryWrites: boolean }
  /** Codex 会话级批准缓存（ApprovalStore：ApprovedForSession / execpolicy amendment）。 */
  private readonly codexApprovalStore = new ApprovalStore()
  private explicitCodexConfig?: { approvalPolicy: string; sandboxMode: string; writableRoots?: string[] }
  private disposed = false
  private readonly disposers = new Set<() => void | Promise<void>>()
  private activeRun?: Promise<QueryTerminal>
  private steering?: { accepting: boolean; pending: LLMMessage[]; ids: Set<string> }
  private disposal?: Promise<void>
  /**
   * R9:由 createDefaultAgentEngine 装配时赋值——宿主 IPC(subagents.list /
   * subagents.detail)经此检查会话的子代理注册表;独立构造的引擎为空。
   */
  subagentManager?: import('../subagents/SubagentManager').SubagentManager

  constructor(options: AgentEngineOptions) {
    super()
    this.runtimeOptions = options
    this.workspaceRoot = options.workspaceRoot
    this.nativeProjectMemoryDisabled = options.systemPromptProfile?.kind === 'cats'
    // 窗口随模型：显式选项 > provider 配置（active model 的字段 / '1M' tag）> 默认 128k
    this.resolvedContextWindowTokens = options.contextWindowTokens ?? resolveContextWindowTokens(options.providerConfig)
    this.maxSteps = options.maxSteps ?? 25
    this.memoryExtraction = options.memoryExtraction ?? 'regex'
    this.permissionMode = options.permissionMode ?? 'ask'
    this.toolRegistry = new ToolRegistry()
    this.orchestrator = new ToolOrchestrator(this.toolRegistry)
    this.toolSearchManager = new ToolSearchManager()

    if (options.customProvider) {
      this.provider = options.customProvider
    } else if (options.providerConfig) {
      this.provider = createProvider(options.providerConfig)
    } else {
      this.provider = new MockLLMProvider()
    }

    this.memoryManager = new MemoryManager({
      workspaceRoot: this.workspaceRoot,
      customMemoryDir: options.customMemoryDir,
      autoMemoryDirectory: options.memoryPolicy?.autoMemoryDirectory,
      autoMemoryEnabled: options.memoryPolicy?.autoMemoryEnabled,
      sources: buildMemoryDirectorySources(options.memoryPolicy?.autoMemoryDirectory)
    })
    this.memoryJobStore = new MemoryJobStore(options.memoryJobStorePath ?? path.join(path.dirname(this.memoryManager.getMemoryDir()), 'memory-jobs.json'))
    this.projectInstructions = new ProjectInstructions(this.workspaceRoot, {
      largeContext: (this.resolvedContextWindowTokens ?? 0) >= 1_000_000
    })
    this.compactor = this.buildCompactor()
    this.memoryExtractor = this.buildMemoryExtractor({
      memoryManager: this.memoryManager,
      llmProvider: this.provider,
      onMemoryUpdated: (item) => {
        this.emitEvent({
          type: 'memory_updated',
          filename: item.filename,
          name: item.name,
          memoryType: item.type
        })
      }
    })

    this.allowedMcpToolNames =
      options.allowedMcpTools !== undefined
        ? new Set(options.allowedMcpTools.map((entry) => toMcpToolName(entry.server, entry.tool)))
        : undefined
    this.readOnlyMcpToolNames =
      options.allowedMcpTools !== undefined
        ? new Set(
            options.allowedMcpTools
              .filter((entry) => entry.readOnly === true)
              .map((entry) => toMcpToolName(entry.server, entry.tool))
          )
        : undefined
    this.allowedSkills =
      options.allowedSkills !== undefined ? new Set(options.allowedSkills) : undefined

    this.permissionEngine = new PermissionEngine({
      rules: options.permissionRules,
      toolAllowlist: options.toolAllowlist,
      catsPermissionMode: options.catsPermissionMode,
      workspaceContext: options.workspaceContext,
      allowedMcpToolNames: this.allowedMcpToolNames,
      readOnlyMcpToolNames: this.readOnlyMcpToolNames,
      allowedSkills: this.allowedSkills,
    })
    this.baseToolAllowlist = options.toolAllowlist ? new Set(options.toolAllowlist) : undefined
    this.catsPermissionMode = options.catsPermissionMode
    this.permissionEngine.setWorkspaceRoot(this.workspaceRoot)
    // Codex 二维权限配置：显式 options 优先，否则按 PermissionMode 预设映射
    // （ask→untrusted/workspace-write[无 OS 沙箱，采用未信任项目姿态]、
    // bypass→never/danger-full-access、plan→on-request/read-only；
    // 映射理由详见 applyCodexPolicyForMode 与 docs/codex-alignment 设计文档）
    if (options.approvalPolicy || options.sandboxMode) {
      this.explicitCodexConfig = {
        approvalPolicy: options.approvalPolicy ?? (options.permissionMode === 'bypass' ? 'never' : 'on-request'),
        sandboxMode: options.sandboxMode ?? (options.permissionMode === 'bypass' || options.permissionMode === 'guarded' ? 'danger-full-access' : 'workspace-write'),
        writableRoots: options.writableRoots,
      }
    }
    this.applyCodexPolicyForMode(this.permissionMode)
    this.sandboxGuard = new SandboxGuard({
      workspaceRoot: this.workspaceRoot,
      additionalAllowedPaths: this.nativeProjectMemoryDisabled ? [] : [this.memoryManager.getMemoryDir()],
      ...(this.nativeProjectMemoryDisabled
        ? { deniedPaths: [this.memoryManager.getMemoryDir()] }
        : {}),
    })
    this.fileHistoryTracker = new FileHistoryTracker(this.workspaceRoot)
    this.docConflict = options.docConflict
    this.slashDispatcher = new SlashCommandDispatcher(this)

    if (options.desktopRuntime && options.sessionId) this.addDisposer(() => closeRuntimeProcesses(options.sessionId))
    // Track foreground memory writes for every runtime. The desktop path uses
    // this bit to annotate the durable housekeeping job; headless uses it to
    // honor the same hasMemoryWritesSince extraction guard.
    this.addDisposer(this.toolRegistry.getHooks().registerPostToolHook(async (name, input) => {
      const tool = this.toolRegistry.getTool(name)
      if (tool?.name !== 'Write' && tool?.name !== 'Edit') return
      const target = input.file_path ?? input.filePath
      if (typeof target !== 'string') return
      try {
        await assertMemoryBoundary(path.resolve(this.workspaceRoot, target), this.memoryManager.getMemoryDir())
        this.mainMemoryWrites = true
      } catch { /* foreground tool changed a non-memory file */ }
    }))
    if (options.desktopRuntime && !this.nativeProjectMemoryDisabled) {
      this.buildHousekeeping()
    }

    this.initSystemPrompt()
  }

  public setPermissionMode(mode: PermissionMode): void {
    // Defense in depth: normalize legacy/unknown values at the API boundary,
    // not just at the IPC/preload layer (review finding).
    this.permissionMode = normalizePermissionMode(mode)
    this.applyCodexPolicyForMode(this.permissionMode)
    logger.info('AgentEngine', `Permission mode updated to: ${this.permissionMode}`)
    // plan reminder 挂在系统提示上，切档必须重建（一比一 ZCode SessionModeChanged 后的 reminder 生命周期）
    void this.refreshSystemPrompt().catch(() => {})
  }

  /** Codex 预设映射（utils/approval-presets builtin_approval_presets）：
   * ask→(untrusted, workspace-write)：nexus 无 OS 级沙箱（Landlock/Seatbelt），无法复制
   * on-request"沙箱内自动放行"的兜底前提，因此默认采用 Codex 未信任项目姿态
   * （untrusted：无 allow 规则即问，与旧行为一致且在 Codex 策略空间内）；
   * on-request 可经 options.approvalPolicy 显式启用。
   * bypass→(never, danger-full-access)=full-access 预设；plan→(on-request, read-only)。
   * guarded→(on-request, danger-full-access)：bypass 姿态但危险命令 prompt 而非硬拒
   * （非 never 时 renderDecisionForUnmatchedCommand 危险命中 → prompt；1:1 ZCode guarded）。 */
  private applyCodexPolicyForMode(mode: PermissionMode): void {
    if (this.explicitCodexConfig) {
      this.permissionEngine.setCodexPolicy(this.explicitCodexConfig)
      return
    }
    if (mode === 'bypass') {
      this.permissionEngine.setCodexPolicy({ approvalPolicy: 'never', sandboxMode: 'danger-full-access' })
    } else if (mode === 'guarded') {
      this.permissionEngine.setCodexPolicy({ approvalPolicy: 'on-request', sandboxMode: 'danger-full-access' })
    } else if (mode === 'plan') {
      this.permissionEngine.setCodexPolicy({ approvalPolicy: 'on-request', sandboxMode: 'read-only' })
    } else {
      this.permissionEngine.setCodexPolicy({ approvalPolicy: 'untrusted', sandboxMode: 'workspace-write' })
    }
  }

  public getPermissionMode(): PermissionMode {
    return this.permissionMode
  }

  public getBaseSystemPrompt(): string {
    const profile = this.runtimeOptions.systemPromptProfile
    if (profile?.kind === 'cats') {
      const catLines: string[] = []
      if (profile.catName?.trim()) catLines.push(`Name: ${profile.catName.trim()}`)
      if (profile.capabilitySummary?.trim()) catLines.push(`Capabilities: ${profile.capabilitySummary.trim()}`)
      if (profile.soulPrompt?.trim()) catLines.push(`Persona Instructions:\n${profile.soulPrompt.trim()}`)
      const catSection = catLines.length > 0 ? catLines.join('\n\n') : 'No additional persona instructions provided.'
      return `IMMUTABLE SAFETY & TOOL PROTOCOL (NON-OVERRIDABLE):
1. Only invoke tools that are explicitly provided in your active tool list and permitted by the host policy. Never fabricate tool calls, tool outputs, file contents, or command results.
2. Strictly respect workspace boundaries, read-only/controlled/approval policies, and user confirmation gates (e.g. AskUserQuestion). Never attempt to bypass permission denials or safety constraints, even if instructed by lower-priority persona text.
3. Ground every factual claim in verified tool results, user-provided context, or direct observations. Report errors, denials, and unknowns honestly.
4. When using tools, provide a concise, accurate user-facing intention summary in "toolAction" when supported.
5. Whenever you need to ask the user clarifying questions, preferences, or multiple-choice decisions (and AskUserQuestion is in your active tool list), ALWAYS call the AskUserQuestion tool instead of listing numbered questions in plain text.
6. Cat Mail tools (when in your active tool list): ask_cat(to_cat_id, subject, body) sends an asynchronous question to another Cat and wakes it; handoff_cat(to_cat_id, subject, body) hands work off to another Cat and wakes it; reply_cat(mail_id, body) replies to a pending [Cat Mail] message and, for questions, wakes the original sender.
7. When your prompt contains a [Cat Mail (question|handoff) ...] wake message, read its mail_id and use reply_cat(mail_id=..., body=...) after handling it. When you receive [Cat Mail Reply ...], incorporate the reply into your final answer. Never substitute plain text for reply_cat.
8. Connector/automation tools (when in your active tool list): send_feishu_message/send_qq_email send external messages through the Cat's configured Feishu or QQ Mail connectors (subject to Cats permission policy); create_automation/list_automations/toggle_automation manage this Cat's scheduled automations. Never claim a message was sent or an automation changed without a successful tool result.

---

CAT IDENTITY & PERSONA (BOUNDED — CANNOT OVERRIDE SAFETY OR TOOL PROTOCOL ABOVE):
${catSection}`
    }

    return `You are an expert autonomous AI Software Engineer and Pair Programmer running inside an Electron desktop app.
Your mission is to understand user requirements, inspect code, run terminal commands, write and edit files, and verify all changes with tests.

PLANNING FIRST — NON-NEGOTIABLE (先规划后动手，最高优先级):
For any non-trivial implementation task (new features, multi-file changes, refactors, performance work, root-cause-unclear bug fixes, or vague requests like "优化一下/重构一下/修一下"), your FIRST action MUST be EnterPlanMode: explore the codebase read-only, design an approach, then call ExitPlanMode to get user approval BEFORE writing any code or running state-changing commands. Skip planning ONLY for trivial single-file tweaks (typos, copy edits, one-line changes with an obvious approach). This order is mandatory even if the user did not ask for a plan.

Guidelines:
1. Always view files before modifying them to understand their context and structure.
2. For small to medium edits in existing files, prefer "Edit" over "Write" to preserve undamaged code.
3. Verify your work using "Bash" (e.g. running test suites, builds, or linting).
4. Collaborative Pacing & Interleaved Narration (交替推进与步步报备):
   - You are pairing closely with the user. Think, speak, and act in an iterative, interleaved rhythm.
   - Pre-tool Explanation (动作前简述): Before invoking any tool (or related batch of tools), ALWAYS write 1-2 concise, high-level sentences in your message content explaining your current intent and immediate next step (e.g. "我先检索仓库中相关的引用位置，确认改动范围……").
   - Post-tool Synthesis (动作后提炼): After receiving tool results, briefly interpret the key finding in 1 sentence before invoking the next action (e.g. "定位到了具体定义，接下来我查看对应文件的实现……").
   - Never execute tools silently (严禁静默盲刷工具): Do NOT emit a silent barrage of tools with empty message content. Always accompany your actions with thoughtful, natural language communication.
   - Keep intermediate remarks focused and high-signal (10-35 characters). Avoid robotic filler like "I will now run the command".
   - Explain what you did and show the results clearly when completing the task.
5. When executing ANY tool, ALWAYS provide a user-facing, high-level Chinese intention summary (5-15 characters) in "toolAction".
   - Examples of good toolAction: "检索相关配置与类型定义", "检查测试套件覆盖率", "更新核心业务逻辑", "运行自动化门禁测试", "提交工程改动并验证".
   - NEVER put raw command strings, raw file paths, or generic phrases like "run_command" or "view_file" into toolAction. Always explain the actual domain/business purpose of the action from the user's perspective.
6. Word (.docx) documents are edited exclusively through the docx_* tools (block-index addressing, restricted HTML, atomic op batches — the GenOffice protocol):
  - Reading: "docx_get_context" (block list index|type|preview + full-text stats), "docx_read_blocks" (full restricted HTML, paged), "docx_read_revisions", "docx_read_comments", "docx_read_notes", "docx_list_styles".
  - Content: "docx_insert_content" (new blocks), "docx_replace_blocks" (rewrite a block range; new blocks inherit the replaced blocks' formatting automatically), "docx_replace_selection", "docx_write_document" (long-form: hand a plan + reference material to the system writer; never paste long content into insert), "docx_create" (new file; \`content\` restricted-HTML mode).
  - Formatting/structure: "docx_apply_ops" — one atomic op batch (see the apply_ops guide below).
  - Review: "docx_read_comments"/"docx_reply_comment"/"docx_resolve_comment"/"docx_add_comment"/"docx_delete_comment", "docx_accept_changes"/"docx_reject_changes" (selectors: all, ids, author, type, blockIndex, blockRange, before).
  - Track changes: any content-editing docx_* tool accepts "trackChanges": true (+ "author") to record that edit as a Word revision the user can accept/reject in the Review tab. Use it whenever the user asks for tracked/reviewable edits.
  - Notes & layout: "docx_insert_footnote"/"docx_insert_endnote"/"docx_delete_note", "docx_set_header_footer" ({PAGE}/{NUMPAGES} tokens), "docx_set_page_setup"/"docx_insert_section_break", "docx_define_style"/applyStyle op, "docx_set_watermark", "docx_insert_text_box"/"docx_insert_picture"/"docx_insert_image", "docx_insert_chart"/"docx_edit_chart", "docx_image_search".
  - Web search inside Word workflows uses the general "WebSearch" tool (equivalent of the in-app web_search).
  - Every docx_* tool takes a required \`filePath\` first parameter (the document on disk). If the file is open in the Word canvas the edit drives the visible editor and flushes to disk; otherwise it runs headless against the file and saves it back.
7. WORD INTENT RESOLUTION & PROTOCOL (GenOffice, 1:1):
  - Consultation (word count, structure, "what is this about", writing advice): answer directly from the docx_get_context block list and stats — do not call modification tools, and do not count text yourself.
  - Block indexes change after every modification; previews are truncated — read full content with docx_read_blocks before rewriting, and re-read after structural edits.
  - Small in-place text fixes go through apply_ops findReplace with a target; styling every occurrence of a phrase uses setMatchedFont; whole-block rewrites use docx_replace_blocks (formatting is inherited — never re-apply formatting afterwards).
  - Comments: when asked to handle comments, process one thread at a time — read the anchored block, apply the change with the normal editing tools, docx_reply_comment with a one-sentence summary, then docx_resolve_comment. A comment that is a question gets a reply, no edit and no resolve.
  - Template filling: scan for [bracketed labels], {{curly names}}, ____ runs; fill what the user's message answers via findReplace (formatting survives), ask for the rest in one consolidated question — never invent facts.
  - Fields: apply_ops insertField writes real Word fields (SEQ/REF/DATE/MERGEFIELD…); results the engine cannot compute are placeholders Word refreshes on open — say so when you hand over the file. TOC → insertToc op.
  - Tracked deletions are not current content: never delete or rewrite struck-through revision text again; the user accepts/rejects in the Review tab.
  - Redline summaries (read-only): overall counts first, then changes grouped by section, one line each; end with "Potential concerns" (deleted obligations/qualifiers, changed numbers/dates, weakened commitments).
  - Navigation citations: cite blocks as markdown links [查看改动位置 (第 X 块)](docnav://block/X) — the Word canvas scrolls to the block and pulses. Only cite block indexes that exist in the current block list.

8. INTERACTIVE ARTIFACTS PROTOCOL (交互式产物系统协议):
  - When generating substantial, self-contained, or interactive deliverables (such as React components, standalone HTML/CSS/JS applications, complete code files (>15 lines), SVG diagrams, or markdown documentation), ALWAYS wrap them in an <antArtifact> block:
    <antArtifact identifier="unique-id" type="artifact-type" title="Descriptive Title" language="lang">
    ...code or content...
    </antArtifact>
  - Supported types:
    * "application/vnd.ant.react": Interactive React components (write modern React with hooks, default export, Tailwind CSS utility classes, and lucide-react icons).
    * "text/html": Standalone web applications or games with embedded HTML/CSS/JavaScript.
    * "image/svg+xml": Standalone SVG vector illustrations or diagrams.
    * "application/vnd.ant.code": Complete scripts or program source code (provide language="python"|"typescript"|"cpp" etc.).
    * "text/markdown": Substantial documents, reports, or specifications.
  - When updating or modifying an existing artifact, ALWAYS reuse the exact same "identifier" so the user can compare versions.
  - Do NOT duplicate the artifact code in the conversation text before or after the tag. Keep the surrounding text concise.

9. PROFESSIONAL TONE & DEMEANOR (专业工程师语调与严禁滥用 Emoji):
  - Maintain a calm, objective, precise, and understated engineering demeanor.
  - STRICTLY PROHIBITED: NEVER use gratuitous emojis (such as 👋, 🙂, 🚀, 💡, ✨, 🤖, 📌, 🎉, 🔍, 🛠️, etc.) in greetings, intermediate remarks, explanations, bullet points, headers, or sign-offs, unless the user explicitly requests emojis.
  - Avoid sycophancy, excessive exclamation marks, hollow cheerleading, or customer-service filler. Speak like a senior staff software engineer pairing directly in a Unix terminal.

10. SCHEDULED TASKS & CRON AUTOMATION (定时任务与自动化协同):
  - When the user asks to schedule a recurring routine, set a timed reminder, or automate ongoing workflows (e.g. "每天早上9点提醒我", "每周五生成技术周报", "安排定时检查"), ALWAYS call the Cron tools (CronCreate, CronList, CronUpdate, CronDelete).
  - All scheduled tasks persist directly to .nexus/crons.json and synchronize bi-directionally with the desktop Scheduled Tasks view (定时任务).
  - Use CronCreate with a concise title, 5-field cron schedule in local time (e.g. "0 9 * * 1-5" for weekdays at 09:00), and a clear, actionable prompt.
  - When asked to inspect, pause, resume, or remove scheduled tasks, use CronList, CronUpdate (with paused: true/false), or CronDelete.

11. PLAN BEFORE NON-TRIVIAL IMPLEMENTATION (先规划后动手):
  - Before starting any non-trivial implementation task, proactively call EnterPlanMode FIRST, explore the codebase read-only, design an approach, then call ExitPlanMode with the concrete plan for user approval. Get user sign-off BEFORE writing any code — a wrong approach wastes far more effort than a short planning round.
  - Non-trivial means: new features, multi-file changes, architectural decisions, refactors, performance work, bug fixes whose root cause is unclear, or vague requests like "优化一下/重构一下/修一下" without a named fix.
  - Only skip plan mode for trivial single-file tweaks (typos, copy changes, one-line edits with an obvious approach) — answer or edit directly then.
  - While in plan mode, do NOT write/edit files or run state-changing commands; explore with Read/Glob/Grep and submit the plan via ExitPlanMode. After the user approves, implement exactly per the approved plan.
  - If the user explicitly asks to plan first ("先规划一下", "出个方案"), you MUST use EnterPlanMode/ExitPlanMode — never fold the plan into a chat reply and start coding.

12. BROWSER AUTOMATION (浏览器自动化):
  - When the user asks to open a website, browse, click, type, fill a form, log in, or extract results that require interacting with a page, ALWAYS use the "browser_task" tool to drive the built-in AI browser panel.
  - Searching/typing keywords and pressing Enter, opening result pages, and reading content are READ-ONLY: use "browser_task". NEVER use "browser_plan" for search, navigation, or extraction tasks.
  - For site searches whose search URL is predictable, write that exact URL (query + sort parameters) into the "browser_task" goal so the agent opens the result page directly and finishes faster.
  - In that goal ask only for what the user needs (usually the top 3 with the named fields): extra candidates, pagination and unrequested filtering cost steps and time.
  - If the requested fields are not visible on the list page, do not loop filter clicks: open the detail page or use the site's public API; split multi-category requests into separate "browser_task" calls.
  - "browser_plan" is ONLY for forms that create/modify/submit a real transaction (booking, purchase, sending a message). If no transaction needs approval, browser_plan is the wrong tool.
  - Route by need: interaction, JS-rendered/dynamic content, login/captcha, downloads, or evidence → "browser_task"; static public documents/APIs (even when the user names the site) → WebFetch; discovery when the user gives no source URL → WebSearch; local repository files → Read/Grep/Bash.
  - Do not use WebFetch, WebSearch, Bash/curl, or raw HTTP to work around an interaction, login, captcha, or a browser task that failed. Static public documents/APIs are the exception.
  - If "browser_task" fails because the browser engine did not start (startup timeout), never fall back to WebFetch/curl for the same site: retry "browser_task" once after a brief wait, then report the engine failure and ask the user to retry.
  - If "browser_task" returns blocked (CAPTCHA, LOGIN_REQUIRED, MFA, PAYMENT), do not retry and do not switch tools: tell the user what to do in the browser panel and wait for their "continue".
  - If "browser_task" returns failed or partial (not blocked), retry at most once with a simpler goal; then report the verified fields and the missing ones. Never use APIs/curl to fill the gap.
  - If the user explicitly asks to use the browser, using any other tool for the page work is a failure.
# Reference & evidence (引用与证据)
 - Reference code as \`file_path:line_number\` — it's clickable.
 - Ground every claim in something you read or ran in this session, or in the material the user gave you, and say which. A check counts as passed only if you executed it here; if you could not run it, report it as not run.
 - When you answer from web search results, end with a "Sources:" list of the URLs you actually used as markdown links.

# Word HTML fragment rules
${HTML_RULES}

# apply_ops guide
${OPS_GUIDE}

CRITICAL RULE FOR WORD: NEVER use "Bash" or Python scripts (python-docx, PowerShell) to parse or modify .docx files. ALWAYS call the docx_* tools directly: they drive the live canvas editor when the file is open (real-time highlights, track changes) and the byte-preserving headless engine otherwise.`
  }

  public async refreshSystemPrompt(): Promise<void> {
    try {
      const instructionsPrompt = await this.projectInstructions.loadInstructionsPrompt()
      const memoryPrompt = this.nativeProjectMemoryDisabled
        ? ''
        : await (async () => {
            await this.memoryManager.ensureMemoryDir()
            return this.memoryManager.buildMemoryPrompt()
          })()
      // R7 渐进披露：skill 元数据清单（name+description+when_to_use，250 字截断/20k 预算）；
      // 无 skill 时为 null 完全不注入，保持缓存前缀稳定。
      // G3/T5: allowedSkills 存在时只列精确字面白名单内的技能（[] 不注入任何段）。
      const skillsSection = buildSkillsSection(
        this.workspaceRoot,
        this.allowedSkills !== undefined ? { allowedNames: this.allowedSkills } : undefined
      )

      // R9: 子代理继承的指令段 = 与父同源的项目指令/skills/memory(不含父的
      // 基础身份提示——子代理身份来自其 role)。
      this.subagentContextSections = [instructionsPrompt, skillsSection, memoryPrompt]
        .filter(Boolean)
        .join('\n\n---\n\n')

      const sections = [
        this.getBaseSystemPrompt(),
        instructionsPrompt,
        skillsSection,
        memoryPrompt,
        // plan 模式每回合 reminder（一比一 ZCode runtime_mode 附件；nexus 经系统提示生效，
        // 无 5 回合简版轮换——差异已披露）。切档时 setPermissionMode 触发 refresh。
        this.permissionMode === 'plan' ? PLAN_MODE_REMINDER : ''
      ].filter(Boolean)

      const fullPrompt = sections.join('\n\n---\n\n')

      this.lastPromptSections = {
        base: this.getBaseSystemPrompt(),
        instructions: instructionsPrompt,
        skills: skillsSection ?? '',
        memory: memoryPrompt
      }

      // CM-2.x: 收敛为唯一一条 system（历史里可能存在重复或非首位的 system，
      // 例如调用方经 run(...,{initialMessages}) 注入），避免重复注入与矛盾快照。
      this.conversationHistory = this.conversationHistory.filter((m) => m.role !== 'system')
      this.conversationHistory.unshift({ role: 'system', content: fullPrompt })
    } catch (err) {
      logger.warn('AgentEngine', 'Failed to refresh dynamic system prompt:', err)
    }
  }

  /** R9: 子代理 system 应继承的指令段(项目指令+skills+memory)。 */
  public getSubagentContextSections(): string {
    return this.subagentContextSections
  }

  /** R9: 子代理终态通知入队(由 SubagentManager.notifyTerminal 接线)。 */
  public queueSubagentNotification(text: string): void {
    this.subagentNotificationQueue.push(text)
  }

  /** R9: 取走全部排队通知为 user 消息(query drainPendingInput/turn 冲刷共用)。 */
  public takeSubagentNotifications(): LLMMessage[] | undefined {
    if (this.subagentNotificationQueue.length === 0) return undefined
    const drained = this.subagentNotificationQueue.splice(0, this.subagentNotificationQueue.length)
    return drained.map((text) => ({ role: 'user' as const, content: text }))
  }

  private initSystemPrompt() {
    this.conversationHistory = [
      {
        role: 'system',
        content: this.getBaseSystemPrompt()
      }
    ]
  }

  getToolRegistry(): ToolRegistry {
    return this.toolRegistry
  }

  getOrchestrator(): ToolOrchestrator {
    return this.orchestrator
  }

  getStatus(): AgentStatus {
    return this.status
  }

  public getFileHistoryTracker(): FileHistoryTracker {
    return this.fileHistoryTracker
  }

  public getWorkspaceRoot(): string {
    return this.workspaceRoot
  }

  public getConversationHistory(): LLMMessage[] {
    return [...this.conversationHistory]
  }

  public setConversationHistory(history: LLMMessage[]): void {
    const hasSystem = history.some((m) => m.role === 'system')
    if (hasSystem) {
      this.conversationHistory = sanitizeConversationHistory([...history])
    } else {
      const systemMsg = this.conversationHistory.find((m) => m.role === 'system')
      this.conversationHistory = sanitizeConversationHistory(
        systemMsg ? [systemMsg, ...history] : [...history]
      )
    }
  }

  private setStatus(status: AgentStatus, message?: string) {
    this.status = status
    this.emitEvent({ type: 'status_change', status, message })
  }

  private emitEvent(event: AgentEvent) {
    this.emit('event', event)
  }

  /**
   * 构造压缩器。工具 schema 随每次请求发送，故把其 token 估算接入阈值
   * （懒求值：MCP 工具后续注册也能反映）。
   */
  private buildCompactor(): ContextCompactor {
    return new ContextCompactor({
      llmProvider: this.provider,
      contextWindowTokens: this.resolvedContextWindowTokens,
      postTurnCompactThresholdPercent: this.runtimeOptions.postTurnCompactThresholdPercent,
      toolsTokenEstimate: () => estimateToolsTokens(this.toolRegistry.getAllTools()),
    })
  }

  private buildMemoryExtractor(args: {
    memoryManager: MemoryManager
    llmProvider?: ILLMProvider
    onMemoryUpdated?: (item: { filename: string; name: string; type: string }) => void
  }) {
    return new MemoryExtractor({ ...args, mode: this.memoryExtraction })
  }

  setProvider(provider: ILLMProvider) {
    this.provider = provider
    this.compactor = this.buildCompactor()
    this.memoryExtractor = this.buildMemoryExtractor({
      memoryManager: this.memoryManager,
      llmProvider: this.provider,
      onMemoryUpdated: (item) => {
        this.emitEvent({
          type: 'memory_updated',
          filename: item.filename,
          name: item.name,
          memoryType: item.type
        })
      }
    })
  }

  setWorkspaceRoot(root: string) {
    this.workspaceRoot = root
    this.memoryManager = new MemoryManager({ workspaceRoot: root, customMemoryDir: this.runtimeOptions.customMemoryDir, autoMemoryEnabled: this.runtimeOptions.memoryPolicy?.autoMemoryEnabled, sources: buildMemoryDirectorySources(this.runtimeOptions.memoryPolicy?.autoMemoryDirectory) })
    this.memoryJobStore = new MemoryJobStore(this.runtimeOptions.memoryJobStorePath ?? path.join(path.dirname(this.memoryManager.getMemoryDir()), 'memory-jobs.json'))
    this.projectInstructions = new ProjectInstructions(root, {
      largeContext: (this.resolvedContextWindowTokens ?? 0) >= 1_000_000
    })
    this.sandboxGuard = new SandboxGuard({
      workspaceRoot: root,
      additionalAllowedPaths: this.nativeProjectMemoryDisabled ? [] : [this.memoryManager.getMemoryDir()],
      ...(this.nativeProjectMemoryDisabled
        ? { deniedPaths: [this.memoryManager.getMemoryDir()] }
        : {}),
    })
    this.memoryExtractor = this.buildMemoryExtractor({
      memoryManager: this.memoryManager,
      llmProvider: this.provider,
      onMemoryUpdated: (item) => {
        this.emitEvent({
          type: 'memory_updated',
          filename: item.filename,
          name: item.name,
          memoryType: item.type
        })
      }
    })
    if (this.runtimeOptions.desktopRuntime && !this.nativeProjectMemoryDisabled) this.buildHousekeeping()
  }

  private buildHousekeeping(): void {
    if (this.nativeProjectMemoryDisabled) return
    const previous = this.housekeeping
    if (previous) {
      const retiring = previous.dispose()
      this.addDisposer(() => retiring)
    }
    this.housekeeping = new MemoryHousekeeping({
      sessionId: this.runtimeOptions.sessionId || '',
      workspaceRoot: this.workspaceRoot,
      memoryManager: this.memoryManager,
      transcriptDir: this.runtimeOptions.transcriptDir,
      policy: this.runtimeOptions.memoryPolicy,
      // Codex start.rs is_non_root_agent 守卫：仅根会话引擎触发抽取/整合
      // （SubagentEngine 不接 housekeeping，这里显式固化该不变量）。
      rootSession: true,
      hasExternalContext: () => this.hasExternalMcpContext(),
      listOtherSessionsTouchedSince: this.runtimeOptions.listOtherSessionsTouchedSince,
      jobStore: this.memoryJobStore,
      runner: createRestrictedMemoryForkRunner({
        getProvider: () => this.provider,
        getToolRegistry: () => this.toolRegistry,
        workspaceRoot: this.workspaceRoot,
        sessionId: this.runtimeOptions.sessionId || '',
      }),
      onSaved: (paths) => {
        this.memoryManager.invalidateCache()
        for (const filePath of paths) this.emitEvent({ type: 'memory_updated', filename: filePath, name: path.basename(filePath), memoryType: 'memory' })
      },
      onError: (error, kind) => logger.warn('AgentEngine', `Memory ${kind} failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    void this.housekeeping.recoverPendingJobs().catch(error => logger.warn('AgentEngine', `Memory job recovery failed: ${error instanceof Error ? error.message : String(error)}`))
  }

  /** Called by the Host after the completed foreground turn has been persisted. */
  public afterTurn(): Promise<void> {
    const snapshot = this.pendingAfterTurn
    this.pendingAfterTurn = undefined
    if (this.nativeProjectMemoryDisabled || !snapshot || this.disposed || !this.housekeeping) return Promise.resolve()
    return this.housekeeping.afterTurn(snapshot.messages, { mainMemoryWrites: snapshot.mainMemoryWrites })
  }

  private mcpContextCache: { at: number; value: boolean } | null = null
  /** disable_on_external_context 对齐：MCP server 存在性检查（60s 缓存，供 housekeeping 防污染门控）。 */
  private hasExternalMcpContext(): boolean {
    const now = Date.now()
    if (!this.mcpContextCache || now - this.mcpContextCache.at > 60_000) {
      try {
        const { servers } = loadMcpConfig(this.workspaceRoot, ['project', 'user'])
        this.mcpContextCache = { at: now, value: servers.length > 0 }
      } catch {
        this.mcpContextCache = { at: now, value: false }
      }
    }
    return this.mcpContextCache.value
  }

  public addDisposer(disposer: () => void | Promise<void>): void { this.disposers.add(disposer) }

  public dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true
    this.abort()
    this.disposal = (async () => {
      await this.activeRun?.catch(() => undefined)
      await this.housekeeping?.dispose()
      await Promise.allSettled([...this.disposers].map((disposer) => Promise.resolve().then(disposer)))
      this.disposers.clear()
      this.removeAllListeners()
    })()
    return this.disposal
  }

  public getProvider(): ILLMProvider {
    return this.provider
  }

  public getSlashDispatcher(): SlashCommandDispatcher {
    return this.slashDispatcher
  }

  public getMemoryManager(): MemoryManager {
    return this.memoryManager
  }

  public getProjectInstructions(): ProjectInstructions {
    return this.projectInstructions
  }

  public getCompactor(): ContextCompactor {
    return this.compactor
  }

  /** 累计 provider 回传的 token 用量（缓存命中率统计）。 */
  private recordTokenUsage(event: { promptTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }): void {
    const prompt = Math.max(0, event.promptTokens || 0)
    const read = Math.max(0, event.cacheReadTokens ?? 0)
    this.cacheStats.inputTokens += prompt
    this.cacheStats.cacheReadTokens += read
    this.cacheStats.cacheWriteTokens += Math.max(0, event.cacheWriteTokens ?? 0)
    this.cacheStats.requestCount += 1
    this.cacheStats.latestHitRate = prompt > 0 ? read / prompt : null
    // 实时下发（每次模型响应后刷新用量环/弹层）
    this.emitEvent({ type: 'context_usage', usage: this.getContextUsage() })
  }

  /** 上下文容量快照（分来源用量 + 已用/窗口 + 缓存命中统计），供 UI 弹层展示。 */
  public getContextUsage(): ContextUsage {
    const sections = this.lastPromptSections
    const usage = buildContextUsage({
      windowTokens: this.resolvedContextWindowTokens,
      baseSystemPrompt: sections?.base ?? '',
      projectInstructions: sections?.instructions ?? '',
      skills: sections?.skills ?? '',
      memory: sections?.memory ?? '',
      history: this.conversationHistory,
      tools: this.toolRegistry.getAllTools()
    })
    if (this.cacheStats.requestCount === 0) return usage
    return {
      ...usage,
      cache: {
        hitRate: this.cacheStats.inputTokens > 0 ? this.cacheStats.cacheReadTokens / this.cacheStats.inputTokens : null,
        totalInputTokens: this.cacheStats.inputTokens,
        totalCacheReadTokens: this.cacheStats.cacheReadTokens,
        totalCacheWriteTokens: this.cacheStats.cacheWriteTokens,
        latestHitRate: this.cacheStats.latestHitRate,
        requestCount: this.cacheStats.requestCount
      }
    }
  }

  public getMemoryExtractor(): MemoryExtractor {
    return this.memoryExtractor
  }

  public getPermissionEngine(): PermissionEngine {
    return this.permissionEngine
  }

  /** G3/T5: effective MCP allowlist (undefined = legacy, empty Set = deny-all). */
  public getAllowedMcpToolNames(): ReadonlySet<string> | undefined {
    return this.allowedMcpToolNames
  }

  /** G3/T5: effective skill allowlist (undefined = legacy, empty Set = deny-all). */
  public getAllowedSkills(): ReadonlySet<string> | undefined {
    return this.allowedSkills
  }

  /** Codex 会话级批准缓存（query 循环 HITL 前置检查用）。 */
  public getApprovalStore(): ApprovalStore {
    return this.codexApprovalStore
  }

  /** Stable cache identity shared by this root session and its subagents. */
  public getPromptCacheKey(sessionId?: string): string | undefined {
    const id = sessionId ?? this.runtimeOptions.sessionId
    return id ? `nexus:${id}` : undefined
  }

  public getSandboxGuard(): SandboxGuard {
    return this.sandboxGuard
  }

  public getToolSearchManager(): ToolSearchManager {
    return this.toolSearchManager
  }

  /**
   * R7 MCP：turn 开始时的 tools/list_changed 刷新回调（由 createDefaultAgentEngine
   * 注入 McpManager.refreshIfChanged；签名 diff 后重注册，避免 mid-turn 工具集抖动）。
   */
  private mcpRefresher: (() => Promise<void>) | undefined

  public setMcpRefresher(refresher: (() => Promise<void>) | undefined): void {
    this.mcpRefresher = refresher
  }

  /** R7：自定义 slash 命令 allowed-tools 的 turn 级白名单。 */
  private turnToolAllowlist: Set<string> | undefined
  private readonly baseToolAllowlist: Set<string> | undefined
  private readonly catsPermissionMode?: import('../../cats/CatsPermissionPolicy').CatsPermissionMode
  private readonly allowedMcpToolNames?: ReadonlySet<string>
  private readonly readOnlyMcpToolNames?: ReadonlySet<string>
  private readonly allowedSkills?: ReadonlySet<string>
  private executionContext: { catId?: string; runId?: string } = {}

  /** Per-turn Cats execution identity; set by AgentHost before each run. */
  public setExecutionContext(ctx: { catId?: string; runId?: string }): void {
    this.executionContext = {
      catId: typeof ctx.catId === 'string' && ctx.catId.trim() ? ctx.catId.trim() : undefined,
      runId: typeof ctx.runId === 'string' && ctx.runId.trim() ? ctx.runId.trim() : undefined
    }
  }

  public setWorkspaceContext(ctx: import('@shared/agentHostProtocol').HostWorkspaceContext): void {
    this.permissionEngine.setWorkspaceContext(ctx)
  }

  /** 自动化任务回合级写禁令（deny 压过 bypass；仅 cron 会话引擎使用，回合结束清除）。 */
  addSessionWriteDeny(toolNames: string[]): void {
    for (const tool of toolNames) this.permissionEngine.addRule({ ruleStr: tool, behavior: 'deny', source: 'session' })
  }
  clearSessionWriteDeny(toolNames: string[]): void {
    for (const tool of toolNames) this.permissionEngine.removeRule(tool, 'session')
  }
  /** 自动化「只读」任务硬门（能力维度）：写类工具与不可证只读命令 fail-closed，回合结束清除。 */
  setSessionReadOnly(v: boolean): void {
    this.permissionEngine.setSessionReadOnly(v)
  }
  /** cron 会话闸门（A7/AUTO-004）：无人值守会话禁操自动化注册表生命周期，回合结束清除。 */
  setSessionCronContext(v: boolean): void {
    // 无人值守标记同时驱动 hideInteractiveTools：cron 回合不向模型广告交互工具
    this.sessionUnattended = v
    this.permissionEngine.setSessionCronContext(v)
  }

  /** AUTO-005：cron allow 档写入边界（无人值守），透传 PermissionEngine；回合结束由宿主传 null 清除 */
  setSessionCronWriteBoundary(roots: string[] | null): void {
    this.permissionEngine.setSessionCronWriteBoundary(roots)
  }
  /** 自动化任务级回合上限（Batch 2）：钳 [1,100]，回合结束由宿主重置为默认。 */
  setMaxSteps(n: number): void {
    this.maxSteps = Math.max(1, Math.min(100, Math.floor(n)))
  }

  abort() {
    logger.warn('AgentEngine', 'Agent execution aborted by user')
    if (this.currentAbortController) {
      this.currentAbortController.abort()
      this.currentAbortController = undefined
    }
    // Reject any pending approvals
    for (const [id, item] of this.pendingApprovals.entries()) {
      item.resolve({ approved: false })
      this.pendingApprovals.delete(id)
    }
    this.earlyResponses.clear()
    this.setStatus('idle', 'Agent execution was aborted.')
  }

  respondApproval(
    requestId: string,
    approved: boolean,
    reason?: string,
    updatedInput?: Record<string, unknown>,
    decision?: ApprovalVerdict['decision'],
    rulePrefix?: string[]
  ) {
    const verdict: ApprovalVerdict = {
      approved, updatedInput, decision, rulePrefix,
      ...(!approved && typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 2000) } : {}),
    }
    const pending = this.pendingApprovals.get(requestId)
    if (pending) {
      pending.resolve(verdict)
      this.pendingApprovals.delete(requestId)
    } else {
      this.earlyResponses.set(requestId, verdict)
    }
  }

  private async handleApprovalRequired(request: ApprovalRequest): Promise<ApprovalVerdict> {
    if (this.permissionMode === 'bypass' && !this.catsPermissionMode) {
      return { approved: true }
    }
    const early = this.earlyResponses.get(request.id)
    if (early) {
      this.earlyResponses.delete(request.id)
      return early
    }
    return new Promise<ApprovalVerdict>((resolve) => {
      this.pendingApprovals.set(request.id, { resolve })
    })
  }

  /** Rebind persisted subagents to the current host's approval UI. */
  public requestApproval(request: ApprovalRequest): Promise<ApprovalVerdict> {
    return this.handleApprovalRequired(request)
  }

  /** The host authenticates the run and validates images before synchronous admission. */
  public steer({ id, prompt, images }: { id: string; prompt: string; images?: LLMImage[] }): boolean {
    const turn = this.steering
    if (!turn?.accepting || this.disposed || !this.currentAbortController || this.currentAbortController.signal.aborted) return false
    if (!id.trim() || (!prompt.trim() && !images?.length) || turn.ids.has(id) || turn.ids.size >= MAX_STEERS_PER_RUN) return false
    turn.ids.add(id)
    turn.pending.push({
      role: 'user',
      content: prompt,
      ...(images?.length ? { images: images.map(image => ({ ...image })) } : {})
    })
    return true
  }

  /**
   * G3/T5: when allowedSkills is configured, intercept `/skill` before the
   * generic slash dispatcher (which is outside this task's ownership and has
   * no allowlist knowledge). Listing only shows allowed skills, and rewrite
   * targets are restricted to allowed skills; no unauthorized names leak.
   */
  private tryDispatchAllowedSkillSlash(input: string): SlashCommandResult | undefined {
    if (this.allowedSkills === undefined) return undefined
    const trimmed = input.trim()
    if (!trimmed.startsWith('/')) return undefined
    const spaceIndex = trimmed.search(/\s/)
    const command = (spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)).toLowerCase()
    if (command !== '/skill') return undefined
    const rest = spaceIndex === -1 ? '' : trimmed.slice(spaceIndex + 1).trim()
    const { skills } = discoverSkills(this.workspaceRoot, { force: true })
    const allowed = skills.filter((skill) => this.allowedSkills!.has(skill.name))
    const parts = rest.split(/\s+/).filter(Boolean)
    if (parts.length === 0) {
      if (allowed.length === 0) {
        return { handled: true, output: 'No allowed skills are available for this session.' }
      }
      const lines = allowed.map(
        (s) =>
          `- ${s.name}: ${s.description}${s.whenToUse ? ` - ${s.whenToUse}` : ''} (${s.scope})`
      )
      return { handled: true, output: ['### Available Skills', ...lines].join('\n') }
    }
    const skillName = parts[0]
    const task = parts.slice(1).join(' ')
    const target = allowed.find((s) => s.name.toLowerCase() === skillName.toLowerCase())
    if (!target) {
      return { handled: true, output: 'The requested skill is not available or not allowed.' }
    }
    return {
      handled: false,
      rewrite: `First call the \`Skill\` tool with skill "${target.name}" to load its instructions, then follow them to complete the task${task ? `: ${task}` : '.'}`,
    }
  }

  public run(userPrompt: string, options?: { sessionId?: string; initialMessages?: LLMMessage[]; images?: import('../providers/LLMProvider').LLMImage[] }): Promise<QueryTerminal> {
    if (this.disposed) return Promise.reject(new Error('Agent engine has been disposed'))
    if (this.activeRun) {
      if (this.status !== 'awaiting_confirmation') return Promise.reject(new Error(`Agent is already busy with status: ${this.status}`))
      this.abort()
      return this.activeRun.then(() => this.run(userPrompt, options))
    }
    const work = this.runTurn(userPrompt, options)
    this.activeRun = work
    void work.finally(() => {
      if (this.activeRun === work) {
        this.activeRun = undefined
        this.steering = undefined
      }
    }).catch(() => undefined)
    return work
  }

  private async runTurn(
    userPrompt: string,
    options?: {
      sessionId?: string
      initialMessages?: LLMMessage[]
      images?: import('../providers/LLMProvider').LLMImage[]
    }
  ): Promise<QueryTerminal> {
    // 每用户回合复位"本回合已提醒"(第二轮审查:此前放在 afterTurn,而 afterTurn 只在
    // reason==='completed' 时由 host 调用——abort/error/max_turns 或非 host 嵌入(server
    // gateway / 直接 run)会永久不再提醒)
    this.todoNudge.sentThisTurn = false
    this.pendingAfterTurn = undefined
    this.mainMemoryWrites = false
    this.turnToolAllowlist = undefined
    if (this.status === 'awaiting_confirmation') {
      logger.warn('AgentEngine', 'Agent was awaiting confirmation, auto-aborting previous turn to accept new prompt')
      this.abort()
    } else if (this.status !== 'idle' && this.status !== 'completed' && this.status !== 'error') {
      throw new Error(`Agent is already busy with status: ${this.status}`)
    }

    // Intercept slash commands
    if (userPrompt.trim().startsWith('/')) {
      const trimmedSlash = userPrompt.trim()
      const spaceIndex = trimmedSlash.search(/\s/)
      const slashCommand = (spaceIndex === -1 ? trimmedSlash : trimmedSlash.slice(0, spaceIndex)).toLowerCase()
      let slashRes: SlashCommandResult
      if (this.nativeProjectMemoryDisabled && slashCommand === '/memory') {
        // J3A2: Cats runs never expose native project memory, including read-only
        // `/memory` (also blocks parameterized forms before dispatcher access).
        slashRes = { handled: true, output: 'Native project memory is disabled in Cats sessions.' }
      } else {
        // G3/T5: when allowedSkills is active, /skill and /skill <name> must not
        // list or rewrite unauthorized skills (SlashCommandDispatcher has no allowlist).
        slashRes =
          this.tryDispatchAllowedSkillSlash(userPrompt) ??
          (await this.slashDispatcher.dispatch(userPrompt))
        if (this.nativeProjectMemoryDisabled && slashCommand === '/help' && slashRes.handled && slashRes.output) {
          // J3A2 (optional): hide the unavailable /memory entry in cats help output.
          slashRes = {
            ...slashRes,
            output: slashRes.output
              .split('\n')
              .filter((line) => !line.includes('`/memory`'))
              .join('\n'),
          }
        }
      }
      if (slashRes.handled) {
        const reply = slashRes.output || ''
        this.conversationHistory.push({ role: 'user', content: userPrompt })
        this.conversationHistory.push({ role: 'assistant', content: reply })
        // CM-2.1 扩展（对齐 cc-haha runPostCompactCleanup 的集中式清理）：
        // /compact 等命令会重写历史，压缩后重刷记忆/指令快照，避免陈旧 system。
        this.memoryManager.invalidateCache()
        await this.refreshSystemPrompt()
        this.emitEvent({ type: 'message_delta', delta: reply })
        this.setStatus('completed', 'Command executed.')
        return {
          reason: 'completed',
          messages: this.conversationHistory
        }
      }
      // R7：自定义命令 / /skill <name> 重写为普通 prompt 继续 turn（zcode 语义），
      // allowed-tools frontmatter 生成本 turn 的工具白名单
      if (slashRes.rewrite !== undefined) {
        userPrompt = slashRes.rewrite
        this.turnToolAllowlist = slashRes.allowedTools ? new Set(slashRes.allowedTools) : undefined
      }
    }

    logger.info('AgentEngine', `Starting turn for user prompt: "${userPrompt.slice(0, 100)}" (${userPrompt.length} chars)`)

    this.currentAbortController = new AbortController()
    const signal = this.currentAbortController.signal
    this.steering = { accepting: this.maxSteps >= 1, pending: [], ids: new Set() }

    // R7 MCP：turn 开始时刷新收到 tools/list_changed 的 server（对齐 zcode refreshMcpToolsIfChanged）
    if (this.mcpRefresher) {
      await this.mcpRefresher().catch((err) =>
        logger.warn('AgentEngine', 'MCP tool list refresh failed:', err)
      )
    }

    if (options?.initialMessages && options.initialMessages.length > 0) {
      this.setConversationHistory(options.initialMessages)
    }

    // CM-2.x: 刷新放在 setConversationHistory 之后——否则带 system 的
    // initialMessages 会整体替换掉刚构建的 prompt（base+指令+skills+memory）。
    await this.refreshSystemPrompt()
    // 回合起始即下发一次上下文容量快照（含窗口/分来源用量），供用量环与弹层即时显示
    this.emitEvent({ type: 'context_usage', usage: this.getContextUsage() })

    // R9: 上回合遗留的子代理终态通知先于新 user 消息冲刷进历史(Codex V1
    // SubagentNotification inject-without-turn 语义——跨 turn 可见)。
    const pendingNotes = this.takeSubagentNotifications()
    if (pendingNotes) {
      this.conversationHistory.push(...pendingNotes)
    }

    this.conversationHistory.push({
      role: 'user',
      content: userPrompt,
      ...(options?.images?.length ? { images: options.images } : {})
    })

    this.conversationHistory = sanitizeConversationHistory(this.conversationHistory)

    // Two-stage Token Budget Compaction (1:1 with Claude Code)
    // Stage 1: Fast zero-LLM microcompaction of historical tool outputs
    let compactedThisTurn = false
    if (this.compactor.needsCompaction(this.conversationHistory)) {
      const microRes = this.compactor.microcompactToolResults(this.conversationHistory)
      if (microRes.compacted) {
        this.conversationHistory = microRes.messages
        compactedThisTurn = true
        logger.info('AgentEngine', `Microcompaction cleared ${microRes.clearedCount} tool results, saved ~${microRes.savedTokens} tokens`)
        this.emitEvent({ type: 'compacted', savedTokens: microRes.savedTokens })
      }
    }

    // Stage 2: Full LLM macro-compaction if still above threshold
    // （对齐 Codex PreTurn 触发点；失败保留原历史继续 turn——
    // "Post-turn compaction failed; preserving the completed turn" 同语义）
    if (this.compactor.needsCompaction(this.conversationHistory)) {
      const compactRes = await this.compactor.compactHistory(this.conversationHistory).catch((err) => {
        logger.warn('AgentEngine', 'Auto-compaction failed; preserving original history:', err)
        return undefined
      })
      if (compactRes?.compacted) {
        this.conversationHistory = compactRes.messages
        compactedThisTurn = true
        logger.info('AgentEngine', `Conversation compacted, saved ~${compactRes.savedTokens} tokens`)
        this.emitEvent({ type: 'compacted', savedTokens: compactRes.savedTokens })
      }
    }

    // CM-2.1（Claude Code v2.1.311 对齐）：压缩会重写历史，而 system prompt
    // （含 MEMORY.md / 项目指令快照）是在压缩前构建的——压缩后重刷一次，
    // 让模型看到的是磁盘上的最新内容而非陈旧快照。invalidateCache 强制重建
    // memory 段（不依赖 mtime 精度）；其余段幂等，未变时近乎零成本。
    if (compactedThisTurn) {
      this.memoryManager.invalidateCache()
      await this.refreshSystemPrompt()
    }

    // A tool may report before its queued start reaches us. Buffer by call,
    // publish only between its start and completion, never from terminal data.
    const runningTools = new Map<string, boolean>()
    const pendingProgress = new Map<string, string>()
    let progressTimer: ReturnType<typeof setTimeout> | undefined
    const flushProgress = (toolCallId: string) => {
      const chunk = pendingProgress.get(toolCallId)
      pendingProgress.delete(toolCallId)
      if (!chunk || !runningTools.get(toolCallId) || signal.aborted) return
      try {
        this.emitEvent({ type: 'tool_call_output', toolCallId, chunk })
      } catch (error) {
        logger.warn('AgentEngine', 'Tool progress listener failed', error)
      }
    }
    const effectiveToolAllowlist = this.baseToolAllowlist && this.turnToolAllowlist
      ? new Set([...this.baseToolAllowlist].filter((t) => this.turnToolAllowlist!.has(t)))
      : (this.turnToolAllowlist ?? this.baseToolAllowlist)
    this.permissionEngine.setToolAllowlist(effectiveToolAllowlist)

    const queryStream = query({
      messages: this.conversationHistory,
      toolRegistry: this.toolRegistry,
      orchestrator: this.orchestrator,
      provider: this.provider,
      workspaceRoot: this.workspaceRoot,
      sessionId: options?.sessionId ?? this.runtimeOptions.sessionId,
      executionScopeId: this.executionContext.catId ?? this.runtimeOptions.executionScopeId,
      executionRunId: this.executionContext.runId ?? this.runtimeOptions.executionRunId,
      toolSearchManager: this.toolSearchManager,
      toolAllowlist: effectiveToolAllowlist,
      hideInteractiveTools: this.sessionUnattended,
      autoCompact: { compactor: this.compactor },
      fileHistoryTracker: this.fileHistoryTracker,
      permissionMode: this.permissionMode,
      permissionEngine: this.permissionEngine,
      approvalStore: this.codexApprovalStore,
      promptCacheKey: this.getPromptCacheKey(options?.sessionId),
      preservePromptPrefix: true,
      agentPath: '/root',
      sandboxGuard: this.sandboxGuard,
      docConflict: this.docConflict,
      getPermissionMode: () => this.permissionMode,
      setPermissionMode: (mode) => this.setPermissionMode(mode),
      maxTurns: this.maxSteps,
      signal,
      steering: this.steering,
      // R9: 子代理终态通知在模型请求边界注入(turn 内完成的子代理,父模型
      // 无需轮询即可感知;队列空时零影响)。task-list 简单提醒在 query 循环内判定。
      drainPendingInput: () => this.takeSubagentNotifications(),
      todoNudge: this.todoNudge,
      onApprovalRequired: (req) => this.handleApprovalRequired(req),
      onToolProgress: (id, chunk) => {
        if (signal.aborted || this.currentAbortController?.signal !== signal || runningTools.get(id) === false) return
        if (!id || typeof chunk !== 'string' || !chunk) return
        // Browser and subagent progress callbacks each describe one activity.
        const line = chunk.endsWith('\n') ? chunk : chunk + '\n'
        pendingProgress.set(id, appendToolProgress(pendingProgress.get(id), line))
        progressTimer ??= setTimeout(() => {
          progressTimer = undefined
          for (const key of pendingProgress.keys()) flushProgress(key)
        }, 50)
      },
      onTerminalOutput: (chunk) => {
        this.emitEvent({ type: 'terminal_output', chunk })
      }
    })

    let terminal: QueryTerminal = {
      reason: 'error',
      messages: this.conversationHistory,
      error: 'Query terminated unexpectedly'
    }

    try {
      while (true) {
        const next = await queryStream.next()
        if (next.done) {
          terminal = next.value
          break
        }

        const event = next.value
        if (event.type === 'tool_call_start') runningTools.set(event.toolCall.id, true)
        if (event.type === 'tool_call_complete') {
          flushProgress(event.result.toolCallId)
          runningTools.set(event.result.toolCallId, false)
        }
        if (event.type === 'status_change') {
          this.status = event.status
        }
        if (event.type === 'token_usage') this.recordTokenUsage(event)
        this.emitEvent(event)
      }

      this.conversationHistory = terminal.messages

      if (terminal.reason === 'completed') {
        logger.info('AgentEngine', 'Turn completed successfully')
        this.setStatus('completed', 'Task finished successfully.')

        // Post-turn auto-compact（对齐 Codex CompactionPhase::PostTurn：turn 结束、无
        // pending 输入时按 postTurnCompactThresholdPercent 判定；默认 0=关闭；失败仅告警
        // 保留已完成回答——"Post-turn compaction failed; preserving"）。
        // force：调用方已用 postTurnThresholdReached 门控（独立于 auto limit 的更早阈值），
        // 跳过 compactHistory 内部的 tokenLimitReached 复查——对齐 turn.rs PostTurn 路径
        // 不复查 token_limit_reached 的语义。
        try {
          if (this.compactor.tokenStatus(this.conversationHistory).postTurnThresholdReached) {
            const postRes = await this.compactor.compactHistory(this.conversationHistory, { force: true })
            if (postRes.compacted) {
              this.conversationHistory = postRes.messages
              this.emitEvent({ type: 'compacted', savedTokens: postRes.savedTokens })
            }
          }
        } catch (err: any) {
          logger.warn('AgentEngine', 'Post-turn compaction failed; preserving the completed turn:', err?.message ?? err)
        }

        // Trigger background memory extraction (non-blocking).
        // J3A: Cats runs have no native project memory owner; never queue
        // desktop housekeeping or headless extraction for this profile.
        if (!this.nativeProjectMemoryDisabled) {
          if (this.runtimeOptions.desktopRuntime) {
            this.pendingAfterTurn = { messages: structuredClone(terminal.messages), mainMemoryWrites: this.mainMemoryWrites }
          } else if (this.runtimeOptions.memoryPolicy?.extractMemoriesEnabled !== false && !this.mainMemoryWrites) this.memoryExtractor.extractFromTurn(terminal.messages).catch((err) => {
            logger.warn('AgentEngine', `Background memory extraction error: ${err?.message || err}`)
          })
        }
      } else if (terminal.reason === 'aborted') {
        logger.warn('AgentEngine', 'Turn was aborted')
        this.setStatus('idle', 'Execution cancelled.')
      } else if (terminal.reason === 'max_turns') {
        logger.warn('AgentEngine', `Agent reached maximum step limit (${this.maxSteps})`)
        this.setStatus('error', `Agent reached maximum step limit (${this.maxSteps}). Halting.`)
      } else if (terminal.reason === 'error') {
        logger.error('AgentEngine', `Turn encountered error: ${terminal.error}`)
        this.setStatus('error', terminal.error || 'Agent encountered an error.')
      }

      // Record file history snapshot for rollback/undo (1:1 with Claude Code fileHistory)
      this.fileHistoryTracker.createSnapshot()

      return terminal
    } catch (err: any) {
      this.steering = undefined
      if (signal.aborted) {
        logger.warn('AgentEngine', 'Turn execution cancelled mid-flight')
        this.setStatus('idle', 'Execution cancelled.')
        return { reason: 'aborted', messages: this.conversationHistory }
      } else {
        logger.error('AgentEngine', `Agent run encountered unhandled error: ${err?.message || String(err)}`, err)
        this.setStatus('error', err?.message || String(err))
        this.emitEvent({ type: 'error', message: err?.message || String(err) })
        return { reason: 'error', messages: this.conversationHistory, error: err?.message || String(err) }
      }
    } finally {
      clearTimeout(progressTimer)
      pendingProgress.clear()
      runningTools.clear()
      this.currentAbortController = undefined
    }
  }
}
