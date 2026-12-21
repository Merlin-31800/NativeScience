import { create } from 'zustand'
import { persist, type StorageValue } from 'zustand/middleware'
import { z } from 'zod'
import {
  clampNormalizedSizes,
  closePaneInLayout,
  closeTabInLayout,
  createDefaultLayout,
  findGroupById,
  findPaneById,
  focusPaneInLayout,
  moveTabToPaneInLayout,
  normalizeLayout,
  openTabInLayout,
  reorderTabsInPaneInLayout,
  retargetTabInLayout,
  selectTabInPaneInLayout,
  setPaneHiddenInLayout,
  splitPaneInLayout,
  collectAllPanes,
  type LayoutIds,
  type LayoutState,
  type SplitPosition,
  type TabTarget,
  type WorkspaceLayout
} from './layout-model'

export const LAYOUT_PERSIST_KEY = 'nexus_workspace_layout'
const LAYOUT_PERSIST_VERSION = 1
const BOOT_SESSION_ID = '__boot__'

// Only failed writes need a memory copy. A quota/permission failure must not
// leave the previous workspace's tree in the next workspace.
export const closeGuards = new Map<string, () => boolean>()
const unsaved = new Map<string, string>()

function readValue(name: string): string | null {
  if (unsaved.has(name)) return unsaved.get(name)!
  try { return window.localStorage.getItem(name) } catch { return null }
}

function writeValue(name: string, value: string): void {
  try {
    window.localStorage.setItem(name, value)
    unsaved.delete(name)
  } catch {
    unsaved.set(name, value)
  }
}

type LayoutRecord = StorageValue<LayoutState & { version: number }>

const layoutStorage = {
  getItem(name: string): LayoutRecord | null {
    const raw = readValue(name)
    if (!raw) return null
    try {
      const record = JSON.parse(raw)
      return record?.version === LAYOUT_PERSIST_VERSION ? record : null
    } catch {
      // Uncaught JSON.parse errors leave Zustand's hasHydrated() false forever.
      return null
    }
  },
  setItem(name: string, value: LayoutRecord) {
    writeValue(name, JSON.stringify(value))
  },
  removeItem(name: string) {
    unsaved.delete(name)
    try { window.localStorage.removeItem(name) } catch { /* unavailable */ }
  }
}

function workspaceLayoutKey(hostId: string, workspaceId: string | null): string {
  // Keep the original name for the original host's unassigned layout. The
  // first selected workspace never implicitly inherits unscoped tabs.
  const ownerKey = LAYOUT_PERSIST_KEY + ':owner'
  const owner = readValue(ownerKey)
  if (owner === null) writeValue(ownerKey, hostId)
  if (workspaceId === null && (owner ?? hostId) === hostId) return LAYOUT_PERSIST_KEY
  return LAYOUT_PERSIST_KEY + ':' + JSON.stringify([hostId, workspaceId])
}

// ─── 持久化校验(zod strict 信封 + normalizeLayout 逐节点打捞,计划 §4.4)───

const LayoutPersistedSchema = z
  .object({
    version: z.literal(LAYOUT_PERSIST_VERSION),
    layout: z.unknown(),
    sizesByGroupId: z.record(z.string(), z.array(z.number()))
  })
  .strict()

export interface ValidatedPersistedLayout {
  layout: WorkspaceLayout
  sizesByGroupId: Record<string, number[]>
}

/** 持久化信封校验:任何信封级失败 → null(调用方回默认布局);结构内语义脏由 normalizeLayout 打捞 */
export function validatePersisted(raw: unknown): ValidatedPersistedLayout | null {
  const parsed = LayoutPersistedSchema.safeParse(raw)
  if (!parsed.success) return null
  const layout = normalizeLayout(parsed.data.layout)
  if (!layout) return null
  const sizesByGroupId: Record<string, number[]> = {}
  for (const [k, v] of Object.entries(parsed.data.sizesByGroupId)) {
    if (v.length === findGroupById(layout.root, k)?.children.length && v.every(Number.isFinite)) {
      sizesByGroupId[k] = clampNormalizedSizes(v)
    }
  }
  return { layout, sizesByGroupId }
}

// ─── Store ──────────────────────────────────────────────────

interface LayoutStoreState extends LayoutState {
  maximized: string | null
  hydrated: boolean
  workspaceId: string | null
  layoutKey: string
  openTab(target: TabTarget, opts?: { paneId?: string; afterTabId?: string }): string | null
  splitPane(
    paneId: string,
    position: SplitPosition,
    payload?: { tabId?: string; target?: TabTarget }
  ): string | null
  moveTabToPane(tabId: string, toPaneId: string, afterTabId?: string, front?: boolean): boolean
  reorderTabsInPane(paneId: string, tabIds: string[]): boolean
  closeTab(tabId: string): boolean
  closePane(paneId: string): boolean
  setPaneHidden(paneId: string, hidden: boolean): boolean
  focusPane(paneId: string): void
  selectTab(paneId: string, tabId: string): void
  /** new_tab 落地页 → 用户选定内容(原位替换 target) */
  retargetTab(tabId: string, target: TabTarget): boolean
  /** 浏览器 tab 元数据(站点名/图标)，只改 target 对应字段 */
  setBrowserMeta(tabId: string, meta: { title?: string; favicon?: string }): void
  resizeSplit(groupId: string, sizes: number[]): void
  /** 启动迁移:把 __boot__ 占位 tab 指向真实会话(幂等) */
  bootstrapSession(sessionId: string): void
  /** 一键重置:回到单 chat pane(保留当前聚焦会话) */
  resetLayout(): void
  setHydrated(): void
}

let idCounter = 0
export const ids: LayoutIds = {
  tab: () => `tab_${++idCounter}_${Math.random().toString(36).slice(2, 8)}`,
  pane: () => `pane_${++idCounter}_${Math.random().toString(36).slice(2, 8)}`,
  group: () => `grp_${++idCounter}_${Math.random().toString(36).slice(2, 8)}`
}

function initialState(): LayoutState {
  return createDefaultLayout({ kind: 'chat', sessionId: BOOT_SESSION_ID }, ids)
}

export const useLayoutStore = create<LayoutStoreState>()(
  persist(
    (set, get) => ({
      ...initialState(),
      maximized: null,
      hydrated: false,
      workspaceId: null,
      layoutKey: LAYOUT_PERSIST_KEY,

      openTab(target, opts) {
        const next = openTabInLayout(get().layout, target, opts, ids)
        if (!next) return null
        set({ layout: next })
        // 返回聚焦 tab 的 id
        for (const p of collectAllPanes(next.root)) {
          if (p.id === next.focusedPaneId) return p.focusedTabId
        }
        return null
      },

      splitPane(paneId, position, payload) {
        let p = payload
        if (!p || (p.tabId === undefined && p.target === undefined)) {
          // 空载荷 = 分屏同内容(VS Code 语义):克隆聚焦 tab 的 target
          const pane = findPaneById(get().layout.root, paneId)
          const focused = pane?.tabs.find((t) => t.tabId === pane.focusedTabId)
          if (!focused) return null
          p = { target: focused.target }
        }
        const r = splitPaneInLayout(get(), paneId, position, p, ids)
        if (!r) return null
        set(r.state)
        return r.paneId
      },

      moveTabToPane(tabId, toPaneId, afterTabId, front) {
        const next = moveTabToPaneInLayout(get(), tabId, toPaneId, afterTabId, front)
        if (!next) return false
        set(next)
        return true
      },

      reorderTabsInPane(paneId, tabIds) {
        const next = reorderTabsInPaneInLayout(get().layout, paneId, tabIds)
        if (!next) return false
        set({ layout: next })
        return true
      },

      closeTab(tabId) {
        if (closeGuards.get(tabId)?.() === false) return false
        const next = closeTabInLayout(get(), tabId)
        if (!next) return false
        set({ ...next, maximized: findPaneById(next.layout.root,get().maximized ?? '') ? get().maximized : null })
        return true
      },

      closePane(paneId) {
        if (findPaneById(get().layout.root,paneId)?.tabs.some(t => closeGuards.get(t.tabId)?.() === false)) return false
        const next = closePaneInLayout(get(), paneId)
        if (!next) return false
        set({ ...next, maximized: get().maximized === paneId ? null : get().maximized })
        return true
      },

      setPaneHidden(paneId, hidden) {
        const next = setPaneHiddenInLayout(get(), paneId, hidden)
        if (!next) return false
        set(next)
        return true
      },

      focusPane(paneId) {
        set({ layout: focusPaneInLayout(get().layout, paneId) })
      },

      selectTab(paneId, tabId) {
        set({ layout: selectTabInPaneInLayout(get().layout, paneId, tabId) })
      },

      retargetTab(tabId, target) {
        const next = retargetTabInLayout(get().layout, tabId, target)
        if (!next) return false
        set({ layout: next })
        return true
      },

      setBrowserMeta(tabId, meta) {
        const layout = get().layout
        let changed = false
        const rewrite = (node: WorkspaceLayout['root']): WorkspaceLayout['root'] => {
          if (node.kind === 'pane') {
            let paneChanged = false
            const tabs = node.pane.tabs.map((t) => {
              if (t.tabId !== tabId || t.target.kind !== 'browser_agent') return t
              const title = meta.title ?? t.target.title
              const favicon = 'favicon' in meta ? meta.favicon : t.target.favicon
              if (title === t.target.title && favicon === t.target.favicon) return t
              paneChanged = true
              return { ...t, target: { ...t.target, title, favicon } }
            })
            if (!paneChanged) return node
            changed = true
            return { kind: 'pane', pane: { ...node.pane, tabs } }
          }
          const children = node.group.children.map(rewrite)
          const groupChanged = children.some((child, i) => child !== node.group.children[i])
          return groupChanged ? { kind: 'group', group: { ...node.group, children } } : node
        }
        const root = rewrite(layout.root)
        if (changed) set({ layout: { ...layout, root } })
      },

      resizeSplit(groupId, sizes) {
        if (findGroupById(get().layout.root, groupId)?.children.length !== sizes.length) return
        set({
          sizesByGroupId: {
            ...get().sizesByGroupId,
            [groupId]: clampNormalizedSizes(sizes)
          }
        })
      },

      bootstrapSession(sessionId) {
        const st = get()
        if (st.workspaceId !== null) return
        // 已有真实会话 tab → 幂等返回
        const hasReal = collectAllPanes(st.layout.root).some((p) =>
          p.tabs.some((t) => t.target.kind === 'chat' && t.target.sessionId === sessionId)
        )
        if (hasReal) return
        // 把 __boot__ 占位 tab 原地替换为真实会话
        for (const p of collectAllPanes(st.layout.root)) {
          const boot = p.tabs.find(
            (t) => t.target.kind === 'chat' && (t.target as { sessionId: string }).sessionId === BOOT_SESSION_ID
          )
          if (boot) {
            const tabs = p.tabs.map((t) =>
              t.tabId === boot.tabId ? { ...t, target: { kind: 'chat' as const, sessionId } } : t
            )
            set({ layout: replaceTabsInPane(st.layout, p.id, tabs) })
            return
          }
        }
        // 无占位(异常恢复)→ 常规打开
        get().openTab({ kind: 'chat', sessionId })
      },

      resetLayout() {
        const st = get()
        const focused = collectAllPanes(st.layout.root)
          .flatMap((x) => x.tabs)
          .find((t) => t.tabId === collectAllPanes(st.layout.root).find((x) => x.id === st.layout.focusedPaneId)?.focusedTabId)
        const target =
          focused && focused.target.kind === 'chat'
            ? focused.target
            : st.layout.root.kind === 'group'
              ? undefined
              : undefined
        const chatSession =
          target && 'sessionId' in target
            ? target.sessionId
            : collectAllPanes(st.layout.root)
                .map((x) => x.tabs.find((t) => t.target.kind === 'chat'))
                .filter(Boolean)
                .map((t) => (t!.target as { sessionId: string }).sessionId)[0]
        set(createDefaultLayout(
          !chatSession && st.workspaceId !== null
            ? { kind: 'new_tab' }
            : { kind: 'chat', sessionId: chatSession || BOOT_SESSION_ID },
          ids
        ))
      },

      setHydrated() {
        set({ hydrated: true })
      }
    }),
    {
      name: LAYOUT_PERSIST_KEY,
      version: LAYOUT_PERSIST_VERSION,
      storage: layoutStorage,
      partialize: (s) => ({
        version: LAYOUT_PERSIST_VERSION,
        layout: s.layout,
        sizesByGroupId: s.sizesByGroupId
      }),
      merge: (persisted, current) => {
        const v = validatePersisted(persisted)
        if (!v) return current // 信封级失败 → 默认布局(R2)
        return { ...current, ...v }
      }
    }
  )
)

/** Publish a complete, validated layout once. Never rehydrate onto another
 * workspace's current state: an absent/corrupt record must start clean. */
export function switchWorkspaceLayout(
  hostId: string,
  workspaceId: string | null,
  allowedIds?: ReadonlySet<string>
): void {
  const layoutKey = workspaceLayoutKey(hostId, workspaceId)
  const current = useLayoutStore.getState()
  const same = current.layoutKey === layoutKey
  const restored = same ? current : validatePersisted(layoutStorage.getItem(layoutKey)?.state)
  const next = restored ?? (workspaceId === null ? initialState() : createDefaultLayout({ kind: 'new_tab' }, ids))
  let layout = next.layout
  for (const pane of collectAllPanes(layout.root)) {
    let changed = false
    const tabs = pane.tabs.map(tab => {
      const target = tab.target
      if (target.kind !== 'chat' && target.kind !== 'subagent') return tab
      const allowed = target.sessionId === BOOT_SESSION_ID
        ? workspaceId === null && target.kind === 'chat'
        : !allowedIds || allowedIds.has(target.sessionId)
      if (allowed) return tab
      changed = true
      return { ...tab, target: { kind: 'new_tab' as const } }
    })
    if (changed) layout = replaceTabsInPane(layout, pane.id, tabs)
  }
  if (same && layout === current.layout) return
  useLayoutStore.persist.setOptions({ name: layoutKey })
  useLayoutStore.setState({ layoutKey, workspaceId, maximized: null, layout, sizesByGroupId: next.sizesByGroupId })
}

function replaceTabsInPane(
  layout: WorkspaceLayout,
  paneId: string,
  tabs: import('./layout-model').PaneTab[]
): WorkspaceLayout {
  const rewrite = (node: WorkspaceLayout['root']): WorkspaceLayout['root'] => {
    if (node.kind === 'pane') {
      return node.pane.id === paneId ? { kind: 'pane', pane: { ...node.pane, tabs } } : node
    }
    return {
      kind: 'group',
      group: { ...node.group, children: node.group.children.map(rewrite) }
    }
  }
  return { ...layout, root: rewrite(layout.root) }
}
