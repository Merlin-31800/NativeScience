import { useEffect, useMemo, useRef, useState } from 'react'
import { Users, X } from 'lucide-react'
import {
  type CatMetaRecord,
} from '../../../../shared/catsTemplates'
import {
  catsApi,
  catsRelayApi,
  type CatGroup,
  type CatRecord,
  type CreateGroupInput,
} from '../../services/catsApi'
import { useCatsText } from '../../i18n/cats'
import { CatAvatarBadge } from './CatAvatarBadge'
import { redactFailureMessage } from './redact'

export interface NewGroupModalProps {
  onClose: () => void
  onCreated: (group: CatGroup) => void
  /** Active/available Cats; if omitted, fetched via catsApi.listCats(). */
  cats?: CatRecord[]
  catMetaById?: Record<string, CatMetaRecord>
  avatarUrlsByHash?: Record<string, string>
}

export function NewGroupModal({
  onClose,
  onCreated,
  cats: propCats,
  catMetaById,
  avatarUrlsByHash,
}: NewGroupModalProps) {
  const t = useCatsText()

  const [groupName, setGroupName] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [fetchedCats, setFetchedCats] = useState<CatRecord[]>([])
  const [loadingCats, setLoadingCats] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submittingRef = useRef(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (propCats !== undefined) return
    let cancelled = false
    setLoadingCats(true)
    void catsApi
      .listCats()
      .then(res => {
        if (!cancelled) {
          setFetchedCats(Array.isArray(res?.items) ? res.items : [])
        }
      })
      .catch(() => {
        if (!cancelled) setFetchedCats([])
      })
      .finally(() => {
        if (!cancelled) setLoadingCats(false)
      })
    return () => {
      cancelled = true
    }
  }, [propCats])

  const activeCats = useMemo(() => {
    const source = propCats ?? fetchedCats
    return source.filter(c => c.state !== 'retired')
  }, [propCats, fetchedCats])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingRef.current) {
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  const toggleMember = (catId: string) => {
    setSelectedIds(prev =>
      prev.includes(catId) ? prev.filter(id => id !== catId) : [...prev, catId]
    )
  }

  const canSubmit = !submitting && groupName.trim().length > 0 && selectedIds.length >= 2

  const handleCreate = async () => {
    if (submittingRef.current) return
    const trimmedName = groupName.trim()
    if (!trimmedName || selectedIds.length < 2) return

    const slug = trimmedName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const derivedGroupId = slug ? `grp-${slug}` : `grp-${Date.now().toString(36)}`

    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const payload: CreateGroupInput = {
        group_id: derivedGroupId,
        title: trimmedName,
        allow_broadcast: false,
        owner_cat_id: selectedIds[0],
      }
      const res = await catsApi.createGroup(payload)
      const createdGroup = res.group

      for (const memberId of selectedIds) {
        await catsApi.addGroupMember(createdGroup.group_id, {
          cat_id: memberId,
          role: 'member',
        })
      }

      try {
        await catsRelayApi.setPrefs({
          group_id: createdGroup.group_id,
          relay_mode: 'mentions_only',
        })
      } catch (prefsErr) {
        if (catsRelayApi.isAvailable()) {
          throw prefsErr
        }
      }

      window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
      onCreated(createdGroup)
    } catch (err) {
      const detail = err instanceof Error ? err.message : t('Unknown error')
      setError(redactFailureMessage(detail))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const fieldClass =
    'w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100 focus:outline-none focus:border-neutral-500'

  return (
    <div
      data-testid="new-group-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('New Group')}
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/40 p-4"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !submitting) onClose()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="w-full max-w-md max-h-[85vh] flex flex-col overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl"
        onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canSubmit) {
            e.preventDefault()
            void handleCreate()
          }
        }}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 shrink-0">
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {t('New Group')}
          </h2>
          <button
            type="button"
            data-testid="new-group-close"
            onClick={onClose}
            disabled={submitting}
            aria-label={t('Close')}
            className="p-1 rounded-md text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 space-y-4 overflow-y-auto flex-1 min-h-0">
          {/* Group name row */}
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 flex items-center justify-center shrink-0 text-neutral-600 dark:text-neutral-300">
              <Users className="w-4 h-4" />
            </div>
            <input
              type="text"
              data-testid="new-group-name"
              autoFocus
              value={groupName}
              onChange={e => setGroupName(e.target.value)}
              placeholder={t('Name your group')}
              aria-label={t('Group name')}
              className={fieldClass}
            />
          </div>

          {/* Members list */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                {t('Members')}
              </span>
              <span className="text-[11px] text-neutral-400">
                {selectedIds.length} / {activeCats.length}
              </span>
            </div>
            <div
              data-testid="new-group-member-list"
              className="rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50/50 dark:bg-neutral-950/50 max-h-56 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800/70"
            >
              {loadingCats ? (
                <div className="px-3 py-4 text-xs text-neutral-400 text-center">
                  {t('Loading cats…')}
                </div>
              ) : activeCats.length === 0 ? (
                <div className="px-3 py-4 text-xs text-neutral-400 text-center">
                  {t('No active cats available.')}
                </div>
              ) : (
                activeCats.map(cat => {
                  const checked = selectedIds.includes(cat.cat_id)
                  const meta = catMetaById?.[cat.cat_id]
                  const avatarHash = meta?.avatar_hash ?? null
                  const avatarUrl = meta?.avatar_hash ? avatarUrlsByHash?.[meta.avatar_hash] : undefined
                  const subtitle =
                    meta?.template_id ||
                    [cat.provider, cat.model].filter(Boolean).join(' / ') ||
                    cat.cat_id

                  return (
                    <label
                      key={cat.cat_id}
                      data-testid={`new-group-member-row-${cat.cat_id}`}
                      className={`flex items-center gap-2.5 px-3 py-2 cursor-pointer transition-colors ${
                        checked
                          ? 'bg-neutral-100/90 dark:bg-neutral-800/70'
                          : 'hover:bg-neutral-100/50 dark:hover:bg-neutral-800/40'
                      }`}
                    >
                      <CatAvatarBadge
                        avatarHash={avatarHash}
                        avatarDataUrl={avatarUrl}
                        displayName={cat.display_name}
                        size={28}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-xs font-medium text-neutral-900 dark:text-neutral-100 truncate">
                          {cat.display_name}
                        </div>
                        <div className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                          {subtitle}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        data-testid={`new-group-member-${cat.cat_id}`}
                        checked={checked}
                        onChange={() => toggleMember(cat.cat_id)}
                        className="w-4 h-4 rounded border-neutral-300 dark:border-neutral-600 text-neutral-900 dark:text-neutral-100 focus:ring-0 shrink-0"
                      />
                    </label>
                  )
                })
              )}
            </div>
          </div>

          {error && (
            <div
              data-testid="new-group-error"
              role="alert"
              className="rounded-md border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300"
            >
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950/50 shrink-0">
          <span
            data-testid="new-group-min-members-hint"
            className={`text-[11px] ${
              selectedIds.length < 2
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-neutral-400 dark:text-neutral-500'
            }`}
          >
            {t('Select at least 2 Cats')}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="new-group-cancel"
              onClick={onClose}
              disabled={submitting}
              className="px-3 py-1.5 rounded-md border border-neutral-200 dark:border-neutral-700 text-xs text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              data-testid="new-group-submit"
              disabled={!canSubmit}
              onClick={() => void handleCreate()}
              className="px-3 py-1.5 rounded-md bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 text-xs font-medium disabled:opacity-50"
            >
              {submitting ? t('Creating…') : t('Create')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
