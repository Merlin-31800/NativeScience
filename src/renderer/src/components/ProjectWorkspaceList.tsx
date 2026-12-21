import React, { useRef, useState } from 'react'
import { Archive, ArchiveRestore, Check, ChevronRight, Folder, History, Layers, Pencil, Pin, PinOff, Plus } from 'lucide-react'
import type { ProjectRecord, WorkspaceCatalog, WorkspaceRecord } from '@shared/workspaceCatalog'
import { useWorkspaceText } from './ProjectWorkspaceText'

interface ListProps {
  catalog: WorkspaceCatalog
  activeId: string | null
  onSelect: (space: WorkspaceRecord | null) => void
  onArchive: (item: Item) => void
  onRename: (item: ProjectRecord | WorkspaceRecord) => void
  onCreate: (project: ProjectRecord) => void
  onHistory: (workspaceId: string) => void
  pendingApprovalCounts?: Record<string, number>
}

type Item = ProjectRecord | WorkspaceRecord
interface Arrangement { sort: string; pinned: string[]; order: string[] }
const keyOf = (item: Item) => ('root' in item ? 'project:' : 'space:') + item.id

function load(key: string): Arrangement {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Array.isArray(saved?.pinned) && Array.isArray(saved?.order) && ['manual', 'name', 'new'].includes(saved.sort)) return saved
  } catch { /* Ignore invalid preferences. */ }
  return { sort: 'manual', pinned: [], order: [] }
}

export function ProjectWorkspaceList({ catalog, activeId, onSelect, onArchive, onRename, onCreate, onHistory, pendingApprovalCounts }: ListProps) {
  const t = useWorkspaceText()
  const key = 'nexus_workspace_order:' + catalog.hostId
  const [prefs, setPrefs] = useState(() => load(key))
  const [query, setQuery] = useState('')
  const [archived, setArchived] = useState(false)
  const [collapsed, setCollapsed] = useState<string[]>([])
  const dragged = useRef<{ parent: string | null; id: string } | null>(null)
  const needle = query.trim().toLowerCase()
  const pinned = new Set(prefs.pinned)
  const order = new Map(prefs.order.map((id, index) => [id, index]))
  const approvals = new Map<string, number>()
  for (const [id, count] of Object.entries(pendingApprovalCounts ?? {})) {
    const spaceId = catalog.sessionWorkspaces[id]
    if (spaceId && count > 0) approvals.set(spaceId, (approvals.get(spaceId) ?? 0) + count)
  }
  const byProject = new Map<string, WorkspaceRecord[]>()
  for (const space of catalog.workspaces) {
    if (!!space.archivedAt !== archived) continue
    if (!byProject.has(space.projectId)) byProject.set(space.projectId, [])
    byProject.get(space.projectId)!.push(space)
  }

  function save(changes: Partial<Arrangement>) {
    const next = { ...prefs, ...changes }
    setPrefs(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* Session-only settings. */ }
  }

  function compare(a: Item, b: Item) {
    const first = keyOf(a), second = keyOf(b)
    if (pinned.has(first) !== pinned.has(second)) return pinned.has(first) ? -1 : 1
    if (prefs.sort === 'name') return a.name.localeCompare(b.name)
    if (prefs.sort === 'new') return b.createdAt - a.createdAt
    return (order.get(first) ?? Infinity) - (order.get(second) ?? Infinity)
  }

  const projects = catalog.projects.filter(p => archived || !p.archivedAt).sort(compare).map(project => {
    const match = project.name.toLowerCase().includes(needle) || project.root.toLowerCase().includes(needle)
    const spaces = (byProject.get(project.id) ?? []).filter(space => match ||
      [space.name, space.path, space.branch].some(value => value?.toLowerCase().includes(needle))).sort(compare)
    return { project, spaces, match }
  }).filter(({ project, spaces, match }) => spaces.length || ((!archived || project.archivedAt) && match))
  const projectOrder = projects.map(p => p.project)

  // Reordering is local to one host and one sibling group; it never reparents a workspace.
  function drag(item: Item, siblings: Item[]): React.HTMLAttributes<HTMLDivElement> {
    if (archived || needle || prefs.sort !== 'manual') return {}
    const id = keyOf(item)
    const parent = 'root' in item ? null : item.projectId
    const accepts = () => {
      const from = dragged.current
      return from && from.parent === parent && from.id !== id && pinned.has(from.id) === pinned.has(id)
    }
    return {
      draggable: true,
      onDragStart(e) {
        dragged.current = { parent, id }
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('application/x-ns-order', id)
      },
      onDragOver(e) { if (accepts()) e.preventDefault() },
      onDrop(e) {
        if (!accepts()) return
        e.preventDefault()
        const keys = siblings.map(keyOf)
        const from = keys.indexOf(dragged.current!.id)
        if (from < 0) return
        const to = keys.indexOf(id)
        const [source] = keys.splice(from, 1)
        keys.splice(to, 0, source)
        save({ order: [...keys, ...prefs.order.filter(k => !keys.includes(k))] })
        dragged.current = null
      },
      onDragEnd() { dragged.current = null }
    }
  }

  function tools(item: Item) {
    const id = keyOf(item)
    const isPinned = pinned.has(id)
    return <>
      <button className="ns-icon" aria-label={t(isPinned ? 'Unpin' : 'Pin') + ' ' + item.name}
        data-fixed={isPinned} onClick={() => save({ pinned: isPinned ? prefs.pinned.filter(k => k !== id) : [id, ...prefs.pinned] })}>
        {isPinned ? <PinOff /> : <Pin />}
      </button>
      <button className="ns-icon" aria-label={t('Rename') + ' ' + item.name} onClick={() => onRename(item)}><Pencil /></button>
    </>
  }

  return <>
    <div className="ns-ws-line">
      <input type="search" autoFocus aria-label={t('Search projects and workspaces')} placeholder={t('Search projects and workspaces')}
        value={query} onChange={e => setQuery(e.target.value)} />
      <select aria-label={t('Sort by')} value={prefs.sort} onChange={e => save({ sort: e.target.value })}>
        <option value="manual">{t('Custom order')}</option>
        <option value="name">{t('Name')}</option>
        <option value="new">{t('Newest first')}</option>
      </select>
    </div>
    <div className="ns-ws-line">
      <button aria-pressed={!archived} onClick={() => setArchived(false)}>{t('Active')}</button>
      <button aria-pressed={archived} onClick={() => setArchived(true)}>{t('Archived')}</button>
    </div>
    <div className="ns-ws-tree">
      {!archived && !needle && <div className="ns-ws-row">
        <button aria-current={activeId === null} onClick={() => onSelect(null)}>
          <Layers />{t('All chats')}{activeId === null && <Check />}
        </button>
      </div>}
      {!projects.length && <p>{!catalog.projects.length ? t('Select a project folder to get started.') : t('No results')}</p>}
      {projects.map(({ project, spaces }) => {
        const expanded = !!needle || !collapsed.includes(project.id)
        return <section key={project.id}>
          <div className="ns-ws-row" data-project-id={project.id} {...drag(project, projectOrder)}>
            <button title={project.root} aria-expanded={expanded} onClick={() => setCollapsed(expanded
              ? [...collapsed, project.id] : collapsed.filter(k => k !== project.id))}>
              <ChevronRight className={expanded ? 'rotate-90' : ''} />
              <span className="truncate">{project.name}</span>
            </button>
            {!archived && <>
              {tools(project)}
              {!byProject.has(project.id) && <button className="ns-icon" aria-label={t('Archive') + ' ' + project.name}
                onClick={() => onArchive(project)}><Archive /></button>}
              <button className="ns-icon" data-fixed aria-label={t('New workspace') + ' ' + project.name}
                onClick={() => onCreate(project)}><Plus /></button>
            </>}
            {project.archivedAt && <button className="ns-icon" data-fixed aria-label={t('Restore') + ' ' + project.name}
              onClick={() => onArchive(project)}><ArchiveRestore /></button>}
          </div>
          {expanded && spaces.map(space => (
            <div className="ns-ws-row ns-ws-child" key={space.id} data-workspace-id={space.id} {...drag(space, spaces)}>
              <button title={space.path} aria-label={space.name} aria-current={space.id === activeId}
                disabled={archived} onClick={() => onSelect(space)}>
                <Folder /><span className="truncate">{space.name}</span>
                {space.branch && <small className="truncate">{space.branch}</small>}
                {approvals.has(space.id) && <small title={t('Waiting for approval')}>{approvals.get(space.id)}</small>}
                {space.id === activeId && <Check />}
              </button>
              {!archived && tools(space)}
              <button className="ns-icon" data-fixed={archived} title={t('View chat history')}
                aria-label={t('View chat history') + ' ' + space.name} onClick={() => onHistory(space.id)}>
                <History />
              </button>
              <button className="ns-icon" data-fixed={archived}
                disabled={!!project.archivedAt}
                aria-label={t(archived ? 'Restore' : 'Archive') + ' ' + space.name} onClick={() => onArchive(space)}>
                {archived ? <ArchiveRestore /> : <Archive />}
              </button>
            </div>
          ))}
        </section>
      })}
    </div>
  </>
}
