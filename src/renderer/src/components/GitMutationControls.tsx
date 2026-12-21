import { useEffect, useRef, useState } from 'react'
import { GitCommitHorizontal, Minus, Plus, Undo2, X } from 'lucide-react'
import type { GitChange, GitStatus } from '@shared/remoteGit'
import type { GitMutation } from '@shared/gitMutation'
import { changesError, useGitChangesText } from './GitChangesText'
import './GitMutationControls.css'

type Props = {
  workspace:string
  workspaceId?:string
  active:boolean
  selected?:GitChange
  status:GitStatus
  refresh:()=>void
}
type Prompt = {action:'restore'|'commit'; branch:string; files:GitChange[]}
type Key = Parameters<ReturnType<typeof useGitChangesText>>[0]

function messageFor(error:unknown): Key {
  const reasons:Record<string,Key> = {
    GIT_STAGED_MISMATCH:'Refresh and check the staged files before committing.',
    GIT_IDENTITY:'Set your Git user name and email before committing.',
    GIT_HOOKS:'Use the terminal to run the configured Git hooks.',
    GIT_SIGNING:'Use the terminal to sign this commit.',
    GIT_FILTER:'This file uses Git content conversion. Use the terminal.',
    GIT_UNSUPPORTED:'The repository state or file type requires the terminal.'
  }
  const code=String((error as {code?:string})?.code ?? error).match(/\bGIT_[A-Z_]+\b/)?.[0]
  if (code && reasons[code]) return reasons[code]
  const fallback=changesError(error)
  return fallback==='Could not read Git changes. Refresh to retry.'
    ? 'Git operation failed. Refresh and check the repository.' : fallback
}

const pathVersion = ({path,version}:GitChange)=>({path,version})
const matches = (a:GitChange,b?:GitChange) => a.path===b?.path && a.area===b.area && a.version===b.version

export function GitMutationControls({workspace,workspaceId,active,status,selected,refresh}:Props) {
  const t=useGitChangesText()
  const [prompt,setPrompt]=useState<Prompt>()
  const [text,setText]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState<Key>()
  const [notice,setNotice]=useState<string>()
  const dialog=useRef<HTMLDialogElement>(null)
  const inFlight=useRef(false)
  const staged=status.changes.filter(c=>c.area==='staged')
  const incomplete=!!(status.omitted || status.limited || staged.some(c=>!!c.blocked))
  const current=selected && !selected.oldPath && !selected.blocked ? selected : undefined
  const working=current?.area==='working' && ['M','D'].includes(current.status)
  const add=working || (current?.area==='untracked' && current.status==='?')
  const remove=current?.area==='staged' && ['A','M','D'].includes(current.status)
  const committing=prompt?.action==='commit'
  const stale=prompt && (prompt.branch!==status.branch || (committing
    ? incomplete || staged.length!==prompt.files.length || prompt.files.some((file,i)=>!matches(file,staged[i]))
    : !matches(prompt.files[0],current)))

  useEffect(()=>{
    if (!prompt || !active) return
    const el=dialog.current!
    el.showModal()
    return ()=>el.close()
  },[prompt,active])
  useEffect(()=>{
    if (!active) setPrompt(undefined)
  },[active])
  useEffect(()=>{
    if (!notice) return
    const timer=setTimeout(()=>setNotice(undefined),4500)
    return ()=>clearTimeout(timer)
  },[notice])

  function open(action:Prompt['action'], files:GitChange[]) {
    setNotice(undefined)
    setError(undefined)
    setPrompt({action,branch:status.branch,files})
  }
  function cancel() {
    if (!inFlight.current) {
      setPrompt(undefined)
      setError(undefined)
    }
  }
  async function execute(input:GitMutation) {
    const api=window.electronAPI?.workspaceGit
    if (!active || !api?.mutate || inFlight.current) return
    inFlight.current=true
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const result=await api.mutate(input)
      const summary={stage:'Staged',unstage:'Removed from staging',restore:'Restored',commit:'Committed locally'} as const
      setNotice(t(summary[input.action])+' · '+(input.action==='commit'
        ? result.commit?.slice(0,8) || input.branch : input.change.path))
      if (input.action==='commit') setText('')
      setPrompt(undefined)
      refresh()
    } catch (e) {
      setError(messageFor(e))
      if (/CONFLICT|GIT_STAGED_MISMATCH/.test(String(e))) refresh()
    } finally {
      inFlight.current=false
      setBusy(false)
    }
  }
  const scope={workspace,workspaceId}
  function confirm() {
    if (!prompt || stale) return
    if (prompt.action==='commit') {
      if (!text.trim()) return
      void execute({...scope,action:'commit',message:text.trim(),branch:prompt.branch,staged:prompt.files.map(pathVersion)})
    } else {
      void execute({...scope,action:'restore',change:{...pathVersion(prompt.files[0]),area:'working'}})
    }
  }

  return <>
    {(add || remove || staged.length>0 || (!prompt && (error || notice || busy))) &&
      <div className="ns-git-actions" aria-busy={busy}>
        {current && add && <button type="button" data-testid="git-stage" disabled={busy} title={current.path}
          onClick={()=>void execute({...scope,action:'stage',change:{...pathVersion(current),area:working?'working':'untracked'}})}>
          <Plus/>{t('Stage')}</button>}
        {current && remove && <button type="button" data-testid="git-unstage" disabled={busy} title={current.path}
          onClick={()=>void execute({...scope,action:'unstage',change:{...pathVersion(current),area:'staged'}})}>
          <Minus/>{t('Unstage')}</button>}
        {current && working && <button type="button" data-testid="git-restore" disabled={busy}
          onClick={()=>open('restore',[current])}><Undo2/>{t('Restore')}</button>}
        {staged.length>0 && <button type="button" data-testid="git-commit" disabled={busy}
          onClick={()=>open('commit',staged)}><GitCommitHorizontal/>{t('Commit')} · {staged.length}</button>}
        {!prompt && (error || notice || busy) && <div className="ns-git-notice" role={error?'alert':'status'}>
          <span>{busy?t('Working…'):error?t(error):notice}</span>
          {!busy && <button type="button" aria-label={t('Close')} onClick={()=>{setError(undefined);setNotice(undefined)}}><X/></button>}
        </div>}
      </div>}
    {prompt && <dialog ref={dialog} className="ns-git-confirm" aria-labelledby="ns-confirm-title"
      onCancel={e=>{e.preventDefault();cancel()}}>
      <form onSubmit={e=>{e.preventDefault();confirm()}}>
        <h2 id="ns-confirm-title">{committing?t('Commit staged files'):t('Restore working file?')}</h2>
        <p>{committing?t('Only these staged versions will be committed locally.'):
          t('This discards unstaged edits to this file and restores the index version. This cannot be undone.')}</p>
        <div className="ns-git-branch"><GitCommitHorizontal/><bdi>{prompt.branch}</bdi></div>
        <ul data-testid="git-confirm-files">{prompt.files.map(f=>
          <li key={f.path}><span>{f.status}</span><bdi>{f.oldPath ? f.oldPath+' → '+f.path : f.path}</bdi></li>)}</ul>
        {committing && <textarea autoFocus data-testid="git-message" rows={3} maxLength={4096} disabled={busy}
          aria-label={t('Commit message')} placeholder={t('Commit message')} value={text} onChange={e=>setText(e.target.value)}/>}
        {(stale || error) && <p role="alert">{stale ? t(committing && incomplete ?
          'Refresh and check the staged files before committing.' : 'The selection has changed. Cancel and review it again.') : error && t(error)}</p>}
        <footer>
          <button data-testid="git-cancel" type="button" disabled={busy} onClick={cancel}>{t('Cancel')}</button>
          <button data-testid="git-confirm" type="submit" data-danger={!committing} disabled={busy || stale || (committing && !text.trim())}>
            {busy?t('Working…'):committing?t('Commit locally'):t('Restore file')}</button>
        </footer>
      </form>
    </dialog>}
  </>
}

