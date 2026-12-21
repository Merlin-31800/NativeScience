// @vitest-environment happy-dom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ChatPane } from '../../src/renderer/src/workspace/pane-content/ChatPane'
import { PaneHostContext } from '../../src/renderer/src/workspace/pane-host-context'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { useWorkspaceCatalog } from '../../src/renderer/src/stores/workspaceCatalog'
import type { SessionRecord } from '@shared/types'

const send = vi.fn()
const history = vi.fn()
const getSession = vi.fn<(id: string) => Promise<SessionRecord | null>>()
const root = 'C:/research'
const other = 'C:/other'
const prompt = 'Review this Word document'
const session = (id: string, workspaceId: string | undefined, workspacePath: string): SessionRecord => ({
  id, workspaceId, workspacePath, createdAt: 1, updatedAt: 1, title: 'Research', messages: []
})

function pane(id: string, workspace: string, workspaceId?: string) {
  const host = {
    workspace, workspaceId, providers: [], currentModelId: 'm', currentProviderId: 'p',
    permissionMode: 'ask' as const, onModelChange: vi.fn(), onPermissionModeChange: vi.fn(),
    onOpenSettings: vi.fn(), onRequestWordDrawer: vi.fn(), notifyFilesDirty: vi.fn()
  }
  return <PaneHostContext.Provider value={host}>
    <div data-word-container><div data-word-host="singleton" /></div>
    <ChatPane active target={{ kind: 'chat', sessionId: id }} />
  </PaneHostContext.Provider>
}

function activate(id: string, rootPath: string) {
  const path = rootPath + '/' + id + '.docx'
  const getDocumentContext = vi.fn(() => 'Word context ' + id)
  Object.assign(window, { __aidocs: { getFilePath: () => path, getDocumentContext } })
  useLayoutStore.setState({
    workspaceId: id,
    layout: { focusedPaneId: 'doc', root: { kind: 'pane', pane: {
      id: 'doc', focusedTabId: 'word', tabs: [{ tabId: 'word', createdAt: 1, target: { kind: 'word', path } }]
    } } }
  })
  return getDocumentContext
}

function type(value: string) {
  const input = screen.getByRole('textbox') as HTMLTextAreaElement
  fireEvent.change(input, { target: { value } })
  return input
}

async function sendImage() {
  let finish!: () => void
  const reader = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
    finish = () => {
      Object.defineProperty(this, 'result', { value: 'data:image/png;base64,YQ==' })
      this.dispatchEvent(new ProgressEvent('load'))
    }
  })
  const file = new File(['a'], 'figure.png', { type: 'image/png' })
  await act(async () => {
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [file] } })
  })
  const input = type(prompt)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(reader).toHaveBeenCalledTimes(1))
  return () => act(async () => { finish() })
}

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  useLayoutStore.setState({ ...useLayoutStore.getInitialState(), hydrated: true })
  useWorkspaceCatalog.setState(useWorkspaceCatalog.getInitialState())
  history.mockResolvedValue(true)
  getSession.mockImplementation(async id => session(id, id === 'chat-a' ? 'A' : 'B', id === 'chat-a' ? root : other))
  Object.assign(window, { electronAPI: {
    getSession, sendMessage: send, appendComposerHistory: history, listSessions: async () => []
  } })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Object.assign(window, { __aidocs: undefined, electronAPI: undefined })
})

describe('ChatPane workspace submission', () => {
  it.each([root, other])('captures Word, session and ownership before attachment conversion while switching to %s', async next => {
    const contextA = activate('A', root)
    const view = render(pane('chat-a', root, 'A'))
    const finish = await sendImage()
    expect(send).not.toHaveBeenCalled()
    const contextB = activate('B', next)
    view.rerender(pane('chat-b', next, 'B'))
    const draft = type('Keep the B draft')
    await finish()
    expect(contextB).not.toHaveBeenCalled()
    expect(contextA).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Word context A'), root, 'chat-a', expect.stringContaining(prompt),
      [expect.objectContaining({ name: 'figure.png', dataUrl: 'data:image/png;base64,YQ==' })], 'A'
    )
    expect(history).toHaveBeenCalledExactlyOnceWith('chat-a', expect.objectContaining({ text: prompt }))
    expect(draft.value).toBe('Keep the B draft')
  })

  it.each([undefined, 'B'])('keeps an unassigned legacy chat pinned to its saved path when the host is %s', async scope => {
    getSession.mockResolvedValue(session('legacy', undefined, root))
    const contextB = activate('B', other)
    render(pane('legacy', other, scope))
    const finish = await sendImage()
    await finish()
    expect(contextB).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledWith(expect.any(String), root, 'legacy', expect.any(String), expect.any(Array), null)
  })

  it('uses the catalog owner for an old tab even when the selected scope has already changed', async () => {
    getSession.mockResolvedValue(session('chat-a', undefined, root))
    useWorkspaceCatalog.setState({ activeWorkspaceId: 'B', catalog: {
      hostId: 'host', projects: [], sessionWorkspaces: { 'chat-a': 'A' }, workspaces: [
        { id: 'A', name: 'One', path: root, projectId: 'p', isolation: 'local', createdAt: 0 },
        { id: 'B', name: 'Two', path: root, projectId: 'p', isolation: 'local', createdAt: 0 }
      ]
    } })
    const contextB = activate('B', root)
    render(pane('chat-a', root, 'B'))
    const finish = await sendImage()
    await finish()
    expect(contextB).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledWith(expect.any(String), root, 'chat-a', expect.any(String), expect.any(Array), 'A')
  })

  it('does not restore denied attachments over the new workspace or record failed history', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    send.mockRejectedValueOnce(new Error('Session belongs to another workspace'))
    activate('A', root)
    const view = render(pane('chat-a', root, 'A'))
    const finish = await sendImage()
    activate('B', other)
    view.rerender(pane('chat-b', other, 'B'))
    const draft = type('Keep the B draft')
    await finish()
    expect(send).toHaveBeenCalledOnce()
    expect(history).not.toHaveBeenCalled()
    expect(draft.value).toBe('Keep the B draft')
    expect(screen.queryByAltText('figure.png')).toBeNull()
  })

  it('retains a rejected draft in its own chat and supports retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    send.mockRejectedValueOnce(new Error('Workspace unavailable')).mockResolvedValueOnce(undefined)
    activate('A', root)
    render(pane('chat-a', root, 'A'))
    const finish = await sendImage()
    await finish()
    const input = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(input.value).toBe(prompt)
    expect(screen.getByAltText('figure.png')).toBeTruthy()
    expect(history).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await finish()
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(history).toHaveBeenCalledOnce()
    expect(input.value).toBe('')
  })
})
