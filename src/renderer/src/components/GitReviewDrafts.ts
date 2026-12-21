import { z } from 'zod'
import type { DesktopGitMode, GitChange, GitDiff } from '@shared/remoteGit'
import { readDiffHunks, type DiffHunk } from '@shared/gitDiffRows'
import type { useGitDiffText } from './GitDiffText'

const point = z.object({
  hunk:z.number().int().nonnegative(), index:z.number().int().nonnegative(),
  side:z.enum(['old','next']), number:z.number().int().positive()
}).strict()
const comment = z.object({id:z.number().int().safe().positive(), from:point, to:point, body:z.string()}).strict()
const draft = z.object({comments:z.array(comment), editor:comment.optional()}).strict()
export type Point = z.infer<typeof point>
export type Comment = z.infer<typeof comment>
export type Draft = z.infer<typeof draft>
type Translate = ReturnType<typeof useGitDiffText>

export const order = (a: Point, b: Point) => a.index - b.index || a.number - b.number
export function ordered(note: Comment): [Point, Point] {
  return order(note.from,note.to) <= 0 ? [note.from,note.to] : [note.to,note.from]
}
export const reviewFile = (change:GitChange) => JSON.stringify([change.area,change.path,change.oldPath])
const prefix = (scope:string) => 'ns.git.review.v1.'+JSON.stringify([scope])+':'
export const reviewKey = (scope:string, file:string, revision:string) => prefix(scope)+JSON.stringify([file,revision])

// Git's optimistic concurrency token also tracks index metadata. Use the exact
// patch for durable identity, but always present the current token to the host.
export async function reviewRevision(diff:GitDiff) {
  if (diff.kind!=='patch' || !diff.patch) return ''
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(diff.patch))
  return Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,'0')).join('')
}

// Keep a fallback only for failed writes. Never store a patch or an excerpt.
const unsaved = new Map<string,string|null>()
export const reviewInMemory = (key:string) => unsaved.has(key)
export function writeReview(key:string, value:Draft) {
  const raw = value.comments.length || value.editor ? JSON.stringify(value) : null
  try {
    if (raw===null) localStorage.removeItem(key)
    else localStorage.setItem(key,raw)
    unsaved.delete(key)
    return true
  } catch {
    unsaved.set(key,raw)
    return false
  }
}
export function readReview(key:string):Draft {
  try {
    const raw = unsaved.has(key) ? unsaved.get(key) : localStorage.getItem(key)
    if (raw) {
      const parsed = draft.safeParse(JSON.parse(raw))
      if (parsed.success) return parsed.data
    }
  } catch { /* Corrupt or unavailable storage should not block a diff. */ }
  return {comments:[]}
}
const samePoint = (a:Point,b:Point) =>
  a.hunk===b.hunk && a.index===b.index && a.side===b.side && a.number===b.number

export function hasUnsavedEdit({comments,editor}:Draft) {
  if (!editor) return false
  const saved=comments.find(c=>c.id===editor.id)
  return !!saved && (saved.body!==editor.body || !samePoint(saved.from,editor.from) || !samePoint(saved.to,editor.to))
}

export function validAnchors(value:Draft, hunks:DiffHunk[]) {
  const valid = (p:Point) => hunks[p.hunk]?.lines.some(l=>l.index===p.index && l[p.side]===p.number)
  const matches = (c:Comment) => c.from.hunk===c.to.hunk && valid(c.from) && valid(c.to)
  return (!value.editor || matches(value.editor)) &&
    new Set(value.comments.map(c=>c.id)).size===value.comments.length &&
    value.comments.every(c=>c.body.trim() && matches(c))
}

export function listReviews(scope:string) {
  const start = prefix(scope)
  const keys = new Set(unsaved.keys())
  try {
    for (let i=0; i<localStorage.length; i++) {
      const key=localStorage.key(i)
      if (key?.startsWith(start)) keys.add(key)
    }
  } catch { /* Still list the window's in-memory drafts. */ }
  const entries: {file:string; key:string; count:number}[] = []
  for (const key of keys) {
    if (!key.startsWith(start)) continue
    try {
      const [file,revision]=JSON.parse(key.slice(start.length))
      if (typeof file!=='string' || !revision || key!==reviewKey(scope,file,revision)) continue
      const value=readReview(key)
      if (value.comments.length || value.editor?.body.trim()) entries.push({file,key,count:value.comments.length})
    } catch { /* Ignore unrelated or malformed keys. */ }
  }
  return entries
}

export const describe = (p:Point,t:Translate) => (p.side==='old' ? t('Old') : t('New')) + ' ' + p.number
export function label(note:Comment,t:Translate) {
  const [start,end]=ordered(note)
  if (start.side!==end.side) return describe(start,t)+' → '+describe(end,t)
  return describe(start,t)+(start.number===end.number ? '' : '–'+end.number)
}
export const reviewPath = (change:GitChange) =>
  change.oldPath && change.oldPath!==change.path ? change.oldPath+' → '+change.path : change.path

export function formatReview(change:GitChange, diff:GitDiff, value:Draft, t:Translate, mode?:DesktopGitMode) {
  const hunks = readDiffHunks(diff.patch || '')
  if (!value.comments.length || !validAnchors(value,hunks)) throw new Error('CONFLICT')
  const items = value.comments.map(note=>{
    const [start,end] = ordered(note)
    const hunk = hunks[start.hunk]
    const nearby = hunk.lines.filter(l=>l.index>=start.index-1 && l.index<=end.index+1)
    const sample = nearby.length > 12 ? [...nearby.slice(0,6),null,...nearby.slice(-6)] : nearby
    const excerpt = sample.map(l=>!l ? '…' :
      (l.type==='add'?'+':l.type==='delete'?'-':' ')+l.text.slice(0,240)+(l.text.length>240?'…':'')).join('\n')
    return label(note,t)+' · '+note.body+'\n'+hunk.header.slice(0,240)+'\n'+excerpt
  })
  const area = change.area==='staged' ? t('Staged') : change.area==='untracked' ? t('Untracked')
    : mode==='base' ? t('Committed') : mode==='all' ? t('All changes') : t('Working')
  return t('File review')+' · '+reviewPath(change)+' · '+area+' · '+change.version.slice(0,12)+'\n\n'+items.join('\n\n')
}

