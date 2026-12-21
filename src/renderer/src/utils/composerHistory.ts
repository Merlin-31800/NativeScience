import type { ChatAttachment, ChatMessage, ComposerHistoryRecord } from '@shared/types'
import type { ComposerAttachment } from '../types/composerAttachments'

export interface ComposerHistoryEntry {
  text: string
  attachments: ChatAttachment[]
}

export interface ComposerHistoryStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function composerHistoryEntriesFromHost(records: ComposerHistoryRecord[]): ComposerHistoryEntry[] {
  return records
    .filter(record => record && typeof record.text === 'string' && Array.isArray(record.attachments))
    .slice(-MAX_PERSISTED_COMPOSER_HISTORY)
    .map(record => ({ text: record.text, attachments: record.attachments }))
}

export const COMPOSER_HISTORY_STORAGE_KEY = 'nexus_composer_history_v1'
export const MAX_PERSISTED_COMPOSER_HISTORY = 100
const MAX_PERSISTED_DATA_URL_CHARS = 512 * 1024
const MAX_PERSISTED_HISTORY_CHARS = 2 * 1024 * 1024

function safeAttachmentPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(path)
}

function safeImageDataUrl(dataUrl: unknown): dataUrl is string {
  return typeof dataUrl === 'string' && dataUrl.length <= MAX_PERSISTED_DATA_URL_CHARS &&
    /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+=*$/i.test(dataUrl)
}

function defaultStorage(): ComposerHistoryStorage | undefined {
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis
      ? (globalThis.localStorage as unknown as ComposerHistoryStorage)
      : undefined
  } catch {
    return undefined
  }
}

function historyKey(entry: ComposerHistoryEntry): string {
  return JSON.stringify([
    entry.text,
    entry.attachments.map((attachment) => [attachment.id, attachment.name, attachment.path, attachment.dataUrl])
  ])
}

function sanitizeEntry(value: unknown): ComposerHistoryEntry | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as { text?: unknown; attachments?: unknown }
  if (typeof candidate.text !== 'string' || !Array.isArray(candidate.attachments)) return null
  const attachments = candidate.attachments.filter((attachment): attachment is ChatAttachment => {
    if (!attachment || typeof attachment !== 'object') return false
    const a = attachment as Partial<ChatAttachment>
    return a.type === 'image' && typeof a.id === 'string' && typeof a.name === 'string' &&
      typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0
  }).map((attachment) => ({
    id: attachment.id,
    type: 'image' as const,
    name: attachment.name,
    size: attachment.size,
    ...(typeof attachment.mimeType === 'string' ? { mimeType: attachment.mimeType } : {}),
    ...(safeAttachmentPath(attachment.path) ? { path: attachment.path } : {}),
    ...(safeImageDataUrl(attachment.dataUrl)
      ? { dataUrl: attachment.dataUrl }
      : {})
  }))
  return { text: candidate.text.slice(0, 20_000), attachments }
}

export function loadPersistentComposerHistory(storage: ComposerHistoryStorage | undefined = defaultStorage()): ComposerHistoryEntry[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(COMPOSER_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map(sanitizeEntry).filter((entry): entry is ComposerHistoryEntry => Boolean(entry)).slice(-MAX_PERSISTED_COMPOSER_HISTORY)
  } catch {
    return []
  }
}

export function savePersistentComposerHistory(
  entries: ComposerHistoryEntry[],
  storage: ComposerHistoryStorage | undefined = defaultStorage()
): ComposerHistoryEntry[] {
  const candidates = entries.slice(-MAX_PERSISTED_COMPOSER_HISTORY)
  const deduped: ComposerHistoryEntry[] = []
  const seen = new Set<string>()
  let totalChars = 0
  for (let index = candidates.length - 1; index >= 0; index--) {
    const entry = sanitizeEntry(candidates[index])
    if (!entry) continue
    const key = historyKey(entry)
    if (seen.has(key)) continue
    const encodedSize = JSON.stringify(entry).length
    if (encodedSize > MAX_PERSISTED_HISTORY_CHARS || totalChars + encodedSize > MAX_PERSISTED_HISTORY_CHARS) continue
    seen.add(key)
    deduped.unshift(entry)
    totalChars += encodedSize
  }
  if (storage) {
    try { storage.setItem(COMPOSER_HISTORY_STORAGE_KEY, JSON.stringify(deduped)) } catch {}
  }
  return deduped
}

export function rememberComposerHistory(
  entries: ComposerHistoryEntry[],
  storage: ComposerHistoryStorage | undefined = defaultStorage()
): ComposerHistoryEntry[] {
  if (!entries.length) return loadPersistentComposerHistory(storage)
  return savePersistentComposerHistory([...loadPersistentComposerHistory(storage), ...entries], storage)
}

export function mergeComposerHistory(
  sessionEntries: ComposerHistoryEntry[],
  persistentEntries: ComposerHistoryEntry[],
  maxEntries = MAX_PERSISTED_COMPOSER_HISTORY
): ComposerHistoryEntry[] {
  const merged: ComposerHistoryEntry[] = []
  const seen = new Set<string>()
  for (const entry of [...persistentEntries, ...sessionEntries]) {
    const key = historyKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  return merged.slice(-maxEntries)
}

export function findPreviousComposerHistory(
  entries: ComposerHistoryEntry[],
  query: string,
  beforeIndex = entries.length,
  seenTexts: ReadonlySet<string> = new Set()
): { entry: ComposerHistoryEntry; index: number } | null {
  const normalized = query.trim().toLocaleLowerCase()
  for (let index = Math.min(beforeIndex - 1, entries.length - 1); index >= 0; index--) {
    const entry = entries[index]
    if (seenTexts.has(entry.text)) continue
    if (!normalized || entry.text.toLocaleLowerCase().includes(normalized)) return { entry, index }
  }
  return null
}

/** Match Codex's shell-style boundary gate for normal Up/Down navigation. */
export function shouldHandleComposerNavigation(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  lastRecalledText: string | null,
  hasHistory: boolean
): boolean {
  if (!hasHistory) return false
  if (text.length === 0) return true
  if (selectionStart !== selectionEnd || (selectionStart !== 0 && selectionStart !== text.length)) return false
  return lastRecalledText === text
}

/** The visible prompt stores attachment badges; history recall should restore the prompt text and chips separately. */
export function historyPromptText(content: string): string {
  const marker = '📎 附带附件：'
  if (content.trimStart().startsWith(marker)) return ''
  const markerIndex = content.indexOf('\n\n' + marker)
  return (markerIndex >= 0 ? content.slice(0, markerIndex) : content).trim()
}

export function buildComposerHistory(messages: ChatMessage[]): ComposerHistoryEntry[] {
  return messages
    .filter((message) => message.role === 'user' && (message.content.trim().length > 0 || Boolean(message.attachments?.length)))
    .map((message) => ({ text: historyPromptText(message.content), attachments: message.attachments ?? [] }))
}

export const RESTORED_IMAGE_PLACEHOLDER =
  'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="64" height="64"%3E%3Crect width="64" height="64" rx="10" fill="%23e5e7eb"/%3E%3Cpath d="M15 45l12-13 8 8 6-6 8 11H15z" fill="%239ca3af"/%3E%3Ccircle cx="42" cy="23" r="5" fill="%239ca3af"/%3E%3C/svg%3E'

export function restoreComposerAttachments(attachments: ChatAttachment[]): ComposerAttachment[] {
  return attachments.map((attachment) => {
    const dataUrl = safeImageDataUrl(attachment.dataUrl)
      ? attachment.dataUrl
      : undefined
    return {
      id: attachment.id,
      type: 'image' as const,
      name: attachment.name,
      size: attachment.size,
      mimeType: attachment.mimeType,
      previewUrl: dataUrl || RESTORED_IMAGE_PLACEHOLDER,
      ...(dataUrl ? { dataUrl } : {}),
      ...(safeAttachmentPath(attachment.path) ? { path: attachment.path } : {})
    }
  })
}
