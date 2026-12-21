// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { MemorySettings, resolveMemoryLink } from '../../src/renderer/src/components/MemorySettings'
import { memoryStore } from '../../src/renderer/src/stores/memoryStore'

vi.mock('../../src/renderer/src/components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div><p>{content}</p><a href="topic.md">Topic memory</a></div>
}))
const revision = '2026-10-01T00:00:00.000Z'
const index = { path: 'MEMORY.md', content: '- [topic](topic.md)', updatedAt: revision, bytes: 19 }
describe('Memory settings: existing-file editor', () => {
  beforeEach(() => {
    memoryStore.getState().reset()
    window.electronAPI = {
      getCurrentWorkspace: vi.fn(async () => '/project'),
      memoryProjects: vi.fn(async () => [{ id: 'p', label: 'Project', memoryDir: '/mem', exists: true, fileCount: 2, isCurrent: true }]),
      memoryFiles: vi.fn(async () => [
        { path: 'MEMORY.md', name: 'MEMORY.md', title: 'MEMORY.md', isIndex: true, bytes: 19, updatedAt: revision },
        { path: 'topic.md', name: 'topic.md', title: 'topic', isIndex: false, type: 'feedback', bytes: 5, updatedAt: revision }
      ]),
      memoryRead: vi.fn(async (_, filePath) => filePath === 'MEMORY.md' ? index : { ...index, path: 'topic.md', content: 'topic details', bytes: 13 }),
      memoryWrite: vi.fn(async input => ({ path: input.path, content: input.content, updatedAt: revision, bytes: input.content.length }))
    } as any
    vi.spyOn(window, 'confirm').mockReturnValue(false)
  })
  afterEach(() => { cleanup(); memoryStore.getState().reset(); vi.restoreAllMocks() })
  it('opens index, edits raw text, protects draft and sends paired revision on Ctrl+S', async () => {
    const view = render(<MemorySettings />)
    await waitFor(() => expect(view.getByText('- [topic](topic.md)')).toBeTruthy())
    expect(view.queryByRole('button', { name: /新建|删除/ })).toBeNull()
    fireEvent.click(view.getByRole('button', { name: '编辑原文' }))
    fireEvent.change(view.getByLabelText('记忆文件原文'), { target: { value: 'new draft' } })
    fireEvent.click(view.getByRole('button', { name: /topic.md feedback/ }))
    expect(window.confirm).toHaveBeenCalled()
    expect(memoryStore.getState().draftContent).toBe('new draft')
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await waitFor(() => expect(window.electronAPI.memoryWrite).toHaveBeenCalledWith({ projectId: 'p', path: 'MEMORY.md', content: 'new draft', expectedUpdatedAt: revision, expectedBytes: 19 }))
  })
  it('preview topic links open memory and optimistic conflict preserves draft', async () => {
    const view = render(<MemorySettings />)
    await waitFor(() => expect(view.getByText('Topic memory')).toBeTruthy())
    fireEvent.click(view.getByText('Topic memory'))
    await waitFor(() => expect(view.getByText('topic details')).toBeTruthy())
    fireEvent.click(view.getByRole('button', { name: '编辑原文' }))
    fireEvent.change(view.getByLabelText('记忆文件原文'), { target: { value: 'my changes' } })
    vi.mocked(window.electronAPI.memoryWrite!).mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409 }))
    fireEvent.click(view.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('草稿已保留'))
    expect(memoryStore.getState().draftContent).toBe('my changes')
  })
  it('resolves known relative and full memory paths while rejecting escapes and URLs', () => {
    expect(resolveMemoryLink('../topic.md', 'nested/a.md', ['topic.md'], '/mem')).toBe('topic.md')
    expect(resolveMemoryLink('/mem/topic.md', 'MEMORY.md', ['topic.md'], '/mem')).toBe('topic.md')
    expect(resolveMemoryLink('../../secret.md', 'MEMORY.md', ['secret.md'])).toBeNull()
    expect(resolveMemoryLink('https://site/topic.md', 'MEMORY.md', ['topic.md'])).toBeNull()
  })
})
