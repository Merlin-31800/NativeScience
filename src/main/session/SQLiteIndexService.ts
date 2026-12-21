import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { SessionSummary, ChatMessage } from '../../shared/types'
import type { SessionStore } from './sessionStore'
import { parseTurnJournal } from './turnJournal'

export const SUPPORTED_INDEX_VERSION = 3
export const SQLITE_INDEX_READ_ONLY_CODE = 'SQLITE_INDEX_READ_ONLY'

interface Statement {
  run(...values: unknown[]): unknown
  all(...values: unknown[]): Array<Record<string, unknown>>
}
export interface SQLiteDatabase {
  exec(sql: string): void
  pragma(sql: string): unknown
  prepare(sql: string): Statement
  transaction<T extends unknown[]>(body: (...args: T) => void): (...args: T) => void
  close(): void
}
export interface SQLiteOpenOptions {
  readonly?: boolean
}
export interface SQLiteIndexServiceOptions {
  /** Test seam; production resolves better-sqlite3 for the running Electron/Node ABI. */
  openDatabase?: (file: string, options?: SQLiteOpenOptions) => SQLiteDatabase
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
  /** True when the projection was written by a newer Agent Host (user_version > SUPPORTED_INDEX_VERSION). */
  public readOnly = false
  private readOnlyWarned = false

  constructor(private readonly databasePath: string, private readonly options: SQLiteIndexServiceOptions = {}) {}

  private openRaw(file: string, options?: SQLiteOpenOptions): SQLiteDatabase {
    if (this.options.openDatabase) return this.options.openDatabase(file, options)
    // Resolve only in the running Electron/Node ABI. Importing this module in Bun must not load it.
    const require = createRequire(import.meta.url)
    let SQLite: (new (path: string, opts?: { readonly?: boolean }) => SQLiteDatabase) | undefined
    try {
      SQLite = require('better-sqlite3') as new (path: string, opts?: { readonly?: boolean }) => SQLiteDatabase
    } catch { /* module missing or not loadable for this ABI */ }
    const fallback = (): SQLiteDatabase => {
      if (!nodeSqliteFallbackWarned) {
        nodeSqliteFallbackWarned = true
        console.warn('[SQLiteIndex] better-sqlite3 unavailable for this ABI; using node:sqlite fallback')
      }
      return openNodeSqliteFallback(require, file, options)
    }
    if (!SQLite) return fallback()
    try {
      return options?.readonly ? new SQLite(file, { readonly: true }) : new SQLite(file)
    } catch (error) {
      // Only the native binding load/ABI mismatch falls back; SQLite open/corruption errors propagate.
      if (!isNativeBindingUnavailable(error)) throw error
      return fallback()
    }
  }

  async init(): Promise<void> {
    if (this.database) return
    if (this.initializing) return this.initializing
    this.initializing = (async () => {
      await mkdir(dirname(this.databasePath), { recursive: true })
      this.readOnly = false
      this.readOnlyWarned = false
      try {
        // Probe the existing database read-only first so a newer format is never touched.
        if (existsSync(this.databasePath)) {
          let probe: SQLiteDatabase | undefined
          try {
            probe = this.openRaw(this.databasePath, { readonly: true })
            const version = readUserVersion(probe)
            if (version > SUPPORTED_INDEX_VERSION) {
              this.readOnly = true
              this.database = probe
              probe = undefined
              return
            }
            probe.close()
            probe = undefined
          } catch (probeError) {
            try { probe?.close() } catch { /* ignore */ }
            throw probeError
          }
        }
        const database = this.openRaw(this.databasePath)
        try {
          database.pragma('journal_mode = WAL')
          database.pragma('foreign_keys = ON')
          migrateIndexDatabase(database)
          this.database = database
        } catch (error) { database.close(); throw error }
      } catch (error) {
        if (!isCorruptDatabaseError(error)) throw error
        // This path contains only a disposable index. Preserve its bytes before rebuilding.
        const backup = `${this.databasePath}.corrupt-${Date.now()}-${randomUUID()}`
        await rename(this.databasePath, backup)
        for (const suffix of ['-wal', '-shm']) {
          await rename(this.databasePath + suffix, backup + suffix).catch((renameError: NodeJS.ErrnoException) => {
            if (renameError.code !== 'ENOENT') throw renameError
          })
        }
        console.warn('[SQLiteIndex] Corrupt projection quarantined; rebuild from JSONL:', backup)
        const database = this.openRaw(this.databasePath)
        try {
          database.pragma('journal_mode = WAL')
          database.pragma('foreign_keys = ON')
          migrateIndexDatabase(database)
          this.database = database
        } catch (retryError) { database.close(); throw retryError }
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
    if (this.readOnly) {
      if (!this.readOnlyWarned) {
        this.readOnlyWarned = true
        console.warn('[SQLiteIndex] SQLiteIndexReadOnly: projection was written by a newer Agent Host; refresh skipped')
      }
      return
    }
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
      const journalState = parseTurnJournal(raw)
      const lifecycleByMessage = new Map<string, string>()
      for (const turn of journalState.turns.values()) {
        lifecycleByMessage.set(turn.userMessageId, turn.lifecycle)
        lifecycleByMessage.set(turn.assistantMessageId, turn.lifecycle)
        for (const steer of turn.steers) lifecycleByMessage.set(steer.messageId, turn.lifecycle)
      }
      const offsets = new Map<string, number>()
      const quotedByMessage = new Map<string, string>()
      let offset = 0
      for (const line of raw.split('\n')) {
        try {
          const entry = JSON.parse(line)
          const messageId = entry.uuid ?? (entry.t === 'msg' ? entry.id : undefined) ?? entry.assistant?.id
          if (typeof messageId === 'string') {
            offsets.set(messageId, offset)
            const quoted = entry.message?.quoted ?? entry.message?.quotedJson ?? entry.quoted
            if (quoted !== undefined && quoted !== null) quotedByMessage.set(messageId, JSON.stringify(quoted))
          }
        } catch { /* A torn tail is not indexed. */ }
        offset += Buffer.byteLength(line, 'utf-8') + 1
      }
      const canonicalSummary: SessionSummary = {
        ...summary, ...snapshot, messages: undefined,
        messageCount: snapshot.messages.length
      } as SessionSummary
      const readOnlySession = snapshot.readOnly === true || summary.readOnly === true
      const contextBoundaryId = snapshot.contextBoundaryId ?? summary.contextBoundaryId ?? null
      const replace = database.transaction(() => {
        database.prepare(`INSERT INTO sessions(id,workspace,updated_at,summary_json,source_path,source_size,source_mtime,read_only,context_boundary_id) VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET workspace=excluded.workspace,updated_at=excluded.updated_at,
          summary_json=excluded.summary_json,source_path=excluded.source_path,
          source_size=excluded.source_size,source_mtime=excluded.source_mtime,
          read_only=excluded.read_only,context_boundary_id=excluded.context_boundary_id`).run(
          summary.id, normalizedWorkspace(snapshot.workspacePath), metadata.mtimeMs, JSON.stringify(canonicalSummary), filePath, metadata.size, metadata.mtimeMs,
          readOnlySession ? 1 : 0, contextBoundaryId
        )
        database.prepare('DELETE FROM messages WHERE session_id = ?').run(summary.id)
        database.prepare('DELETE FROM message_fts WHERE session_id = ?').run(summary.id)
        const insert = database.prepare('INSERT INTO messages(session_id,message_id,parent_id,role,ordinal,byte_offset,content,lifecycle_state,quoted_json) VALUES(?,?,?,?,?,?,?,?,?)')
        const insertFts = database.prepare('INSERT INTO message_fts VALUES(?,?,?)')
        snapshot.messages.forEach((message, ordinal) => {
          const content = searchableContent(message)
          insert.run(summary.id, message.id, message.parentId ?? null, message.role, ordinal,
            offsets.get(message.id) ?? -1, content, lifecycleByMessage.get(message.id) ?? null, quotedByMessage.get(message.id) ?? null)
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
      if (this.readOnly) {
        throw Object.assign(new Error('SQLite index was written by a newer Agent Host and is read-only'), { code: SQLITE_INDEX_READ_ONLY_CODE })
      }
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

let nodeSqliteFallbackWarned = false

function isNativeBindingUnavailable(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown }
  if (candidate?.code === 'ERR_DLOPEN_FAILED' || candidate?.code === 'MODULE_NOT_FOUND') return true
  if (typeof candidate?.message !== 'string') return false
  return /NODE_MODULE_VERSION|Could not locate the bindings file|was compiled against a different Node\.js version|invalid ELF header|cannot open shared object file/i.test(candidate.message)
}

function openNodeSqliteFallback(requireNode: NodeRequire, file: string, options?: SQLiteOpenOptions): SQLiteDatabase {
  const { DatabaseSync } = requireNode('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(file, options?.readonly ? { readOnly: true } : {})
  return {
    exec(sql: string) { db.exec(sql) },
    pragma(sql: string) {
      if (sql.includes('=')) { db.exec(`PRAGMA ${sql}`); return undefined }
      return db.prepare(`PRAGMA ${sql}`).all()
    },
    prepare(sql: string) {
      const statement = db.prepare(sql)
      return {
        run(...values: unknown[]) { return statement.run(...values as never[]) },
        all(...values: unknown[]) { return statement.all(...values as never[]) as Array<Record<string, unknown>> }
      }
    },
    transaction<T extends unknown[]>(body: (...args: T) => void) {
      return (...args: T) => {
        db.exec('BEGIN')
        try {
          const result = body(...args)
          db.exec('COMMIT')
          return result as void
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      }
    },
    close() { db.close() }
  }
}

function isCorruptDatabaseError(error: unknown): boolean {
  const candidate = error as { code?: unknown; errcode?: unknown; message?: unknown }
  if (candidate?.code === 'SQLITE_CORRUPT' || candidate?.code === 'SQLITE_NOTADB') return true
  // node:sqlite (SQLITE_NOTADB=26, SQLITE_CORRUPT=11) surfaces generic error codes.
  const errcode = Number(candidate?.errcode)
  if (errcode === 11 || errcode === 26) return true
  return typeof candidate?.message === 'string' && /file is not a database|database disk image is malformed/i.test(candidate.message)
}

function readUserVersion(database: SQLiteDatabase): number {
  const rows = database.prepare('PRAGMA user_version').all()
  const value = Number(rows[0]?.user_version)
  return Number.isFinite(value) ? value : 0
}

function tableColumns(database: SQLiteDatabase, table: string): Set<string> {
  return new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)))
}

/** Idempotent single-transaction schema migration to user_version=3. */
function migrateIndexDatabase(database: SQLiteDatabase): void {
  const migrate = database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, updated_at REAL NOT NULL,
        summary_json TEXT NOT NULL, source_path TEXT NOT NULL,
        source_size INTEGER NOT NULL DEFAULT -1, source_mtime REAL NOT NULL DEFAULT -1,
        read_only INTEGER NOT NULL DEFAULT 0, context_boundary_id TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL, parent_id TEXT, role TEXT NOT NULL,
        ordinal INTEGER NOT NULL, byte_offset INTEGER NOT NULL, content TEXT NOT NULL,
        lifecycle_state TEXT, quoted_json TEXT,
        PRIMARY KEY (session_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS session_workspace ON sessions(workspace, updated_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
        session_id UNINDEXED, message_id UNINDEXED, content, tokenize='unicode61'
      );
    `)
    const sessionColumns = tableColumns(database, 'sessions')
    if (!sessionColumns.has('source_size')) database.exec('ALTER TABLE sessions ADD COLUMN source_size INTEGER NOT NULL DEFAULT -1')
    if (!sessionColumns.has('source_mtime')) database.exec('ALTER TABLE sessions ADD COLUMN source_mtime REAL NOT NULL DEFAULT -1')
    if (!sessionColumns.has('read_only')) database.exec('ALTER TABLE sessions ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0')
    if (!sessionColumns.has('context_boundary_id')) database.exec('ALTER TABLE sessions ADD COLUMN context_boundary_id TEXT')
    const messageColumns = tableColumns(database, 'messages')
    if (!messageColumns.has('lifecycle_state')) database.exec('ALTER TABLE messages ADD COLUMN lifecycle_state TEXT')
    if (!messageColumns.has('quoted_json')) database.exec('ALTER TABLE messages ADD COLUMN quoted_json TEXT')
    if (readUserVersion(database) < SUPPORTED_INDEX_VERSION) {
      database.exec(`PRAGMA user_version = ${SUPPORTED_INDEX_VERSION}`)
    }
  })
  migrate()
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