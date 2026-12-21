import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  CatsApprovalCancelReason,
  CatsApprovalStatus,
  CatsPendingApproval,
} from '../../shared/catsApproval'

/**
 * 审批 / 提问（Asks）持久化存储。
 *
 * 设计约束（B4）：
 * - 单文件 JSON + 原子写（同目录 tmp 文件 + rename），目录自动 mkdir。
 * - schema `{ version: 1, entries: [...] }`；缺文件/坏文件/未知版本回退空并把原文件备份为 `.corrupt`，绝不因坏文件让启动崩溃。
 * - 所有写操作「先落盘、成功后更新内存」；写失败抛错且内存回滚，让调用方 fail-closed。
 * - 仅单主进程单写者使用（Electron 单实例锁）；不做跨进程锁。
 */

export const CATS_APPROVAL_STORE_VERSION = 1 as const

export type CatsApprovalStoreFileVersion = typeof CATS_APPROVAL_STORE_VERSION

/** 为什么进入 expired：timeout=审批超时；interrupted=进程退出/重启时仍未决（或已通过但未投递）。 */
export type CatsApprovalExpiredReason = 'timeout' | 'interrupted'

/** 为什么进入 cancelled（复用 shared 定义，供桥接与展示层统一消费）。 */
export type { CatsApprovalCancelReason }

/** 触发终态的一方，用于审计（对齐 answered vs delivered 的最小字段）。 */
export type CatsApprovalResolvedBy =
  | 'user'
  | 'timeout'
  | 'restart'
  | 'dispose'
  | 'cancel_run'
  | 'shutdown'

/**
 * 审计字段（可选，向后兼容旧 schema v1 条目）：
 * - resolved_at / resolved_by：决策或失效发生的时间与来源（approved/rejected/expired/cancelled 即“已答或已失效”）。
 * - consumed_at：工具真正拿到结果的时间（“已投递”）。approved 但无 consumed_at = 已答未投递。
 * - expired_reason：status==='expired' 时的细分原因。
 * - cancel_reason：status==='cancelled' 时的细分原因（user / run_cancelled / shutdown / interrupted）。
 * 旧记录 `status='rejected' && resolved_by='cancel_run'` 保持原样读取，不迁移文件，由展示层映射为“已取消（运行时取消）”。
 */
export interface CatsApprovalAuditFields {
  resolved_at?: number
  resolved_by?: CatsApprovalResolvedBy | string
  expired_reason?: CatsApprovalExpiredReason
  cancel_reason?: CatsApprovalCancelReason
  consumed_at?: number
  /**
   * P0D WP4 可选审计引用（全部可选，兼容旧 schema v1 条目）：
   * - session_id：审批所属 Host 会话标识（runner 以内置权威 cats:<catId>:<generation>... 为准）。
   * - acts_for：请求体透传的 acts_for 引用，仅作审计参考；host 必须以本地
   *   `bot_conversation_acts_for` 复核，绝不能把该字段当作授权依据。
   * - requested_mode：客户端原始请求档位（如 `full-access`），与生效的 permission_mode 分开审计。
   */
  session_id?: string
  acts_for?: string
  requested_mode?: string
}

export const APPROVAL_REFERENCE_MAX_CHARS = 200
const APPROVAL_ACTS_FOR_MEMBER_RE = /^member:\S{1,128}$/
const APPROVAL_REQUESTED_MODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
const APPROVAL_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/

/**
 * 规范化 acts_for 引用：仅接受 `owner` / `anyone` / `member:<1..128 非空白>`，
 * 其余（含首尾空格、空 member、控制字符、非字符串、超长）一律返回 undefined。
 * 返回的字符串只是「引用」，调用方不得据此授予任何权限。
 */
export function sanitizeApprovalActsForReference(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length === 0 || value.length > APPROVAL_REFERENCE_MAX_CHARS) return undefined
  if (APPROVAL_CONTROL_CHAR_RE.test(value)) return undefined
  if (value === 'owner' || value === 'anyone') return value
  if (APPROVAL_ACTS_FOR_MEMBER_RE.test(value)) return value
  return undefined
}

/** 规范化一般字符串引用（session_id 等）：去首尾空白后 1..maxLength、无控制字符。 */
export function sanitizeApprovalReferenceString(
  value: unknown,
  maxLength: number = APPROVAL_REFERENCE_MAX_CHARS
): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw.length === 0 || raw.length > maxLength) return undefined
  if (APPROVAL_CONTROL_CHAR_RE.test(raw)) return undefined
  return raw
}

/** 规范化原始请求档位引用（如 full-access / accept-edits / controlled）。 */
export function sanitizeApprovalRequestedMode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (!APPROVAL_REQUESTED_MODE_RE.test(raw)) return undefined
  return raw
}

/** 持久化条目：在现有 CatsPendingApproval 之上附加可选审计字段，保持对外字段兼容。 */
export type CatsStoredApproval = CatsPendingApproval & CatsApprovalAuditFields

export interface CatsApprovalStoreFile {
  version: CatsApprovalStoreFileVersion
  entries: CatsStoredApproval[]
}

export interface CatsApprovalStoreOptions {
  /** 非致命问题（坏文件备份失败、条目校验丢弃等）观测钩子；默认静默。 */
  onWarning?: (message: string, error?: unknown) => void
}

export class CatsApprovalStoreError extends Error {
  readonly code: string
  readonly causeError?: unknown

  constructor(message: string, options: { code?: string; cause?: unknown } = {}) {
    super(message)
    this.name = 'CatsApprovalStoreError'
    this.code = options.code ?? 'approval_store_error'
    this.causeError = options.cause
  }
}

const VALID_STATUSES: ReadonlySet<string> = new Set<CatsApprovalStatus>([
  'pending',
  'approved',
  'rejected',
  'expired',
  'consumed',
  'cancelled',
])

const VALID_EXPIRED_REASONS: ReadonlySet<string> = new Set<CatsApprovalExpiredReason>([
  'timeout',
  'interrupted',
])

const VALID_CANCEL_REASONS: ReadonlySet<string> = new Set<CatsApprovalCancelReason>([
  'run_cancelled',
  'user',
  'shutdown',
  'interrupted',
])

const REQUIRED_STRING_FIELDS = [
  'approval_id',
  'run_id',
  'cat_id',
  'tool_call_id',
  'tool_name',
  'normalized_args_hash',
  'workspace_path',
  'permission_mode',
  'args_preview',
] as const

const OPTIONAL_OBJECT_FIELDS = ['tool_args', 'updated_input'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => cloneValue(item)) as unknown as T
  }
  if (isPlainObject(value)) {
    const cloned: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      cloned[key] = cloneValue(item)
    }
    return cloned as T
  }
  return value
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 校验并规范化一条条目；无效返回 null（调用方决定是丢弃还是抛错）。
 * 只保留已知字段，未知字段一律剥离，避免坏文件把任意内容带进内存/UI。
 */
export function sanitizeStoredApproval(raw: unknown): CatsStoredApproval | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.approval_id !== 'string' || raw.approval_id.trim() === '') return null
  for (const field of REQUIRED_STRING_FIELDS) {
    if (typeof raw[field] !== 'string') return null
  }
  const status = raw.status
  if (typeof status !== 'string' || !VALID_STATUSES.has(status)) return null
  if (!isFiniteNumber(raw.created_at) || !isFiniteNumber(raw.expires_at)) return null

  const entry: CatsStoredApproval = {
    approval_id: raw.approval_id as string,
    run_id: raw.run_id as string,
    cat_id: raw.cat_id as string,
    tool_call_id: raw.tool_call_id as string,
    tool_name: raw.tool_name as string,
    normalized_args_hash: raw.normalized_args_hash as string,
    workspace_path: raw.workspace_path as string,
    permission_mode: raw.permission_mode as string,
    args_preview: raw.args_preview as string,
    created_at: raw.created_at,
    expires_at: raw.expires_at,
    status: status as CatsApprovalStatus,
  }

  for (const field of OPTIONAL_OBJECT_FIELDS) {
    const value = raw[field]
    if (isPlainObject(value)) {
      entry[field] = cloneValue(value)
    }
  }

  if (isFiniteNumber(raw.resolved_at)) entry.resolved_at = raw.resolved_at
  if (typeof raw.resolved_by === 'string' && raw.resolved_by.trim() !== '') {
    entry.resolved_by = raw.resolved_by
  }
  if (typeof raw.expired_reason === 'string' && VALID_EXPIRED_REASONS.has(raw.expired_reason)) {
    entry.expired_reason = raw.expired_reason as CatsApprovalExpiredReason
  }
  if (typeof raw.cancel_reason === 'string' && VALID_CANCEL_REASONS.has(raw.cancel_reason)) {
    entry.cancel_reason = raw.cancel_reason as CatsApprovalCancelReason
  }
  if (isFiniteNumber(raw.consumed_at)) entry.consumed_at = raw.consumed_at

  // P0D WP4: 新可选字段仅在合法时保留；非法值静默剥离（不因可选字段坏值丢弃整条旧/新记录）。
  const sessionId = sanitizeApprovalReferenceString(raw.session_id)
  if (sessionId !== undefined) entry.session_id = sessionId
  const actsFor = sanitizeApprovalActsForReference(raw.acts_for)
  if (actsFor !== undefined) entry.acts_for = actsFor
  const requestedMode = sanitizeApprovalRequestedMode(raw.requested_mode)
  if (requestedMode !== undefined) entry.requested_mode = requestedMode

  return entry
}

function cloneEntry(entry: CatsStoredApproval): CatsStoredApproval {
  return cloneValue(entry)
}

/**
 * 终态条目的时间基准：consumed_at > resolved_at > expires_at > created_at。
 * pending 条目用 expires_at（过期很久仍无人处理的僵尸 pending 可被 prune 掉）。
 */
function pruneTimestamp(entry: CatsStoredApproval): number | null {
  if (entry.status === 'pending') {
    return isFiniteNumber(entry.expires_at) ? entry.expires_at : null
  }
  for (const candidate of [entry.consumed_at, entry.resolved_at, entry.expires_at, entry.created_at]) {
    if (isFiniteNumber(candidate)) return candidate
  }
  return null
}

export class CatsApprovalStore {
  /** 存储文件绝对路径；null 表示纯内存模式（非 Electron 环境/单测默认不落盘）。 */
  readonly filePath: string | null
  private readonly onWarning?: (message: string, error?: unknown) => void
  private entries = new Map<string, CatsStoredApproval>()

  constructor(filePath?: string | null, options: CatsApprovalStoreOptions = {}) {
    this.filePath =
      typeof filePath === 'string' && filePath.trim() !== '' ? path.resolve(filePath) : null
    this.onWarning = options.onWarning
    this.loadFromDisk()
  }

  listAll(): CatsStoredApproval[] {
    return Array.from(this.entries.values(), cloneEntry)
  }

  listPending(): CatsStoredApproval[] {
    const pending: CatsStoredApproval[] = []
    for (const entry of this.entries.values()) {
      if (entry.status === 'pending') pending.push(cloneEntry(entry))
    }
    return pending
  }

  get(id: string): CatsStoredApproval | null {
    if (typeof id !== 'string' || id === '') return null
    const entry = this.entries.get(id)
    return entry ? cloneEntry(entry) : null
  }

  /**
   * 幂等 upsert：同 approval_id 覆盖原条目（不产生重复项）。
   * 写失败抛错，且内存状态保持调用前不变（fail-closed）。
   */
  put(entry: CatsStoredApproval): CatsStoredApproval {
    const sanitized = sanitizeStoredApproval(entry)
    if (!sanitized) {
      throw new CatsApprovalStoreError('refusing to persist an invalid approval entry', {
        code: 'approval_store_invalid_entry',
      })
    }
    const next = new Map(this.entries)
    next.set(sanitized.approval_id, sanitized)
    this.commit(next)
    return cloneEntry(sanitized)
  }

  /**
   * 按 id 局部更新；返回更新后的条目，id 不存在返回 null（不写盘）。
   * 写失败抛错且内存回滚；approval_id 不可被 patch 改写。
   */
  update(id: string, patch: Partial<CatsStoredApproval>): CatsStoredApproval | null {
    if (typeof id !== 'string' || id === '') return null
    const existing = this.entries.get(id)
    if (!existing) return null
    if (!isPlainObject(patch)) {
      throw new CatsApprovalStoreError('approval patch must be a plain object', {
        code: 'approval_store_invalid_patch',
      })
    }
    const merged = sanitizeStoredApproval({
      ...cloneEntry(existing),
      ...cloneValue(patch),
      approval_id: existing.approval_id,
    })
    if (!merged) {
      throw new CatsApprovalStoreError(`approval patch for '${id}' produced an invalid entry`, {
        code: 'approval_store_invalid_patch',
      })
    }
    const next = new Map(this.entries)
    next.set(id, merged)
    this.commit(next)
    return cloneEntry(merged)
  }

  /** 删除条目；不存在返回 false（不写盘）；写失败抛错且内存回滚。 */
  remove(id: string): boolean {
    if (typeof id !== 'string' || !this.entries.has(id)) return false
    const next = new Map(this.entries)
    next.delete(id)
    this.commit(next)
    return true
  }

  /**
   * 清理超过保留期的条目：
   * - 终态条目（approved/rejected/expired/consumed）以 pruneTimestamp 超过 maxAgeMs 删除；
   * - pending 条目仅在 expires_at 已过期超过 maxAgeMs 时删除（活跃 pending 永不清理）。
   * 返回删除条数；无删除不写盘；写失败抛错且内存回滚。
   */
  prune(now: number, maxAgeMs: number): number {
    if (!isFiniteNumber(now) || !isFiniteNumber(maxAgeMs) || maxAgeMs < 0) {
      throw new CatsApprovalStoreError('prune(now, maxAgeMs) requires finite numbers and maxAgeMs >= 0', {
        code: 'approval_store_invalid_prune_args',
      })
    }
    const cutoff = now - maxAgeMs
    const next = new Map<string, CatsStoredApproval>()
    let removed = 0
    for (const [id, entry] of this.entries) {
      const timestamp = pruneTimestamp(entry)
      if (timestamp !== null && timestamp <= cutoff) {
        removed += 1
        continue
      }
      next.set(id, entry)
    }
    if (removed === 0) return 0
    this.commit(next)
    return removed
  }

  private commit(next: Map<string, CatsStoredApproval>): void {
    this.persist(next)
    this.entries = next
  }

  private persist(entries: Map<string, CatsStoredApproval>): void {
    if (!this.filePath) return
    const payload: CatsApprovalStoreFile = {
      version: CATS_APPROVAL_STORE_VERSION,
      entries: Array.from(entries.values()),
    }
    const serialized = JSON.stringify(payload, null, 2)
    const dir = path.dirname(this.filePath)
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let fd: number | null = null
    try {
      fs.mkdirSync(dir, { recursive: true })
      fd = fs.openSync(tmpPath, 'w')
      fs.writeFileSync(fd, serialized, 'utf8')
      try {
        fs.fsyncSync(fd)
      } catch {
        // fsync 在某些文件系统/虚拟盘上不受支持；持久化仍以 rename 成功为准。
      }
      fs.closeSync(fd)
      fd = null
      fs.renameSync(tmpPath, this.filePath)
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {
          // ignore cleanup failure
        }
      }
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // tmp 可能尚未创建或已不存在
      }
      if (error instanceof CatsApprovalStoreError) throw error
      throw new CatsApprovalStoreError(
        `failed to persist approval store '${this.filePath}': ${
          error instanceof Error ? error.message : String(error)
        }`,
        { code: 'approval_store_write_failed', cause: error }
      )
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath) return
    if (!fs.existsSync(this.filePath)) return
    let parsed: unknown
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      parsed = JSON.parse(raw)
    } catch (error) {
      this.backupCorrupt('approval store is unreadable or not valid JSON', error)
      return
    }
    if (
      !isPlainObject(parsed) ||
      parsed.version !== CATS_APPROVAL_STORE_VERSION ||
      !Array.isArray(parsed.entries)
    ) {
      this.backupCorrupt('approval store has an unexpected schema or version')
      return
    }
    const loaded = new Map<string, CatsStoredApproval>()
    let dropped = 0
    for (const rawEntry of parsed.entries) {
      const sanitized = sanitizeStoredApproval(rawEntry)
      if (!sanitized) {
        dropped += 1
        continue
      }
      loaded.set(sanitized.approval_id, sanitized)
    }
    if (dropped > 0) {
      this.warn(`dropped ${dropped} invalid approval entry(ies) while loading store`)
    }
    this.entries = loaded
  }

  private backupCorrupt(reason: string, error?: unknown): void {
    this.entries = new Map()
    this.warn(reason, error)
    if (!this.filePath) return
    try {
      fs.copyFileSync(this.filePath, `${this.filePath}.corrupt`)
    } catch (backupError) {
      // 备份失败不能阻断启动：保持空状态继续。
      this.warn('failed to back up corrupt approval store', backupError)
    }
  }

  private warn(message: string, error?: unknown): void {
    try {
      this.onWarning?.(message, error)
    } catch {
      // 观测钩子不得影响存储可用性
    }
  }
}