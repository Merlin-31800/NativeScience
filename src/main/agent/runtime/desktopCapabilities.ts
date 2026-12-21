import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext } from '../tools/ToolRegistry'
import { setDocsEditorReadyProbe } from '../utils/runtimeContext'
import { setDocumentAllowedRoots } from '../sandbox/SandboxGuard'

export interface DocumentCapabilitiesSnapshot {
  ready: boolean
  allowedRoots: string[]
}

export type DesktopCallContext = Pick<ToolContext, 'sessionId' | 'toolCallId' | 'signal'> & { draftPreview?: boolean }

/** Only the desktop adapter knows Electron. The Agent runtime owns plain data and callbacks. */
export interface DesktopCapabilities {
  isDocsEditorReady?: () => boolean
  runDocsCommand: (command: string, payload: unknown, targetWcId?: number, context?: DesktopCallContext) => Promise<unknown>
  runDocsCommandForPath: (command: string, docPath: string, payload: unknown, context?: DesktopCallContext) => Promise<unknown>
  notifyWordDraftStreaming?: (sessionId: string, text: string) => void
  notifyFocusWordDoc: (filePath: string) => void
  notifyWordFileChanged: (filePath: string) => void
  runBrowserCommand?: (command: string, payload: unknown, context?: DesktopCallContext) => Promise<unknown>
}

let capabilities: DesktopCapabilities | undefined
let snapshot: DocumentCapabilitiesSnapshot = { ready: false, allowedRoots: [] }
const documentQueues = new Map<string, Promise<unknown>>()

export function setDesktopCapabilities(value?: DesktopCapabilities): void {
  capabilities = value
  setDocsEditorReadyProbe(isDocsEditorReady)
}

export function applyDesktopSnapshot(value: DocumentCapabilitiesSnapshot): void {
  snapshot = { ready: value.ready === true, allowedRoots: [...value.allowedRoots] }
  setDocumentAllowedRoots(snapshot.allowedRoots)
  setDocsEditorReadyProbe(isDocsEditorReady)
}

export function isDocsEditorReady(): boolean {
  return capabilities?.isDocsEditorReady?.() ?? snapshot.ready
}

export async function runDocsCommand(command: string, payload: unknown, targetWcId?: number, context?: DesktopCallContext): Promise<unknown> {
  if (!capabilities) throw new Error('NO_LIVE_EDITOR_FOR_PATH:desktop bridge unavailable')
  return capabilities.runDocsCommand(command, payload, targetWcId, context)
}

export async function runDocsCommandForPath(command: string, docPath: string, payload: unknown, context?: DesktopCallContext): Promise<unknown> {
  if (!capabilities) throw new Error(`NO_LIVE_EDITOR_FOR_PATH:${docPath}`)
  return capabilities.runDocsCommandForPath(command, docPath, payload, context)
}

export async function runBrowserCommand(command: string, payload: unknown, context?: DesktopCallContext): Promise<unknown> {
  if (!capabilities?.runBrowserCommand) throw new Error('BROWSER_BRIDGE_UNAVAILABLE: desktop bridge unavailable')
  return capabilities.runBrowserCommand(command, payload, context)
}

export function notifyWordDraftStreaming(sessionId: string, text: string): void {
  capabilities?.notifyWordDraftStreaming?.(sessionId, text)
}

export function notifyFocusWordDoc(filePath: string): void {
  capabilities?.notifyFocusWordDoc(filePath)
}

export function notifyWordFileChanged(filePath: string): void {
  capabilities?.notifyWordFileChanged(filePath)
}

export function canFallbackToHeadless(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined
  const message = error instanceof Error ? error.message : String(error)
  return code === 'NO_EDITOR' || code === 'PATH_MISMATCH' ||
    message.startsWith('NO_LIVE_EDITOR_FOR_PATH:') || message === '__path_mismatch__'
}

/** Serialize reads and mutations of one physical file across all sessions. */
export async function withDocumentExecution<T>(filePath: string, execute: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let canonical = path.resolve(filePath)
  try { canonical = await fs.realpath(canonical) } catch { /* new document */ }
  const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
  const previous = documentQueues.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(() => {
    if (signal?.aborted) throw new Error('Document execution cancelled before invocation')
    return execute()
  })
  documentQueues.set(key, current)
  try { return await current } finally {
    if (documentQueues.get(key) === current) documentQueues.delete(key)
  }
}
