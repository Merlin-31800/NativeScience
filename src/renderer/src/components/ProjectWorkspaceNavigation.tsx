import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, FolderPlus, Layers, Plus, X } from 'lucide-react'
import type { ProjectRecord, WorkspaceCatalog, WorkspaceRecord } from '@shared/workspaceCatalog'
import type { SessionSummary } from '@shared/types'
import { useWorkspaceCatalog } from '../stores/workspaceCatalog'
import { ProjectWorkspaceList } from './ProjectWorkspaceList'
import { ProjectWorkspaceHistory, type HistoryTarget } from './ProjectWorkspaceHistory'
import { useWorkspaceText } from './ProjectWorkspaceText'
import './ProjectWorkspace.css'

interface Props {
  path?: string
  request: { session?: SessionSummary } | null
  onSelect: (space: WorkspaceRecord | null) => void
  pendingApprovalCounts?: Record<string, number>
}

type View = 'browse' | 'create' | ProjectRecord | WorkspaceRecord | SessionSummary
  | { archive: WorkspaceRecord } | { history: HistoryTarget }

export function ProjectWorkspaceNavigation({ path, request, onSelect, pendingApprovalCounts }: Props) {
  const t = useWorkspaceText()
  const { catalog, activeWorkspaceId, apply, select, refresh, refreshFailed } = useWorkspaceCatalog()
  const [view, setView] = useState<View | null>(null)
  const [projectId, setProjectId] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const visible = !!view

  useEffect(() => {
    if (request) setView(request.session ?? 'browse')
  }, [request])

  useLayoutEffect(() => {
    function history(event: Event) {
      const detail = (event as CustomEvent<HistoryTarget>).detail
      if (pending.current || !detail || typeof detail.workspaceId !== 'string') return
      if (detail.sessionId !== undefined && typeof detail.sessionId !== 'string') return
      if (!useWorkspaceCatalog.getState().catalog?.workspaces.some(w => w.id === detail.workspaceId)) return
      setError('')
      setView({ history: { workspaceId: detail.workspaceId, sessionId: detail.sessionId } })
    }
    window.addEventListener('nexus-workspace-history', history)
    return () => window.removeEventListener('nexus-workspace-history', history)
  }, [])

  useLayoutEffect(() => {
    const node = dialog.current
    if (!visible || !node) return
    node.showModal()
    node.querySelector<HTMLInputElement>('input')?.focus()
    return () => node.close()
  }, [visible])

  const projects = catalog?.projects.filter(p => !p.archivedAt) ?? []
  const current = catalog?.workspaces.find(w => w.id === activeWorkspaceId)
  function navigate(next: View | null) {
    setError('')
    if (!next) setProjectId('')
    setView(next)
  }

  function create(project?: ProjectRecord) {
    const selected = project ?? projects.find(p => p.id === projectId)
    setProjectId(selected?.id ?? current?.projectId ?? projects.find(p => p.root === path)?.id ?? projects[0]?.id ?? '')
    navigate('create')
  }

  function choose(space: WorkspaceRecord | null) {
    select(space?.id ?? null)
    onSelect(space)
    navigate(null)
  }

  async function run(task: () => Promise<void>) {
    if (pending.current) return
    pending.current = true
    setError('')
    setBusy(true)
    try {
      await task()
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : ''
      if (message.includes('Workspace directory unavailable')) setError(t('Restore the missing folder at its original path before retrying.'))
      else if (message.includes('Close running terminals')) setError(t('Close running terminals before archiving.'))
      else if (message.includes('is busy')) setError(t('Wait for the current task to finish and try again.'))
      else if (message.includes('Worktree has uncommitted')) setError(t('Save your changes and clean the worktree before archiving.'))
      else if (message.includes('Worktree is locked')) setError(t('The worktree is locked.'))
      else setError(t('Could not update the workspace.') + ' ' + message)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  function addProject() {
    void run(async () => {
      const root = await window.electronAPI.pickFolder?.()
      if (!root) return
      const result = await apply({ type: 'project.add', root })
      const added = result.projects.find(p => !p.archivedAt && p.root === root)
      if (added) setProjectId(added.id)
    })
  }

  function archive(record: ProjectRecord | WorkspaceRecord, confirmed = false) {
    if ('isolation' in record && record.isolation !== 'local' && !record.archivedAt && !confirmed) {
      navigate({ archive: record })
      return
    }
    void run(async () => {
      if ('root' in record) {
        await apply({ type: 'project.archive', projectId: record.id, archived: !record.archivedAt })
      } else {
        await apply({ type: 'workspace.archive', workspaceId: record.id, archived: !record.archivedAt })
        if (activeWorkspaceId === record.id) onSelect(null)
      }
      if (confirmed) navigate('browse')
    })
  }

  function rename(record: ProjectRecord | WorkspaceRecord, name: string) {
    void run(async () => {
      if ('root' in record) await apply({ type: 'project.rename', projectId: record.id, name })
      else await apply({ type: 'workspace.rename', workspaceId: record.id, name })
      navigate('browse')
    })
  }

  const title = view === 'create' ? t('New workspace') : view === 'browse' ? t('Projects and workspaces')
    : view && 'history' in view ? t('View chat history')
    : view && 'workspacePath' in view ? t('Move chat')
      : view && 'archive' in view ? t('Archive workspace?') : t('Rename')
  return <>
    {refreshFailed && <div className="ns-ws-error" role="alert">
      {t('Could not refresh workspaces.')} <button onClick={() => void refresh()}>{t('Retry')}</button>
    </div>}
    {catalog && <div className="ns-ws-trigger">
      <button data-testid="workspace-switcher" className="ns-folder" aria-haspopup="dialog"
        title={current?.path ?? t('Projects and workspaces')} onClick={() => navigate('browse')}>
        <Layers /><span className="truncate">{current?.name ?? t('All chats')}</span><ChevronDown />
      </button>
      <button data-testid="workspace-new" className="ns-icon" title={t('New workspace')} onClick={() => create()}><Plus /></button>
    </div>}
    {view && catalog && <dialog ref={dialog} className="ns-ws-dialog" aria-label={title}
      onKeyDown={event => { if (typeof view === 'object' && 'history' in view) event.stopPropagation() }}
      onCancel={e => { e.preventDefault(); if (!pending.current) navigate(null) }}
      onClick={e => { if (!pending.current && e.target === e.currentTarget) navigate(null) }}>
      <fieldset disabled={busy} aria-busy={busy}>
        <header>
          <h2>{title}</h2>
          <button type="button" className="ns-icon" aria-label={t('Close')} onClick={() => navigate(null)}><X /></button>
        </header>
        {view === 'browse' ? <>
          <ProjectWorkspaceList catalog={catalog} activeId={activeWorkspaceId} onSelect={choose}
            onHistory={workspaceId => navigate({ history: { workspaceId } })}
            onArchive={archive} onRename={navigate} onCreate={create} pendingApprovalCounts={pendingApprovalCounts} />
          <footer>
            <button onClick={addProject}><FolderPlus />{t('Add project')}</button>
            <button className="ns-ws-primary" onClick={() => create()}><Plus />{t('New workspace')}</button>
          </footer>
        </> : view === 'create' ?
          <CreateWorkspace projects={projects} projectId={projectId} changeProject={setProjectId}
            addProject={addProject} run={run} choose={choose} cancel={() => navigate(null)} />
          : 'history' in view ?
            <ProjectWorkspaceHistory key={view.history.workspaceId + ':' + (view.history.sessionId ?? '')}
              catalog={catalog} target={view.history} back={() => navigate('browse')} />
          : 'archive' in view ? <>
            <p>{view.archive.name}</p>
            <p>{view.archive.path}</p>
            <p>{t('Archiving may remove a managed worktree if no other workspace uses it. The branch and chat history are kept.')}</p>
            <footer>
              <button autoFocus onClick={() => navigate('browse')}>{t('Cancel')}</button>
              <button className="ns-ws-primary" onClick={() => archive(view.archive, true)}>{t('Archive')}</button>
            </footer>
          </> : 'workspacePath' in view ?
            <MoveChat session={view} catalog={catalog} run={run} close={() => navigate(null)} />
            : <RenameWorkspace record={view} rename={rename} cancel={() => navigate('browse')} />}
        {error && <p role="alert" className="ns-ws-error">{error}</p>}
      </fieldset>
    </dialog>}
  </>
}

function MoveChat({ session, catalog, run, close }: {
  session: SessionSummary
  catalog: WorkspaceCatalog
  run: (operation: () => Promise<void>) => Promise<void>
  close: () => void
}) {
  const t = useWorkspaceText()
  const source = catalog.sessionWorkspaces[session.id] ?? session.workspaceId
  const projects = new Set(catalog.projects.filter(p => !p.archivedAt).map(p => p.id))
  const targets = catalog.workspaces.filter(w => !w.archivedAt && w.id !== source &&
    projects.has(w.projectId) && w.path === session.workspacePath)
  const [id, setId] = useState(targets[0]?.id)
  function move(e: React.FormEvent) {
    e.preventDefault()
    if (!targets.some(w => w.id === id)) return
    void run(async () => {
      await useWorkspaceCatalog.getState().apply({ type: 'session.move', workspaceId: id, sessionId: session.id })
      window.dispatchEvent(new Event('nexus-sessions-changed'))
      close()
    })
  }
  return <form onSubmit={move}>
    <p>{session.title}</p>
    {targets.length ? <>
      <label>{t('Destination workspace')}
        <select autoFocus value={id} onChange={e => setId(e.target.value)}>
          {targets.map(w => <option value={w.id} key={w.id}>{w.name}</option>)}
        </select>
      </label>
      <p>{t('You can move this chat to another workspace in the same folder.')}</p>
    </> : <p>{t('No other workspaces use this folder.')}</p>}
    <footer>
      <button type="button" onClick={close}>{t('Cancel')}</button>
      <button className="ns-ws-primary" disabled={!targets.some(w => w.id === id)}>{t('Move')}</button>
    </footer>
  </form>
}

function RenameWorkspace({ record, rename, cancel }: {
  record: ProjectRecord | WorkspaceRecord
  rename: (record: ProjectRecord | WorkspaceRecord, name: string) => void
  cancel: () => void
}) {
  const t = useWorkspaceText()
  const [name, setName] = useState(record.name)
  return <form onSubmit={e => { e.preventDefault(); if (name.trim()) rename(record, name.trim()) }}>
    <label>{'root' in record ? t('Project name') : t('Workspace name')}
      <input autoFocus maxLength={160} value={name} onChange={e => setName(e.target.value)} />
    </label>
    <footer>
      <button type="button" onClick={cancel}>{t('Cancel')}</button>
      <button className="ns-ws-primary" disabled={!name.trim()}>{t('Save')}</button>
    </footer>
  </form>
}

interface CreateProps {
  projects: ProjectRecord[]
  projectId: string
  changeProject: (id: string) => void
  addProject: () => void
  run: (operation: () => Promise<void>) => Promise<void>
  choose: (space: WorkspaceRecord) => void
  cancel: () => void
}

function CreateWorkspace({ projects, projectId, changeProject, addProject, run, choose, cancel }: CreateProps) {
  const t = useWorkspaceText()
  const { catalog, apply } = useWorkspaceCatalog()
  const [isolation, setIsolation] = useState<WorkspaceRecord['isolation']>('local')
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [branch, setBranch] = useState('')
  const [base, setBase] = useState('')
  const request = useRef<{ key: string; id: string } | null>(null)
  const project = projects.find(p => p.id === projectId)
  const suggestedName = useMemo(() => {
    if (!project || isolation !== 'local') return undefined
    const names = new Set(catalog?.workspaces.filter(w => w.projectId === project.id && !w.archivedAt).map(w => w.name))
    const base = project.name.slice(0, 150)
    let result = base
    for (let n = 2; names.has(result); n++) result = base + ' ' + n
    return result
  }, [catalog, isolation, project])
  const valid = project && (isolation === 'existing' ? path : isolation === 'worktree' ? branch.trim() : true)

  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!valid) return
    void run(async () => {
      const fields = {
        projectId, isolation, name: name.trim() || suggestedName,
        ...(isolation === 'existing' ? { path } : {}),
        ...(isolation === 'worktree' ? { branch: branch.trim(), base: base.trim() || undefined } : {})
      }
      const key = JSON.stringify(fields)
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() }
      const requestId = request.current.id
      const result = await apply({ type: 'workspace.create', requestId, ...fields })
      const created = result.workspaces.find(w => w.projectId === projectId && w.requestId === requestId && !w.archivedAt)
      if (!created) throw new Error()
      choose(created)
    })
  }

  return <form onSubmit={submit}>
    <div className="ns-ws-line">
      {projects.length > 0 && <select aria-label={t('Project')} value={projectId} onChange={e => changeProject(e.target.value)}>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
      <button type="button" onClick={addProject}><FolderPlus />{t('Add project')}</button>
    </div>
    <p>{project?.root ?? t('Select a project folder to get started.')}</p>
    <label>{t('Workspace name')}
      <input autoFocus maxLength={160} value={name} placeholder={suggestedName} onChange={e => setName(e.target.value)} />
    </label>
    <label>{t('Workspace type')}
      <select value={isolation} onChange={e => setIsolation(e.target.value as WorkspaceRecord['isolation'])}>
        <option value="local">{t('Project folder')}</option>
        <option value="existing">{t('Existing worktree')}</option>
        <option value="worktree">{t('New worktree')}</option>
      </select>
    </label>
    {isolation === 'local' && <p>{t('Workspaces in this folder share files but keep separate chats.')}</p>}
    {isolation === 'existing' && <div className="ns-ws-line">
      <button type="button" onClick={() => void run(async () => {
        const selected = await window.electronAPI.pickFolder?.()
        if (selected) setPath(selected)
      })}>{t('Choose folder')}</button>
      <p>{path}</p>
    </div>}
    {isolation === 'worktree' && <>
      <label>{t('Base branch or commit')}<input value={base} onChange={e => setBase(e.target.value)} /></label>
      <label>{t('New branch')}<input value={branch} onChange={e => setBranch(e.target.value)} /></label>
    </>}
    <footer>
      <button type="button" onClick={cancel}>{t('Cancel')}</button>
      <button className="ns-ws-primary" disabled={!valid}>{t('Create')}</button>
    </footer>
  </form>
}
