// @vitest-environment happy-dom
import { beforeEach, expect, it } from 'vitest'
import {
  addDesktopPane,
  dropDesktopTab,
  migrateDesktopGrid,
  readGrid,
  showMainChat,
  showSideTool,
  toggleMaximize
} from '../../src/renderer/src/workspace/desktopGrid'
import { useLayoutStore, switchWorkspaceLayout } from '../../src/renderer/src/workspace/layout-store'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'

const state = useLayoutStore.getState
const panes = () => collectAllPanes(state().layout.root)
const grid = () => readGrid(state())
const tabIds = () =>
  panes()
    .flatMap((p) => p.tabs.map((t) => t.tabId))
    .sort()

beforeEach(() => {
  window.localStorage.clear()
  useLayoutStore.setState(useLayoutStore.getInitialState())
  switchWorkspaceLayout('test', 'first')
  showMainChat('primary')
})

it('preserves every live tab while bringing an oversized legacy layout within the limits', () => {
  const main = panes()[0]
  state().openTab({ kind: 'terminal' }, { paneId: main.id })
  for (let i = 0; i < 4; i++) state().splitPane(main.id, 'right', { target: { kind: 'files' } })
  for (let i = 0; i < 2; i++) state().splitPane(main.id, 'bottom', { target: { kind: 'browser' } })
  expect(panes().length).toBeGreaterThan(6)
  const before = tabIds()
  migrateDesktopGrid()
  expect(grid().columns.length).toBeLessThanOrEqual(3)
  expect(grid().columns.every((c) => c.rows.length <= 2)).toBe(true)
  expect(panes()[0].tabs.map((t) => t.target.kind)).toEqual(['chat'])
  expect(tabIds()).toEqual(before)
  expect(grid().columns.reduce((sum, c) => sum + c.width, 0)).toBeCloseTo(1)
})

it('restores six pane positions and ratios from workspace storage without carrying over zoom', () => {
  for (let i = 0; i < 3; i++) {
    if (i) addDesktopPane()
    addDesktopPane(true)
  }
  state().resizeSplit(grid().id, [0.4, 0.28, 0.32])
  state().resizeSplit(grid().columns[1].id, [0.63, 0.37])
  const before = grid()
  expect(panes()).toHaveLength(6)
  toggleMaximize()
  expect(state().maximized).toBeTruthy()
  switchWorkspaceLayout('test', 'other')
  expect(panes()).toHaveLength(1)
  expect(state().maximized).toBeNull()
  switchWorkspaceLayout('test', 'first', new Set(['primary']))
  expect(grid()).toEqual(before)
})

it('keeps the active main chat anchored and moves inactive history without duplicating a session', () => {
  showMainChat('second')
  showSideTool({ kind: 'files', path: 'notes.md' })
  const side = panes()[1].id
  const before = tabIds()
  const move = (sessionId: string) =>
    dropDesktopTab({ kind: 'target', target: { kind: 'chat', sessionId } }, side, 'center')
  move('second')
  expect(panes()[0].tabs).toHaveLength(2)
  move('primary')
  expect(panes()[0].tabs[0].target).toEqual({ kind: 'chat', sessionId: 'second' })
  expect(panes()[1].tabs).toHaveLength(2)
  move('primary')
  showMainChat('primary')
  expect(panes()[0].tabs[0].target).toEqual({ kind: 'chat', sessionId: 'primary' })
  expect(tabIds()).toEqual(before)
})
