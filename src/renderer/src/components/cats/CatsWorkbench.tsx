import { useCallback, useEffect, useMemo, useState } from 'react'
import { Cat as CatIcon, RefreshCw } from 'lucide-react'
import {
  catsApi,
  getCatsSidecarStatus,
  type CatRecord,
  type CatsBridgeStatus,
} from '../../services/catsApi'
import { redactFailureMessage } from './redact'
import { formatCatsError } from './errors'
import { useCatsText } from '../../i18n/cats'
import { CatHomeChat } from './CatHomeChat'
import { CatGroupHomeChat } from './CatGroupHomeChat'
import { NewCatModal } from './NewCatModal'
import { CatsHostStatusBanner } from './CatsHostStatusBanner'

// Sidecar status errors may carry upstream credential fragments; redact before storing in UI state.
function redactSidecarStatus(status: CatsBridgeStatus): CatsBridgeStatus {
  if (!status || typeof status.error !== 'string' || status.error.length === 0) return status
  return { ...status, error: redactFailureMessage(status.error) }
}

export type CatDetailTab =
  | 'chat'
  | 'config'
  | 'workspace'
  | 'tools'
  | 'automations'
  | 'groups'
  | 'activity'

export interface CatsNavigationTarget {
  key: number
  view?: 'cats' | 'groups'
  catId?: string
  groupId?: string
  tab?: CatDetailTab
  openNewCat?: boolean
  title?: string
}

export interface CatsProjectOption {
  id: string
  name: string
  path: string
}

export interface CatsWorkbenchProps {
  navigationTarget?: CatsNavigationTarget
  availableProjects?: CatsProjectOption[]
}

// Batch O3-M/O3-Q: the legacy 7-tab Cats Workbench is retired from user navigation.
// Reachable surface is intentionally minimal: native full-screen chat routes,
// loading/error states, and the zero-Cat empty state (with NewCatModal).
export function CatsWorkbench({ navigationTarget, availableProjects }: CatsWorkbenchProps = {}) {
  const t = useCatsText()
  const [cats, setCats] = useState<CatRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [sidecarStatus, setSidecarStatus] = useState<CatsBridgeStatus | null>(null)
  const [emptyNewCatOpen, setEmptyNewCatOpen] = useState(false)

  const loadAll = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const listRes = await catsApi.listCats()
      setSidecarStatus({ state: 'ready' })
      setCats(listRes.items)
      window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
    } catch (err) {
      // Sidecar not ready (starting/stopped/error) vs. ready-but-request-failed.
      let status: CatsBridgeStatus | null = null
      try {
        status = await getCatsSidecarStatus()
      } catch {
        status = null
      }
      if (status && status.state !== 'ready') {
        setSidecarStatus(redactSidecarStatus(status))
        setCats([])
      } else {
        setSidecarStatus(null)
        setLoadError(formatCatsError(err, t))
      }
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    if (navigationTarget?.openNewCat) {
      setEmptyNewCatOpen(true)
    }
  }, [navigationTarget?.openNewCat])

  const fallbackCat = useMemo(
    () =>
      cats.find(c => c.state === 'active') ??
      cats.find(c => c.state !== 'retired') ??
      cats[0] ??
      null,
    [cats]
  )

  // If the legacy `cats` view is entered without an explicit target while Cats exist,
  // hand off to the native full-screen Cat chat tab.
  useEffect(() => {
    if (navigationTarget?.groupId || navigationTarget?.catId) return
    if (loading || loadError || !fallbackCat) return
    try {
      window.dispatchEvent(
        new CustomEvent('cats:open-cat-chat', {
          detail: { catId: fallbackCat.cat_id, title: fallbackCat.display_name },
        })
      )
    } catch {
      // ignore environments without window
    }
  }, [navigationTarget?.groupId, navigationTarget?.catId, loading, loadError, fallbackCat])

  // While the sidecar is starting, lightly poll and auto-reload once ready.
  useEffect(() => {
    if (!sidecarStatus || sidecarStatus.state !== 'starting') return
    let cancelled = false
    const timer = setInterval(() => {
      void getCatsSidecarStatus().then(status => {
        if (cancelled) return
        if (status.state === 'ready') {
          setSidecarStatus(null)
          void loadAll()
        } else if (status.state === 'error' || status.state === 'stopped') {
          setSidecarStatus(redactSidecarStatus(status))
        }
      })
    }, 1000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [sidecarStatus, loadAll])

  const routedGroupId = navigationTarget?.groupId
  if (routedGroupId) {
    return (
      <div
        data-testid="cats-fullbleed-group-chat"
        className="flex-1 flex flex-col min-h-0 bg-white dark:bg-neutral-950"
      >
        <CatGroupHomeChat
          key={routedGroupId}
          groupId={routedGroupId}
          groupTitle={navigationTarget?.title}
        />
      </div>
    )
  }

  const routedCatId = navigationTarget?.catId
  if (routedCatId) {
    const routedCat = cats.find(c => c.cat_id === routedCatId) ?? null
    return (
      <div
        data-testid="cats-fullbleed-chat"
        className="flex-1 flex flex-col min-h-0 bg-white dark:bg-neutral-950"
      >
        <CatsHostStatusBanner className="mx-3 mt-2 shrink-0" />
        <CatHomeChat
          key={routedCatId}
          catId={routedCatId}
          fullBleed
          catDisplayName={routedCat?.display_name}
          modelLabel={routedCat?.model ?? undefined}
          permissionMode={routedCat?.permission_mode}
        />
      </div>
    )
  }

  if (loading) {
    return (
      <div
        data-testid="cats-routing-loading"
        className="flex-1 flex flex-col min-h-0 items-center justify-center gap-2 bg-white dark:bg-neutral-950 text-[13px] text-neutral-400"
      >
        <RefreshCw size={18} className="animate-spin text-neutral-300" />
        <span>{t('Loading cats…')}</span>
      </div>
    )
  }

  if (loadError) {
    return (
      <div
        data-testid="cats-load-error"
        className="flex-1 flex flex-col min-h-0 items-center justify-center gap-3 bg-white dark:bg-neutral-950 px-6 text-center"
      >
        <CatIcon size={24} className="text-neutral-300" />
        <div className="text-[13px] text-neutral-600 dark:text-neutral-300 break-words max-w-md">
          {loadError}
        </div>
        <button
          type="button"
          data-testid="cats-sidecar-retry"
          onClick={() => void loadAll()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 dark:border-neutral-700 px-3 py-1.5 text-xs text-neutral-700 dark:text-neutral-200 hover:bg-neutral-50 dark:hover:bg-neutral-800 transition-colors"
        >
          <RefreshCw size={12} />
          {t('Retry')}
        </button>
      </div>
    )
  }

  if (!fallbackCat) {
    return (
      <div
        data-testid="cats-empty-state"
        className="flex-1 flex flex-col min-h-0 items-center justify-center gap-3 bg-white dark:bg-neutral-950 px-6 text-center"
      >
        <div className="h-12 w-12 rounded-full bg-neutral-100 dark:bg-neutral-800 flex items-center justify-center text-neutral-400 dark:text-neutral-500">
          <CatIcon size={22} />
        </div>
        <div className="text-[13px] text-neutral-500 dark:text-neutral-400">
          {t('No Cats yet')}
        </div>
        <button
          type="button"
          data-testid="cats-empty-new-cat"
          onClick={() => setEmptyNewCatOpen(true)}
          className="inline-flex items-center gap-1 rounded-lg bg-neutral-900 dark:bg-white text-white dark:text-neutral-900 px-3 py-1.5 text-xs font-medium hover:opacity-90 transition-opacity"
        >
          {t('+ New Cat')}
        </button>
        {emptyNewCatOpen && (
          <NewCatModal
            onClose={() => setEmptyNewCatOpen(false)}
            onCreated={cat => {
              setEmptyNewCatOpen(false)
              window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
              void loadAll()
              try {
                window.dispatchEvent(
                  new CustomEvent('cats:open-cat-chat', {
                    detail: { catId: cat.cat_id, title: cat.display_name },
                  })
                )
              } catch {
                // ignore environments without window
              }
            }}
            availableProjects={availableProjects}
          />
        )}
      </div>
    )
  }

  return (
    <div
      data-testid="cats-fullbleed-chat"
      className="flex-1 flex flex-col min-h-0 bg-white dark:bg-neutral-950"
    >
      <CatsHostStatusBanner className="mx-3 mt-2 shrink-0" />
      <CatHomeChat
        key={fallbackCat.cat_id}
        catId={fallbackCat.cat_id}
        fullBleed
        catDisplayName={fallbackCat.display_name}
        modelLabel={fallbackCat.model ?? undefined}
        permissionMode={fallbackCat.permission_mode}
      />
    </div>
  )
}