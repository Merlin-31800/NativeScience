import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { closeGuards } from '../workspace/layout-store'
import { FolderOpen, Copy, Files, ListOrdered, MessageSquarePlus, RotateCw, Save, WrapText, X } from 'lucide-react'
import { FILE_TEXT_LIMIT, parentFilePath } from '@shared/remoteFiles'
import { SOURCE_COPY_LIMIT, SOURCE_EDIT_LIMIT, type SourceFile, type SourceFileApi } from '@shared/sourceFiles'
import { AUTOSAVE_DELAY_MS, SourceFileBuffer } from './sourceFileBuffer'
import { SourceFileExplorer } from './SourceFileExplorer'
import { SourceFilePreview } from './SourceFilePreview'
import { SourceFileEditor } from './SourceFileEditor'
import { SourceFileImage } from './SourceFileImage'
import { sourceErrors, useSourceText } from './SourceFileText'
import './SourceFilePanel.css'

export type SourceSelection = { workspace: string; workspaceId?: string; path: string; directory: boolean; line?: number }
type Props = { tabId?: string; images?: boolean; onPath?: (path?: string) => void; workspace: string; workspaceId?: string; active: boolean; selection?: SourceSelection }

export function SourceFilePanel(props: Props) {
  const drafts = useRef(new Map<string, SourceFileBuffer>())
  const scope = JSON.stringify([props.workspaceId, props.workspace])
  const t = useSourceText()
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (drafts.current.size && !window.confirm(t('Discard unsaved changes?'))) {
        event.preventDefault()
        event.returnValue = true
      }
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [t])
  useEffect(() => {
    const id = props.tabId
    if (!id) return
    closeGuards.set(id, () => !drafts.current.size || window.confirm(t('Discard unsaved changes?')))
    return () => { closeGuards.delete(id) }
  }, [props.tabId,t])
  const api = window.electronAPI?.sourceFiles
  return <section className="source-files" data-testid="source-files" hidden={!props.active}>
    {props.workspace && api
      ? <WorkspaceFiles key={scope} {...props} scope={scope} api={api} drafts={drafts.current} />
      : <p>{t('Select a workspace to browse files.')}</p>}
  </section>
}

function WorkspaceFiles({ workspace, workspaceId, active, images, onPath, tabId, selection, api, drafts, scope }: Props & { api: SourceFileApi; drafts: Map<string, SourceFileBuffer>; scope: string }) {
  const t = useSourceText()
  const [buffer] = useState(() => drafts.get(scope) ?? new SourceFileBuffer(api, workspace, current => {
    if (current) drafts.set(scope, current)
    else drafts.delete(scope)
  }))
  const { file, draft, dirty, saving, saved, composition, destination, error: saveError, disk } =
    useSyncExternalStore(buffer.subscribe, buffer.snapshot)
  const [treeOpen, setTreeOpen] = useState(false)
  useEffect(() => { onPath?.(file?.path) }, [file?.path,onPath])
  const [folder, setFolder] = useState(() => parentFilePath(file?.path ?? ''))
  const [notice, setNotice] = useState('')
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<string>()
  const [previewOpen, setShowPreview] = useState(false)
  const [numbers, setNumbers] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [jump, setJump] = useState<{line:number}>()
  const lastSelection = useRef<SourceSelection | undefined>(undefined)
  const pending = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; buffer.compose(undefined) }
  }, [buffer])
  const wasActive = useRef(active)
  useEffect(() => {
    // Only one directory is watched, and the watch is suspended while hidden.
    const checkCleanFile = () => {
      const current = buffer.snapshot()
      if (pending.current || current.dirty || current.saving || current.composition !== undefined ||
          current.destination !== undefined || current.file?.kind !== 'text') return
      void buffer.checkDisk(parentFilePath(current.file.path))
    }
    if (active && !wasActive.current) checkCleanFile()
    wasActive.current = active
    if (!active) return
    window.addEventListener('focus', checkCleanFile)
    return () => window.removeEventListener('focus', checkCleanFile)
  }, [active, buffer])
  const composing = composition !== undefined
  const canSave = file?.kind === 'text' && file.editable
  const canDiscard = () => !dirty || window.confirm(t('Discard unsaved changes?'))
  useEffect(() => {
    if (!canSave || !dirty || busy || saving || composing || saveError || disk || destination !== undefined) return
    const timer = setTimeout(() => { void buffer.save() }, AUTOSAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [buffer, canSave, draft, dirty, busy, saving, composing, saveError, disk, destination])

  const update = (text: string) => {
    if (!canSave || pending.current) return
    if (composing) buffer.compose(text)
    else buffer.edit(text)
    setNotice('')
  }
  const changeFile = (next?: SourceFile) => {
    if (!alive.current) return
    buffer.load(next)
    setTreeOpen(false)
    setPreview(undefined)
    setShowPreview(false)
    setJump(undefined)
    setNotice('')
  }
  const error = (message: string) => { setFailed(true); setNotice(message) }
  const run = async (task: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setNotice('')
    setFailed(false)
    try { await task() } catch { error(t(sourceErrors.IO)) }
    finally { pending.current = false; setBusy(false) }
  }
  const locate = (line?: number) => {
    if (line === undefined || !Number.isSafeInteger(line) || line < 1) return
    setShowPreview(false)
    setWrap(false)
    setNumbers(true)
    setJump({line})
  }
  const open = (path: string, line?: number) => {
    if (pending.current || composing) return
    const discard = path === file?.path || !!disk || !!saveError || destination !== undefined
    if (discard && (saving || !canDiscard())) return
    void run(async () => {
      if (!discard && (dirty || saving) && !await buffer.save()) return
      if (!alive.current) return
      const reply = await api.read({ workspace, path })
      if (!reply.ok) return error(t(sourceErrors[reply.error]))
      changeFile(reply.value)
      setFolder(parentFilePath(path))
      if (reply.value.kind === 'text') locate(line)
    })
  }
  const openRef = useRef(open)
  openRef.current = open
  const openFromTree = useCallback((path: string) => {
    if (file?.path !== path) openRef.current(path)
    else if (!pending.current) void buffer.checkDisk(parentFilePath(path))
  }, [buffer, file?.path])
  useEffect(() => {
    if (!active || busy || composing || !selection || selection.workspace !== workspace ||
        selection.workspaceId !== workspaceId || lastSelection.current === selection) return
    lastSelection.current = selection
    if (selection.directory) setFolder(selection.path)
    else if (file?.path !== selection.path) open(selection.path, selection.line)
    else if (file.kind === 'text') locate(selection.line)
  })
  const save = () => {
    if (!canSave || pending.current || composing || disk || destination !== undefined) return
    setNotice('')
    void buffer.save()
  }
  const saveAs = (path: string) => {
    void run(async () => {
      if (!await buffer.save(path) || !alive.current) return
      setFolder(parentFilePath(path))
      setPreview(undefined)
      setShowPreview(false)
      setJump(undefined)
    })
  }
  const copy = (path: string) => {
    if (!file) return
    void run(async () => {
      const result = await api.copy({ workspace, path: file.path, destination: path })
      if (!result.ok) return error(t(sourceErrors[result.error]))
      if (!alive.current) return
      buffer.setDestination(undefined)
      setNotice(t('Copy saved'))
    })
  }
  const formatted = file?.kind === 'text' && /\.(md|markdown|html?)$/i.test(file.path)
  // A watcher can replace the document while the preview is open. Enforce the
  // byte limit before rendering, so the parser never sees an oversized update.
  const canPreview = formatted && file.bytes <= FILE_TEXT_LIMIT
  const showPreview = previewOpen && canPreview
  useEffect(() => {
    if (disk || !canPreview) setShowPreview(false)
  }, [disk, canPreview])
  return <>
    <SourceFileExplorer images={images} api={api} workspace={workspace} active={active} selected={file?.path}
      folder={folder} browse={setFolder} open={openFromTree} onDirectoryChange={buffer.checkDisk} />
    <div className="source-files-body" data-selected-file={file?.path} data-tree-open={treeOpen}
      onCompositionStart={event => {
        if (canSave && event.target instanceof HTMLTextAreaElement) buffer.compose(event.target.value)
      }}
      onCompositionEnd={event => {
        if (composing && event.target instanceof HTMLTextAreaElement) {
          buffer.compose(undefined)
          buffer.edit(event.target.value)
        }
      }}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          save()
        }
      }}>
      {file && <>
        <div className="source-files-tools">
          {tabId && <button type="button" data-testid="toggle-file-tree" aria-pressed={treeOpen} title={t('Files')} onClick={() => setTreeOpen(v=>!v)}><FolderOpen/></button>}
          <span title={file.path} className="source-files-name">{file.path}</span>
          <small>{file.bytes.toLocaleString()} B</small>
          <button type="button" title={t('Add to chat')} data-testid="source-file-chat" onClick={()=>{
            const unhandled = window.dispatchEvent(new CustomEvent('nexus-review-draft',{detail:{text:file.path},cancelable:true}))
            setFailed(unhandled)
            setNotice(unhandled?t('Switch to a chat first.'):t('Path added to draft.'))
          }}><MessageSquarePlus/></button>
          <button type="button" title={t('Copy path')} onClick={() => void run(async () => {
            await navigator.clipboard.writeText(file.path)
            setNotice(t('Path copied'))
          })}><Copy /></button>
          <button type="button" title={t('Reload from disk')} data-testid="source-file-reload" disabled={busy || saving || composing} onClick={() => open(file.path)}><RotateCw /></button>
          <button type="button" title={t('Close file')} data-testid="source-file-close" disabled={busy || saving || composing} onClick={() => { if (canDiscard()) changeFile() }}><X /></button>
        </div>
        <div className="source-files-tools source-files-actions">
          {canPreview && <>
            <button type="button" aria-pressed={!showPreview} onClick={() => setShowPreview(false)}>{t('Source')}</button>
            <button type="button" aria-pressed={showPreview} data-testid="source-file-preview" onClick={() => {
              if (new TextEncoder().encode(draft).byteLength > FILE_TEXT_LIMIT) return error(t('Formatted preview is limited to 256 KiB.'))
              setPreview(draft)
              setShowPreview(true)
            }}>{t('Preview')}</button>
          </>}
          {file.kind === 'text' && !showPreview && <>
            <button type="button" title={t('Line numbers without wrapping')} data-testid="source-file-numbers"
              aria-pressed={numbers} onClick={()=>{setNumbers(!numbers);setWrap(false)}}><ListOrdered/></button>
            <button type="button" title={t('Wrap long lines without numbers')} data-testid="source-file-wrap"
              aria-pressed={wrap} onClick={()=>{setWrap(!wrap);setNumbers(false)}}><WrapText/></button>
          </>}
          {saving ? <span role="status">{t('Saving…')}</span>
            : dirty ? <span className="source-files-dirty">{t('Unsaved draft')}</span>
            : saved && !notice && !busy && <span role="status">{t('Saved')}</span>}
          {!canSave && <span>{file.kind === 'text' && file.bytes > SOURCE_EDIT_LIMIT ? t('Text over 1 MiB is read only.') : t('Read only')}</span>}
          <span className="source-files-space" />
          {canSave && <button type="button" disabled={!dirty || busy || saving || composing || !!disk || destination !== undefined} onClick={save}><Save />{t('Save')}</button>}
          <button type="button" disabled={busy || saving || composing || file.bytes > SOURCE_COPY_LIMIT} title={file.bytes > SOURCE_COPY_LIMIT ? t('Copy limit is 16 MiB.') : undefined}
            onClick={() => buffer.setDestination(file.path.replace(/(\.[^./]+)?$/, '-copy$1'))}>
            <Files />{canSave ? t('Save as') : t('Copy file')}
          </button>
        </div>
        {destination !== undefined && <form className="source-files-tools" onSubmit={e => {
          e.preventDefault()
          if (saving || !destination) return
          if (dirty || (disk && canSave)) saveAs(destination)
          else copy(destination)
        }}>
          <input autoFocus required disabled={busy || saving} aria-label={t('New path relative to the workspace')} placeholder={t('New path relative to the workspace')}
            value={destination} onChange={e => buffer.setDestination(e.currentTarget.value)} />
          <button type="submit" disabled={busy || saving}>{t('Save a copy')}</button>
          <button type="button" disabled={busy || saving} onClick={() => buffer.setDestination(undefined)}>{t('Cancel')}</button>
        </form>}
      </>}
      {notice && <p role={failed ? 'alert' : 'status'}>{notice}</p>}
      {saveError && <p role="alert">{t(sourceErrors[saveError])}</p>}
      {disk && <p role="alert">{t('The file changed on disk. Compare your draft or save it under a new name.')}</p>}
      {busy && !saving && <p role="status">{t('Loading')}</p>}
      {!file && !busy && !notice && <p>{t('Open a file to view its contents.')}</p>}
      {file?.kind === 'image' && <SourceFileImage key={file.path} file={file}/>}
      {file?.kind === 'unsupported' && <p>{file.reason === 'large' ? t('Preview limit is 2 MiB.') : t('Unsupported image, binary file or non-UTF-8 text.')}</p>}
      {file?.kind === 'text' && <>
        {formatted && file.bytes > FILE_TEXT_LIMIT && <p>{t('Formatted preview is limited to 256 KiB.')}</p>}
        <SourceFileEditor key={file.path} path={file.path} draft={composition ?? draft} change={update} readOnly={!file.editable || busy}
          hidden={showPreview} numbers={numbers} wrap={wrap} jump={jump} />
        {canPreview && preview !== undefined && <SourceFilePreview path={file.path} draft={showPreview && !dirty ? draft : preview} visible={showPreview} />}
        {disk && !showPreview && <><p>{t('Disk version')}</p>
          <pre>{!disk.ok ? t(sourceErrors[disk.error]) : disk.value.kind === 'text'
            ? disk.value.content : t('Preview unavailable.')}</pre></>}
      </>}
    </div>
  </>
}
