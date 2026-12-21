import { chmod, open, readFile, mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ChatAttachment, ComposerHistoryBatch, ComposerHistoryBatchCursor, ComposerHistoryLogMetadata, ComposerHistoryRecord } from '../../shared/types'

/**
 * Host-owned append-only composer history.  The on-disk envelope deliberately
 * follows Codex's history.jsonl shape (`session_id`, `ts`, `text`) and carries
 * desktop-only image metadata alongside it.
 */
interface PersistedComposerHistoryRecord {
  session_id: string
  ts: number
  text: string
  attachments: ChatAttachment[]
}

export const MAX_COMPOSER_HISTORY_RECORDS = 1000
export const MAX_COMPOSER_HISTORY_TEXT_CHARS = 20_000
export const MAX_COMPOSER_HISTORY_ATTACHMENTS = 20
export const MAX_COMPOSER_HISTORY_DATA_URL_CHARS = 512 * 1024
export const MAX_COMPOSER_HISTORY_RECORD_CHARS = 2 * 1024 * 1024
export const MAX_COMPOSER_HISTORY_FILE_BYTES = 2 * 1024 * 1024
export const MAX_COMPOSER_HISTORY_BATCH_ENTRIES = 100

const LOCK_RETRY_MS = 15
const LOCK_TIMEOUT_MS = 15_000
const STALE_LOCK_MS = 60_000
const MAX_BATCH_ROWS = 128
const MAX_BATCH_BYTES = 64 * 1024

function attachmentKey(attachment: ChatAttachment): unknown[] {
  return [attachment.id, attachment.name, attachment.mimeType, attachment.size, attachment.path, attachment.dataUrl]
}

function entryKey(entry: Pick<ComposerHistoryRecord, 'text' | 'attachments'> & Partial<Pick<ComposerHistoryRecord, 'sessionId'>>): string {
  return JSON.stringify([entry.sessionId ?? '', entry.text, entry.attachments.map(attachmentKey)])
}

function sanitizeAttachments(value: unknown): ChatAttachment[] {
  if (!Array.isArray(value)) return []
  const result: ChatAttachment[] = []
  let totalDataUrlChars = 0
  for (const candidate of value.slice(0, MAX_COMPOSER_HISTORY_ATTACHMENTS)) {
    if (!candidate || typeof candidate !== 'object') continue
    const raw = candidate as Partial<ChatAttachment>
    if (raw.type !== 'image' || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) continue
    if (typeof raw.size !== 'number' || !Number.isFinite(raw.size) || raw.size < 0 || raw.size > 100 * 1024 * 1024) continue
    const path = typeof raw.path === 'string' && raw.path.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(raw.path) ? raw.path : undefined
    const dataUrl = typeof raw.dataUrl === 'string' && raw.dataUrl.length <= MAX_COMPOSER_HISTORY_DATA_URL_CHARS &&
      /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+=*$/i.test(raw.dataUrl) &&
      totalDataUrlChars + raw.dataUrl.length <= MAX_COMPOSER_HISTORY_RECORD_CHARS
      ? raw.dataUrl
      : undefined
    totalDataUrlChars += dataUrl?.length ?? 0
    result.push({
      id: raw.id.slice(0, 256),
      type: 'image',
      name: raw.name.slice(0, 512),
      size: raw.size,
      ...(typeof raw.mimeType === 'string' && raw.mimeType.length <= 128 ? { mimeType: raw.mimeType } : {}),
      ...(path ? { path } : {}),
      ...(dataUrl ? { dataUrl } : {}),
    })
  }
  return result
}

function sanitizeEntry(sessionId: string, value: unknown, ts = Math.floor(Date.now() / 1000)): ComposerHistoryRecord | null {
  if (!sessionId || sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(sessionId)) return null
  if (!value || typeof value !== 'object') return null
  const candidate = value as { text?: unknown; attachments?: unknown }
  if (typeof candidate.text !== 'string') return null
  const entry = {
    sessionId,
    ts: Number.isFinite(ts) ? Math.max(0, Math.floor(ts)) : Math.floor(Date.now() / 1000),
    text: candidate.text.slice(0, MAX_COMPOSER_HISTORY_TEXT_CHARS),
    attachments: sanitizeAttachments(candidate.attachments),
  }
  if (!entry.text.trim() && entry.attachments.length === 0) return null
  if (JSON.stringify(entry).length > MAX_COMPOSER_HISTORY_RECORD_CHARS) return null
  return entry
}

function toPersisted(record: ComposerHistoryRecord): PersistedComposerHistoryRecord {
  return { session_id: record.sessionId, ts: record.ts, text: record.text, attachments: record.attachments }
}

function fromPersisted(value: unknown): ComposerHistoryRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<PersistedComposerHistoryRecord>
  if (typeof raw.session_id !== 'string' || typeof raw.ts !== 'number' || typeof raw.text !== 'string') return null
  return sanitizeEntry(raw.session_id, { text: raw.text, attachments: raw.attachments }, raw.ts)
}

export class ComposerHistoryStore {
  private readonly lockPath: string

  constructor(private readonly filePath: string) {
    this.lockPath = join(dirname(filePath), `${filePath.split(/[\\/]/).pop() || 'history.jsonl'}.lock`)
  }

  async init(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    try { await chmod(this.filePath, 0o600) } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  async readAll(): Promise<ComposerHistoryRecord[]> {
    return this.withLock(() => this.readAllUnlocked())
  }

  private async readAllUnlocked(): Promise<ComposerHistoryRecord[]> {
    const lines = await this.readLinesUnlocked().catch((error: any) => {
      if (error?.code === 'ENOENT') return []
      throw error
    })
    const records: ComposerHistoryRecord[] = []
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const record = fromPersisted(JSON.parse(line))
        if (record) records.push(record)
      } catch {
        // A crashed writer can leave a torn final line.  Keep valid history.
      }
    }
    return records.slice(-MAX_COMPOSER_HISTORY_RECORDS)
  }

  async metadata(): Promise<ComposerHistoryLogMetadata> {
    return this.withLock(async () => {
      try {
        const fileStat = await stat(this.filePath)
        return { logId: this.logId(fileStat), entryCount: (await this.readLinesUnlocked()).length }
      } catch (error: any) {
        if (error?.code === 'ENOENT') return { logId: '0', entryCount: 0 }
        throw error
      }
    })
  }

  async lookup(logId: string, offset: number): Promise<ComposerHistoryRecord | null> {
    return this.withLock(async () => {
      let fileStat: Awaited<ReturnType<typeof stat>>
      try { fileStat = await stat(this.filePath) } catch { return null }
      if (logId && logId !== '0' && this.logId(fileStat) !== logId) return null
      const line = (await this.readLinesUnlocked())[offset]
      if (!line?.trim()) return null
      try { return fromPersisted(JSON.parse(line)) } catch { return null }
    })
  }

  async lookupBatch(cursor: ComposerHistoryBatchCursor): Promise<ComposerHistoryBatch> {
    return this.withLock(async () => {
      let fileStat: Awaited<ReturnType<typeof stat>>
      try { fileStat = await stat(this.filePath) } catch (error: any) {
        if (error?.code === 'ENOENT') return { logId: '0', entries: [], stale: cursor.logId !== '0' }
        throw error
      }
      const logId = this.logId(fileStat)
      if (cursor.logId && cursor.logId !== '0' && cursor.logId !== logId) return { logId, entries: [], stale: true }
      const lines = await this.readLinesUnlocked()
      const byteOffsets: number[] = []
      let byteOffset = 0
      for (const line of lines) {
        byteOffsets.push(byteOffset)
        byteOffset += Buffer.byteLength(`${line}\n`, 'utf8')
      }
      if (cursor.anchorOffset === undefined && cursor.expectedCount !== undefined && lines.length < cursor.expectedCount) {
        return { logId, entries: [], stale: true }
      }
      if (cursor.anchorOffset !== undefined && lines[cursor.anchorOffset] !== cursor.anchorLine) {
        return { logId, entries: [], stale: true }
      }
      if (cursor.anchorOffset !== undefined && cursor.byteAnchor !== undefined && byteOffsets[cursor.anchorOffset] !== cursor.byteAnchor) {
        return { logId, entries: [], stale: true }
      }
      if (cursor.endOffset < 0 || !lines.length) return { logId, entries: [], stale: false }
      const end = Math.min(cursor.endOffset, lines.length - 1)
      const selected: Array<{ offset: number; line: string }> = []
      let bytes = 0
      for (let offset = end; offset >= 0 && selected.length < MAX_BATCH_ROWS; offset--) {
        const line = lines[offset]
        const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8')
        if (selected.length > 0 && bytes + lineBytes > MAX_BATCH_BYTES) break
        selected.push({ offset, line })
        bytes += lineBytes
        if (lineBytes > MAX_BATCH_BYTES) break
      }
      const entries = selected.map(({ offset, line }) => {
        try { return { offset, entry: line.trim() ? fromPersisted(JSON.parse(line)) : null } } catch { return { offset, entry: null } }
      })
      const oldest = selected.at(-1)?.offset
      const nextOlderCursor = oldest !== undefined && oldest > 0
        ? { logId, endOffset: oldest - 1, expectedCount: lines.length, anchorOffset: oldest, anchorLine: lines[oldest], byteAnchor: byteOffsets[oldest] }
        : undefined
      return { logId, entries, ...(nextOlderCursor ? { nextOlderCursor } : {}), stale: false }
    })
  }

  private async readHistoryText(): Promise<string> {
    const fileStat = await stat(this.filePath)
    if (fileStat.size <= MAX_COMPOSER_HISTORY_FILE_BYTES) return readFile(this.filePath, 'utf8')
    const handle = await open(this.filePath, 'r')
    try {
      const length = Math.min(fileStat.size, MAX_COMPOSER_HISTORY_FILE_BYTES)
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, fileStat.size - length)
      return buffer.toString('utf8')
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  private async readLinesUnlocked(): Promise<string[]> {
    const raw = await this.readHistoryText()
    const lines = raw.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line)
    if (lines.at(-1) === '') lines.pop()
    return lines
  }

  private logId(fileStat: Awaited<ReturnType<typeof stat>>): string {
    return `${fileStat.dev ?? 0}:${fileStat.ino ?? 0}:${fileStat.birthtimeMs ?? 0}`
  }

  async append(sessionId: string, entry: Pick<ComposerHistoryRecord, 'text' | 'attachments'>): Promise<boolean> {
    const record = sanitizeEntry(sessionId, entry)
    if (!record) return false
    await this.withLock(async () => {
      await this.writeLines([record])
    })
    return true
  }

  async migrate(sessionId: string, entries: Array<Pick<ComposerHistoryRecord, 'text' | 'attachments'>>): Promise<boolean> {
    if (!Array.isArray(entries)) return false
    const records = entries.slice(-MAX_COMPOSER_HISTORY_BATCH_ENTRIES).map(entry => sanitizeEntry(sessionId, entry)).filter((entry): entry is ComposerHistoryRecord => Boolean(entry))
    if (!records.length) return true
    await this.withLock(async () => {
      const existing = await this.readAllUnlocked()
      const seen = new Set(existing.map(entryKey))
      const pending = records.filter(record => {
        const key = entryKey(record)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      if (pending.length) await this.writeLines(pending)
    })
    return true
  }

  private async writeLines(records: ComposerHistoryRecord[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    if (!records.length) return
    let separator = ''
    try {
      const current = await readFile(this.filePath, 'utf8')
      // Keep the log append-only: if a previous process left a torn final line,
      // terminate it before adding a new complete JSONL record.
      if (current && !current.endsWith('\n')) separator = '\n'
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error
    }
    await writeFile(this.filePath, separator + records.map(record => `${JSON.stringify(toPersisted(record))}\n`).join(''), { encoding: 'utf8', flag: 'a', mode: 0o600 })
    try { await chmod(this.filePath, 0o600) } catch {}
    await this.enforceFileLimit()
  }

  private async enforceFileLimit(): Promise<void> {
    const raw = await readFile(this.filePath, 'utf8')
    if (Buffer.byteLength(raw, 'utf8') <= MAX_COMPOSER_HISTORY_FILE_BYTES) return
    const lines = raw.split(/\r?\n/).filter(Boolean)
    const kept: string[] = []
    let bytes = 0
    for (let index = lines.length - 1; index >= 0; index--) {
      const lineBytes = Buffer.byteLength(`${lines[index]}\n`, 'utf8')
      if (kept.length > 0 && bytes + lineBytes > MAX_COMPOSER_HISTORY_FILE_BYTES) break
      kept.unshift(lines[index])
      bytes += lineBytes
    }
    await writeFile(this.filePath, `${kept.join('\n')}\n`, { encoding: 'utf8', flag: 'w', mode: 0o600 })
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    await this.init()
    const started = Date.now()
    let handle: Awaited<ReturnType<typeof open>> | undefined
    while (!handle) {
      try {
        handle = await open(this.lockPath, 'wx')
        await handle.writeFile(`${process.pid}:${Date.now()}\n`, 'utf8')
      } catch (error: any) {
        await handle?.close().catch(() => undefined)
        handle = undefined
        const contended = error?.code === 'EEXIST' || error?.code === 'EPERM' || error?.code === 'EACCES'
        if (!contended || Date.now() - started >= LOCK_TIMEOUT_MS) throw error
        try {
          const lockStat = await stat(this.lockPath)
          if (Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) await unlink(this.lockPath).catch(() => undefined)
        } catch {}
        await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
      }
    }
    try {
      return await operation()
    } finally {
      await handle.close().catch(() => undefined)
      await unlink(this.lockPath).catch(() => undefined)
    }
  }
}

