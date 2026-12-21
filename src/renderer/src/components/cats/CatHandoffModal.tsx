import { useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type { SessionSummary } from '@shared/types'
import type { CatMetaRecord } from '../../../../shared/catsTemplates'
import { catsApi, catsMetaApi, type CatRecord } from '../../services/catsApi'
import { useCatsText, type CatsTextFn } from '../../i18n/cats'
import { CatAvatarBadge } from './CatAvatarBadge'
import { redactFailureMessage } from './redact'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/

function makeClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `handoff-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function buildInitialHandoffMessage(session: SessionSummary): string {
  const lines = [`Session: ${session.title}`]
  if (session.workspacePath) {
    lines.push(`Workspace: ${session.workspacePath}`)
  }
  if (session.lastPrompt) {
    lines.push(`Summary: ${session.lastPrompt}`)
  }
  return lines.join('\n')
}

export interface CatHandoffSource {
  catId?: string
  groupId?: string
  messageId?: string
  messageText?: string
  sessionTitle?: string
}

interface PendingHandoffLedgerRetry {
  targetCatId: string
  ownerKind: 'cat' | 'group'
  ownerId: string
  ownerName: string
  runId?: string
  worktreeRepoRoot?: string
  worktreePath?: string
  worktreeBranch?: string
}

interface PreparedHandoffWorktree {
  owner: string
  repoRoot: string
  path: string
  branch: string
}

export interface CatHandoffModalProps {
  /** Session handoff (Sidebar context-menu entry). */
  session?: SessionSummary
  /** Explicit message handoff from ChatTimeline / CatHomeChat / CatGroupHomeChat. */
  source?: CatHandoffSource
  defaultOwnerCatId?: string
  onClose: () => void
  onSuccess: (catId: string) => void
}

function defaultTaskTitle(
  session: SessionSummary | undefined,
  source: CatHandoffSource | undefined,
  t: CatsTextFn
): string {
  if (session?.title?.trim()) return session.title.trim().slice(0, 120)
  const text = source?.messageText?.trim() ?? ''
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean)
  if (firstLine) return firstLine.replace(/^#+\s*/, '').slice(0, 120)
  if (source?.sessionTitle?.trim()) return source.sessionTitle.trim().slice(0, 120)
  return t('Hand off task')
}

function defaultTaskDescription(session: SessionSummary | undefined, source: CatHandoffSource | undefined): string {
  if (session) return buildInitialHandoffMessage(session)
  return source?.messageText?.trim() ?? ''
}

export function CatHandoffModal({
  session,
  source,
  defaultOwnerCatId,
  onClose,
  onSuccess,
}: CatHandoffModalProps) {
  const t = useCatsText()
  const explicitTask = Boolean(source)
  const [cats, setCats] = useState<CatRecord[]>([])
  const [groups, setGroups] = useState<Array<{ group_id: string; title: string; state: string }>>([])
  const [catMetaById, setCatMetaById] = useState<Record<string, CatMetaRecord>>({})
  const [avatarUrlsByHash, setAvatarUrlsByHash] = useState<Record<string, string>>({})
  const [selectedOwner, setSelectedOwner] = useState<string>('')
  const [title, setTitle] = useState<string>(() => defaultTaskTitle(session, source, t))
  const [message, setMessage] = useState<string>(() => defaultTaskDescription(session, source))
  const [loading, setLoading] = useState<boolean>(true)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingLedgerRetry, setPendingLedgerRetry] = useState<PendingHandoffLedgerRetry | null>(null)
  const [boundWorkspacePath, setBoundWorkspacePath] = useState<string | null>(null)
  const [useIsolatedWorktree, setUseIsolatedWorktree] = useState<boolean>(false)
  const [preparedWorktree, setPreparedWorktree] = useState<PreparedHandoffWorktree | null>(null)
  const submittingRef = useRef(false)
  const handleClose = useCallback(() => {
    setPreparedWorktree(null)
    onClose()
  }, [onClose])


  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)

    const load = async () => {
      try {
        const listRes = await catsApi.listCats()
        if (cancelled) return
        const activeCats = (listRes.items ?? []).filter(c => c.state === 'active')
        setCats(activeCats)
        const preferredCat = defaultOwnerCatId || source?.catId
        setSelectedOwner(prev =>
          prev && (prev.startsWith('group:') || activeCats.some(c => `cat:${c.cat_id}` === prev))
            ? prev
            : activeCats.some(c => c.cat_id === preferredCat)
              ? `cat:${preferredCat}`
              : activeCats[0]
                ? `cat:${activeCats[0].cat_id}`
                : ''
        )

        if (explicitTask) {
          try {
            const groupRes = await catsApi.listGroups()
            if (!cancelled) {
              const activeGroups = (groupRes.groups ?? []).filter(
                (g): g is typeof g & { group_id: string; title: string; state: string } =>
                  Boolean(g && typeof g.group_id === 'string') && g.state === 'active'
              )
              setGroups(activeGroups)
            }
          } catch {
            if (!cancelled) setGroups([])
          }
        }

        if (catsMetaApi.isAvailable()) {
          try {
            const metaRows = await catsMetaApi.listCatMeta()
            if (cancelled) return
            const nextMeta: Record<string, CatMetaRecord> = {}
            const hashes = new Set<string>()
            for (const row of metaRows) {
              nextMeta[row.cat_id] = row
              if (row.avatar_hash && SHA256_HEX_RE.test(row.avatar_hash)) {
                hashes.add(row.avatar_hash)
              }
            }
            setCatMetaById(nextMeta)
            if (hashes.size > 0) {
              const entries = await Promise.all(
                Array.from(hashes).map(async hash => {
                  const url = await catsMetaApi.getAvatarDataUrl(hash).catch(() => null)
                  return [hash, url] as const
                })
              )
              if (!cancelled) {
                const nextUrls: Record<string, string> = {}
                for (const [hash, url] of entries) {
                  if (url) nextUrls[hash] = url
                }
                setAvatarUrlsByHash(nextUrls)
              }
            }
          } catch {
            // Host metadata is non-blocking for handoff.
          }
        }
      } catch (err) {
        if (!cancelled) {
          const detail = err instanceof Error ? err.message : t('Unknown error')
          setError(redactFailureMessage(t('Session handoff failed: {detail}', { detail })))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [defaultOwnerCatId, explicitTask, source?.catId, t])

  useEffect(() => {
    let cancelled = false
    setUseIsolatedWorktree(false)
    setPreparedWorktree(null)
    const loadBinding = async () => {
      if (!explicitTask || !selectedOwner) {
        if (!cancelled) setBoundWorkspacePath(null)
        return
      }
      try {
        let targetCatId = selectedOwner.startsWith('cat:') ? selectedOwner.slice(4) : ''
        if (selectedOwner.startsWith('group:')) {
          const detail = await catsApi.getGroupDetail(selectedOwner.slice(6))
          const members = detail.members ?? []
          const activeMember = members.find(m => (m as { state?: string }).state === 'active') ?? members[0]
          targetCatId = (activeMember as { cat_id?: string } | undefined)?.cat_id ?? ''
        }
        if (!targetCatId) {
          if (!cancelled) setBoundWorkspacePath(null)
          return
        }
        const res = await catsApi.listWorkspaceBindings(targetCatId)
        const repoPath = (res.bindings ?? []).find(b => typeof b.repo_path === 'string' && b.repo_path.trim())?.repo_path.trim()
        if (!cancelled) setBoundWorkspacePath(repoPath || null)
      } catch {
        if (!cancelled) setBoundWorkspacePath(null)
      }
    }
    void loadBinding()
    return () => {
      cancelled = true
    }
  }, [explicitTask, selectedOwner])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingRef.current) {
        handleClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [handleClose])

  const handleConfirm = async () => {
    if (submittingRef.current || !title.trim() || !message.trim()) {
      return
    }
    if (!pendingLedgerRetry && !selectedOwner) {
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const reportLedgerFailure = (err: unknown) => {
        const detail = err instanceof Error ? err.message : t('Unknown error')
        setError(
          redactFailureMessage(
            t(
              'Message sent (Run started), but the ledger item could not be created. Click retry to create it: {detail}',
              { detail }
            )
          )
        )
      }

      if (pendingLedgerRetry) {
        if (!source) return
        try {
          await catsApi.createHandoffItem({
            cat_id: pendingLedgerRetry.targetCatId,
            title: title.trim(),
            description: message.trim(),
            owner_kind: pendingLedgerRetry.ownerKind,
            owner_id: pendingLedgerRetry.ownerId,
            owner_name: pendingLedgerRetry.ownerName,
            source_cat_id: source.catId,
            source_group_id: source.groupId,
            source_message_id: source.messageId,
            run_id: pendingLedgerRetry.runId,
            worktree_repo_root: pendingLedgerRetry.worktreeRepoRoot,
            worktree_path: pendingLedgerRetry.worktreePath,
            worktree_branch: pendingLedgerRetry.worktreeBranch,
          })
        } catch (err) {
          reportLedgerFailure(err)
          return
        }
        setPendingLedgerRetry(null)
        onSuccess(pendingLedgerRetry.targetCatId)
        return
      }

      let targetCatId = selectedOwner.startsWith('cat:') ? selectedOwner.slice(4) : selectedOwner
      let ownerKind: 'cat' | 'group' = 'cat'
      let ownerId = targetCatId
      let ownerName = cats.find(c => c.cat_id === targetCatId)?.display_name || targetCatId

      if (selectedOwner.startsWith('group:')) {
        const groupId = selectedOwner.slice(6)
        ownerKind = 'group'
        ownerId = groupId
        ownerName = groups.find(g => g.group_id === groupId)?.title || groupId
        const detail = await catsApi.getGroupDetail(groupId)
        const members = detail.members ?? []
        const activeMember = members.find(m => (m as { state?: string }).state === 'active') ?? members[0]
        const memberCatId = (activeMember as { cat_id?: string } | undefined)?.cat_id
        if (!memberCatId) {
          throw new Error(t('No active Cat in this group to execute the handoff.'))
        }
        targetCatId = memberCatId
      }

      if (!targetCatId) throw new Error(t('Select a Cat'))

      const workspacePath = session?.workspacePath?.trim()
      if (workspacePath) {
        try {
          await catsApi.createWorkspaceBinding(targetCatId, { repo_path: workspacePath })
        } catch {
          // Best-effort workspace binding: do not block handoff if already bound or non-repo.
        }
      }

      if (source) {
        const taskDescription = message.trim()
        const promptContent = `Task: ${title.trim()}\n\n${taskDescription}`
        let preparedWorktreeForSend:
          | { repoRoot: string; path: string; branch: string }
          | undefined
        if (useIsolatedWorktree) {
          if (!boundWorkspacePath) {
            throw new Error(t('Cannot create an isolated worktree: the target Cat has no bound workspace'))
          }
          const cached =
            preparedWorktree &&
            preparedWorktree.owner === selectedOwner &&
            preparedWorktree.repoRoot === boundWorkspacePath
              ? preparedWorktree
              : null
          if (cached) {
            preparedWorktreeForSend = {
              repoRoot: cached.repoRoot,
              path: cached.path,
              branch: cached.branch,
            }
          } else {
            try {
              const prepared = await catsApi.prepareWorktree({
                repoRoot: boundWorkspacePath,
                requestId: makeClientMessageId(),
              })
              const nextPrepared: PreparedHandoffWorktree = {
                owner: selectedOwner,
                repoRoot: prepared.repoRoot,
                path: prepared.path,
                branch: prepared.branch,
              }
              setPreparedWorktree(nextPrepared)
              preparedWorktreeForSend = {
                repoRoot: nextPrepared.repoRoot,
                path: nextPrepared.path,
                branch: nextPrepared.branch,
              }
            } catch (err) {
              const detail = err instanceof Error ? err.message : t('Unknown error')
              throw new Error(t('Failed to prepare an isolated worktree: {detail}', { detail }))
            }
          }
        }
        let response: Awaited<ReturnType<typeof catsApi.sendChatMessage>>
        try {
          response = await catsApi.sendChatMessage(targetCatId, {
            content: promptContent,
            client_message_id: makeClientMessageId(),
            ...(preparedWorktreeForSend
              ? { workspace_path_override: preparedWorktreeForSend.path }
              : {}),
          })
        } catch (err) {
          // Keep the cached worktree so a retry reuses it instead of preparing another.
          throw err
        }
        const retryState: PendingHandoffLedgerRetry = {
          targetCatId,
          ownerKind,
          ownerId,
          ownerName,
          runId: response?.run?.run_id,
          worktreeRepoRoot: preparedWorktreeForSend?.repoRoot,
          worktreePath: preparedWorktreeForSend?.path,
          worktreeBranch: preparedWorktreeForSend?.branch,
        }
        try {
          await catsApi.createHandoffItem({
            cat_id: targetCatId,
            title: title.trim(),
            description: taskDescription,
            owner_kind: ownerKind,
            owner_id: ownerId,
            owner_name: ownerName,
            source_cat_id: source.catId,
            source_group_id: source.groupId,
            source_message_id: source.messageId,
            run_id: retryState.runId,
            worktree_repo_root: retryState.worktreeRepoRoot,
            worktree_path: retryState.worktreePath,
            worktree_branch: retryState.worktreeBranch,
          })
        } catch (err) {
          setPendingLedgerRetry(retryState)
          reportLedgerFailure(err)
          return
        }
      } else {
        await catsApi.sendChatMessage(targetCatId, {
          content: message.trim(),
          client_message_id: makeClientMessageId(),
        })
      }
      onSuccess(targetCatId)
    } catch (err) {
      const detail = err instanceof Error ? err.message : t('Unknown error')
      setError(redactFailureMessage(t('Session handoff failed: {detail}', { detail })))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <div
      data-testid="cat-handoff-modal"
      role="dialog"
      aria-modal="true"
      aria-label={explicitTask ? t('Create task from message') : t('Hand off session to Cat')}
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/40 p-4"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !submitting) handleClose()
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-neutral-200 dark:border-neutral-800">
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {explicitTask ? t('Create task from message') : t('Hand off session to Cat')}
          </h2>
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            aria-label={t('Close')}
            className="p-1 rounded-md text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4 max-h-[72vh] overflow-y-auto">
          <div>
            <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
              {t('Select a Cat')}
            </div>
            {loading ? (
              <div className="text-xs text-neutral-500 py-3">{t('Loading cats…')}</div>
            ) : cats.length === 0 && groups.length === 0 ? (
              <div className="text-xs text-neutral-500 py-3">{t('No active cats available.')}</div>
            ) : (
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {cats.map(cat => {
                  const meta = catMetaById[cat.cat_id]
                  const avatarUrl =
                    meta?.avatar_hash && avatarUrlsByHash[meta.avatar_hash]
                      ? avatarUrlsByHash[meta.avatar_hash]
                      : undefined
                  const selected = selectedOwner === `cat:${cat.cat_id}`
                  return (
                    <button
                      key={cat.cat_id}
                      type="button"
                      data-testid={`cat-handoff-option-${cat.cat_id}`}
                      aria-pressed={selected}
                      onClick={() => setSelectedOwner(`cat:${cat.cat_id}`)}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg border text-left transition-colors ${
                        selected
                          ? 'border-neutral-900 dark:border-neutral-200 bg-neutral-50 dark:bg-neutral-800/80'
                          : 'border-neutral-200 dark:border-neutral-800 hover:bg-neutral-50 dark:hover:bg-neutral-800/40'
                      }`}
                    >
                      <CatAvatarBadge
                        avatarHash={meta?.avatar_hash}
                        avatarDataUrl={avatarUrl}
                        displayName={cat.display_name}
                        size={28}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium text-neutral-900 dark:text-neutral-100 truncate">
                          {cat.display_name}
                        </div>
                        <div className="text-[11px] text-neutral-500 truncate">
                          {cat.model || t('unset')} · {cat.state}
                        </div>
                      </div>
                    </button>
                  )
                })}
                {groups.map(group => {
                  const selected = selectedOwner === `group:${group.group_id}`
                  return (
                    <button
                      key={group.group_id}
                      type="button"
                      data-testid={`cat-handoff-group-option-${group.group_id}`}
                      aria-pressed={selected}
                      onClick={() => setSelectedOwner(`group:${group.group_id}`)}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg border text-left transition-colors ${
                        selected
                          ? 'border-neutral-900 dark:border-neutral-200 bg-neutral-50 dark:bg-neutral-800/80'
                          : 'border-neutral-200 dark:border-neutral-800 hover:bg-neutral-50 dark:hover:bg-neutral-800/40'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium text-neutral-900 dark:text-neutral-100 truncate">
                          {group.title}
                        </div>
                        <div className="text-[11px] text-neutral-500 truncate">
                          {t('Owner: Group')} · {group.state}
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {explicitTask && (
            <div>
              <label
                htmlFor="cat-handoff-title"
                className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5"
              >
                {t('Task title')}
              </label>
              <input
                id="cat-handoff-title"
                data-testid="cat-handoff-title"
                type="text"
                value={title}
                maxLength={240}
                onChange={e => setTitle(e.target.value)}
                className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100 focus:outline-none focus:border-neutral-500"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="cat-handoff-message"
              className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5"
            >
              {explicitTask ? t('Task description') : t('Handoff message')}
            </label>
            <textarea
              id="cat-handoff-message"
              data-testid="cat-handoff-message"
              rows={4}
              value={message}
              onChange={e => setMessage(e.target.value)}
              className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100 focus:outline-none focus:border-neutral-500"
            />
          </div>

          {explicitTask && boundWorkspacePath && (
            <label className="flex items-start gap-2 rounded-lg border border-neutral-200 dark:border-neutral-700 px-3 py-2 text-xs text-neutral-700 dark:text-neutral-300 cursor-pointer">
              <input
                type="checkbox"
                data-testid="cat-handoff-worktree-toggle"
                checked={useIsolatedWorktree}
                disabled={submitting || Boolean(pendingLedgerRetry)}
                onChange={e => {
                  const checked = e.target.checked
                  setUseIsolatedWorktree(checked)
                  if (!checked) setPreparedWorktree(null)
                }}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="font-medium">{t('Run in an isolated worktree')}</span>
                <span className="block text-[11px] text-neutral-500 break-all">
                  {boundWorkspacePath}
                </span>
              </span>
            </label>
          )}

          {error && (
            <div
              data-testid="cat-handoff-error"
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950/50">
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            className="px-3 py-1.5 rounded-md border border-neutral-200 dark:border-neutral-700 text-xs text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-testid="cat-handoff-confirm"
            disabled={
              submitting ||
              (!pendingLedgerRetry && !selectedOwner) ||
              !title.trim() ||
              !message.trim()
            }
            onClick={() => void handleConfirm()}
            className="px-3 py-1.5 rounded-md bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 text-xs font-medium disabled:opacity-50"
          >
            {submitting
              ? t('Handing off…')
              : pendingLedgerRetry
                ? t('Retry create task')
                : explicitTask
                  ? t('Create task')
                  : t('Confirm handoff')}
          </button>
        </div>
      </div>
    </div>
  )
}
