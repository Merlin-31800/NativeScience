export type CatsApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'consumed'
  | 'cancelled'

export type CatsApprovalDecision = 'approve' | 'reject'

/**
 * 进入 cancelled 的细分原因（与 CatsApprovalStore 持久化字段对齐）：
 * - user：用户在审批/提问卡片上主动取消（或 Actor 为 user 的显式取消）；
 * - run_cancelled：所属 run 被取消/失败收尾时一并作废未决请求；
 * - shutdown：宿主关闭/退出流程中取消（区别于历史遗留的 expired/interrupted）；
 * - interrupted：中断类显式取消。
 */
export type CatsApprovalCancelReason = 'run_cancelled' | 'user' | 'shutdown' | 'interrupted'

/** 已是终态的状态（cancelled 与 rejected/expired 等一样不可再决策或覆盖）。 */
export function isTerminalApprovalStatus(status: CatsApprovalStatus): boolean {
  return status !== 'pending'
}

/**
 * 进入 expired 的细分原因（与 CatsApprovalStore 持久化字段对齐）：
 * - timeout：审批/提问超时未处理；
 * - interrupted：进程重启/退出时仍未决（或已通过但尚未投递），重启后标记，绝不自动放行。
 */
export type CatsApprovalExpiredReason = 'timeout' | 'interrupted'

/** 审批/提问条目的审计字段（B4 持久化，全部可选以兼容旧数据）。 */
export interface CatsApprovalAuditFields {
  /** 决策/失效发生时间（approved/rejected/expired/cancelled 即“已答或已失效”）。 */
  resolved_at?: number
  /** 触发终态的一方：user / timeout / restart / dispose / cancel_run / shutdown 等。 */
  resolved_by?: string
  /** 仅 status==='expired' 时存在。 */
  expired_reason?: CatsApprovalExpiredReason
  /** 仅 status==='cancelled' 时存在；区分用户取消与 run 取消等细分原因。 */
  cancel_reason?: CatsApprovalCancelReason
  /** 工具真正拿到结果（consumed）的时间；approved 且无 consumed_at = 已答未投递。 */
  consumed_at?: number
}

export interface CatsPendingApproval {
  approval_id: string
  run_id: string
  cat_id: string
  tool_call_id: string
  tool_name: string
  normalized_args_hash: string
  workspace_path: string
  permission_mode: string
  args_preview: string
  /** 结构化工具参数（如 AskUserQuestion 的 questions），不做截断，供审批卡渲染。 */
  tool_args?: Record<string, unknown>
  /** 审批通过后回填的结构化输入（如 answers / annotations），供消费方读取。 */
  updated_input?: Record<string, unknown>
  created_at: number
  expires_at: number
  status: CatsApprovalStatus
}

export interface CatsApprovalDecideInput {
  approval_id: string
  decision: CatsApprovalDecision
  updated_input?: Record<string, unknown>
}

export interface CatsApprovalUpdatedEvent {
  pending: CatsPendingApproval[]
  updated?: CatsPendingApproval
}

/** 只读历史条目（含 B4 审计字段）；来自 `cats-approval:list-history`，不可用于决策。 */
export type CatsApprovalHistoryItem = CatsPendingApproval & CatsApprovalAuditFields

/** `cats-approval:cancel` 的 IPC 返回结构；失败不抛 IPC 错误，由渲染层轻提示降级。 */
export interface CatsApprovalCancelResult {
  ok: boolean
  status?: CatsApprovalStatus
  cancel_reason?: CatsApprovalCancelReason
  resolved_by?: string
  error?: string
}

export interface CatsApprovalBridgeApi {
  listPending: (catId?: string) => Promise<CatsPendingApproval[]>
  /** 只读历史（含 expired/rejected/cancelled/consumed 等，主进程按时间倒序最多返回最近 50 条）。 */
  listHistory: (catId?: string) => Promise<CatsApprovalHistoryItem[]>
  decide: (input: CatsApprovalDecideInput) => Promise<CatsPendingApproval | null>
  /** 用户主动取消一条 pending 的审批/提问；仅 pending 可转 cancelled，终态幂等返回当前状态。 */
  cancel: (approvalId: string) => Promise<CatsApprovalCancelResult>
  onUpdated: (callback: (payload: CatsApprovalUpdatedEvent) => void) => () => void
}
