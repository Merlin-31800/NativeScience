// Native Science DW-001, 2026-12-19. Only the active grant may route commands.
import { randomUUID } from 'node:crypto'
import { ownerForPath, type DocxStorage } from './storage'
let broker: DocxStorage | undefined
import type { BrowserWindow as BrowserWindowType, IpcMainEvent } from 'electron'

import { ipcMain, webContents } from 'electron'

/**
 * Shell-main half of the MCP <-> docs-editor bridge.
 * Aligned 1:1 with GenOffice docs-bridge architecture.
 *
 * Drives the visible Word editor in the right-hand workbench drawer:
 * - Listens for docs:mcp-ready when Word editor mounts
 * - Pushes editor commands over docs:mcp-command
 * - Resolves matching docs:mcp-result
 * - Broadcasts focus and external file modification events
 */

const READY_TIMEOUT_MS = 10_000
const COMMAND_TIMEOUT_MS = 60_000

interface PendingCommand {
  binding?: string
  wcId: number
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const readyIds = new Set<number>()
interface ReadyWaiter {
  resolve: () => void
  reject: (error: Error) => void
}
const readyWaiters = new Map<number, ReadyWaiter[]>()
const watchedIds = new Set<number>()
const pending = new Map<string, PendingCommand>()

let installed = false
let getWinRef: (() => BrowserWindowType | null) | null = null
const documentRoots = new Set<string>()
const snapshotListeners = new Set<(snapshot: { ready: boolean; allowedRoots: string[] }) => void>()

export function getDocumentCapabilitiesSnapshot(): { ready: boolean; allowedRoots: string[] } {
  return { ready: isDocsEditorReady(), allowedRoots: [...documentRoots].sort() }
}

export function subscribeDocumentCapabilitiesSnapshot(
  listener: (snapshot: { ready: boolean; allowedRoots: string[] }) => void,
): () => void {
  snapshotListeners.add(listener)
  return () => {
    snapshotListeners.delete(listener)
  }
}

function publishDocumentSnapshot(): void {
  const snapshot = getDocumentCapabilitiesSnapshot()
  for (const listener of snapshotListeners) {
    try {
      listener(snapshot)
    } catch {
      /* a restarting Host must not disrupt the editor */
    }
  }
}

function documentError(
  code: 'NO_EDITOR' | 'PATH_MISMATCH' | 'OUTCOME_UNKNOWN',
  message: string,
): Error {
  return Object.assign(new Error(message), { code })
}

// R11 路径寻址(计划 §6.4):path(canonical key)→ 就绪实例。多文档多 pane 下命令不再广播。
import { normalizeKeyPath } from '../../shared/paths'

const wcIdByDocPath = new Map<string, number>()
const docPathsByWcId = new Map<number, Set<string>>()
// A ready window may still contain the previous tab. Only an acknowledgement
// from the editor bound to this exact grant can enable native draft dispatch.
const draftGrantByWc = new Map<number, string>()

function registerDocPath(wcId: number, rawPath: unknown, draftGrant: unknown) {
  unregisterWcPaths(wcId)
  if (typeof rawPath !== 'string' || !rawPath) return
  const owner = ownerForPath(rawPath)
  if (!owner || owner.wc !== wcId) return
  const key = normalizeKeyPath(rawPath)
  wcIdByDocPath.set(key, wcId)
  docPathsByWcId.set(wcId, new Set([key]))
  if (owner === broker?.get(wcId) && typeof draftGrant === 'string' && draftGrant && draftGrant === owner.grantId)
    draftGrantByWc.set(wcId, draftGrant)
  publishDocumentSnapshot()
}

function unregisterWcPaths(wcId: number): void {
  draftGrantByWc.delete(wcId)
  const set = docPathsByWcId.get(wcId)
  if (set) {
    for (const key of set) {
      if (wcIdByDocPath.get(key) === wcId) wcIdByDocPath.delete(key)
    }
    docPathsByWcId.delete(wcId)
  }
}

function takeWaiters(wcId: number): ReadyWaiter[] {
  const waiters = readyWaiters.get(wcId) ?? []
  readyWaiters.delete(wcId)
  return waiters
}

function markReady(wcId: number): void {
  readyIds.add(wcId)
  for (const waiter of takeWaiters(wcId)) waiter.resolve()
  publishDocumentSnapshot()
}

function watchDestroyed(wcId: number): void {
  if (!webContents || watchedIds.has(wcId)) return
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed()) return
  watchedIds.add(wcId)
  wc.once('destroyed', () => {
    watchedIds.delete(wcId)
    readyIds.delete(wcId)
    unregisterWcPaths(wcId)
    publishDocumentSnapshot()
    const closed = documentError(
      'OUTCOME_UNKNOWN',
      'The document editor was closed; command outcome is unknown',
    )
    for (const waiter of takeWaiters(wcId)) waiter.reject(closed)
    for (const [requestId, entry] of pending) {
      if (entry.wcId !== wcId) continue
      pending.delete(requestId)
      clearTimeout(entry.timer)
      entry.reject(closed)
    }
  })
}

export function isDocsEditorReady(): boolean {
  if (!webContents) return false
  for (const id of readyIds) {
    const wc = webContents.fromId(id)
    if (wc && !wc.isDestroyed()) return true
  }
  return false
}

export function getActiveDocsWcId(): number | null {
  if (!webContents) return null
  for (const id of readyIds) {
    const wc = webContents.fromId(id)
    if (wc && !wc.isDestroyed()) return id
  }
  return null
}

export function waitForReady(wcId: number, timeoutMs = READY_TIMEOUT_MS): Promise<void> {
  if (readyIds.has(wcId)) return Promise.resolve()
  if (!webContents) return Promise.reject(new Error('WebContents is not available'))
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed())
    return Promise.reject(new Error('The document editor is not available'))
  watchDestroyed(wcId)
  return new Promise((resolve, reject) => {
    const waiters = readyWaiters.get(wcId) ?? []
    const timer = setTimeout(() => {
      const list = readyWaiters.get(wcId)
      if (list) {
        const at = list.indexOf(waiter)
        if (at >= 0) list.splice(at, 1)
        if (list.length === 0) readyWaiters.delete(wcId)
      }
      reject(new Error(`The document editor did not become ready within ${timeoutMs}ms`))
    }, timeoutMs)
    const waiter: ReadyWaiter = {
      resolve: () => {
        clearTimeout(timer)
        resolve()
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    }
    waiters.push(waiter)
    readyWaiters.set(wcId, waiters)
  })
}

// Electron may deliver already queued IPC after the BrowserWindow closed.
// On a destroyed native object even reading webContents/mainFrame can throw.
function fromCurrentEditor(event: IpcMainEvent): boolean {
  try {
    const win = getWinRef?.()
    return !!win && !win.isDestroyed() && !event.sender.isDestroyed() &&
      event.sender === win.webContents && !!event.senderFrame && event.senderFrame === event.sender.mainFrame
  } catch {
    return false
  }
}

/** Register the reply listeners. Safe to call more than once. */
export function installDocsBridge(
  getWin: () => BrowserWindowType | null,
  storage?: DocxStorage,
): void {
  broker = storage
  getWinRef = getWin
  if (installed || !ipcMain) return
  installed = true

  ipcMain.on('docs:mcp-ready', (event, info: unknown) => {
    if (!fromCurrentEditor(event)) return
    const wcId = event.sender.id
    markReady(wcId)
    watchDestroyed(wcId)
    const ready = info as { path?: unknown; draftGrant?: unknown } | null
    registerDocPath(wcId, ready?.path, ready?.draftGrant)
  })

  ipcMain.on('docs:mcp-result', (event, result: unknown) => {
    const payload = result as {
      requestId?: unknown
      ok?: unknown
      result?: unknown
      error?: unknown
    }
    if (!payload || typeof payload.requestId !== 'string') return
    const entry = pending.get(payload.requestId)
    if (!entry) return
    if (!fromCurrentEditor(event)) return
    if (entry.wcId !== event.sender.id) return
    pending.delete(payload.requestId)
    clearTimeout(entry.timer)
    if (payload.ok === true) {
      entry.resolve(payload.result)
    } else {
      const message = typeof payload.error === 'string' ? payload.error : 'Command failed'
      entry.reject(
        message === '__path_mismatch__'
          ? documentError('PATH_MISMATCH', message)
          : new Error(message),
      )
    }
  })
}

/**
 * Execute a command on the live Word editor in the renderer.
 */
export async function runDocsCommand(
  command: string,
  payload: unknown,
  targetWcId?: number,
): Promise<unknown> {
  if (command === 'native_draft' || command === 'draft_tool') throw new Error('GRANT_DENIED')
  const wcId = targetWcId ?? getActiveDocsWcId()
  if (!wcId) {
    throw documentError('NO_EDITOR', 'No active Word editor instance is ready')
  }
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed()) {
    throw documentError('NO_EDITOR', 'The target Word editor is no longer open')
  }

  const requestId: string = randomUUID()
  const result = new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId)
      reject(
        documentError(
          'OUTCOME_UNKNOWN',
          `The document command "${command}" timed out after ${COMMAND_TIMEOUT_MS}ms; execution may have completed`,
        ),
      )
    }, COMMAND_TIMEOUT_MS)
    pending.set(requestId, { wcId, resolve, reject, timer })
  })

  try {
    wc.send('docs:mcp-command', { requestId, command, payload })
  } catch (error) {
    const entry = pending.get(requestId)
    pending.delete(requestId)
    if (entry) {
      clearTimeout(entry.timer)
      entry.reject(
        documentError(
          'OUTCOME_UNKNOWN',
          `Document command dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
    }
  }
  return result
}

/**
 * 按路径寻址的 live 命令(R11,禁跨文档覆写):
 * 只发给"当前打开的就是该文档"的实例;无实例 → 立即抛错(工具走离线分支)。
 * 实例端还会校验 targetPath 与自身文档一致,双重保险。
 */
export async function runDocsCommandForPath(
  command: string,
  docPath: string,
  payload: unknown,
): Promise<unknown> {
  if (command === 'storage.begin' || command === 'storage.commit') {
    if (!broker || !getWinRef?.() || getWinRef()?.isDestroyed()) throw new Error('NO_OWNER')
    return broker.tool(command, docPath, payload)
  }
  const owner = ownerForPath(docPath)
  const request = payload as { sessionId?: unknown; requestId?: unknown }
  if (
    typeof request?.sessionId !== 'string' ||
    !request.sessionId ||
    typeof request.requestId !== 'string' ||
    !request.requestId
  )
    throw new Error('GRANT_DENIED')
  if (command === 'cancel_writing' && !owner) {
    if (!broker) throw new Error('NO_OWNER')
    return broker.cancelTool(docPath, request.sessionId, request.requestId)
  }
  if (!owner) throw documentError('NO_EDITOR', 'NO_LIVE_EDITOR_FOR_PATH')
  const wcId = owner.wc
  if (!readyIds.has(wcId) || broker?.get(wcId) !== owner)
    throw documentError('OUTCOME_UNKNOWN', 'NO_OWNER')
  const key = normalizeKeyPath(docPath)
  const binding = JSON.stringify([
    key,
    wcId,
    owner.ref.docId,
    owner.ref.generation,
    request.sessionId,
    request.requestId,
  ])
  const matched = [...pending.values()].some((p) => p.binding === binding)
  if ((command === 'cancel_writing') !== matched) throw new Error('GRANT_DENIED')
  if (owner.ref.sessionId !== null && owner.ref.sessionId !== request.sessionId)
    throw new Error('GRANT_DENIED')
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed()) {
    unregisterWcPaths(wcId)
    throw documentError('NO_EDITOR', `NO_LIVE_EDITOR_FOR_PATH:${docPath}`)
  }
  const requestId: string = randomUUID()
  const result = new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId)
      reject(
        documentError(
          'OUTCOME_UNKNOWN',
          `The document command "${command}" timed out after ${COMMAND_TIMEOUT_MS}ms; execution may have completed`,
        ),
      )
    }, COMMAND_TIMEOUT_MS)
    pending.set(requestId, {
      wcId,
      resolve,
      reject,
      timer,
      binding: command === 'cancel_writing' ? undefined : binding,
    })
  })
  try {
    wc.send('docs:mcp-command', { requestId, command, payload, targetPath: key })
  } catch (error) {
    const entry = pending.get(requestId)
    pending.delete(requestId)
    if (entry) {
      clearTimeout(entry.timer)
      entry.reject(
        documentError(
          'OUTCOME_UNKNOWN',
          `Document command dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
    }
  }
  return result
}

export function isActiveDraftOwner(file: string, wc: number) {
  const owner = ownerForPath(file)
  return !!owner && owner.wc === wc && readyIds.has(wc) && broker?.get(wc) === owner &&
    wc === wordDraftTarget()
}

export function isDraftEditorReady(file: string, wc: number, grantId: string) {
  return isActiveDraftOwner(file, wc) && wcIdByDocPath.get(normalizeKeyPath(file)) === wc &&
    draftGrantByWc.get(wc) === grantId && broker?.get(wc)?.grantId === grantId
}

/** Only main's current document window may see a draft. */
export function wordDraftTarget(): number | undefined {
  const win = getWinRef?.()
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) return win.webContents.id
}

export function notifyWordDraftSaved(wc: number, detail: import('../../shared/types').WordDraftSaved): boolean {
  const win = getWinRef?.()
  if (!win || wc !== wordDraftTarget() || win.webContents.id !== wc) return false
  win.webContents.send('docs:draft-saved', detail)
  return true
}

export function notifyWordDraftStreaming(detail: import('../../shared/types').WordDraftStreaming): void {
  if (wordDraftTarget() !== undefined) getWinRef?.()?.webContents.send('docs:draft-stream', detail)
}

/**
 * Notify the UI to open the right-side Word drawer and focus the given file.
 */
export function notifyFocusWordDoc(filePath: string): void {
  const win = getWinRef?.()
  if (win && !win.isDestroyed()) {
    win.webContents.send('agent:word-focus', { filePath })
  }
}

/**
 * Notify the Word editor that a file was modified on disk so it can reload.
 * 统一经 FileChangeHub(50ms 合并 + canonical key),联动层唯一信号源。
 */
import { FileChangeHub } from './fileChangeHub'
let hub: FileChangeHub | null = null
function getHub(): FileChangeHub {
  if (!hub) {
    hub = new FileChangeHub({
      send: (channel, payload) => {
        const win = getWinRef?.()
        if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
      },
    })
  }
  return hub
}

export function notifyWordFileChanged(filePath: string): void {
  getHub().notifyChanged(filePath, 'tool')
}

/** docs:save/save-as 成功后的通知入口(编辑器保存路径) */
export function notifyDocsSavedByEditor(filePath: string): void {
  getHub().notifyChanged(filePath, 'editor')
}
