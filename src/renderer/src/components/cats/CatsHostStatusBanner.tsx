import React, { useEffect, useState } from 'react'
import { catsHostApi, type CatsHostRuntimeStatus } from '../../services/catsApi'
import { useI18n } from '../../i18n'

/**
 * Wave 6A B-PRELOAD-UI: minimal read-only Cats Host status banner.
 *
 * - Reads the initial host status once on mount via `catsHostApi.getStatus()`.
 * - Subscribes to `cats-host:status-changed` push updates and unsubscribes on
 *   unmount (also ignores late responses after unmount).
 * - Fails closed to `disconnected` when the bridge is missing or the call fails.
 * - Read-only mode is surfaced as a prominent `role="alert"` notice.
 *
 * Mount points are intentionally NOT changed by this batch; suggested hosts are
 * listed in the batch report (`CatsWorkbench` header / `CatRightSidebar` home).
 */
export type CatsHostBannerState = 'loading' | 'ready' | 'read-only' | 'disconnected'

export interface CatsHostStatusBannerProps {
  className?: string
}

const TONES: Record<CatsHostBannerState, { border: string; background: string; color: string }> = {
  loading: { border: '#e5e7eb', background: '#f9fafb', color: '#4b5563' },
  ready: { border: '#bbf7d0', background: '#f0fdf4', color: '#166534' },
  'read-only': { border: '#f59e0b', background: '#fffbeb', color: '#92400e' },
  disconnected: { border: '#fecaca', background: '#fef2f2', color: '#b91c1c' },
}

export const CatsHostStatusBanner: React.FC<CatsHostStatusBannerProps> = ({ className }) => {
  const { lang } = useI18n()
  const zh = lang.toLowerCase().startsWith('zh')
  const [state, setState] = useState<CatsHostBannerState>('loading')
  const [schemaVersion, setSchemaVersion] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    let unsubscribe: (() => void) | null = null
    // A push is strictly newer than the initial snapshot: once any push has
    // arrived, a slow getStatus() response (or its failure) must not overwrite it.
    let pushed = false

    const apply = (payload: CatsHostRuntimeStatus | null | undefined): boolean => {
      if (cancelled || !payload || typeof payload !== 'object') return false
      if (typeof payload.readOnly !== 'boolean') return false
      setSchemaVersion(
        typeof payload.schemaVersion === 'number' && Number.isFinite(payload.schemaVersion)
          ? payload.schemaVersion
          : null
      )
      setState(payload.readOnly ? 'read-only' : 'ready')
      return true
    }

    const applyPush = (payload: CatsHostRuntimeStatus | null | undefined) => {
      if (apply(payload)) pushed = true
    }

    const failClosed = () => {
      if (cancelled || pushed) return
      setSchemaVersion(null)
      setState('disconnected')
    }

    if (!catsHostApi.isAvailable()) {
      failClosed()
      return
    }

    try {
      const off = catsHostApi.onStatusChanged(applyPush)
      if (typeof off === 'function') unsubscribe = off
    } catch {
      // Subscription is best-effort; the initial getStatus() below still runs.
    }

    try {
      void catsHostApi.getStatus().then(
        payload => {
          if (!pushed) apply(payload)
        },
        failClosed
      )
    } catch {
      failClosed()
    }

    return () => {
      cancelled = true
      try {
        unsubscribe?.()
      } catch {
        // Ignore teardown errors from the preload bridge.
      }
    }
  }, [])

  const copy =
    state === 'loading'
      ? zh
        ? '正在检查 Cats Host 状态…'
        : 'Checking Cats host status…'
      : state === 'ready'
        ? zh
          ? 'Cats Host 运行正常'
          : 'Cats host ready'
        : state === 'read-only'
          ? zh
            ? '只读模式：Cats Host 处于只读保护，写入与自动化已暂停'
            : 'Read-only mode: the Cats host is read-only; writes and automations are paused'
          : zh
            ? '无法连接 Cats Host，状态未知'
            : 'Cats host unreachable; status unknown'

  const tone = TONES[state]
  const isReadOnly = state === 'read-only'
  const isDisconnected = state === 'disconnected'

  return (
    <div
      data-testid="cats-host-status-banner"
      data-state={state}
      data-readonly={isReadOnly ? 'true' : 'false'}
      role={isReadOnly ? 'alert' : 'status'}
      aria-live={isReadOnly || isDisconnected ? 'assertive' : 'polite'}
      className={className}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 10px',
        borderRadius: 6,
        fontSize: 12,
        lineHeight: 1.4,
        border: `1px solid ${tone.border}`,
        background: tone.background,
        color: tone.color,
        fontWeight: isReadOnly ? 600 : 500,
      }}
    >
      <span>{copy}</span>
      {schemaVersion !== null && !isDisconnected && (
        <span data-testid="cats-host-status-schema" style={{ opacity: 0.75 }}>
          {`Schema v${schemaVersion}`}
        </span>
      )}
    </div>
  )
}

export default CatsHostStatusBanner