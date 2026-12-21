// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { collectAllPanes } from '../../src/renderer/src/workspace/layout-model'
import type { LayoutState } from '../../src/renderer/src/workspace/layout-model'

async function restart() {
  vi.resetModules()
  return import('../../src/renderer/src/workspace/layout-store')
}

function snapshot({ layout, sizesByGroupId }: LayoutState) {
  return { layout, sizesByGroupId }
}

function targets({ layout }: LayoutState) {
  return collectAllPanes(layout.root).flatMap(pane => pane.tabs.map(tab => tab.target))
}

beforeEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('Workspace layout isolation', () => {
  it('restores nested splits, hidden panes, ratios and selection across switches and reloads', async () => {
    const { useLayoutStore: store, switchWorkspaceLayout: activate } = await restart()
    activate('host:a', 'b')
    expect(targets(store.getState())).toEqual([{ kind: 'new_tab' }])
    const first = collectAllPanes(store.getState().layout.root)[0]
    const actions = store.getState()
    actions.retargetTab(first.tabs[0].tabId, { kind: 'chat', sessionId: 's' })
    const doc = actions.openTab({ kind: 'word', path: 'A.docx' })!
    const right = actions.splitPane(first.id, 'right', { target: { kind: 'terminal' } })!
    const bottom = actions.splitPane(right, 'bottom', {
      target: { kind: 'subagent', sessionId: 's', agentId: 'agent' }
    })!
    actions.resizeSplit('root', [0.32, 0.68])
    const root = store.getState().layout.root
    if (root.kind !== 'group' || root.group.children[1].kind !== 'group') throw new Error('expected nested split')
    actions.resizeSplit(root.group.children[1].group.id, [0.4, 0.6])
    actions.setPaneHidden(bottom, true)
    actions.selectTab(first.id, doc)
    actions.focusPane(first.id)
    const a = snapshot(store.getState())
    activate('host:a', 'b')
    expect(store.getState().layout).toBe(a.layout)
    activate('host', 'a:b')
    expect(targets(store.getState())).toEqual([{ kind: 'new_tab' }])
    actions.openTab({ kind: 'word', path: 'B.docx' })
    const b = snapshot(store.getState())
    activate('host', 'b')
    expect(targets(store.getState())).toEqual([{ kind: 'new_tab' }])
    activate('host:a', 'b')
    expect(snapshot(store.getState())).toEqual(a)
    const cold = await restart()
    cold.switchWorkspaceLayout('host', 'a:b')
    expect(snapshot(cold.useLayoutStore.getState())).toEqual(b)
    cold.switchWorkspaceLayout('host:a', 'b')
    expect(snapshot(cold.useLayoutStore.getState())).toEqual(a)
  })

  it('keeps v1 data in the original host’s unassigned space only', async () => {
    const old = await restart()
    old.useLayoutStore.getState().bootstrapSession('legacy')
    const { useLayoutStore: store, switchWorkspaceLayout: activate } = await restart()
    activate('a', 'one')
    expect(targets(store.getState())).toEqual([{ kind: 'new_tab' }])
    store.getState().bootstrapSession('late-legacy')
    store.getState().resetLayout()
    expect(targets(store.getState())).toEqual([{ kind: 'new_tab' }])
    activate('b', null)
    expect(targets(store.getState())).toEqual([{ kind: 'chat', sessionId: '__boot__' }])
    store.getState().bootstrapSession('second')
    activate('a', null)
    expect(targets(store.getState())).toEqual([{ kind: 'chat', sessionId: 'legacy' }])
    const cold = await restart()
    cold.switchWorkspaceLayout('b', null)
    expect(targets(cold.useLayoutStore.getState())).toEqual([{ kind: 'chat', sessionId: 'second' }])
  })

  it('filters unavailable chat and subagent references before notifying subscribers', async () => {
    const { useLayoutStore: store, switchWorkspaceLayout: activate } = await restart()
    activate('h', 'a')
    const actions = store.getState()
    actions.openTab({ kind: 'chat', sessionId: 'allowed' })
    actions.openTab({ kind: 'chat', sessionId: 'other' })
    const fromDeletedSession = actions.openTab({ kind: 'subagent', sessionId: 'gone', agentId: 'x' })
    activate('h', 'b')
    const updates: unknown[] = []
    const off = store.subscribe(state => updates.push(targets(state)))
    activate('h', 'a', new Set(['allowed']))
    off()
    expect(updates).toEqual([[
      { kind: 'new_tab' }, { kind: 'chat', sessionId: 'allowed' }, { kind: 'new_tab' }, { kind: 'new_tab' }
    ]])
    expect(collectAllPanes(store.getState().layout.root)[0].focusedTabId).toBe(fromDeletedSession)
    activate('h', 'a', new Set())
    expect(targets(store.getState()).every(t => t.kind === 'new_tab')).toBe(true)
  })

  it('recovers from damaged JSON without retaining the previous workspace or blocking hydration', async () => {
    localStorage.setItem('nexus_workspace_layout', '{bad')
    const { useLayoutStore: store, switchWorkspaceLayout: activate } = await restart()
    expect(store.persist.hasHydrated()).toBe(true)
    activate('h', 'a')
    store.getState().openTab({ kind: 'terminal' })
    const aKey = store.persist.getOptions().name!
    activate('h', 'b')
    store.getState().openTab({ kind: 'word', path: 'B.docx' })
    localStorage.setItem(aKey, 'not JSON')
    activate('h', 'a')
    expect(targets(store.getState())).toEqual([{ kind: 'new_tab' }])
    expect(store.getState().sizesByGroupId).toEqual({})
  })

  it('preserves each live layout in memory during a storage outage', async () => {
    const { useLayoutStore: store, switchWorkspaceLayout: activate } = await restart()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    activate('h', 'a')
    store.getState().openTab({ kind: 'word', path: 'A.docx' })
    const a = snapshot(store.getState())
    activate('h', 'b')
    expect(targets(store.getState())).toEqual([{ kind: 'new_tab' }])
    activate('h', 'a')
    expect(snapshot(store.getState())).toEqual(a)
  })

  it('discards obsolete resize entries and restores a usable focus if every pane was hidden', async () => {
    const { useLayoutStore: store, switchWorkspaceLayout: activate } = await restart()
    activate('h', 'broken')
    const key = store.persist.getOptions().name!
    const record = JSON.parse(localStorage.getItem(key)!)
    record.state.sizesByGroupId = { root: [0.5, 0.5], gone: [1] }
    const pane = record.state.layout.root.group.children[0].pane
    pane.hidden = true
    activate('h', 'other')
    localStorage.setItem(key, JSON.stringify(record))
    activate('h', 'broken')
    const state = store.getState()
    expect(state.sizesByGroupId).toEqual({})
    expect(collectAllPanes(state.layout.root)[0].hidden).not.toBe(true)
    expect(state.layout.focusedPaneId).toBe(pane.id)
  })
})
