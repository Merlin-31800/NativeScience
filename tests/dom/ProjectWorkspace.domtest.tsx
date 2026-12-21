// @vitest-environment happy-dom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render as renderUI, screen, waitFor, within } from '@testing-library/react'
import { I18nProvider } from '../../src/renderer/src/i18n'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import { useWorkspaceCatalog as store } from '../../src/renderer/src/stores/workspaceCatalog'
import type { WorkspaceAction, WorkspaceCatalog } from '../../src/shared/workspaceCatalog'
import type { SessionRecord } from '../../src/shared/types'

const root = 'C:\\research'
const project = { id: 'p1', root, name: 'Papers', projectKey: 'papers', createdAt: 1 }
const space = { id: 'a', name: 'Notes', projectId: 'p1', path: root, createdAt: 1, isolation: 'local' as const }
const initial: WorkspaceCatalog = {
  hostId: 'device-1', projects: [project],
  workspaces: [space, { ...space, id: 'b', name: 'Figures' }, { ...space, id: 'c', name: 'Retired', archivedAt: 2 }],
  sessionWorkspaces: { 's1': 'a', 's2': 'b', 's3': 'c' }
}
const sessions = ['Paper notes', 'Image draft', 'Old result', 'Legacy chat'].map((title, index) => ({
  id: 's' + (index + 1), title, workspacePath: root, messageCount: 1, createdAt: 1, updatedAt: 2
}))
const catalog = vi.fn<() => Promise<WorkspaceCatalog>>()
const action = vi.fn<(action: WorkspaceAction) => Promise<WorkspaceCatalog>>()
const pick = vi.fn<() => Promise<string | null>>()
const onSelect = vi.fn()
const render = (ui: React.ReactElement) => renderUI(ui, { wrapper: I18nProvider })
const dialog = () => within(screen.getByRole('dialog'))
const click = (name: string) => fireEvent.click(dialog().getByRole('button', { name }))
const change = (name: string, value: string) => fireEvent.change(dialog().getByLabelText(name), { target: { value } })

async function open() {
  fireEvent.click(await screen.findByTestId('workspace-switcher'))
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('nexus_language', 'en')
  store.setState(store.getInitialState())
  vi.resetAllMocks()
  catalog.mockResolvedValue(initial)
  Object.assign(window, { electronAPI: {
    workspaceCatalog: catalog, workspaceAction: action, pickFolder: pick,
    listSessions: vi.fn().mockResolvedValue(sessions)
  } })
})
afterEach(cleanup)

describe('Workspace selection and chat scope', () => {
  it('restores the workspace view without re-routing the current pinned chat from All chats', async () => {
    localStorage.setItem('nexus_sidebar_pins', JSON.stringify(['s1']))
    const route = vi.fn()
    const navigate = vi.fn()
    render(<Sidebar workspace={root} currentConversationId="s1"
      onSelectConversation={route} onNavigateMainView={navigate} />)
    await screen.findByTestId('workspace-switcher')
    const current = await screen.findByText('Paper notes')
    expect(current.closest('.ns-session')?.getAttribute('data-current')).toBe('true')
    expect(store.getState().activeWorkspaceId).toBeNull()
    expect(store.getState().catalog?.sessionWorkspaces.s1).toBe('a')
    fireEvent.click(current)
    expect(navigate).toHaveBeenCalledWith('workspace')
    expect(route).not.toHaveBeenCalled()
    // A second chat at exactly the same path still needs owner-based routing.
    fireEvent.click(screen.getByText('Image draft'))
    expect(route).toHaveBeenCalledExactlyOnceWith('s2', 'Image draft', 'Figures')
  })

  it('keeps path-based history accessible without the catalog bridge', async () => {
    Object.assign(window, { electronAPI: { listSessions: async () => sessions } })
    render(<Sidebar workspace={root} />)
    expect(await screen.findByText('Legacy chat')).toBeTruthy()
    expect(screen.queryByTestId('workspace-switcher')).toBeNull()
  })

  it('filters pins, search and sessions by immutable id, including changes at the same path', async () => {
    localStorage.setItem('nexus_sidebar_pins', JSON.stringify(['s2']))
    render(<Sidebar workspace={root} onSelectWorkspace={onSelect} />)
    expect(await screen.findByText('Legacy chat')).toBeTruthy()
    expect(screen.queryByText('Old result')).toBeNull()
    await open()
    change('Search projects and workspaces', 'notes')
    expect(dialog().queryByText('Figures')).toBeNull()
    click('Notes')
    expect(onSelect).toHaveBeenCalledWith(space)
    expect(screen.getByText('Paper notes')).toBeTruthy()
    expect(screen.queryByText('Image draft')).toBeNull()
    expect(screen.queryByText('Legacy chat')).toBeNull()
    await open()
    click('Figures')
    expect(screen.queryByText('Paper notes')).toBeNull()
    expect(screen.getByText('Image draft')).toBeTruthy()
    await open()
    click('All chats')
    expect(onSelect).toHaveBeenLastCalledWith(null)
    expect(screen.getByText('Legacy chat')).toBeTruthy()
  })

  it('restores only a live selection for this host, discarding late stale reads', async () => {
    await store.getState().refresh()
    store.getState().select('a')
    store.setState(store.getInitialState())
    await store.getState().refresh()
    expect(store.getState().activeWorkspaceId).toBe('a')
    let resolve!: (data: WorkspaceCatalog) => void
    catalog.mockReturnValueOnce(new Promise(done => { resolve = done }))
    const slow = store.getState().refresh()
    catalog.mockResolvedValueOnce({ ...initial, hostId: 'device-2' })
    await store.getState().refresh()
    resolve(initial)
    await slow
    expect(store.getState().catalog?.hostId).toBe('device-2')
    expect(store.getState().activeWorkspaceId).toBeNull()
    store.getState().select('c')
    expect(store.getState().activeWorkspaceId).toBeNull()
  })

  it('preserves the selected scope and permits retry after a refresh failure', async () => {
    render(<Sidebar workspace={root} />)
    await open()
    click('Notes')
    catalog.mockRejectedValueOnce(new Error('offline'))
    await act(() => store.getState().refresh())
    expect(screen.queryByText('Image draft')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(store.getState().activeWorkspaceId).toBe('a')
  })

  it('keeps a mutation when an older session refresh finishes last', async () => {
    await store.getState().refresh()
    let resolve!: (data: WorkspaceCatalog) => void
    catalog.mockReturnValueOnce(new Promise(done => { resolve = done }))
    const pending = store.getState().refresh()
    const renamed = { ...initial, projects: [{ ...project, name: 'Articles' }] }
    action.mockResolvedValue(renamed)
    await store.getState().apply({ type: 'project.rename', projectId: 'p1', name: 'Articles' })
    resolve(initial)
    await pending
    expect(store.getState().catalog?.projects[0].name).toBe('Articles')
  })
})

describe('Desktop workspace management', () => {
  it('suggests a distinct name when the current project already has a default workspace', async () => {
    const previous = { ...space, name: project.name }
    catalog.mockResolvedValue({ ...initial, workspaces: [previous] })
    action.mockRejectedValueOnce(new Error('unavailable'))
    render(<Sidebar workspace={root} />)
    fireEvent.click(await screen.findByTestId('workspace-new'))
    expect(dialog().getByLabelText('Workspace name').getAttribute('placeholder')).toBe('Papers 2')
    await act(async () => click('Create'))
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace.create', name: 'Papers 2' }))
  })

  it('moves a chat only to another active checkout with the same path and waits for acknowledgement', async () => {
    const other = { ...space, id: 'away', name: 'Another checkout', path: 'C:\\elsewhere' }
    catalog.mockResolvedValue({ ...initial, workspaces: [...initial.workspaces, other] })
    render(<Sidebar workspace={root} />)
    await open()
    click('Notes')
    fireEvent.click(screen.getByRole('button', { name: 'Move chat Paper notes' }))
    expect(dialog().getByRole('option', { name: 'Figures' })).toBeTruthy()
    expect(dialog().queryByRole('option', { name: 'Another checkout' })).toBeNull()
    expect(dialog().queryByRole('option', { name: 'Retired' })).toBeNull()
    action.mockRejectedValueOnce(new Error('denied'))
    await act(async () => click('Move'))
    expect(screen.queryByText('Paper notes', { selector: 'span' })).toBeTruthy()
    expect(dialog().getByRole('alert')).toBeTruthy()
    const moved = { ...initial, sessionWorkspaces: { ...initial.sessionWorkspaces, s1: 'b' } }
    action.mockResolvedValueOnce(moved)
    catalog.mockResolvedValue(moved)
    await act(async () => click('Move'))
    expect(action).toHaveBeenLastCalledWith({ type: 'session.move', sessionId: 's1', workspaceId: 'b' })
    expect(screen.queryByText('Paper notes')).toBeNull()
    await open()
    click('Figures')
    expect(screen.getByText('Paper notes')).toBeTruthy()
  })

  it('archives only empty projects and restores them after searching the archive', async () => {
    const spare = { ...project, id: 'p2', name: 'Empty', root: 'C:\\empty' }
    const current = { ...initial, projects: [project, spare] }
    catalog.mockResolvedValue(current)
    action.mockResolvedValueOnce({ ...current, projects: [project, { ...spare, archivedAt: 1 }] })
      .mockResolvedValueOnce(current)
    render(<Sidebar />)
    await open()
    expect(dialog().queryByRole('button', { name: 'Archive Papers' })).toBeNull()
    await act(async () => click('Archive Empty'))
    expect(action).toHaveBeenCalledWith({ type: 'project.archive', projectId: 'p2', archived: true })
    expect(dialog().queryByText('Empty')).toBeNull()
    click('Archived')
    change('Search projects and workspaces', 'empty')
    await act(async () => click('Restore Empty'))
    expect(action).toHaveBeenLastCalledWith({ type: 'project.archive', projectId: 'p2', archived: false })
  })

  it('requires confirmation before a managed checkout may be removed and never submits on cancel', async () => {
    const tree = { ...space, isolation: 'worktree' as const, branch: 'topic', path: 'C:\\tree' }
    catalog.mockResolvedValue({ ...initial, workspaces: [tree] })
    render(<Sidebar />)
    await open()
    click('Archive Notes')
    expect(dialog().getByText('C:\\tree')).toBeTruthy()
    click('Cancel')
    expect(action).not.toHaveBeenCalled()
    action.mockRejectedValueOnce(new Error('Worktree is locked'))
    click('Archive Notes')
    await act(async () => click('Archive'))
    expect(dialog().getByRole('alert')).toBeTruthy()
    expect(action).toHaveBeenCalledExactlyOnceWith({ type: 'workspace.archive', workspaceId: 'a', archived: true })
  })


  it('orders siblings locally, preserves pins across reopening, rejects cross-project drops', async () => {
    const second = { ...project, id: 'p2', name: 'Outside' }
    const foreign = { ...space, id: 'd', projectId: 'p2', name: 'External' }
    catalog.mockResolvedValue({ ...initial, projects: [project, second], workspaces: [...initial.workspaces, foreign] })
    render(<Sidebar />)
    await open()
    const order = () => Array.from(document.querySelectorAll('[data-workspace-id]'), n => n.getAttribute('data-workspace-id'))
    const drag = (from: string, to: string) => {
      const a = document.querySelector('[data-workspace-id="' + from + '"]')!
      const b = document.querySelector('[data-workspace-id="' + to + '"]')!
      const dataTransfer = new DataTransfer()
      fireEvent.dragStart(a, { dataTransfer })
      fireEvent.dragOver(b, { dataTransfer })
      fireEvent.drop(b, { dataTransfer })
      fireEvent.dragEnd(a, { dataTransfer })
    }
    expect(order()).toEqual(['a', 'b', 'd'])
    drag('a', 'd')
    expect(order()).toEqual(['a', 'b', 'd'])
    drag('b', 'a')
    expect(order()).toEqual(['b', 'a', 'd'])
    click('Pin Notes')
    click('Close')
    await open()
    expect(order()).toEqual(['a', 'b', 'd'])
    click('Unpin Notes')
    expect(order()).toEqual(['b', 'a', 'd'])
    change('Sort by', 'name')
    expect(order()).toEqual(['d', 'b', 'a'])
    expect(action).not.toHaveBeenCalled()
  })

  it('creates a second local workspace at the project root without creating a chat or double submitting', async () => {
    const created = { ...space, id: 'w', name: 'New notes' }
    let resolve!: (data: WorkspaceCatalog) => void
    action.mockReturnValueOnce(new Promise(done => { resolve = done }))
    render(<Sidebar workspace={root} onSelectWorkspace={onSelect} />)
    fireEvent.click(await screen.findByTestId('workspace-new'))
    change('Workspace name', ' New notes ')
    click('Create')
    click('Create')
    expect(action).toHaveBeenCalledExactlyOnceWith({
      type: 'workspace.create', projectId: 'p1', isolation: 'local', name: 'New notes', requestId: expect.any(String)
    })
    const requestId = (action.mock.calls[0][0] as { requestId: string }).requestId
    await act(async () => resolve({ ...initial, workspaces: [...initial.workspaces, { ...created, requestId }] }))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'w', path: root }))
    expect(screen.queryByText('Paper notes')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('cancels folder selection cleanly, registers a project and uses its actual host id', async () => {
    catalog.mockResolvedValue({ ...initial, projects: [], workspaces: [] })
    pick.mockResolvedValueOnce(null).mockResolvedValueOnce(root)
    action.mockResolvedValueOnce(initial)
    render(<Sidebar />)
    await open()
    await act(async () => click('Add project'))
    expect(action).not.toHaveBeenCalled()
    await act(async () => click('Add project'))
    expect(action).toHaveBeenCalledWith({ type: 'project.add', root })
    expect(dialog().getByText('Papers')).toBeTruthy()
  })

  it.each(['existing', 'worktree'])('routes %s creation and keeps the same request id on retry', async isolation => {
    action.mockRejectedValue(new Error('denied'))
    pick.mockResolvedValue('C:\\checkout')
    render(<Sidebar workspace={root} />)
    fireEvent.click(await screen.findByTestId('workspace-new'))
    change('Workspace type', isolation)
    if (isolation === 'existing') {
      await act(async () => click('Choose folder'))
    } else {
      change('Base branch or commit', 'origin/dev')
      change('New branch', 'feature/1')
    }
    await act(async () => click('Create'))
    expect(dialog().getByRole('alert')).toBeTruthy()
    await act(async () => click('Create'))
    expect(action).toHaveBeenCalledTimes(2)
    expect(action.mock.calls[0][0]).toMatchObject({
      type: 'workspace.create', projectId: 'p1', isolation, requestId: expect.any(String),
      ...(isolation === 'existing' ? { path: 'C:\\checkout' } : { base: 'origin/dev', branch: 'feature/1' })
    })
    expect(action.mock.calls[1][0]).toEqual(action.mock.calls[0][0])
  })

  it('renames, archives and recovers the selected workspace, leaving its sibling alone', async () => {
    let data = initial
    action.mockImplementation(async item => {
      data = { ...data, workspaces: data.workspaces.map(w => {
        if (w.id !== 'a') return w
        if (item.type === 'workspace.rename') return { ...w, name: item.name }
        if (item.type === 'workspace.archive') return { ...w, archivedAt: item.archived ? 4 : undefined }
        return w
      }) }
      return data
    })
    render(<Sidebar workspace={root} onSelectWorkspace={onSelect} />)
    await open()
    click('Notes')
    await open()
    click('Rename Notes')
    change('Workspace name', 'Field notes')
    await act(async () => click('Save'))
    expect(action).toHaveBeenCalledWith({ type: 'workspace.rename', workspaceId: 'a', name: 'Field notes' })
    await act(async () => click('Archive Field notes'))
    expect(store.getState().activeWorkspaceId).toBeNull()
    expect(onSelect).toHaveBeenLastCalledWith(null)
    expect(screen.queryByText('Paper notes')).toBeNull()
    expect(screen.getByText('Image draft')).toBeTruthy()
    click('Archived')
    change('Search projects and workspaces', 'field')
    await act(async () => click('Restore Field notes'))
    expect(action).toHaveBeenLastCalledWith({ type: 'workspace.archive', workspaceId: 'a', archived: false })
    expect(screen.getByText('Paper notes')).toBeTruthy()
  })
})

describe('Read-only workspace history', () => {
  const history = (workspaceId: string, sessionId?: string) => {
    act(() => { window.dispatchEvent(new CustomEvent('nexus-workspace-history', { detail: { workspaceId, sessionId } })) })
  }
  const transcript = (index: number, workspaceId: string): SessionRecord => ({
    ...sessions[index], workspaceId,
    messages: [
      { id: 'user', role: 'user', timestamp: 1, content: 'Question in ' + workspaceId },
      { id: 'answer', role: 'assistant', timestamp: 2, content: '', blocks: [
        { id: 'a', type: 'text', content: '<img src="file:///hidden">' },
        { id: 'b', type: 'thinking', content: 'private reasoning' }
      ] }
    ]
  })
  const list = vi.fn(async (_path?: string, _id?: string) => sessions)
  const get = vi.fn<(id: string) => Promise<SessionRecord | null>>()
  beforeEach(() => {
    list.mockResolvedValue(sessions)
    Object.assign(window.electronAPI, { listSessions: list, getSession: get })
  })

  it('opens archived history without the folder and renders inert, selectable text only', async () => {
    get.mockResolvedValue(transcript(2, 'c'))
    render(<Sidebar workspace={root} onSelectWorkspace={onSelect} />)
    await open()
    click('Archived')
    click('View chat history Retired')
    await dialog().findByRole('button', { name: 'Old result' })
    expect(list).toHaveBeenLastCalledWith(undefined, 'c')
    expect(dialog().queryByText('Image draft')).toBeNull()
    click('Old result')
    expect(await dialog().findByText('Question in c')).toBeTruthy()
    expect(dialog().getByText('Read only')).toBeTruthy()
    expect(dialog().getByText('<img src="file:///hidden">')).toBeTruthy()
    expect(dialog().queryByText('private reasoning')).toBeNull()
    expect(document.querySelector('dialog :is(input,textarea,img,a,[contenteditable=true])')).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
    expect(store.getState().activeWorkspaceId).toBeNull()
    click('Back to chats')
    expect(dialog().getByRole('button', { name: 'Old result' })).toBeTruthy()
  })

  it('opens active history on demand, ignoring a late transcript from another workspace', async () => {
    let resolve!: (value: SessionRecord) => void
    get.mockReturnValueOnce(new Promise(done => { resolve = done })).mockResolvedValueOnce(transcript(1, 'b'))
    render(<Sidebar workspace={root} />)
    await open()
    click('View chat history Notes')
    await dialog().findByRole('button', { name: 'Paper notes' })
    click('Paper notes')
    await waitFor(() => expect(get).toHaveBeenCalledWith('s1'))
    history('b', 's2')
    expect(await dialog().findByText('Question in b')).toBeTruthy()
    await act(async () => resolve(transcript(0, 'a')))
    expect(dialog().queryByText('Question in a')).toBeNull()
    expect(dialog().getByText('Question in b')).toBeTruthy()
    expect(list).toHaveBeenLastCalledWith(undefined, 'b')
  })

  it('rejects a foreign session before lookup and a session moved during lookup', async () => {
    render(<Sidebar workspace={root} />)
    await screen.findByTestId('workspace-switcher')
    history('a', 's2')
    expect(await dialog().findByRole('alert')).toBeTruthy()
    expect(get).not.toHaveBeenCalled()
    get.mockResolvedValue(transcript(1, 'a'))
    history('b', 's2')
    await waitFor(() => expect(get).toHaveBeenCalledWith('s2'))
    expect(await dialog().findByRole('alert')).toBeTruthy()
    expect(dialog().queryByText('Question in a')).toBeNull()
  })

  it('supports retry after host failure and keeps the scope when a stale list resolves', async () => {
    let resolve!: (value: typeof sessions) => void
    render(<Sidebar workspace={root} />)
    await screen.findByTestId('workspace-switcher')
    list.mockReturnValueOnce(new Promise(done => { resolve = done })).mockRejectedValueOnce(new Error('offline'))
    history('a')
    history('b')
    await dialog().findByRole('alert')
    click('Retry')
    await dialog().findByRole('button', { name: 'Image draft' })
    await act(async () => resolve(sessions))
    expect(dialog().queryByRole('button', { name: 'Paper notes' })).toBeNull()
    expect(dialog().getByRole('button', { name: 'Image draft' })).toBeTruthy()
  })
})
