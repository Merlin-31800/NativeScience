/**
 * Word 编辑器全局单实例宿主(计划 §6.4 前置3/§8.2):
 * Tiptap 编辑器是内存大头且内部依赖 window.__aidocs 全局单例——
 * 因此无论多少 word tab/pane,编辑器实例全局只挂载一份(React root 常驻),
 * 通过 DOM reparent"搬"进当前激活的 word pane;隐藏/切换不销毁状态。
 */

import type { WritingTurn } from '@shared/docxWriting'
import { createRoot } from 'react-dom/client'
import { normalizeKeyPath, samePath } from '@shared/paths'
import { App as WordEditorApp } from '../components/word/App'
import { LocaleProvider } from '../components/word/i18n/locale'
import { useLayoutStore } from './layout-store'
import { useLinkageStore } from './linkage-store'
import { showSideTool } from './desktopGrid'

import { useWorkspaceCatalog } from '../stores/workspaceCatalog'
import { closeTabInLayout, collectAllPanes, type PaneTab, type WorkspaceLayout } from './layout-model'

function captureWordScope() {
  const { layout, workspaceId } = useLayoutStore.getState()
  const { catalog, activeWorkspaceId } = useWorkspaceCatalog.getState()
  const fallback = { workspaceId: workspaceId ?? 'current', sessionId: null }
  if (!catalog || !workspaceId || activeWorkspaceId !== workspaceId) return fallback
  const space = catalog.workspaces.find(w => w.id === workspaceId && w.archivedAt == null)
  if (!space || !catalog.projects.some(p => p.id === space.projectId && p.archivedAt == null)) return fallback
  const panes = collectAllPanes(layout.root)
  const primary = panes[0]
  const main = primary?.tabs.find(t => t.tabId === primary.focusedTabId)?.target
  if (primary?.hidden || main?.kind !== 'chat' || !main.sessionId || main.sessionId === '__boot__') return fallback
  const id = main.sessionId
  if (!Object.hasOwn(catalog.sessionWorkspaces, id) || catalog.sessionWorkspaces[id] !== workspaceId) return fallback
  if (panes.some(p => !p.hidden && p.tabs.some(t => t.tabId === p.focusedTabId &&
      t.target.kind === 'chat' && t.target.sessionId !== id))) return fallback
  return { workspaceId, sessionId: id }
}
type WordScope = ReturnType<typeof captureWordScope>

/** Only a confirmed save of the active chat's new draft may open an editor.
 * Credit the correct session even if a native Word tab is already displaying it.
 * Do not replace an unrelated editor, silently reopen a parked tab, or interrupt a user edit. */
export async function followSavedWordDraft(
  path: string, workspace: string, workspaceId: string, sessionId: string, listening: () => boolean,
): Promise<void> {
  const layoutKey = useLayoutStore.getState().layoutKey
  const folder = normalizeKeyPath(workspace).replace(/\/+$/, '') + '/'
  const key = normalizeKeyPath(path)
  if (!key.startsWith(folder) || !key.endsWith('.docx') || key.split('/').includes('..')) return
  if (!useWorkspaceCatalog.getState().catalog?.sessionWorkspaces[sessionId])
    await useWorkspaceCatalog.getState().refresh()
  const state = useLayoutStore.getState()
  const scope = captureWordScope()
  if (!listening() || state.layoutKey !== layoutKey || scope.workspaceId !== workspaceId ||
      scope.sessionId !== sessionId) return
  const link = useLinkageStore.getState()
  link.setLastTouch(path, sessionId)
  if (link.isSuppressed(path) || hasUnsavedWordChanges() || closePending) return
  const sides = collectAllPanes(state.layout.root).slice(1)
  if (sides.some(p => p.tabs.some(t => t.target.kind === 'word' && samePath(t.target.path, path)))) return
  const visible = sides.filter(p => !p.hidden && p.tabs.some(t => t.tabId === p.focusedTabId && t.target.kind === 'word'))
  if (visible.length) {
    const tab = activeWordTab(state)
    if (visible.length !== 1 || tab?.target.kind !== 'word' || tab.target.path ||
        link.followPaused[tab.tabId] || getWordCurrentPath()) return
    if (state.retargetTab(tab.tabId, { kind: 'word', path })) {
      link.setPanePreference(sessionId, visible[0].id)
      state.focusPane(visible[0].id)
    }
    return
  }
  link.setPanePreference(sessionId, showSideTool({ kind: 'word', path }))
}

let closePending: Promise<boolean> | undefined

let hostEl: HTMLDivElement | null = null
let mounted = false
let activeContainer: HTMLElement | null = null
let request = 0
let documentOwner: string | undefined
let documentLayoutKey: string | undefined

type WordBridge = {
  openPath: (path: string, canCommit: () => boolean, scope: WordScope) => Promise<string | undefined>
  newBlank: (canCommit: () => boolean, scope: WordScope) => Promise<boolean | undefined>
  releaseDocument?: () => Promise<boolean>
  requestTabClose?: () => Promise<void>
  boundSession?: () => string | null
  freezeWritingTurn?: (workspaceId: string, sessionId: string, current: () => boolean) =>
    (() => Promise<(() => { turn: WritingTurn; accept: (runId?: string) => void } | null) | null>) | null
  getFilePath: () => string | null | undefined
  isReady?: () => boolean
  cancelPendingOpen?: () => void
  hasUnsavedChanges: () => boolean
}

function bridge(): WordBridge | undefined {
  return (window as unknown as { __aidocs?: WordBridge }).__aidocs
}

// Chat focus must not cause a retained single editor to open the first sibling.
// Remember a tab identity within its layout, never a title, path or session guess.
let wordTarget: { layoutKey: string; tabId: string } | undefined
export function activeWordTab({ layout, layoutKey }: { layout: WorkspaceLayout; layoutKey: string }): PaneTab | undefined {
  let only: PaneTab | undefined
  let count = 0
  let retained: PaneTab | undefined
  const prior = wordTarget?.layoutKey === layoutKey ? wordTarget.tabId : undefined
  for (const pane of collectAllPanes(layout.root)) {
    if (pane.hidden) continue
    const tab = pane.tabs.find(t => t.tabId === pane.focusedTabId)
    if (tab?.target.kind !== 'word') continue
    if (pane.id === layout.focusedPaneId) return tab
    if (tab.tabId === prior) retained = tab
    only = tab
    count++
  }
  // Initial restoration with one tab is unambiguous. Losing a known target
  // requires the user to activate another document even if only one remains.
  return prior ? retained : count === 1 ? only : undefined
}

function captureOwner() {
  const owner = documentOwner, container = activeContainer, key = documentLayoutKey
  const host = hostEl, token = request
  if (!host || !owner || !container) return null
  const auxiliary = owner === 'library' || owner === 'workbench'
  const visible = () => key === useLayoutStore.getState().layoutKey &&
    (auxiliary || activeWordTab(useLayoutStore.getState())?.tabId === owner)
  const current = () => token === request && documentOwner === owner && activeContainer === container &&
    host.parentElement === container && container.isConnected && visible()
  return { current, close: async (discard?: () => Promise<boolean>) => {
    // Never release a draft if the last visible pane cannot be closed.
    if (!auxiliary && !closeTabInLayout(useLayoutStore.getState(), owner)) return false
    if (!current() || !(await releaseOwner(owner, discard)) || !visible()) return false
    if (!auxiliary) return useLayoutStore.getState().closeTab(owner)
    container.dispatchEvent(new CustomEvent('word-owner-closed'))
    return true
  } }
}

// No document text, file name or ticket is appended to the model prompt.
export function freezeActiveWordTurn(workspaceId: string, sessionId: string, composer: () => boolean) {
  const owner = captureOwner(), api = bridge()
  if (!owner?.current() || !api?.freezeWritingTurn || !sessionId || sessionId === '__boot__') return null
  const path = api.getFilePath()
  const visible = () => {
    const state = useLayoutStore.getState()
    const active = state.workspaceId
    const tab = activeWordTab(state)
    const current = bridge()?.getFilePath()
    return composer() && owner.current() && active === workspaceId && tab?.tabId === documentOwner &&
      tab?.target.kind === 'word' && !!path && !!current && samePath(path, current) && samePath(tab.target.path, path)
  }
  if (!visible()) return null
  const main = collectAllPanes(useLayoutStore.getState().layout.root)[0]
  const chat = main?.tabs.find(t => t.tabId === main.focusedTabId)?.target
  if (!main || main.hidden || chat?.kind !== 'chat' || chat.sessionId !== sessionId) return null
  const finish = api.freezeWritingTurn(workspaceId, sessionId, () => {
    const scope = captureWordScope()
    return visible() && scope.workspaceId === workspaceId && scope.sessionId === sessionId
  })
  if (!finish) return null
  return async () => {
    // session:create has already returned a real id. Refresh an older renderer catalogue once.
    if (!useWorkspaceCatalog.getState().catalog?.sessionWorkspaces[sessionId])
      await useWorkspaceCatalog.getState().refresh()
    if (!visible()) return null
    return finish()
  }
}

function ensureMounted(): void {
  if (mounted || typeof document === 'undefined') return
  hostEl = document.createElement('div')
  hostEl.setAttribute('data-word-host', 'singleton')
  hostEl.style.width = '100%'
  hostEl.style.height = '100%'
  hostEl.style.display = 'none'
  document.body.appendChild(hostEl)
  // 诊断:渲染期/效果期未捕获错误全部记录(window.__wordMountError)
  const w = window as unknown as Record<string, unknown>
  const record = (label: string) => (ev: unknown) => {
    const e = ev as { message?: string; error?: Error; reason?: unknown }
    const err = e.error ?? e.reason ?? e.message ?? ev
    w.__wordMountError = `${label}: ${err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)}`
    console.error('[wordHost]', label, err)
  }
  window.addEventListener('error', record('error'))
  window.addEventListener('unhandledrejection', record('rejection'))
  createRoot(hostEl, {
    onRecoverableError: (err) => {
      w.__wordMountError = `recoverable: ${err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)}`
      console.error('[wordHost] recoverable error:', err)
    },
  }).render(
    <LocaleProvider initial="zh">
      <WordEditorApp embedded captureScope={captureWordScope} captureOwner={captureOwner} />
    </LocaleProvider>
  )
  mounted = true
}

function acquireWordHost(container: HTMLElement): void {
  if (!hostEl) return
  if (hostEl.parentElement !== container) {
    container.appendChild(hostEl)
  }
  hostEl.style.display = 'block'
}

/** 从容器脱离并隐藏(不销毁,保活) */
export function hideWordHost(container?: HTMLElement): void {
  if (container && container !== activeContainer) return
  ++request
  bridge()?.cancelPendingOpen?.()
  activeContainer = null
  hostEl?.remove()
}

export type WordOpenResult = 'ready' | 'dirty' | 'failed' | 'cancelled'

/** One owner at a time, including while the bridge, file read or parser is
 * pending. Never show the previous document under a new tab's title. */
export async function openWordPath(
  path: string,
  container: HTMLElement,
  owner: string
): Promise<WordOpenResult> {
  const openingScope = captureWordScope()
  const start = useLayoutStore.getState()
  const tab = activeWordTab(start)
  if (tab?.tabId === owner) wordTarget = { layoutKey: start.layoutKey, tabId: owner }
  if (closePending && !(await closePending)) return 'dirty'
  if (tab?.tabId === owner && (start.layoutKey !== useLayoutStore.getState().layoutKey ||
      activeWordTab(useLayoutStore.getState())?.tabId !== owner || !container.isConnected)) return 'cancelled'
  ensureMounted()
  const token = ++request
  const layoutKey = useLayoutStore.getState().layoutKey
  activeContainer = container
  const isCurrent = () => token === request && container.isConnected && useLayoutStore.getState().layoutKey === layoutKey
  const canCommit = () => isCurrent() && bridge()?.hasUnsavedChanges() === false
  try {
    const started = Date.now()
    let api = bridge()
    while (!api || api.isReady?.() === false) {
      if (!isCurrent()) return 'cancelled'
      if (Date.now() - started > 10_000) return 'failed'
      await new Promise(resolve => setTimeout(resolve, 100))
      api = bridge()
    }
    if (!isCurrent()) return 'cancelled'
    const current = api.getFilePath()
    const sameWorkspace = documentLayoutKey === layoutKey
    const sameFile = sameWorkspace && path && current && samePath(path, current)
    const sameBlank = !path && !current && sameWorkspace && documentOwner === owner
    if (api.hasUnsavedChanges() && (!sameWorkspace || !(sameFile || sameBlank))) return 'dirty'
    // Re-acquiring this editor also invalidates an older File > Open picker.
    api.cancelPendingOpen?.()
    if (!sameFile && !sameBlank) {
      if (path) {
        const result = await api.openPath(path, canCommit, openingScope)
        if (!isCurrent()) return 'cancelled'
        if (result !== 'ok' && result !== 'password') return api.hasUnsavedChanges() ? 'dirty' : 'failed'
      } else {
        const created = await api.newBlank(canCommit, openingScope)
        if (!isCurrent()) return 'cancelled'
        if (!created) return api.hasUnsavedChanges() ? 'dirty' : 'failed'
      }
    }
    documentOwner = owner
    documentLayoutKey = layoutKey
    acquireWordHost(container)
    return 'ready'
  } catch {
    return isCurrent() ? 'failed' : 'cancelled'
  }
}

export function getWordCurrentPath(): string | null {
  return documentLayoutKey === useLayoutStore.getState().layoutKey ? bridge()?.getFilePath() ?? null : null
}

export function hasUnsavedWordChanges(): boolean {
  return bridge()?.hasUnsavedChanges() ?? false
}

export function requestWordTabClose(tabId: string): boolean {
  const api = bridge()
  if (!ownsWordDocument(tabId) || !captureOwner()?.current() || !api?.requestTabClose) return false
  if (!closeTabInLayout(useLayoutStore.getState(), tabId)) return false
  void api.requestTabClose()
  return true
}

/** The sole open Word document, including when its React root is parked off-screen. */
export function ownsWordDocument(tabId: string): boolean {
  return documentLayoutKey === useLayoutStore.getState().layoutKey && documentOwner === tabId
}

export function boundWordSession(): string | null {
  return bridge()?.boundSession?.() ?? null
}

/** Only an explicit close or actual removal of the owner tab ends a lease. */
export function closeWordOwner(owner: string): Promise<boolean> {
  return releaseOwner(owner)
}

async function releaseOwner(owner: string, discard?: () => Promise<boolean>): Promise<boolean> {
  if (documentOwner !== owner) return true
  if (closePending) return closePending
  const api = bridge()
  if (!api?.releaseDocument || (!discard && api.hasUnsavedChanges())) return false
  ++request
  api.cancelPendingOpen?.()
  const result = (discard ? discard() : api.releaseDocument()).then(ok => {
    if (ok && documentOwner === owner) {
      documentOwner = undefined
      documentLayoutKey = undefined
      hideWordHost()
    }
    return ok
  }).finally(() => { closePending = undefined })
  closePending = result
  return result
}

useLayoutStore.subscribe((next, prev) => {
  const owner = documentOwner
  if (!owner || documentLayoutKey !== next.layoutKey || next.layout === prev.layout) return
  const has = (layout: typeof next.layout) => collectAllPanes(layout.root)
    .some(p => p.tabs.some(t => t.tabId === owner && t.target.kind === 'word'))
  if (has(prev.layout) && !has(next.layout)) void closeWordOwner(owner)
})
