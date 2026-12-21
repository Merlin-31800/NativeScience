import {
  collectAllPanes,
  equalTargets,
  type LayoutNode,
  type LayoutState,
  type PaneState,
  type PaneTab,
  type TabTarget
} from './layout-model'
import { ids, useLayoutStore } from './layout-store'
import type { SplitDropPosition } from './drag-geometry'

type Column = { id: string; rows: PaneState[]; height: number; width: number }
type Grid = { id: string; columns: Column[] }
const store = useLayoutStore.getState
const all = (grid: Grid) => grid.columns.flatMap((c) => c.rows)
const active = (pane: PaneState) => pane.tabs.find((t) => t.tabId === pane.focusedTabId)!
const makeTab = (target: TabTarget): PaneTab => ({ tabId: ids.tab(), createdAt: Date.now(), target })
function makePane(tab: PaneTab): PaneState {
  return { id: ids.pane(), tabs: [tab], focusedTabId: tab.tabId }
}
function addColumn(grid: Grid, pane: PaneState, index = grid.columns.length) {
  grid.columns.splice(index, 0, { id: ids.group(), rows: [pane], height: 0.5, width: 1 })
  const widths = grid.columns.length === 2 ? [0.54, 0.46] : [0.37, 0.315, 0.315]
  grid.columns.forEach((col, i) => {
    col.width = widths[i]
  })
}

// Project the existing persisted layout into columns. Never mutate store objects.
// A single vertical column may have lost its one-child outer group on hydration.
export function readGrid(state: LayoutState): Grid {
  const root = state.layout.root
  const row = root.kind === 'group' && root.group.direction === 'horizontal' ? root.group : null
  const widths = row ? (state.sizesByGroupId[row.id] ?? row.sizes) : [1]
  const columns = (row?.children ?? [root]).map((child, i) => {
    const group = child.kind === 'group' ? child.group : null
    const rows = collectAllPanes(child).map((p) => ({ ...p, tabs: [...p.tabs] }))
    return {
      id: group?.id ?? 'column-' + rows[0].id,
      rows,
      width: widths[i],
      height: group ? (state.sizesByGroupId[group.id] ?? group.sizes)[0] : 0.5
    }
  })
  return { id: row?.id ?? 'desktop-root', columns }
}

function commit(grid: Grid, focus: string, maximized: string | null = null) {
  const sizesByGroupId: Record<string, number[]> = {}
  const children: LayoutNode[] = grid.columns.map((c) => {
    const nodes: LayoutNode[] = c.rows.map((pane) => ({ kind: 'pane', pane }))
    if (nodes.length === 1) return nodes[0]
    const sizes = [c.height, 1 - c.height]
    sizesByGroupId[c.id] = sizes
    return { kind: 'group', group: { id: c.id, direction: 'vertical', children: nodes, sizes } }
  })
  const total = grid.columns.reduce((n, c) => n + c.width, 0)
  const sizes = grid.columns.map((c) => c.width / total)
  sizesByGroupId[grid.id] = sizes
  useLayoutStore.setState({
    layout: {
      root: { kind: 'group', group: { id: grid.id, direction: 'horizontal', children, sizes } },
      focusedPaneId: focus
    },
    sizesByGroupId,
    maximized
  })
}

export function migrateDesktopGrid() {
  const s = store()
  const grid = readGrid(s)
  const cols = grid.columns
  const main = cols[0].rows[0]
  const isMain = (t: PaneTab) => t.target.kind === 'chat' || t.target.kind === 'new_tab'
  if (
    cols.length <= 3 &&
    cols.every((c) => c.rows.length <= 2 && c.rows.every((p) => !p.hidden)) &&
    main.tabs.every(isMain)
  )
    return
  const extra = cols.splice(3).flatMap((c) => c.rows)
  for (const c of cols) {
    extra.push(...c.rows.splice(2))
    for (const p of c.rows) delete p.hidden
  }
  const tools = main.tabs.filter((t) => !isMain(t))
  main.tabs = main.tabs.filter(isMain)
  if (!main.tabs.length) main.tabs.push(makeTab({ kind: 'new_tab' }))
  if (!active(main)) main.focusedTabId = main.tabs[0].tabId
  if (tools.length && cols.length < 3) addColumn(grid, makePane(tools.shift()!))
  const last = all(grid).at(-1)!
  last.tabs.push(...tools, ...extra.flatMap((p) => p.tabs))
  const focus = all(grid).find((p) => p.id === s.layout.focusedPaneId) ?? main
  commit(grid, focus.id)
}

export function toggleMaximize() {
  const s = store()
  const panes = collectAllPanes(s.layout.root)
  if (panes.length < 2) return
  useLayoutStore.setState({ maximized: s.maximized ? null : (s.layout.focusedPaneId ?? panes[0].id) })
}

export function addDesktopPane(below = false) {
  const s = store()
  const grid = readGrid(s)
  const fresh = makePane(makeTab({ kind: 'new_tab' }))
  if (below) {
    const c = grid.columns.find((c) => c.rows.some((p) => p.id === s.layout.focusedPaneId))
    if (!c || c.rows.length > 1) return
    c.rows.push(fresh)
  } else {
    if (grid.columns.length >= 3) return
    addColumn(grid, fresh)
  }
  commit(grid, fresh.id)
}

function detach(grid: Grid, p: PaneState, tab: PaneTab) {
  p.tabs.splice(p.tabs.indexOf(tab), 1)
  if (p.tabs.length) {
    if (p.focusedTabId === tab.tabId) p.focusedTabId = p.tabs.at(-1)!.tabId
    return
  }
  const col = grid.columns.find((c) => c.rows.includes(p))!
  col.rows.splice(col.rows.indexOf(p), 1)
  if (!col.rows.length) grid.columns.splice(grid.columns.indexOf(col), 1)
}

export function showMainChat(sessionId: string) {
  migrateDesktopGrid()
  const grid = readGrid(store())
  const [main, ...sides] = all(grid)
  const target: TabTarget = { kind: 'chat', sessionId }
  const owner = [main, ...sides].find((p) => p.tabs.some((t) => equalTargets(t.target, target)))
  const tab = owner?.tabs.find((t) => equalTargets(t.target, target)) ?? makeTab(target)
  if (owner && owner !== main) {
    // Swap the two live tabs so a history click never closes a pane.
    const previous = active(main)
    main.tabs.splice(main.tabs.indexOf(previous), 1)
    owner.tabs[owner.tabs.indexOf(tab)] = previous
    if (owner.focusedTabId === tab.tabId) owner.focusedTabId = previous.tabId
  }
  main.tabs = main.tabs.filter((t) => t.target.kind === 'chat' && t.target.sessionId !== '__boot__')
  if (!main.tabs.includes(tab)) main.tabs.push(tab)
  main.focusedTabId = tab.tabId
  commit(grid, main.id)
}

export function showSideTool(target: Exclude<TabTarget, { kind: 'chat' | 'new_tab' }>) {
  const grid = readGrid(store())
  const sides = all(grid).slice(1)
  const match = (t: PaneTab) => {
    if (t.target.kind !== target.kind) return false
    if (target.kind === 'subagent' || target.kind === 'word') return equalTargets(t.target, target)
    if (target.kind === 'files' && t.target.kind === 'files') return !!target.images === !!t.target.images
    return true
  }
  const existing = sides.find((p) => p.tabs.some(match))
  if (existing) {
    const tab = existing.tabs.find(match)!
    existing.focusedTabId = tab.tabId
    if (target.kind === 'files' && target.path)
      existing.tabs = existing.tabs.map((t) => (t === tab ? { ...t, target } : t))
    commit(grid, existing.id)
    return existing.id
  }
  const blank = sides.findLast((p) => active(p).target.kind === 'new_tab')
  const tab = makeTab(target)
  const related =
    target.kind === 'subagent' ? sides.find((p) => p.tabs.some((t) => t.target.kind === 'subagent')) : undefined
  const host = blank ?? related ?? (grid.columns.length < 3 ? undefined : sides.at(-1))
  if (host) {
    if (blank) host.tabs.splice(host.tabs.indexOf(active(host)), 1, tab)
    else host.tabs.push(tab)
    host.focusedTabId = tab.tabId
    commit(grid, host.id)
    return host.id
  }
  const pane = makePane(tab)
  addColumn(grid, pane)
  commit(grid, pane.id)
  return pane.id
}

export function newSideTab(paneId: string) {
  const s = store()
  const pane = collectAllPanes(s.layout.root)
    .slice(1)
    .find((p) => p.id === paneId)
  if (!pane) return
  s.openTab({ kind: 'new_tab' }, { paneId })
}

export function canDrop(grid: Grid, src: PaneState | undefined, dest: PaneState, dir: SplitDropPosition) {
  const col = grid.columns.find((c) => c.rows.includes(dest))!
  const from = grid.columns.find((c) => src && c.rows.includes(src))
  if (src === grid.columns[0].rows[0]) return false
  if (dest === grid.columns[0].rows[0] && dir !== 'bottom' && dir !== 'right') return false
  if (dir === 'center') return true
  const vacated = src && src !== dest && src.tabs.length === 1
  if (dir === 'left' || dir === 'right') {
    if (dir === 'left' && col === grid.columns[0]) return false
    return grid.columns.length < 3 || !!(vacated && from?.rows.length === 1)
  }
  return col.rows.length < 2 || !!(vacated && from === col)
}

type DesktopDrag = { kind: 'tab'; tabId: string } | { kind: 'target'; target: TabTarget }

// Dragging a history row reuses its mounted chat and draft. A hidden history
// tab may leave the primary pane, but the current conversation stays anchored.
export function desktopDragSource(grid: Grid, payload: DesktopDrag) {
  const match = (tab: PaneTab) =>
    payload.kind === 'tab' ? tab.tabId === payload.tabId : equalTargets(tab.target, payload.target)
  const owner = all(grid).find((p) => p.tabs.some(match))
  const tab = owner?.tabs.find(match)
  const hiddenHistory = owner === grid.columns[0].rows[0] && tab && owner.focusedTabId !== tab.tabId
  return { owner, tab, src: hiddenHistory ? undefined : owner }
}

export function dropDesktopTab(payload: DesktopDrag, paneId: string, dir: SplitDropPosition, beforeId?: string) {
  const grid = readGrid(store())
  const panes = all(grid)
  const dest = panes.find((p) => p.id === paneId)
  const { owner, src, tab: live } = desktopDragSource(grid, payload)
  const tab = live ?? (payload.kind === 'target' ? makeTab(payload.target) : undefined)
  if (!tab || !dest || !canDrop(grid, src, dest, dir)) return
  if (src === dest && dir === 'center' && (!beforeId || beforeId === tab.tabId)) return
  if (src === dest && src.tabs.length === 1) {
    const empty = makeTab({ kind: 'new_tab' })
    src.tabs = [empty]
    src.focusedTabId = empty.tabId
  } else if (owner) detach(grid, owner, tab)
  if (dir === 'center') {
    if (dest.tabs.length === 1 && active(dest).target.kind === 'new_tab') dest.tabs = []
    const index = dest.tabs.findIndex((t) => t.tabId === beforeId)
    dest.tabs.splice(index < 0 ? dest.tabs.length : index, 0, tab)
    dest.focusedTabId = tab.tabId
    commit(grid, dest.id)
    return
  }
  const fresh = makePane(tab)
  const col = grid.columns.find((c) => c.rows.includes(dest))!
  if (dir === 'top' || dir === 'bottom') {
    col.rows.splice(dir === 'top' ? 0 : 1, 0, fresh)
    col.height = 0.5
  } else addColumn(grid, fresh, grid.columns.indexOf(col) + (dir === 'right' ? 1 : 0))
  commit(grid, fresh.id)
}
