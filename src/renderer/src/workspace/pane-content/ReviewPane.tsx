import { useEffect, useState } from 'react'
import { File as FileIcon, Folder, MessageSquare, GitCompareArrows } from 'lucide-react'
import type { SessionSummary } from '@shared/types'
import type { RemoteFileEntry } from '@shared/remoteFiles'
import { useDesktopText } from '../../i18n/desktop'
import { usePaneHost } from '../pane-host-context'
import type { TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'

/**
 * Small overview of the current workspace, using the same restricted list as the explorer.
 */
export function ReviewPane(_props: TabContentProps<Extract<TabTarget, { kind: 'review' }>>) {
  const host = usePaneHost()
  const t = useDesktopText()
  const [files, setFiles] = useState<RemoteFileEntry[]>([])
  const [sessions, setSessions] = useState<SessionSummary[]>([])

  useEffect(() => {
    setFiles([])
    if (!host.workspace) return
    let cancelled = false
    window.electronAPI?.sourceFiles?.list({workspace:host.workspace,path:''})
      .then((reply) => {
        if (!cancelled && reply.ok) setFiles(reply.value.entries.filter(item =>
          !item.protected && (item.kind==='file'||item.kind==='directory')))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [host.workspace, host.workspaceId])

  useEffect(() => {
    let cancelled = false
    setSessions([])
    if (!host.workspace) return
    window.electronAPI?.listSessions?.(host.workspace, host.workspaceId).then(list=>{
      if (!cancelled) setSessions(list.filter(s=>!host.workspaceId || s.workspaceId===host.workspaceId).slice(0,12))
    }).catch(()=>{})
    return ()=>{cancelled = true}
  }, [host.workspace, host.workspaceId])

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-white dark:bg-[#11100d] text-[var(--text-main)] p-4 space-y-5" data-testid="review-pane">
      <section>
        <div className="flex gap-3 flex-wrap mb-2 text-[13px]">
          <button type="button" className="inline-flex gap-1 items-center" onClick={()=>window.dispatchEvent(new Event('nexus-source-focus'))}>
            <Folder size={14}/>{t('Open file explorer')}
          </button>
          <button type="button" className="inline-flex gap-1 items-center" onClick={()=>window.dispatchEvent(new CustomEvent('nexus-source-focus',{detail:{tab:'changes'}}))}>
            <GitCompareArrows size={14}/>{t('Git changes')}
          </button>
        </div>
        {files.length === 0 ? (
          <div className="text-xs text-neutral-400">{t('No files to show.')}</div>
        ) : (
          <ul className="space-y-1">
            {files.slice(0, 40).map((f) => (
              <li key={f.path}>
                <button type="button"
                  disabled={!window.electronAPI?.sourceFiles}
                  className="flex items-center gap-2 text-xs text-neutral-600 hover:underline w-full"
                  onClick={() => window.dispatchEvent(new CustomEvent('nexus-source-focus', {
                    detail: { workspace: host.workspace, workspaceId:host.workspaceId, path: f.path, directory: f.kind==='directory' }
                  }))}>
                {f.kind==='directory' ? (
                  <Folder className="w-3.5 h-3.5 text-blue-400" />
                ) : (
                  <FileIcon className="w-3.5 h-3.5 text-neutral-400" />
                )}
                <span className="truncate">{f.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section>
        <h3 className="text-xs font-semibold mb-2">{t('Recent workspace conversations')}</h3>
        {sessions.length === 0 ? (
          <div className="text-xs text-neutral-400">{t('No conversations in this workspace.')}</div>
        ) : (
          <ul className="space-y-1">
            {sessions.map((s) => (
              <li key={s.id} className="flex items-center gap-2 text-xs text-neutral-600">
                <MessageSquare className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                <span className="truncate flex-1">{s.title}</span>
                <span className="text-[11px] text-neutral-500 shrink-0">{s.messageCount ?? 0}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
