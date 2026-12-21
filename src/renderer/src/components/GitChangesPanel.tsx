import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ArrowRight, ChevronDown, ChevronLeft, ChevronRight, FileCode2, Folder,
  GitBranch, LockKeyhole, PanelLeftClose, PanelLeftOpen, RefreshCw, Search } from 'lucide-react'
import type { DesktopGitMode as Mode, GitChange, GitDiff, GitStatus } from '@shared/remoteGit'
import { parentFilePath } from '@shared/remoteFiles'
import { reviewRevision } from './GitReviewDrafts'
import { useGitReview } from './useGitReview'
import { GitDiffView } from './GitDiffView'
import { GitMutationControls } from './GitMutationControls'
import { changesError, useGitChangesText } from './GitChangesText'
import './GitChangesPanel.css'

type Props = { workspace:string; workspaceId?:string; active:boolean }
type Status = GitStatus & { baseBranch?: string; mergeBase?: string }
type Failure = ReturnType<typeof changesError>
type Context = Props & { mode: Mode; base?: string }

const labels = { M:'Modified', R:'Renamed', C:'Copied', D:'Deleted', A:'Added', '?':'Untracked', U:'Conflicted', T:'Type changed' } as const
const areas = ['staged','working','untracked'] as const
const rowKey = (c:GitChange) => c.area + ':' + c.path

// Never keep a status response or a selected change across workspace IDs, even on a shared directory.
export function GitChangesPanel(props:Props) {
  const t = useGitChangesText()
  return <section className="ns-changes" hidden={!props.active} data-testid="git-changes-panel">
    {props.workspace && window.electronAPI?.workspaceGit
      ? <WorkspaceChanges key={JSON.stringify([props.workspaceId, props.workspace])} {...props} />
      : <p>{t('Select a workspace to view changes.')}</p>}
  </section>
}

function WorkspaceChanges(props:Props) {
  const t = useGitChangesText()
  const preference = 'ns.git.mode.'+JSON.stringify([props.workspaceId,props.workspace])
  const [choice,setChoice] = useState<Mode|undefined>(()=>{
    try {
      const value = sessionStorage.getItem(preference)
      if (value==='all'||value==='uncommitted'||value==='base') return value
    } catch { /* The view also works with session storage disabled. */ }
    return undefined
  })
  const mode = choice ?? 'all'
  const onMissingBase = useCallback(()=>setChoice(current=>current ?? 'uncommitted'),[])
  const [base,setBase] = useState<string>()
  const [draft,setDraft] = useState('')
  const context = {...props, mode, base:mode === 'uncommitted' ? undefined : base}
  return <Changes key={JSON.stringify([mode,base])} {...context} fallback={!choice&&!base ? onMissingBase : undefined}
    controls={status => <>
      <select data-testid="git-change-mode" aria-label={t('Compare')} value={mode}
        onChange={e => {
          const next = e.currentTarget.value as Mode
          setChoice(next)
          try { sessionStorage.setItem(preference,next) } catch { /* Optional preference. */ }
        }}>
        <option value="all">{t('All changes')}</option>
        <option value="uncommitted">{t('Uncommitted')}</option>
        <option value="base">{t('Committed')}</option>
      </select>
      {status?.branch && <span className="ns-changes-branch" title={status.branch}>
        <GitBranch/><bdi>{status.branch}</bdi>
      </span>}
      {mode !== 'uncommitted' && <form className="ns-changes-base"
        onSubmit={e=>{e.preventDefault();setBase(draft.trim() || undefined);setDraft(draft.trim())}}>
        <ArrowRight/>
        <input data-testid="git-base-input" aria-label={t('Base branch')}
          title={status?.baseBranch || t('Base branch')} placeholder={base || status?.baseBranch || t('Automatic')}
          maxLength={255} spellCheck={false} value={draft} onChange={e=>setDraft(e.currentTarget.value)} />
        <button type="submit" disabled={draft.trim()===(base ?? '')}>{t('Apply')}</button>
      </form>}
    </>}
  />
}

function Changes({workspace, workspaceId, active, mode, base, controls, fallback}:Context & {controls:(s?:Status)=>React.ReactNode;fallback?:()=>void}) {
  const t = useGitChangesText()
  const [status,setStatus] = useState<Status>()
  const [error,setError] = useState<Failure>()
  const [busy,setBusy] = useState(false)
  const [reload,setReload] = useState(0)
  const [query,setQuery] = useState('')
  const [selection,setSelection] = useState('')
  const [tree,setTree] = useState(true)
  const choose = useCallback((change:GitChange)=>setSelection(rowKey(change)),[])
  const changes = status?.changes
  const filter = query.trim().toLowerCase()
  const grouped = useMemo(() => areas.map(area => ({
    area, entries: (changes || []).filter(c => c.area === area &&
      (!filter || c.path.toLowerCase().includes(filter) || c.oldPath?.toLowerCase().includes(filter)))
  })).filter(group => group.entries.length), [changes,filter])
  const selected = changes?.find(change => rowKey(change) === selection && !change.blocked)
  const matched = grouped.flatMap(g=>g.entries).filter(c=>!c.blocked)
  const index = matched.findIndex(c=>rowKey(c)===selection)
  const review=useGitReview({workspace,workspaceId,active,mode,base,status,selection})
  const scopeKey = selected && JSON.stringify([workspace,workspaceId,mode,base,status?.baseBranch,status?.mergeBase,selection,selected.version])

  useEffect(()=>{
    const api = window.electronAPI?.workspaceGit
    if (!api || !active) return
    let disposed = false, pending = false, queued = false
    // Coalesce watcher bursts. Run one trailing refresh if a Git read is already in flight.
    const refresh = async () => {
      if (disposed || document.hidden) return
      if (pending) { queued = true; return }
      pending = true
      setBusy(true)
      try {
        const next = await api.status(workspace,workspaceId,mode,base)
        if (disposed) return
        setStatus(next)
        setError(undefined)
        setSelection(id => next.changes.some(c=>rowKey(c)===id && !c.blocked) ? id : '')
      } catch (failure) {
        if (!disposed && fallback && String(failure).includes('GIT_BASE')) return fallback()
        if (!disposed) { setStatus(undefined); setError(changesError(failure)) }
      } finally {
        pending = false
        if (!disposed) {
          setBusy(false)
          if (queued) { queued=false; void refresh() }
        }
      }
    }
    void refresh()
    const stop = window.electronAPI?.sourceFiles?.watch?.({workspace,path:''},refresh)
    window.addEventListener('focus',refresh)
    document.addEventListener('visibilitychange',refresh)
    return () => {
      disposed = true
      stop?.()
      window.removeEventListener('focus',refresh)
      document.removeEventListener('visibilitychange',refresh)
    }
  },[workspace,workspaceId,mode,base,active,reload,fallback])

  return <>
    <div className="ns-changes-bar">
      {selected && <button className="ns-changes-icon" type="button" title={t('Back to changes')}
        data-testid="git-changes-back" onClick={()=>setSelection('')}><ArrowLeft/></button>}
      {controls(status)}
      <button type="button" title={t('Refresh')} className="ns-changes-icon" disabled={busy}
        data-testid="git-changes-refresh" onClick={()=>{
          // Revalidate the selected path and version before retrying a failed preview.
          setStatus(undefined)
          setError(undefined)
          setReload(n=>n+1)
        }}><RefreshCw/></button>
    </div>
    {mode==='uncommitted' && status && window.electronAPI?.workspaceGit?.mutate &&
      <GitMutationControls workspace={workspace} workspaceId={workspaceId} active={active}
        status={status} selected={selected} refresh={()=>setReload(n=>n+1)} />}
    {error ? <p role="alert">{t(error)}</p> : !changes ? <p role="status">{t('Loading changes…')}</p>
      : changes.length === 0 && !status?.omitted && !status?.limited
        ? <p role="status">{mode==='uncommitted' ? t('No uncommitted changes.') : t('No changes against this base.')}</p>
        : <div className="ns-changes-content" data-open={!!selected} data-tree={tree}>
          <div className="ns-changes-list">
            <label className="ns-changes-search"><Search />
              <input type="search" spellCheck={false} value={query} aria-label={t('Filter changes')}
                placeholder={t('Filter changes')} onChange={e=>setQuery(e.currentTarget.value)}/>
            </label>
            {(status?.limited || !!status?.omitted) && <p role="status">{t('Some files are hidden or the list was truncated.')}</p>}
            {filter && !grouped.length && <p>{t('No matching files.')}</p>}
            {grouped.map(({area,entries})=>{
              const label = area === 'staged' ? t('Staged') : area === 'untracked' ? t('Untracked')
                : mode === 'uncommitted' ? t('Unstaged') : mode==='base' ? t('Committed') : t('All changes')
              return <details open key={area+filter}>
                <summary><ChevronDown/>{label}<small>{entries.length}</small></summary>
                <ChangeTree entries={entries} selected={selection} choose={choose} />
              </details>
            })}
          </div>
          {selected && scopeKey && <div className="ns-changes-document">
            <div className="ns-changes-nav">
              <button type="button" className="ns-changes-tree-toggle" title={tree?t('Hide tree'):t('Show tree')}
                onClick={()=>setTree(v=>!v)}>{tree ? <PanelLeftClose/> : <PanelLeftOpen/>}</button>
              {window.electronAPI?.sourceFiles && selected.status!=='D' &&
                <button type="button" data-testid="git-open-source" title={selected.path}
                  onClick={()=>window.dispatchEvent(new CustomEvent('nexus-source-focus',{
                    detail:{workspace,workspaceId,path:selected.path,directory:false}
                  }))}><FileCode2/>{t('Open source')}</button>}
              <span />
              <button type="button" title={t('Previous file')} disabled={index<=0} onClick={()=>choose(matched[index-1])}><ChevronLeft/></button>
              {index>=0 && <small>{index+1} / {matched.length}</small>}
              <button type="button" title={t('Next file')} disabled={index<0 || index===matched.length-1} onClick={()=>choose(matched[index+1])}><ChevronRight/></button>
            </div>
            <ChangePreview key={scopeKey} review={review.actions} scopeKey={scopeKey} change={selected} active={active}
              workspace={workspace} workspaceId={workspaceId} mode={mode} base={base}/>
          </div>}
        </div>}
    {review.footer}
  </>
}

type TreeProps = { entries:GitChange[]; selected:string; choose:(c:GitChange)=>void }
function ChangeTree({entries,selected,choose}:TreeProps) {
  const t = useGitChangesText()
  const folders = new Map<string,GitChange[]>()
  for (const change of entries) {
    const folder = parentFilePath(change.path)
    if (!folders.has(folder)) folders.set(folder,[])
    folders.get(folder)!.push(change)
  }
  return Array.from(folders, ([folder,items])=>{
    const rows = items.map(change=>{
      const label = change.blocked ? t('Unavailable') : t(labels[change.status as keyof typeof labels] ?? 'Modified')
      const path = change.oldPath ? change.oldPath + ' → ' + change.path : change.path
      return <button type="button" data-testid="git-change-row" key={rowKey(change)}
        aria-current={rowKey(change)===selected} disabled={!!change.blocked} data-area={change.area}
        title={path+' · '+label} aria-label={path+' · '+label} onClick={()=>choose(change)}>
        {change.blocked ? <LockKeyhole/> : <FileCode2/>}
        <bdi>{change.path.slice(folder ? folder.length+1 : 0)}</bdi>
        {change.oldPath && <small>← <bdi>{change.oldPath}</bdi></small>}
        <span data-status={change.status}>{change.status}</span>
      </button>
    })
    return folder ? <details key={folder} open>
      <summary title={folder}><ChevronDown/><Folder/><bdi>{folder}</bdi></summary>
      {rows}
    </details> : rows
  })
}

function ChangePreview({change,scopeKey,review,workspace,workspaceId,mode,base,active}:Context & {
  change:GitChange;scopeKey:string;review:ReturnType<typeof useGitReview>['actions']
}) {
  const t = useGitChangesText()
  const [preview,setPreview] = useState<{diff:GitDiff; revision:string}>()
  const [error,setError] = useState<Failure>()
  const {path,area,version} = change
  useEffect(()=>{
    const api = window.electronAPI?.workspaceGit
    if (!active || !api) return
    let disposed=false
    setError(undefined)
    api.diff(workspace,change,workspaceId,mode,base).then(async response=>{
      if (disposed) return
      if (response.path!==path || response.area!==area) { setError(changesError('CONFLICT')); return }
      const revision=await reviewRevision(response)
      if (!disposed) setPreview({diff:response,revision})
    }).catch(failure=>{ if (!disposed) setError(changesError(failure)) })
    return ()=>{disposed=true}
    // A refreshed status may contain a new object with the same immutable version.
  },[workspace,workspaceId,path,area,version,mode,base,active])
  if (error) return <p role="alert">{t(error)}</p>
  if (!preview) return <p role="status">{t('Loading diff…')}</p>
  return <GitDiffView diff={preview.diff} change={change} scopeKey={scopeKey} review={{...review,revision:preview.revision}}
    onOpenLine={window.electronAPI?.sourceFiles && change.status !== 'D'
      ? line => window.dispatchEvent(new CustomEvent('nexus-source-focus', {
        detail: {workspace,workspaceId,path:change.path,line,directory:false}
      })) : undefined} />
}
