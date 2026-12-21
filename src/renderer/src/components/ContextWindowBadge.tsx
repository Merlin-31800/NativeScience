import React from 'react'
import type { ModelItem } from '@shared/types'
import {
  contextWindowTier,
  effectiveContextWindow,
  formatContextWindow,
  type ContextWindowTier
} from '@shared/models'

const TIER_CLASS: Record<ContextWindowTier, string> = {
  small: 'border-neutral-300 text-neutral-500 dark:border-neutral-600 dark:text-neutral-400',
  medium: 'border-blue-300 text-blue-600 dark:border-blue-500/50 dark:text-blue-400',
  large: 'border-violet-300 text-violet-600 dark:border-violet-500/50 dark:text-violet-400'
}
const UNKNOWN_CLASS =
  'border-dashed border-neutral-300 text-neutral-400 dark:border-neutral-700 dark:text-neutral-500'

export interface ContextWindowBadgeProps {
  model?: Pick<ModelItem, 'contextWindowTokens' | 'tags'>
  size?: number
  className?: string
}

/**
 * 模型上下文窗口的圆形指示器：圆环内嵌窗口值（1M / 200K / 128K），
 * 颜色按档位（小=灰 / 中=蓝 / 大=紫）；未标注窗口时用虚线环 + 默认值提示。
 */
export const ContextWindowBadge: React.FC<ContextWindowBadgeProps> = ({ model, size = 20, className = '' }) => {
  const { tokens, known } = effectiveContextWindow(model)
  const label = formatContextWindow(tokens)
  const tier = contextWindowTier(tokens)
  const title = known
    ? `上下文窗口 ${tokens.toLocaleString()} tokens (${label})`
    : `未标注窗口，按默认 ${label} 压缩`

  return (
    <span
      role="img"
      aria-label={known ? `上下文窗口 ${label}` : `上下文窗口未知，默认 ${label}`}
      title={title}
      data-testid="context-window-badge"
      data-window={tokens}
      data-known={known ? 'true' : 'false'}
      data-tier={known ? tier : 'unknown'}
      className={`inline-flex items-center justify-center rounded-full border font-mono leading-none shrink-0 ${
        known ? TIER_CLASS[tier] : UNKNOWN_CLASS
      } ${className}`}
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.4)) }}
    >
      {label}
    </span>
  )
}
