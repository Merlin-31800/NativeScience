import React, { useState } from 'react'
import { ChevronLeft, LockKeyhole } from 'lucide-react'
import type { SessionRecord, SessionSummary } from '@shared/types'
import type { WorkspaceCatalog } from '@shared/workspaceCatalog'
import { useWorkspaceText } from './ProjectWorkspaceText'

export interface HistoryTarget {
  workspaceId: string
  sessionId?: string
}

interface Props {
  catalog: WorkspaceCatalog
  target: HistoryTarget
  back: () => void
}

// This surface never activates a checkout or mounts a chat pane. Only load saved text.
export function ProjectWorkspaceHistory({ catalog, target, back }: Props) {
  const t = useWorkspaceText()
  const { workspaceId } = target
  const workspace = catalog.workspaces.find(w => w.id === workspaceId)
  const [selected, setSelected] = useState(target.sessionId)
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  React.useEffect(() => setSelected(target.sessionId), [target])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        // The original directory may no longer exist. Its path is not a membership key.
        const rows = await window.electronAPI.listSessions?.(undefined, workspaceId)
        if (!rows) throw new Error()
        if (!cancelled) setSessions(rows)
      } catch {
        if (!cancelled) setFailed(true)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [workspaceId, attempt])

  const members = sessions?.filter(row => catalog.sessionWorkspaces[row.id] === workspaceId &&
    (!row.workspaceId || row.workspaceId === workspaceId))
  const summary = members?.find(row => row.id === selected)
  return <>
    <div className="ns-ws-line ns-ws-history-title">
      <button type="button" onClick={() => selected ? setSelected(undefined) : back()}>
        <ChevronLeft />{selected ? t('Back to chats') : t('Back to workspaces')}
      </button>
      <small className="truncate" title={workspace?.path}>{workspace?.name}</small>
      <span><LockKeyhole />{t('Read only')}</span>
    </div>
    {failed ? <div role="alert">
      {t('Could not load chat history.')}
      <button onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>{t('Retry')}</button>
    </div> : !members ? <p role="status">{t('Loading…')}</p>
      : selected ? summary ? <Transcript key={summary.id} summary={summary} workspaceId={workspaceId} />
        : <p role="alert">{t('This chat is unavailable in this workspace.')}</p>
      : <div className="ns-ws-tree">
        {!members.length && <p>{t('No chats in this workspace.')}</p>}
        {members.map(row => <div className="ns-ws-row" key={row.id}>
          <button title={row.title} onClick={() => setSelected(row.id)}>
            <span className="truncate">{row.title}</span>
          </button>
        </div>)}
      </div>}
  </>
}

function Transcript({ summary, workspaceId }: { summary: SessionSummary; workspaceId: string }) {
  const t = useWorkspaceText()
  const [record, setRecord] = useState<SessionRecord | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const result = await window.electronAPI.getSession?.(summary.id)
        if (!result || result.id !== summary.id || result.workspaceId !== workspaceId) throw new Error()
        if (!cancelled) setRecord(result)
      } catch {
        if (!cancelled) setFailed(true)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [summary.id, workspaceId, attempt])

  if (failed) return <div role="alert">
    {t('This chat is unavailable in this workspace.')}
    <button onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>{t('Retry')}</button>
  </div>
  if (!record) return <p role="status">{t('Loading…')}</p>

  const messages = record.messages.map(message => {
    const text = message.content || message.blocks?.map(block => block.type === 'text' ? block.content : '').join('')
    const names = message.attachments?.map(file => file.name).join(', ')
    if (!text && !names) return null
    return <article key={message.id}>
      <small>{message.role === 'user' ? t('You') : message.role === 'assistant' ? t('Assistant') : t('System')}</small>
      {text && <div>{text}</div>}
      {names && <p>{names}</p>}
    </article>
  }).filter(Boolean)
  return <section className="ns-ws-transcript" tabIndex={0} aria-label={summary.title}>
    <h3>{summary.title}</h3>
    {messages.length ? messages : <p>{t('No messages yet.')}</p>}
  </section>
}
