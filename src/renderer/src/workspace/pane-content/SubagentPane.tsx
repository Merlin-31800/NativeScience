import React, { useEffect, useRef, useState } from 'react'
import { Bot, Loader2, CircleCheck, CircleX, CirclePause, RefreshCw } from 'lucide-react'
import type { SubagentAction, SubagentUiDetail } from '@shared/types'
import type { TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'
import { useDesktopText } from '../../i18n/desktop'
import { openSubagentPane, useSubagentsStore } from '../../stores/subagentsStore'

type SubagentTarget = Extract<TabTarget, { kind: 'subagent' }>

const STATUS_META = {
  pending: { label: 'Pending', className: 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300', icon: Loader2 },
  running: { label: 'Running', className: 'bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300', icon: Loader2 },
  completed: { label: 'Completed', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300', icon: CircleCheck },
  errored: { label: 'Failed', className: 'bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300', icon: CircleX },
  interrupted: { label: 'Interrupted', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300', icon: CirclePause },
} as const

const ROLE_LABEL = { system: 'System', user: 'User', assistant: 'Assistant', tool: 'Tool' } as const
const isRunning = (detail?: SubagentUiDetail | null) => detail?.status === 'running' || detail?.status === 'pending'

/** A different tab target must never inherit a draft, approval, or in-flight response. */
export const SubagentPane: React.FC<TabContentProps<SubagentTarget>> = props =>
  <TaskDetail key={JSON.stringify([props.target.sessionId, props.target.agentId])} {...props} />

const TaskDetail: React.FC<TabContentProps<SubagentTarget>> = ({ target, active }) => {
  const { sessionId, agentId } = target
  const t = useDesktopText()
  const [detail, setDetail] = useState<SubagentUiDetail | null>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [actionFailed, setActionFailed] = useState(false)
  const [draft, setDraft] = useState('')
  const sending = useRef(false)
  const refresh = () => setRevision(value => value + 1)

  useEffect(() => {
    if (!active || busy) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const data = await window.electronAPI?.subagentDetail?.(sessionId, agentId)
        if (cancelled) return
        if (data === undefined || (data && (data.agent_id !== agentId || (data.session_id && data.session_id !== sessionId)))) {
          throw new Error('Unexpected subagent response')
        }
        setDetail(data)
        setFailed(false)
        // A completed host child may be restarted by the parent. Disk-only
        // history is immutable and can be refreshed manually.
        if (isRunning(data) || data?.source === 'host') {
          timer = setTimeout(poll, isRunning(data) ? 1500 : 6000)
        }
      } catch {
        if (cancelled) return
        setFailed(true)
        timer = setTimeout(poll, 4000)
      }
    }
    void poll()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [sessionId, agentId, active, revision, busy])

  const control = window.electronAPI?.subagentControl
  const interactive = detail?.source === 'host' && detail.read_only === false &&
    detail.session_id === sessionId && detail.host_epoch && detail.run_id && !!control
  const act = async (action: SubagentAction) => {
    if (!interactive || !control || !detail?.host_epoch || !detail.run_id || failed || sending.current) return
    sending.current = true
    setBusy(true)
    setActionFailed(false)
    try {
      await control({ ...action, sessionId, agentId, hostEpoch: detail.host_epoch, runId: detail.run_id })
      if (action.action === 'send') setDraft('')
      void useSubagentsStore.getState().load()
    } catch {
      setActionFailed(true)
    } finally {
      sending.current = false
      setBusy(false)
      refresh()
    }
  }
  const status = detail && STATUS_META[detail.status]
  const StatusIcon = status?.icon ?? Bot
  const tools = detail?.active_tools ?? (detail?.current_activity ? [detail.current_activity] : [])
  const disabled = busy || failed

  return (
    <div className="h-full flex flex-col bg-white dark:bg-[#11100d] text-[#0b0b0b] dark:text-[#f4f4f5]">
      <div className="px-4 py-2.5 border-b border-neutral-200 dark:border-neutral-800 flex items-center gap-2 shrink-0">
        <Bot className="w-4 h-4 shrink-0 text-[#565553]" />
        <span className="font-medium text-sm truncate">{detail?.task_name || detail?.agent_type || t('Subagents')}</span>
        {status && <span className={`text-[11px] px-1.5 py-0.5 rounded flex items-center gap-1 shrink-0 ${status.className}`}>
          <StatusIcon className={`w-3 h-3 ${isRunning(detail) ? 'animate-spin' : ''}`} />
          {t(status.label)}
        </span>}
        <button type="button" aria-label={t('Reload')} title={t('Reload')} className="non-draggable ml-auto p-1.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800"
          disabled={busy} onClick={refresh}><RefreshCw className="w-4 h-4" /></button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-2.5">
        {failed && <p role="alert" className="text-xs text-rose-600">{t('Could not refresh this task.')}</p>}
        {actionFailed && <p role="alert" className="text-xs text-rose-600">{t('Could not apply this action. Refresh and try again.')}</p>}
        {detail === null && <p className="text-sm text-neutral-500 py-8 text-center">{t('Task unavailable.')}</p>}
        {detail === undefined && !failed && <div className="flex items-center gap-2 text-sm text-neutral-500 py-8 justify-center">
          <RefreshCw className="w-4 h-4 animate-spin" /> {t('Loading…')}
        </div>}
        {detail && <div className="text-[11px] text-neutral-500 dark:text-neutral-400 space-y-1 break-words">
          <div className="flex flex-wrap gap-x-2">
            <span>{detail.source === 'transcript' ? t('Read-only history') : t('Host agent')}</span>
            {!interactive && detail.source !== 'transcript' && <span>{t('Read only')}</span>}
            <span>{detail.agent_type}</span>
            <span>{[detail.provider_id, detail.model].filter(Boolean).join(' / ')}</span>
          </div>
          <div>{t('Session')} <span title={sessionId}>{sessionId.slice(0, 10)}</span> · {t('Task')} <span title={agentId}>{agentId.slice(0, 8)}</span>
            {detail.run_id && <> · {t('Run')} <span title={detail.run_id}>{detail.run_id.slice(0, 8)}</span></>}
          </div>
          {detail.agent_path && <div className="font-mono">{detail.agent_path}</div>}
          {detail.workspace_root && <div>{t('Workspace')} {detail.workspace_root}</div>}
          {detail.parent_agent_id && <button type="button" className="underline" onClick={() => openSubagentPane(sessionId, detail.parent_agent_id!)}>
            {t('Parent task')} {detail.parent_agent_id.slice(0, 8)}
          </button>}
          {Boolean(detail.queued_messages) && <div>{t('Messages queued for the next model request')} {detail.queued_messages}</div>}
        </div>}
        {detail?.error && <div className="text-xs px-3 py-2 rounded bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 whitespace-pre-wrap">{detail.error}</div>}
        {tools.map((activity, i) => <div key={activity.tool_call_id ?? i} className="flex items-center gap-1.5 text-xs text-sky-600 dark:text-sky-400">
          <Loader2 className="w-3 h-3 shrink-0 animate-spin" />
          <span className="truncate" title={activity.tool_call_id}>{activity.tool_name} {activity.summary}</span>
        </div>)}
        {!!detail?.recent_activity?.length && <details className="text-[11px] text-neutral-500 dark:text-neutral-400">
          <summary className="cursor-pointer">{t('Recent tools')} · {detail.recent_activity.length}</summary>
          {[...detail.recent_activity].reverse().map((a, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <span className="font-mono shrink-0">{new Date(a.at).toLocaleTimeString()}</span>
              <span className="truncate" title={[a.run_id, a.tool_call_id].filter(Boolean).join(' / ')}>
                {a.tool_name} {a.summary} {a.duration_ms !== undefined && <span className="font-mono">({a.duration_ms}ms)</span>}
                {a.is_error && <span className="text-rose-500"> {t('Failed')}</span>}
              </span>
            </div>
          ))}
        </details>}
        {detail && <Timeline messages={detail.messages} />}
        {detail?.final_message && detail.messages.length === 0 && (
          <div className="text-sm px-3 py-2 rounded-lg bg-[#ede8df] dark:bg-neutral-800 whitespace-pre-wrap">{detail.final_message}</div>
        )}
      </div>

      {interactive && detail && <div className="border-t border-neutral-200 dark:border-neutral-800 px-4 py-3 space-y-2 text-xs max-h-[50%] overflow-y-auto">
        {detail.pending_approvals?.map(request => <div key={request.id} className="p-2 space-y-1 rounded-lg bg-amber-50 dark:bg-amber-950/40">
          <p>{t('Waiting for approval')} · {request.toolName}</p>
          <pre className="whitespace-pre-wrap break-words max-h-36 overflow-auto">{JSON.stringify(request.arguments, null, 2)}</pre>
          <div className="flex flex-wrap gap-2">
            <span>{t('Expires at')} {new Date(request.expires_at).toLocaleTimeString()}</span>
            <button type="button" className="underline" disabled={disabled} onClick={() => void act({ action: 'approve', requestId: request.id, approved: false })}>{t('Deny')}</button>
            <button type="button" className="underline" disabled={disabled || Date.now() >= request.expires_at} onClick={() => void act({ action: 'approve', requestId: request.id, approved: true })}>{t('Allow once')}</button>
          </div>
        </div>)}
        <div className="flex items-center gap-2 flex-wrap">
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={!!detail.subscribed} disabled={disabled} onChange={e => void act({ action: 'subscribe', subscribed: e.target.checked })} />
            {t('Notify the parent on completion')}
          </label>
          {isRunning(detail) && <button type="button" className="ml-auto text-rose-600" disabled={disabled} onClick={() => void act({ action: 'interrupt' })}>{t('Stop task')}</button>}
        </div>
        <form className="flex gap-2" onSubmit={event => {
          event.preventDefault()
          if (draft.trim()) void act({ action: 'send', message: draft.trim() })
        }}>
          <input className="flex-1 min-w-0 px-2 py-1.5 border border-neutral-300 dark:border-neutral-700 rounded-lg bg-transparent" maxLength={32000}
            aria-label={t('Follow-up message')} placeholder={t('Follow-up message')} value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} />
          <button type="submit" className="px-2.5 py-1 rounded-lg bg-neutral-800 text-white dark:bg-neutral-100 dark:text-neutral-900 disabled:opacity-40" disabled={disabled || !draft.trim()}>{t('Send follow-up')}</button>
        </form>
      </div>}
    </div>
  )
}

/** Nest an actual tool result under its matching call, once. Do not infer
 * provider-native child agents from free text, tool names or JSON payloads. */
function Timeline({ messages }: Pick<SubagentUiDetail, 'messages'>) {
  const t = useDesktopText()
  const calls = new Map<string, number>()
  const results = new Map<string, string>()
  const nested = new Set<number>()
  messages.forEach((message, index) => {
    for (const call of message.tool_calls ?? []) if (call?.id && call.function?.name) calls.set(call.id, index)
    if (message.role !== 'tool' || !message.tool_call_id) return
    const owner = calls.get(message.tool_call_id)
    if (owner === undefined) return
    results.set(`${owner}/${message.tool_call_id}`, message.content ?? '')
    nested.add(index)
    calls.delete(message.tool_call_id)
  })
  return <>{messages.map((m, i) => {
    if (nested.has(i)) return null
    const role = ROLE_LABEL[m.role as keyof typeof ROLE_LABEL]
    return <div key={i} className="text-sm">
      <div className="text-[10px] uppercase tracking-wide text-neutral-400 mb-0.5">{role ? t(role) : m.role}</div>
      <div className={`px-3 py-2 rounded-lg whitespace-pre-wrap break-words max-w-full ${
        m.role === 'assistant' ? 'bg-[#ede8df] dark:bg-neutral-800' : m.role === 'tool'
          ? 'bg-neutral-100 dark:bg-neutral-900 font-mono text-xs' : 'bg-neutral-50 dark:bg-neutral-900/50'
      }`}>
        {m.content || (!m.tool_calls?.length && (m.toolCalls?.length ? t('Tool calls') + ' ' + m.toolCalls.length : t('Empty')))}
        {m.tool_calls?.map(call => call?.function?.name && <details key={call.id} className="text-xs my-1">
          <summary className="cursor-pointer" title={call.id}><span>{call.function.name}</span></summary>
          <pre className="whitespace-pre-wrap break-words py-1">{call.function.arguments}</pre>
          <div className="pl-2 border-l border-neutral-300">{results.get(`${i}/${call.id}`)}</div>
        </details>)}
      </div>
    </div>
  })}</>
}
