// @vitest-environment happy-dom
import React from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { switchWorkspaceLayout, useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'
import { WordPane } from '../../src/renderer/src/workspace/pane-content/WordPane'
import { hideWordHost } from '../../src/renderer/src/workspace/wordHost'

vi.mock('../../src/renderer/src/components/word/App', () => ({
  App: () => <div data-testid="editor-instance" />
}))

let dirty = false
let currentPath: string | null = null
const openPath = vi.fn(async (path: string, isCurrent?: () => boolean) => {
  if (isCurrent && !isCurrent()) return 'superseded'
  currentPath = path
  return 'ok'
})
const newBlank = vi.fn(async () => {
  currentPath = null
  return true
})
const bridge = {
  getFilePath: () => currentPath,
  hasUnsavedChanges: () => dirty,
  openPath,
  newBlank
}
const globals = window as unknown as { __aidocs?: typeof bridge }

function ActivePanes() {
  const layout = useLayoutStore(s => s.layout)
  return collectAllPanes(layout.root).map(pane => pane.tabs.map(tab => (
    tab.target.kind === 'word' &&
    <WordPane key={tab.tabId} tabId={tab.tabId} target={tab.target} active={pane.focusedTabId === tab.tabId} />
  )))
}

function activate(id: string, path?: string) {
  act(() => {
    switchWorkspaceLayout('h', id)
    if (path !== undefined) useLayoutStore.getState().openTab({ kind: 'word', path })
  })
}

beforeEach(() => {
  localStorage.clear()
  dirty = false
  currentPath = null
  globals.__aidocs = bridge
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
  hideWordHost()
  delete globals.__aidocs
  vi.useRealTimers()
})

describe('Word editor ownership across workspaces', () => {
  it('keeps an unsaved file alive without exposing it in another workspace', async () => {
    activate('draft-a', 'A.docx')
    render(<ActivePanes />)
    const editor = await screen.findByTestId('editor-instance')
    await waitFor(() => expect(currentPath).toBe('A.docx'))
    dirty = true
    activate('draft-b', 'B.docx')
    await screen.findByRole('alert')
    expect(openPath).toHaveBeenCalledTimes(1)
    expect(currentPath).toBe('A.docx')
    expect(editor.closest('[data-word-container="B.docx"]')).toBeNull()
    activate('draft-a')
    expect(await screen.findByTestId('editor-instance')).toBe(editor)
    expect(openPath).toHaveBeenCalledTimes(1)
    dirty = false
    activate('draft-b')
    await waitFor(() => expect(currentPath).toBe('B.docx'))
    expect(screen.getAllByTestId('editor-instance')).toEqual([editor])
  })

  it('distinguishes two unnamed drafts and never replaces a dirty blank document', async () => {
    activate('blank-a', '')
    render(<ActivePanes />)
    const editor = await screen.findByTestId('editor-instance')
    dirty = true
    activate('blank-b', '')
    await screen.findByRole('alert')
    expect(editor.isConnected).toBe(false)
    activate('blank-a')
    expect(await screen.findByTestId('editor-instance')).toBe(editor)
    dirty = false
    activate('blank-b')
    await waitFor(() => expect(newBlank).toHaveBeenCalled())
    expect(openPath).not.toHaveBeenCalled()
  })

  it('discards a stale deferred open when its initiating tab has been detached', async () => {
    let release = () => {}
    const pending = new Promise<void>(resolve => { release = resolve })
    openPath.mockImplementationOnce(async (path, isCurrent) => {
      await pending
      if (isCurrent && !isCurrent()) return 'superseded'
      currentPath = path
      return 'ok'
    })
    activate('race-a', 'slow.docx')
    render(<ActivePanes />)
    await waitFor(() => expect(openPath).toHaveBeenCalledTimes(1))
    activate('race-b', 'quick.docx')
    await waitFor(() => expect(currentPath).toBe('quick.docx'))
    await act(async () => { release() })
    expect(currentPath).toBe('quick.docx')
  })

  it('cancels bridge startup retries when the pane becomes inactive', async () => {
    vi.useFakeTimers()
    delete globals.__aidocs
    activate('lazy-a', 'late.docx')
    render(<ActivePanes />)
    activate('lazy-b')
    globals.__aidocs = bridge
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(openPath).not.toHaveBeenCalled()
  })

  it('does not mount the old document under a missing or inaccessible path', async () => {
    currentPath = 'private.docx'
    openPath.mockResolvedValueOnce('failed')
    activate('missing', 'missing.docx')
    render(<ActivePanes />)
    await screen.findByRole('alert')
    expect(document.querySelector('[data-word-container] [data-word-host]')).toBeNull()
    expect(currentPath).toBe('private.docx')
  })

  it('allows only the focused visible Word tab to load when two panes restore together', async () => {
    activate('multiple', 'left.docx')
    const actions = useLayoutStore.getState()
    const left = actions.layout.focusedPaneId!
    actions.splitPane(left, 'right', { target: { kind: 'word', path: 'right.docx' } })
    actions.focusPane(left)
    render(<ActivePanes />)
    await screen.findByTestId('editor-instance')
    expect(currentPath).toBe('left.docx')
    expect(openPath).toHaveBeenCalledTimes(1)
    act(() => { actions.setPaneHidden(left, true) })
    await waitFor(() => expect(currentPath).toBe('right.docx'))
    expect(screen.getAllByTestId('editor-instance')).toHaveLength(1)
  })

  it('preserves the saved path of an initially unnamed tab across switches', async () => {
    activate('save-as', '')
    render(<ActivePanes />)
    await screen.findByTestId('editor-instance')
    currentPath = 'saved.docx'
    act(() => {
      window.dispatchEvent(new CustomEvent('nexus-word-file-opened', { detail: { filePath: currentPath } }))
    })
    activate('save-away')
    activate('save-as')
    await screen.findByTestId('editor-instance')
    expect(collectAllPanes(useLayoutStore.getState().layout.root)[0].tabs[1].target)
      .toEqual({ kind: 'word', path: 'saved.docx' })
    expect(currentPath).toBe('saved.docx')
  })
})
