import { createHash, randomUUID } from 'node:crypto'
import { join, isAbsolute } from 'node:path'
import { EventEmitter } from 'node:events'
import { z } from 'zod'
import { createDefaultAgentEngine, type AgentEngine } from '../agent'
import { listDiskSubagents, readSubagentDetail } from '../agent/subagents/transcript'
import { subagentControlSchema } from '../agent/subagents/control'
import { SessionManager, type SessionEngineLike } from '../agent/SessionManager'
import { SessionStore } from '../session/sessionStore'
import { ComposerHistoryStore } from '../session/composerHistoryStore'
import { SQLiteIndexService } from '../session/SQLiteIndexService'
import { WorkspaceController } from '../workspaces/WorkspaceController'
import { scopeSessions } from '../workspaces/routing'
import { turnPage, turnPageRequestSchema, TURN_HISTORY } from '../../shared/turnPages'
import { MemoryFileService } from '../agent/memory'
import { canonicalGitRoot, normalizeCanonicalPath, buildMemoryDirectorySources } from '../agent/memory/paths'
import { transcriptToModelMessages } from '../session/turnJournal'
import { applyDesktopSnapshot, setDesktopCapabilities, runDocsCommandForPath } from '../agent/runtime/desktopCapabilities'
import { closeRuntimeProcesses, subscribeRuntimeProcesses, getRuntimeProcesses } from '../agent/runtime/ProcessSupervisor'
import { closeHeadlessSessions } from '../agent/tools/wordTools'
import { DocConflictDetector } from '../agent/utils/docConflictDetector'
import { createPerfLoadProvider } from '../agent/utils/perfLoad'
import { logger } from '../utils/logger'
import { chatReducer, createInitialChatState, isSteerMessage, steerMessageId, type ChatState } from '../../shared/chatReducer'
import { appendApproval, removeApproval } from '../../shared/approvalQueue'
import { HOST_PROTOCOL_VERSION, hostRequestSchema, serializeHostError, type HostInit, type HostMessage, type HostRunTarget, type AcceptedTurn } from '../../shared/agentHostProtocol'
import { normalizePermissionMode, type AgentEvent, type ChatMessage, type ApprovalRequest, type CronRun, type ChatAttachment, type SessionRecord, type PermissionMode } from '../../shared/types'
import { loadImageInputs, MAX_TOTAL_IMAGE_DATA_URL_CHARS, totalImageDataUrlChars } from './imageAttachmentUtils'
import { splitDataUrl } from '../agent/providers/LLMProvider'
import { testProviderConnectivity } from './providerConnectivity'
import { probeProviderAvailability, rejectedActiveModel, invalidateAvailabilityCache } from './providerAvailability'
import { probeCodexAccount } from './codexAccount'
import { shutdownCodexAppServers } from '../../packages/ai-provider/codex-app-server'
import { docxCreateTool } from '../agent/tools/docxTools'
import { wordTools } from '../agent/tools/wordTools'
import { registerCronRunner, stopCronRunner, checkAndFire, loadCrons, saveCrons, saveCronTask, cronScope, updateCrons, releaseCronFireLock, recordManualFireAccounting, revertSkippedFire, reconcileAutomationTransactions, type CronEntry, buildCronExecutionDirective, CRON_WRITE_TOOLS, clampMaxTurns, clampTimeoutMs, CRON_DEFAULT_MAX_TURNS } from '../agent/tools/cronTools'
import { startRun, finishRun, recordFailureStreak, isCronBusySkip, shouldCountFailure, raceTurnOutcome, loadRuns, recoverInterruptedRuns } from '../agent/tools/cronRuns'
import { generateSessionTitle } from './sessionTitle'
import { parseNaturalLanguageTask } from './naturalLanguage'
import { allowCronRoot, removeCronRoot } from '../agent/sandbox/SandboxGuard'
import { permittedRemoteModes, remotePermissionModeSchema, remoteModelSelectionSchema, remoteSessionScopeSchema } from '../../shared/remoteProtocol'
import { getMcpManager, loadMcpConfig, saveMcpServer, removeMcpServer, validateMcpServerInput, type McpConfigScope } from '../agent/mcp'
import { remoteModelCatalog, resolveRemoteModel, remoteTurnFingerprint } from '../remote/remoteModels'
import { WorkspaceFileService } from '../remote/WorkspaceFileService'
import { FILE_IMAGE_LIMIT, FILE_LIST_PAGE, FILE_TEXT_LIMIT } from '../../shared/remoteFiles'
const workspaceFiles = new WorkspaceFileService()
import { WorkspaceGitService } from '../remote/WorkspaceGitService'
import { GIT_CHANGE_LIMIT, GIT_DIFF_LIMIT } from '../../shared/remoteGit'
const workspaceGit = new WorkspaceGitService()

// ============ 自动化（定时任务）执行 ============
// 每任务独立会话 cron-<entryId>：会话隔离防上下文污染，忙时只跳过该任务自身
const cronSessionId = (cronId: string) => `cron-${cronId}`
/**
 * 提交一次自动化执行：落 running 记录并推送 → submit → 收割 turn 终态 → 落终态并推送。
 * accepted 供手动触发提前返回（不等执行完成）；done 永不 reject。
 */
async function submitCronRun(entry: CronEntry, workspace: string, trigger: 'cron' | 'manual'): Promise<{ run: CronRun; accepted: Promise<AcceptedTurn>; done: Promise<{ ok: boolean; error?: string; skipped?: boolean; cancelled?: boolean }> }> {
  const sessionId = cronSessionId(entry.id)
  const start = (workspaceId?: string) => startRun(workspace, entry.id, trigger, sessionId, { ownerPid: process.pid, ownerEpoch: epoch, workspaceId })
  const push = (r: CronRun) => send({ type: 'cron-run', hostEpoch: epoch, run: r })
  // Both triggers use the persisted owner. Legacy tasks can use an existing
  // session or a unique directory, never the desktop's current selection.
  const workspaceId = await workspaces.resolveCronWorkspace(workspace, sessionId, entry.workspaceId).catch(error => {
    const failed = start(entry.workspaceId)
    const finished = finishRun(workspace, failed.runId, 'failed', error instanceof Error ? error.message : String(error))
    if (finished) push(finished)
    throw error
  })
  const run = start(workspaceId)
  push(run)
  const prefix = trigger === 'manual' ? '[立即执行' : '[定时任务'
  const displayPrompt = entry.title ? `${prefix}: ${entry.title}] ${entry.prompt}` : entry.prompt
  // 文件写入策略（仅 cron 会话生效）：无产出目录且提示词无写意图 → 回合级 deny（压过 bypass）
  const directive = buildCronExecutionDirective(entry)
  const timeoutMs = clampTimeoutMs(entry.timeoutMs)
  // 产出目录沙箱放行（Batch 6）：outputDir 可为工作区外绝对路径；仅本回合、仅该目录
  const absOutputDir = entry.outputDir ? (isAbsolute(entry.outputDir) ? entry.outputDir : join(workspace, entry.outputDir)) : undefined
  if (absOutputDir) allowCronRoot(absOutputDir)
  // AUTO-005：allow 档写入边界根集=[工作区, 产出目录?]（引擎级强制，宿主下发）
  const cronWriteRoots = entry.writeAccess === 'allow' ? [workspace, ...(absOutputDir ? [absOutputDir] : [])] : undefined
  const accepted = submit({ sessionId, prompt: directive.prompt, displayPrompt, workspace, workspaceId, permissionMode: entry.permissionMode ?? 'auto', writeAccess: entry.writeAccess, maxTurns: entry.maxTurns, timeoutMs: entry.timeoutMs, model: entry.model, reasoningEffort: entry.reasoningEffort, sessionTitle: entry.title?.trim() || undefined, restrictFileWrites: directive.restrictFileWrites, cronWriteRoots })
  const done = (async (): Promise<{ ok: boolean; error?: string; skipped?: boolean; cancelled?: boolean }> => {
    let timedOut = false
    try {
      const turn = await accepted
      // 墙钟超时：到点真实 abort 该回合（复用交互取消链），run 记 timed_out
      const outcome = await raceTurnOutcome(waitTurnOutcome(turn.runId), timeoutMs, () => {
        timedOut = true
        try {
          const t = turns.get(sessionId)
          if (t) t.cancelled = true
          manager.abort(sessionId)
        } catch {}
      })
      const ok = outcome.reason === 'completed'
      // 状态语义（Batch 2）：非超时的 aborted=cancelled（用户/停机中止，良性不计失败）
      const status: CronRun['status'] = timedOut ? 'timed_out' : ok ? 'succeeded' : outcome.reason === 'aborted' ? 'cancelled' : 'failed'
      const error = ok ? undefined : timedOut ? `执行超时（${timeoutMs}ms），已中止` : outcome.error ?? `turn ${outcome.reason}`
      // 抓最终回复摘要（≤2000 字符）入 run：邮件正文与历史展示的数据源
      let summary: string | undefined
      try {
        const sess = await store.getSession(sessionId)
        const msgs = (sess?.messages ?? []) as Array<{ role?: string; content?: unknown }>
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]
          if (m?.role !== 'assistant') continue
          const c = m.content
          const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : (b as any)?.text ?? '')).join('') : ''
          if (text.trim()) {
            summary = text.trim().slice(0, 2000)
            break
          }
        }
      } catch {}
      const finished = finishRun(workspace, run.runId, status, error, summary) ?? run
      push(finished)
      return { ok, skipped: false, cancelled: status === 'cancelled', error: finished.error }
    } catch (error) {
      const err = error as Error & { status?: number }
      const skipped = isCronBusySkip(err)
      const finished = finishRun(workspace, run.runId, skipped ? 'skipped' : 'failed', err?.message) ?? run
      push(finished)
      return { ok: false, skipped, error: err?.message || String(error) }
    } finally {
      if (absOutputDir) removeCronRoot(absOutputDir)
    }
  })()
  done.catch(() => undefined)
  return { run, accepted, done }
}
/** cron 到期触发（B1 契约）：只等受理（startRun+submit），不等 run 终态；
 *  终态异步收割 failStreak 并释放触发锁（跨实例「run 未终态不重复受理」由锁存续保证） */
const cronRegister = (root: string) => {
  registerCronRunner(root, async (_prompt, _schedule, entry, token) => {
    if (!entry) {
      // M-3（Phase 1B）：防御出口——entry 缺失时本回调仍是 token 释放责任人（不得静默泄漏）
      if (token) releaseCronFireLock(token)
      return
    }
    try {
      const { done } = await submitCronRun(entry, root, 'cron')
      void done.then(result => {
        try {
          releaseCronFireLock(token) // run 终态 → 释放触发锁（token 自 checkAndFire 移交，Phase 1B）
          // 忙跳过=零执行：回冲受理时预扣的配额（P2-3），重新武装后后续窗口真实执行
          if (result.skipped) revertSkippedFire(root, entry.id)
          // 良性结果（忙时跳过/用户中止）不计入连续失败；timed_out 属真实失败
          if (shouldCountFailure(result)) {
            const streak = recordFailureStreak(root, entry.id, result.ok, loadCrons, saveCrons)
            if (streak.autoPaused) logger.warn('HostCron', `cron "${entry.id}" auto-paused after ${streak.failStreak} consecutive failures`)
          }
        } catch (error) {
          logger.error('HostCron', `cron run 收割失败 cron=${entry.id}（失败计数可能丢失）`, error)
        }
      }, error => {
        logger.error('HostCron', `cron run 收割异常 cron=${entry.id}`, error)
        releaseCronFireLock(token)
      })
    } catch (error) {
      // 受理失败也是一次任务失败：与 run 终态失败同规则计入连续失败（含 auto-pause）
      logger.error('HostCron', 'cron fire failed', error)
      try {
        const streak = recordFailureStreak(root, entry.id, false, loadCrons, saveCrons)
        if (streak.autoPaused) logger.warn('HostCron', `cron "${entry.id}" auto-paused after ${streak.failStreak} consecutive failures (受理失败)`)
      } catch (e) {
        logger.error('HostCron', `受理失败计数写入失败 cron=${entry.id}`, e)
      }
      throw error // 通知 checkAndFire 受理失败 → 所有权仍 local，由其 finally 释放（本回调不得释放）
    }
  }, run => send({ type: 'cron-run', hostEpoch: epoch, run }), async (sessionId, directory) => {
    const owner = await workspaces.assertSession(sessionId)
    return cronScope(await workspaces.snapshot(), directory, owner.id)
  })
  // 与持久化调度器的恢复语义一致：注册后立即做一次检查，避免一次性任务
  // 在 Host 启动时错过窗口后要等下一个 60s tick 才被收敛。
  void checkAndFire(root, { onlyMissedOneShot: true }).catch(error => logger.error('HostCron', `启动调度扫描失败 workspace=${root}`, error))
}

const port = (process as NodeJS.Process & { parentPort: EventEmitter & { postMessage(message: unknown): void } }).parentPort
const epoch = process.env.NEXUS_HOST_EPOCH!
const send = (message: object) => port.postMessage({ ...message, hostEpoch: epoch })
const reverse = new Map<string, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
function desktop(method: string, params: unknown, signal?: AbortSignal, timeoutMs = 65_000): Promise<any> {
  if (signal?.aborted) return Promise.reject(new Error('Desktop command cancelled before invocation'))
  const requestId = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reverse.delete(requestId); reject(Object.assign(new Error('Desktop capability outcome unknown'), { code: 'OUTCOME_UNKNOWN' })) }, timeoutMs)
    reverse.set(requestId, { resolve, reject, timer })
    send({ type: 'request', protocolVersion: HOST_PROTOCOL_VERSION, requestId, method, params })
  })
}
setDesktopCapabilities({
  runDocsCommand: (command, payload, targetWcId, context) => desktop('desktop.command', { command, payload, targetWcId, sessionId: context?.sessionId, toolCallId: context?.toolCallId }, context?.signal),
  runDocsCommandForPath: (command, docPath, payload, context) => desktop('desktop.pathCommand', { command, docPath, payload, sessionId: context?.sessionId, toolCallId: context?.toolCallId, draftPreview: context?.draftPreview === true }, context?.signal),
  notifyWordDraftStreaming: (sessionId, text) => { void desktop('desktop.draftStream', { sessionId, text }).catch(() => undefined) },
  notifyFocusWordDoc: filePath => { void desktop('desktop.focus', { filePath }).catch(() => undefined) },
  notifyWordFileChanged: filePath => { void desktop('desktop.changed', { filePath }).catch(() => undefined) },
  runBrowserCommand: (command, payload, context) => {
    // The wait timeout must cover the task timeout the tool requested; start
    // also has to survive a cold Chrome + engine warm-up.
    const requested =
      command === 'wait' ? Number((payload as { timeoutMs?: unknown } | undefined)?.timeoutMs) : 0
    const timeoutMs =
      command === 'wait'
        ? Math.max(330_000, Number.isFinite(requested) && requested > 0 ? requested + 60_000 : 0)
        : 120_000
    return desktop('browser.command', { command, payload, sessionId: context?.sessionId, toolCallId: context?.toolCallId }, context?.signal, timeoutMs)
  },
})
subscribeRuntimeProcesses(event => send({ type: 'process', action: event.type, pid: event.process.pid }))
let config: HostInit
let store: SessionStore
let workspaces: WorkspaceController
let composerHistory: ComposerHistoryStore
let index: SQLiteIndexService
let memory: MemoryFileService
let manager: SessionManager
let stopping = false
const conflicts = new DocConflictDetector()
const engines = new Map<string, { engine: AgentEngine; fingerprint: string }>()
interface Turn {
  accepted: AcceptedTurn; published?: boolean; state: ChatState; done: Promise<void>; settle(): void; cancelled: boolean; snapshotAt: number
  writeError?: unknown; reason?: string; error?: unknown; remotePermissionMode?: PermissionMode
  steers: Map<string, { fingerprint: string; saved: Promise<void> }>
}
const turns = new Map<string, Turn>()
function publishedTurn(sessionId: string): Turn | undefined {
  const turn = turns.get(sessionId)
  return turn?.published ? turn : undefined
}
// Check only after the final workspace await. No await may separate this
// comparison from the mutation, since the next turn reuses the same engine.
function matchesRun(target?: HostRunTarget): boolean {
  if (target?.expectedRunId === undefined) return true // legacy desktop/phone
  const turn = target.sessionId ? publishedTurn(target.sessionId) : undefined
  return !!turn && !turn.cancelled && turn.reason === undefined && turn.accepted.runId === target.expectedRunId
}
/** runId → 终态结果,供自动化执行(fireCronEntry)收割 turn 结局 */
const turnOutcomes = new Map<string, Promise<{ reason: string; error?: string }>>()
// Only a durably completed turn can release the next phone submission.
// Keep one result per session so a lost terminal event can be reconciled.
const queueCompletions = new Map<string, { lastRunId: string; lastFailed: boolean; interrupted?: boolean }>()
function waitTurnOutcome(runId: string): Promise<{ reason: string; error?: string }> {
  const outcome = turnOutcomes.get(runId) ?? Promise.resolve({ reason: 'error', error: 'turn outcome unavailable (host restarted?)' })
  turnOutcomes.delete(runId)
  return outcome
}
// Per-session append-only FIFO queue (cc-haha PermissionContext): every entry
// owns its resolver; a second concurrent approval appends, never overwrites.
const approvals = new Map<string, ApprovalRequest[]>()
/** 无人值守(cron-*)会话的审批看门:超时自动拒绝,防止回合永久挂起卡死后续触发 */
const CRON_APPROVAL_TIMEOUT_MS = 10 * 60_000
// A request ID may be reused in another session or in a later turn.
const cronApprovalTimers = new Map<ApprovalRequest, ReturnType<typeof setTimeout>>()
function clearApprovalTimer(request: ApprovalRequest): void {
  const timer = cronApprovalTimers.get(request)
  if (timer) { clearTimeout(timer); cronApprovalTimers.delete(request) }
}
const outboundSeq = new Map<string, number>()
const remoteSends = new Map<string, Promise<AcceptedTurn>>()
let indexTail = Promise.resolve()
function updateIndex(): void {
  indexTail = indexTail.catch(() => undefined).then(() => index.refresh(store)).catch(error => logger.error('HostIndex', 'Index refresh failed; JSONL remains authoritative', error))
}
function resolveApproval(sessionId: string, requestId: string, verdict: { approved: boolean; reason?: string; updatedInput?: Record<string, unknown> }): boolean {
  const pending = approvals.get(sessionId)?.find(request => request.id === requestId)
  if (!pending) return false
  const value = manager.respondApprovalByCallId(requestId, verdict, sessionId)
  if (value) {
    clearApprovalTimer(pending)
    approvals.set(sessionId, removeApproval(approvals.get(sessionId) ?? [], requestId))
    manager.publish(sessionId, { type: 'approval_resolved', requestId, approved: verdict.approved })
  }
  return value
}
/** 无人值守(cron-*)会话的审批在超时后自动拒绝，回合得以收尾并记为失败 run */
function scheduleCronApprovalTimeout(sessionId: string, request: ApprovalRequest): void {
  if (!sessionId.startsWith('cron-')) return
  const timer = setTimeout(() => {
    if (!cronApprovalTimers.delete(request)) return
    resolveApproval(sessionId, request.id, { approved: false, reason: '无人值守执行：审批超时未响应，已自动拒绝' })
  }, CRON_APPROVAL_TIMEOUT_MS)
  ;(timer as any).unref?.()
  cronApprovalTimers.set(request, timer)
}
function intercept(sessionId: string, event: AgentEvent): AgentEvent | undefined {
  const turn = turns.get(sessionId)
  if (event.type === 'approval_required') {
    if (turn?.remotePermissionMode) event = {
      ...event,
      request: { ...event.request, skipDesktopAutoApproval: true, expectedRunId: turn.accepted.runId }
    }
    const previous = approvals.get(sessionId) ?? []
    const next = appendApproval(previous, event.request)
    if (next !== previous) {
      approvals.set(sessionId, next)
      scheduleCronApprovalTimeout(sessionId, event.request)
    }
  }
  if (!turn) return event
  if (event.type === 'status_change' && ['completed', 'error', 'idle'].includes(event.status)) return undefined
  turn.state = chatReducer(turn.state, event)
  if (Date.now() - turn.snapshotAt >= 100 && turn.state.messages.length) {
    turn.snapshotAt = Date.now()
    const assistant = turn.state.messages.find(m => m.id === turn.accepted.assistantMessageId)
    if (assistant) void store.appendTurnSnapshot(sessionId, turn.accepted.runId, assistant).catch(error => { turn.writeError = error })
  }
  return event
}
function requireMobilePermission(mode: PermissionMode | undefined): void {
  if (mode && !permittedRemoteModes(manager.getDefaultPermissionMode()).includes(mode)) {
    throw Object.assign(new Error('Selected permission mode is no longer available'), { code: 'PERMISSION_MODE_UNAVAILABLE' })
  }
}
function applyMobilePermission(engine: AgentEngine, mode: PermissionMode): void {
  // Keep a plan read-only even if a tool tries to leave plan mode.
  if (mode === 'plan') engine.setSessionReadOnly(true)
  engine.setPermissionMode(mode)
}
function resetTurnPolicy(sessionId: string, engine: AgentEngine, restrictFileWrites?: boolean): void {
  if (engines.get(sessionId)?.engine !== engine) return
  engine.setWritingSelectionPath(undefined)
  try {
    engine.setPermissionMode(manager.getDefaultPermissionMode())
    if (restrictFileWrites) engine.clearSessionWriteDeny([...CRON_WRITE_TOOLS])
    engine.setSessionReadOnly(false)
    engine.setSessionCronContext(false)
    engine.setSessionCronWriteBoundary(null)
    engine.setMaxSteps(CRON_DEFAULT_MAX_TURNS)
  } catch (error) {
    // Never leave a partially reset permission policy for the next request.
    engines.delete(sessionId)
    manager.dropEngine(sessionId)
    logger.error('HostPermissions', 'Unable to restore turn policy, discarding the engine', error)
    void engine.dispose().catch(e => logger.error('HostPermissions', 'Engine disposal failed', e))
  }
}
function adapt(sessionId: string, engine: AgentEngine): SessionEngineLike {
  const wrapper = new EventEmitter() as SessionEngineLike
  engine.on('event', event => wrapper.emit('event', event))
  wrapper.run = (prompt, options) => engine.run(prompt, options as any)
  wrapper.abort = () => engine.abort()
  wrapper.respondApproval = (id, verdict: any) => engine.respondApproval(id, verdict.approved, verdict.reason, verdict.updatedInput, verdict.decision, verdict.rulePrefix)
  wrapper.setPermissionMode = mode => {
    const turn = turns.get(sessionId)
    if (!turn?.remotePermissionMode) return engine.setPermissionMode(mode)
    // Desktop changes can tighten, never relax, an explicit phone turn.
    const permitted = permittedRemoteModes(mode)
    if (permitted.includes(turn.remotePermissionMode)) return
    turn.remotePermissionMode = mode
    if (mode === 'plan' || !permitted.includes(engine.getPermissionMode())) applyMobilePermission(engine, mode)
    // These requests were evaluated under the old policy. A late click must
    // not authorize a tool that the new policy would have rejected.
    for (const request of approvals.get(sessionId) ?? []) {
      resolveApproval(sessionId, request.id, { approved: false, reason: 'Desktop permission mode changed' })
    }
  }
  wrapper.getPermissionMode = () => engine.getPermissionMode()
  wrapper.getStatus = () => engine.getStatus()
  return wrapper
}
const uploadDigests = z.record(z.string().uuid(), z.string().regex(/^[a-f0-9]{64}$/)).optional()
const attachmentSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('image'),
  name: z.string().min(1).max(255),
  mimeType: z.string().max(100).optional(),
  size: z.number().int().nonnegative().max(50 * 1024 * 1024),
  path: z.string().max(4096).optional(),
  dataUrl: z.string().max(8 * 1024 * 1024).optional()
})
const attachmentsSchema = z.array(attachmentSchema).max(20).superRefine((attachments, ctx) => {
  const totalChars = totalImageDataUrlChars(attachments as ChatAttachment[])
  if (totalChars > MAX_TOTAL_IMAGE_DATA_URL_CHARS) {
    ctx.addIssue({ code: z.ZodIssueCode.too_big, maximum: MAX_TOTAL_IMAGE_DATA_URL_CHARS, type: 'string', inclusive: true, message: 'Total inline image attachment payload is too large' })
  }
})
const submission = z.object({ workspaceId: z.string().min(1).max(200).optional(), sessionId: z.string().min(1).max(200), prompt: z.string(), displayPrompt: z.string().optional(), attachments: attachmentsSchema.optional(), workspace: z.string().min(1).max(4096), providerConfig: z.any().optional(), model: remoteModelSelectionSchema.optional(), remoteCommandId: z.string().uuid().optional(), remotePermissionMode: remotePermissionModeSchema.optional(), smokeScenario: z.enum(['approval', 'process']).optional(), permissionMode: z.enum(['auto', 'ask']).optional(), writeAccess: z.enum(['readonly', 'allow']).optional(), maxTurns: z.number().int().optional(), timeoutMs: z.number().int().optional(), reasoningEffort: z.enum(['low', 'medium', 'high']).optional(), sessionTitle: z.string().min(1).max(120).optional(), restrictFileWrites: z.boolean().optional(), cronWriteRoots: z.array(z.string().min(1)).optional() })
  .extend({ uploadDigests, queuePredecessor: z.object({ hostEpoch: z.string().min(1), lastRunId: z.string().optional() }).optional() })
  .refine(p => !p.remotePermissionMode || (!!p.remoteCommandId && !p.permissionMode && !p.writeAccess),
    'An explicit mobile permission requires a remote command with no automation policy')

const steerSchema = remoteSessionScopeSchema.required().extend({
  uploadDigests,
  expectedRunId: z.string().min(1).max(200),
  commandId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(100000),
  // Only bridge-resolved workspace images, never caller-supplied inline bytes.
  attachments: z.array(attachmentSchema.omit({ dataUrl: true }).required({ path: true, mimeType: true }).strict()).max(20).optional()
})

async function loadPhoneImages(attachments: ChatAttachment[], workspace: string, digests?: Record<string, string>) {
  const images = await loadImageInputs(attachments, workspace, false)
  if (images.length !== attachments.length)
    throw Object.assign(new Error('Unable to load every workspace image'), { code: 'INVALID_ATTACHMENT' })
  // The file may have changed since Bridge validation. Hash the already loaded
  // model input, never a second filesystem read. Legacy calls have no manifest.
  if (digests) {
    const remaining = new Map(Object.entries(digests))
    for (const [index, image] of images.entries()) {
      const { id, path, dataUrl } = attachments[index]
      const encoded = splitDataUrl(image.dataUrl)?.data
      if (!path || dataUrl !== undefined || !encoded ||
          createHash('sha256').update(encoded, 'base64').digest('hex') !== remaining.get(id))
        throw Object.assign(new Error('Uploaded image changed'), { code: 'INVALID_ATTACHMENT' })
      remaining.delete(id)
    }
    if (remaining.size) throw Object.assign(new Error('Unexpected upload digest'), { code: 'INVALID_ATTACHMENT' })
  }
  return images
}

function requireSteerTarget(target: z.infer<typeof steerSchema>) {
  const { sessionId } = target
  const turn = publishedTurn(sessionId)
  if (!turn || stopping || !matchesRun(target)) throw Object.assign(new Error('Run ended or changed'), { code: 'STALE_RUN' })
  if (approvals.get(sessionId)?.length || engines.get(sessionId)?.engine.getStatus() === 'awaiting_confirmation')
    throw Object.assign(new Error('Approval pending'), { code: 'APPROVAL_PENDING' })
  return turn
}

async function steer(raw: unknown) {
  const p = steerSchema.parse(raw)
  const { sessionId, expectedRunId: runId, commandId, prompt, attachments = [] } = p
  if (sessionId.startsWith('cron-')) throw Object.assign(new Error('Cannot steer automation runs'), { code: 'FORBIDDEN' })
  const workspace = await workspaces.assertSession(sessionId, p.workspaceId)
  const fingerprint = remoteTurnFingerprint({ workspace: workspace.path, prompt, attachments, uploadDigests: p.uploadDigests })
  const previous = publishedTurn(sessionId)?.steers.get(commandId)
  // A new approval can block another admission, but cannot invalidate a receipt.
  if (previous && !stopping && matchesRun(p)) {
    if (previous.fingerprint !== fingerprint) throw Object.assign(new Error('Command identifier reused with different input'), { code: 'CONFLICT' })
    await previous.saved
    return { runId, commandId }
  }
  const turn = requireSteerTarget(p)
  // Reserve before I/O so concurrent retries share the same admission and durable write.
  let accepted = false
  const saved = (async () => {
    const [snapshot, images] = await Promise.all([
      store.getSessionSnapshot(sessionId),
      loadPhoneImages(attachments, workspace.path, p.uploadDigests)
    ])
    // No await between checking the live run and handing the message to its engine.
    requireSteerTarget(p)
    if (!snapshot) throw Object.assign(new Error('Session not found'), { code: 'STALE_RUN' })
    const messageId = steerMessageId(commandId)
    if (snapshot.messages.some(message => message.id === messageId))
      throw Object.assign(new Error('Command identifier already belongs to another run'), { code: 'CONFLICT' })
    const event: AgentEvent = {
      type: 'turn_steered', runId, commandId, prompt, timestamp: Date.now(),
      assistantMessageId: turn.accepted.assistantMessageId, ...(attachments.length ? { attachments } : {})
    }
    const next = chatReducer(turn.state, event)
    const assistant = next.messages.at(-1)
    if (next === turn.state || assistant?.id !== event.assistantMessageId ||
        !engines.get(sessionId)?.engine.steer({ id: commandId, prompt, ...(images.length ? { images } : {}) }))
      throw Object.assign(new Error('Current run cannot accept another instruction'), { code: 'STEER_REJECTED' })
    accepted = true
    turn.state = next
    try {
      manager.publish(sessionId, event)
      await store.appendTurnSnapshot(sessionId, runId, assistant, next.messages.filter(isSteerMessage))
    } catch (error) {
      turn.writeError = error
      // Admission is irreversible. Never invite automatic redelivery on a disk error.
      throw Object.assign(new Error('Could not confirm instruction persistence'), { code: 'OUTCOME_UNKNOWN' })
    }
  })()
  turn.steers.set(commandId, { fingerprint, saved })
  try {
    await saved
  } catch (error) {
    if (!accepted) turn.steers.delete(commandId)
    throw error
  }
  return { runId, commandId }
}

async function submit(raw: unknown, writingPath?: string, writingImageIndex?: number, writingTextRange?: [number, number]): Promise<AcceptedTurn> {
  const p = submission.parse(raw)
  // Interactive messages may arrive before a task's first scheduled turn.
  // Check the registry before admit() could bind an unclaimed cron session.
  if (p.sessionId.startsWith('cron-')) {
    const id = p.sessionId.slice('cron-'.length)
    const catalog = await workspaces.snapshot()
    const scope = cronScope(catalog, p.workspace, p.workspaceId)
    const task = loadCrons(p.workspace).find(c => c.id === id)
    if (!task && !catalog.sessionWorkspaces[p.sessionId]) throw new Error('Task not found')
    const membership = scope.membership(id, task?.workspaceId)
    if (membership === 'other') throw new Error('Task belongs to another workspace')
    if (membership === 'unassigned') throw new Error('Choose a workspace for this directory')
    p.workspaceId = scope.workspaceId
  }
  if (p.workspaceId && p.remoteCommandId) await workspaces.assertSession(p.sessionId,p.workspaceId)
  if (!p.remoteCommandId) return submitOnce(p, writingPath, writingImageIndex, writingTextRange)
  const key = JSON.stringify([p.sessionId, p.remoteCommandId])
  // In-flight retries must share admission, while different payloads must reject.
  const fingerprint = remoteTurnFingerprint(p)
  const existing = remoteSends.get(key)
  if (existing) {
    const result = await existing
    const recorded = await store.findRemoteTurn(p.sessionId, p.remoteCommandId)
    if (recorded?.remoteFingerprint !== fingerprint) throw Object.assign(new Error('Command identifier reused with different input'), { code: 'CONFLICT' })
    return result
  }
  const operation = submitOnce(p)
  remoteSends.set(key, operation)
  try { return await operation } finally { remoteSends.delete(key) }
}
async function submitOnce(p: z.infer<typeof submission>, writingPath?: string, writingImageIndex?: number, writingTextRange?: [number, number]): Promise<AcceptedTurn> {
  const remoteFingerprint = p.remoteCommandId ? remoteTurnFingerprint(p) : undefined
  if (p.remoteCommandId) {
    const previous = await store.findRemoteTurn(p.sessionId, p.remoteCommandId)
    if (previous) {
      if (previous.remoteFingerprint !== remoteFingerprint) throw Object.assign(new Error('Command identifier reused with different input'), { code: 'CONFLICT' })
      return { runId: previous.runId, userMessageId: previous.userMessageId, assistantMessageId: previous.assistantMessageId, timestamp: previous.timestamp }
    }
  }
  // A retry may still retrieve a completed command after the ceiling changes.
  requireMobilePermission(p.remotePermissionMode)
  if (p.smokeScenario && process.env.NEXUS_HOST_SMOKE !== '1') throw new Error('Smoke scenario is disabled')
  if (stopping) throw new Error('Agent Host is shutting down')
  if (turns.has(p.sessionId)) throw Object.assign(new Error('Session is busy; cancel and wait before sending again'), { status: 409 })
  // A desktop submission can finish between the queue probe and reservation.
  // Compare here (after idempotent replay) with no await before turns.set().
  if (p.queuePredecessor && (p.queuePredecessor.hostEpoch !== epoch ||
      p.queuePredecessor.lastRunId !== queueCompletions.get(p.sessionId)?.lastRunId))
    throw Object.assign(new Error('任务已切换，请核对队列后继续。'), { code: 'STALE_RUN' })
  // Validate before reserving/writing a turn. Remote choices resolve solely
  // against the trusted desktop config, never a phone-supplied provider config.
  let providerConfig = p.model ? resolveRemoteModel(config.providerConfig, p.model) : p.providerConfig ?? config.providerConfig
  if (p.providerConfig && !p.model && rejectedActiveModel(providerConfig)) throw new Error('当前模型不可用，请重新选择模型')
  if (p.reasoningEffort) providerConfig = { ...providerConfig, reasoningEffort: p.reasoningEffort }
  // Reserve synchronously before filesystem awaits so concurrent submissions cannot overlap.
  const accepted: AcceptedTurn = { runId: randomUUID(), userMessageId: randomUUID(), assistantMessageId: randomUUID(), timestamp: Date.now() }
  let settle!: () => void
  const done = new Promise<void>(resolve => { settle = resolve })
  const turn: Turn = { accepted, state: createInitialChatState(), done, settle, cancelled: false, snapshotAt: 0, steers: new Map() }
  turns.set(p.sessionId, turn)
  turnOutcomes.set(accepted.runId, turn.done.then(() => ({ reason: turn.reason ?? 'error', error: turn.error instanceof Error ? turn.error.message : turn.error !== undefined ? String(turn.error) : undefined })))
  try {
    const saved = await workspaces.admit(p.sessionId,p.workspace,p.workspaceId)
    requireMobilePermission(p.remotePermissionMode)
    // Replays were resolved before reservation. A fresh phone command must
    // retain all verified image bytes before its durable receipt is issued.
    const attachments = p.attachments ?? []
    const phoneImages = p.remoteCommandId && (attachments.length || p.uploadDigests)
      ? await loadPhoneImages(attachments, p.workspace, p.uploadDigests)
      : undefined
    if (!saved) {
      await store.saveSession({ id: p.sessionId, title: p.sessionTitle || p.prompt.slice(0, 60) || 'New Conversation', workspacePath: p.workspace, createdAt: accepted.timestamp, updatedAt: accepted.timestamp, messages: [] } as any)
    } else {
      // 会话命名同步（2026-11-01 反馈）：占位符标题（New Task/未命名）用首条消息命名；
      // sessionTitle（自动化任务）始终同步为任务标题。customTitle≠title 意味着用户手动改过名，不覆盖。
      const placeholder = !saved.title || ['New Task', 'New Conversation'].includes(saved.title.trim())
      const desired = p.sessionTitle ?? (placeholder && saved.title !== p.prompt.slice(0, 60) ? p.prompt.slice(0, 60) : null)
      if (desired && saved.title !== desired && (p.sessionTitle || saved.customTitle === saved.title || placeholder)) {
        await store.renameSession(p.sessionId, desired).catch(error => logger.error('HostStore', 'Session auto-title failed', error))
        // AI 摘要式标题：截断名只是保底，异步升级为 ≤16 字摘要；smoke 环境禁用以保持断言确定性
        if (!p.sessionTitle && placeholder && process.env.NEXUS_HOST_SMOKE !== '1') {
          const fallback = desired
          void generateSessionTitle(p.prompt, providerConfig)
            .then(async ai => {
              if (!ai || stopping) return
              const cur = await store.getSession(p.sessionId).catch(() => null)
              // 写回前校验仍是保底名：用户手动改名 / 已被其他逻辑命名则不覆盖
              if (cur && cur.title === fallback && cur.title !== ai) {
                await store.renameSession(p.sessionId, ai).catch(() => undefined)
                updateIndex()
              }
            })
            .catch(() => undefined)
        }
      }
    }
    const checkpoint = await store.readModelCheckpoint(p.sessionId, undefined, { allowExternalPaths: !p.remoteCommandId })
    requireMobilePermission(p.remotePermissionMode)
    await store.beginTurn(p.sessionId, p.displayPrompt ?? p.prompt, { ...accepted, remoteCommandId: p.remoteCommandId, remoteFingerprint, attachments })
    const fingerprint = JSON.stringify([p.workspace, providerConfig, p.smokeScenario])
    const existing = engines.get(p.sessionId)
    if (existing && existing.fingerprint !== fingerprint) {
      await existing.engine.dispose()
      manager.dropEngine(p.sessionId); engines.delete(p.sessionId)
    }
    if (!engines.has(p.sessionId)) manager.ensureEngine(p.sessionId, { ...p, providerConfig, fingerprint })
    const engine = engines.get(p.sessionId)!.engine
    engine.setWritingSelectionPath(writingPath, writingImageIndex, writingTextRange)
    // 无人值守任务的 per-turn 权限：auto=该回合 bypass；不覆盖普通聊天的模式
    if (p.permissionMode) engine.setPermissionMode(normalizePermissionMode(p.permissionMode === 'auto' ? 'bypass' : 'ask'))
    // 只读任务（能力维度，与审批正交）：强制 bypass（读自动放行）+ 会话只读硬门，
    // 写类工具与不可证只读的命令 fail-closed 拒绝（含 Bash 间接写，压过 bypass）
    if (p.writeAccess === 'readonly') {
      engine.setPermissionMode(normalizePermissionMode('bypass'))
      engine.setSessionReadOnly(true)
    }
    // cron 会话文件写禁令：deny 规则压过 bypass（用户 2026-11-01 指令，仅定时任务回合）
    if (p.restrictFileWrites) engine.addSessionWriteDeny([...CRON_WRITE_TOOLS])
    // A7 cron 会话闸门：无人值守会话禁操自动化注册表生命周期（压过 bypass），回合结束清除
    if (p.sessionId.startsWith('cron-')) engine.setSessionCronContext(true)
    // AUTO-005 allow 档写入边界：根集=[工作区, 产出目录?]（引擎级强制），回合结束清除
    if (p.cronWriteRoots?.length) engine.setSessionCronWriteBoundary(p.cronWriteRoots)
    // 任务级回合上限（Batch 2）：缺省回落引擎默认 25；回合结束重置，防泄漏交互回合
    engine.setMaxSteps(clampMaxTurns(p.maxTurns) ?? CRON_DEFAULT_MAX_TURNS)
    if (checkpoint) engine.setConversationHistory(checkpoint)
    else if (saved) engine.setConversationHistory(await transcriptToModelMessages(saved.messages, { workspaceRoot: p.workspace, allowExternalPaths: !p.remoteCommandId }))
    if (p.remotePermissionMode) {
      // A journaled command is already durable. If the ceiling changed during
      // the write, honor the tighter limit without inviting another submission.
      const ceiling = manager.getDefaultPermissionMode()
      turn.remotePermissionMode = permittedRemoteModes(ceiling).includes(p.remotePermissionMode) ? p.remotePermissionMode : ceiling
      applyMobilePermission(engine, turn.remotePermissionMode)
    }
    const event: AgentEvent = { type: 'turn_started', ...accepted, prompt: p.displayPrompt ?? p.prompt, ...(attachments.length ? { attachments } : {}) }
    turn.state = chatReducer(turn.state, event)
    turn.published = true
    manager.publish(p.sessionId, event)
    void (async () => {
      let reason = 'error'
      let committed = false
      try {
        if (turn.cancelled || stopping) reason = 'aborted'
        else {
          const images = phoneImages ?? await loadImageInputs(attachments, p.workspace, !p.remoteCommandId)
          // 交互回合墙钟（一比一 cron raceTurnOutcome 兜底）：默认 30 分钟，env 可覆盖（E2E 注入）；
          // 流挂死已由 provider watchdog 在 idle 超时收敛，这里兜重试链/工具/子代理等其余挂死向量
          const n = Number(process.env.NEXUS_INTERACTIVE_TURN_TIMEOUT_MS)
          const wallClockMs = Number.isFinite(n) && n > 0 ? n : 30 * 60_000
          const raced = await raceTurnOutcome(
            // A confirmed stop can arrive while image inputs load.
            turn.cancelled || stopping ? Promise.resolve({ reason: 'aborted' }) : manager.run(p.sessionId, p.prompt, { images }) as Promise<{ reason: string }>,
            wallClockMs,
            () => {
              turn.cancelled = true
              // 文案挂到 turn.error，终态提交后再发布（abort 时发布会被 turn_snapshot 覆盖擦除）
              turn.error = `执行超时（${Math.round(wallClockMs / 1000)}s），已中止`
              manager.abort(p.sessionId)
            }
          ) as { reason: string }
          reason = raced.reason
        }
      } catch (error) {
        turn.error = error
        manager.fail(p.sessionId, error instanceof Error ? error.message : String(error))
      }
      turn.reason = reason
      try {
        // A transient snapshot-write error (EBUSY/EPERM on a throttled copy)
        // must NOT void the turn: commitTurn carries the complete final
        // assistant and supersedes every snapshot. Only a failed commit falls
        // back to the interrupted-recovery path below.
        if (turn.writeError) logger.error('HostStore', 'Turn snapshot write failed; committing final content instead', turn.writeError)
        turn.state = chatReducer(turn.state, { type: 'status_change', status: reason === 'completed' ? 'completed' : 'error' })
        const assistant = { parentId: accepted.userMessageId, ...turn.state.messages.find(m => m.id === accepted.assistantMessageId)! }
        await store.commitTurn(p.sessionId, accepted.runId, assistant, engine.getConversationHistory(), reason, turn.state.messages.filter(isSteerMessage))
        committed = true
        manager.publish(p.sessionId, { type: 'turn_snapshot', runId: accepted.runId, message: assistant })
        manager.publish(p.sessionId, { type: 'status_change', status: reason === 'completed' ? 'completed' : reason === 'aborted' ? 'idle' : 'error' })
        // 墙钟超时：终态快照提交后再发错误文案（chatReducer 把错误挂在最后一条消息上，先发会被快照覆盖）
        if (reason === 'timeout' && turn.error) {
          manager.publish(p.sessionId, { type: 'error', message: String(turn.error) })
        }
        updateIndex()
        if (reason === 'completed') void engine.afterTurn().catch(error => logger.error('HostMemory', 'Stop hook failed', error))
      } catch (error) {
        manager.fail(p.sessionId, `Turn persistence failed: ${String(error)}`)
        manager.publish(p.sessionId, { type: 'status_change', status: 'error' })
        await store.recoverInterruptedTurns(p.sessionId).catch(e => logger.error('HostStore', 'Recovery failed', e))
        await engine.dispose(); engines.delete(p.sessionId); manager.dropEngine(p.sessionId)
      } finally {
        queueCompletions.set(p.sessionId, {
          lastRunId: accepted.runId,
          lastFailed: !committed || turn.cancelled || reason !== 'completed',
          interrupted: committed && turn.cancelled && reason === 'aborted'
        })
        resetTurnPolicy(p.sessionId, engine, p.restrictFileWrites)
        for (const request of approvals.get(p.sessionId) ?? []) clearApprovalTimer(request)
        approvals.delete(p.sessionId); conflicts.releaseSession(p.sessionId); turns.delete(p.sessionId); manager.flushAll(); turn.settle()
      }
    })()
    return accepted
  } catch (error) {
    if (turn.remotePermissionMode || writingPath) {
      const engine = engines.get(p.sessionId)?.engine
      if (engine) resetTurnPolicy(p.sessionId, engine)
    }
    await store.recoverInterruptedTurns(p.sessionId).catch(() => undefined)
    queueCompletions.set(p.sessionId, { lastRunId: accepted.runId, lastFailed: true })
    turns.delete(p.sessionId)
    turn.settle()
    throw error
  }
}
/** MCP 面板数据：配置文件视角的全量 server + 首个持有连接的 engine 的实时状态叠加。 */
function mcpHostStatuses() {
  const { servers, invalid, diagnostics } = loadMcpConfig(config.workspaceRoot, ['project', 'user'])
  const byName = new Map<string, any>()
  for (const s of servers) {
    byName.set(s.name, {
      name: s.name,
      scope: s.scope,
      type: s.config.type,
      status: s.config.enabled === false ? 'disabled' : 'disconnected',
      toolCount: 0,
    })
  }
  for (const inv of invalid) {
    if (!byName.has(inv.name)) {
      byName.set(inv.name, { name: inv.name, scope: 'project', type: 'stdio', status: 'failed', toolCount: 0, error: `invalid config: ${inv.error}` })
    }
  }
  for (const { engine } of engines.values()) {
    const manager = getMcpManager(engine.getToolRegistry())
    if (!manager) continue
    const statuses = manager.getStatuses()
    if (statuses.length === 0) continue
    for (const st of statuses) byName.set(st.name, { ...(byName.get(st.name) ?? {}), ...st })
    break
  }
  const allDiagnostics = [...diagnostics, ...invalid.map((i) => ({ file: i.file, error: `server "${i.name}": ${i.error}` }))]
  return { statuses: [...byName.values()], diagnostics: allDiagnostics }
}

/** 配置写入后对各 engine 的 McpManager 热应用（重连/禁用/移除）。 */
async function applyMcpChangeToEngines(name: string): Promise<string[]> {
  const results: string[] = []
  for (const { engine } of engines.values()) {
    const manager = getMcpManager(engine.getToolRegistry())
    if (!manager) continue
    try {
      results.push(await manager.reloadServer(name))
    } catch (error) {
      logger.error('HostMcp', `reload server "${name}" failed`, error)
      results.push('failed')
    }
  }
  return results
}

async function dispatch(method: string, p: any): Promise<unknown> {  if (method === 'init') {
    if (config) throw new Error('Host already initialized')
    config = p
    if (config.memoryConfigDir) process.env.NEXUS_CONFIG_DIR = config.memoryConfigDir
    logger.setLogDir(join(config.indexDir, 'logs'))
    store = new SessionStore(config.sessionDir); await store.init(); await store.recoverInterruptedTurns()
    composerHistory = new ComposerHistoryStore(config.composerHistoryPath ?? join(config.indexDir, '..', 'history.jsonl')); await composerHistory.init()
    // 先收敛上一个已退出 host 遗留的 running run，再启动新的调度器。
    // 另一实例正在写 ledger 时不阻塞 host 启动，下一次启动/调度周期再收敛。
    try {
      for (const recorded of reconcileAutomationTransactions(config.workspaceRoot)) send({ type: 'cron-run', hostEpoch: epoch, run: recorded })
      for (const recovered of recoverInterruptedRuns(config.workspaceRoot, Date.now(), epoch)) send({ type: 'cron-run', hostEpoch: epoch, run: recovered })
    } catch (error) {
      logger.warn('HostCron', 'run ledger recovery deferred because the ledger is busy', error)
    }
    index = new SQLiteIndexService(join(config.indexDir, 'sessions.sqlite')); await index.init(); await index.refresh(store)
    workspaces = new WorkspaceController(join(config.indexDir, '..', 'workspaces'), store,
      id => turns.has(id) || !!engines.get(id)?.engine.subagentManager?.hasRunning())
    await workspaces.init(config.workspaceRoot)
    memory = new MemoryFileService({ cwd: config.workspaceRoot, configDir: config.memoryConfigDir, autoMemoryDirectory: config.providerConfig.memory?.autoMemoryDirectory, sources: buildMemoryDirectorySources(config.providerConfig.memory?.autoMemoryDirectory) })
    manager = new SessionManager({
      createEngine: (sessionId, ctx: any) => {
        const engine = createDefaultAgentEngine({ workspaceRoot: ctx.workspace, providerConfig: ctx.providerConfig, desktopRuntime: true, sessionId, memoryPolicy: ctx.providerConfig.memory, memoryJobStorePath: join(config.memoryConfigDir ?? config.indexDir, 'memory-jobs.json'), transcriptDir: config.sessionDir, docConflict: conflicts,
          listOtherSessionsTouchedSince: async since => {
            const root = normalizeCanonicalPath(canonicalGitRoot(ctx.workspace))
            return (await store.listSessions()).filter(s => s.id !== sessionId && s.updatedAt > since && s.workspacePath && normalizeCanonicalPath(canonicalGitRoot(s.workspacePath)) === root).map(s => s.id)
          },
          ...(ctx.smokeScenario ? { customProvider: {
            async chatStream(messages, _tools, onChunk) {
              if (messages.some(m => m.role === 'tool')) { onChunk({ content: 'Approval handled.' }); return { fullContent: 'Approval handled.', fullThinking: '', toolCalls: [] } }
              const command = ctx.smokeScenario === 'process'
                ? "$p=Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru; Write-Output ('grandchild:'+$p.Id); Start-Sleep -Seconds 60"
                : "Set-Content -LiteralPath 'approval-side-effect.txt' -Value 'executed'"
              return { fullContent: '', fullThinking: '', toolCalls: [{ id: randomUUID(), name: 'Bash', arguments: { command } }] }
            },
          } } : ctx.prompt.startsWith('__perf') ? { customProvider: createPerfLoadProvider({ totalChars: 6000, chunkChars: 120, delayMs: 25, burstEvery: 8, burstChars: 10240 }) } : {}) })
        engines.set(sessionId, { engine, fingerprint: ctx.fingerprint }); return adapt(sessionId, engine)
      },
      onEvent: intercept,
      onOutbound: batch => send({ type: 'events', batch: batch.map(item => {
        const prevSeq = outboundSeq.get(item.sessionId) ?? 0
        outboundSeq.set(item.sessionId,item.seq)
        return {...item, prevSeq, hostEpoch:epoch, runId:publishedTurn(item.sessionId)?.accepted.runId}
      }) }),
    })
    cronRegister(config.workspaceRoot)
    return { ready: true, pid: process.pid, versions: process.versions }
  }
  if (!config) throw new Error('Host is not initialized')
  if (stopping && method.startsWith('provider.')) throw new Error('Agent Host is shutting down')
  switch (method) {
    case 'workspace.catalog': return workspaces.snapshot()
    case 'workspace.action': return workspaces.action(p)
    case 'workspace.path': return workspaces.path(p.id)
    case 'remote.capabilities': {
      const desktopPermissionMode = manager.getDefaultPermissionMode()
      return { desktopPermissionMode, permissionModes: permittedRemoteModes(desktopPermissionMode), taskQueue: true, steer: true, planFeedback: true, runGuard: true, sessionRevision: true, history: TURN_HISTORY, files: { readOnly: true, textLimit: FILE_TEXT_LIMIT, imageLimit: FILE_IMAGE_LIMIT, pageSize: FILE_LIST_PAGE }, git: { readOnly: true, changeLimit: GIT_CHANGE_LIMIT, diffLimit: GIT_DIFF_LIMIT } }
    }
    case 'remote.steer': return steer(p)
    case 'remote.receipt': {
      const { sessionId, workspaceId, commandId } = remoteSessionScopeSchema.required()
        .extend({ commandId: z.string().uuid() }).parse(p)
      await workspaces.assertSession(sessionId, workspaceId)
      // A durable turn-start may already be visible during dispatch. Wait for
      // admission to succeed instead of reporting an unconfirmed submission.
      const pending = remoteSends.get(JSON.stringify([sessionId, commandId]))
      if (pending && !await pending.catch(() => null)) return null
      const record = await store.findRemoteTurn(sessionId, commandId)
      await workspaces.assertSession(sessionId, workspaceId)
      if (!record?.remoteFingerprint) return null
      const { runId, userMessageId, assistantMessageId, timestamp, remoteFingerprint } = record
      return { runId, userMessageId, assistantMessageId, timestamp, remoteFingerprint }
    }
    case 'remote.queueInterrupt': {
      const target = remoteSessionScopeSchema.required().extend({
        expectedRunId: z.string().min(1).max(200),
        confirmed: z.literal(true),
        remotePermissionMode: remotePermissionModeSchema.optional(),
        model: remoteModelSelectionSchema.optional()
      }).parse(p)
      const { sessionId, workspaceId, expectedRunId } = target
      await workspaces.assertSession(sessionId, workspaceId)
      // Validate replacement options before stopping a still-useful turn.
      requireMobilePermission(target.remotePermissionMode)
      if (target.model) resolveRemoteModel(config.providerConfig, target.model)
      const turn = publishedTurn(sessionId)
      if (!turn || stopping || !matchesRun(target))
        throw Object.assign(new Error('当前任务已结束或切换'), { code: 'STALE_RUN' })
      if (approvals.get(sessionId)?.length)
        throw Object.assign(new Error('当前任务等待审批，请先处理审批请求'), { code: 'APPROVAL_PENDING' })
      turn.cancelled = true
      manager.abort(sessionId)
      await turn.done
      const outcome = queueCompletions.get(sessionId)
      if (turns.has(sessionId) || outcome?.lastRunId !== expectedRunId || !outcome.interrupted)
        throw Object.assign(new Error('未确认中断结果，请核对会话'), { code: 'STALE_RUN' })
      return { hostEpoch: epoch, ...outcome }
    }
    case 'remote.queueState': {
      const { sessionId, workspaceId } = remoteSessionScopeSchema.parse(p)
      await workspaces.assertSession(sessionId, workspaceId)
      // Reservations and terminal writes are busy even before/after publication.
      return { hostEpoch: epoch, runId: turns.get(sessionId)?.accepted.runId, lastFailed: false, ...queueCompletions.get(sessionId) }
    }
    case 'remote.revision': {
      const { sessionId, workspaceId } = remoteSessionScopeSchema.parse(p)
      await workspaces.assertSession(sessionId, workspaceId)
      return { hostEpoch: epoch, seq: outboundSeq.get(sessionId) ?? 0 }
    }
    case 'remote.history': {
      const query = turnPageRequestSchema.parse(p)
      await workspaces.assertSession(query.sessionId,query.workspaceId)
      const record = await store.getSession(query.sessionId)
      if (!record) throw new Error('Session not found')
      return turnPage(record,epoch,query)
    }
    case 'remote.git.status': return workspaceGit.status(p)
    case 'remote.git.diff': return workspaceGit.diff(p)
    case 'remote.file.list': return workspaceFiles.list(p)
    case 'remote.file.read': return workspaceFiles.read(p)
    case 'remote.models': return remoteModelCatalog(config.providerConfig)
    case 'config.validate': new MemoryFileService({ cwd: config.workspaceRoot, configDir: config.memoryConfigDir, autoMemoryDirectory: p.memory?.autoMemoryDirectory, sources: buildMemoryDirectorySources(p.memory?.autoMemoryDirectory) }); return true
    case 'config.update': {
      const service = new MemoryFileService({ cwd: config.workspaceRoot, configDir: config.memoryConfigDir, autoMemoryDirectory: p.memory?.autoMemoryDirectory, sources: buildMemoryDirectorySources(p.memory?.autoMemoryDirectory) })
      config.providerConfig = p; memory = service; return true
    }
    case 'desktop.snapshot': applyDesktopSnapshot(p); return true
    case 'turn.submit':
    case 'send': {
      const { writingPath, writingImageIndex, writingTextRange, ...input } = p
      if (writingTextRange !== undefined && (!writingPath || writingImageIndex !== undefined ||
          !Array.isArray(writingTextRange) || writingTextRange.length !== 2 ||
          !writingTextRange.every(Number.isSafeInteger) || writingTextRange[0] < 0 ||
          writingTextRange[1] < writingTextRange[0])) throw new Error('NO_ANCHOR')
      if (writingImageIndex !== undefined && (!writingPath || !Number.isSafeInteger(writingImageIndex) ||
          writingImageIndex < 0)) throw new Error('NO_ANCHOR')
      if (writingPath === undefined) return submit(input)
      if (typeof writingPath !== 'string' || !isAbsolute(writingPath) || !/\.docx$/i.test(writingPath) ||
          input.remoteCommandId || input.smokeScenario) throw new Error('WRONG_DOCUMENT')
      return submit(input, writingPath, writingImageIndex, writingTextRange)
    }
    case 'abort': {
      if (p?.workspaceId) await workspaces.assertSession(p.sessionId,p.workspaceId)
      if (!matchesRun(p)) throw Object.assign(new Error('任务已结束或已切换，请刷新会话后重试'), { code: 'STALE_RUN' })
      const selected = p?.sessionId ? [p.sessionId] : [...turns.keys()]
      for (const sid of selected) { const turn = turns.get(sid); if (turn) turn.cancelled = true; manager.abort(sid) }
      await Promise.all(selected.map(sid => turns.get(sid)?.done)); return true
    }
    case 'approval': {
      if (p?.workspaceId) await workspaces.assertSession(p.sessionId,p.workspaceId)
      if (!matchesRun(p)) return false
      if (p.planFeedback) {
        const request = approvals.get(p.sessionId)?.find(item => item.id === p.requestId)
        const reason = p.verdict?.reason
        if (!p.expectedRunId || !request || (request.toolName !== 'ExitPlanMode' && request.toolName !== 'exit_plan_mode') ||
          p.verdict?.approved !== false || typeof reason !== 'string' || !reason.trim() || reason.length > 2000) return false
      }
      if (p.sessionId) {
        if (turns.get(p.sessionId)?.remotePermissionMode && !p.expectedRunId) return false
        return resolveApproval(p.sessionId, p.requestId, p.verdict)
      }
      // A legacy desktop auto-responder has no session ID. Never route it to
      // an explicit phone turn or guess between identically named requests.
      const owners = [...approvals].filter(([, queue]) => queue.some(request => request.id === p.requestId))
      if (owners.length !== 1 || owners[0][1].some(request => request.id === p.requestId && request.skipDesktopAutoApproval)) return false
      return resolveApproval(owners[0][0], p.requestId, p.verdict)
    }
    case 'permission.set': manager.setDefaultPermissionMode(normalizePermissionMode(p)); return true
    case 'permission.get': return manager.getDefaultPermissionMode()
    case 'cron.list': {
      const scope = cronScope(await workspaces.snapshot(), p.workspace, p.workspaceId)
      return loadCrons(p.workspace).filter(c => scope.membership(c.id, c.workspaceId) !== 'other')
    }
    case 'cron.delete': {
      const scope = cronScope(await workspaces.snapshot(), p.workspace, p.workspaceId)
      const deleted = updateCrons(p.workspace, crons => {
        const index = crons.findIndex(c => c.id === p.id)
        if (index < 0) return false
        const membership = scope.membership(p.id, crons[index].workspaceId)
        if (membership === 'other') return false
        if (membership === 'unassigned') throw new Error('Choose a workspace for this directory')
        crons.splice(index, 1)
        return true
      })
      if (deleted === undefined) throw new Error('Cron registry is busy; retry the delete')
      return deleted
    }
    case 'cron.save': {
      const owner = await workspaces.resolveCronWorkspace(p.workspace, cronSessionId(p.task.id), p.workspaceId)
      return saveCronTask(p.workspace, p.task, owner, p.mode)
    }
    case 'cron.runNow': {
      // 手动触发：提交受理即返回（不阻塞 IPC 30s 超时），终态经 cron-run 推送
      const scope = cronScope(await workspaces.snapshot(), p.workspace, p.workspaceId)
      const crons = loadCrons(p.workspace)
      const entry = crons.find((c) => c.id === p.id)
      if (!entry || scope.membership(entry.id, entry.workspaceId) === 'other') return { ok: false, error: 'Task not found' }
      try {
        const { accepted } = await submitCronRun(entry, p.workspace, 'manual')
        await accepted
      } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
      // 受理后即时记账（B1 写序，与调度自动路径一致）；注册表锁内合并，不复活期间被删任务。
      // F-2 修复：锁忙时有限重试，耗尽则告警（lastFiredAt 缺失会使 55s 去重锚丢失，手动高频触发可重复执行）
      const accounting = recordManualFireAccounting(p.workspace, (crons) => {
        const mine = crons.find((c) => c.id === entry.id)
        if (mine) mine.lastFiredAt = new Date().toISOString()
        return Boolean(mine)
      })
      if (accounting === 'busy-exhausted') logger.warn('HostCron', `手动触发 lastFiredAt 记账重试耗尽（注册表锁忙），55s 去重锚缺失：${entry.id}`)
      return { ok: true }
    }
    case 'cron.parseNatural': {
      // NL 创建解析（Batch 5）：复用可信桌面配置的一次轻量 LLM 调用；失败/超时由调用方降级
      if (process.env.NEXUS_HOST_SMOKE === '1') return { ok: false, reason: 'smoke 环境禁用 NL 解析' }
      const text = String(p?.text ?? '').trim()
      if (!text) return { ok: false, reason: '描述为空' }
      return parseNaturalLanguageTask(text.slice(0, 2000), config.providerConfig)
    }
    case 'cron.runs': {
      const scope = cronScope(await workspaces.snapshot(), p.workspace, p.workspaceId)
      const owners = new Map(loadCrons(p.workspace).map(task => [task.id, task.workspaceId]))
      const runs = loadRuns(p.workspace, p.cronId).filter(run =>
        scope.membership(run.cronId, run.workspaceId ?? owners.get(run.cronId)) === 'own')
      return typeof p.limit === 'number' ? runs.slice(0, p.limit) : runs
    }
    case 'cron.setWorkspace': cronRegister(p.workspace); return true
    case 'memory.projects': return memory.projects(p?.cwd)
    case 'memory.files': return memory.files(p.projectId)
    case 'memory.read': return memory.read(p.projectId, p.path)
    case 'memory.write': {
      const result = await memory.write(p)
      for (const { engine } of engines.values()) engine.getMemoryManager().invalidateCache()
      return result
    }
    case 'session.list': {
      await indexTail
      await index.refresh(store)
      const sessions = await index.listSessions(p?.workspace)
      return scopeSessions(await workspaces.snapshot(), sessions, p?.workspaceId)
    }
    case 'session.search': await indexTail; await index.refresh(store); return index.search(p.query, p.workspace, p.limit)
    case 'remote.snapshot':
    case 'session.get': {
      const scoped = method === 'remote.snapshot' || !!p.workspaceId
      const workspaceId = scoped
        ? (await workspaces.assertSession(p.id, p.workspaceId)).id
        : (await workspaces.snapshot()).sessionWorkspaces[p.id]
      let record: SessionRecord | null
      let turn: Turn | undefined
      // Never pair an old transcript with a cursor that filters out a newer
      // start/commit. Live deltas within one turn are covered by the overlay below.
      for (let attempt = 0; ; attempt++) {
        if (attempt === 5) throw Object.assign(new Error('会话更新过多，请重新订阅'), { code: 'SNAPSHOT_OVERFLOW' })
        const reserved = turns.get(p.id)
        turn = publishedTurn(p.id)
        const seq = outboundSeq.get(p.id)
        record = await store.getSession(p.id)
        if (scoped) await workspaces.assertSession(p.id, workspaceId)
        if (reserved !== turns.get(p.id) || turn !== publishedTurn(p.id)) continue
        // A whole turn can start and finish while both observations look idle.
        if (!turn && seq !== outboundSeq.get(p.id)) continue
        if (turn?.reason !== undefined) { await turn.done; continue }
        if (!record) return null
        // Setup can write a placeholder then fail and recover without any event.
        if (!reserved && record.messages.at(-1)?.isStreaming) continue
        if (reserved && !turn) {
          // beginTurn can persist both placeholders before setup succeeds.
          // A failed reservation emits neither turn_started nor a terminal event.
          const start = record.messages.findIndex(m => m.id === reserved.accepted.userMessageId)
          if (start >= 0) {
            record.messages = record.messages.slice(0, start)
            record.activeLeafId = record.messages.at(-1)?.id ?? null
            record.lastPrompt = [...record.messages].reverse().find(m => m.role === 'user')?.content.slice(0, 200)
          }
        }
        break
      }
      const status = turn ? engines.get(p.id)?.engine.getStatus() ?? 'thinking' : 'idle'
      const runtimeStatus = turn && ['completed', 'error', 'idle'].includes(status) ? 'thinking' : status
      const assistant = turn?.state.messages.find(m => m.id === turn.accepted.assistantMessageId)
      if (assistant?.isStreaming) {
        const snapshot = { parentId: turn!.accepted.userMessageId, ...structuredClone(assistant) }
        // The journal read may have raced the steer event. Overlay the complete
        // live suffix before issuing a cursor that would hide that event.
        const steers = structuredClone(turn!.state.messages.filter(isSteerMessage))
        const suffix = new Set([snapshot.id, ...steers.map(message => message.id)])
        record.messages = [...record.messages.filter(message => !suffix.has(message.id)), ...steers, snapshot]
        if (steers.length) record.lastPrompt = steers.at(-1)!.content.slice(0, 200)
        // Ordered barrier restores a reopened pane before subsequent deltas;
        // the final snapshot still waits for the durable commit.
        manager.publish(p.id, { type: 'turn_snapshot', runId: turn!.accepted.runId, message: snapshot })
        manager.publish(p.id, { type: 'status_change', status: runtimeStatus })
        for (const request of approvals.get(p.id) ?? []) manager.publish(p.id, { type: 'approval_required', request })
      }
      const session = { ...record, workspaceId, runtime: { status: runtimeStatus, ...(turn ? { runId: turn.accepted.runId } : {}), pendingApprovals: approvals.get(p.id) ?? [] } }
      if (method === 'remote.snapshot') {
        manager.flushAll()
        if (p.turns === true) {
          const page = turnPage(session,epoch)
          return {session:{...session,messages:page.messages},history:page.history,hostEpoch:epoch,seq:outboundSeq.get(p.id) ?? 0}
        }
        return { session, hostEpoch: epoch, seq: outboundSeq.get(p.id) ?? 0 }
      }
      return session
    }
    case 'session.create': { const value = await workspaces.createSession(p.title, p.workspace || config.workspaceRoot, p.workspaceId); updateIndex(); return value }
    case 'session.append': if (turns.has(p.sessionId)) throw new Error('Cannot append while a turn runs'); { const value = await store.appendMessage(p.sessionId, p.message); updateIndex(); return value }
    case 'composerHistory.get': return composerHistory.readAll()
    case 'composerHistory.metadata': return composerHistory.metadata()
    case 'composerHistory.lookup': return composerHistory.lookup(p.logId, p.offset)
    case 'composerHistory.batch': return composerHistory.lookupBatch(p)
    case 'composerHistory.append': return composerHistory.append(p.sessionId, p.entry)
    case 'composerHistory.migrate': return composerHistory.migrate(p.sessionId, p.entries)
    case 'session.delete': {
      const turn = turns.get(p.id); if (turn) turn.cancelled = true
      manager.abort(p.id); await turn?.done; await engines.get(p.id)?.engine.dispose(); engines.delete(p.id); manager.dropEngine(p.id)
      const value = await workspaces.remove(p.id); queueCompletions.delete(p.id); updateIndex(); return value
    }
    case 'session.fork': { const value = await workspaces.fork(p.sessionId, p.fromMessageId, p.title); updateIndex(); return value }
    case 'session.branch': if (turns.has(p.sessionId)) throw new Error('Cannot change branch while running'); return store.setActiveBranch(p.sessionId, p.leafId)
    case 'session.rename': return store.renameSession(p.sessionId, p.title)
    case 'session.tag': return store.setSessionTag(p.sessionId, p.tag)
    // R9 子代理 UI 检查口:跨会话聚合列表 + 单代理详情(含子代理对话)
    // R10 (O2): 引擎已销毁/宿主重启的子代理从磁盘转录只读还原(list 合并
    // 磁盘-only 条目;detail 内存未命中读盘)。模型面不变——list_agents/
    // wait_agent 仍只认内存态。
    case 'subagents.list': {
      const out: any[] = []
      const liveIds = new Set<string>()
      for (const [sessionId, entry] of engines) {
        const mgr = entry.engine.subagentManager
        if (!mgr) continue
        for (const agent of mgr.listForUi()) {
          liveIds.add(JSON.stringify([sessionId, agent.agent_id]))
          out.push({ ...agent, session_id: sessionId, read_only: agent.read_only || sessionId.startsWith('cron-') })
        }
      }
      for (const meta of listDiskSubagents(config.sessionDir)) {
        if (liveIds.has(JSON.stringify([meta.session_id, meta.agent_id]))) continue
        out.push({
          source: 'transcript', read_only: true, agent_path: meta.agent_path,
          model: meta.model, provider_id: meta.provider_id, parent_agent_id: meta.parent_agent_id,
          workspace_root: meta.workspace_root,
          agent_id: meta.agent_id,
          agent_type: meta.agent_type,
          task_name: meta.task_name,
          status: meta.status,
          created_at: meta.created_at,
          finished_at: meta.finished_at,
          session_id: meta.session_id,
        })
      }
      return out
    }
    case 'subagents.detail': {
      const entry = engines.get(String(p.sessionId))
      const live = entry?.engine.subagentManager?.inspect(String(p.agentId))
      if (live?.source === 'host') {
        const available = !String(p.sessionId).startsWith('cron-') && !live.read_only &&
          await workspaces.assertSession(String(p.sessionId)).then(() => true, () => false)
        return { ...live, host_epoch: epoch, read_only: !available }
      }
      if (live) return live
      return readSubagentDetail(config.sessionDir, String(p.sessionId), String(p.agentId))
    }
    case 'subagents.control': {
      const input = subagentControlSchema.parse(p)
      if (input.hostEpoch !== epoch) throw new Error('Subagent host changed')
      return workspaces.withSession(input.sessionId, async () => {
        const engine = engines.get(input.sessionId)?.engine
        if (!engine?.subagentManager || input.sessionId.startsWith('cron-') ||
          (input.action === 'send' && engine.getPermissionMode() !== manager.getDefaultPermissionMode())) {
          throw new Error('Subagent session is not available for interactive use')
        }
        await engine.subagentManager.control(input)
        return true
      })
    }
    case 'context.usage': {
      const entry = engines.get(String(p.sessionId))
      return entry?.engine.getContextUsage() ?? null
    }
    case 'health': return { pid: process.pid, versions: process.versions, sessions: engines.size, active: turns.size, processes: getRuntimeProcesses() }
    case 'mcp.list': return mcpHostStatuses()
    case 'mcp.save': {
      const validated = validateMcpServerInput(p.config)
      if (!validated.ok) throw new Error(`Invalid MCP server config: ${validated.error}`)
      const scope: McpConfigScope = p.scope === 'user' ? 'user' : 'project'
      if (!p.name || typeof p.name !== 'string') throw new Error('MCP server name is required')
      saveMcpServer(config.workspaceRoot, scope, p.name, validated.config)
      const results = await applyMcpChangeToEngines(p.name)
      return { ok: true, applied: results }
    }
    case 'mcp.remove': {
      const scope: McpConfigScope = p.scope === 'user' ? 'user' : 'project'
      removeMcpServer(config.workspaceRoot, scope, p.name)
      const results = await applyMcpChangeToEngines(p.name)
      return { ok: true, applied: results }
    }
    case 'mcp.toggle': {
      // 翻转 enabled 需以现配置全量为底（面板不持有完整 config，直接 save 会丢字段）
      const { servers } = loadMcpConfig(config.workspaceRoot, ['project', 'user'])
      const entry = servers.find((s) => s.name === p.name)
      if (!entry) throw new Error(`MCP server "${p.name}" is not configured`)
      const next = { ...entry.config, enabled: entry.config.enabled === false ? true : false }
      saveMcpServer(config.workspaceRoot, entry.scope, entry.name, next)
      const results = await applyMcpChangeToEngines(entry.name)
      return { ok: true, enabled: next.enabled !== false, applied: results }
    }
    case 'mcp.reload': {
      const results = await applyMcpChangeToEngines(p.name)
      return { ok: true, applied: results }
    }
    case 'mcp.disconnect': {
      for (const { engine } of engines.values()) {
        const manager = getMcpManager(engine.getToolRegistry())
        if (manager) await manager.disconnectServer(p.name).catch(() => undefined)
      }
      return mcpHostStatuses()
    }
    case 'provider.codexAccount': {
      const { account } = await probeCodexAccount()
      if (config.providerConfig.providers?.some(provider => provider.id === 'codex' && provider.enabled)) {
        invalidateAvailabilityCache()
      }
      return account
    }
    case 'provider.test': return testProviderConnectivity(p)
    // 模型下拉的可用性校验:列表命中即确证,未命中逐个 1-token ping(见 providerAvailability.ts)
    case 'provider.availability': return probeProviderAvailability(config.providerConfig, { force: p?.force === true })
    case 'test.runtime': {
      if (process.env.NEXUS_HOST_SMOKE !== '1') throw new Error('Smoke capability is disabled')
      const filePath = join(config.indexDir, 'host-smoke.docx')
      const context = { workspaceRoot: config.indexDir }
      await docxCreateTool.execute({ filePath, content: '<h1>Host smoke</h1><p>SQLite and jsdom loaded.</p>' }, context)
      const read = wordTools.find(t => t.name === 'docx_get_context')!
      const result = await read.execute({ filePath }, context)
      return { filePath, result, versions: process.versions, pid: process.pid }
    }
    case 'test.document': if (process.env.NEXUS_HOST_SMOKE !== '1') throw new Error('Smoke capability is disabled'); return runDocsCommandForPath(p.command, p.docPath, p.payload)
    case 'test.crash': if (process.env.NEXUS_HOST_SMOKE !== '1') throw new Error('Smoke capability is disabled'); process.exit(23)
    case 'shutdown': {
      stopping = true; stopCronRunner(); for (const turn of turns.values()) turn.cancelled = true
      manager.abortAll()
      shutdownCodexAppServers()
      await Promise.all([...turns.values()].map(t => t.done))
      await Promise.all([...engines.values()].map(e => e.engine.dispose())); await closeRuntimeProcesses(); closeHeadlessSessions(); manager.dispose(); await indexTail; await index.close(); return true
    }
    default: throw new Error(`Unknown Host method: ${method}`)
  }
}
port.on('message', async (event: { data: HostMessage }) => {
  const raw = event.data
  if (raw.hostEpoch !== epoch) return
  if (raw.type === 'response') {
    const item = reverse.get(raw.requestId); if (!item) return
    clearTimeout(item.timer); reverse.delete(raw.requestId)
    if (raw.error) item.reject(Object.assign(new Error(raw.error.message), raw.error)); else item.resolve(raw.result)
    return
  }
  const parsed = hostRequestSchema.safeParse(raw)
  if (!parsed.success) return
  try { const result = await dispatch(parsed.data.method, parsed.data.params); send({ type: 'response', requestId: parsed.data.requestId, result }) }
  catch (error) { send({ type: 'response', requestId: parsed.data.requestId, error: serializeHostError(error) }) }
})
