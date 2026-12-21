import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { formatPersonDetail } from '../../shared/clientErrorRedaction'
import { redactSecrets as redactCanonicalSecrets } from '../../shared/secretRedaction'
import type {
  CatsApprovalDecideInput,
  CatsApprovalStatus,
  CatsApprovalUpdatedEvent,
} from '../../shared/catsApproval'
import {
  CatsApprovalStore,
  CatsApprovalStoreError,
  sanitizeApprovalActsForReference,
  sanitizeApprovalReferenceString,
  sanitizeApprovalRequestedMode,
  type CatsApprovalCancelReason,
  type CatsApprovalExpiredReason,
  type CatsApprovalResolvedBy,
  type CatsStoredApproval,
} from './CatsApprovalStore'

export { CatsApprovalStore, CatsApprovalStoreError, CATS_APPROVAL_STORE_VERSION } from './CatsApprovalStore'
export type {
  CatsApprovalAuditFields,
  CatsApprovalCancelReason,
  CatsApprovalExpiredReason,
  CatsApprovalResolvedBy,
  CatsApprovalStoreFile,
  CatsApprovalStoreFileVersion,
  CatsApprovalStoreOptions,
  CatsStoredApproval,
} from './CatsApprovalStore'

/** cancelApproval 的调用方身份：user（用户主动）/ run（run 收尾）/ shutdown（宿主关闭）。 */
export type CatsApprovalCancelActor = 'user' | 'run' | 'shutdown'

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000
/** 终态条目的默认保留期（启动时 prune 用）；重启后未决项永久留在历史里直至超过该期限。 */
export const DEFAULT_APPROVAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PREVIEW_CHARS = 240

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => cloneValue(item))
  if (isPlainObject(value)) {
    const cloned: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      cloned[key] = cloneValue(item)
    }
    return cloned
  }
  return value
}

function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  return cloneValue(value) as Record<string, unknown>
}

function cloneApproval(record: CatsStoredApproval): CatsStoredApproval {
  return cloneValue(record) as CatsStoredApproval
}

function normalizeCancelReason(
  actor: CatsApprovalCancelActor,
  reason?: string
): CatsApprovalCancelReason {
  if (
    reason === 'run_cancelled' ||
    reason === 'user' ||
    reason === 'shutdown' ||
    reason === 'interrupted'
  ) {
    return reason
  }
  if (actor === 'run') return 'run_cancelled'
  if (actor === 'shutdown') return 'shutdown'
  return 'user'
}

/**
 * 解析默认 store 路径：仅在 Electron 主进程运行时使用 `app.getPath('userData')/cats/asks.json`。
 * 非 Electron（vitest / node 脚本）返回 null，由 CatsApprovalStore 退回纯内存模式，
 * 避免测试误写真实 userData 或 C 盘。
 */
export function resolveDefaultApprovalStorePath(): string | null {
  const versions = process.versions as Record<string, string | undefined>
  if (!versions.electron) return null
  try {
    const require = createRequire(import.meta.url)
    const electron = require('electron') as { app?: { getPath?: (name: string) => string } }
    const userData = electron?.app?.getPath?.('userData')
    if (typeof userData === 'string' && userData.trim() !== '') {
      return path.join(userData, 'cats', 'asks.json')
    }
  } catch {
    // Electron 运行时解析失败时退回内存存储，不猜测路径。
  }
  return null
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => (item === undefined ? null : canonicalizeValue(item)))
  }
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    const val = record[key]
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val)
    }
  }
  return sorted
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value))
}

export function computeArgsHash(args: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalizeJson(args), 'utf8').digest('hex')
}

export function redactPreviewText(text: string): string {
  return redactCanonicalSecrets(text, {
    placeholder: '[REDACTED]',
    keyPlaceholder: '[REDACTED_KEY]',
    tokenPlaceholder: '[REDACTED_KEY]',
  })
}

export function buildArgsPreview(toolName: string, args: Record<string, unknown>): string {
  const targetPath = typeof args.path === 'string' ? args.path.trim() : ''
  let summary = ''
  if (toolName === 'write_file') {
    const content = typeof args.content === 'string' ? args.content : ''
    const bytes = Buffer.byteLength(content, 'utf8')
    summary = `path=${targetPath || '(missing)'} (${bytes} bytes)`
  } else if (toolName === 'edit_file') {
    const oldLen = typeof args.old_text === 'string' ? args.old_text.length : 0
    const newLen = typeof args.new_text === 'string' ? args.new_text.length : 0
    summary = `path=${targetPath || '(missing)'} (-${oldLen}/+${newLen} chars)`
  } else if (toolName === 'delete_file') {
    summary = `path=${targetPath || '(missing)'}`
  } else {
    summary = canonicalizeJson(args)
  }
  const redacted = redactPreviewText(summary)
  return redacted.length > MAX_PREVIEW_CHARS
    ? `${redacted.slice(0, MAX_PREVIEW_CHARS - 1)}…`
    : redacted
}

export interface RequestApprovalParams {
  run_id: string
  cat_id: string
  tool_call_id: string
  tool_name: string
  normalized_args_hash: string
  workspace_path: string
  permission_mode: string
  args_preview: string
  tool_args?: Record<string, unknown>
  /** P0D WP4 可选审计引用：Host 会话标识；仅作记录，不参与放行判断。 */
  session_id?: string
  /** P0D WP4 可选引用：客户端 acts_for 仅作参考，host 须以本地 bot_conversation_acts_for 复核。 */
  acts_for?: string
  /** P0D WP4 可选：原始请求档位（如 full-access），与生效 permission_mode 分开审计。 */
  requested_mode?: string
}

export interface VerifyApprovalExpected {
  run_id: string
  cat_id: string
  tool_call_id: string
  tool_name: string
  normalized_args_hash: string
  workspace_path: string
  permission_mode: string
}

export type VerifyAndConsumeResult =
  | { ok: true; approval: CatsStoredApproval }
  | { ok: false; code: string; reason: string }

export interface CatsApprovalStoreErrorContext {
  operation: string
  approvalId?: string
}

/** P0D WP4 观测事件：已答（approved）但未投递（无 consumed_at）的审计信号；不改变状态机。 */
export type CatsApprovalAnsweredUndeliveredReason =
  | 'redelivery_failed'
  | 'delivery_timeout'
  | 'restart_expired'

export interface CatsApprovalAnsweredUndeliveredEvent {
  type: 'answered_undelivered'
  approval_id: string
  run_id: string
  cat_id: string
  tool_call_id: string
  tool_name: string
  permission_mode: string
  session_id?: string
  acts_for?: string
  requested_mode?: string
  /** 事件发生后的条目状态：回投失败时仍是 approved；超时/重启为 expired。 */
  status: CatsApprovalStatus
  expired_reason?: CatsApprovalExpiredReason
  reason: CatsApprovalAnsweredUndeliveredReason
  consumed: false
  occurred_at: number
  /** 已脱敏的短错误摘要（仅 redelivery_failed 可能携带）。 */
  detail?: string
}

export type CatsApprovalObservationEvent = CatsApprovalAnsweredUndeliveredEvent

export interface CatsApprovalBridgeOptions {
  nowFn?: () => number
  defaultTimeoutMs?: number
  onUpdated?: (event: CatsApprovalUpdatedEvent) => void
  /** P0D WP4: 观测事件（answered_undelivered）；仅观测，不参与状态迁移/放行决策。 */
  onObservation?: (event: CatsApprovalObservationEvent) => void
  /** 直接注入 store（单测推荐：指向 D:\Temp 临时目录）。优先于 storePath/storePathResolver。 */
  store?: CatsApprovalStore
  /** 注入 store 文件路径；传 null 强制纯内存（不落盘）。未传时使用 storePathResolver / Electron userData 默认值。 */
  storePath?: string | null
  /** 自定义默认路径工厂；返回 null 表示纯内存。 */
  storePathResolver?: () => string | null
  /** 终态条目保留期（毫秒），构造时 prune 一次。默认 7 天。 */
  retentionMs?: number
  /** 非致命存储异常观测（超时/退出落盘失败、坏文件降级等）；决定/请求阶段的写失败仍会同步抛错/reject。 */
  onStoreError?: (error: unknown, context: CatsApprovalStoreErrorContext) => void
}

interface ApprovalEntry {
  record: CatsStoredApproval
  timer: ReturnType<typeof setTimeout> | null
  resolve: (record: CatsStoredApproval) => void
  settled: boolean
  /** 内存态：approved 结论回投 AgentHost 失败；后续 consume 必须拒绝（不落盘，不新增状态）。 */
  deliveryFailed: boolean
}

export type CatsApprovalDecideInputWithActor = CatsApprovalDecideInput & {
  resolved_by?: string
}

export class CatsApprovalBridge {
  readonly store: CatsApprovalStore
  private readonly nowFn: () => number
  private readonly defaultTimeoutMs: number
  private readonly retentionMs: number
  private readonly onStoreError?: (error: unknown, context: CatsApprovalStoreErrorContext) => void
  private readonly entries = new Map<string, ApprovalEntry>()
  private readonly listeners = new Set<(event: CatsApprovalUpdatedEvent) => void>()
  private readonly observationListeners = new Set<(event: CatsApprovalObservationEvent) => void>()

  constructor(options: CatsApprovalBridgeOptions = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now())
    this.defaultTimeoutMs = Math.max(1, options.defaultTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS)
    this.retentionMs = Math.max(0, options.retentionMs ?? DEFAULT_APPROVAL_RETENTION_MS)
    this.onStoreError = options.onStoreError
    if (options.onUpdated) {
      this.listeners.add(options.onUpdated)
    }
    if (options.onObservation) {
      this.observationListeners.add(options.onObservation)
    }
    if (options.store) {
      this.store = options.store
    } else {
      const resolvedPath =
        options.storePath !== undefined
          ? options.storePath
          : options.storePathResolver
            ? options.storePathResolver()
            : resolveDefaultApprovalStorePath()
      this.store = new CatsApprovalStore(resolvedPath, {
        onWarning: (message, error) => {
          this.reportStoreError('store_warning', error ?? new Error(message))
        },
      })
    }
    this.recoverInterruptedEntries()
  }

  /**
   * 启动恢复：上次进程遗留的 pending（以及已 approve 但尚未投递 consumed）一律落盘为
   * expired + expired_reason='interrupted'。绝不自动 allow，也不机械 resolve 成 approve/deny；
   * 条目保留在 store 里供 UI 列表/审计/取消。
   */
  private recoverInterruptedEntries(): void {
    const now = this.nowFn()
    let loaded: CatsStoredApproval[]
    try {
      loaded = this.store.listAll()
    } catch (error) {
      this.reportStoreError('load', error)
      return
    }
    for (const entry of loaded) {
      if (entry.status !== 'pending' && entry.status !== 'approved') continue
      const wasApproved = entry.status === 'approved'
      // 保持既有恢复行为不变：遗留 pending 与已答未投递的 approved 一律 expired/interrupted，
      // 绝不自动 allow，也不改写为 timeout（在线超时收敛走 timer/verify 路径）。
      let expiredRecord: CatsStoredApproval = {
        ...entry,
        status: 'expired',
        resolved_at: now,
        resolved_by: 'restart',
        expired_reason: 'interrupted',
      }
      try {
        const updated = this.store.update(entry.approval_id, {
          status: 'expired',
          resolved_at: now,
          resolved_by: 'restart',
          expired_reason: 'interrupted',
        })
        if (updated) expiredRecord = updated
      } catch (error) {
        // 恢复标记写失败不阻断启动；磁盘仍是 pending，下次启动会再尝试标记，期间不会被放行。
        this.reportStoreError('recover_interrupted', error, entry.approval_id)
      }
      if (wasApproved) {
        this.emitObservation(
          this.buildUndeliveredEvent(expiredRecord, 'restart_expired', 'expired', now)
        )
      }
    }
    try {
      this.store.prune(now, this.retentionMs)
    } catch (error) {
      this.reportStoreError('prune', error)
    }
  }

  onUpdated(listener: (event: CatsApprovalUpdatedEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** P0D WP4: 订阅观测事件（当前仅 answered_undelivered）；返回取消订阅函数。 */
  onObservation(listener: (event: CatsApprovalObservationEvent) => void): () => void {
    this.observationListeners.add(listener)
    return () => {
      this.observationListeners.delete(listener)
    }
  }

  /**
   * P0D WP4: approved 结论回投 AgentHost 失败。仅发观测事件 + 标记内存不可消费：
   * - 不改 status、不写盘、不设置 consumed_at（记录保持 approved 且无 consumed_at）；
   * - 后续 verifyAndConsume 返回 approval_not_delivered（不执行工具），直至超时转 expired(timeout)。
   */
  reportApprovalDeliveryFailure(
    approvalId: string,
    options: { error?: unknown; detail?: string } = {}
  ): CatsApprovalObservationEvent | null {
    const entry = this.entries.get(approvalId)
    if (!entry) return null
    const record = entry.record
    if (record.status !== 'approved') return null
    const now = this.nowFn()
    if (now > record.expires_at) {
      // 已过截止时间：按 timeout 收敛为 expired（同一收敛路径会发 delivery_timeout 观测事件）。
      this.expireEntry(entry, 'timeout', 'timeout', false)
      return null
    }
    if (entry.deliveryFailed) return null
    entry.deliveryFailed = true
    const rawDetail =
      options.detail !== undefined ? options.detail : options.error !== undefined ? options.error : ''
    const detailText = formatPersonDetail(rawDetail, { maxLength: 240 })
    const event = this.buildUndeliveredEvent(
      record,
      'redelivery_failed',
      'approved',
      now,
      detailText || undefined
    )
    this.emitObservation(event)
    return event
  }

  /** 只读：返回 store 中全部条目（含历史 expired/rejected/approved/consumed）。 */
  list(): CatsStoredApproval[] {
    return this.store.listAll()
  }

  /** 只读：按 approval_id 查询（含历史条目）；不存在返回 null。 */
  get(approvalId: string): CatsStoredApproval | null {
    return this.store.get(approvalId)
  }

  requestApproval(
    params: RequestApprovalParams,
    timeoutMs: number = this.defaultTimeoutMs
  ): Promise<CatsStoredApproval> {
    const now = this.nowFn()
    const effectiveTimeoutMs = Math.max(1, timeoutMs)
    const sessionIdRef = sanitizeApprovalReferenceString(params.session_id)
    const actsForRef = sanitizeApprovalActsForReference(params.acts_for)
    const requestedModeRef = sanitizeApprovalRequestedMode(params.requested_mode)
    const record: CatsStoredApproval = {
      approval_id: `approval_${randomUUID()}`,
      run_id: params.run_id,
      cat_id: params.cat_id,
      tool_call_id: params.tool_call_id,
      tool_name: params.tool_name,
      normalized_args_hash: params.normalized_args_hash,
      workspace_path: params.workspace_path,
      permission_mode: params.permission_mode,
      args_preview: params.args_preview,
      ...(params.tool_args !== undefined ? { tool_args: cloneRecord(params.tool_args) } : {}),
      ...(sessionIdRef !== undefined ? { session_id: sessionIdRef } : {}),
      ...(actsForRef !== undefined ? { acts_for: actsForRef } : {}),
      ...(requestedModeRef !== undefined ? { requested_mode: requestedModeRef } : {}),
      created_at: now,
      expires_at: now + effectiveTimeoutMs,
      status: 'pending',
    }

    return new Promise<CatsStoredApproval>((resolve, reject) => {
      // 先落盘再进入内存等待；写失败直接 reject（fail-closed），不注册条目/定时器。
      try {
        this.store.put(record)
      } catch (error) {
        this.reportStoreError('put', error, record.approval_id)
        reject(this.wrapStoreError('requestApproval', error))
        return
      }
      const entry: ApprovalEntry = {
        record,
        timer: null,
        resolve,
        settled: false,
        deliveryFailed: false,
      }
      entry.timer = setTimeout(() => {
        this.expireEntry(entry, 'timeout', 'timeout', false)
      }, effectiveTimeoutMs)
      entry.timer.unref?.()
      this.entries.set(record.approval_id, entry)
      this.emitUpdate(record)
    })
  }

  decideApproval(input: CatsApprovalDecideInputWithActor): CatsStoredApproval | null {
    if (!input || typeof input.approval_id !== 'string') return null
    const entry = this.entries.get(input.approval_id)
    if (!entry) {
      // 本进程无该 live 条目：可能是重启前遗留的历史条目，只读返回（通常已是 expired/interrupted），绝不改判。
      const stored = this.store.get(input.approval_id)
      return stored ? cloneApproval(stored) : null
    }

    const now = this.nowFn()
    if (
      (entry.record.status === 'pending' || entry.record.status === 'approved') &&
      now > entry.record.expires_at
    ) {
      this.expireEntry(entry, 'timeout', 'timeout', true)
      return cloneApproval(entry.record)
    }

    if (entry.record.status !== 'pending') {
      // 幂等：重复 resolve 不重写盘、不重复 emit、不重复 settle。
      return cloneApproval(entry.record)
    }

    if (input.decision !== 'approve' && input.decision !== 'reject') {
      return cloneApproval(entry.record)
    }

    // Batch F11/F2-03: `decideApproval` is only reached via the explicit approve/reject
    // path, never the cancel path. Do not trust a renderer-supplied `resolved_by` (e.g.
    // legacy `'cancel_run'`) here, otherwise a new rejected row could be mislabeled as
    // cancelled by history compatibility mapping. Cancel paths write `status:'cancelled'`
    // and their own actor directly.
    const actor = 'user'
    const next: CatsStoredApproval = {
      ...entry.record,
      status: input.decision === 'approve' ? 'approved' : 'rejected',
      resolved_at: now,
      resolved_by: actor,
    }
    delete next.expired_reason
    delete next.cancel_reason
    delete next.consumed_at
    if (input.decision === 'approve' && isPlainObject(input.updated_input)) {
      next.updated_input = cloneRecord(input.updated_input)
    } else if (input.decision === 'reject') {
      delete next.updated_input
    }
    try {
      this.store.put(next)
    } catch (error) {
      // 写盘失败：不改变内存状态、不 settle、不返回 approved —— fail-closed 并向调用方抛错。
      this.reportStoreError('decide', error, next.approval_id)
      throw this.wrapStoreError('decideApproval', error)
    }
    entry.record = next
    this.settleEntry(entry)
    this.emitUpdate(entry.record)
    return cloneApproval(entry.record)
  }

  /**
   * 主动取消一条 pending 的审批/提问（F2）：
   * - 仅 pending 可转 cancelled；超时的 pending 仍按 expired(timeout) 收敛；
   * - 已是终态（approved/rejected/expired/consumed/cancelled）时幂等返回当前终态，不覆盖、不重写盘、不重复 emit；
   * - 落盘成功后才更新内存并 settle 等待中的 Promise（返回 cancelled 记录；runner 据此向 AgentHost 回 verdict
   *   `{approved:false, reason:'approval_cancelled'}`，不会卡住 AgentHost，也不会被当作 rejected）；
   * - 写盘失败抛 CatsApprovalStoreError，内存保持原 pending（fail-closed）。
   */
  cancelApproval(
    approvalId: string,
    actor: CatsApprovalCancelActor = 'user',
    reason?: string
  ): CatsStoredApproval | null {
    if (typeof approvalId !== 'string' || !approvalId.trim()) return null
    const normalizedId = approvalId.trim()
    const entry = this.entries.get(normalizedId)
    if (!entry) {
      const stored = this.store.get(normalizedId)
      return stored ? cloneApproval(stored) : null
    }

    const now = this.nowFn()
    if (entry.record.status === 'pending' && now > entry.record.expires_at) {
      this.expireEntry(entry, 'timeout', 'timeout', true)
      return cloneApproval(entry.record)
    }

    if (entry.record.status !== 'pending') {
      return cloneApproval(entry.record)
    }

    const resolvedBy: CatsApprovalResolvedBy =
      actor === 'run' ? 'cancel_run' : actor === 'shutdown' ? 'shutdown' : 'user'
    const cancelReason = normalizeCancelReason(actor, reason)
    const next: CatsStoredApproval = {
      ...entry.record,
      status: 'cancelled',
      resolved_at: now,
      resolved_by: resolvedBy,
      cancel_reason: cancelReason,
    }
    delete next.expired_reason
    delete next.consumed_at
    delete next.updated_input
    try {
      this.store.put(next)
    } catch (error) {
      this.reportStoreError('cancel', error, next.approval_id)
      throw this.wrapStoreError('cancelApproval', error)
    }
    entry.record = next
    this.settleEntry(entry)
    this.emitUpdate(entry.record)
    return cloneApproval(entry.record)
  }

  verifyAndConsume(
    approvalId: string,
    expected: VerifyApprovalExpected
  ): VerifyAndConsumeResult {
    const entry = this.entries.get(approvalId)
    if (!entry) {
      const stored = this.store.get(approvalId)
      if (stored) {
        if (stored.status === 'consumed') {
          return {
            ok: false,
            code: 'approval_replayed',
            reason: `approval '${approvalId}' has already been consumed`,
          }
        }
        if (stored.status === 'expired') {
          return {
            ok: false,
            code: 'approval_expired',
            reason: `approval '${approvalId}' has expired`,
          }
        }
        if (stored.status === 'rejected') {
          return {
            ok: false,
            code: 'approval_not_approved',
            reason: `approval '${approvalId}' is rejected`,
          }
        }
        if (stored.status === 'cancelled') {
          return {
            ok: false,
            code: 'approval_not_approved',
            reason: `approval '${approvalId}' is cancelled`,
          }
        }
      }
      return {
        ok: false,
        code: 'approval_not_found',
        reason: `approval '${approvalId}' does not exist`,
      }
    }

    const record = entry.record
    if (record.status === 'consumed') {
      return {
        ok: false,
        code: 'approval_replayed',
        reason: `approval '${approvalId}' has already been consumed`,
      }
    }

    if (record.status === 'expired') {
      return {
        ok: false,
        code: 'approval_expired',
        reason: `approval '${approvalId}' has expired`,
      }
    }

    if (record.status !== 'approved') {
      // pending 超时按 expired 收敛；rejected/cancelled 是终态，不因时间流逝改写为 expired。
      if (record.status === 'pending' && this.nowFn() > record.expires_at) {
        // 过期落盘失败也只影响审计；返回 expired 仍是 fail-closed。
        this.expireEntry(entry, 'timeout', 'timeout', false)
        return {
          ok: false,
          code: 'approval_expired',
          reason: `approval '${approvalId}' has expired`,
        }
      }
      return {
        ok: false,
        code: 'approval_not_approved',
        reason: `approval '${approvalId}' is ${record.status}`,
      }
    }

    if (this.nowFn() > record.expires_at) {
      // approved 但未在有效期内投递：按 timeout 收敛，绝不放行。
      this.expireEntry(entry, 'timeout', 'timeout', false)
      return {
        ok: false,
        code: 'approval_expired',
        reason: `approval '${approvalId}' has expired`,
      }
    }

    if (entry.deliveryFailed) {
      // approved 结论回投 AgentHost 失败：绝不 consume、绝不放行工具执行。
      return {
        ok: false,
        code: 'approval_not_delivered',
        reason: `approval '${approvalId}' was answered but could not be delivered`,
      }
    }

    const boundFields: Array<keyof VerifyApprovalExpected> = [
      'run_id',
      'cat_id',
      'tool_call_id',
      'tool_name',
      'normalized_args_hash',
      'workspace_path',
      'permission_mode',
    ]
    for (const field of boundFields) {
      if (record[field] !== expected[field]) {
        return {
          ok: false,
          code: 'approval_binding_mismatch',
          reason: `approval '${approvalId}' ${field} mismatch`,
        }
      }
    }

    // 已答（approved, resolved_at）≠ 已投递（consumed, consumed_at）：投递结果同样必须先落盘。
    const now = this.nowFn()
    const next: CatsStoredApproval = {
      ...record,
      status: 'consumed',
      consumed_at: now,
    }
    try {
      this.store.put(next)
    } catch (error) {
      this.reportStoreError('consume', error, record.approval_id)
      return {
        ok: false,
        code: 'approval_store_write_failed',
        reason: `approval '${approvalId}' could not be recorded as delivered`,
      }
    }
    entry.record = next
    entry.deliveryFailed = false
    this.clearEntryTimer(entry)
    this.emitUpdate(entry.record)
    return { ok: true, approval: cloneApproval(entry.record) }
  }

  listPending(catId?: string): CatsStoredApproval[] {
    this.sweepExpired()
    const filterCatId = typeof catId === 'string' && catId.trim() ? catId.trim() : null
    const pending: CatsStoredApproval[] = []
    for (const entry of this.entries.values()) {
      if (entry.record.status !== 'pending') continue
      if (filterCatId && entry.record.cat_id !== filterCatId) continue
      pending.push(cloneApproval(entry.record))
    }
    return pending
  }

  cancelRunApprovals(runId: string): number {
    const normalizedRunId = typeof runId === 'string' ? runId.trim() : ''
    if (!normalizedRunId) return 0
    const now = this.nowFn()
    let count = 0
    let lastUpdated: CatsStoredApproval | undefined
    for (const entry of this.entries.values()) {
      if (entry.record.run_id !== normalizedRunId) continue
      if (entry.record.status !== 'pending') continue
      const next: CatsStoredApproval = {
        ...entry.record,
        status: 'cancelled',
        resolved_at: now,
        resolved_by: 'cancel_run',
        cancel_reason: 'run_cancelled',
      }
      delete next.expired_reason
      delete next.consumed_at
      delete next.updated_input
      try {
        this.store.put(next)
      } catch (error) {
        // 写失败：该条保持 pending（仍不可放行），不阻断 run 收尾，也不抛出打断调用方 finish()。
        this.reportStoreError('cancel_run', error, entry.record.approval_id)
        continue
      }
      entry.record = next
      this.settleEntry(entry)
      lastUpdated = entry.record
      count += 1
    }
    if (count > 0) {
      this.emitUpdate(lastUpdated)
    }
    return count
  }

  dispose(): void {
    const now = this.nowFn()
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      if (!entry.settled) {
        if (entry.record.status === 'pending' || entry.record.status === 'approved') {
          const next: CatsStoredApproval = {
            ...entry.record,
            status: 'expired',
            resolved_at: now,
            resolved_by: 'dispose',
            expired_reason: 'interrupted',
          }
          delete next.consumed_at
          delete next.cancel_reason
          try {
            this.store.put(next)
          } catch (error) {
            this.reportStoreError('dispose', error, entry.record.approval_id)
          }
          entry.record = next
        }
        entry.settled = true
        entry.resolve(cloneApproval(entry.record))
      }
    }
    this.entries.clear()
    this.listeners.clear()
    this.observationListeners.clear()
  }

  private sweepExpired(): void {
    const now = this.nowFn()
    for (const entry of this.entries.values()) {
      if (
        (entry.record.status === 'pending' || entry.record.status === 'approved') &&
        now > entry.record.expires_at
      ) {
        this.expireEntry(entry, 'timeout', 'timeout', false)
      }
    }
  }

  private expireEntry(
    entry: ApprovalEntry,
    reason: CatsApprovalExpiredReason,
    resolvedBy: CatsApprovalResolvedBy | string,
    strict: boolean
  ): void {
    const current = entry.record
    if (current.status !== 'pending' && current.status !== 'approved') return
    const wasApproved = current.status === 'approved'
    const now = this.nowFn()
    const next: CatsStoredApproval = {
      ...current,
      status: 'expired',
      resolved_at: now,
      resolved_by: resolvedBy,
      expired_reason: reason,
    }
    delete next.consumed_at
    delete next.cancel_reason
    try {
      this.store.put(next)
    } catch (error) {
      this.reportStoreError('expire', error, current.approval_id)
      if (strict) {
        // 显式 decide 路径：写失败即抛错，内存保持 pending（不可放行）。
        throw this.wrapStoreError('expire', error)
      }
    }
    entry.record = next
    this.settleEntry(entry)
    this.emitUpdate(entry.record)
    if (wasApproved) {
      // 已答未投递的 approved 超时/失效：同样发观测事件，且绝不 consume。
      this.emitObservation(
        this.buildUndeliveredEvent(
          next,
          reason === 'timeout' ? 'delivery_timeout' : 'restart_expired',
          'expired',
          now
        )
      )
    }
  }

  private settleEntry(entry: ApprovalEntry): void {
    // approved 条目保持定时器：到期仍未 consume 则自动转 expired(timeout)（已答未投递不可无限期放行）。
    if (entry.record.status !== 'approved') {
      this.clearEntryTimer(entry)
    }
    if (!entry.settled) {
      entry.settled = true
      entry.resolve(cloneApproval(entry.record))
    }
  }

  private clearEntryTimer(entry: ApprovalEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  private buildUndeliveredEvent(
    record: CatsStoredApproval,
    reason: CatsApprovalAnsweredUndeliveredReason,
    status: CatsApprovalStatus,
    occurredAt: number,
    detail?: string
  ): CatsApprovalAnsweredUndeliveredEvent {
    return {
      type: 'answered_undelivered',
      approval_id: record.approval_id,
      run_id: record.run_id,
      cat_id: record.cat_id,
      tool_call_id: record.tool_call_id,
      tool_name: record.tool_name,
      permission_mode: record.permission_mode,
      ...(record.session_id !== undefined ? { session_id: record.session_id } : {}),
      ...(record.acts_for !== undefined ? { acts_for: record.acts_for } : {}),
      ...(record.requested_mode !== undefined ? { requested_mode: record.requested_mode } : {}),
      status,
      ...(record.expired_reason !== undefined ? { expired_reason: record.expired_reason } : {}),
      reason,
      consumed: false,
      occurred_at: occurredAt,
      ...(detail !== undefined ? { detail } : {}),
    }
  }

  private emitObservation(event: CatsApprovalObservationEvent): void {
    for (const listener of [...this.observationListeners]) {
      try {
        listener(event)
      } catch {
        // 观测钩子不得影响审批状态机
      }
    }
  }

  private emitUpdate(updated?: CatsStoredApproval): void {
    if (this.listeners.size === 0) return
    const pending: CatsStoredApproval[] = []
    for (const entry of this.entries.values()) {
      if (entry.record.status === 'pending') {
        pending.push(cloneApproval(entry.record))
      }
    }
    const payload: CatsApprovalUpdatedEvent = {
      pending,
      updated: updated ? cloneApproval(updated) : undefined,
    }
    for (const listener of this.listeners) {
      try {
        listener(payload)
      } catch {
        // Isolate listener failures from approval state transitions.
      }
    }
  }

  private reportStoreError(operation: string, error: unknown, approvalId?: string): void {
    if (!this.onStoreError) return
    try {
      this.onStoreError(error, { operation, ...(approvalId ? { approvalId } : {}) })
    } catch {
      // 观测钩子不得影响审批状态机
    }
  }

  private wrapStoreError(operation: string, error: unknown): CatsApprovalStoreError {
    if (error instanceof CatsApprovalStoreError) return error
    return new CatsApprovalStoreError(
      `approval store failure during ${operation}: ${error instanceof Error ? error.message : String(error)}`,
      { code: 'approval_store_write_failed', cause: error }
    )
  }
}