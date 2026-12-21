import { createStore } from 'zustand/vanilla'
import { useStore } from 'zustand'
import type { MemoryFile, MemoryFileContent, MemoryProject, MemoryWriteInput } from '@shared/memory'
import { decodeMemoryApiError } from '@shared/memory'

export interface MemoryApi {
  memoryProjects(cwd?: string): Promise<MemoryProject[]>
  memoryFiles(projectId: string): Promise<MemoryFile[]>
  memoryRead(projectId: string, path: string): Promise<MemoryFileContent>
  memoryWrite(input: MemoryWriteInput): Promise<MemoryFileContent>
}
interface MemoryState {
  projects: MemoryProject[]
  files: MemoryFile[]
  selectedProjectId: string | null
  selectedFile: MemoryFileContent | null
  draftContent: string
  isLoadingProjects: boolean
  isLoadingFiles: boolean
  isLoadingFile: boolean
  isSaving: boolean
  error: string | null
  conflict: boolean
  lastSavedAt: string | null
  fetchProjects(cwd?: string): Promise<void>
  selectProject(projectId: string): void
  fetchFiles(projectId: string): Promise<void>
  openFile(projectId: string, path: string): Promise<boolean>
  updateDraft(content: string): void
  saveFile(): Promise<boolean>
  reset(): void
}
const initial = {
  projects: [] as MemoryProject[], files: [] as MemoryFile[], selectedProjectId: null as string | null,
  selectedFile: null as MemoryFileContent | null, draftContent: '', isLoadingProjects: false, isLoadingFiles: false,
  isLoadingFile: false, isSaving: false, error: null as string | null, conflict: false, lastSavedAt: null as string | null
}
export function createMemoryStore(api: () => MemoryApi) {
  let projectsRequest = 0, filesRequest = 0, fileRequest = 0, saveRequest = 0
  const invalidate = () => { filesRequest++; fileRequest++; saveRequest++ }
  return createStore<MemoryState>((set, get) => ({
    ...initial,
    reset: () => { projectsRequest++; invalidate(); set(initial) },
    fetchProjects: async (cwd) => {
      const request = ++projectsRequest
      set({ isLoadingProjects: true, error: null })
      try {
        const projects = await api().memoryProjects(cwd)
        if (request !== projectsRequest) return
        const available = projects.filter(p => p.exists || p.fileCount > 0)
        const previous = get().selectedProjectId
        const selectedProjectId = available.some(p => p.id === previous) ? previous :
          available.find(p => p.isCurrent)?.id ?? available[0]?.id ?? null
        if (previous !== selectedProjectId) invalidate()
        set({ projects, selectedProjectId, isLoadingProjects: false,
          ...(previous === selectedProjectId ? {} : { files: [], selectedFile: null, draftContent: '', isLoadingFiles: false, isLoadingFile: false, isSaving: false, lastSavedAt: null, conflict: false }) })
      } catch (err) { if (request === projectsRequest) set({ error: decodeMemoryApiError(err).message, isLoadingProjects: false }) }
    },
    selectProject: (selectedProjectId) => {
      if (get().selectedProjectId === selectedProjectId) return
      invalidate()
      set({ selectedProjectId, files: [], selectedFile: null, draftContent: '', isLoadingFile: false,
        isLoadingFiles: false, isSaving: false, error: null, conflict: false, lastSavedAt: null })
    },
    fetchFiles: async (projectId) => {
      const request = ++filesRequest
      set({ isLoadingFiles: true, error: null })
      try {
        const files = await api().memoryFiles(projectId)
        if (request !== filesRequest || get().selectedProjectId !== projectId) return
        set({ files, isLoadingFiles: false })
      } catch (err) { if (request === filesRequest && get().selectedProjectId === projectId) set({ error: decodeMemoryApiError(err).message, isLoadingFiles: false }) }
    },
    openFile: async (projectId, path) => {
      const request = ++fileRequest
      saveRequest++
      set({ isLoadingFile: true, isSaving: false, error: null, conflict: false })
      try {
        const file = await api().memoryRead(projectId, path)
        if (request !== fileRequest || get().selectedProjectId !== projectId) return false
        set({ selectedFile: file, draftContent: file.content, isLoadingFile: false, lastSavedAt: null })
        return true
      } catch (err) { if (request === fileRequest && get().selectedProjectId === projectId) set({ error: decodeMemoryApiError(err).message, isLoadingFile: false }); return false }
    },
    updateDraft: (draftContent) => set({ draftContent }),
    saveFile: async () => {
      const { selectedProjectId, selectedFile, draftContent, isSaving } = get()
      if (!selectedProjectId || !selectedFile || isSaving) return false
      const request = ++saveRequest
      set({ isSaving: true, error: null, conflict: false })
      try {
        const file = await api().memoryWrite({ projectId: selectedProjectId, path: selectedFile.path, content: draftContent,
          expectedUpdatedAt: selectedFile.updatedAt, expectedBytes: selectedFile.bytes })
        if (request !== saveRequest || get().selectedProjectId !== selectedProjectId || get().selectedFile?.path !== selectedFile.path) return false
        // A save confirms its snapshot; preserve any draft typed while it was in flight.
        set({ selectedFile: { ...file, content: draftContent }, isSaving: false, lastSavedAt: file.updatedAt })
        await get().fetchFiles(selectedProjectId)
        return get().draftContent === draftContent
      } catch (err) {
        const error = decodeMemoryApiError(err)
        if (request === saveRequest) set({ isSaving: false, error: error.message, conflict: error.status === 409 })
        return false
      }
    }
  }))
}

export const memoryStore = createMemoryStore(() => {
  const api = window.electronAPI
  if (!api.memoryProjects || !api.memoryFiles || !api.memoryRead || !api.memoryWrite) throw new Error('记忆服务当前不可用')
  return { memoryProjects: api.memoryProjects, memoryFiles: api.memoryFiles, memoryRead: api.memoryRead, memoryWrite: api.memoryWrite }
})
export const useMemoryStore = () => useStore(memoryStore)
