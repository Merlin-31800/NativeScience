import { ToolRegistry } from '../../main/agent/tools/ToolRegistry'
import { ILLMProvider, LLMMessage } from '../../main/agent/providers/LLMProvider'
import { StreamingToolExecutor } from './StreamingToolExecutor'
import type { ToolOrchestrator } from './ToolOrchestrator'
import {
  AgentEvent,
  ApprovalRequest,
  ApprovalVerdict,
  PermissionMode,
  ToolCallPayload,
  ToolResultPayload
} from '../../shared/types'
import { sanitizeConversationHistory } from '../../main/agent/utils/messageSanitizer'
import { AiTimeoutError, providerIdleTimeoutMs } from '../../main/agent/utils/providerHttp'
import { resolveToolDescription } from '../../main/agent/utils/toolSchemas'
import type { PermissionEngine } from '../../main/agent/permissions/PermissionEngine'
import { ApprovalStore, appendAllowPrefixRule, canProposeExecpolicyAmendment, shellSplitLight } from '../../main/agent/permissions/codexPolicy'
import type { SandboxGuard } from '../../main/agent/sandbox/SandboxGuard'
import type { DocConflictDetector } from '../../main/agent/utils/docConflictDetector'
import { ToolSearchManager, buildSchemaNotSentHint } from '../../main/agent/tools/ToolSearchTool'
import { isCommandToolName } from '../../main/agent/utils/toolSchemas'
import * as nodePath from 'path'
import * as nodeOs from 'os'
import { isPictureEdit } from '../../shared/docxSelectionImage'
import { isDeepStrictEqual } from 'node:util'

export { sanitizeConversationHistory }

export interface QueryParams {
  messages: LLMMessage[]
  docConflict?: DocConflictDetector
  toolRegistry: ToolRegistry
  /** @deprecated Tool execution now runs through StreamingToolExecutor; kept for callers that still construct one. */
  orchestrator?: ToolOrchestrator
  provider: ILLMProvider
  workspaceRoot: string
  sessionId?: string
  toolSearchManager?: ToolSearchManager
  /** turn 级工具白名单（自定义 slash 命令的 allowed-tools frontmatter）。 */
  toolAllowlist?: Set<string>
  /** Set only by the desktop for one verified DOCX selection turn. */
  writingPath?: string
  /** Present only for an explicit standalone picture. Zero is the first block. */
  writingImageIndex?: number
  writingTextRange?: [number, number]
  /** 无人值守回合隐藏交互工具（requiresUserInteraction）：cron 会话无人可答，广告只会浪费一次调用。 */
  hideInteractiveTools?: boolean
  /**
   * turn 中自动压缩（对齐 Codex run_turn 的 MidTurn 触发点：每个采样步完成后判定；
   * 以及 ContextWindowExceeded 兜底：压缩后重试一次）。
   */
  autoCompact?: {
    compactor: {
      needsCompaction(messages: LLMMessage[]): boolean
      compactHistory(
        messages: LLMMessage[],
        options?: { force?: boolean }
      ): Promise<{ compacted: boolean; messages: LLMMessage[]; savedTokens: number }>
    }
  }
  fileHistoryTracker?: any
  permissionMode?: PermissionMode
  /** Mode read/write threading for in-tool mode switches (EnterPlanMode/ExitPlanMode). */
  getPermissionMode?: () => PermissionMode
  setPermissionMode?: (mode: PermissionMode) => void
  permissionEngine?: PermissionEngine
  /** Codex 会话级批准缓存（ApprovedForSession/execpolicy amendment 免重复询问）。 */
  approvalStore?: ApprovalStore
  /** Stable cache identity shared by the root session and spawned agents. */
  promptCacheKey?: string
  /** Full-history forks keep the inherited model-visible prefix stable. */
  preservePromptPrefix?: boolean
  /** Canonical task path exposed to recursive V2 spawn tools. */
  agentPath?: string
  agentId?: string
  reasoningEffort?: string
  serviceTier?: string
  sandboxGuard?: SandboxGuard
  maxTurns?: number
  signal?: AbortSignal
  onApprovalRequired?: (request: ApprovalRequest) => Promise<boolean | ApprovalVerdict>
  onTerminalOutput?: (chunk: string) => void
  onToolProgress?: (toolCallId: string, chunk: string) => void
  /**
   * Model-request boundary injection (1:1 with Codex "pending input is drained
   * into history before building the next model request"). Called once per loop
   * iteration before the model request is built; a non-empty return value is
   * appended to the conversation. Undefined (default) keeps behavior identical.
   */
  drainPendingInput?: () => LLMMessage[] | undefined
  /** Only explicit guidance can extend a no-tool response. Shared with this run's engine. */
  steering?: { pending: LLMMessage[]; accepting: boolean }
  /** task-list 提醒状态(调用方持有,跨回合累计);不传则不做提醒 */
  todoNudge?: TodoNudgeState
  /**
   * Live conversation snapshot for external observers (the server gateway uses
   * it as the fork_context parent-history source). Called on every loop
   * iteration that actually builds a model request (after pending input is
   * drained, never on the maxTurns-termination iteration); the delivered array
   * is a defensive shallow copy — state.messages is replaced, never mutated,
   * so published snapshots stay stable. Undefined (default) keeps behavior
   * identical.
   */
  onMessagesUpdated?: (messages: LLMMessage[]) => void
}

export type QueryState = {
  messages: LLMMessage[]
  turnCount: number
  transition?: string
}

/**
 * task-list 提醒状态：由调用方（AgentEngine，每会话一个实例）持有并跨回合复用，
 * 使计数跨回合累计（官方 "several turns" 语义）。
 */
export type TodoNudgeState = {
  /** 已扫描到的 messages 长度（跨回合累计；压缩后越界则重扫） */
  scanned: number
  /** 自上次清单使用/提醒以来的工具步数 */
  stepsSinceList: number
  /** 本会话是否用过清单工具（一旦为 true 永久静默） */
  usedList: boolean
  /** 本用户回合内是否已提醒过（避免长回合每 3 步重复打扰；每回合由调用方复位） */
  sentThisTurn: boolean
}

export type QueryTerminal = {
  reason: 'completed' | 'aborted' | 'max_turns' | 'error'
  messages: LLMMessage[]
  error?: string
}

/**
 * 1:1 with Claude Code yieldMissingToolResultBlocks:
 * Ensures all tool_calls produced by an assistant message have matching tool_results.
 * Prevents downstream API 400 errors (dangling tool_use) if execution was aborted mid-stream.
 */
export function compensateMissingToolResults(
  toolCalls: Array<{ id: string; name: string }>,
  completedToolCallIds: Set<string>,
  errorMessage = 'Execution cancelled by user.'
): { syntheticMessages: LLMMessage[]; syntheticEvents: AgentEvent[] } {
  const syntheticMessages: LLMMessage[] = []
  const syntheticEvents: AgentEvent[] = []

  for (const tc of toolCalls) {
    if (!completedToolCallIds.has(tc.id)) {
      const payload: ToolResultPayload = {
        toolCallId: tc.id,
        name: tc.name,
        error: errorMessage,
        isError: true,
      }
      syntheticEvents.push({
        type: 'tool_call_complete',
        result: payload,
      })
      syntheticMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(payload),
      })
      completedToolCallIds.add(tc.id)
    }
  }

  return { syntheticMessages, syntheticEvents }
}

/**
 * Backfills path-ish fields for OBSERVERS only (1:1 Claude Code
 * backfillObservableInput): tool_call_start events, the approval card and
 * permission rule matching see expanded absolute paths, so users approve
 * exactly what will be touched. Execution keeps the model's original input —
 * tools resolve paths against the workspace themselves and their result
 * strings stay stable.
 */
const OBSERVABLE_PATH_KEYS = ['file_path', 'filePath', 'dirPath', 'TargetFile', 'AbsolutePath', 'path']

export function expandObservablePath(value: string, workspaceRoot: string): string {
  if (!value || typeof value !== 'string') return value
  if (/^[a-z]+:\/\//i.test(value)) return value // URLs are not filesystem paths
  const TILDE_SLASH = '~/' // prettier-ignore
  if (value === '~' || value.startsWith(TILDE_SLASH) || value.startsWith('~' + String.fromCharCode(92))) {
    const rest = value.slice(1).replace(new RegExp('^[\\\\/]'), '')
    return rest ? nodePath.join(nodeOs.homedir(), rest) : nodeOs.homedir()
  }
  if (nodePath.isAbsolute(value)) return value
  return nodePath.resolve(workspaceRoot, value)
}

export function buildObservableArgs(
  args: Record<string, unknown>,
  workspaceRoot: string
): Record<string, unknown> {
  if (!args || typeof args !== 'object') return args
  let changed = false
  const out: Record<string, unknown> = { ...args }
  for (const key of OBSERVABLE_PATH_KEYS) {
    const v = out[key]
    if (typeof v === 'string' && v.length > 0) {
      const expanded = expandObservablePath(v, workspaceRoot)
      if (expanded !== v) {
        out[key] = expanded
        changed = true
      }
    }
  }
  return changed ? out : args
}

/**
 * query(): The core Agent iterative state machine (1:1 with Claude Code src/query.ts).
 * Driven by an AsyncGenerator while(true) loop with state = next assignments instead of recursion.
 *
 * Since P1 the tool phase runs through StreamingToolExecutor: tool_use blocks that
 * complete mid-stream (content_block_stop / response.output_item.done) start
 * executing while the model is still generating, with results yielded in arrival
 * order. The four gates (deferred-tool hint → sandbox → permission engine → HITL)
 * run inside the executor via the per-tool `gate` hook.
 */
export async function* query(params: QueryParams): AsyncGenerator<AgentEvent, QueryTerminal> {
  const selection = params.writingPath
  const imageIndex = params.writingImageIndex
  const textRange = params.writingTextRange
  const selectionPrompt = textRange && imageIndex === undefined
    ? 'Edit only the current selected text. Use filePath "@selection.docx" for all calls. First request docx_read_blocks with includeFormatting:true, fields:["font"], startBlockIndex:' + textRange[0] + ', endBlockIndex:' + textRange[1] +
      '. Check the returned formatting before editing. To change font size, use docx_apply_ops with one setFont op, target:{"scope":"selection"} and numeric fontSize in pt. Do not change other attributes. Never retry after denial, never use other tools, and report unsaved edits explicitly.'
    : imageIndex === undefined
    ? 'For this DOCX turn use only the registered docx_read_blocks with includeFormatting=true and docx_apply_ops with target.scope=selection. Use filePath @selection.docx. Check effective values before editing. Never try alternative tools. Report unchanged, unverified, and unsaved results explicitly.'
    : 'For this DOCX turn only one existing picture is selected. Use filePath @selection.docx. Read its layout with docx_read_blocks, includeFormatting=true, fields=["image"], startBlockIndex=endBlockIndex=' + imageIndex +
      '. Only if requested, use docx_apply_ops with one op, for example {"op":"setImageProperties","target":{"scope":"selection"},"widthCm":7,"keepAspect":true,"wrap":"square","align":"right"}. Always use keepAspect:true. Set only requested fields: widthCm (0.1–55.87), wrap (inline, square, tight, through, topAndBottom, behind, inFront) and/or align (left/center/right for inline, left/right for square/tight/through, center for topAndBottom, left for behind/inFront). Use dryRun=true at the top level to preview. Do not insert, replace, search, or try other tools. Report unchanged, unverified and unsaved results.'
  const writingTools = new Set(['docx_read_blocks', 'docx_apply_ops'])
  const attempts: Array<{ name: string; args: Record<string, unknown> }> = []
  let writingStopped = false
  function selectionError(name: string, args: Record<string, unknown>) {
    if (!selection || !writingTools.has(name)) return 'GRANT_DENIED'
    if (typeof args?.filePath !== 'string' || !args.filePath.trim()) return 'INVALID_INPUT'
    const file = nodePath.resolve(params.workspaceRoot, args.filePath)
    if (nodePath.relative(selection, file) !== '') return 'WRONG_DOCUMENT'
    if (imageIndex !== undefined) {
      if (!Number.isSafeInteger(imageIndex) || imageIndex < 0) return 'NO_ANCHOR'
      const { filePath: _file, ...request } = args
      if (name === 'docx_read_blocks') {
        return isDeepStrictEqual(request, {
          startBlockIndex: imageIndex, endBlockIndex: imageIndex, includeFormatting: true, fields: ['image'],
        }) ? null : 'UNSUPPORTED_RANGE'
      }
      return isPictureEdit(request) ? null : 'UNSUPPORTED_RANGE'
    }
    if (Array.isArray(args.fields) && args.fields.includes('image')) return 'NO_ANCHOR'
    if (name === 'docx_read_blocks') return args.includeFormatting === true ? null : 'GRANT_DENIED'
    if (!Array.isArray(args.ops) || !args.ops.length) return 'INVALID_INPUT'
    return args.ops.every(op =>
      op?.target?.scope === 'selection' && ['setFont', 'setThreeLineTable'].includes(op.op))
      ? null : 'UNSUPPORTED_RANGE'
  }
  const maxTurns = params.maxTurns ?? 25
  const signal = params.signal
  let contextOverflowRetried = false

  let state: QueryState = {
    messages: sanitizeConversationHistory([...params.messages]),
    turnCount: 1,
    transition: undefined,
  }

  while (true) {
    // After a terminal receipt, allow one explanation with no tools. A provider
    // ignoring the empty tool list must not consume the rest of the turn budget.
    const summaryOnly = !!selection && writingStopped
    if (signal?.aborted) {
      return { reason: 'aborted', messages: state.messages }
    }

    // Model-request boundary: drain queued input into history before building
    // the next request (Codex turn.rs semantics). No-op unless a drain hook is
    // provided (subagent mailboxes use this).
    if (params.drainPendingInput) {
      const pending = params.drainPendingInput()
      if (pending && pending.length > 0) {
        state = { ...state, messages: [...state.messages, ...pending] }
      }
    }

    // Task list 简单提醒：状态由调用方持有（AgentEngine 每会话一个），因此计数**跨回合累计**，
    // 与官方 "when Claude hasn't touched it for several turns" 一致——长任务拆成多个用户回合
    // 也会累计到阈值。关闭：①会话内用过清单工具（永久静默）②NEXUS_DISABLE_TODO_NUDGE=1
    // ③已达 maxTurns（不注入，避免留下无应答的孤立 user 消息）。
    if (!selection && params.todoNudge && process.env.NEXUS_DISABLE_TODO_NUDGE !== '1'
      && state.turnCount <= maxTurns && params.toolRegistry.getTool('TodoWrite')) {
      const nudge = params.todoNudge
      // 压缩会整体替换 messages → 索引越界时重扫
      if (nudge.scanned > state.messages.length) nudge.scanned = 0
      for (const message of state.messages.slice(nudge.scanned)) {
        if (message.role !== 'assistant' || !message.tool_calls) continue
        for (const call of message.tool_calls) {
          // 已用任一清单工具(TodoWrite 或 Task 四件套的写操作)即视为"已触碰任务清单"
          if (['TodoWrite', 'TaskCreate', 'TaskUpdate'].includes(call.function?.name ?? '')) nudge.usedList = true
          else nudge.stepsSinceList += 1
        }
      }
      nudge.scanned = state.messages.length
      if (!nudge.usedList && !nudge.sentThisTurn && nudge.stepsSinceList >= 3) {
        nudge.stepsSinceList = 0
        nudge.sentThisTurn = true
        state = {
          ...state,
          messages: [
            ...state.messages,
            {
              role: 'user',
              content:
                "The task list tools haven't been used yet. This task clearly involves multiple steps - " +
                'call TodoWrite (or TaskCreate) now to create a task list, then keep it updated (mark each task completed ' +
                "immediately after finishing it). Make sure that you NEVER mention this reminder to the user.",
            },
          ],
        }
        nudge.scanned = state.messages.length
      }
    }

    const { turnCount } = state
    let messages = state.messages

    if (turnCount > maxTurns) {
      if (params.steering) params.steering.accepting = false
      yield {
        type: 'error',
        message: `Agent reached maximum step limit (${maxTurns}). Halting.`,
      }
      return { reason: 'max_turns', messages }
    }

    // Keep the existing snapshot timing for subagents and gateway forks.
    if (!params.steering) params.onMessagesUpdated?.([...messages])

    // Mid-turn auto-compact（对齐 Codex turn.rs:616-740：每个采样步完成后、下一步采样前，
    // needs_follow_up 时判定 token_limit_reached 并压缩；无轮次节流，靠压缩后用量骤降收敛）
    if (params.autoCompact && turnCount > 1 && params.autoCompact.compactor.needsCompaction(messages)) {
      const compacted = await params.autoCompact.compactor.compactHistory(messages).catch(() => undefined)
      if (compacted?.compacted) {
        yield { type: 'compacted', savedTokens: compacted.savedTokens }
        state = { messages: compacted.messages, turnCount, transition: 'next_turn' }
        continue
      }
      // 压缩失败：保留原历史继续采样（对齐 "Post-turn compaction failed; preserving"）
    }

    yield {
      type: 'status_change',
      status: 'thinking',
      message: `Turn ${turnCount}/${maxTurns}: Analyzing and generating response...`,
    }

    // Compaction and event delivery can yield control. Collect guidance only now,
    // once all tool replies are paired and the next request can actually run.
    if (signal?.aborted) return { reason: 'aborted', messages }
    if (params.steering) {
      if (turnCount + 1 > maxTurns) params.steering.accepting = false
      if (params.steering.pending.length) messages = [...messages, ...params.steering.pending.splice(0)]
      params.onMessagesUpdated?.([...messages])
    }

    const activeTools = (
      params.toolSearchManager
        ? params.toolRegistry.getActiveTools(params.toolSearchManager.discoveredToolNames)
        : params.toolRegistry.getAllTools()
    ).filter((tool) => (!selection || (!writingStopped && writingTools.has(tool.name)))
      && (!params.toolAllowlist || params.toolAllowlist.has(tool.name))
      && (!params.hideInteractiveTools || !tool.requiresUserInteraction))

    // --- Streaming turn plumbing: event queue + wake (1:1 with Claude Code's
    // race-loop between stream chunks, tool completions and permission requests) ---
    const eventQueue: AgentEvent[] = []
    let wakeResolve: (() => void) | undefined
    const wake = () => {
      const r = wakeResolve
      wakeResolve = undefined
      r?.()
    }
    const waitForWake = () => new Promise<void>((resolve) => { wakeResolve = resolve })
    const pushEvent = (event: AgentEvent) => {
      eventQueue.push(event)
      wake()
    }
    const onAbort = () => wake()
    signal?.addEventListener('abort', onAbort)

    const toolResultMessages: LLMMessage[] = []
    const completedToolCallIds = new Set<string>()
    const addedToolCallIds = new Set<string>()
    const addedSpecs = new Map<string, { id: string; name: string }>()
    let forwardedThinkingChars = 0
    let forwardedContentChars = 0
    let streamedContent = ''
    let emittedToolExecuting = false
    let executionError: string | undefined

    const recordResult = (res: ToolResultPayload) => {
      if (selection) {
        if (res.isError) writingStopped = true
        else if (res.name === 'docx_apply_ops') {
          try {
            const ack = JSON.parse(res.output ?? '')
            if (ack.stop === true || !['preview','verified'].includes(ack.status)) writingStopped = true
            if (ack.status === 'verified' && ack.mutated === true) attempts.length = 0
          } catch { writingStopped = true }
        }
      }
      completedToolCallIds.add(res.toolCallId)
      // 1:1 Claude Code modifiedNote: teach the model its input was user-edited.
      // Exactly once on each side: the event payload (UI) gets it appended here;
      // the model-facing message is built from the pre-append value.
      const modifiedNote = userModifiedIds.has(res.toolCallId)
        ? '\n[Note: user modified the tool input during approval]'
        : ''
      const modelSideContent = res.isError
        ? res.error || 'Unknown error'
        : res.output || 'Success'
      if (modifiedNote && !res.isError && res.output) {
        res.output += modifiedNote
      }
      const toolContent = res.content?.map((block) =>
        block.type === 'text' && modifiedNote ? { ...block, text: block.text + modifiedNote } : block
      )
      toolResultMessages.push({
        role: 'tool',
        tool_call_id: res.toolCallId,
        content: modelSideContent + modifiedNote,
        ...(toolContent?.length ? { toolContent } : {}),
      })
    }

    const markAdded = (id: string, name: string) => {
      addedToolCallIds.add(id)
      addedSpecs.set(id, { id, name })
    }
    const userModifiedIds = new Set<string>()

    /**
     * The pre-execution gates, moved inside streaming execution (P1).
     * P2b: tool-level checkPermissions (deny/ask) + approval-time updatedInput
     * with a defense-in-depth sandbox re-check on the edited arguments.
     * R3: observers (events, approval card, permission matching) see
     * backfilled absolute paths (1:1 Claude Code backfillObservableInput) while
     * execution keeps the model's original input.
     */
    const runGate = async (
      spec: { id: string; name: string },
      callArgs: Record<string, unknown>
    ): Promise<
      | { allowed: true; args?: Record<string, unknown>; userModified?: boolean }
      | { allowed: false; result: ToolResultPayload }
    > => {
      const tool = params.toolRegistry.getTool(spec.name)
      // Observable copy: expand path-ish fields for display & matching only.
      const observableArgs = buildObservableArgs(callArgs, params.workspaceRoot)
      const emitStart = (requiresApproval: boolean) => {
        const toolPayload: ToolCallPayload = {
          id: spec.id,
          name: spec.name,
          arguments: observableArgs,
          requiresApproval,
          description: tool ? resolveToolDescription(tool) : undefined,
        }
        pushEvent({ type: 'tool_call_start', toolCall: toolPayload })
      }

      // -1. Existence check (1:1 with Claude Code runToolUse step 0): a
      // hallucinated tool name must fail fast — asking the user to approve a
      // nonexistent tool both hangs the turn and leaks a bogus prompt.
      if (!tool) {
        emitStart(false)
        return {
          allowed: false,
          result: {
            toolCallId: spec.id,
            name: spec.name,
            error: `Error: No such tool available: ${spec.name}`,
            isError: true,
          },
        }
      }

      // 0. Deferred Tool Discovery Check (1:1 with Claude Code buildSchemaNotSentHint)
      if (params.toolSearchManager) {
        const hint = buildSchemaNotSentHint(tool, params.toolSearchManager.discoveredToolNames)
        if (hint) {
          emitStart(false)
          return {
            allowed: false,
            result: {
              toolCallId: spec.id,
              name: spec.name,
              error: `Error: Tool schema not sent.${hint}`,
              isError: true,
            },
          }
        }
      }

      // 1. Sandbox Guard check (matches on the backfilled absolute paths)
      if (params.sandboxGuard) {
        let sandboxResult = { passed: true } as any
        if (isCommandToolName(spec.name)) {
          sandboxResult = params.sandboxGuard.validateCommand((observableArgs.CommandLine || observableArgs.command || '') as string)
        } else {
          // NOTE: our file/docx tools use `filePath` and list_directory uses
          // `dirPath` — they MUST stay in this chain. Before P1 the gate only
          // read TargetFile/AbsolutePath/path, which silently disabled the
          // sandbox path jail for every file tool.
          const fileTarget = (
            observableArgs.file_path || observableArgs.filePath ||
            observableArgs.dirPath || observableArgs.notebookPath ||
            observableArgs.TargetFile ||
            observableArgs.AbsolutePath ||
            observableArgs.path
          ) as string
          if (fileTarget) {
            // Codex 沙箱读语义：只读工具读全盘（敏感文件保护仍生效）
            const isReadOnlyTool = tool.isReadOnly?.(callArgs as never) ?? false
            sandboxResult = params.sandboxGuard.validateFileTarget(fileTarget, { readOnly: isReadOnlyTool })
          }
        }

        // 越界写升级放行（对齐 Codex 编排器语义）：Codex 的沙箱拒绝发生在运行时、
        // 随后按策略升级询问；nexus 是前置静态检查——对真实越界（非空路径/null 字节）
        // 且 Codex 矩阵以受限沙箱模式激活时放行给权限层：on-request → ask（升级询问）、
        // never → 矩阵 reject（"writing outside of the project" 文案）。
        // danger-full-access（bypass 预设）不适用：nexus 契约是 bypass 下沙箱仍拦
        // （最后防线；Codex 的全开模式有 OS 沙箱之外的用户显式 yolo 语境，见设计文档）。
        // 敏感文件保护不适用此放行。
        const codexPolicy = params.permissionEngine?.getCodexPolicy()
        const jailEscalation =
          !sandboxResult.passed &&
          sandboxResult.jailEscalable === true &&
          params.permissionEngine?.hasCodexPolicy() === true &&
          codexPolicy?.sandboxMode !== 'danger-full-access'

        if (!sandboxResult.passed && !jailEscalation) {
          emitStart(false)
          return {
            allowed: false,
            result: {
              toolCallId: spec.id,
              name: spec.name,
              error: `Tool execution blocked by sandbox guard: ${sandboxResult.reason} [${sandboxResult.violation}]`,
              isError: true,
            },
          }
        }
      }

      // 1.2 Document conflict gate(计划 §6.2 规则5):docx 系工具目标文档若正被
      // 其他会话 in-flight 修改 → 拒绝执行并明确报错(agent 可告知用户/稍后重试)。
      // 实现说明:相比计划中的"审批确认"采用直接拒绝——复用审批链路需要跨层
      // 改造 promptMessage 组装;拒绝同样达成"不静默覆盖"的安全目标(偏差已记录)。
      if (params.docConflict && spec.name.startsWith('docx_')) {
        const conflictTarget = (observableArgs.file_path || observableArgs.filePath || observableArgs.path) as string | undefined
        if (conflictTarget) {
          const other = params.docConflict.findOther(params.sessionId || '', conflictTarget)
          if (other) {
            emitStart(false)
            return {
              allowed: false,
              result: {
                toolCallId: spec.id,
                name: spec.name,
                error: `DOC_CONFLICT: the document is currently being modified by another session (${other}). Wait for it to finish, then retry.`,
                isError: true,
              },
            }
          }
          params.docConflict.registerCall(spec.id, params.sessionId || '', conflictTarget)
        }
      }

      // 1.5 Tool-level permission semantics (1:1 Claude Code Tool.checkPermissions):
      // deny short-circuits; ask forces HITL even when the engine would allow.
      let requiresApprovalFromTool = false
      if (tool.checkPermissions) {
        const cp = await tool.checkPermissions(callArgs as never, {
          workspaceRoot: params.workspaceRoot,
          sessionId: params.sessionId,
          toolCallId: spec.id,
        })
        if (cp.behavior === 'deny') {
          emitStart(false)
          return {
            allowed: false,
            result: {
              toolCallId: spec.id,
              name: spec.name,
              error: `Tool denied by its own permission policy${cp.message ? `: ${cp.message}` : ''}`,
              isError: true,
            },
          }
        }
        if (cp.behavior === 'ask') {
          requiresApprovalFromTool = true
        }
        // 1:1 cc toolExecution: a permission-layer allow may rewrite the input
        // (permissionDecision.updatedInput). Applied after a sandbox re-check;
        // NOT flagged userModified — that marker is reserved for human edits.
        if (cp.behavior === 'allow' && cp.updatedInput) {
          const edited = cp.updatedInput
          if (params.sandboxGuard) {
            let sandboxResult = { passed: true } as any
            if (isCommandToolName(spec.name)) {
              sandboxResult = params.sandboxGuard.validateCommand(
                (edited.CommandLine || edited.command || '') as string
              )
            } else {
              const fileTarget = (
                edited.file_path || edited.filePath || edited.dirPath || edited.notebookPath || edited.TargetFile || edited.AbsolutePath || edited.path
              ) as string
              if (fileTarget) {
                sandboxResult = params.sandboxGuard.validateFileTarget(fileTarget, {
                  readOnly: tool.isReadOnly?.(callArgs as never) ?? false,
                })
              }
            }
            if (!sandboxResult.passed) {
              emitStart(false)
              return {
                allowed: false,
                result: {
                  toolCallId: spec.id,
                  name: spec.name,
                  error: `Permission-layer updatedInput blocked by sandbox guard: ${sandboxResult.reason} [${sandboxResult.violation}]`,
                  isError: true,
                },
              }
            }
          }
          return { allowed: true, args: edited }
        }
      }

      // 2. Permission Engine check (rule matching sees backfilled paths)
      const isPlan = spec.name === 'ExitPlanMode' || spec.name === 'exit_plan_mode'
      let reviewOnlyPlan = false
      let requiresApproval = requiresApprovalFromTool
      if (params.permissionEngine) {
        const mode = isPlan ? params.getPermissionMode?.() ?? params.permissionMode : params.permissionMode
        const evalRes = params.permissionEngine.evaluate(isPlan ? 'ExitPlanMode' : spec.name, observableArgs, mode)
        reviewOnlyPlan = isPlan && evalRes.reviewOnlyPlan === true
        if (!evalRes.allowed && !reviewOnlyPlan) {
          emitStart(evalRes.requiresApproval)
          return {
            allowed: false,
            result: {
              toolCallId: spec.id,
              name: spec.name,
              error: evalRes.reason || `Tool execution denied by policy`,
              isError: true,
            },
          }
        }
        requiresApproval = reviewOnlyPlan || evalRes.requiresApproval
      } else {
        const rawRequiresApproval = tool?.requiresApproval ? tool.requiresApproval(observableArgs) : false
        requiresApproval = params.permissionMode === 'bypass' ? false : rawRequiresApproval
      }
      // Tool-level ask wins over mode/engine defaults. In bypass mode the
      // engine's handleApprovalRequired still auto-approves instantly, so this
      // can never hang — it only ensures tool-ask is never silently skipped.
      if (requiresApprovalFromTool) {
        requiresApproval = true
      }

      emitStart(requiresApproval)

      // 3. Human-in-the-Loop check
      // Fail-closed (1:1 Claude Code shouldAvoidPermissionPrompts): an ask that
      // cannot reach a user (background agents, subagents, misconfigured host)
      // must deny — never silently execute.
      if (requiresApproval && !params.onApprovalRequired) {
        return {
          allowed: false,
          result: {
            toolCallId: spec.id,
            name: spec.name,
            error: `Tool "${spec.name}" requires approval but no approval handler is available in this context. Execution denied (fail-closed).`,
            isError: true,
          },
        }
      }
      if (requiresApproval && params.onApprovalRequired) {
        // Codex ApprovalStore（with_cached_approval 语义）：会话级已批准的命令免重复询问
        const cachedCommand = isPlan ? undefined : (observableArgs.CommandLine || observableArgs.command) as string | undefined
        const cachedKey =
          params.approvalStore && typeof cachedCommand === 'string' && cachedCommand
            ? ApprovalStore.commandKey(cachedCommand, params.workspaceRoot)
            : undefined
        if (cachedKey && params.approvalStore!.isApprovedForSession(cachedKey)) {
          return { allowed: true }
        }

        pushEvent({
          type: 'status_change',
          status: 'awaiting_confirmation',
          message: `Awaiting user confirmation for ${spec.name}...`,
        })

        const approvalReq: ApprovalRequest = {
          ...(reviewOnlyPlan ? { planReadOnly: true } : {}),
          id: `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          toolCallId: spec.id,
          toolName: spec.name,
          arguments: observableArgs,
          promptMessage: `Tool "${spec.name}" requires your authorization.`,
          timestamp: Date.now(),
        }
        // Codex default_available_decisions（信息性：命令工具可返回会话级/规则级批准）；
        // 附带建议前缀供 UI 的「总是允许 <前缀>」选项展示与过宽拦截
        if (typeof cachedCommand === 'string' && cachedCommand) {
          const suggestedPrefix = shellSplitLight(cachedCommand).slice(0, 2)
          approvalReq.availableDecisions = ['approved', 'approved-for-session', 'denied']
          approvalReq.suggestedPrefix = suggestedPrefix
          approvalReq.prefixBanned = !canProposeExecpolicyAmendment(suggestedPrefix)
        }

        pushEvent({ type: 'approval_required', request: approvalReq })
        // Snapshot the actual proposed keywords before yielding control to the UI.
        const proposedImageQuery = spec.name === 'docx_image_search'
          ? String(observableArgs.query ?? '').trim().slice(0, 500)
          : undefined
        const verdict = await params.onApprovalRequired(approvalReq)
        const approved = typeof verdict === 'boolean' ? verdict : verdict.approved
        const updatedInput =
          typeof verdict === 'object' && verdict.updatedInput ? verdict.updatedInput : undefined

        // Codex ReviewDecision 落地：会话缓存 / execpolicy amendment 持久写回
        // （amendment 前缀受 BANNED_PREFIX_SUGGESTIONS 守卫——过宽前缀禁止持久化，
        // 降级为仅会话缓存，对齐 derive_requested_execpolicy_amendment 的校验语义）
        if (
          approved &&
          cachedKey &&
          params.approvalStore &&
          typeof verdict === 'object' &&
          (verdict.decision === 'approved-for-session' || verdict.decision === 'approved-execpolicy-amendment')
        ) {
          const requestedPrefix =
            verdict.decision === 'approved-execpolicy-amendment'
              ? verdict.rulePrefix ?? shellSplitLight(cachedCommand!).slice(0, 2)
              : undefined
          const persistable =
            requestedPrefix !== undefined && canProposeExecpolicyAmendment(requestedPrefix)
          if (persistable) {
            appendAllowPrefixRule(params.workspaceRoot, requestedPrefix!)
            params.approvalStore.record(cachedKey, { type: 'approved-execpolicy-amendment', prefix: requestedPrefix! })
          } else {
            params.approvalStore.record(cachedKey, { type: 'approved-for-session' })
            // 仅当用户明确要求持久化（amendment）却被 banned 拒绝时提示；
            // 普通的 approved-for-session 是用户所选，无需日志
            if (requestedPrefix !== undefined) {
              console.warn(
                `[permissions] Amendment prefix [${requestedPrefix.join(' ')}] is too broad (banned); ` +
                  `persisted as session-only approval instead of a permanent rule.`
              )
            }
          }
        }

        if (!approved) {
          const feedback = isPlan && typeof verdict === 'object' && verdict.reason?.trim()
          return {
            allowed: false,
            result: {
              toolCallId: spec.id,
              name: spec.name,
              error: feedback
                ? `The plan was not approved. Revise it and request approval again. Feedback: ${feedback}`
                : 'Execution cancelled by user.',
              isError: true,
            },
          }
        }

        // Review does not grant execution rights. Always stop before applying
        // updatedInput or dispatching the tool that writes the plan and exits.
        if (reviewOnlyPlan) {
          return {
            allowed: false,
            result: {
              toolCallId: spec.id,
              name: spec.name,
              output: 'The user confirmed the plan for review only. This turn is read-only. Do not implement the plan. Wait for a separate request.',
              isError: false,
            },
          }
        }

        if (isPlan && params.permissionEngine) {
          // The host may have tightened its policy while awaiting the answer.
          const current = params.permissionEngine.evaluate(
            'ExitPlanMode', updatedInput ?? observableArgs, params.getPermissionMode?.() ?? params.permissionMode
          )
          if (!current.allowed) {
            return {
              allowed: false,
              result: {
                toolCallId: spec.id,
                name: spec.name,
                error: current.reason || 'The current policy blocks plan execution.',
                isError: true,
              },
            }
          }
        }

        if (proposedImageQuery !== undefined) {
          // Reordering keys or changing only the limit is not a keyword edit.
          // Fail closed for automated approvals and non-desktop clients as well.
          const query = typeof updatedInput?.query === 'string' ? updatedInput.query.trim() : ''
          const limit = updatedInput?.maxResults
          if (
            !updatedInput || !query || query === proposedImageQuery || query.length > 500 ||
            (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20)) ||
            Object.keys(updatedInput).some(key => key !== 'query' && key !== 'maxResults')
          ) {
            return {
              allowed: false,
              result: {
                toolCallId: spec.id, name: spec.name, isError: true,
                error: updatedInput && !query ? 'query must not be empty' : 'GRANT_DENIED',
              },
            }
          }
        }

        if (updatedInput) {
          // Defense in depth (1:1 Claude Code: approval-supplied input is still
          // policy-checked): re-run the sandbox gate on the user-edited args.
          if (params.sandboxGuard) {
            let sandboxResult = { passed: true } as any
            if (isCommandToolName(spec.name)) {
              sandboxResult = params.sandboxGuard.validateCommand(
                (updatedInput.CommandLine || updatedInput.command || '') as string
              )
            } else {
              const fileTarget = (
                updatedInput.file_path || updatedInput.filePath ||
                updatedInput.dirPath ||
                updatedInput.TargetFile ||
                updatedInput.AbsolutePath ||
                updatedInput.notebookPath ||
                updatedInput.path
              ) as string
              if (fileTarget) {
                sandboxResult = params.sandboxGuard.validateFileTarget(fileTarget, {
                  readOnly: tool.isReadOnly?.(callArgs as never) ?? false,
                })
              }
            }
            if (!sandboxResult.passed) {
              return {
                allowed: false,
                result: {
                  toolCallId: spec.id,
                  name: spec.name,
                  error: `User-edited input blocked by sandbox guard: ${sandboxResult.reason} [${sandboxResult.violation}]`,
                  isError: true,
                },
              }
            }
          }
          userModifiedIds.add(spec.id)
          return { allowed: true, args: updatedInput, userModified: true }
        }
      }

      return { allowed: true }
    }

    // A model can still emit a hidden tool. Check before generic permission
    // handling and after any edits to the proposed input. No path fallback.
    const gate: typeof runGate = async (spec, raw) => {
      if (!selection) return runGate(spec, raw)
      const deny = (error: string) => {
        writingStopped = true
        return { allowed: false as const, result: { toolCallId: spec.id, name: spec.name, isError: true, error } }
      }
      if (writingStopped || !writingTools.has(spec.name)) return deny('GRANT_DENIED')
      const args = raw?.filePath === '@selection.docx' ? { ...raw, filePath: selection } : raw
      const invalid = selectionError(spec.name, args)
      if (invalid) return deny(invalid)
      const repeated = (input: Record<string, unknown>) => attempts.some(a =>
        a.name === spec.name && isDeepStrictEqual(a.args, { ...input, filePath: selection }))
      if (repeated(args)) return deny('NO_PROGRESS')
      const decision = await runGate(spec, args)
      if (!decision.allowed) { writingStopped = true; return decision }
      const final = decision.args ?? args
      if (writingStopped) return deny('GRANT_DENIED')
      const invalidEdit = selectionError(spec.name, final)
      if (invalidEdit) return deny(invalidEdit)
      if (repeated(final)) return deny('NO_PROGRESS')
      attempts.push({ name: spec.name, args: structuredClone({ ...final, filePath: selection }) })
      return { ...decision, args: final }
    }
    const executor = new StreamingToolExecutor(
      params.toolRegistry,
      {
        workspaceRoot: params.workspaceRoot,
        sessionId: params.sessionId,
        agentId: params.agentId,
        agentPath: params.agentPath,
        fileHistoryTracker: params.fileHistoryTracker,
        signal,
        emitTerminalOutput: params.onTerminalOutput,
        // Gate context threading (subagent approvals 1:1 Claude Code canUseTool
        // propagation): the Agent tool reads these from ctx to forward the
        // parent's permission engine / sandbox / approval callback into the
        // subagent's own query loop.
        onApprovalRequired: params.onApprovalRequired,
        permissionEngine: params.permissionEngine,
        sandboxGuard: params.sandboxGuard,
        permissionMode: params.permissionMode,
        approvalStore: params.approvalStore,
        getPermissionMode: params.getPermissionMode,
        setPermissionMode: params.setPermissionMode,
      },
      (id, chunk) => params.onToolProgress?.(id, chunk),
      {
        gate,
        onEvent: pushEvent,
        onSettled: wake,
      }
    )

    let streamResult: Awaited<ReturnType<ILLMProvider['chatStream']>> | undefined
    let streamError: unknown
    let streamDone = false
    let postStreamFed = false

    const streamPromise = params.provider
      .chatStream(
        selection ? [{ role: 'system', content: selectionPrompt }, ...messages] : messages,
        activeTools as any,
        (chunk) => {
          if (chunk.thinking) {
            forwardedThinkingChars += chunk.thinking.length
            pushEvent({ type: 'thinking_delta', delta: chunk.thinking })
          }
          if (chunk.content) {
            forwardedContentChars += chunk.content.length
            streamedContent += chunk.content
            pushEvent({ type: 'message_delta', delta: chunk.content })
          }
          if (chunk.completedToolCalls) {
            for (const block of chunk.completedToolCalls) {
              if (addedToolCallIds.has(block.id)) continue
              markAdded(block.id, block.name)
              if (!emittedToolExecuting) {
                emittedToolExecuting = true
                pushEvent({
                  type: 'status_change',
                  status: 'tool_executing',
                  message: 'Executing tool call(s)...',
                })
              }
              executor.addTool({ id: block.id, name: block.name, arguments: block.arguments })
            }
          }
        },
        signal,
        {
          promptCacheKey: params.promptCacheKey,
          preservePromptPrefix: params.preservePromptPrefix,
          reasoningEffort: params.reasoningEffort,
          serviceTier: params.serviceTier,
        }
      )
      .then(
        (r) => { streamResult = r },
        (e) => { streamError = e }
      )
      .finally(() => {
        streamDone = true
        wake()
      })

    const emitToolExecutingStatus = (count: number) => {
      if (emittedToolExecuting) return
      emittedToolExecuting = true
      pushEvent({
        type: 'status_change',
        status: 'tool_executing',
        message: `Executing ${count} tool call(s)...`,
      })
    }

    try {
      while (true) {
        // Drain pending events (order preserved) then completed results (arrival order)
        while (eventQueue.length > 0) {
          yield eventQueue.shift()!
        }
        for (const res of executor.getCompleted()) {
          params.docConflict?.releaseCall(res.toolCallId)
          recordResult(res)
          yield { type: 'tool_call_complete', result: res }
        }

        const workRemaining =
          !streamDone || executor.hasUnfinishedTools() || eventQueue.length > 0

        if (!workRemaining && !postStreamFed && !streamError && streamResult) {
          // Stream finished: flush any tail text a provider failed to chunk,
          // then feed tool calls that never signaled block-level completion.
          postStreamFed = true
          if (streamResult.fullThinking.length > forwardedThinkingChars) {
            yield { type: 'thinking_delta', delta: streamResult.fullThinking.slice(forwardedThinkingChars) }
          }
          if (streamResult.fullContent.length > forwardedContentChars) {
            yield { type: 'message_delta', delta: streamResult.fullContent.slice(forwardedContentChars) }
          }
          // 归一化 token 用量上抛（缓存命中率等统计依赖；无 usage 的 provider 不发射）
          if (streamResult.usage) {
            const promptTokens = streamResult.usage.promptTokens ?? 0
            const completionTokens = streamResult.usage.completionTokens ?? 0
            yield {
              type: 'token_usage',
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
              cacheReadTokens: streamResult.usage.cacheReadTokens,
              cacheWriteTokens: streamResult.usage.cacheWriteTokens
            }
          }
          if (streamResult.toolCalls.length > 0) {
            emitToolExecutingStatus(streamResult.toolCalls.length)
          }
          for (const tc of streamResult.toolCalls) {
            if (addedToolCallIds.has(tc.id)) continue
            markAdded(tc.id, tc.name)
            executor.addTool({ id: tc.id, name: tc.name, arguments: tc.arguments })
          }
          continue
        }

        if (!workRemaining) break
        if (signal?.aborted) break

        // Race only while the stream is pending. Racing an already-resolved
        // streamPromise would spin the loop on microtasks alone, starving
        // macrotask timers (e.g. the user-abort setTimeout) — a real hang.
        if (streamDone) {
          await waitForWake()
        } else {
          await Promise.race([streamPromise, waitForWake()])
        }
      }
    } catch (err: any) {
      executionError = err?.message || String(err)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }

    // User abort: discard in-flight tools, keep completed pairs, compensate the rest
    if (signal?.aborted) {
      executor.discard()
      for (const res of executor.getCompleted()) {
        params.docConflict?.releaseCall(res.toolCallId)
        recordResult(res)
        yield { type: 'tool_call_complete', result: res }
      }
      const { syntheticMessages, syntheticEvents } = compensateMissingToolResults(
        Array.from(addedSpecs.values()),
        completedToolCallIds,
        'Execution cancelled by user.'
      )
      for (const evt of syntheticEvents) {
        yield evt
      }
      toolResultMessages.push(...syntheticMessages)

      yield { type: 'status_change', status: 'idle', message: 'Execution cancelled by user.' }
      const abortedAssistant: LLMMessage = streamResult
        ? {
            role: 'assistant',
            content: streamResult.fullContent ?? '',
            tool_calls:
              streamResult.toolCalls.length > 0
                ? streamResult.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function' as const,
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  }))
                : undefined,
          }
        : // Stream never resolved: keep the partial text already streamed to the
          // UI so replayed history matches what the user saw.
          { role: 'assistant', content: streamedContent }
      return {
        reason: 'aborted',
        messages: sanitizeConversationHistory([...messages, abortedAssistant, ...toolResultMessages]),
      }
    }

    if (streamError) {
      // provider 流 watchdog 超时：AbortError 且用户 signal 未中止 = 流挂死（非用户取消）→ 可读超时文案
      if ((streamError as any)?.name === 'AbortError' && !signal?.aborted) {
        streamError = new AiTimeoutError(providerIdleTimeoutMs())
      }
      // ContextWindowExceeded 兜底（对齐 Codex turn.rs:853+：上下文超限错误触发压缩后重试）
      const errText = String((streamError as any)?.message ?? streamError)
      if (
        !contextOverflowRetried &&
        params.autoCompact &&
        /context (length|window|size)|maximum context|too many tokens|exceeds.*context/i.test(errText)
      ) {
        // force：provider 已报上下文超限，不复查本地字符近似估的 tokenLimitReached
        // （估算偏低时会错过兜底；Codex turn.rs:853 错误触发即压缩）
        const compacted = await params.autoCompact.compactor
          .compactHistory(messages, { force: true })
          .catch(() => undefined)
        if (compacted?.compacted) {
          contextOverflowRetried = true
          executor.discard()
          yield { type: 'compacted', savedTokens: compacted.savedTokens }
          state = { messages: compacted.messages, turnCount, transition: 'next_turn' }
          continue
        }
      }
      executor.discard()
      const err = streamError as any
      if (params.steering) params.steering.accepting = false
      yield { type: 'error', message: err?.message || String(err) }
      return { reason: 'error', messages, error: err?.message || String(err) }
    }

    if (executionError) {
      if (params.steering) params.steering.accepting = false
      executor.discard()
      const toolCallsForCompensation = streamResult?.toolCalls ?? Array.from(addedSpecs.values())
      const { syntheticMessages, syntheticEvents } = compensateMissingToolResults(
        toolCallsForCompensation,
        completedToolCallIds,
        executionError
      )
      for (const evt of syntheticEvents) {
        yield evt
      }
      toolResultMessages.push(...syntheticMessages)

      yield { type: 'error', message: executionError }
      const assistantMsg: LLMMessage = {
        role: 'assistant',
        content: streamResult?.fullContent ?? '',
        tool_calls: toolCallsForCompensation.length > 0
          ? toolCallsForCompensation.map((tc) => ({
              id: tc.id,
              type: 'function' as const,
              function: { name: tc.name, arguments: JSON.stringify((tc as any).arguments ?? {}) },
            }))
          : undefined,
      }
      return {
        reason: 'error',
        messages: sanitizeConversationHistory([...messages, assistantMsg, ...toolResultMessages]),
        error: executionError,
      }
    }

    const assistantMsg: LLMMessage = {
      role: 'assistant',
      content: streamResult!.fullContent ?? '',
      tool_calls:
        streamResult!.toolCalls.length > 0
          ? streamResult!.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function' as const,
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              },
            }))
          : undefined,
    }

    // Close admission before publishing completion. Guidance received while
    // streaming instead continues in this query with the same signal and budget.
    if (summaryOnly && streamResult!.toolCalls.length > 0) {
      if (params.steering) params.steering.accepting = false
      yield { type: 'error', message: 'NO_PROGRESS' }
      return {
        reason: 'error', error: 'NO_PROGRESS',
        messages: sanitizeConversationHistory([...messages, assistantMsg, ...toolResultMessages]),
      }
    }
    if (streamResult!.toolCalls.length === 0 && !params.steering?.pending.length) {
      if (params.steering) params.steering.accepting = false
      yield { type: 'status_change', status: 'completed', message: 'Task finished successfully.' }
      return {
        reason: 'completed',
        messages: sanitizeConversationHistory([...messages, assistantMsg]),
      }
    }

    // Anti-silence steering (1:1 with industry ReAct agents):
    // If the assistant emitted 0 text before invoking tools in this turn,
    // nudge it to summarize findings and state its intent before running further tools.
    const assistantHadNoText = !assistantMsg.content || !assistantMsg.content.trim()
    if (!selection && assistantHadNoText && toolResultMessages.length > 0) {
      const lastToolMsg = toolResultMessages[toolResultMessages.length - 1]
      if (typeof lastToolMsg.content === 'string') {
        lastToolMsg.content += '\n\n[Guidance: In your next response, briefly explain what you discovered from the output above and your next planned step before executing any further tools.]'
      }
    }

    // Empty streams can continue with new guidance. Avoid an invalid blank
    // assistant block, but always retain the assistant owning tool replies.
    state = {
      messages: assistantHadNoText && !assistantMsg.tool_calls
        ? messages
        : sanitizeConversationHistory([...messages, assistantMsg, ...toolResultMessages]),
      turnCount: turnCount + 1,
      transition: 'next_turn',
    }
  }
}
