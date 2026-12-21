import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, ChevronDown, Columns2, Copy, List, MessageSquare, Pencil, Trash2, WrapText } from 'lucide-react'
import type { GitChange, GitDiff } from '@shared/remoteGit'
import { alignDiff, readDiffHunks, type ReviewLine, type SplitRow } from '@shared/gitDiffRows'
import { useGitDiffText } from './GitDiffText'
import { useDiffSyntax } from './SourceSyntax'
import { describe, formatReview, label, listReviews, order, ordered, readReview, reviewFile, reviewInMemory, reviewKey, reviewPath,
  validAnchors, writeReview, type Comment, type Draft, type Point } from './GitReviewDrafts'
import './GitDiffView.css'

interface Props {
  diff: GitDiff
  change: GitChange
  scopeKey: string
  review?: {
    scope:string; revision:string; busy:boolean; changed:()=>void; typing:()=>void
    composing:boolean; setComposing:(active:boolean)=>void
    deliver:(action:'copy'|'chat', key:string)=>void
  }
  onOpenLine?: (line: number) => void
}

type Side = 'old' | 'next'
function preference(key:string) {
  try { return localStorage.getItem(key) } catch { return null }
}
function savePreference(key:string,value:string) {
  try { localStorage.setItem(key,value) } catch { /* Optional. */ }
}

function CommentEditor({ initial, onChange, onSave, cancel, label, composing, setComposing, onTyping }: {
  composing:boolean; setComposing:(active:boolean)=>void; onTyping?:()=>void
  initial: string; onChange: (body: string) => void; onSave: (body: string) => void; cancel: () => void; label: string
}) {
  const t = useGitDiffText()
  // Layout changes can remount this row while the parent diff stays mounted.
  const [text,setText] = useState(initial)
  const preedit = useRef(false)
  // A navigation or layout switch can unmount the textarea before compositionend.
  // Drop the candidate, preserve the last confirmed draft and unlock delivery.
  useLayoutEffect(()=>()=>{
    if (preedit.current) setComposing(false)
  },[setComposing])
  function startComposition() {
    preedit.current=true
    onTyping?.()
    setComposing(true)
  }
  return <div className="ns-diff-note ns-diff-editor">
    <strong>{label}</strong>
    <textarea aria-label={t('Comment on these lines')} placeholder={t('Comment on these lines')}
      autoFocus rows={2} value={text}
      onCompositionStart={startComposition}
      onCompositionEnd={e=>{
        preedit.current=false
        setComposing(false)
        setText(e.currentTarget.value)
        onChange(e.currentTarget.value)
      }}
      onChange={e=>{
        setText(e.currentTarget.value)
        if (preedit.current) return
        if ((e.nativeEvent as InputEvent).isComposing) return startComposition()
        onChange(e.currentTarget.value)
      }}
      onKeyDown={e=>{
        e.stopPropagation()
        if (preedit.current || e.nativeEvent.isComposing) return
        if (e.key==='Escape') cancel()
        if (e.key==='Enter' && (e.ctrlKey || e.metaKey) && text.trim()) {
          e.preventDefault()
          onSave(text.trim())
        }
      }}/>
    <div><button type="button" onClick={cancel}>{t('Cancel')}</button>
      <button type="button" className="ns-diff-primary" disabled={composing || !text.trim()} onClick={()=>onSave(text.trim())}>{t('Save comment')}</button>
    </div>
  </div>
}

export function GitDiffView(props: Props) {
  const { change, scopeKey, review } = props
  const key = reviewKey(review?.scope ?? scopeKey,reviewFile(change),review?.revision ?? change.version)
  return <FileReview key={key} {...props} scopeKey={key}/>
}

function FileReview({ diff, change, scopeKey, onOpenLine, review }: Props) {
  const t = useGitDiffText()
  const root = useRef<HTMLElement>(null)
  const [localIme,setLocalIme] = useState(false)
  const composing = review?.composing ?? localIme
  const [wide,setWide] = useState(false)
  const [preferSplit,setSplit] = useState(()=>preference('ns.diff.layout')==='split')
  const [wrap,setWrap] = useState(()=>preference('ns.diff.wrap')!=='false')
  const [feedback,setFeedback] = useState('')
  const [storageError,setStorageError] = useState(()=>reviewInMemory(scopeKey))
  const hunks = useMemo(()=>diff.kind==='patch' ? readDiffHunks(diff.patch || '') : [],[diff.kind,diff.patch])
  const syntax = useDiffSyntax(hunks, change.path, change.oldPath)
  const [draft,setDraft] = useState<Draft>(()=>{
    const saved=readReview(scopeKey)
    return validAnchors(saved,hunks) ? saved : {comments:[]}
  })
  const latest = useRef(draft)
  const [showOlder,setShowOlder] = useState(false)
  const [older,setOlder] = useState(()=>review ? listReviews(review.scope).filter(
    item=>item.file===reviewFile(change) && item.key!==scopeKey) : [])
  const {comments,editor} = draft
  const split = wide && preferSplit
  const groups = useMemo(()=>hunks.map(h=>split ? alignDiff(h.lines) :
    h.lines.map<SplitRow>(line=>[line,undefined])),[hunks,split])

  useLayoutEffect(()=>{
    const panel = root.current!
    setWide(panel.clientWidth >= 600)
    const observer = new ResizeObserver(([entry])=>setWide(entry.contentRect.width >= 600))
    observer.observe(panel)
    return ()=>observer.disconnect()
  },[])

  function remember(next: Draft) {
    latest.current=next
    setStorageError(!writeReview(scopeKey,next))
  }
  function update(next: Draft) {
    remember(next)
    review?.changed()
    setDraft(next)
    setFeedback('')
  }
  function cancel() { update({comments}) }
  function select(point: Point, extend: boolean) {
    const previous = latest.current.editor
    if (previous && extend && previous.from.hunk===point.hunk) {
      update({comments, editor:{...previous,to:point}})
    } else if (!previous?.body.trim()) {
      update({comments,editor:{id:comments.reduce((id,note)=>Math.max(id,note.id+1),1),from:point,to:point,body:''}})
    }
  }
  function save(body: string) {
    if (!editor || !body) return
    const updated = [...comments.filter(c=>c.id!==editor.id),{...editor,body}]
    updated.sort((a,b)=>order(ordered(a)[0],ordered(b)[0]))
    update({comments:updated})
  }
  const path = reviewPath(change)
  async function copy() {
    if (review) return review.deliver('copy',scopeKey)
    try {
      await navigator.clipboard.writeText(formatReview(change,diff,draft,t))
      setFeedback(t('Copied'))
    } catch { setFeedback(t('Copy failed')) }
  }
  function addToChat() {
    if (review) return review.deliver('chat',scopeKey)
    const unhandled=window.dispatchEvent(new CustomEvent('nexus-review-draft',{detail:{text:formatReview(change,diff,draft,t)},cancelable:true}))
    setFeedback(unhandled ? t('Open a chat and try again, or copy the review.') : t('Added to the draft'))
  }

  const range = editor && ordered(editor)
  const byLine = new Map<number, Comment[]>()
  for (const note of comments) {
    if (note.id===editor?.id) continue
    const line=ordered(note)[1].index
    const list=byLine.get(line) ?? []
    list.push(note)
    byLine.set(line,list)
  }
  function cell(line: ReviewLine | undefined, hunk: number, column?: Side) {
    if (!line) return <div className="ns-diff-empty" aria-hidden="true"/>
    const selected = range && line.index>=range[0].index && line.index<=range[1].index
    const next = column !== 'old' ? line.next : undefined
    const gutter = (side: Side) => {
      const number = line[side]
      if (!number) return <span/>
      const at = {hunk,index:line.index,number,side}
      return <button type="button" className="ns-diff-number" title={t('Click a line number to comment. Shift-click another line to select a range.')}
        aria-label={t('Add comment')+' · '+describe(at,t)}
        onClick={e=>select(at,e.shiftKey)}>{number}</button>
    }
    return <div className="ns-diff-cell" data-kind={line.type} data-selected={!!selected}>
      {column!=='next' && gutter('old')}
      {column!=='old' && gutter('next')}
      <span className="ns-diff-sign" aria-hidden="true">{line.type==='delete'?'−':line.type==='add'?'+':''}</span>
      <code>{syntax?.[column ?? (line.type==='delete'?'old':'next')].get(line.index) ?? line.text}
        {line.noNewline && <small title={t('No newline at end of file')}>↵̸</small>}</code>
      {next && onOpenLine && <button type="button" className="ns-diff-source" onClick={()=>onOpenLine(next)}
        title={t('Open source line')} aria-label={t('Open source line')+' '+next}><ArrowUpRight/></button>}
    </div>
  }
  function noteRow(note:Comment) {
    return <div className="ns-diff-note" key={note.id}>
      <strong>{label(note,t)}</strong><p>{note.body}</p>
      <button type="button" disabled={!!editor} aria-label={t('Edit comment')} title={t('Edit comment')}
        onClick={()=>update({comments,editor:note})}><Pencil/></button>
      <button type="button" disabled={!!editor} aria-label={t('Delete comment')} title={t('Delete comment')}
        onClick={()=>update({comments:comments.filter(c=>c.id!==note.id)})}><Trash2/></button>
    </div>
  }
  const canReview = hunks.length>0
  return <section className="ns-diff" data-testid="git-diff-view" aria-label={t('File review')}
    data-layout={split?'split':'unified'} data-wrap={wrap} ref={root}>
    <div className="ns-diff-bar">
      <span title={path}>{path}</span>
      {diff.kind==='patch' && <><b>+{diff.additions}</b><b>−{diff.deletions}</b></>}
      {canReview && <>
        <button type="button" title={t('Unified view')} aria-label={t('Unified view')} aria-pressed={!split}
          onClick={()=>{setSplit(false);savePreference('ns.diff.layout','unified')}}><List/></button>
        <button type="button" disabled={!wide} title={wide?t('Split view'):t('Widen the pane to compare side by side.')}
          aria-label={t('Split view')} aria-pressed={split}
          onClick={()=>{setSplit(true);savePreference('ns.diff.layout','split')}}><Columns2/></button>
        <button type="button" title={t('Wrap lines')} aria-label={t('Wrap lines')} aria-pressed={wrap}
          onClick={()=>{setWrap(!wrap);savePreference('ns.diff.wrap',String(!wrap))}}><WrapText/></button>
      </>}
    </div>
    {storageError && <output role="alert">{t('Local storage unavailable. Changes will only last in this window.')}</output>}
    {!!older.length && <div className="ns-diff-bar" data-testid="git-review-stale">
      <button type="button" aria-label={t('Show earlier comments')} title={t('Show earlier comments')}
        aria-expanded={showOlder} onClick={()=>setShowOlder(show=>!show)}><ChevronDown/></button>
      <span title={t('Comments on an earlier version are excluded.')}>{t('Comments on an earlier version are excluded.')}</span>
      <button type="button" onClick={()=>{
        if (!window.confirm(t('Delete comments on earlier versions of this file?'))) return
        for (const item of older) if (!writeReview(item.key,{comments:[]})) setStorageError(true)
        setOlder([])
        review?.changed()
      }}>{t('Delete old comments')}</button>
    </div>}
    {showOlder && !!older.length && <div className="max-h-32 overflow-auto">
      {older.map(item=>{
        const value=readReview(item.key)
        return <React.Fragment key={item.key}>
          {value.comments.map(note=><div key={note.id} className="ns-diff-note">
            <strong>{label(note,t)}</strong><p>{note.body}</p>
          </div>)}
          {value.editor?.body && <div className="ns-diff-note">
            <strong>{t('Draft')} · {label(value.editor,t)}</strong><p>{value.editor.body}</p>
          </div>}
        </React.Fragment>
      })}
    </div>}
    {!canReview ? <p role="status">{diff.kind==='unavailable' ? diff.reason || t('Preview unavailable') : t('No text changes')}</p>
      : <div className="ns-diff-scroll" tabIndex={0}>
        <div className="ns-diff-grid">
          {groups.map((rows,hunk)=><React.Fragment key={hunk}>
            <div className="ns-diff-hunk" data-diff-hunk={hunk}>{hunks[hunk].header}</div>
            {rows.map(([left,right],i)=>{
              const ids=left && right && left!==right ? [left.index,right.index] : [(left ?? right)!.index]
              return <React.Fragment key={i}>
                {cell(left,hunk,split?'old':undefined)}
                {split && cell(right,hunk,'next')}
                {ids.flatMap(id=>byLine.get(id) ?? []).map(noteRow)}
                {editor && ids.includes(editor.to.index) && <CommentEditor key={editor.id} label={label(editor,t)}
                  composing={composing} setComposing={review?.setComposing ?? setLocalIme} onTyping={review?.typing}
                  initial={latest.current.editor?.body ?? ''} onChange={body=>{
                    review?.typing()
                    remember({comments,editor:{...editor,body}})
                  }} onSave={save} cancel={cancel}/>}
              </React.Fragment>
            })}
          </React.Fragment>)}
        </div>
      </div>}
    {canReview && comments.length>0 && <footer className="ns-diff-bar">
      {feedback && <output>{feedback}</output>}
      <span>{t('Review comments')} · {comments.length}</span>
      <button type="button" aria-label={t('Copy review')} title={t('Copy review')} disabled={composing || review?.busy} onClick={copy}><Copy/></button>
      <button type="button" className="ns-diff-primary" disabled={composing || review?.busy} onClick={addToChat}><MessageSquare/>{t('Add to chat')}</button>
    </footer>}
  </section>
}
