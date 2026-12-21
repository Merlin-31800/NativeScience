import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Eye, EyeOff, File, Folder, LockKeyhole, RefreshCw, X } from 'lucide-react'
import { parentFilePath, remoteFilePathSchema, type RemoteDirectory, type RemoteFileEntry } from '@shared/remoteFiles'
import type { SourceFileApi, SourceError } from '@shared/sourceFiles'
import { useSourceText, sourceErrors } from './SourceFileText'

type ExplorerProps = {
  api: SourceFileApi
  workspace: string
  folder: string
  active: boolean
  images?: boolean
  selected?: string
  onDirectoryChange?: (path: string) => void
  browse: (path: string) => void
  open: (path: string) => void
}

const isImage = (name: string) => /\.(png|jpe?g|gif|webp)$/i.test(name)
const ignored = new Set(['.git','node_modules','vendor','build','dist','target','out','.next','.venv','__pycache__','coverage'])
const childOf = (entry: RemoteFileEntry, parent: string) =>
  entry.path === (parent ? parent + '/' : '') + entry.name &&
  !entry.name.includes('/') && !!entry.name && remoteFilePathSchema.safeParse(entry.path).success
const ancestors = (path: string) => {
  const parts: string[] = []
  for (let p = path; p; p = parentFilePath(p)) parts.push(p)
  return parts
}

type Results = { entries: RemoteFileEntry[]; limited: boolean; error?: SourceError }

// Each traversal stops at 96 directories, 128 pages or 100 results. An outstanding
// list IPC cannot be interrupted, so check cancellation before dispatch and on receipt.
async function search(api: SourceFileApi, workspace: string, query: string, showHidden: boolean, signal: AbortSignal, images?: boolean) {
  const todo: {path:string;cursor?:string}[] = [{path:''}]
  const seen = new Set([''])
  const result: Results = { entries:[],limited:false }
  let pages = 0
  while (todo.length && pages < 128 && result.entries.length < 100 && !signal.aborted) {
    const batch = todo.splice(0,Math.min(2,128-pages))
    pages += batch.length
    const replies = await Promise.all(batch.map(({path,cursor}) =>
      api.list({workspace,path,cursor,showHidden}).catch(()=>({ok:false as const,error:'IO' as const}))))
    if (signal.aborted) break
    for (const [index,reply] of replies.entries()) {
      const { path } = batch[index]
      if (!reply.ok) {
        if (!path) result.error = reply.error
        result.limited = true
        continue
      }
      if (reply.value.path !== path) { result.limited = true; continue }
      if (reply.value.limited) result.limited = true
      if (reply.value.nextCursor) todo.unshift({path,cursor:reply.value.nextCursor})
      for (const item of reply.value.entries) {
        if (item.protected || !childOf(item,path) || (!showHidden && item.name.startsWith('.'))) continue
        if (item.kind === 'directory' && !ignored.has(item.name.toLowerCase()) && !seen.has(item.path)) {
          if (seen.size >= 96) { result.limited = true; continue }
          seen.add(item.path)
          todo.push({path:item.path})
        } else if (item.kind === 'file' && (!images || isImage(item.name)) && item.name.toLowerCase().includes(query)) {
          if (result.entries.length >= 100) { result.limited = true; break }
          result.entries.push(item)
        }
      }
    }
  }
  result.limited ||= todo.length > 0
  return result
}

function SearchResults({api,workspace,query,hidden,open,images}: Pick<ExplorerProps,'images'|'api'|'workspace'|'open'> & {query:string;hidden:boolean}) {
  const t = useSourceText()
  const [result,setResult] = useState<Results>()
  useEffect(()=>{
    const controller = new AbortController()
    const timer = setTimeout(()=>{
      void search(api,workspace,query,hidden,controller.signal,images).then(results=>{
        if (!controller.signal.aborted) setResult(results)
      }).catch(()=>{ if (!controller.signal.aborted) setResult({entries:[],limited:false,error:'IO'}) })
    },200)
    return ()=>{clearTimeout(timer);controller.abort()}
  },[api,workspace,query,hidden,images])
  if (!result) return <p>{t('Searching files…')}</p>
  if (result.error) return <p role="alert">{t(sourceErrors[result.error])}</p>
  return <>
    {!result.entries.length && <p>{t('No matching files')}</p>}
    {result.entries.map(item=><button type="button" key={item.path} onClick={()=>open(item.path)} title={item.path}>
      <File /><span className="source-files-name"><span>{item.name}</span><small>{parentFilePath(item.path) || t('Workspace')}</small></span>
    </button>)}
    {result.limited && <p data-testid="source-search-limited">{t('Partial results. Some folders or files were not scanned.')}</p>}
  </>
}

type TreeProps = Pick<ExplorerProps,'api'|'workspace'|'open'|'selected'|'images'> & {
  path: string; depth: number; hidden: boolean; expanded: Set<string>
  updates: Map<string,number>; toggle: (path:string)=>void
}

function Directory(props:TreeProps) {
  const {api,workspace,path,depth,hidden,expanded,selected,open,updates,toggle} = props
  const t = useSourceText()
  const [page,setPage] = useState<RemoteDirectory>()
  const [error,setError] = useState<SourceError>()
  const serial = useRef(0)
  const version = updates.get(path)
  const refresh = useCallback(async (cursor?:string)=>{
    const id = ++serial.current
    try {
      const reply = await api.list({workspace,path,showHidden:hidden,cursor})
      if (serial.current !== id) return
      if (!reply.ok || reply.value.path !== path) {
        setPage(undefined)
        return setError(reply.ok?'IO':reply.error)
      }
      setError(undefined)
      const entries = reply.value.entries.filter(item=>childOf(item,path) && (!props.images || item.kind==='directory' || isImage(item.name)))
      setPage(prev=>({...reply.value,entries:cursor && prev ? [...prev.entries,...entries] : entries}))
    } catch { if (serial.current === id) setError('IO') }
  },[workspace,path,api,hidden,props.images])
  useEffect(()=>{
    void refresh()
    return ()=>{ serial.current++ }
  },[refresh,version])
  if (error) return <button type="button" onClick={()=>void refresh()}><RefreshCw />{t(sourceErrors[error])}</button>
  if (!page) return <p>{t('Loading')}</p>
  return <>
    {!page.entries.length && <p style={{paddingLeft:depth*14+6}}>{t('Empty folder')}</p>}
    {page.entries.map(item=>{
      const directory = item.kind==='directory'
      const locked = item.protected || (!directory && item.kind!=='file')
      const expandedHere = directory && !locked && expanded.has(item.path)
      return <div key={item.path}>
        <button type="button" data-depth={depth} style={{paddingLeft:5+depth*14}}
          disabled={locked} aria-expanded={directory ? expandedHere : undefined} aria-current={item.path===selected}
          title={locked?t('Unavailable or protected path'):item.path}
          onClick={()=>directory?toggle(item.path):open(item.path)}>
          {directory ? expandedHere ? <ChevronDown/> : <ChevronRight/> : <span className="source-tree-spacer"/>}
          {locked ? <LockKeyhole/> : directory ? <Folder/> : <File/>}
          <span className="source-files-name">{item.name}</span>
        </button>
        {expandedHere && <Directory {...props} depth={depth+1} path={item.path}/>}
      </div>
    })}
    {page.nextCursor && <button type="button" onClick={()=>void refresh(page.nextCursor)}>{t('Show more')}</button>}
    {page.limited && <p>{t('Directory scan limit reached.')}</p>}
  </>
}

export const SourceFileExplorer = memo(function SourceFileExplorer({api,workspace,active,images,selected,folder,browse,open,onDirectoryChange}:ExplorerProps) {
  const t = useSourceText()
  const [hidden,setHidden] = useState(false)
  const [filter,setFilter] = useState('')
  const [expanded,setExpanded] = useState(()=>new Set(ancestors(folder)))
  const [updates,setUpdates] = useState(new Map<string,number>())
  const [revision,setRevision] = useState(0)
  const query = filter.trim().toLowerCase()
  useEffect(()=>{
    if (folder) setExpanded(previous=>new Set([...previous,...ancestors(folder)]))
  },[folder])
  useEffect(()=>{
    if (!active) return
    let watching = true
    const off = api.watch({workspace,path:folder},()=>{
      if (!watching) return
      onDirectoryChange?.(folder)
      setUpdates(old=>new Map(old).set(folder,(old.get(folder)??0)+1))
    })
    return ()=>{ watching=false; off() }
  },[api,workspace,folder,active,onDirectoryChange])
  const toggle = (path:string)=>{
    const next = new Set(expanded)
    if (expanded.has(path)) {
      for (const other of next) if (other===path || other.startsWith(path+'/')) next.delete(other)
      if (folder===path || folder.startsWith(path+'/')) browse(parentFilePath(path))
    } else {
      next.add(path)
      browse(path)
    }
    setExpanded(next)
  }
  return <nav className="source-files-list" aria-label={t('Files')}>
    <div className="source-files-tools">
      <button type="button" title={t('Collapse folders')} className="source-files-name" onClick={()=>{browse('');setExpanded(new Set());setFilter('')}}>
        {t('Workspace')}
      </button>
      <button type="button" aria-pressed={hidden} title={t('Show hidden files')} onClick={()=>setHidden(!hidden)}>{hidden?<EyeOff/>:<Eye/>}</button>
      <button type="button" title={t('Refresh')} onClick={()=>setRevision(v=>v+1)}><RefreshCw/></button>
    </div>
    <div className="source-tree-search">
      <input type="search" aria-label={t('Find files in workspace')} placeholder={t('Find files in workspace')}
        value={filter} onChange={e=>setFilter(e.currentTarget.value)} onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();setFilter('')}}}/>
      {query && <button type="button" title={t('Cancel')} onClick={()=>setFilter('')}><X/></button>}
    </div>
    <div className="source-files-rows" key={String(hidden)+':'+revision}>
      {active && (query ? <SearchResults key={query} {...{api,workspace,hidden,query,open,images}}/> :
        <Directory {...{api,workspace,hidden,expanded,updates,toggle,selected,open,images}} path="" depth={0}/>)}
    </div>
  </nav>
})
