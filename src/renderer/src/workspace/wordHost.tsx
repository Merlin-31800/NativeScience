/**
 * Word 编辑器全局单实例宿主(计划 §6.4 前置3/§8.2):
 * Tiptap 编辑器是内存大头且内部依赖 window.__aidocs 全局单例——
 * 因此无论多少 word tab/pane,编辑器实例全局只挂载一份(React root 常驻),
 * 通过 DOM reparent"搬"进当前激活的 word pane;隐藏/切换不销毁状态。
 */

import { createRoot } from 'react-dom/client'
import { samePath } from '@shared/paths'
import { App as WordEditorApp } from '../components/word/App'
import { LocaleProvider } from '../components/word/i18n/locale'
import { useLayoutStore } from './layout-store'

let hostEl: HTMLDivElement | null = null
let mounted = false
let activeContainer: HTMLElement | null = null
let request = 0
let documentOwner: string | undefined
let documentLayoutKey: string | undefined

type WordBridge = {
  openPath: (path: string, canCommit: () => boolean) => Promise<string | undefined>
  newBlank: (canCommit: () => boolean) => Promise<boolean | undefined>
  getFilePath: () => string | null | undefined
  isReady?: () => boolean
  hasUnsavedChanges: () => boolean
}

function bridge(): WordBridge | undefined {
  return (window as unknown as { __aidocs?: WordBridge }).__aidocs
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
      <WordEditorApp embedded />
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
  ensureMounted()
  const token = ++request
  const layoutKey = useLayoutStore.getState().layoutKey
  activeContainer = container
  const isCurrent = () => token === request && container.isConnected && useLayoutStore.getState().layoutKey === layoutKey
  const canCommit = () => isCurrent() && !bridge()?.hasUnsavedChanges()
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
    const sameFile = path && current && samePath(path, current)
    const sameWorkspace = documentLayoutKey === layoutKey
    const sameBlank = !path && !current && (!documentOwner || (sameWorkspace && documentOwner === owner))
    if (api.hasUnsavedChanges() && (!sameWorkspace || !(sameFile || sameBlank))) return 'dirty'
    if (!sameFile && !sameBlank) {
      if (path) {
        const result = await api.openPath(path, canCommit)
        if (!isCurrent()) return 'cancelled'
        if (result !== 'ok' && result !== 'password') return api.hasUnsavedChanges() ? 'dirty' : 'failed'
      } else {
        const created = await api.newBlank(canCommit)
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
