import { useCallback, useEffect, useRef, useState } from 'react'
import { catsApprovalApi } from '../../services/catsApi'
import type {
  CatsApprovalDecision,
  CatsApprovalStatus,
  CatsPendingApproval,
} from '@shared/catsApproval'

export type CatsPendingApprovalsScope =
  | { kind: 'cat'; catId: string }
  | { kind: 'group'; memberIds: string[] }

export type CatsApprovalDecisionResult =
  | { status: 'ok' }
  | { status: 'error'; error: unknown }
  | { status: 'busy' }

export type CatsApprovalCancelOutcome =
  | { status: 'cancelled' }
  | { status: 'unavailable' }
  | { status: 'terminal'; approvalStatus: CatsApprovalStatus }
  | { status: 'error'; error: unknown }
  | { status: 'busy' }

export interface UseCatsPendingApprovalsResult {
  pendingApprovals: CatsPendingApproval[]
  loading: boolean
  /** Most recently started in-flight decision (single-card UI convenience; see decidingApprovalIds). */
  decidingApprovalId: string | null
  /** All approval ids with an in-flight decision: locks are per approval, not global. */
  decidingApprovalIds: string[]
  /** Most recently started in-flight cancellation. */
  cancellingApprovalId: string | null
  /** All approval ids with an in-flight cancellation. */
  cancellingApprovalIds: string[]
  refresh: () => Promise<void>
  handleDecision: (
    approvalId: string,
    decision: CatsApprovalDecision,
    updatedInput?: Record<string, unknown>
  ) => Promise<CatsApprovalDecisionResult>
  handleCancel: (approvalId: string) => Promise<CatsApprovalCancelOutcome>
  isDeciding: (approvalId: string) => boolean
  isCancelling: (approvalId: string) => boolean
  isApprovalBusy: (approvalId: string) => boolean
}

function samePendingApprovalList(a: CatsPendingApproval[], b: CatsPendingApproval[]): boolean {
  return a.length === b.length && a.every((item, index) => JSON.stringify(item) === JSON.stringify(b[index]))
}

/**
 * Shared pending-approval state machine for single-cat Home Chat and group Home Chat.
 * - cat scope: listPending(catId), filtered to that cat's pending approvals.
 * - group scope: listPending(), filtered to the member-id set (pending only).
 * - decisions/cancels are locked per approval id so unrelated cards are not blocked.
 * - list responses are guarded by a request sequence + effect epoch so stale responses,
 *   scope switches, and unmounts cannot overwrite the current state.
 */
export interface UseCatsPendingApprovalsOptions {
  /**
   * Track `loading` as React state. Chat panes opt out so an initial empty pending
   * list never adds a render commit to their streaming flush budget; callers that
   * want spinner state keep the default `true`.
   */
  trackLoading?: boolean
}

export function useCatsPendingApprovals(
  scope: CatsPendingApprovalsScope,
  options?: UseCatsPendingApprovalsOptions
): UseCatsPendingApprovalsResult {
  const trackLoading = options?.trackLoading !== false
  const scopeKind = scope.kind
  const catId = scope.kind === 'cat' ? scope.catId : ''
  const memberIdsKey =
    scope.kind === 'group' ? Array.from(new Set(scope.memberIds)).sort().join('|') : ''
  const scopeKey = scope.kind === 'cat' ? `cat:${catId}` : `group:${memberIdsKey}`
  const hasScope = scope.kind === 'cat' ? catId.length > 0 : memberIdsKey.length > 0

  const [pendingApprovals, setPendingApprovals] = useState<CatsPendingApproval[]>([])
  const pendingRef = useRef<CatsPendingApproval[]>([])
  const [loading, setLoading] = useState(false)
  const [decidingApprovalIds, setDecidingApprovalIds] = useState<string[]>([])
  const [cancellingApprovalIds, setCancellingApprovalIds] = useState<string[]>([])

  const epochRef = useRef(0)
  const requestSeqRef = useRef(0)
  const inFlightRef = useRef<Set<string>>(new Set())
  const prevScopeKeyRef = useRef<string | null>(null)
  const trackLoadingRef = useRef(trackLoading)
  trackLoadingRef.current = trackLoading

  const updatePendingApprovals = useCallback(
    (updater: (prev: CatsPendingApproval[]) => CatsPendingApproval[]) => {
      const prev = pendingRef.current
      const next = updater(prev)
      // Skip no-op updates entirely: a resolving list fetch must not add a commit
      // when the pending list is unchanged (e.g. empty during streaming).
      if (next === prev || samePendingApprovalList(prev, next)) return
      pendingRef.current = next
      setPendingApprovals(next)
    },
    []
  )

  const filterItems = useCallback(
    (items: CatsPendingApproval[]): CatsPendingApproval[] => {
      const pending = items.filter(item => item?.status === 'pending')
      if (scopeKind === 'cat') {
        return pending.filter(item => item.cat_id === catId)
      }
      const ids = memberIdsKey ? new Set(memberIdsKey.split('|')) : new Set<string>()
      return pending.filter(item => ids.has(item.cat_id))
    },
    [scopeKind, catId, memberIdsKey]
  )

  const fetchPending = useCallback(
    (): Promise<CatsPendingApproval[]> =>
      scopeKind === 'cat' ? catsApprovalApi.listPending(catId) : catsApprovalApi.listPending(),
    [scopeKind, catId]
  )

  const fetchAndApply = useCallback(
    async (epoch: number, showLoading: boolean): Promise<void> => {
      const seq = ++requestSeqRef.current
      const observeLoading = showLoading && trackLoadingRef.current
      if (observeLoading) setLoading(true)
      try {
        const rows = await fetchPending()
        if (epoch !== epochRef.current || seq !== requestSeqRef.current) return
        const next = filterItems(Array.isArray(rows) ? rows : [])
        // 内容未变时保留旧引用，避免刷新列表触发的无意义重渲染（流式合并提交次数也不受影响）。
        updatePendingApprovals(() => next)
      } catch {
        // Keep the last known pending state; live approval updates or the next refresh will resync.
      } finally {
        if (observeLoading && epoch === epochRef.current && seq === requestSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [fetchPending, filterItems, updatePendingApprovals]
  )

  const refresh = useCallback(async () => {
    await fetchAndApply(epochRef.current, true)
  }, [fetchAndApply])

  useEffect(() => {
    const epoch = ++epochRef.current
    requestSeqRef.current += 1
    inFlightRef.current.clear()
    if (prevScopeKeyRef.current !== null) {
      updatePendingApprovals(() => [])
      if (trackLoadingRef.current) setLoading(false)
      setDecidingApprovalIds([])
      setCancellingApprovalIds([])
    }
    prevScopeKeyRef.current = scopeKey
    if (!hasScope) {
      if (trackLoadingRef.current) setLoading(false)
      return
    }

    void refresh()
    let unsubscribe: (() => void) | null = null
    try {
      const off = catsApprovalApi.onUpdated(() => {
        if (epoch !== epochRef.current) return
        // Always reload from the authoritative pending list; request sequencing discards stale answers.
        void refresh()
      })
      if (typeof off === 'function') unsubscribe = off
    } catch {
      unsubscribe = null
    }
    return () => {
      if (epochRef.current === epoch) epochRef.current += 1
      if (unsubscribe) {
        try {
          unsubscribe()
        } catch {
          // ignore unsubscribe failures
        }
      }
    }
  }, [scopeKey, hasScope, refresh, updatePendingApprovals])

  const handleDecision = useCallback(
    async (
      approvalId: string,
      decision: CatsApprovalDecision,
      updatedInput?: Record<string, unknown>
    ): Promise<CatsApprovalDecisionResult> => {
      if (inFlightRef.current.has(approvalId)) return { status: 'busy' }
      const epoch = epochRef.current
      inFlightRef.current.add(approvalId)
      setDecidingApprovalIds(prev => (prev.includes(approvalId) ? prev : [...prev, approvalId]))
      try {
        await catsApprovalApi.decide({
          approval_id: approvalId,
          decision,
          ...(updatedInput ? { updated_input: updatedInput } : {}),
        })
        if (epoch !== epochRef.current) return { status: 'ok' }
        // Optimistically fold the answered card, then reconcile with the authoritative list.
        updatePendingApprovals(prev => prev.filter(item => item.approval_id !== approvalId))
        await fetchAndApply(epoch, false)
        return { status: 'ok' }
      } catch (error) {
        return { status: 'error', error }
      } finally {
        inFlightRef.current.delete(approvalId)
        if (epoch === epochRef.current) {
          setDecidingApprovalIds(prev => prev.filter(id => id !== approvalId))
        }
      }
    },
    [fetchAndApply, updatePendingApprovals]
  )

  const handleCancel = useCallback(
    async (approvalId: string): Promise<CatsApprovalCancelOutcome> => {
      if (inFlightRef.current.has(approvalId)) return { status: 'busy' }
      const epoch = epochRef.current
      inFlightRef.current.add(approvalId)
      setCancellingApprovalIds(prev => (prev.includes(approvalId) ? prev : [...prev, approvalId]))
      try {
        if (!catsApprovalApi.isAvailable()) return { status: 'unavailable' }
        const result = await catsApprovalApi.cancel(approvalId)
        if (result?.error === 'approval_bridge_unavailable') return { status: 'unavailable' }
        const inScope = epoch === epochRef.current
        if (result?.ok) {
          if (inScope) {
            // Fold the card first; a failed calibration must not turn success into an error notice.
            updatePendingApprovals(prev => prev.filter(item => item.approval_id !== approvalId))
            await fetchAndApply(epoch, false)
          }
          return { status: 'cancelled' }
        }
        // Already terminal or cancel failed: refine the list before returning the notice outcome.
        if (inScope) await fetchAndApply(epoch, false)
        if (result?.status && result.status !== 'pending') {
          return { status: 'terminal', approvalStatus: result.status }
        }
        return { status: 'error', error: result?.error }
      } catch (error) {
        return { status: 'error', error }
      } finally {
        inFlightRef.current.delete(approvalId)
        if (epoch === epochRef.current) {
          setCancellingApprovalIds(prev => prev.filter(id => id !== approvalId))
        }
      }
    },
    [fetchAndApply, updatePendingApprovals]
  )

  const isDeciding = useCallback(
    (approvalId: string) => decidingApprovalIds.includes(approvalId),
    [decidingApprovalIds]
  )
  const isCancelling = useCallback(
    (approvalId: string) => cancellingApprovalIds.includes(approvalId),
    [cancellingApprovalIds]
  )
  const isApprovalBusy = useCallback(
    (approvalId: string) =>
      decidingApprovalIds.includes(approvalId) || cancellingApprovalIds.includes(approvalId),
    [decidingApprovalIds, cancellingApprovalIds]
  )

  return {
    pendingApprovals,
    loading: trackLoading ? loading : false,
    decidingApprovalId:
      decidingApprovalIds.length > 0 ? decidingApprovalIds[decidingApprovalIds.length - 1] : null,
    decidingApprovalIds,
    cancellingApprovalId:
      cancellingApprovalIds.length > 0
        ? cancellingApprovalIds[cancellingApprovalIds.length - 1]
        : null,
    cancellingApprovalIds,
    refresh,
    handleDecision,
    handleCancel,
    isDeciding,
    isCancelling,
    isApprovalBusy,
  }
}