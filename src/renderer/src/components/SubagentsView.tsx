import React, { useEffect } from 'react'
import { Bot, ArrowLeft, Loader2, CircleCheck, CircleX, CirclePause, RefreshCw } from 'lucide-react'
import { useDesktopText } from '../i18n/desktop'
import { useSubagentsStore, startSubagentsPolling, openSubagentPane } from '../stores/subagentsStore'
import { useSessionMetaStore } from '../workspace/session-meta'
import type { SubagentUiEntry } from '@shared/types'

/**
 * R9 子代理主视图(侧栏「子代理」入口):跨会话聚合全部子代理,点击在
 * 多 pane 布局中打开详情 tab(SubagentPane)。轮询驱动,挂载期间 2s 刷新。
 */

function statusChip(agent: SubagentUiEntry, t: ReturnType<typeof useDesktopText>) {
  switch (agent.status) {
    case 'running':
    case 'pending':
      return { label: agent.pending_approval_count ? t('Waiting for approval') : agent.status === 'pending' ? t('Pending') : t('Running'), className: 'bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300', icon: Loader2 }
    case 'completed':
      return { label: t('Completed'), className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300', icon: CircleCheck }
    case 'errored':
      return { label: t('Failed'), className: 'bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300', icon: CircleX }
    default:
      return { label: t('Interrupted'), className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300', icon: CirclePause }
  }
}

export const SubagentsView: React.FC<{ onBackToChat: () => void }> = ({ onBackToChat }) => {
  const agents = useSubagentsStore((s) => s.agents)
  const load = useSubagentsStore((s) => s.load)
  const loading = useSubagentsStore(s => s.loading)
  const loadFailed = useSubagentsStore(s => s.loadFailed)
  const t = useDesktopText()
  const titles = useSessionMetaStore((s) => s.titles)

  useEffect(() => startSubagentsPolling(2000), [load])

  const live = agents.filter((a) => a.status === 'running' || a.status === 'pending')
  const settled = agents.filter((a) => a.status !== 'running' && a.status !== 'pending')

  const renderRow = (agent: SubagentUiEntry) => {
    const chip = statusChip(agent, t)
    const ChipIcon = chip.icon
    const sessionTitle = titles[agent.session_id]
    return (
      <button
        key={JSON.stringify([agent.session_id, agent.agent_id])}
        type="button"
        onClick={() => {
          openSubagentPane(agent.session_id, agent.agent_id)
          onBackToChat()
        }}
        className="w-full text-left px-3 py-2.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 hover:border-[#d97757]/60 hover:shadow-sm transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <Bot className="w-4 h-4 shrink-0 text-[#565553]" />
          <span className="text-sm font-medium truncate">
            {agent.task_name || agent.agent_type}
          </span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 shrink-0">
            {agent.agent_type}
          </span>
          <span className={`ml-auto text-[11px] px-1.5 py-0.5 rounded flex items-center gap-1 shrink-0 ${chip.className}`}>
            <ChipIcon className={`w-3 h-3 ${agent.status === 'running' || agent.status === 'pending' ? 'animate-spin' : ''}`} />
            {chip.label}
          </span>
        </div>
        <div className="mt-1 flex items-center gap-2 text-[11px] text-neutral-500 dark:text-neutral-400">
          <span className="shrink-0">{agent.source === 'transcript' ? t('Read-only history') : t('Host agent')}</span>
          <span className="truncate" title={agent.session_id}>
            {t('Session')} {sessionTitle ? sessionTitle.slice(0, 18) : agent.session_id.slice(0, 10)}
          </span>
          {agent.agent_path && <span className="truncate" title={agent.agent_path}>{agent.agent_path}</span>}
          {agent.model && <span className="truncate">{[agent.provider_id, agent.model].filter(Boolean).join(' / ')}</span>}
          <span className="font-mono">{agent.agent_id.slice(0, 8)}</span>
          {agent.finished_at && <span>{new Date(agent.finished_at).toLocaleTimeString()}</span>}
          {agent.current_activity && (
            <span className="ml-auto truncate text-sky-600 dark:text-sky-400" title={`${agent.current_activity.tool_name} ${agent.current_activity.summary}`}>
              {agent.current_activity.tool_name} {agent.current_activity.summary}
            </span>
          )}
        </div>
      </button>
    )
  }

  return (
    <div className="h-full flex flex-col bg-white dark:bg-[#11100d] text-[#0b0b0b] dark:text-[#f4f4f5]">
      <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onBackToChat}
          className="non-draggable p-1.5 rounded-lg hover:bg-neutral-200/60 dark:hover:bg-neutral-800 cursor-pointer"
          title={t('Back')}
        >
          <ArrowLeft className="w-4 h-4" />
        </button>
        <h2 className="text-sm font-semibold">{t('Subagents')}</h2>
        <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
          {t('Total')} {agents.length} · {t('Running')} {live.length}
        </span>
        <button type="button" title={t('Reload')} aria-label={t('Reload')} disabled={loading}
          className="non-draggable ml-auto p-1.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800" onClick={() => void load()}>
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {loadFailed && <p role="alert" className="text-sm text-rose-600">{t('Could not refresh subagents.')}</p>}
        {agents.length === 0 && !loadFailed && (
          <div className="text-sm text-neutral-500 dark:text-neutral-400 py-12 text-center leading-relaxed">
            {loading ? t('Loading…') : t('No subagents yet.')}
            <br />
            {!loading && t('Open a task to view its progress and conversation.')}
          </div>
        )}
        {live.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-xs font-medium text-neutral-500 dark:text-neutral-400 uppercase tracking-wide">{t('Running')}</h3>
            {live.map(renderRow)}
          </section>
        )}
        {settled.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-xs font-medium text-neutral-500 dark:text-neutral-400 uppercase tracking-wide">{t('Finished')}</h3>
            {settled.map(renderRow)}
          </section>
        )}
      </div>
    </div>
  )
}
