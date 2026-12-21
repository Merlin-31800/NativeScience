import type { MessageUsage } from '@shared/types'

/** 单条消息消耗的紧凑数字（1.2k / 3.4M）。 */
export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`
  return String(value)
}

/** 消息底部一行：输入/输出 token + 缓存命中率（有缓存数据时）。 */
export function formatUsageLabel(usage: MessageUsage): string {
  const parts = [`输入 ${formatTokenCount(usage.input)}`, `输出 ${formatTokenCount(usage.output)}`]
  if (usage.cacheRead > 0 && usage.input > 0) {
    parts.push(`缓存 ${Math.round((usage.cacheRead / usage.input) * 100)}%`)
  }
  return parts.join(' · ')
}

/** 悬浮提示：完整数值 + 模型请求次数。 */
export function formatUsageTitle(usage: MessageUsage): string {
  return [
    `输入 ${usage.input} tokens`,
    `输出 ${usage.output} tokens`,
    `缓存读 ${usage.cacheRead} / 写 ${usage.cacheWrite} tokens`,
    `${usage.requests} 次模型调用`
  ].join(' · ')
}
