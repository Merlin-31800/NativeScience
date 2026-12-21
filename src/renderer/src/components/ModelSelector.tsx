// Adapted from ZCode ComposerModelMenu and thoughtLevelOptions. See shared/zcode/README.md.
import { memo, useMemo, useState, useEffect, useRef } from 'react'
import { Check, ChevronDown, ChevronRight, Search, Settings, ArrowLeft } from 'lucide-react'
import type { ModelProvider, ReasoningEffort, ContextUsage } from '@shared/types'
import { selectAvailableModelGroups, type AvailabilityReport } from '@shared/modelAvailability'
import { modelOptions } from '@shared/modelSettings'
import { useI18n } from '../i18n'
import { ContextWindowBadge } from './ContextWindowBadge'
import { ContextUsagePopover } from './ContextUsagePopover'
import { ProviderLogo } from './ProviderLogo'
import { isContextWindowTag } from '@shared/models'
import './composer-thought-slider.css'
import './modelSettings.css'

interface ModelSelectorProps {
  currentModelId: string
  currentProviderId?: string
  onModelChange: (modelId: string, providerId?: string) => void
  dropDirection?: 'up' | 'down'
  className?: string
  onOpenSettings?: () => void
  providers?: ModelProvider[]
  sessionId?: string
  contextUsage?: ContextUsage | null
  reasoningEffort?: ReasoningEffort
  onReasoningEffortChange?: (effort?: ReasoningEffort) => void
}

const labels: Record<string, string[]> = {
  off: ['关闭', 'Off'],
  on: ['开启', 'On'],
  minimal: ['极低', 'Minimal'],
  low: ['低', 'Low'],
  medium: ['中', 'Medium'],
  high: ['高', 'High'],
  xhigh: ['极高', 'Extra high'],
  max: ['最高', 'Max'],
  ultra: ['极致', 'Ultra'],
}
function labelKey(value: string) {
  const key = value.trim().toLowerCase()
  if (['disabled', 'false', 'no', 'none', 'nothink', 'no-think', 'no_think', 'off'].includes(key)) return 'off'
  if (['enable', 'enabled', 'true', 'on'].includes(key)) return 'on'
  return ['extra-high', 'extra_high'].includes(key) ? 'xhigh' : key
}

export const ModelSelector = memo(function ModelSelector({
  currentModelId,
  currentProviderId,
  onModelChange,
  dropDirection = 'up',
  className = '',
  onOpenSettings,
  providers,
  sessionId,
  contextUsage,
  reasoningEffort,
  onReasoningEffortChange,
}: ModelSelectorProps) {
  const { lang, t } = useI18n()
  const zh = lang.startsWith('zh')
  const label = (v: string) => labels[labelKey(v)]?.[zh ? 0 : 1] ?? v
  const [open, setOpen] = useState(false)
  const [browse, setBrowse] = useState(false)
  const [flyout, setFlyout] = useState<{ left: number; top: number }>()
  const showProviders = (button: HTMLButtonElement) => {
    const rect = button.getBoundingClientRect()
    const width = window.innerWidth
    if (width < 640) {
      setFlyout(undefined)
      setBrowse(true)
      return
    }
    const left = rect.right + 226 < width ? rect.right + 5 : rect.left - 225
    setFlyout({ left: Math.max(6, left), top: Math.max(4, Math.min(rect.top - 5, window.innerHeight - 370)) })
    setBrowse(true)
  }
  const [query, setQuery] = useState('')
  const [loaded, setLoaded] = useState<ModelProvider[]>([])
  const [report, setReport] = useState<AvailabilityReport>()
  const [error, setError] = useState('')
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    if (!providers)
      window.electronAPI?.getProviderConfig?.().then((cfg) => {
        if (live) setLoaded(cfg?.providers ?? [])
      })

    return () => {
      live = false
    }
  }, [open, providers])
  useEffect(() => {
    if (!open) return
    let live = true
    window.electronAPI
      ?.getProviderAvailability?.()
      .then((r) => {
        if (live) setReport(r)
      })
      .catch(() => {
        if (live) setError('暂时无法校验模型')
      })
    const close = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => {
      live = false
      document.removeEventListener('mousedown', close)
    }
  }, [open])
  const groups = useMemo(
    () => selectAvailableModelGroups(providers ?? loaded, report),
    [providers, loaded, report],
  )
  const active = groups.find(
    (g) =>
      (!currentProviderId || currentProviderId === g.provider.id) && g.models.some((m) => m.id === currentModelId),
  )
  const model = active?.models.find((m) => m.id === currentModelId)
  const group = active ?? groups[0]
  const settings = useMemo(
    () => (active && model ? modelOptions(active.provider, model) : undefined),
    [active, model],
  )
  const levels = settings?.levels ?? []
  const value = reasoningEffort && levels.includes(reasoningEffort) ? reasoningEffort : settings?.effort
  const filtered =
    group?.models.filter((m) => (m.id + ' ' + m.name).toLowerCase().includes(query.trim().toLowerCase())) ?? []
  const select = async (id: string, pid: string, close = true) => {
    try {
      if ((await window.electronAPI?.switchModel?.(id, pid)) === false) throw Error()
      onModelChange(id, pid)
      setQuery('')
      setBrowse(false)
      if (close) setOpen(false)
    } catch {
      setError('模型切换失败，请刷新配置')
    }
  }
  const providerList = browse && (
    <>
      <button onClick={() => setBrowse(false)}>
        <ArrowLeft size={15} />
        返回
      </button>
      <hr />
      {groups.map((g) => (
        <button
          key={g.provider.id}
          onClick={() => select(g === active ? currentModelId : g.models[0].id, g.provider.id, false)}
        >
          <ProviderLogo id={g.provider.templateId || g.provider.id} />
          {g.provider.name}
          {g === active && <Check size={16} className="ml-auto" />}
        </button>
      ))}
    </>
  )
  const title = t.automationEffort
  return (
    <div
      ref={root}
      className={'relative inline-block text-left ' + className}
      onKeyDown={(e) => {
        if (open && e.ctrlKey && e.key.toLowerCase() === 't' && levels.length > 1 && value) {
          e.preventDefault()
          onReasoningEffortChange?.(levels[(levels.indexOf(value) + 1) % levels.length])
        }
        if (e.key === 'Escape') {
          e.stopPropagation()
          if (browse) setBrowse(false)
          else setOpen(false)
        }
      }}
    >
      <div className="flex items-center gap-1.5">
        <ContextUsagePopover
          model={model}
          sessionId={sessionId}
          liveUsage={contextUsage}
          dropDirection={dropDirection}
          size={18}
        />
        <button
          type="button"
          data-testid="model-selector-trigger"
          aria-expanded={open}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-neutral-500/10 text-[13px]"
          onClick={() => {
            setQuery('')
            setBrowse(false)
            setError('')
            setOpen(!open)
          }}
        >
          <span className="truncate max-w-[150px]">
            {model?.name || model?.id || (zh ? '选择模型' : 'Select model')}
          </span>
          {onReasoningEffortChange && value && <span className="text-neutral-500">{label(value)}</span>}
          <ChevronDown size={14} />
        </button>
      </div>
      {open && (
        <div
          data-testid="model-selector-menu"
          className={'mp-menu ' + (dropDirection === 'up' ? 'bottom-full mb-2' : 'top-full mt-2')}
        >
          {browse && !flyout ? (
            providerList
          ) : group ? (
            <>
              <button
                aria-haspopup="menu"
                aria-expanded={browse}
                onPointerEnter={(e) => {
                  if (e.pointerType === 'mouse' && window.innerWidth >= 640) showProviders(e.currentTarget)
                }}
                onClick={(e) => showProviders(e.currentTarget)}
              >
                <ProviderLogo id={group.provider.templateId || group.provider.id} />
                <span className="truncate">{group.provider.name}</span>
                <ChevronRight size={15} className="ml-auto" />
              </button>
              <hr />
              <div className="mp-search" onPointerEnter={() => setBrowse(false)}>
                <span>模型</span>
                <Search size={14} />
                <input
                  type="search"
                  placeholder="搜索模型..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="mp-list" onPointerEnter={() => setBrowse(false)}>
                {filtered.map((m) => (
                  <button key={m.id} title={m.id} onClick={() => select(m.id, group.provider.id)}>
                    <span className="truncate">{m.name || m.id}</span>
                    <ContextWindowBadge model={m} size={18} />
                    {m.tags
                      ?.filter((tag) => !isContextWindowTag(tag))
                      .map((tag) => (
                        <small key={tag}>{tag}</small>
                      ))}
                    {m === model && <Check size={16} className="ml-auto" />}
                  </button>
                ))}
              </div>
              {!filtered.length && <div className="mp-empty">未找到匹配模型</div>}
              {onReasoningEffortChange && value && (
                <>
                  <hr />
                  <EffortSlider
                    key={active?.provider.id + ':' + model?.id}
                    levels={levels}
                    current={value}
                    label={label}
                    title={title}
                    fast={/highspeed/i.test(model?.name ?? '')}
                    onSelect={onReasoningEffortChange}
                  />
                </>
              )}
            </>
          ) : (
            <div className="mp-empty">未发现可用的模型</div>
          )}
          {error && <div role="alert">{error}</div>}
          {onOpenSettings && (
            <>
              <hr />
              <button
                onClick={() => {
                  setOpen(false)
                  onOpenSettings()
                }}
              >
                <Settings size={15} />
                管理模型供应商...
              </button>
            </>
          )}
        </div>
      )}
      {open && browse && flyout && (
        <div role="menu" className="mp-menu mp-submenu" style={flyout} onPointerLeave={() => setBrowse(false)}>
          {providerList}
        </div>
      )}
    </div>
  )
})

const EFFORT_BUBBLES = [
  { top: 4, size: 2, duration: 2.6, delay: -0.4 },
  { top: 14, size: 3, duration: 3.2, delay: -2.1 },
  { top: 8, size: 4, duration: 2.8, delay: -1.1 },
  { top: 18, size: 2, duration: 3.6, delay: -0.8 },
  { top: 3, size: 3, duration: 3, delay: -2.5 },
  { top: 12, size: 2, duration: 3.4, delay: -1.7 },
  { top: 6, size: 3, duration: 3.1, delay: -0.9 },
  { top: 17, size: 4, duration: 2.9, delay: -2.3 },
  { top: 10, size: 2, duration: 3.5, delay: -0.2 },
  { top: 2, size: 2, duration: 2.7, delay: -1.8 },
  { top: 15, size: 3, duration: 3.3, delay: -1.2 },
  { top: 7, size: 4, duration: 3.6, delay: -3.1 },
]

const HIGHSPEED_BUBBLES = Array.from({ length: 32 }, (_, index) => ({
  ...EFFORT_BUBBLES[index % EFFORT_BUBBLES.length]!,
  duration: (8 + (index % 5)) / 10,
  delay: -index * 0.137,
}))

function EffortSlider({
  levels,
  current,
  title,
  label,
  fast,
  onSelect,
}: {
  levels: string[]
  current: string
  title: string
  label: (v: string) => string
  fast: boolean
  onSelect: (v: string) => void
}) {
  const dragging = useRef(false)
  const [preview, setPreview] = useState<string>()
  const [hover, setHover] = useState(-1)
  const value = preview ?? current
  const index = levels.indexOf(value)
  const progress = index > 0 ? index / (levels.length - 1) : 0
  const filled = labelKey(value) !== 'off'
  return (
    <div className="mp-effort">
      <div className="flex items-center gap-2">
        <span>{title}</span>
        <strong data-testid="composer-thought-value">{label(value)}</strong>
        {levels.length > 1 && <kbd className="ml-auto text-xs text-neutral-500">Ctrl T</kbd>}
      </div>
      {levels.length > 1 && (
        <div className="mp-slider">
          <div className="mp-track">
            <div
              className="composer-thought-slider-fill"
              data-highspeed={fast}
              data-max={progress === 1}
              style={{ width: filled ? 'calc(14px + (100% - 28px) * ' + progress + ')' : 0 }}
            >
              {filled && progress === 1 && (
                <div className="composer-thought-bubbles absolute inset-0">
                  {(fast ? HIGHSPEED_BUBBLES : EFFORT_BUBBLES).map((b, i) => (
                    <div
                      key={i}
                      className="composer-thought-bubble absolute inset-x-0"
                      style={{ top: b.top, animationDelay: b.delay + 's', animationDuration: b.duration + 's' }}
                    >
                      <i className="block rounded-full bg-white" style={{ width: b.size, height: b.size }} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="mp-stops">
            {levels.map((v, i) => (
              <i
                className="composer-thought-slider-stop"
                data-filled={filled && i <= index}
                data-hovered={hover === i}
                key={v}
              />
            ))}
          </div>
          <div
            className="mp-thumb composer-thought-slider-thumb"
            style={{ left: 'calc((100% - 28px) * ' + progress + ')' }}
          />
          <input
            type="range"
            className="composer-thought-range"
            data-testid="composer-thought-slider"
            min={0}
            max={levels.length - 1}
            step={1}
            value={index}
            aria-label={title}
            aria-valuetext={label(value)}
            title={levels.map(label).join(' · ')}
            onPointerDown={(e) => {
              dragging.current = true
              e.currentTarget.setPointerCapture?.(e.pointerId)
            }}
            onPointerLeave={() => setHover(-1)}
            onPointerMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect(),
                step = (r.width - 28) / (levels.length - 1)
              const x = e.clientX - r.left - 14,
                nearest = Math.round(x / step)
              setHover(e.pointerType !== 'touch' && Math.abs(x - step * nearest) <= 10 ? nearest : -1)
            }}
            onPointerUp={(e) => {
              const next = levels[e.currentTarget.valueAsNumber]
              if (dragging.current && next !== current) onSelect(next)
              dragging.current = false
              setPreview(undefined)
            }}
            onPointerCancel={() => {
              dragging.current = false
              setPreview(undefined)
            }}
            onChange={(e) => {
              const next = levels[e.target.valueAsNumber]
              if (dragging.current) setPreview(next)
              else onSelect(next)
            }}
          />
        </div>
      )}
    </div>
  )
}
