import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { mkdir, readFile, stat, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { SessionSummary, ChatMessage } from '../../shared/types'
import type { SessionStore } from './sessionStore'

interface Statement {
  run(...values: unknown[]): unknown
  all(...values: unknown[]): Array<Record<string, unknown>>
}
interface SQLiteDatabase {
  exec(sql: string): void
  pragma(sql: string): unknown
  prepare(sql: string): Statement
  transaction<T extends unknown[]>(body: (...args: T) => void): (...args: T) => void
  close(): void
}
export interface SessionSearchResult {
  sessionId: string
  messageId: string
  role: string
  content: string
  workspacePath: string
  offset: number
}

/** Rebuildable projection only. JSONL remains authoritative; no runtime settings or jobs live here. */
export class SQLiteIndexService {
  private database?: SQLiteDatabase
  private initializing?: Promise<void>
  private refreshQueue: Promise<void> = Promise.resolve()

  constructor(private readonly databasePath: string) {}

  async init(): Promise<void> {
    if (this.database) return
    if (this.initializing) return this.initializing
    this.initializing = (async () => {
      await mkdir(dirname(this.databasePath), { recursive: true })
      // Resolve only in the running Electron/Node ABI. Importing this module in Bun must not load it.
      const SQLite = createRequire(import.meta.url)('better-sqlite3') as new (file: string) => SQLiteDatabase
      const openDatabase = (): SQLiteDatabase => {
        const database = new SQLite(this.databasePath)
        try {
          database.pragma('journal_mode = WAL')
          database.pragma('foreign_keys = ON')
          database.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
              id TEXT PRIMARY KEY, workspace TEXT NOT NULL, updated_at REAL NOT NULL,
              summary_json TEXT NOT NULL, source_path TEXT NOT NULL,
              source_size INTEGER NOT NULL DEFAULT -1, source_mtime REAL NOT NULL DEFAULT -1
            );
            CREATE TABLE IF NOT EXISTS messages (
              session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
              message_id TEXT NOT NULL, parent_id TEXT, role TEXT NOT NULL,
              ordinal INTEGER NOT NULL, byte_offset INTEGER NOT NULL, content TEXT NOT NULL,
              PRIMARY KEY (session_id, message_id)
            );
            CREATE INDEX IF NOT EXISTS session_workspace ON sessions(workspace, updated_at);
            CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
              session_id UNINDEXED, message_id UNINDEXED, content, tokenize='unicode61'
            );
          `)
          const columns = new Set(database.prepare('PRAGMA table_info(sessions)').all().map((row) => String(row.name)))
          if (!columns.has('source_size')) database.exec('ALTER TABLE sessions ADD COLUMN source_size INTEGER NOT NULL DEFAULT -1')
          if (!columns.has('source_mtime')) database.exec('ALTER TABLE sessions ADD COLUMN source_mtime REAL NOT NULL DEFAULT -1')
          database.pragma('user_version = 2')
          return database
        } catch (error) { database.close(); throw error }
      }
      try { this.database = openDatabase() }
      catch (error) {
        const code = (error as { code?: string }).code
        if (code !== 'SQLITE_CORRUPT' && code !== 'SQLITE_NOTADB') throw error
        // This path contains only a disposable index. Preserve its bytes before rebuilding.
        const backup = `${this.databasePath}.corrupt-${Date.now()}-${randomUUID()}`
        await rename(this.databasePath, backup)
        for (const suffix of ['-wal', '-shm']) {
          await rename(this.databasePath + suffix, backup + suffix).catch((renameError: NodeJS.ErrnoException) => {
            if (renameError.code !== 'ENOENT') throw renameError
          })
        }
        console.warn('[SQLiteIndex] Corrupt projection quarantined; rebuild from JSONL:', backup)
        this.database = openDatabase()
      }
    })().finally(() => { this.initializing = undefined })
    return this.initializing
  }

  refresh(store: SessionStore): Promise<void> {
    const next = this.refreshQueue.catch(() => {}).then(() => this.refreshUnqueued(store))
    this.refreshQueue = next
    return next
  }

  private async refreshUnqueued(store: SessionStore): Promise<void> {
    await this.init()
    const database = this.database!
    const summaries = await store.listSessions()
    const ids = new Set(summaries.map((summary) => summary.id))
    const erase = database.transaction((id: string) => {
      database.prepare('DELETE FROM message_fts WHERE session_id = ?').run(id)
      database.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    })
    const indexed = database.prepare('SELECT id, source_path, source_size, source_mtime FROM sessions').all()
    const watermarks = new Map(indexed.map((row) => [String(row.id), row]))
    for (const row of indexed) {
      const id = String(row.id)
      if (!ids.has(id)) erase(id)
    }
    for (const summary of summaries) {
      const filePath = await store.findSessionFilePath(summary.id)
      if (!filePath) continue
      const metadata = await stat(filePath)
      const previous = watermarks.get(summary.id)
      if (previous?.source_path === filePath && Number(previous.source_size) === metadata.size && Number(previous.source_mtime) === metadata.mtimeMs) continue
      const snapshot = await store.getSessionSnapshot(summary.id)
      if (!snapshot) continue
      const raw = await readFile(filePath, 'utf-8')
      const offsets = new Map<string, number>()
      let offset = 0
      for (const line of raw.split('\n')) {
        try {
          const entry = JSON.parse(line)
          const messageId = entry.uuid ?? (entry.t === 'msg' ? entry.id : undefined) ?? entry.assistant?.id
          if (typeof messageId === 'string') offsets.set(messageId, offset)
        } catch { /* A torn tail is not indexed. */ }
        offset += Buffer.byteLength(line, 'utf-8') + 1
      }
      const canonicalSummary: SessionSummary = {
        ...summary, ...snapshot, messages: undefined,
        messageCount: snapshot.messages.length
      } as SessionSummary
      const replace = database.transaction(() => {
        database.prepare(`INSERT INTO sessions(id,workspace,updated_at,summary_json,source_path,source_size,source_mtime) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET workspace=excluded.workspace,updated_at=excluded.updated_at,
          summary_json=excluded.summary_json,source_path=excluded.source_path,
          source_size=excluded.source_size,source_mtime=excluded.source_mtime`).run(
          summary.id, normalizedWorkspace(snapshot.workspacePath), metadata.mtimeMs, JSON.stringify(canonicalSummary), filePath, metadata.size, metadata.mtimeMs
        )
        database.prepare('DELETE FROM messages WHERE session_id = ?').run(summary.id)
        database.prepare('DELETE FROM message_fts WHERE session_id = ?').run(summary.id)
        const insert = database.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)')
        const insertFts = database.prepare('INSERT INTO message_fts VALUES(?,?,?)')
        snapshot.messages.forEach((message, ordinal) => {
          const content = searchableContent(message)
          insert.run(summary.id, message.id, message.parentId ?? null, message.role, ordinal, offsets.get(message.id) ?? -1, content)
          insertFts.run(summary.id, message.id, content)
        })
      })
      replace()
    }
  }

  async listSessions(workspace?: string): Promise<SessionSummary[]> {
    await this.init()
    const rows = workspace
      ? this.database!.prepare('SELECT summary_json FROM sessions WHERE workspace = ? ORDER BY updated_at DESC').all(normalizedWorkspace(workspace))
      : this.database!.prepare('SELECT summary_json FROM sessions ORDER BY updated_at DESC').all()
    return rows.map((row) => JSON.parse(String(row.summary_json)) as SessionSummary)
  }

  async search(query: string, workspace?: string, limit = 30): Promise<SessionSearchResult[]> {
    await this.init()
    const term = query.trim()
    if (!term) return []
    const bound = Math.max(1, Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 30))
    const workspaceClause = workspace ? ' AND s.workspace = ?' : ''
    const args = workspace ? [normalizedWorkspace(workspace)] : []
    // The substring clause also supports CJK fragments which unicode61 may tokenize as a whole word.
    const escapedLike = `%${term.replace(/[\\%_]/g, '\\$&')}%`
    const phrase = `"${term.replace(/"/g, '""')}"`
    const rows = this.database!.prepare(`SELECT m.session_id, m.message_id, m.role, m.content, m.byte_offset,
      s.summary_json FROM messages m JOIN sessions s ON s.id=m.session_id
      WHERE (m.content LIKE ? ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM message_fts f WHERE f.session_id=m.session_id AND f.message_id=m.message_id
        AND message_fts MATCH ?))${workspaceClause}
      ORDER BY s.updated_at DESC, m.ordinal DESC LIMIT ?`).all(escapedLike, phrase, ...args, bound)
    return rows.map((row) => ({
      sessionId: String(row.session_id), messageId: String(row.message_id), role: String(row.role),
      content: String(row.content), offset: Number(row.byte_offset),
      workspacePath: String((JSON.parse(String(row.summary_json)) as SessionSummary).workspacePath)
    }))
  }

  rebuild(store: SessionStore): Promise<void> {
    const next = this.refreshQueue.catch(() => {}).then(async () => {
      await this.init()
      this.database!.transaction(() => {
        this.database!.exec('DELETE FROM message_fts; DELETE FROM messages; DELETE FROM sessions;')
      })()
      await this.refreshUnqueued(store)
    })
    this.refreshQueue = next
    return next
  }

  async close(): Promise<void> {
    await this.refreshQueue.catch(() => {})
    await this.initializing?.catch(() => {})
    this.database?.close()
    this.database = undefined
  }
}

function normalizedWorkspace(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function searchableContent(message: ChatMessage): string {
  return [message.content, message.thinking,
    ...(message.toolResults ?? []).map((result) => result.output),
    ...(message.blocks ?? []).filter((block) => block.type === 'tool').map((block) => block.result?.output)
  ].filter(Boolean).join('\n')
}
