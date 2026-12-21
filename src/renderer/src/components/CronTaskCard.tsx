import { useMemo } from 'react'
import { Clock, ArrowRight } from 'lucide-react'
import { useI18n } from '../i18n'
import { describeCronRule, getNextCronOccurrence, formatNextRunCodexStyle } from '../utils/cronHelper'
import type { ToolResultPayload } from '@shared/types'

/**
 * CronCreate 成功后的结构化任务卡（Batch 6，1:1 ZCode）：
 * 标题 + cron 代码 + 人话频率 + 下次运行 + 「去定时任务」跳转。
 * 失败/等待审批不进这里（ChatTimeline 分发时已过滤，走通用 ActionStepRow）。
 */

const CRON_ID_RE = /cron_[0-9a-z_]+/

export function CronTaskCard({
  args,
  result
}: {
  args: Record<string, unknown>
  result: ToolResultPayload
}) {
  const { lang, t } = useI18n()
  // CronCreate may accept delayMinutes instead of schedule; the host converts
  // it to a pinned schedule and returns the effective value in the tool result.
  // Render from that durable result so the card and registry share semantics.
  const resultSchedule = /(?:^|\n)Schedule:\s*([^\n]+)/.exec(result.output ?? '')?.[1]?.trim()
  const schedule = String(args.schedule ?? resultSchedule ?? '')
  const title = String(args.title ?? '') || undefined
  const outputDir = args.outputDir ? String(args.outputDir) : undefined
  // 实际生效值以工具结果为准（execute 内 allowBasisGate 可能将 allow 降级为 readonly）
  const effectiveWriteAccess = /Write access: (allow|readonly)/.exec(result.output ?? '')?.[1]
  const writeAccess = (effectiveWriteAccess ?? (args.writeAccess === 'allow' ? 'allow' : 'readonly')) as 'allow' | 'readonly'
  const cronId = useMemo(() => CRON_ID_RE.exec(result.output ?? '')?.[0] ?? null, [result.output])
  const next = useMemo(() => getNextCronOccurrence(schedule), [schedule])
  const delayMinutes = Number(args.delayMinutes)
  const once = args.maxRuns === 1 || /Runs:\s+Runs ONCE/.test(result.output ?? '')
  const maxRuns = Number(args.maxRuns)
  const runsLabel = once
    ? Number.isFinite(delayMinutes) && delayMinutes > 0
      ? `仅执行 1 次（${delayMinutes} 分钟后），完成后自动停用`
      : '仅执行 1 次，完成后自动停用'
    : Number.isFinite(maxRuns) && maxRuns > 0
      ? `最多执行 ${maxRuns} 次，完成后自动停用`
      : null

  const goScheduled = () => {
    if (!cronId) return
    window.dispatchEvent(new CustomEvent('nexus-cron-navigate', { detail: { cronId } }))
  }

  return (
    <div
      data-testid="cron-task-card"
      className="my-1 rounded-xl border border-[#e5dfd5] dark:border-neutral-700 bg-[#fbfaf8] dark:bg-neutral-900/60 px-3.5 py-3 text-xs space-y-1.5"
    >
      <div className="flex items-center gap-1.5 font-medium text-neutral-800 dark:text-neutral-100">
        <Clock className="w-3.5 h-3.5 text-[#d97757]" />
        <span className="truncate">{title || t.automationNlSummaryTitle || '解析结果确认'}</span>
      </div>
      <div className="flex items-center gap-1.5 text-neutral-600 dark:text-neutral-300">
        <span>{describeCronRule(schedule, lang)}</span>
      </div>
      {runsLabel && (
        <div data-testid="cron-task-runs" className="text-neutral-600 dark:text-neutral-300">
          {runsLabel}
        </div>
      )}
      <div className="text-neutral-500 dark:text-neutral-400">
        {t.automationNextRun || '下次运行'}: {formatNextRunCodexStyle(next, lang)}
      </div>
      {outputDir && (
        <div className="text-neutral-500 dark:text-neutral-400 truncate" title={outputDir}>
          {t.automationNlOutputLabel || '输出位置'}: <span className="font-mono">{outputDir}</span>
        </div>
      )}
      <div className="text-neutral-500 dark:text-neutral-400">
        {t.automationNlPermLabel || '执行权限'}:{' '}
        {writeAccess === 'allow'
          ? t.automationCapAllow || '允许修改'
          : t.automationCapReadonly || '只读'}
      </div>
      {cronId && (
        <button
          type="button"
          data-testid="cron-task-goto"
          onClick={goScheduled}
          className="mt-0.5 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#e5dfd5] dark:border-neutral-700 text-[11px] font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <Clock className="w-3 h-3" />
          <span>{t.automationGoToScheduled || '去定时任务'}</span>
          <ArrowRight className="w-3 h-3" />
        </button>
      )}
    </div>
  )
}
