import { describe, it, expect } from 'bun:test'
import { createMemoryStore, type MemoryApi } from '../src/renderer/src/stores/memoryStore'
import type { MemoryFileContent, MemoryProject } from '../src/shared/memory'
import { encodeMemoryApiError } from '../src/shared/memory'
const file = (path = 'MEMORY.md', content = 'original'): MemoryFileContent => ({ path, content, updatedAt: '2026-10-01T00:00:00.000Z', bytes: content.length })
const projects: MemoryProject[] = ['a', 'b'].map(id => ({ id, label: id, memoryDir: id, exists: true, fileCount: 1, isCurrent: id === 'a' }))
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
function make(overrides: Partial<MemoryApi> = {}) {
  const api: MemoryApi = { memoryProjects: async () => projects, memoryFiles: async () => [], memoryRead: async (_, path) => file(path), memoryWrite: async input => file(input.path, input.content), ...overrides }
  return createMemoryStore(() => api)
}
describe('memory settings store async identities', () => {
  it('late file response from old project cannot replace new project draft', async () => {
    const old = deferred<MemoryFileContent>()
    const store = make({ memoryRead: async (project, path) => project === 'a' ? old.promise : file(path, 'new project') })
    await store.getState().fetchProjects(); const stale = store.getState().openFile('a', 'MEMORY.md')
    store.getState().selectProject('b'); await store.getState().openFile('b', 'MEMORY.md')
    old.resolve(file('MEMORY.md', 'late old')); await stale
    expect(store.getState().draftContent).toBe('new project'); expect(store.getState().selectedProjectId).toBe('b')
  })
  it('save keeps newer typing and updates confirmed baseline for another save', async () => {
    const response = deferred<MemoryFileContent>()
    const store = make({ memoryWrite: async () => response.promise })
    await store.getState().fetchProjects(); await store.getState().openFile('a', 'MEMORY.md')
    store.getState().updateDraft('submitted'); const save = store.getState().saveFile(); store.getState().updateDraft('typed while saving')
    response.resolve({ ...file('MEMORY.md', 'submitted'), updatedAt: '2026-10-01T00:01:00.000Z' }); await save
    expect(store.getState().draftContent).toBe('typed while saving')
    expect(store.getState().selectedFile?.content).toBe('submitted'); expect(store.getState().isSaving).toBe(false)
  })
  it('revision conflict keeps draft and exposes conflict state', async () => {
    const store = make({ memoryWrite: async () => { throw Object.assign(new Error('changed'), { status: 409 }) } })
    await store.getState().fetchProjects(); await store.getState().openFile('a', 'MEMORY.md'); store.getState().updateDraft('my draft')
    expect(await store.getState().saveFile()).toBe(false)
    expect(store.getState().draftContent).toBe('my draft'); expect(store.getState().conflict).toBe(true)
  })
  it('Electron bridge conflict encoded in Error.message restores 409 and preserves the draft', async () => {
    const store = make({ memoryWrite: async () => {
      // contextBridge preserves Error.message but strips its custom status field.
      throw new Error(encodeMemoryApiError(409, 'Memory file changed before it could be saved'))
    } })
    await store.getState().fetchProjects(); await store.getState().openFile('a', 'MEMORY.md')
    store.getState().updateDraft('draft across bridge')
    expect(await store.getState().saveFile()).toBe(false)
    expect(store.getState().conflict).toBe(true)
    expect(store.getState().draftContent).toBe('draft across bridge')
    expect(store.getState().selectedFile?.content).toBe('original')
    expect(store.getState().error).toBe('Memory file changed before it could be saved')
  })
  it('late save error cannot pollute new project', async () => {
    let reject!: (reason: unknown) => void
    const failed = new Promise<MemoryFileContent>((_, r) => { reject = r })
    const store = make({ memoryWrite: async () => failed })
    await store.getState().fetchProjects(); await store.getState().openFile('a', 'MEMORY.md'); store.getState().updateDraft('draft')
    const save = store.getState().saveFile(); store.getState().selectProject('b'); await store.getState().openFile('b', 'MEMORY.md')
    reject(new Error('late error')); await save
    expect(store.getState().error).toBeNull(); expect(store.getState().selectedProjectId).toBe('b')
  })
})
