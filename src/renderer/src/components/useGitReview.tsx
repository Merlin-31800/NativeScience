import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Copy, MessageSquare } from 'lucide-react'
import type { DesktopGitMode, GitStatus } from '@shared/remoteGit'
import { findPaneById } from '../workspace/layout-model'
import { useLayoutStore } from '../workspace/layout-store'
import { useGitDiffText } from './GitDiffText'
import { formatReview, hasUnsavedEdit, listReviews, readReview, reviewFile, reviewKey, reviewRevision } from './GitReviewDrafts'

type Status = GitStatus & {baseBranch?:string; mergeBase?:string}
type Context = {
  workspace:string; workspaceId?:string; active:boolean; mode:DesktopGitMode; base?:string
  status?:Status; selection?:string
}

function focusedChat({layout}:ReturnType<typeof useLayoutStore.getState>) {
  const pane=findPaneById(layout.root,layout.focusedPaneId ?? '')
  const target=pane?.tabs.find(tab=>tab.tabId===pane.focusedTabId)?.target
  return target?.kind==='chat' && !pane?.hidden ? target.sessionId : undefined
}

export function useGitReview({workspace,workspaceId,active,mode,base,status,selection}:Context) {
  const t=useGitDiffText()
  const session=useLayoutStore(focusedChat)
  const host=useLayoutStore(state=>state.layoutKey)
  const scope=JSON.stringify([host,workspaceId,workspace,session,mode,status?.branch,status?.baseBranch ?? base,status?.mergeBase])
  const [edits,setEdits]=useState(0)
  const [feedback,setFeedback]=useState<{text:string; error?:boolean}>()
  const [busy,setBusy]=useState(false)
  const [composing,setComposing]=useState(false)
  const request=useRef<symbol|undefined>(undefined)
  const saved=useMemo(()=>listReviews(scope).filter(entry=>entry.count),[scope,edits])
  const reviewed=useMemo(()=>new Set(saved.map(entry=>entry.file)),[saved])
  const files=status?.changes.filter(c=>!c.blocked && reviewed.has(reviewFile(c))) ?? []

  // A retained panel may outlive its chat. Invalidate any asynchronous
  // delivery on edits, navigation, hiding the panel or unmounting it.
  useLayoutEffect(()=>{
    setBusy(false)
    setFeedback(undefined)
    return ()=>{request.current=undefined}
  },[active,scope,selection,edits])

  // Keystrokes normally only re-render the small editor. Cancel a pending
  // snapshot synchronously, including while awaiting the final Git status.
  function typing() {
    if (!request.current) return
    request.current=undefined
    setBusy(false)
    setFeedback({text:t('Comments changed. Check the review and try again.'),error:true})
  }

  async function deliver(action:'chat'|'copy', only?:string) {
    const api=window.electronAPI?.workspaceGit
    if (composing || request.current || !api || !status || !active) return
    const token=Symbol()
    request.current=token
    setBusy(true)
    setFeedback(undefined)
    const targets=only ? files.filter(c=>saved.some(entry=>entry.file===reviewFile(c) && entry.key===only)) : files
    const messages:string[]=[]
    try {
      if (!targets.length) throw new Error('CONFLICT')
      // The host rechecks each file version, path, area and access. Read one
      // at a time to respect the Git queue and only rebuild context on demand.
      for (const file of targets) {
        const diff=await api.diff(workspace,file,workspaceId,mode,base)
        if (request.current!==token) return
        if (diff.area!==file.area || diff.path!==file.path || diff.kind!=='patch') throw new Error('CONFLICT')
        const key=reviewKey(scope,reviewFile(file),await reviewRevision(diff))
        if ((only && key!==only) || !saved.some(entry=>entry.key===key)) throw new Error('CONFLICT')
        if (request.current!==token) return
        const value=readReview(key)
        if (hasUnsavedEdit(value)) {
          setFeedback({text:t('Save or cancel edits before sharing this review.')+' '+file.path,error:true})
          return
        }
        messages.push(formatReview(file,diff,value,t,mode))
      }
      // A file already checked can change while the next one is loading.
      const now=await api.status(workspace,workspaceId,mode,base)
      if (request.current!==token) return
      if (status.branch!==now.branch || now.baseBranch!==status.baseBranch || now.mergeBase!==status.mergeBase ||
        !targets.every(file=>now.changes.some(c=>!c.blocked && c.version===file.version && reviewFile(c)===reviewFile(file)))) {
        throw new Error('CONFLICT')
      }
      const owner=useLayoutStore.getState()
      if (owner.layoutKey!==host || focusedChat(owner)!==session || (owner.workspaceId ?? undefined)!==workspaceId) return
      const text=messages.join('\n\n')
      if (action==='chat') {
        const missed=!session || window.dispatchEvent(new CustomEvent('nexus-review-draft',{detail:{text},cancelable:true}))
        setFeedback({text:missed ? t('Open a chat and try again, or copy the review.') : t('Added to the draft'),error:missed})
      } else {
        try {
          await navigator.clipboard.writeText(text)
          if (request.current===token) setFeedback({text:t('Copied')})
        } catch {
          if (request.current===token) setFeedback({text:t('Copy failed'),error:true})
        }
      }
    } catch {
      if (request.current===token) setFeedback({text:t('Files changed or are unavailable. Refresh and check your comments.'),error:true})
    } finally {
      if (request.current===token) { request.current=undefined; setBusy(false) }
    }
  }

  const footer=(files.length>1 || feedback || busy) && <div className="ns-changes-bar">
    {busy && <output>{t('Checking reviews…')}</output>}
    {feedback && <output role={feedback.error?'alert':'status'}>{feedback.text}</output>}
    {files.length>1 && <>
      <span>{t('Reviewed files')} · {files.length}</span>
      <button type="button" disabled={busy || composing} onClick={()=>deliver('copy')}
        title={t('Copy all reviews')} aria-label={t('Copy all reviews')}><Copy/></button>
      <button type="button" disabled={busy || composing} onClick={()=>deliver('chat')} data-testid="git-review-all-chat">
        <MessageSquare/>{t('Add all reviews to chat')}
      </button>
    </>}
  </div>
  return {footer, actions:{scope,busy,deliver,typing,composing,setComposing,changed:()=>setEdits(n=>n+1)}}
}
