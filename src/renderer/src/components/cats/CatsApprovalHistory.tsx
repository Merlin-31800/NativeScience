import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  CatsApprovalHistoryItem,
  CatsApprovalStatus,
} from '../../../../shared/catsApproval'
import { catsApprovalApi } from '../../services/catsApi'
import {
  translateCatsText,
  useCatsText,
  type CatsTextFn,
  type CatsTextKey,
} from '../../i18n/cats'
import { formatDateTimeUtc } from '../../utils/format'

export interface CatsApprovalHistoryProps {
  /** 可选：只展示该 cat 的历史（传给 `cats-approval:list-history` 在 IPC 层过滤）。 */
  catId?: string
  /** 可选：外部状态变化时触发重新拉取（例如本 cat 的 pending 数量变化）。 */
  refreshSignal?: string | number
}

function shortId(value: unknown, head = 8): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return '—'
  return text.length <= head + 2 ? text : `${text.slice(0, head)}…`
}

function historyTime(item: CatsApprovalHistoryItem): number {
  for (const candidate of [item.resolved_at, item.consumed_at, item.created_at]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return 0
}

export interface CatsApprovalHistoryPresentation {
  label: string
  reason: string
}

function translate(t: CatsTextFn | undefined, key: CatsTextKey): string {
  // Pure callers without an explicit translator keep the historical zh presentation;
  // the component always passes the active `useCatsText()` translator.
  return typeof t === 'function' ? t(key) : translateCatsText('zh', key)
}

/** 只读文案：状态标签 + 原因。历史条目不存在任何可决策入口。 */
export function presentApprovalHistoryItem(
  item: CatsApprovalHistoryItem,
  t?: CatsTextFn
): CatsApprovalHistoryPresentation {
  const status: CatsApprovalStatus = item.status
  if (status === 'expired') {
    if (item.expired_reason === 'interrupted') {
      return {
        label: translate(t, 'Previous pending request expired (interrupted)'),
        reason: translate(
          t,
          'Reason: still unresolved when the previous process exited/restarted; not auto-approved'
        ),
      }
    }
    if (item.expired_reason === 'timeout') {
      return {
        label: translate(t, 'Approval timed out and expired (timeout)'),
        reason: translate(t, 'Reason: approval time limit exceeded without a decision'),
      }
    }
    return {
      label: translate(t, 'Expired (expired)'),
      reason: translate(t, 'Reason: approval is no longer valid'),
    }
  }
  if (status === 'rejected') {
    if (item.resolved_by === 'cancel_run') {
      // 旧口径兼容：历史 B4 记录把 run 取消折叠为 rejected + resolved_by='cancel_run'；
      // 不迁移磁盘文件，仅在展示层按“已取消（运行时取消）”呈现。
      return {
        label: translate(t, 'Cancelled (run cancelled)'),
        reason: translate(t, 'Reason: the owning run was cancelled; the pending request was voided'),
      }
    }
    const reason = translate(
      t,
      item.resolved_by === 'dispose'
        ? 'Reason: still unresolved when the process exited'
        : 'Reason: rejected'
    )
    return { label: translate(t, 'Rejected (rejected)'), reason }
  }
  if (status === 'cancelled') {
    const cancelReason =
      item.cancel_reason ??
      (item.resolved_by === 'cancel_run'
        ? 'run_cancelled'
        : item.resolved_by === 'shutdown'
          ? 'shutdown'
          : 'user')
    if (cancelReason === 'run_cancelled') {
      return {
        label: translate(t, 'Cancelled (run cancelled)'),
        reason: translate(t, 'Reason: the owning run was cancelled; the pending request was voided'),
      }
    }
    if (cancelReason === 'shutdown') {
      return {
        label: translate(t, 'Cancelled (cancelled)'),
        reason: translate(t, 'Reason: cancelled when the app closed'),
      }
    }
    if (cancelReason === 'interrupted') {
      return {
        label: translate(t, 'Cancelled (cancelled)'),
        reason: translate(t, 'Reason: cancelled when the process was interrupted'),
      }
    }
    return {
      label: translate(t, 'Cancelled (cancelled)'),
      reason: translate(t, 'Reason: the user cancelled'),
    }
  }
  if (status === 'consumed') {
    return {
      label: translate(t, 'Delivered (consumed)'),
      reason: translate(t, 'The tool call received its result'),
    }
  }
  if (status === 'approved') {
    return {
      label: translate(t, 'Approved · awaiting delivery (approved)'),
      reason: translate(t, 'Answered but not yet delivered'),
    }
  }
  return { label: String(status), reason: '' }
}

function isHistoryItem(value: unknown): value is CatsApprovalHistoryItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<CatsApprovalHistoryItem>
  return typeof item.approval_id === 'string' && typeof item.status === 'string'
}

function normalizeHistoryItems(raw: unknown): CatsApprovalHistoryItem[] {
  if (!Array.isArray(raw)) return []
  const items = raw
    .filter(isHistoryItem)
    .filter(item => item.status !== 'pending')
    .map(item => ({ ...item }))
  items.sort((a, b) => {
    const created = (b.created_at ?? 0) - (a.created_at ?? 0)
    if (created !== 0) return created
    return historyTime(b) - historyTime(a)
  })
  return items
}

/**
 * 审批/提问历史（只读）：展示非 pending 的历史条目（expired/rejected/cancelled/consumed/approved-待投递），
 * 让“上次没答/被取消”的项可见。空列表不占位；无 IPC/加载失败静默降级；不提供任何审批/拒绝/取消按钮。
 */
export function CatsApprovalHistory({ catId, refreshSignal }: CatsApprovalHistoryProps) {
  const t = useCatsText()
  const [items, setItems] = useState<CatsApprovalHistoryItem[]>([])
  const [loading, setLoading] = useState(false)
  const seqRef = useRef(0)

  const load = useCallback(
    async () => {
      const seq = seqRef.current + 1
      seqRef.current = seq
      setLoading(true)
      try {
        const raw = await catsApprovalApi.listHistory(catId)
        if (seqRef.current !== seq) return
        setItems(normalizeHistoryItems(raw))
      } catch {
        // 失败静默降级：保留已有条目（若有），不崩溃、不占位、不影响 pending 审批卡片。
        if (seqRef.current !== seq) return
      } finally {
        if (seqRef.current === seq) setLoading(false)
      }
    },
    [catId]
  )

  useEffect(() => {
    if (!catsApprovalApi.isAvailable()) {
      // 无 IPC（旧 preload / 单测未注入）：静默不占位。
      seqRef.current += 1
      setItems([])
      setLoading(false)
      return
    }
    void load()
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = catsApprovalApi.onUpdated(() => {
        void load()
      })
    } catch {
      unsubscribe = undefined
    }
    return () => {
      // 使在途请求失效，并释放订阅。
      seqRef.current += 1
      if (typeof unsubscribe === 'function') {
        try {
          unsubscribe()
        } catch {
          // ignore unsubscribe failure
        }
      }
    }
  }, [load, refreshSignal])

  const handleRefresh = useCallback(() => {
    if (!catsApprovalApi.isAvailable()) return
    void load()
  }, [load])

  const visible = items.filter(item => item.status !== 'pending')
  if (visible.length === 0) return null

  return (
    <section
      data-testid="cats-approval-history"
      aria-label={t('Approval & question history')}
      className="chat-content shrink-0 px-3 pb-2 text-[11px] leading-snug text-neutral-500"
    >
      <div className="flex items-center justify-between gap-2 py-1">
        <span className="font-medium text-neutral-600">
          {t('Approval & question history (latest {n})', { n: visible.length })}
        </span>
        <button
          type="button"
          data-testid="cats-approval-history-refresh"
          onClick={handleRefresh}
          disabled={loading}
          className="rounded border border-neutral-200 px-2 py-0.5 text-[11px] text-neutral-600 hover:bg-neutral-100 disabled:opacity-50"
        >
          {loading ? t('Refreshing…') : t('Refresh')}
        </button>
      </div>
      <ul className="flex flex-col gap-1">
        {visible.map(item => {
          const presentation = presentApprovalHistoryItem(item, t)
          return (
            <li
              key={item.approval_id}
              data-testid={`cats-approval-history-item-${item.approval_id}`}
              data-status={item.status}
              data-expired-reason={item.expired_reason ?? ''}
              data-cancel-reason={item.cancel_reason ?? ''}
              data-resolved-by={item.resolved_by ?? ''}
              className="rounded border border-neutral-200/70 bg-neutral-50/60 px-2 py-1"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-medium text-neutral-700">{presentation.label}</span>
                <span className="text-neutral-600">{item.tool_name}</span>
                <span
                  className="text-neutral-400"
                  title={`cat: ${item.cat_id} / run: ${item.run_id}`}
                >
                  cat:{shortId(item.cat_id)} · run:{shortId(item.run_id)}
                </span>
                <time className="text-neutral-400">{formatDateTimeUtc(historyTime(item))}</time>
              </div>
              {presentation.reason ? (
                <div className="text-neutral-500" data-testid="cats-approval-history-reason">
                  {presentation.reason}
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export default CatsApprovalHistory