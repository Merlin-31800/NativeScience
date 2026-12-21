import { create } from 'zustand'
import type { WorkspaceAction, WorkspaceCatalog } from '@shared/workspaceCatalog'

interface CatalogState {
  catalog: WorkspaceCatalog | null
  activeWorkspaceId: string | null
  refreshFailed: boolean
  refresh(): Promise<void>
  select(id: string | null): void
  apply(action: WorkspaceAction): Promise<WorkspaceCatalog>
}

const selectionKey = (hostId: string) => 'nexus_workspace_selection:' + hostId

function lastSelection(hostId: string) {
  try { return localStorage.getItem(selectionKey(hostId)) } catch { return null }
}

function remember(hostId: string, id: string | null) {
  try {
    if (id) localStorage.setItem(selectionKey(hostId), id)
    else localStorage.removeItem(selectionKey(hostId))
  } catch { /* The in-memory selection remains available. */ }
}

function selectable(catalog: WorkspaceCatalog, id: string) {
  const space = catalog.workspaces.find(w => w.id === id && !w.archivedAt)
  return space && catalog.projects.some(p => p.id === space.projectId && !p.archivedAt)
}

export const useWorkspaceCatalog = create<CatalogState>((set, get) => {
  let generation = 0
  let initialRead: Promise<void> | undefined
  function receive(catalog: WorkspaceCatalog) {
    const state = get()
    const id = state.catalog?.hostId === catalog.hostId ? state.activeWorkspaceId : lastSelection(catalog.hostId)
    const activeWorkspaceId = id && selectable(catalog, id) ? id : null
    if (activeWorkspaceId !== id) remember(catalog.hostId, activeWorkspaceId)
    set({ catalog, activeWorkspaceId, refreshFailed: false })
  }
  async function read() {
    const token = ++generation
    try {
      const catalog = await window.electronAPI.workspaceCatalog?.()
      if (!catalog) return
      if (token === generation) receive(catalog)
    } catch {
      if (token === generation) set({ refreshFailed: true })
    }
  }
  return {
    catalog: null,
    activeWorkspaceId: null,
    refreshFailed: false,
    refresh() {
      if (!window.electronAPI?.workspaceCatalog) return Promise.resolve()
      // App startup and the sidebar need the same selection before either can use it.
      if (get().catalog) return read()
      return initialRead ??= read().finally(() => { initialRead = undefined })
    },
    select(id) {
      const { catalog } = get()
      if (!catalog || (id !== null && !selectable(catalog, id))) return
      remember(catalog.hostId, id)
      set({ activeWorkspaceId: id })
    },
    async apply(action) {
      const catalog = await window.electronAPI.workspaceAction?.(action)
      if (!catalog) throw new Error()
      // A read started before this acknowledgement must not roll back the mutation.
      generation++
      receive(catalog)
      return catalog
    }
  }
})
