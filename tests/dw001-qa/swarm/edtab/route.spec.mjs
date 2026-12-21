import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useWorkspaceCatalog } from '../../../../src/renderer/src/stores/workspaceCatalog'
import { showSideTool } from '../../../../src/renderer/src/workspace/desktopGrid'
import { collectAllPanes, createDefaultLayout } from '../../../../src/renderer/src/workspace/layout-model'
import { ids, useLayoutStore } from '../../../../src/renderer/src/workspace/layout-store'
import { useLinkageStore } from '../../../../src/renderer/src/workspace/linkage-store'
import { activeWordTab, followSavedWordDraft } from '../../../../src/renderer/src/workspace/wordHost'

// Exercise the real stores and pane routing without mounting an Electron editor.
vi.mock('../../../../src/renderer/src/components/word/App', () => ({ App: () => null }))
vi.mock('../../../../src/renderer/src/components/word/i18n/locale', () => ({ LocaleProvider: () => null }))

const draft = 'D:/manuscript/终稿.docx'
const state = useLayoutStore.getState
const panes = () => collectAllPanes(state().layout.root)
const follow = (path = draft, live = () => true) =>
  followSavedWordDraft(path, 'D:/manuscript', 'A', 'chat-1', live)
const catalog = {
  projects: [{ id: 'P' }],
  workspaces: [{ id: 'A', projectId: 'P', path: 'D:/manuscript' }],
  sessionWorkspaces: { 'chat-1': 'A', 'chat-2': 'A' },
}
let dirty

beforeEach(() => {
  dirty = false
  vi.stubGlobal('window', { __aidocs: { hasUnsavedChanges: () => dirty } })
  useLayoutStore.setState({
    workspaceId: 'A', layoutKey: 'key', maximized: null,
    ...createDefaultLayout({ kind: 'chat', sessionId: 'chat-1' }, ids),
  })
  useLinkageStore.getState().resetForTest()
  useWorkspaceCatalog.setState({ activeWorkspaceId: 'A', catalog })
})
afterEach(() => vi.unstubAllGlobals())

it('opens one native Word pane to the right of the main chat on the first save only', async () => {
  await follow()
  expect(panes()).toHaveLength(2)
  expect(panes()[0].tabs[0].target).toEqual({ kind: 'chat', sessionId: 'chat-1' })
  expect(activeWordTab(state()).target).toEqual({ kind: 'word', path: draft })
  expect(useLinkageStore.getState().panePreference['chat-1']).toBe(panes()[1].id)
  const layout = state().layout
  await follow('d:\\MANUSCRIPT\\终稿.DOCX')
  expect(state().layout).toBe(layout)
})

it('reuses a clean blank tab without creating a second one', async () => {
  const id = showSideTool({ kind: 'word', path: '' })
  const { tabId } = activeWordTab(state())
  await follow()
  expect(panes()).toHaveLength(2)
  expect(panes()[1].id).toBe(id)
  expect(panes()[1].tabs).toHaveLength(1)
  expect(activeWordTab(state())).toMatchObject({ tabId, target: { kind: 'word', path: draft } })
})

it.each(['dirty', 'occupied', 'paused', 'suppressed'])('leaves the %s editor alone', async reason => {
  showSideTool({ kind: 'word', path: reason === 'occupied' ? 'D:/manuscript/原文.docx' : '' })
  dirty = reason === 'dirty'
  if (reason === 'paused') useLinkageStore.getState().setFollowPaused(activeWordTab(state()).tabId, true)
  if (reason === 'suppressed') useLinkageStore.getState().suppress(draft)
  const layout = state().layout
  await follow()
  expect(state().layout).toBe(layout)
})

it('ignores another session, another folder, traversal, or the wrong file type', async () => {
  await followSavedWordDraft(draft, 'D:/manuscript', 'A', 'chat-2', () => true)
  await follow('D:/manuscript2/终稿.docx')
  await follow('D:/manuscript/../终稿.docx')
  await follow('D:/manuscript/终稿.pdf')
  expect(panes()).toHaveLength(1)
  expect(useLinkageStore.getState().lastTouch).toEqual({})
})

it.each([true, false])('refreshes a stale catalog and checks that the chat is still active (%s)', async live => {
  const refresh = vi.fn(async () => useWorkspaceCatalog.setState({ catalog }))
  useWorkspaceCatalog.setState({ catalog: { ...catalog, sessionWorkspaces: {} }, refresh })
  await follow(draft, () => live)
  expect(refresh).toHaveBeenCalledOnce()
  expect(panes()).toHaveLength(live ? 2 : 1)
})
