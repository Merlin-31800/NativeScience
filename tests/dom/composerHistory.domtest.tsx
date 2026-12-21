 // @vitest-environment happy-dom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SplitRenderer } from '../../src/renderer/src/workspace/SplitRenderer'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'
import { registerBuiltinTabs } from '../../src/renderer/src/workspace/pane-content'
import { PaneHostContext } from '../../src/renderer/src/workspace/pane-host-context'
import type { SessionRecord } from '@shared/types'

registerBuiltinTabs()

const imageAttachment = {
  id: 'image-1',
  type: 'image' as const,
  name: 'shot.png',
  mimeType: 'image/png',
  size: 3,
  dataUrl: 'data:image/png;base64,QUJD'
}

function host() {
  return {
    workspace: 'D:/Agent',
    providers: [],
    currentModelId: 'm',
    currentProviderId: 'p',
    onModelChange: () => {},
    permissionMode: 'bypass' as const,
    onPermissionModeChange: () => {},
    onOpenSettings: () => {},
    onRequestWordDrawer: () => {},
    notifyFilesDirty: () => {}
  } as React.ComponentProps<typeof PaneHostContext.Provider>['value']
}

function renderComposer(session: SessionRecord, apiOverrides: Record<string, unknown> = {}) {
  ;(window as unknown as Record<string, unknown>).electronAPI = {
    getSession: vi.fn(async () => session),
    listSessions: vi.fn(async () => []),
    ...apiOverrides,
  }
  return render(
    <PaneHostContext.Provider value={host()}>
      <SplitRenderer onSplit={() => null} />
    </PaneHostContext.Provider>
  )
}

describe('ChatPane composer history UI', () => {
  beforeEach(() => {
    useLayoutStore.setState({ ...useLayoutStore.getInitialState(), hydrated: true })
    window.localStorage.clear()
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })

  afterEach(() => cleanup())

  it('handles Ctrl+R, repeated older search, Escape, and image attachment rehydration', async () => {
    const session: SessionRecord = {
      id: '__boot__',
      title: 'History UI',
      customTitle: 'History UI',
      workspacePath: 'D:/Agent',
      createdAt: 1,
      updatedAt: 1,
      activeLeafId: null,
      messages: [
        { id: 'u1', role: 'user', content: 'old command', timestamp: 1 },
        { id: 'u2', role: 'user', content: 'inspect image\n\n📎 附带附件：\n• 🖼️ shot.png', timestamp: 2, attachments: [imageAttachment] }
      ]
    }
    renderComposer(session)
    await waitFor(() => expect(document.querySelector('[data-msg-id="u2"]')).toBeTruthy())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(textarea.value).toBe('')

    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('inspect image'))
    expect(screen.getAllByAltText('shot.png').length).toBeGreaterThanOrEqual(1)
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('old command'))
    fireEvent.keyDown(textarea, { key: 'ArrowDown' })
    await waitFor(() => expect(textarea.value).toBe('inspect image'))
    fireEvent.keyDown(textarea, { key: 'ArrowDown' })
    await waitFor(() => expect(textarea.value).toBe(''))
    fireEvent.change(textarea, { target: { value: 'typed text' } })
    textarea.setSelectionRange(2, 2)
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    expect(textarea.value).toBe('typed text')
    fireEvent.change(textarea, { target: { value: '' } })

    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('inspect image'))
    expect(screen.getByTestId('composer-history-search').textContent).toContain('反向搜索')
    expect(screen.getAllByAltText('shot.png').length).toBeGreaterThanOrEqual(1)

    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('old command'))
    fireEvent.keyDown(textarea, { key: 's', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('inspect image'))

    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(screen.queryByTestId('composer-history-search')).toBeNull()
    expect(textarea.value).toBe('')

    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('inspect image'))
    fireEvent.change(textarea, { target: { value: 'old' } })
    expect(screen.getByTestId('composer-history-search').textContent).toContain('old')
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('old command'))
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(textarea.value).toBe('')
  })

  it('recalls a cross-session entry from local persistent history', async () => {
    window.localStorage.setItem('nexus_composer_history_v1', JSON.stringify([
      {
        text: 'previous session prompt',
        attachments: [imageAttachment]
      }
    ]))
    const session: SessionRecord = {
      id: '__boot__',
      title: 'Current',
      customTitle: 'Current',
      workspacePath: 'D:/Agent',
      createdAt: 1,
      updatedAt: 1,
      activeLeafId: null,
      messages: [{ id: 'u1', role: 'user', content: 'current session prompt', timestamp: 1 }]
    }
    renderComposer(session)
    await waitFor(() => expect(document.querySelector('[data-msg-id="u1"]')).toBeTruthy())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('current session prompt'))
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('previous session prompt'))
    expect(screen.getAllByAltText('shot.png').length).toBeGreaterThanOrEqual(1)
  })

  it('restarts Ctrl+R from the newest entry after normal history browsing', async () => {
    const session: SessionRecord = {
      id: '__boot__',
      title: 'Search restart',
      customTitle: 'Search restart',
      workspacePath: 'D:/Agent',
      createdAt: 1,
      updatedAt: 1,
      activeLeafId: null,
      messages: [
        { id: 'u1', role: 'user', content: 'old command', timestamp: 1 },
        { id: 'u2', role: 'user', content: 'middle command', timestamp: 2 },
        { id: 'u3', role: 'user', content: 'new old command', timestamp: 3 }
      ]
    }
    renderComposer(session)
    await waitFor(() => expect(document.querySelector('[data-msg-id="u3"]')).toBeTruthy())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('new old command'))
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('middle command'))
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('old command'))
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('new old command'))
  })

  it('loads host-owned history, migrates legacy localStorage, and restores host image paths', async () => {
    const migrateComposerHistory = vi.fn(async () => true)
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'history-1', entryCount: 1 }))
    const readAttachmentImage = vi.fn(async (path: string) => {
      expect(path).toBe('C:/workspace/diagram.png')
      return { ok: true, base64: 'UE5H', mime: 'image/png' }
    })
    const lookupComposerHistoryBatch = vi.fn(async () => ({
      logId: 'history-1',
      stale: false,
      entries: [{
        offset: 0,
        entry: {
          sessionId: 'previous-session',
          ts: 1,
          text: 'host persisted prompt',
          attachments: [{ id: 'path-image', type: 'image' as const, name: 'diagram.png', size: 10, path: 'C:/workspace/diagram.png' }]
        }
      }]
    }))
    window.localStorage.setItem('nexus_composer_history_v1', JSON.stringify([{ text: 'legacy prompt', attachments: [] }]))
    const session: SessionRecord = {
      id: '__boot__',
      title: 'Host history',
      customTitle: 'Host history',
      workspacePath: 'D:/Agent',
      createdAt: 1,
      updatedAt: 1,
      activeLeafId: null,
      messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch, migrateComposerHistory, readAttachmentImage })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    expect(lookupComposerHistoryBatch).not.toHaveBeenCalled()
    await waitFor(() => expect(migrateComposerHistory).toHaveBeenCalledWith('__boot__', [{ text: 'legacy prompt', attachments: [] }]))
    expect(window.localStorage.getItem('nexus_composer_history_v1')).toBeNull()
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(lookupComposerHistoryBatch).toHaveBeenCalledWith({ logId: 'history-1', endOffset: 0, expectedCount: 1 }))
    await waitFor(() => expect(textarea.value).toBe('host persisted prompt'))
    expect(screen.getAllByAltText('diagram.png').length).toBeGreaterThanOrEqual(1)
    await waitFor(() => expect(readAttachmentImage).toHaveBeenCalledWith('C:/workspace/diagram.png'))
    expect(screen.getAllByAltText('diagram.png')[0].getAttribute('src')).toBe('data:image/png;base64,UE5H')
  })

  it('loads normal Up history by offset on demand and deduplicates an in-flight lookup', async () => {
    let releaseNewest!: (value: any) => void
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'offset-log', entryCount: 100_000 }))
    const lookupComposerHistory = vi.fn((logId: string, offset: number) => {
      expect(logId).toBe('offset-log')
      if (offset === 99_999) return new Promise(resolve => { releaseNewest = resolve })
      return Promise.resolve({ sessionId: 's', ts: 1, text: 'older offset prompt', attachments: [] })
    })
    const session: SessionRecord = {
      id: '__boot__', title: 'Offset navigation', customTitle: 'Offset navigation', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistory })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(lookupComposerHistory).toHaveBeenCalledTimes(1))
    expect(lookupComposerHistory).toHaveBeenCalledWith('offset-log', 99_999)
    await waitFor(() => expect(screen.getByTestId('composer-history-search').textContent).toContain('正在加载历史'))
    releaseNewest({ sessionId: 's', ts: 2, text: 'newest offset prompt', attachments: [] })
    await waitFor(() => expect(textarea.value).toBe('newest offset prompt'))
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('older offset prompt'))
    expect(lookupComposerHistory).toHaveBeenCalledWith('offset-log', 99_998)
  })

  it('retries a normal offset lookup after the host reports a changed history log', async () => {
    const getComposerHistoryMetadata = vi.fn()
      .mockResolvedValueOnce({ logId: 'old-offset-log', entryCount: 1 })
      .mockResolvedValueOnce({ logId: 'new-offset-log', entryCount: 1 })
    const lookupComposerHistory = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ sessionId: 's', ts: 2, text: 'recovered offset prompt', attachments: [] })
    const session: SessionRecord = {
      id: '__boot__', title: 'Offset recovery', customTitle: 'Offset recovery', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistory })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalledTimes(1))
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('recovered offset prompt'))
    expect(lookupComposerHistory).toHaveBeenNthCalledWith(1, 'old-offset-log', 0)
    expect(lookupComposerHistory).toHaveBeenNthCalledWith(2, 'new-offset-log', 0)
  })

  it('restarts batch loading after a stale cursor instead of exposing partial old results', async () => {
    const getComposerHistoryMetadata = vi.fn()
      .mockResolvedValueOnce({ logId: 'old-log', entryCount: 2 })
      .mockResolvedValueOnce({ logId: 'new-log', entryCount: 1 })
    const lookupComposerHistoryBatch = vi.fn()
      .mockResolvedValueOnce({ logId: 'new-log', stale: true, entries: [] })
      .mockResolvedValueOnce({
        logId: 'new-log', stale: false,
        entries: [{ offset: 0, entry: { sessionId: 's', ts: 2, text: 'fresh after cursor reset', attachments: [] } }]
      })
    const session: SessionRecord = {
      id: '__boot__', title: 'Stale cursor', customTitle: 'Stale cursor', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(lookupComposerHistoryBatch).toHaveBeenCalledTimes(2))
    expect(lookupComposerHistoryBatch.mock.calls[0][0]).toMatchObject({ logId: 'old-log', endOffset: 1, expectedCount: 2 })
    expect(lookupComposerHistoryBatch.mock.calls[1][0]).toMatchObject({ logId: 'new-log', endOffset: 0, expectedCount: 1 })
    await waitFor(() => expect(textarea.value).toBe('fresh after cursor reset'))
  })

  it('keeps legacy history visible when a mixed-version host rejects migration', async () => {
    const migrateComposerHistory = vi.fn(async () => false)
    const getComposerHistory = vi.fn(async () => [{ sessionId: 'previous', ts: 1, text: 'host prompt', attachments: [] }])
    window.localStorage.setItem('nexus_composer_history_v1', JSON.stringify([{ text: 'legacy prompt', attachments: [] }]))
    const session: SessionRecord = {
      id: '__boot__',
      title: 'Mixed version',
      customTitle: 'Mixed version',
      workspacePath: 'D:/Agent',
      createdAt: 1,
      updatedAt: 1,
      activeLeafId: null,
      messages: []
    }
    renderComposer(session, { getComposerHistory, migrateComposerHistory })
    await waitFor(() => expect(getComposerHistory).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('legacy prompt'))
    expect(window.localStorage.getItem('nexus_composer_history_v1')).not.toBeNull()
  })

  it('appends an accepted composer submission to host history with its session id', async () => {
    const sendMessage = vi.fn(async () => ({ runId: 'run-1' }))
    const appendComposerHistory = vi.fn(async () => true)
    const session: SessionRecord = {
      id: '__boot__',
      title: 'Submit to host',
      customTitle: 'Submit to host',
      workspacePath: 'D:/Agent',
      createdAt: 1,
      updatedAt: 1,
      activeLeafId: null,
      messages: []
    }
    renderComposer(session, { sendMessage, appendComposerHistory })
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'persist this prompt' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    await waitFor(() => expect(appendComposerHistory).toHaveBeenCalledWith('__boot__', { text: 'persist this prompt', attachments: [] }))
    expect(sendMessage).toHaveBeenCalled()
  })

  it('resumes Ctrl+R after an asynchronous batch response instead of dropping the search', async () => {
    let releaseBatch!: (value: any) => void
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'async-log', entryCount: 100_000 }))
    const lookupComposerHistoryBatch = vi.fn(() => new Promise(resolve => { releaseBatch = resolve }))
    const session: SessionRecord = {
      id: '__boot__',
      title: 'Async search',
      customTitle: 'Async search',
      workspacePath: 'D:/Agent',
      createdAt: 1,
      updatedAt: 1,
      activeLeafId: null,
      messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(lookupComposerHistoryBatch).toHaveBeenCalled())
    expect(lookupComposerHistoryBatch).toHaveBeenCalledWith({ logId: 'async-log', endOffset: 99_999, expectedCount: 100_000 })
    fireEvent.keyDown(textarea, { key: 's', ctrlKey: true })
    expect(screen.getByTestId('composer-history-search').textContent).toContain('正在加载历史')
    releaseBatch({
      logId: 'async-log',
      stale: false,
      entries: [{ offset: 0, entry: { sessionId: 'older', ts: 1, text: 'async persisted prompt', attachments: [] } }]
    })
    await waitFor(() => expect(textarea.value).toBe('async persisted prompt'))
  })

  it('performs an asynchronous Ctrl+S newer lookup when the newer persistent offset is not cached', async () => {
    let releaseNewer!: (value: any) => void
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'newer-log', entryCount: 2 }))
    const lookupComposerHistoryBatch = vi.fn(async () => ({
      logId: 'newer-log', stale: false,
      entries: [{ offset: 0, entry: { sessionId: 'older', ts: 1, text: 'needle older', attachments: [] } }]
    }))
    const lookupComposerHistory = vi.fn((_logId: string, offset: number) => {
      expect(offset).toBe(1)
      return new Promise(resolve => { releaseNewer = resolve })
    })
    const session: SessionRecord = {
      id: '__boot__', title: 'Newer search', customTitle: 'Newer search', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch, lookupComposerHistory })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'needle' } })
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('needle older'))
    fireEvent.keyDown(textarea, { key: 's', ctrlKey: true })
    await waitFor(() => expect(lookupComposerHistory).toHaveBeenCalledWith('newer-log', 1))
    expect(screen.getByTestId('composer-history-search').textContent).toContain('正在加载历史')
    releaseNewer({ sessionId: 'newer', ts: 2, text: 'needle newer', attachments: [] })
    await waitFor(() => expect(textarea.value).toBe('needle newer'))
  })

  it('drops a late history batch from the previous session after a tab is retargeted', async () => {
    let releaseOldBatch!: (value: any) => void
    let currentLogId = 'old-session-log'
    const firstSession: SessionRecord = {
      id: '__boot__', title: 'Old session', customTitle: 'Old session', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    const nextSession: SessionRecord = {
      id: 'next-session', title: 'Next session', customTitle: 'Next session', workspacePath: 'D:/Agent',
      createdAt: 2, updatedAt: 2, activeLeafId: null, messages: []
    }
    const getSession = vi.fn(async (id: string) => id === '__boot__' ? firstSession : nextSession)
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: currentLogId, entryCount: 1 }))
    const lookupComposerHistoryBatch = vi.fn((cursor: any) => {
      if (cursor.logId === 'old-session-log') return new Promise(resolve => { releaseOldBatch = resolve })
      return Promise.resolve({
        logId: 'new-session-log', stale: false,
        entries: [{ offset: 0, entry: { sessionId: 'next-session', ts: 2, text: 'new session history', attachments: [] } }]
      })
    })
    renderComposer(firstSession, { getSession, getComposerHistoryMetadata, lookupComposerHistoryBatch })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const oldTextarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(oldTextarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(lookupComposerHistoryBatch).toHaveBeenCalledWith({ logId: 'old-session-log', endOffset: 0, expectedCount: 1 }))

    currentLogId = 'new-session-log'
    const pane = collectAllPanes(useLayoutStore.getState().layout.root)[0]
    act(() => {
      useLayoutStore.getState().retargetTab(pane.focusedTabId, { kind: 'chat', sessionId: 'next-session' })
    })
    const nextTextarea = await waitFor(() => {
      const element = document.querySelector('[data-testid="chat-pane-next-session"] textarea')
      if (!element) throw new Error('next session pane not mounted')
      return element as HTMLTextAreaElement
    })
    releaseOldBatch({
      logId: 'old-session-log', stale: false,
      entries: [{ offset: 0, entry: { sessionId: '__boot__', ts: 1, text: 'old session history', attachments: [] } }]
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(nextTextarea.value).toBe('')

    fireEvent.keyDown(nextTextarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(nextTextarea.value).toBe('new session history'))
    expect(lookupComposerHistoryBatch).toHaveBeenLastCalledWith({ logId: 'new-session-log', endOffset: 0, expectedCount: 1 })
  })

  it('falls back to bounded offset lookups for Ctrl+R when the host has no batch endpoint', async () => {
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'offset-search-log', entryCount: 3 }))
    const lookupComposerHistory = vi.fn(async (_logId: string, offset: number) => ({
      sessionId: 's', ts: offset + 1,
      text: offset === 1 ? 'needle through offset lookup' : `unrelated-${offset}`,
      attachments: []
    }))
    const session: SessionRecord = {
      id: '__boot__', title: 'Offset search', customTitle: 'Offset search', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistory })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'needle' } })
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('needle through offset lookup'))
    expect(lookupComposerHistory.mock.calls.map(call => call[1])).toEqual([2, 1, 0])
  })

  it('keeps Ctrl+S and normal Up aligned after Ctrl+R loads a second batch', async () => {
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'search-batch-log', entryCount: 2 }))
    const lookupComposerHistoryBatch = vi.fn()
      .mockResolvedValueOnce({
        logId: 'search-batch-log', stale: false,
        entries: [{ offset: 1, entry: { sessionId: 's', ts: 2, text: 'needle newest', attachments: [] } }],
        nextOlderCursor: { logId: 'search-batch-log', endOffset: 0, expectedCount: 2, anchorOffset: 1, anchorLine: 'anchor', byteAnchor: 42 }
      })
      .mockResolvedValueOnce({
        logId: 'search-batch-log', stale: false,
        entries: [{ offset: 0, entry: { sessionId: 's', ts: 1, text: 'needle older', attachments: [] } }]
      })
    const session: SessionRecord = {
      id: '__boot__', title: 'Batch search', customTitle: 'Batch search', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'needle' } })
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('needle newest'))
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('needle older'))
    expect(lookupComposerHistoryBatch).toHaveBeenCalledTimes(2)
    expect(lookupComposerHistoryBatch.mock.calls[1][0]).toMatchObject({ logId: 'search-batch-log', endOffset: 0, anchorOffset: 1, anchorLine: 'anchor', byteAnchor: 42 })
    fireEvent.keyDown(textarea, { key: 's', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('needle newest'))
    fireEvent.keyDown(textarea, { key: 'ArrowUp' })
    await waitFor(() => expect(textarea.value).toBe('needle older'))
  })

  it('continues Ctrl+R across an empty batch that still carries a continuation cursor', async () => {
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'empty-batch-log', entryCount: 2 }))
    const lookupComposerHistoryBatch = vi.fn()
      .mockResolvedValueOnce({
        logId: 'empty-batch-log', stale: false, entries: [],
        nextOlderCursor: { logId: 'empty-batch-log', endOffset: 0, expectedCount: 2, anchorOffset: 1, anchorLine: 'anchor', byteAnchor: 10 }
      })
      .mockResolvedValueOnce({
        logId: 'empty-batch-log', stale: false,
        entries: [{ offset: 0, entry: { sessionId: 's', ts: 1, text: 'needle after empty batch', attachments: [] } }]
      })
    const session: SessionRecord = {
      id: '__boot__', title: 'Empty batch', customTitle: 'Empty batch', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'needle' } })
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(textarea.value).toBe('needle after empty batch'))
    expect(lookupComposerHistoryBatch).toHaveBeenCalledTimes(2)
  })

  it('queues repeated Ctrl+R presses while batch history is pending and applies them in order', async () => {
    let releaseBatch!: (value: any) => void
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'queued-log', entryCount: 3 }))
    const lookupComposerHistoryBatch = vi.fn(() => new Promise(resolve => { releaseBatch = resolve }))
    const session: SessionRecord = {
      id: '__boot__', title: 'Queued search', customTitle: 'Queued search', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(lookupComposerHistoryBatch).toHaveBeenCalledTimes(1))
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    expect(screen.getByTestId('composer-history-search').textContent).toContain('正在加载历史')
    releaseBatch({
      logId: 'queued-log', stale: false,
      entries: [
        { offset: 2, entry: { sessionId: 's', ts: 3, text: 'newest queued', attachments: [] } },
        { offset: 1, entry: { sessionId: 's', ts: 2, text: 'older queued', attachments: [] } },
        { offset: 0, entry: { sessionId: 's', ts: 1, text: 'oldest queued', attachments: [] } },
      ]
    })
    await waitFor(() => expect(textarea.value).toBe('older queued'))
    expect(lookupComposerHistoryBatch).toHaveBeenCalledTimes(1)
  })

  it('drops an asynchronous Ctrl+R result after the query changes', async () => {
    let releaseBatch!: (value: any) => void
    const getComposerHistoryMetadata = vi.fn(async () => ({ logId: 'stale-search-log', entryCount: 1 }))
    const lookupComposerHistoryBatch = vi.fn(() => new Promise(resolve => { releaseBatch = resolve }))
    const session: SessionRecord = {
      id: '__boot__', title: 'Stale search', customTitle: 'Stale search', workspacePath: 'D:/Agent',
      createdAt: 1, updatedAt: 1, activeLeafId: null, messages: []
    }
    renderComposer(session, { getComposerHistoryMetadata, lookupComposerHistoryBatch })
    await waitFor(() => expect(getComposerHistoryMetadata).toHaveBeenCalled())
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'first query' } })
    fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(lookupComposerHistoryBatch).toHaveBeenCalledTimes(1))
    fireEvent.change(textarea, { target: { value: 'second query' } })
    releaseBatch({
      logId: 'stale-search-log', stale: false,
      entries: [{ offset: 0, entry: { sessionId: 's', ts: 1, text: 'first query result', attachments: [] } }]
    })
    await waitFor(() => expect(textarea.value).toBe('second query'))
    expect(screen.getByTestId('composer-history-search').textContent).toContain('second query')
  })
})
