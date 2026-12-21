import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { ContextUsage, ContextUsageSource, ModelItem } from '@shared/types'
import { formatContextWindow, effectiveContextWindow } from '@shared/models'
import { ContextUsageRing } from './ContextUsageRing'

const SOURCE_LABEL: Record<ContextUsageSource, string> = {
  messages: '消息',
  system_prompt: '系统提示词',
  meta_user_context: '其他',
  skills: '技能',
  tool_prompt: '工具提示词',
  system_tool_schemas: '系统工具',
  mcp_tool_schemas: 'MCP 工具'
}

/** 分来源配色（固定，与顺序无关）。 */
const SOURCE_COLOR: Record<ContextUsageSource, string> = {
  messages: '#3b82f6',
  system_prompt: '#64748b',
  meta_user_context: '#f59e0b',
  skills: '#10b981',
  tool_prompt: '#14b8a6',
  system_tool_schemas: '#8b5cf6',
  mcp_tool_schemas: '#ec4899'
}

const compactNumber = (value: number): string =>
  new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value)

const percent = (ratio: number): string =>
  new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(Math.max(0, ratio))

export interface ContextUsagePopoverProps {
  model?: Pick<ModelItem, 'contextWindowTokens' | 'tags'>
  sessionId?: string
  /** 随事件流实时下发的用量快照（优先于 IPC 拉取；对齐 ZCode 会话状态下发）。 */
  liveUsage?: ContextUsage | null
  dropDirection?: 'up' | 'down'
  size?: number
}

/**
 * 模型旁的上下文容量弹层（对齐 ZCode `chat.contextUsage`）：
 * 用量环为入口 → 标题 + 已用/窗口(百分比) + 分段进度条 + 分来源占比 + 平均缓存命中率。
 */
export const ContextUsagePopover: React.FC<ContextUsagePopoverProps> = ({
  model,
  sessionId,
  liveUsage,
  dropDirection = 'up',
  size = 18
}) => {
  const [open, setOpen] = useState(false)
  const [fetched, setFetched] = useState<ContextUsage | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  // 事件流快照优先；未收到时回退到按会话拉取
  const usage = liveUsage ?? fetched

  const load = useCallback(async () => {
    if (!sessionId || !window.electronAPI?.contextUsage) {
      setFetched(null)
      setLoaded(true)
      return
    }
    try {
      setFetched((await window.electronAPI.contextUsage(sessionId)) ?? null)
      setFailed(false)
    } catch {
      setFailed(true)
    } finally {
      setLoaded(true)
    }
  }, [sessionId])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  // 触发器的用量环需要静息态数据（不只在打开弹层时）；已有事件流快照则不必拉取
  useEffect(() => {
    if (liveUsage === undefined) void load()
  }, [liveUsage, load])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [open])

  const totalChars = usage ? usage.breakdown.reduce((sum, segment) => sum + segment.chars, 0) : 0
  const usedRatio = usage && usage.size > 0 ? Math.min(1, usage.used / usage.size) : 0
  const windowLabel = formatContextWindow(effectiveContextWindow(model).tokens)
  // 触发器配色：无数据中性灰；有数据按占用压力（<70% 蓝 / ≥70% 琥珀 / ≥90% 玫红）
  const ringClass = !usage
    ? 'text-neutral-400 dark:text-neutral-500'
    : usedRatio >= 0.9
      ? 'text-rose-500'
      : usedRatio >= 0.7
        ? 'text-amber-500'
        : 'text-blue-500'
  const ringTitle = usage
    ? `上下文窗口 ${windowLabel} · 已用 ${percent(usedRatio)}（${compactNumber(usage.used)}/${compactNumber(usage.size)} tokens）`
    : `上下文窗口 ${windowLabel} · 暂无用量数据`

  return (
    <div className="relative inline-flex" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label="上下文容量"
        aria-expanded={open}
        data-testid="context-usage-trigger"
        className="rounded-full p-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
      >
        <ContextUsageRing
          ratio={usage ? usedRatio : null}
          size={size}
          title={ringTitle}
          ariaLabel={usage ? `上下文已用 ${percent(usedRatio)}` : `上下文窗口 ${windowLabel}`}
          testId="context-usage-ring"
          className={ringClass}
        />
      </button>

      {open && (
        <div
          data-testid="context-usage-popover"
          className={`absolute left-0 w-80 rounded-xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-md border border-neutral-200/90 dark:border-neutral-800 shadow-ambient-lg ring-1 ring-black/5 dark:ring-white/5 z-50 p-3 space-y-3 ${
            dropDirection === 'up' ? 'bottom-full mb-2' : 'top-full mt-2'
          }`}
        >
          <div className="flex items-center gap-3">
            <span className="shrink-0 text-[13px] font-medium text-[var(--nn-ink)]">上下文容量</span>
            <span
              data-testid="context-usage-ratio"
              className="ml-auto shrink-0 text-right font-mono text-[11px] text-neutral-500 dark:text-neutral-400"
            >
              {usage ? `${compactNumber(usage.used)}/${compactNumber(usage.size)} (${percent(usedRatio)})` : loaded ? '暂无数据' : '…'}
            </span>
          </div>

          {!usage && loaded && !failed && (
            <div data-testid="context-usage-empty" className="text-[11px] text-neutral-500 dark:text-neutral-400">
              本会话尚无请求，发送一条消息后再看。
            </div>
          )}

          <div
            data-testid="context-usage-bar"
            data-used-ratio={usedRatio.toFixed(4)}
            className="h-2 w-full overflow-hidden rounded-full bg-neutral-200/70 dark:bg-neutral-800"
          >
            <div className="flex h-full" style={{ width: `${usedRatio * 100}%` }}>
              {usage?.breakdown.map((segment) => (
                <div
                  key={segment.source}
                  data-testid={`context-usage-seg-${segment.source}`}
                  style={{
                    width: totalChars > 0 ? `${(segment.chars / totalChars) * 100}%` : '0%',
                    backgroundColor: SOURCE_COLOR[segment.source]
                  }}
                />
              ))}
            </div>
          </div>

          {usage && usage.breakdown.length > 0 && (
            <div className="space-y-1.5" aria-label="上下文来源">
              {usage.breakdown.map((segment) => (
                <div key={segment.source} className="flex min-w-0 items-center gap-2 text-[12px]">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-sm border border-black/10 dark:border-white/10"
                    style={{ backgroundColor: SOURCE_COLOR[segment.source] }}
                  />
                  <span className="min-w-0 truncate text-neutral-500 dark:text-neutral-400">
                    {SOURCE_LABEL[segment.source]}
                  </span>
                  <span
                    data-testid={`context-usage-pct-${segment.source}`}
                    className="ml-auto shrink-0 text-right font-mono tabular-nums text-[var(--nn-ink)]"
                  >
                    {percent(totalChars > 0 ? segment.chars / totalChars : 0)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {usage?.cache && usage.cache.hitRate !== null && (
            <div
              data-testid="context-usage-cache"
              className={`flex items-center justify-between gap-3 text-[12px] ${
                usage.breakdown.length > 0 ? 'border-t border-neutral-200/80 dark:border-neutral-800 pt-3' : ''
              }`}
            >
              <span className="text-neutral-500 dark:text-neutral-400">平均缓存命中率</span>
              <span className="font-mono text-[var(--nn-ink)]" data-testid="context-usage-cache-rate">
                {percent(usage.cache.hitRate)}
              </span>
            </div>
          )}

          {failed && (
            <div className="text-[11px] text-amber-600 dark:text-amber-400">无法读取上下文用量</div>
          )}
        </div>
      )}
    </div>
  )
}
