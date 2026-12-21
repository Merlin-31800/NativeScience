import React, { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw, ClipboardList, GitBranch, Archive } from 'lucide-react'
import {
  catsApi,
  CatsApiError,
  type CatItemRecord,
  type CatItemState,
  type ExplicitHandoffEffectiveStatus,
  type ExplicitHandoffItem,
} from '../../services/catsApi'
import { useCatsText, type CatsTextFn } from '../../i18n/cats'
import { useI18n } from '../../i18n'
import { redactFailureMessage } from './redact'

interface CatItemsPanelProps {
  catId: string
  /** Optional test/debug refresh key. */
  refreshKey?: number
  /** Optional custom empty-state copy. */
  emptyText?: string
  /** Optional Orca-style borderless compact mode for the sidebar home. */
  variant?: 'default' | 'orca'
  /** Optional Cat display name used by the compact Orca empty state. */
  catName?: string
}

type PanelEffectiveStatus = ExplicitHandoffEffectiveStatus | 'waiting' | 'needs_you' | string

/**
 * Panel view model: canonical Items records plus optional legacy explicit
 * handoff projections (owner/worktree/run/output) when present.
 */
interface PanelItem {
  item_uid: string
  cat_id: string
  title: string
  description: string
  state: CatItemState
  version: number
  owner_kind: 'cat' | 'group' | string
  owner_id: string
  owner_name: string
  source_cat_id: string | null
  source_group_id: string | null
  source_message_id: string | null
  worktree_repo_root: string | null
  worktree_path: string | null
  worktree_branch: string | null
  run_id: string | null
  run_status: string | null
  output_summary: string | null
  failure_reason: string | null
  effective_status: PanelEffectiveStatus
  created_at: string
  updated_at: string
  terminal_at: string | null
  stale: boolean
  snoozed: boolean
  snoozed_until: string | null
  read_only: boolean
  read_only_reason: string | null
}

interface PanelCounts {
  open: number
  needs_you: number
  stale: number
  snoozed: number
}

const cardStyle: React.CSSProperties = {
  border: '1px solid #e5e5e5',
  borderRadius: 10,
  padding: 14,
  background: '#fff',
}

const rowStyle: React.CSSProperties = {
  border: '1px solid #ececec',
  borderRadius: 8,
  padding: 10,
  background: '#fafafa',
  display: 'flex',
  flexDirection: 'column',
  gap: 5,
}

const badgeStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  borderRadius: 999,
  border: '1px solid #e0e0e0',
  padding: '1px 7px',
  fontSize: 11,
  color: '#525252',
  background: '#fff',
}

function isZhLang(lang: string): boolean {
  return lang === 'zh' || lang === 'zh-TW'
}

function statusLabel(status: PanelEffectiveStatus, t: CatsTextFn, zh: boolean): string {
  switch (status) {
    case 'planned':
      return t('Planned')
    case 'working':
      return t('Working')
    case 'waiting':
      return zh ? '等待中' : 'Waiting'
    case 'needs_you':
      return t('Needs You')
    case 'completed':
      return t('Run completed (awaiting confirmation)')
    case 'failed':
      return t('Failed / blocked')
    case 'blocked':
      return t('Blocked')
    case 'done':
      return t('Completed')
    case 'canceled':
      return t('Canceled')
    default:
      return String(status)
  }
}

function statusColor(status: PanelEffectiveStatus): string {
  if (status === 'failed') return '#b91c1c'
  if (status === 'blocked') return '#a16207'
  if (status === 'needs_you') return '#b45309'
  if (status === 'waiting') return '#6d28d9'
  if (status === 'done') return '#166534'
  if (status === 'canceled') return '#6b7280'
  if (status === 'completed') return '#1d4ed8'
  return '#374151'
}

function toPanelItem(raw: CatItemRecord | ExplicitHandoffItem): PanelItem {
  const anyRaw = raw as unknown as Record<string, unknown>
  const madeBy = (raw as CatItemRecord).made_by
  const madeByCatId =
    madeBy && typeof madeBy === 'object' && madeBy.kind === 'cat' && typeof madeBy.id === 'string'
      ? madeBy.id
      : null
  const legacyOwnerKind =
    anyRaw.owner_kind === 'group' ? 'group' : anyRaw.owner_kind === 'cat' ? 'cat' : null
  const madeByKind = madeBy && typeof madeBy === 'object' ? String((madeBy as { kind?: unknown }).kind) : ''
  const ownerKind = legacyOwnerKind ?? (madeByKind === 'group' ? 'group' : 'cat')
  const state = (raw.state ?? 'planned') as CatItemState
  const snoozedUntil =
    typeof anyRaw.snoozed_until === 'string' && anyRaw.snoozed_until ? anyRaw.snoozed_until : null
  const snoozed =
    anyRaw.snoozed === true ||
    (snoozedUntil !== null && Number.isFinite(Date.parse(snoozedUntil)) && Date.parse(snoozedUntil) > Date.now())
  const effectiveStatus =
    typeof anyRaw.effective_status === 'string' && anyRaw.effective_status
      ? (anyRaw.effective_status as PanelEffectiveStatus)
      : state
  const strOrNull = (key: string): string | null => {
    const value = anyRaw[key]
    return typeof value === 'string' ? value : null
  }
  return {
    item_uid: String(raw.item_uid),
    cat_id: String(raw.cat_id ?? ''),
    title: String(raw.title ?? ''),
    description: typeof anyRaw.description === 'string' ? anyRaw.description : '',
    state,
    version: typeof raw.version === 'number' ? raw.version : 1,
    owner_kind: ownerKind,
    owner_id: strOrNull('owner_id') ?? madeByCatId ?? String(raw.cat_id ?? ''),
    owner_name:
      strOrNull('owner_name') ??
      (madeBy && typeof madeBy === 'object' && typeof madeBy.id === 'string' ? madeBy.id : null) ??
      String(raw.cat_id ?? ''),
    source_cat_id: strOrNull('source_cat_id') ?? madeByCatId,
    source_group_id: strOrNull('source_group_id'),
    source_message_id: strOrNull('source_message_id'),
    worktree_repo_root: strOrNull('worktree_repo_root'),
    worktree_path: strOrNull('worktree_path'),
    worktree_branch: strOrNull('worktree_branch'),
    run_id: strOrNull('run_id'),
    run_status: strOrNull('run_status'),
    output_summary: strOrNull('output_summary'),
    failure_reason: strOrNull('failure_reason'),
    effective_status: effectiveStatus,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
    terminal_at: typeof raw.terminal_at === 'string' ? raw.terminal_at : null,
    stale: anyRaw.stale === true,
    snoozed,
    snoozed_until: snoozedUntil,
    read_only: anyRaw.read_only === true,
    read_only_reason: strOrNull('read_only_reason'),
  }
}

function extractErrorCode(err: unknown): string | undefined {
  if (err instanceof CatsApiError) return err.code
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return undefined
}

/**
 * Map the 8+ canonical Items error codes to user-facing hints.
 * `item_changed` always tells the user the content changed and asks for a re-read.
 */
function itemsErrorText(
  code: string | undefined,
  lang: string,
  fallback: string
): string {
  const zh = isZhLang(lang)
  switch (code) {
    case 'item_changed':
      return zh ? '内容已变化，请刷新后重试' : 'Item changed, please refresh and retry'
    case 'items_read_only':
      return zh
        ? '事项当前为只读模式，无法执行写操作'
        : 'Items are read-only; write actions are disabled'
    case 'items_unavailable':
      return zh ? '事项服务暂不可用，请稍后重试' : 'Items service is unavailable; please try again later'
    case 'cats_items_bridge_unavailable':
      // Wave 6A B-PRELOAD-UI: no legacy handoff fallback. Surface the missing
      // Items IPC bridge explicitly instead of reading through the old shell.
      return zh
        ? 'Items IPC 不可用：事项桥接未加载，无法读取事项'
        : 'Items IPC unavailable: the items bridge is not loaded'
    case 'cats_bridge_unavailable':
      return zh
        ? 'Items IPC 不可用：Cats 桥接未加载，无法读取事项'
        : 'Items IPC unavailable: the Cats bridge is not loaded'
    case 'not_found':
      return zh ? '事项不存在或已被删除' : 'Item was not found'
    case 'item_closed':
      return zh ? '事项已结束，不能再修改' : 'Item is already closed'
    case 'not_owner':
      return zh ? '没有权限执行该操作' : 'You are not allowed to perform this action'
    case 'item_has_open_work':
      return zh ? '事项仍有进行中的工作，请先处理或强制结束' : 'Item still has open work'
    case 'question_closed':
      return zh ? '问题已关闭或审批已失效' : 'Question is closed or approval is no longer valid'
    case 'invalid_request':
      return zh ? '请求参数无效' : 'Invalid request'
    default:
      return fallback
  }
}

export function CatItemsPanel({
  catId,
  refreshKey = 0,
  emptyText,
  variant = 'default',
  catName,
}: CatItemsPanelProps) {
  const t = useCatsText()
  const { lang } = useI18n()
  const zh = isZhLang(lang)
  const isOrca = variant === 'orca'
  const [items, setItems] = useState<PanelItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [rereadPrompt, setRereadPrompt] = useState(false)
  const [readOnly, setReadOnly] = useState(false)
  const [readOnlyReason, setReadOnlyReason] = useState<string | null>(null)
  const [counts, setCounts] = useState<PanelCounts>({ open: 0, needs_you: 0, stale: 0, snoozed: 0 })
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({})
  const [busyUid, setBusyUid] = useState<string | null>(null)
  const [worktreeStatusByUid, setWorktreeStatusByUid] = useState<
    Record<string, { loading: boolean; clean?: boolean; summary?: string; error?: string }>
  >({})
  const [worktreeErrors, setWorktreeErrors] = useState<Record<string, string>>({})
  const [archivedWorktrees, setArchivedWorktrees] = useState<Record<string, boolean>>({})
  const requestSeqRef = useRef(0)

  const computeCounts = useCallback((list: PanelItem[], serverCounts?: Record<string, unknown>): PanelCounts => {
    const now = Date.now()
    const derivedSnoozed = list.filter(
      item =>
        item.snoozed ||
        (item.snoozed_until !== null &&
          Number.isFinite(Date.parse(item.snoozed_until)) &&
          Date.parse(item.snoozed_until) > now)
    ).length
    const num = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? value : undefined
    return {
      open:
        num(serverCounts?.open) ??
        list.filter(item => item.state !== 'done' && item.state !== 'canceled').length,
      needs_you:
        num(serverCounts?.needs_you) ?? list.filter(item => item.state === 'needs_you').length,
      stale: num(serverCounts?.stale) ?? list.filter(item => item.stale).length,
      snoozed: num(serverCounts?.snoozed) ?? derivedSnoozed,
    }
  }, [])

  const load = useCallback(
    async (showLoading = false, opts?: { keepNotice?: boolean }) => {
      const seq = ++requestSeqRef.current
      if (showLoading) setLoading(true)
      try {
        // Typed canonical Items bridge only; a missing bridge surfaces as an
        // explicit `cats_items_bridge_unavailable` error (no legacy fallback).
        const res = await catsApi.listItems(catId, undefined, {
          include_closed: true,
          include_snoozed: true,
        })
        if (seq !== requestSeqRef.current) return
        const mapped = (res.items ?? []).map(item => toPanelItem(item as unknown as CatItemRecord))
        const nextReadOnly =
          res.read_only === true ||
          mapped.some(item => item.read_only) ||
          Boolean(res.read_only_reason)
        setItems(mapped)
        setCounts(computeCounts(mapped, res.counts as Record<string, unknown> | undefined))
        setReadOnly(nextReadOnly)
        setReadOnlyReason(
          typeof res.read_only_reason === 'string' && res.read_only_reason
            ? res.read_only_reason
            : (mapped.find(item => item.read_only_reason)?.read_only_reason ?? null)
        )
        if (!opts?.keepNotice) {
          setError(null)
          setErrorCode(null)
          setRereadPrompt(false)
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return
        const code = extractErrorCode(err)
        const raw = err instanceof Error ? err.message : String(err)
        setError(itemsErrorText(code, lang, redactFailureMessage(raw)))
        setErrorCode(code ?? null)
        if (code === 'items_read_only') {
          setReadOnly(true)
        }
      } finally {
        if (seq === requestSeqRef.current) setLoading(false)
      }
    },
    [catId, computeCounts, lang]
  )

  useEffect(() => {
    void load(true)
    const timer = window.setInterval(() => {
      void load(false)
    }, 2000)
    const onChanged = () => {
      void load(false)
    }
    window.addEventListener('cats:handoff-items-changed', onChanged)
    window.addEventListener('cats:item-changed', onChanged)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('cats:handoff-items-changed', onChanged)
      window.removeEventListener('cats:item-changed', onChanged)
      requestSeqRef.current += 1
    }
  }, [load, refreshKey])

  const handleWriteFailure = useCallback(
    async (err: unknown) => {
      const code = extractErrorCode(err)
      const raw = err instanceof Error ? err.message : String(err)
      setError(itemsErrorText(code, lang, redactFailureMessage(raw)))
      setErrorCode(code ?? null)
      if (code === 'items_read_only') setReadOnly(true)
      if (code === 'item_changed') {
        // Keep the re-read hint visible while refreshing the list data.
        setRereadPrompt(true)
        await load(false, { keepNotice: true })
      } else {
        await load(false)
      }
    },
    [lang, load]
  )

  const handleReread = () => {
    setRereadPrompt(false)
    setError(null)
    setErrorCode(null)
    void load(false)
  }

  const handleShowWorktreeStatus = async (item: PanelItem) => {
    if (!item.worktree_path) return
    const uid = item.item_uid
    setWorktreeStatusByUid(prev => ({ ...prev, [uid]: { loading: true } }))
    try {
      const res = await catsApi.getWorktreeStatus({ worktreePath: item.worktree_path })
      setWorktreeStatusByUid(prev => ({
        ...prev,
        [uid]: { loading: false, clean: res.clean, summary: res.summary },
      }))
    } catch (err) {
      setWorktreeStatusByUid(prev => ({
        ...prev,
        [uid]: {
          loading: false,
          error: redactFailureMessage(err instanceof Error ? err.message : String(err)),
        },
      }))
    }
  }

  const handleArchiveWorktree = async (item: PanelItem) => {
    if (!item.worktree_path || busyUid || readOnly) return
    const uid = item.item_uid
    setBusyUid(uid)
    setWorktreeErrors(prev => {
      const next = { ...prev }
      delete next[uid]
      return next
    })
    try {
      await catsApi.archiveWorktree({
        repoRoot: item.worktree_repo_root ?? '',
        worktreePath: item.worktree_path,
      })
      setArchivedWorktrees(prev => ({ ...prev, [uid]: true }))
      await load(false)
    } catch (err) {
      setWorktreeErrors(prev => ({
        ...prev,
        [uid]: redactFailureMessage(err instanceof Error ? err.message : String(err)),
      }))
    } finally {
      setBusyUid(null)
    }
  }

  const handleComplete = async (item: PanelItem) => {
    if (busyUid || readOnly) return
    setBusyUid(item.item_uid)
    setError(null)
    setErrorCode(null)
    setRereadPrompt(false)
    try {
      await catsApi.doneItem(item.item_uid, { expected_version: item.version })
      await load(false)
    } catch (err) {
      await handleWriteFailure(err)
    } finally {
      setBusyUid(null)
    }
  }

  const handleCancel = async (item: PanelItem) => {
    if (busyUid || readOnly) return
    setBusyUid(item.item_uid)
    setError(null)
    setErrorCode(null)
    setRereadPrompt(false)
    try {
      if (
        item.run_id &&
        item.run_status &&
        ['queued', 'claimed', 'running', 'cancel_requested'].includes(item.run_status) &&
        typeof catsApi.cancelRun === 'function'
      ) {
        try {
          await catsApi.cancelRun(item.cat_id, item.run_id, 'handoff_canceled')
        } catch {
          // A finished/failed run cannot be cancelled; explicit ledger cancel still wins.
        }
      }
      await catsApi.cancelItem(item.item_uid, {
        expected_version: item.version,
        reason: 'handoff_canceled_by_owner',
      })
      await load(false)
    } catch (err) {
      await handleWriteFailure(err)
    } finally {
      setBusyUid(null)
    }
  }

  const handleComment = async (item: PanelItem) => {
    if (busyUid || readOnly) return
    const text = (commentDrafts[item.item_uid] ?? '').trim()
    if (!text) return
    setBusyUid(item.item_uid)
    setError(null)
    setErrorCode(null)
    setRereadPrompt(false)
    try {
      await catsApi.commentItem(item.item_uid, {
        text,
        expected_version: item.version,
      })
      setCommentDrafts(prev => ({ ...prev, [item.item_uid]: '' }))
      await load(false)
    } catch (err) {
      await handleWriteFailure(err)
    } finally {
      setBusyUid(null)
    }
  }

  const sectionStyle: React.CSSProperties = isOrca
    ? {
        border: 'none',
        borderRadius: 0,
        padding: 0,
        background: 'transparent',
      }
    : cardStyle
  const itemRowStyle: React.CSSProperties = isOrca
    ? {
        border: 'none',
        borderTop: '1px solid rgba(115, 115, 115, 0.12)',
        borderRadius: 0,
        padding: '9px 0',
        background: 'transparent',
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
      }
    : rowStyle
  const compactEmptyDescription =
    emptyText ??
    t('When {cat} takes on a task for you, what it is doing and what it needs from you will appear here.', {
      cat: catName ?? t('Cat'),
    })

  return (
    <section
      style={sectionStyle}
      data-testid="cat-items-panel"
      data-read-only={readOnly ? 'true' : 'false'}
      data-error-code={errorCode ?? ''}
      aria-label={t('Work Ledger')}
    >
      {!isOrca && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <ClipboardList size={14} style={{ color: '#404040' }} />
          <span style={{ fontSize: 13, fontWeight: 600, color: '#1a1a1a' }}>
            {t('Work Ledger (Explicit Handoff)')}
          </span>
          <button
            type="button"
            data-testid="cat-items-refresh"
            onClick={() => void load(true)}
            disabled={loading}
            style={{
              marginLeft: 'auto',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11,
              color: '#525252',
              border: '1px solid #e0e0e0',
              borderRadius: 6,
              padding: '3px 8px',
              background: '#fff',
            }}
          >
            <RefreshCw size={12} />
            {t('Refresh')}
          </button>
        </div>
      )}

      {readOnly && (
        <div
          data-testid="cat-items-read-only-banner"
          role="status"
          style={{
            marginBottom: 8,
            border: '1px solid #fde68a',
            borderRadius: 6,
            background: '#fffbeb',
            color: '#92400e',
            fontSize: 12,
            padding: '6px 8px',
          }}
        >
          {zh ? '只读模式：当前事项为只读，写操作已禁用' : 'Read-only: item writes are disabled'}
          {readOnlyReason ? ` (${readOnlyReason})` : ''}
        </div>
      )}

      {(error || rereadPrompt) && (
        <div
          data-testid="cat-items-error"
          data-error-code={errorCode ?? ''}
          role="alert"
          style={{
            marginBottom: 8,
            border: '1px solid #fecaca',
            borderRadius: 6,
            background: '#fef2f2',
            color: '#b91c1c',
            fontSize: 12,
            padding: '6px 8px',
          }}
        >
          {error ?? itemsErrorText('item_changed', lang, '')}
          {(rereadPrompt || errorCode === 'item_changed') && (
            <button
              type="button"
              data-testid="cat-items-reread"
              onClick={handleReread}
              style={{
                marginLeft: 8,
                fontSize: 11,
                padding: '2px 7px',
                borderRadius: 5,
                border: '1px solid #fecaca',
                background: '#fff',
                color: '#b91c1c',
              }}
            >
              {zh ? '重新读取' : 'Re-read'}
            </button>
          )}
        </div>
      )}

      <div
        data-testid="cat-items-counts"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 10,
          fontSize: 11,
          color: '#525252',
          marginBottom: 8,
        }}
      >
        <span data-testid="cat-items-count-needs-you" data-count={counts.needs_you}>
          {t('Needs You')}: {counts.needs_you}
        </span>
        <span data-testid="cat-items-count-stale" data-count={counts.stale}>
          {zh ? '已过期' : 'Stale'}: {counts.stale}
        </span>
        <span data-testid="cat-items-count-snoozed" data-count={counts.snoozed}>
          {zh ? '已延后' : 'Snoozed'}: {counts.snoozed}
        </span>
      </div>

      {loading && items.length === 0 && (
        <div
          data-testid="cat-items-loading"
          style={{ fontSize: isOrca ? 11.5 : 12, color: isOrca ? '#a3a3a3' : '#737373' }}
        >
          {isOrca ? t('Loading items…') : t('Loading ledger…')}
        </div>
      )}

      {!loading && items.length === 0 && !error && (
        isOrca ? (
          <div data-testid="cat-items-empty" style={{ padding: '2px 0' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.5,
                fontWeight: 600,
                color: '#171717',
              }}
            >
              <ClipboardList size={14} style={{ color: '#737373' }} />
              <span>{t('No items yet')}</span>
            </div>
            <div
              style={{
                marginTop: 4,
                paddingLeft: 20,
                fontSize: 11.5,
                lineHeight: '16px',
                color: '#737373',
              }}
            >
              {compactEmptyDescription}
            </div>
          </div>
        ) : (
          <div data-testid="cat-items-empty" style={{ fontSize: 12, color: '#737373' }}>
            {emptyText ?? t('No explicitly handed-off tasks yet.')}
          </div>
        )
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: isOrca ? 0 : 8 }}>
        {items.map(item => {
          const terminal = item.state === 'done' || item.state === 'canceled'
          const canComplete =
            (item.state === 'working' || item.state === 'needs_you') &&
            item.effective_status !== 'failed' &&
            item.effective_status !== 'blocked'
          const canCancel = !terminal
          const hasWorktree = Boolean(item.worktree_path || item.worktree_branch || item.worktree_repo_root)
          const worktreeStatus = worktreeStatusByUid[item.item_uid]
          const worktreeArchived = Boolean(archivedWorktrees[item.item_uid])
          const itemReadOnly = readOnly || item.read_only
          const commentDraft = commentDrafts[item.item_uid] ?? ''
          return (
            <div
              key={item.item_uid}
              data-testid={`cat-item-${item.item_uid}`}

              data-handoff-item-row="true"
              data-state={item.state}
              data-effective-status={item.effective_status}
              data-run-id={item.run_id ?? ''}
              data-stale={item.stale ? 'true' : 'false'}
              data-snoozed={item.snoozed ? 'true' : 'false'}
              style={itemRowStyle}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span
                  data-testid={`cat-item-title-${item.item_uid}`}
                  style={{ fontSize: 13, fontWeight: 600, color: '#171717' }}
                >
                  {item.title}
                </span>
                <span
                  data-testid={`cat-item-state-${item.item_uid}`}
                  data-status={item.effective_status}
                  style={{ ...badgeStyle, color: statusColor(item.effective_status) }}
                >
                  {statusLabel(item.effective_status, t, zh)}
                </span>
                <span style={{ ...badgeStyle }} data-testid={`cat-item-raw-state-${item.item_uid}`}>
                  {item.state}
                </span>
                {item.state === 'needs_you' && (
                  <span
                    data-testid={`cat-item-needs-you-${item.item_uid}`}
                    style={{ ...badgeStyle, color: '#b45309', borderColor: '#fde68a' }}
                  >
                    {t('Needs You')}
                  </span>
                )}
                {item.stale && (
                  <span
                    data-testid={`cat-item-stale-${item.item_uid}`}
                    style={{ ...badgeStyle, color: '#a16207', borderColor: '#fde68a' }}
                  >
                    {zh ? '已过期' : 'Stale'}
                  </span>
                )}
                {item.snoozed && (
                  <span
                    data-testid={`cat-item-snoozed-${item.item_uid}`}
                    title={item.snoozed_until ?? undefined}
                    style={{ ...badgeStyle, color: '#6d28d9', borderColor: '#ddd6fe' }}
                  >
                    {zh ? '已延后' : 'Snoozed'}
                  </span>
                )}
                {hasWorktree && (
                  <span
                    data-testid={`cat-item-worktree-branch-${item.item_uid}`}
                    style={{ ...badgeStyle, color: '#6d28d9', borderColor: '#ddd6fe' }}
                    title={item.worktree_path ?? undefined}
                  >
                    <GitBranch size={11} style={{ marginRight: 3 }} />
                    {t('Worktree: ')}
                    {item.worktree_branch || item.worktree_path}
                  </span>
                )}
              </div>

              {item.description && (
                <div
                  data-testid={`cat-item-description-${item.item_uid}`}
                  style={{ fontSize: 12, color: '#404040', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                >
                  {item.description}
                </div>
              )}

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 11, color: '#525252' }}>
                <span data-testid={`cat-item-owner-${item.item_uid}`}>
                  {t('Owner: ')}
                  {item.owner_name}
                  {item.owner_kind === 'group'
                    ? t(' (group)')
                    : item.owner_kind === 'cat'
                      ? t(' (Cat)')
                      : ''}
                </span>
                <span data-testid={`cat-item-source-${item.item_uid}`}>
                  {t('Source: ')}
                  {[
                    item.source_cat_id ? `cat:${item.source_cat_id}` : null,
                    item.source_group_id ? `group:${item.source_group_id}` : null,
                    item.source_message_id ? `message:${item.source_message_id}` : null,
                  ]
                    .filter(Boolean)
                    .join(' / ') || t('not recorded')}
                </span>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 11, color: '#525252' }}>
                <span data-testid={`cat-item-run-${item.item_uid}`}>
                  {t('Run: ')}
                  {item.run_id || t('not linked')}
                  {item.run_status ? ` (${item.run_status})` : ''}
                </span>
                <span data-testid={`cat-item-version-${item.item_uid}`}>
                  v{item.version}
                </span>
              </div>

              {hasWorktree && (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                  {item.worktree_path && (
                    <button
                      type="button"
                      data-testid={`cat-item-worktree-status-${item.item_uid}`}
                      disabled={Boolean(worktreeStatus?.loading)}
                      onClick={() => void handleShowWorktreeStatus(item)}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: 11,
                        padding: '3px 8px',
                        borderRadius: 6,
                        border: '1px solid #e0e0e0',
                        background: '#fff',
                        color: '#404040',
                      }}
                    >
                      {worktreeStatus?.loading
                        ? t('Loading changes…')
                        : t('Read-only diff summary')}
                    </button>
                  )}
                  {item.worktree_path && terminal && !worktreeArchived && (
                    <button
                      type="button"
                      data-testid={`cat-item-archive-worktree-${item.item_uid}`}
                      disabled={busyUid === item.item_uid || itemReadOnly}
                      onClick={() => void handleArchiveWorktree(item)}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: 11,
                        padding: '3px 8px',
                        borderRadius: 6,
                        border: '1px solid #fde68a',
                        background: '#fffbeb',
                        color: '#92400e',
                      }}
                    >
                      <Archive size={11} />
                      {busyUid === item.item_uid
                        ? t('Archiving worktree…')
                        : t('Archive Worktree')}
                    </button>
                  )}
                  {item.worktree_path && worktreeArchived && (
                    <span
                      data-testid={`cat-item-worktree-archived-${item.item_uid}`}
                      style={{ fontSize: 11, color: '#166534' }}
                    >
                      {t('Worktree archived')}
                    </span>
                  )}
                </div>
              )}

              {worktreeStatus?.summary && (
                <div
                  data-testid={`cat-item-worktree-summary-${item.item_uid}`}
                  style={{
                    fontSize: 11,
                    color: '#404040',
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: 6,
                    padding: '5px 7px',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                  }}
                >
                  {t('Diff summary (read-only): ') + worktreeStatus.summary}
                </div>
              )}

              {worktreeStatus?.error && (
                <div
                  data-testid={`cat-item-worktree-status-error-${item.item_uid}`}
                  role="alert"
                  style={{ fontSize: 11, color: '#b91c1c' }}
                >
                  {worktreeStatus.error}
                </div>
              )}

              {worktreeErrors[item.item_uid] && (
                <div
                  data-testid={`cat-item-worktree-error-${item.item_uid}`}
                  role="alert"
                  style={{
                    fontSize: 12,
                    color: '#b91c1c',
                    background: '#fef2f2',
                    border: '1px solid #fecaca',
                    borderRadius: 6,
                    padding: '5px 7px',
                    wordBreak: 'break-word',
                  }}
                >
                  {worktreeErrors[item.item_uid]}
                </div>
              )}

              {item.output_summary && (
                <div
                  data-testid={`cat-item-output-${item.item_uid}`}
                  style={{
                    fontSize: 12,
                    color: '#166534',
                    background: '#f0fdf4',
                    border: '1px solid #bbf7d0',
                    borderRadius: 6,
                    padding: '5px 7px',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                  }}
                >
                  {t('Output: ')}
                  {item.output_summary}
                </div>
              )}

              {item.failure_reason && (
                <div
                  data-testid={`cat-item-failure-${item.item_uid}`}
                  role="status"
                  style={{
                    fontSize: 12,
                    color: '#b91c1c',
                    background: '#fef2f2',
                    border: '1px solid #fecaca',
                    borderRadius: 6,
                    padding: '5px 7px',
                    wordBreak: 'break-word',
                  }}
                >
                  {t('Failure/blocked reason: ')}
                  {item.failure_reason}
                </div>
              )}

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 2 }}>
                <input
                  type="text"
                  data-testid={`cat-item-comment-input-${item.item_uid}`}
                  value={commentDraft}
                  disabled={itemReadOnly || busyUid === item.item_uid}
                  placeholder={zh ? '添加评论…' : 'Add a comment…'}
                  onChange={event =>
                    setCommentDrafts(prev => ({ ...prev, [item.item_uid]: event.target.value }))
                  }
                  style={{
                    flex: '1 1 160px',
                    minWidth: 120,
                    fontSize: 11,
                    padding: '3px 7px',
                    borderRadius: 6,
                    border: '1px solid #e0e0e0',
                    background: itemReadOnly ? '#f5f5f5' : '#fff',
                    color: '#404040',
                  }}
                />
                <button
                  type="button"
                  data-testid={`cat-item-comment-${item.item_uid}`}
                  disabled={itemReadOnly || busyUid === item.item_uid || commentDraft.trim().length === 0}
                  onClick={() => void handleComment(item)}
                  style={{
                    fontSize: 11,
                    padding: '4px 9px',
                    borderRadius: 6,
                    border: '1px solid #bfdbfe',
                    background: '#eff6ff',
                    color: '#1d4ed8',
                  }}
                >
                  {zh ? '评论' : 'Comment'}
                </button>
                {(canComplete || canCancel) && (
                  <>
                    {canComplete && (
                      <button
                        type="button"
                        data-testid={`cat-item-complete-${item.item_uid}`}
                        disabled={busyUid === item.item_uid || itemReadOnly}
                        onClick={() => void handleComplete(item)}
                        style={{
                          fontSize: 11,
                          padding: '4px 9px',
                          borderRadius: 6,
                          border: '1px solid #bbf7d0',
                          background: '#f0fdf4',
                          color: '#166534',
                        }}
                      >
                        {t('Complete')}
                      </button>
                    )}
                    {canCancel && (
                      <button
                        type="button"
                        data-testid={`cat-item-cancel-${item.item_uid}`}
                        disabled={busyUid === item.item_uid || itemReadOnly}
                        onClick={() => void handleCancel(item)}
                        style={{
                          fontSize: 11,
                          padding: '4px 9px',
                          borderRadius: 6,
                          border: '1px solid #fecaca',
                          background: '#fef2f2',
                          color: '#b91c1c',
                        }}
                      >
                        {t('Cancel Handoff')}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}