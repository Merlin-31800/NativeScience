import React, { useState, useRef, useEffect, useCallback } from 'react'
import { ChevronUp, Settings } from 'lucide-react'
import { ModelProvider, ModelItem, ReasoningEffort, ContextUsage } from '@shared/types'
import { useI18n } from '../i18n'
import { findActiveModelAndProvider, getModelDef, isContextWindowTag } from '@shared/models'
import { selectAvailableModelGroups, type AvailabilityReport } from '@shared/modelAvailability'
import { ContextWindowBadge } from './ContextWindowBadge'
import { ContextUsagePopover } from './ContextUsagePopover'

interface ModelSelectorProps {
  currentModelId: string
  currentProviderId?: string
  onModelChange: (modelId: string, providerId?: string) => void
  dropDirection?: 'up' | 'down'
  className?: string
  onOpenSettings?: () => void
  providers?: ModelProvider[]
  /** 当前会话 id（上下文容量弹层回退拉取用）。 */
  sessionId?: string
  /** 随事件流实时下发的上下文用量快照。 */
  contextUsage?: ContextUsage | null
  /** 思考强度快切:提供 onReasoningEffortChange 或 onEffortSelect 时在下拉内渲染分段 */
  reasoningEffort?: ReasoningEffort | string
  onReasoningEffortChange?: (effort?: ReasoningEffort) => void
  /**
   * 可选：覆盖内置四档（follow/low/medium/high）的强度选项与回调，供 Cats 等外部目录
   * 按模型 supported_efforts 动态裁剪并支持 'max' 档位；优先于 onReasoningEffortChange。
   */
  effortOptions?: Array<{ value?: ReasoningEffort | string; label: string }>
  onEffortSelect?: (effort?: ReasoningEffort | string) => void
  /**
   * 为 true 时 providers 完全由调用方托管：不回退读取全局供应商配置、不触发全局可用性探测、
   * 选择时不调用全局 switchModel（Cats Workbench 等嵌入配置场景）。
   */
  externalCatalog?: boolean
}

export const ModelSelector: React.FC<ModelSelectorProps> = ({
  currentModelId,
  currentProviderId,
  onModelChange,
  dropDirection = 'up',
  className = '',
  onOpenSettings,
  providers: propProviders,
  sessionId,
  contextUsage,
  reasoningEffort,
  onReasoningEffortChange,
  effortOptions: propEffortOptions,
  onEffortSelect,
  externalCatalog = false
}) => {
  const { t } = useI18n()
  const [isOpen, setIsOpen] = useState(false)
  const [loadedProviders, setLoadedProviders] = useState<ModelProvider[]>(propProviders || [])
  const [availability, setAvailability] = useState<AvailabilityReport | undefined>(undefined)
  const [probing, setProbing] = useState(false)
  const [probeFailed, setProbeFailed] = useState(false)
  const [probeError, setProbeError] = useState<string | null>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)

  // Fetch real providers if not provided via props
  const fetchProviders = useCallback(async () => {
    try {
      const cfg = await window.electronAPI?.getProviderConfig?.()
      if (cfg?.providers && cfg.providers.length > 0) {
        setLoadedProviders(cfg.providers)
      }
    } catch (e) {
      console.error('Failed to fetch providers for ModelSelector:', e)
    }
  }, [])

  // 模型可用性校验:下拉只展示「确证可调用」的模型(列表命中或真实 ping 成功)。
  // 无该能力(如远端/网页端)时保持 undefined,视图退化为乐观渲染(绝不因此隐藏用户模型)。
  const fetchAvailability = useCallback(async (force = false) => {
    const probe = window.electronAPI?.getProviderAvailability
    if (!probe) return
    setProbing(true)
    try {
      setAvailability(await probe(force ? { force: true } : undefined))
      setProbeFailed(false)
      setProbeError(null)
    } catch (e) {
      // 校验失败 ≠ 模型都是假的:保持上一次结果(可能为空),并如实告知,不假装已校验
      console.error('Failed to probe model availability:', e)
      setProbeFailed(true)
      // 常见于「主进程/宿主是旧代码,未注册该校验能力」——把原始错误留在悬浮提示里便于定位
      setProbeError((e as Error)?.message || String(e))
    } finally {
      setProbing(false)
    }
  }, [])

  useEffect(() => {
    if (externalCatalog) {
      setLoadedProviders(propProviders ?? [])
    } else if (propProviders && propProviders.length > 0) {
      setLoadedProviders(propProviders)
    } else {
      fetchProviders()
    }
  }, [externalCatalog, propProviders, fetchProviders])

  // 挂载即预校验(宿主侧 10 分钟缓存,不会重复打网络):把「未校验」窗口压到用户打开下拉之前
  useEffect(() => {
    if (!externalCatalog) fetchAvailability()
  }, [externalCatalog, fetchAvailability])

  // Re-fetch when opened to ensure fresh list（外部目录由调用方实时托管，不覆盖也不探测）
  useEffect(() => {
    if (isOpen && !externalCatalog) {
      fetchProviders()
      fetchAvailability()
    }
  }, [isOpen, externalCatalog, fetchProviders, fetchAvailability])

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [])

  const handleSelect = async (modelId: string, providerId: string) => {
    setIsOpen(false)
    if (!externalCatalog) {
      await window.electronAPI?.switchModel?.(modelId, providerId)
    }
    onModelChange(modelId, providerId)
  }

  // Find active model info
  const activePair = findActiveModelAndProvider(loadedProviders, currentModelId, currentProviderId)
  const legacyModel = getModelDef(currentModelId)
  const modelDisplayName = activePair?.model.name || legacyModel?.name || currentModelId || 'Select Model'
  const hasEffortControl = Boolean(onReasoningEffortChange || onEffortSelect)
  const effortOptions: Array<{ value?: ReasoningEffort | string; label: string }> = propEffortOptions ?? [
    { value: undefined, label: t.effortFollow },
    { value: 'low', label: t.effortFast },
    { value: 'medium', label: t.effortStandard },
    { value: 'high', label: t.effortDeep }
  ]
  const effortLabel = effortOptions.find((o) => (o.value ?? undefined) === (reasoningEffort ?? undefined))?.label

  // 只展示确证可调用的模型:无 key / 凭据被拒 / 不可达的供应商整组不出现,
  // 被供应商明确拒绝的模型名(如 deepseek-v4.1-flash → HTTP 400)单独不出现。
  // 不做「已隐藏 N 个」之类汇总提示(对齐 ZCode:列表只呈现可用项)。
  const enabledGroups = selectAvailableModelGroups(loadedProviders, availability, {
    modelId: currentModelId,
    providerId: currentProviderId
  })

  return (
    <div className={`relative inline-block text-left ${className}`} ref={dropdownRef}>
      <div className="flex items-center gap-1.5">
        <ContextUsagePopover
          model={activePair?.model}
          sessionId={sessionId}
          liveUsage={contextUsage}
          dropDirection={dropDirection}
          size={18}
        />
        <button
          type="button"
          data-testid="model-selector-trigger"
          onClick={() => setIsOpen(!isOpen)}
          className="flex items-center gap-1.5 px-2.5 py-1 text-[13px] font-[430] text-[var(--nn-ink)] rounded-md hover:bg-[var(--nn-surface-2)] transition-colors select-none"
        >
          <span className="truncate max-w-[150px]">{modelDisplayName}</span>
          {hasEffortControl && effortLabel && (
            <span className="text-[11px] font-medium text-[var(--nn-ink-muted)]">{effortLabel}</span>
          )}
          <ChevronUp
            className={`w-3.5 h-3.5 text-neutral-400 transition-transform shrink-0 ${
              isOpen ? (dropDirection === 'up' ? 'rotate-180' : 'rotate-180') : ''
            }`}
          />
        </button>
      </div>

      {isOpen && (
        <div
          data-testid="model-selector-menu"
          className={`absolute left-0 ${
            dropDirection === 'up' ? 'bottom-full mb-2' : 'top-full mt-2'
          } w-80 rounded-xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-md border border-neutral-200/90 dark:border-neutral-800 shadow-ambient-lg ring-1 ring-black/5 dark:ring-white/5 focus:outline-none z-50 max-h-[60vh] overflow-y-auto`}
        >
          <div className="p-1.5">
            {probing && (
              <div className="px-2.5 py-1 mb-1 text-[11px] text-neutral-400 dark:text-neutral-500 flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-neutral-300 dark:bg-neutral-600" />
                <span>正在校验模型可用性（会对各供应商发一次最小请求）…</span>
              </div>
            )}
            {!probing && probeFailed && (
              <div
                className="px-2.5 py-1 mb-1 text-[11px] text-amber-600 dark:text-amber-500"
                title={probeError || undefined}
              >
                可用性校验失败，未校验的模型按可用显示
              </div>
            )}
            {enabledGroups.length === 0 ? (
              <div className="p-4 text-center text-xs text-neutral-500 dark:text-neutral-400">
                <p>未发现可用的模型</p>
                {onOpenSettings && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsOpen(false)
                      onOpenSettings()
                    }}
                    className="mt-2 text-blue-600 dark:text-blue-400 hover:underline font-medium"
                  >
                    前往设置配置供应商
                  </button>
                )}
              </div>
            ) : (
              enabledGroups.map(({ provider, models }) => (
                <div key={provider.id} data-testid={`model-selector-provider-${provider.id}`} className="mb-2 last:mb-0">
                  <div className="px-2.5 py-1 text-[11px] font-semibold text-neutral-400 dark:text-neutral-500 uppercase tracking-wider flex items-center justify-between">
                    <span>{provider.name}</span>
                    <span className="text-[10px] lowercase font-normal text-neutral-400 dark:text-neutral-500">
                      {provider.apiFormat.replace('_', ' ')}
                    </span>
                  </div>
                  {models.map((model: ModelItem) => {
                    const isSelected =
                      currentModelId === model.id &&
                      (!currentProviderId || currentProviderId === provider.id)
                    const isThinking = model.tags?.some((t) =>
                      ['thinking', '思考', 'r1', 'reasoning'].includes(t.toLowerCase())
                    )
                    // 窗口 tag（1M/128K/8K…）由圆圈表示，不再重复出现在 chips
                    const displayTags = (model.tags ?? []).filter((t) => !isContextWindowTag(t))

                    return (
                      <button
                        key={model.id}
                        type="button"
                        data-testid={`model-selector-model-${provider.id}::${model.id}`}
                        onClick={() => handleSelect(model.id, provider.id)}
                        className={`w-full text-left px-2.5 py-1.5 rounded-lg text-[13px] flex items-center justify-between transition-colors ${
                          isSelected
                            ? 'text-blue-600 dark:text-blue-400 bg-blue-50/80 dark:bg-blue-500/10 font-medium'
                            : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100/80 dark:hover:bg-neutral-800/80'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 truncate">
                          <span className="truncate">{model.name || model.id}</span>
                          <ContextWindowBadge model={model} size={18} />
                          {isThinking && (
                            <span title="Reasoning / Thinking model" className="text-[11px]">
                              💭
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] shrink-0">
                          {displayTags.length > 0 && (
                            <div className="flex items-center gap-1">
                              {displayTags.map((t) => (
                                <span
                                  key={t}
                                  className="px-1 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-500 dark:text-neutral-400 font-mono text-[10px]"
                                >
                                  {t}
                                </span>
                              ))}
                            </div>
                          )}
                          {isSelected && <span className="text-blue-600 dark:text-blue-400 font-bold ml-0.5">✓</span>}
                        </div>
                      </button>
                    )
                  })}
                </div>
              ))
            )}

            {/* 思考强度快切(全局配置,聊天与定时任务共用语义; undefined=不发送 reasoning_effort) */}
            {hasEffortControl && (
              <div className="mt-1 pt-1.5 border-t border-neutral-100 dark:border-neutral-800 px-1.5 py-1">
                <div className="pb-1.5 text-[11px] font-semibold text-neutral-400 dark:text-neutral-500 uppercase tracking-wider" title={t.effortHint}>
                  {t.automationEffort}
                </div>
                <div className="flex gap-1">
                  {effortOptions.map(({ value, label }) => {
                    const isActive = (reasoningEffort ?? undefined) === (value ?? undefined)
                    return (
                      <button
                        key={String(value)}
                        type="button"
                        data-testid={`model-selector-effort-${value ?? 'follow'}`}
                        aria-selected={isActive}
                        onClick={() => {
                          if (onEffortSelect) onEffortSelect(value)
                          else onReasoningEffortChange?.(value as ReasoningEffort | undefined)
                        }}
                        className={`flex-1 px-2 py-1 rounded-lg text-xs font-medium transition-colors ${
                          isActive
                            ? 'bg-[#151515] text-white dark:bg-white dark:text-[#151515]'
                            : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-neutral-700'
                        }`}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Quick config shortcut */}
            {onOpenSettings && (
              <div className="mt-1 pt-1.5 border-t border-neutral-100 dark:border-neutral-800">
                <button
                  type="button"
                  onClick={() => {
                    setIsOpen(false)
                    onOpenSettings()
                  }}
                  className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[13px] text-[var(--nn-ink-muted)] hover:text-[var(--nn-ink)] hover:bg-[var(--nn-surface-2)] rounded-lg transition-colors"
                >
                  <Settings className="w-3.5 h-3.5" />
                  <span>管理自定义模型供应商...</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
