import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  CatsHostMetaStore,
  HOST_META_MIGRATIONS,
  HOST_META_SCHEMA_VERSION,
  HOST_META_WRITE_FLOOR,
  HostMetaError,
  HostMetaReadOnlyError,
} from '../../src/main/cats/CatsHostMetaStore'

const tempDirs: string[] = []
const stores: CatsHostMetaStore[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cats-host-meta-wave2-'))
  tempDirs.push(dir)
  return dir
}

function makeStore(dir: string): CatsHostMetaStore {
  const store = new CatsHostMetaStore({ dataDir: dir })
  stores.push(store)
  return store
}

function rawOpen(dir: string): DatabaseSync {
  return new DatabaseSync(join(dir, 'host_meta.db'))
}

function rawQuery<T = Record<string, unknown>>(db: DatabaseSync, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as T[]
}

function rawGet<T = Record<string, unknown>>(db: DatabaseSync, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as unknown as T | undefined
}

function tableNames(db: DatabaseSync): string[] {
  return rawQuery<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(
    r => r.name
  )
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return rawQuery<{ name: string }>(db, `PRAGMA table_info(${table})`).map(r => r.name)
}

function indexNames(db: DatabaseSync, table: string): string[] {
  return rawQuery<{ name: string }>(db, `PRAGMA index_list(${table})`).map(r => r.name)
}

/** Build a pre-P0B/P0D legacy DB: no schema_meta, old automation tables, legacy rows. */
function createLegacyDb(dir: string, options: { withPendingDuplicates?: boolean } = {}): {
  base: number
} {
  const base = Date.now() - 3_600_000
  const db = rawOpen(dir)
  db.exec(`
    CREATE TABLE automation_runtime (
      automation_id TEXT PRIMARY KEY,
      cat_id TEXT NOT NULL,
      failure_count INTEGER NOT NULL DEFAULT 0,
      paused_until_ms INTEGER,
      failure_paused INTEGER NOT NULL DEFAULT 0,
      last_triggered_at_ms INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE automation_runs (
      run_id TEXT PRIMARY KEY,
      automation_id TEXT NOT NULL,
      cat_id TEXT NOT NULL,
      trigger_kind TEXT NOT NULL DEFAULT 'schedule',
      occurrence_at_ms INTEGER,
      status TEXT NOT NULL,
      http_status INTEGER,
      error_code TEXT,
      error_message TEXT,
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER,
      duration_ms INTEGER
    );
    CREATE INDEX idx_automation_runs_automation_started
      ON automation_runs (automation_id, started_at_ms DESC);
    CREATE INDEX idx_automation_runs_cat_started
      ON automation_runs (cat_id, started_at_ms DESC);
  `)
  db.prepare(
    `INSERT INTO automation_runtime (automation_id, cat_id, failure_count, paused_until_ms, failure_paused, last_triggered_at_ms, updated_at)
     VALUES ('auto_legacy', 'cat_1', 2, ?, 1, ?, '2026-01-01T00:00:00.000Z')`
  ).run(base + 9_000, base + 7_777)
  const insertRun = db.prepare(
    `INSERT INTO automation_runs (run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status, http_status, error_code, error_message, started_at_ms, finished_at_ms, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  insertRun.run('rl_completed', 'auto_legacy', 'cat_1', 'schedule', base + 1_000, 'completed', 200, null, null, base + 1_100, base + 2_100, 1000)
  insertRun.run('rl_failed_500', 'auto_legacy', 'cat_1', 'schedule', base + 2_000, 'failed', 500, 'http_500', 'boom', base + 2_100, base + 3_100, 1000)
  insertRun.run('rl_failed_400', 'auto_legacy', 'cat_1', 'schedule', base + 2_500, 'failed', 400, 'http_400', 'bad request', base + 2_600, base + 3_600, 1000)
  insertRun.run('rl_timeout', 'auto_legacy', 'cat_1', 'manual', null, 'timeout', null, null, null, base + 4_000, base + 4_000, 30000)
  insertRun.run('rl_skipped', 'auto_legacy', 'cat_1', 'schedule', base + 5_000, 'skipped', null, null, null, base + 5_000, base + 5_000, 0)
  if (options.withPendingDuplicates) {
    insertRun.run('rl_pending_old', 'auto_dup', 'cat_1', 'schedule', base + 6_000, 'pending', null, null, null, base + 6_100, null, null)
    insertRun.run('rl_pending_new', 'auto_dup', 'cat_1', 'schedule', base + 7_000, 'pending', null, null, null, base + 7_100, null, null)
    insertRun.run('rl_dispatching', 'auto_dup', 'cat_1', 'schedule', base + 6_500, 'dispatching', null, null, null, base + 6_600, null, null)
  }
  db.close()
  return { base }
}

function createHigherVersionDb(dir: string, version: number, minWriterVersion: number): void {
  const db = rawOpen(dir)
  db.exec(`
    CREATE TABLE schema_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      min_writer_version INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO schema_meta (id, version, min_writer_version, updated_at)
      VALUES (1, ${version}, ${minWriterVersion}, '2099-01-01T00:00:00.000Z');
    CREATE TABLE cat_meta (
      cat_id TEXT PRIMARY KEY,
      avatar_hash TEXT,
      template_id TEXT,
      template_version TEXT,
      soul_pending INTEGER NOT NULL DEFAULT 0,
      metadata_pending INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    INSERT INTO cat_meta (cat_id, avatar_hash, template_id, template_version, soul_pending, metadata_pending, updated_at)
      VALUES ('cat_existing', NULL, NULL, NULL, 0, 0, '2099-01-01T00:00:00.000Z');
    CREATE TABLE custom_templates (
      template_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      soul_prompt TEXT NOT NULL,
      default_effort TEXT,
      version TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
  db.close()
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('CatsHostMetaStore schema_meta migration framework (B-META-A)', () => {
  it('migrates a legacy DB to v2: schema_meta, columns, tables, indexes, ledger and backfills', () => {
    const dir = makeDir()
    const { base } = createLegacyDb(dir, { withPendingDuplicates: true })
    const store = makeStore(dir)
    store.init()
    expect(store.getSchemaVersion()).toBe(HOST_META_SCHEMA_VERSION)
    expect(store.isReadOnly()).toBe(false)
    expect(store.getSchemaMeta()).toEqual({ version: 2, minWriterVersion: 2 })
    store.close()

    const db = rawOpen(dir)
    try {
      const meta = rawGet<{ version: number; min_writer_version: number; updated_at: string }>(
        db,
        'SELECT * FROM schema_meta WHERE id = 1'
      )
      expect(meta?.version).toBe(2)
      expect(meta?.min_writer_version).toBe(2)
      expect(Date.parse(String(meta?.updated_at))).not.toBeNaN()

      const runtimeCols = columnNames(db, 'automation_runtime')
      for (const col of [
        'last_occurrence_ms',
        'missed_grace_minutes',
        'pending_run_id',
        'pending_scheduled_for_ms',
        'pending_held_spread_ms',
        'pending_retry_due_ms',
        'retry_attempt',
        'retry_due_ms',
        'repeat_skip_reason',
        'repeat_skip_fold_id',
        'once_settled_ms',
        'schedule_fingerprint',
        'last_defined_next_run_at_ms',
        'wake_gate_until_ms',
      ]) {
        expect(runtimeCols).toContain(col)
      }
      expect(runtimeCols.length).toBe(7 + 14)

      const runCols = columnNames(db, 'automation_runs')
      for (const col of [
        'attempt_no',
        'scheduled_for_ms',
        'created_at_ms',
        'launched_at_ms',
        'dispatched_at_ms',
        'retry_of_run_id',
        'retryable_start_failure',
        'idempotency_key',
        'skip_reason',
        'error_params_json',
      ]) {
        expect(runCols).toContain(col)
      }
      expect(runCols.length).toBe(12 + 10)

      const tables = tableNames(db)
      expect(tables).toEqual(
        expect.arrayContaining([
          'schema_meta',
          'automation_runtime',
          'automation_runs',
          'automation_skip_folds',
          'automation_schema_migrations',
          'bot_conversation_acts_for',
          'permission_settings',
          'tidy_state',
        ])
      )

      const runIndexes = indexNames(db, 'automation_runs')
      expect(runIndexes).toEqual(
        expect.arrayContaining([
          'idx_automation_runs_idem',
          'idx_automation_runs_one_pending',
          'idx_automation_runs_sched_status',
          'idx_automation_runs_automation_scheduled',
        ])
      )
      const idemIdx = rawQuery<{ name: string; unique: number; partial: number }>(
        db,
        'PRAGMA index_list(automation_runs)'
      ).find(idx => idx.name === 'idx_automation_runs_idem')
      expect(idemIdx?.unique).toBe(1)
      expect(idemIdx?.partial).toBe(1)
      const pendingIdx = rawQuery<{ name: string; unique: number; partial: number }>(
        db,
        'PRAGMA index_list(automation_runs)'
      ).find(idx => idx.name === 'idx_automation_runs_one_pending')
      expect(pendingIdx?.unique).toBe(1)
      expect(pendingIdx?.partial).toBe(1)

      const migrations = rawQuery<{ version: number; applied_at: string; detail: string }>(
        db,
        'SELECT * FROM automation_schema_migrations ORDER BY version'
      )
      expect(migrations.length).toBe(1)
      expect(migrations[0].version).toBe(2)
      expect(migrations[0].detail).toContain('automation')

      // Backfills
      const completed = rawGet<Record<string, unknown>>(db, "SELECT * FROM automation_runs WHERE run_id = 'rl_completed'")
      expect(completed?.scheduled_for_ms).toBe(base + 1000)
      expect(completed?.created_at_ms).toBe(base + 1100)
      expect(completed?.attempt_no).toBe(1)
      expect(completed?.retryable_start_failure).toBe(0)

      const failed500 = rawGet<Record<string, unknown>>(db, "SELECT * FROM automation_runs WHERE run_id = 'rl_failed_500'")
      expect(failed500?.retryable_start_failure).toBe(1)
      const failed400 = rawGet<Record<string, unknown>>(db, "SELECT * FROM automation_runs WHERE run_id = 'rl_failed_400'")
      expect(failed400?.retryable_start_failure).toBe(0)
      const timeout = rawGet<Record<string, unknown>>(db, "SELECT * FROM automation_runs WHERE run_id = 'rl_timeout'")
      expect(timeout?.retryable_start_failure).toBe(1)
      // occurrence_at_ms is NULL for manual runs, so scheduled_for_ms falls back to started_at_ms.
      expect(timeout?.scheduled_for_ms).toBe(base + 4000)
      const skipped = rawGet<Record<string, unknown>>(db, "SELECT * FROM automation_runs WHERE run_id = 'rl_skipped'")
      expect(skipped?.scheduled_for_ms).toBe(base + 5000)
      expect(skipped?.retryable_start_failure).toBe(0)

      const runtime = rawGet<Record<string, unknown>>(db, "SELECT * FROM automation_runtime WHERE automation_id = 'auto_legacy'")
      expect(runtime?.last_occurrence_ms).toBe(base + 7777)
      expect(runtime?.missed_grace_minutes).toBe(720)
      expect(runtime?.pending_run_id).toBeNull()
      expect(runtime?.retry_attempt).toBe(0)
      expect(runtime?.retry_due_ms).toBeNull()
      expect(runtime?.pending_retry_due_ms).toBeNull()

      // Dirty duplicate pending rows are downgraded, never deleted; newest stays pending.
      const dupPending = rawQuery<Record<string, unknown>>(
        db,
        "SELECT * FROM automation_runs WHERE automation_id = 'auto_dup' AND status = 'pending'"
      )
      expect(dupPending.length).toBe(1)
      expect(dupPending[0].run_id).toBe('rl_pending_new')
      const downgraded = rawGet<Record<string, unknown>>(
        db,
        "SELECT * FROM automation_runs WHERE run_id = 'rl_pending_old'"
      )
      expect(downgraded?.status).toBe('dispatch_failed')
      expect(downgraded?.retryable_start_failure).toBe(0)
      expect(downgraded?.skip_reason).toBe('migrationEarlierPending')
      expect(JSON.parse(String(downgraded?.error_params_json)).strandReason).toBe('migrationEarlierPending')
      const dispatching = rawGet<Record<string, unknown>>(
        db,
        "SELECT * FROM automation_runs WHERE run_id = 'rl_dispatching'"
      )
      expect(dispatching?.status).toBe('dispatching')
      expect(dispatching?.scheduled_for_ms).toBe(base + 6500)
    } finally {
      db.close()
    }
  })

  it('re-opening an up-to-date DB performs zero writes (idempotent migration)', () => {
    const dir = makeDir()
    createLegacyDb(dir)
    const first = makeStore(dir)
    first.init()
    first.close()

    const db = rawOpen(dir)
    try {
      const beforeSchemaVersion = rawGet<{ schema_version: number }>(db, 'PRAGMA schema_version')?.schema_version
      const beforeMeta = rawGet<{ updated_at: string }>(db, 'SELECT updated_at FROM schema_meta WHERE id = 1')
      const beforeMigration = rawQuery<{ applied_at: string }>(db, 'SELECT applied_at FROM automation_schema_migrations')
      const beforeCounts = {
        runs: rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM automation_runs')?.c,
        runtime: rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM automation_runtime')?.c,
        folds: rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM automation_skip_folds')?.c,
        acts: rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM bot_conversation_acts_for')?.c,
      }
      const monitor = new DatabaseSync(join(dir, 'host_meta.db'))
      try {
        const dataVersionBefore = rawGet<{ data_version: number }>(monitor, 'PRAGMA data_version')?.data_version
        const second = makeStore(dir)
        second.init()
        expect(second.getSchemaVersion()).toBe(2)
        second.close()
        const dataVersionAfter = rawGet<{ data_version: number }>(monitor, 'PRAGMA data_version')?.data_version
        expect(dataVersionAfter).toBe(dataVersionBefore)
      } finally {
        monitor.close()
      }

      expect(rawGet<{ schema_version: number }>(db, 'PRAGMA schema_version')?.schema_version).toBe(beforeSchemaVersion)
      expect(rawGet<{ updated_at: string }>(db, 'SELECT updated_at FROM schema_meta WHERE id = 1')?.updated_at).toBe(
        beforeMeta?.updated_at
      )
      expect(
        rawQuery<{ applied_at: string }>(db, 'SELECT applied_at FROM automation_schema_migrations').map(r => r.applied_at)
      ).toEqual(beforeMigration.map(r => r.applied_at))
      expect(rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM automation_runs')?.c).toBe(beforeCounts.runs)
      expect(rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM automation_runtime')?.c).toBe(beforeCounts.runtime)
      expect(rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM automation_skip_folds')?.c).toBe(beforeCounts.folds)
      expect(rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM bot_conversation_acts_for')?.c).toBe(
        beforeCounts.acts
      )
    } finally {
      db.close()
    }
  })

  it('opens read-only when schema version or write floor is higher than supported; all writes throw host_meta_read_only', () => {
    for (const [version, floor] of [
      [3, 3],
      [2, 3],
    ] as const) {
      const dir = makeDir()
      createHigherVersionDb(dir, version, floor)
      const store = makeStore(dir)
      store.init()
      expect(store.isReadOnly()).toBe(true)
      expect(store.getSchemaVersion()).toBe(version)
      expect(store.getSchemaMeta()).toEqual({ version, minWriterVersion: floor })
      // reads still work
      expect(store.listCatMeta().map(meta => meta.cat_id)).toEqual(['cat_existing'])
      expect(Array.isArray(store.listTemplates().custom)).toBe(true)

      const expectReadOnly = (fn: () => unknown) => {
        try {
          fn()
          throw new Error('expected HostMetaReadOnlyError')
        } catch (err) {
          expect(err).toBeInstanceOf(HostMetaReadOnlyError)
          expect(err).toBeInstanceOf(HostMetaError)
          expect((err as HostMetaError).code).toBe('host_meta_read_only')
        }
      }
      expectReadOnly(() => store.assertWritable())
      expectReadOnly(() => store.upsertCatMeta({ cat_id: 'cat_new' }))
      expectReadOnly(() => store.setPermissionSettings({ agentPermissionDefault: 'own' }))
      expectReadOnly(() =>
        store.upsertActsFor({ sessionId: 's1', catId: 'cat_existing', actsFor: 'owner' })
      )
      expectReadOnly(() => store.clearActsFor('s1'))
      expectReadOnly(() => store.saveAutomationRuntime({
        automationId: 'auto_x',
        catId: 'cat_existing',
        failureCount: 0,
        pausedUntilMs: null,
        failurePaused: false,
        lastTriggeredAtMs: null,
      }))
      expectReadOnly(() => store.recordAutomationRunStart({
        automationId: 'auto_x',
        catId: 'cat_existing',
        triggerKind: 'schedule',
        occurrenceAtMs: 1000,
        startedAtMs: 1000,
      }))
      expectReadOnly(() => store.pruneAutomationRuns(0, Date.now()))
      store.close()

      const db = rawOpen(dir)
      try {
        // No migration was attempted and no new tables were created.
        expect(tableNames(db)).toEqual(['cat_meta', 'custom_templates', 'schema_meta'])
        const meta = rawGet<{ version: number; min_writer_version: number; updated_at: string }>(
          db,
          'SELECT * FROM schema_meta WHERE id = 1'
        )
        expect(meta?.version).toBe(version)
        expect(meta?.min_writer_version).toBe(floor)
        expect(meta?.updated_at).toBe('2099-01-01T00:00:00.000Z')
      } finally {
        db.close()
      }
    }
  })

  it('rolls back the whole migration transaction on failure and succeeds on retry', () => {
    const dir = makeDir()
    const { base } = createLegacyDb(dir)
    // A conflicting pre-existing automation_skip_folds table (wrong columns) makes
    // CREATE INDEX IF NOT EXISTS ... ON automation_skip_folds fail mid-migration.
    {
      const db = rawOpen(dir)
      db.exec('CREATE TABLE automation_skip_folds (dummy TEXT)')
      db.close()
    }
    const store = makeStore(dir)
    let failure: unknown = null
    try {
      store.init()
    } catch (err) {
      failure = err
    }
    expect(failure).toBeInstanceOf(Error)
    expect(String((failure as Error).message)).toContain('p0b_automation_v2')

    {
      const db = rawOpen(dir)
      try {
        expect(tableNames(db)).not.toContain('schema_meta')
        expect(tableNames(db)).not.toContain('bot_conversation_acts_for')
        expect(tableNames(db)).not.toContain('permission_settings')
        expect(tableNames(db)).not.toContain('automation_schema_migrations')
        const runCols = columnNames(db, 'automation_runs')
        expect(runCols).not.toContain('attempt_no')
        expect(runCols.length).toBe(12)
        const row = rawGet<Record<string, unknown>>(db, "SELECT * FROM automation_runs WHERE run_id = 'rl_completed'")
        expect(row?.status).toBe('completed')
        expect(row?.started_at_ms).toBe(base + 1100)
        db.exec('DROP TABLE automation_skip_folds')
      } finally {
        db.close()
      }
    }
    // Retry on the same store instance (init failed closed, db handle was released).
    store.init()
    expect(store.getSchemaVersion()).toBe(2)
    expect(store.isReadOnly()).toBe(false)
    const completed = store.getAutomationRunFull('rl_completed')
    expect(completed?.status).toBe('completed')
    expect(completed?.scheduledForMs).toBe(base + 1000)
    const failed500 = store.getAutomationRunFull('rl_failed_500')
    expect(failed500?.status).toBe('dispatch_failed')
    expect(failed500?.retryableStartFailure).toBe(true)
    // Legacy getter preserves raw old status strings.
    expect(store.getAutomationRun('rl_failed_500')?.status).toBe('failed')
    expect(store.getAutomationRun('rl_timeout')?.status).toBe('timeout')
  })

  it('does not prune legacy rows during the migration open, only on subsequent current-schema opens', () => {
    const dir = makeDir()
    const db = rawOpen(dir)
    db.exec(`
      CREATE TABLE automation_runtime (
        automation_id TEXT PRIMARY KEY, cat_id TEXT NOT NULL, failure_count INTEGER NOT NULL DEFAULT 0,
        paused_until_ms INTEGER, failure_paused INTEGER NOT NULL DEFAULT 0, last_triggered_at_ms INTEGER, updated_at TEXT NOT NULL
      );
      CREATE TABLE automation_runs (
        run_id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, cat_id TEXT NOT NULL, trigger_kind TEXT NOT NULL DEFAULT 'schedule',
        occurrence_at_ms INTEGER, status TEXT NOT NULL, http_status INTEGER, error_code TEXT, error_message TEXT,
        started_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, duration_ms INTEGER
      );
      INSERT INTO automation_runs (run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status, started_at_ms)
        VALUES ('rl_epoch', 'auto_old', 'cat_1', 'schedule', 1000, 'completed', 1000);
    `)
    db.close()
    const migrated = makeStore(dir)
    migrated.init()
    expect(migrated.getAutomationRunFull('rl_epoch')?.status).toBe('completed')
    migrated.close()
    // Once the DB is at the current schema, a normal startup prune applies the 30d retention.
    const reopened = makeStore(dir)
    reopened.init()
    expect(reopened.getAutomationRunFull('rl_epoch')).toBeNull()
  })

  it('supports appending future ensure migrations to HOST_META_MIGRATIONS at the current version', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.close()
    const probe = {
      id: 'test_appended_v2',
      version: 2,
      apply(db: { exec(sql: string): void }) {
        db.exec('CREATE TABLE IF NOT EXISTS future_probe (id INTEGER PRIMARY KEY)')
      },
    }
    HOST_META_MIGRATIONS.push(probe)
    try {
      const again = makeStore(dir)
      again.init()
      again.close()
      const db = rawOpen(dir)
      try {
        expect(tableNames(db)).toContain('future_probe')
        expect(rawGet<{ version: number }>(db, 'SELECT version FROM schema_meta WHERE id = 1')?.version).toBe(2)
      } finally {
        db.close()
      }
    } finally {
      const idx = HOST_META_MIGRATIONS.indexOf(probe)
      if (idx >= 0) HOST_META_MIGRATIONS.splice(idx, 1)
    }
  })
})

describe('P0B automation runtime + canonical run store methods', () => {
  it('createPendingAutomationRun is unique per automation and idempotent on conflicts', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const t0 = Date.now() - 3_600_000
    const first = store.createPendingAutomationRun({
      automationId: 'auto_1',
      catId: 'cat_1',
      scheduledForMs: t0,
      attemptNo: 1,
      createdAtMs: t0,
      idempotencyKey: `auto_1:${t0}:1`,
    })
    expect(first.created).toBe(true)
    expect(first.status).toBe('pending')
    expect(first.runId.startsWith('arun_')).toBe(true)
    expect(first.attemptNo).toBe(1)
    expect(first.scheduledForMs).toBe(t0)
    expect(first.createdAtMs).toBe(t0)
    expect(first.retryableStartFailure).toBe(false)

    // Second call for the same automation returns the existing pending row.
    const second = store.createPendingAutomationRun({
      automationId: 'auto_1',
      catId: 'cat_1',
      scheduledForMs: t0 + 60_000,
      createdAtMs: t0 + 60_000,
      idempotencyKey: `auto_1:${t0 + 60_000}:1`,
    })
    expect(second.created).toBe(false)
    expect(second.runId).toBe(first.runId)
    expect(second.scheduledForMs).toBe(t0)

    // A second store instance on the same DB file observes the same conflict behavior.
    const other = makeStore(dir)
    other.init()
    const third = other.createPendingAutomationRun({
      automationId: 'auto_1',
      catId: 'cat_1',
      scheduledForMs: t0 + 120_000,
      createdAtMs: t0 + 120_000,
      idempotencyKey: `auto_1:${t0 + 120_000}:1`,
    })
    expect(third.created).toBe(false)
    expect(third.runId).toBe(first.runId)

    // Same idempotency key with a non-schedule trigger still returns the existing row.
    const dupKey = store.createPendingAutomationRun({
      automationId: 'auto_1',
      catId: 'cat_1',
      triggerKind: 'manual',
      scheduledForMs: t0 + 180_000,
      createdAtMs: t0 + 180_000,
      idempotencyKey: `auto_1:${t0}:1`,
    })
    expect(dupKey.created).toBe(false)
    expect(dupKey.runId).toBe(first.runId)

    // Direct SQL attempt to insert a second pending schedule row hits the unique index.
    const raw = rawOpen(dir)
    try {
      let sqlErr: unknown = null
      try {
        raw
          .prepare(
            `INSERT INTO automation_runs (
               run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status, started_at_ms,
               attempt_no, scheduled_for_ms, created_at_ms
             ) VALUES ('dup_pending', 'auto_1', 'cat_1', 'schedule', ?, 'pending', ?, 1, ?, ?)`
          )
          .run(t0, t0, t0, t0)
      } catch (err) {
        sqlErr = err
      }
      expect(String(sqlErr instanceof Error ? sqlErr.message : sqlErr)).toMatch(/UNIQUE|constraint/i)
    } finally {
      raw.close()
    }

    // Invalid attempt numbers / missing schedule clock are rejected without touching rows.
    expect(() =>
      store.createPendingAutomationRun({ automationId: 'auto_1', catId: 'cat_1', scheduledForMs: t0, attemptNo: 6 })
    ).toThrow()
    expect(() =>
      store.createPendingAutomationRun({
        automationId: 'auto_1',
        catId: 'cat_1',
        scheduledForMs: Number.NaN,
      })
    ).toThrow()
  })

  it('CAS transitions, stranded pending, active overlap query, finish first-wins and canonical reads', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const t0 = Date.now() - 3_600_000
    const pending = store.createPendingAutomationRun({
      automationId: 'auto_2',
      catId: 'cat_2',
      scheduledForMs: t0,
      createdAtMs: t0,
      idempotencyKey: 'auto_2:k1',
    })
    expect(store.transitionPendingToDispatching(pending.runId, t0 + 10)).toBe(true)
    expect(store.transitionPendingToDispatching(pending.runId, t0 + 11)).toBe(false)
    expect(store.getAutomationRunFull(pending.runId)?.status).toBe('dispatching')
    expect(store.getAutomationRunFull(pending.runId)?.launchedAtMs).toBe(t0 + 10)
    expect(store.listActiveDispatchingRuns('auto_2').map(run => run.runId)).toEqual([pending.runId])
    // Same scheduledFor is excluded from the overlap guard (retry of same occurrence).
    expect(store.listActiveDispatchingRuns('auto_2', t0)).toEqual([])
    expect(store.listActiveDispatchingRuns('auto_2', t0 + 1).map(run => run.runId)).toEqual([pending.runId])
    expect(store.listPendingAutomationRuns(t0 + 20).map(run => run.status)).toEqual(['dispatching'])

    expect(store.markDispatched(pending.runId, t0 + 20)).toBe(true)
    expect(store.markDispatched(pending.runId, t0 + 21)).toBe(false)
    expect(store.getAutomationRunFull(pending.runId)?.status).toBe('dispatched')
    expect(store.getAutomationRunFull(pending.runId)?.dispatchedAtMs).toBe(t0 + 20)

    const finished = store.finishAutomationRun(pending.runId, {
      status: 'completed',
      httpStatus: 200,
      finishedAtMs: t0 + 120,
      attemptNo: 2,
      retryableStartFailure: false,
    })
    expect(finished?.status).toBe('completed')
    const fullFinished = store.getAutomationRunFull(pending.runId)
    expect(fullFinished?.status).toBe('completed')
    expect(fullFinished?.httpStatus).toBe(200)
    expect(fullFinished?.durationMs).toBe(120)
    expect(fullFinished?.attemptNo).toBe(2)
    // First finish wins: later finish attempts return the terminal row unchanged.
    const secondFinish = store.finishAutomationRun(pending.runId, { status: 'timeout', errorMessage: 'late' })
    expect(secondFinish?.status).toBe('completed')
    expect(store.getAutomationRunFull(pending.runId)?.status).toBe('completed')

    // Canonical dispatch_failed finish with retryable start failure + params.
    const pending2 = store.createPendingAutomationRun({
      automationId: 'auto_2',
      catId: 'cat_2',
      scheduledForMs: t0 + 60_000,
      createdAtMs: t0 + 60_000,
      idempotencyKey: 'auto_2:k2',
    })
    expect(pending2.created).toBe(true)
    expect(store.transitionPendingToDispatching(pending2.runId, t0 + 60_010)).toBe(true)
    const failed = store.finishAutomationRun(pending2.runId, {
      status: 'dispatch_failed',
      httpStatus: 503,
      errorCode: 'start_timeout',
      errorMessage: 'start timed out',
      finishedAtMs: t0 + 60_020,
      retryableStartFailure: true,
      skipReason: 'startFailed',
      errorParams: { stage: 'start', timeoutMs: 1000 },
    })
    expect(failed?.status).toBe('dispatch_failed')
    const fullFailed = store.getAutomationRunFull(pending2.runId)
    expect(fullFailed?.status).toBe('dispatch_failed')
    expect(fullFailed?.rawStatus).toBe('dispatch_failed')
    expect(fullFailed?.retryableStartFailure).toBe(true)
    expect(fullFailed?.skipReason).toBe('startFailed')
    expect(fullFailed?.errorCode).toBe('start_timeout')
    expect(fullFailed?.errorParams).toEqual({ stage: 'start', timeoutMs: 1000 })

    // Pending reconcile: strandPendingAutomationRun only transitions pending rows.
    const pending3 = store.createPendingAutomationRun({
      automationId: 'auto_3',
      catId: 'cat_2',
      scheduledForMs: t0 + 120_000,
      createdAtMs: t0 + 120_000,
      idempotencyKey: 'auto_3:k1',
    })
    expect(store.strandPendingAutomationRun(pending2.runId, { nowMs: t0 + 130_000, reason: 'strandedOnRestart' })).toBeNull()
    const stranded = store.strandPendingAutomationRun(pending3.runId, {
      nowMs: t0 + 130_000,
      reason: 'strandedOnRestart',
      errorCode: 'stranded',
    })
    expect(stranded?.status).toBe('dispatch_failed')
    expect(stranded?.retryableStartFailure).toBe(false)
    expect(stranded?.skipReason).toBe('strandedOnRestart')
    expect(stranded?.errorCode).toBe('stranded')
    expect(stranded?.errorParams).toEqual({ strandReason: 'strandedOnRestart' })
    expect(store.strandPendingAutomationRun(pending3.runId, { nowMs: t0 + 130_001 })).toBeNull()

    // New allowed terminal statuses.
    const pending4 = store.createPendingAutomationRun({
      automationId: 'auto_4',
      catId: 'cat_2',
      scheduledForMs: t0 + 240_000,
      createdAtMs: t0 + 240_000,
      idempotencyKey: 'auto_4:k1',
    })
    const skippedPrecheck = store.finishAutomationRun(pending4.runId, {
      status: 'skipped_precheck',
      finishedAtMs: t0 + 240_001,
      skipReason: 'precheckFailed',
    })
    expect(skippedPrecheck?.status).toBe('skipped_precheck')
    expect(store.getAutomationRunFull(pending4.runId)?.status).toBe('skipped_precheck')
  })

  it('saveAutomationRuntimeFull upserts without clobbering new columns and legacy save preserves them', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const saved = store.saveAutomationRuntimeFull(
      {
        automationId: 'auto_rt',
        catId: 'cat_rt',
        failureCount: 0,
        lastTriggeredAtMs: 10_000,
        lastOccurrenceMs: 9_500,
        missedGraceMinutes: 900,
        pendingRunId: 'arun_pending',
        pendingScheduledForMs: 11_000,
        pendingHeldSpreadMs: 250,
        pendingRetryDueMs: 12_000,
        retryAttempt: 3,
        retryDueMs: 13_000,
        repeatSkipReason: 'missedGraceWindow',
        repeatSkipFoldId: 42,
        onceSettledMs: 14_000,
        scheduleFingerprint: 'fp_v1',
        lastDefinedNextRunAtMs: 15_000,
        wakeGateUntilMs: 16_000,
      },
      5_000
    )
    expect(saved.catId).toBe('cat_rt')
    expect(saved.lastOccurrenceMs).toBe(9_500)
    expect(saved.missedGraceMinutes).toBe(900)
    expect(saved.pendingRunId).toBe('arun_pending')
    expect(saved.pendingScheduledForMs).toBe(11_000)
    expect(saved.pendingHeldSpreadMs).toBe(250)
    expect(saved.pendingRetryDueMs).toBe(12_000)
    expect(saved.retryAttempt).toBe(3)
    expect(saved.retryDueMs).toBe(13_000)
    expect(saved.repeatSkipReason).toBe('missedGraceWindow')
    expect(saved.repeatSkipFoldId).toBe(42)
    expect(saved.onceSettledMs).toBe(14_000)
    expect(saved.scheduleFingerprint).toBe('fp_v1')
    expect(saved.lastDefinedNextRunAtMs).toBe(15_000)
    expect(saved.wakeGateUntilMs).toBe(16_000)
    expect(saved.updatedAt).toBe(new Date(5_000).toISOString())

    // Legacy saveAutomationRuntime delegates to the full upsert (ON CONFLICT DO UPDATE,
    // not INSERT OR REPLACE) and preserves P0B columns it does not know about.
    store.saveAutomationRuntime({
      automationId: 'auto_rt',
      catId: 'cat_rt',
      failureCount: 2,
      pausedUntilMs: 20_000,
      failurePaused: true,
      lastTriggeredAtMs: 10_500,
    })
    const afterLegacy = store.loadAutomationRuntimeFull('auto_rt')
    expect(afterLegacy?.failureCount).toBe(2)
    expect(afterLegacy?.failurePaused).toBe(true)
    expect(afterLegacy?.lastTriggeredAtMs).toBe(10_500)
    expect(afterLegacy?.lastOccurrenceMs).toBe(9_500)
    expect(afterLegacy?.missedGraceMinutes).toBe(900)
    expect(afterLegacy?.pendingRunId).toBe('arun_pending')
    expect(afterLegacy?.retryAttempt).toBe(3)
    expect(afterLegacy?.scheduleFingerprint).toBe('fp_v1')
    expect(afterLegacy?.wakeGateUntilMs).toBe(16_000)
    expect(afterLegacy?.repeatSkipFoldId).toBe(42)

    // Explicit null clears a nullable field while omitted fields stay intact.
    const cleared = store.saveAutomationRuntimeFull(
      { automationId: 'auto_rt', pendingRunId: null, pendingScheduledForMs: null, retryAttempt: 0, retryDueMs: null },
      6_000
    )
    expect(cleared.pendingRunId).toBeNull()
    expect(cleared.pendingScheduledForMs).toBeNull()
    expect(cleared.retryAttempt).toBe(0)
    expect(cleared.retryDueMs).toBeNull()
    expect(cleared.scheduleFingerprint).toBe('fp_v1')
    expect(store.listAutomationRuntime().find(row => row.automationId === 'auto_rt')?.failureCount).toBe(2)
  })

  it('recordSkipFold accumulates one fold/ledger row, caps event keys and opens a new fold on reason change', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const first = store.recordSkipFold({
      automationId: 'auto_skip',
      catId: 'cat_skip',
      reasonKey: 'missedGraceWindow',
      scheduledForMs: 1_000,
      nowMs: 5_000,
    })
    expect(first.created).toBe(true)
    expect(first.fold.occurrenceCount).toBe(1)
    expect(first.fold.eventKeys).toEqual(['1000'])
    expect(first.ledgerRun?.status).toBe('skipped_missed')
    expect(first.ledgerRun?.skipReason).toBe('missedGraceWindow')
    expect(first.ledgerRun?.errorParams?.occurrenceCount).toBe(1)
    expect(first.ledgerRun?.errorParams?.foldId).toBe(first.foldId)
    expect(first.ledger?.runId).toBe(first.ledgerRunId)

    const runtimeAfterFirst = store.loadAutomationRuntimeFull('auto_skip')
    expect(runtimeAfterFirst?.repeatSkipReason).toBe('missedGraceWindow')
    expect(runtimeAfterFirst?.repeatSkipFoldId).toBe(first.foldId)

    const second = store.recordSkipFold({
      automationId: 'auto_skip',
      catId: 'cat_skip',
      reasonKey: 'missedGraceWindow',
      scheduledForMs: 2_000,
      nowMs: 6_000,
    })
    expect(second.created).toBe(false)
    expect(second.foldId).toBe(first.foldId)
    expect(second.ledgerRunId).toBe(first.ledgerRunId)
    expect(second.occurrenceCount).toBe(2)
    expect(second.fold.lastOccurrenceMs).toBe(2_000)
    expect(second.fold.eventKeys).toEqual(['1000', '2000'])
    expect(second.ledgerRun?.errorParams).toMatchObject({
      foldId: first.foldId,
      occurrenceCount: 2,
      lastOccurrenceMs: 2_000,
    })
    // Only one ledger row exists for the fold.
    expect(store.listAutomationRunsFull({ automationId: 'auto_skip' }).length).toBe(1)

    // Reason change opens a new fold and new ledger row; runtime points at it.
    const third = store.recordSkipFold({
      automationId: 'auto_skip',
      catId: 'cat_skip',
      reasonKey: 'botPaused',
      scheduledForMs: 3_000,
      nowMs: 7_000,
    })
    expect(third.created).toBe(true)
    expect(third.foldId).not.toBe(first.foldId)
    expect(third.ledgerRunId).not.toBe(first.ledgerRunId)
    expect(third.ledgerRun?.status).toBe('skipped_unavailable')
    expect(store.loadAutomationRuntimeFull('auto_skip')?.repeatSkipReason).toBe('botPaused')
    expect(store.loadAutomationRuntimeFull('auto_skip')?.repeatSkipFoldId).toBe(third.foldId)
    expect(store.listAutomationRunsFull({ automationId: 'auto_skip' }).length).toBe(2)

    // Returning to the old reason after the runtime moved on opens yet another fold (count resets to 1).
    const fourth = store.recordSkipFold({
      automationId: 'auto_skip',
      catId: 'cat_skip',
      reasonKey: 'missedGraceWindow',
      scheduledForMs: 4_000,
      nowMs: 8_000,
    })
    expect(fourth.created).toBe(true)
    expect(fourth.foldId).not.toBe(first.foldId)
    expect(fourth.occurrenceCount).toBe(1)

    // Event key cap: last 50 keys remain in the fold.
    for (let i = 0; i < 55; i += 1) {
      store.recordSkipFold({
        automationId: 'auto_cap',
        catId: 'cat_cap',
        reasonKey: 'missedGraceWindow',
        scheduledForMs: 10_000 + i,
        nowMs: 20_000 + i,
      })
    }
    const capRuntime = store.loadAutomationRuntimeFull('auto_cap')
    const capFold = store.listAutomationRunsFull({ automationId: 'auto_cap' })
    expect(capFold.length).toBe(1)
    const capLedger = store.getAutomationRunFull(capFold[0].runId)
    expect(capLedger?.errorParams?.occurrenceCount).toBe(55)
    expect(capRuntime?.repeatSkipFoldId).toBeTruthy()
  })

  it('updateAutomationRunErrorParams merges params and snake_case inputs are accepted', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const nowMs = Date.now() - 60_000
    const pending = store.createPendingAutomationRun({
      automation_id: 'auto_snake',
      cat_id: 'cat_snake',
      trigger_kind: 'schedule',
      scheduled_for_ms: nowMs,
      created_at_ms: nowMs,
      attempt_no: 1,
      idempotency_key: `auto:auto_snake:${nowMs}:a1`,
      status: 'pending',
    })
    expect(pending.automationId).toBe('auto_snake')
    expect(pending.scheduled_for_ms).toBe(nowMs)
    expect(pending.occurrence_at_ms).toBe(nowMs)
    expect(pending.attempt_no).toBe(1)
    expect(pending.run_id).toBe(pending.runId)
    expect(store.transitionPendingToDispatching(pending.runId, nowMs + 10, nowMs + 10)).toBe(true)
    store.finishAutomationRun(pending.runId, {
      status: 'dispatch_failed',
      retryableStartFailure: 1,
      finishedAtMs: nowMs + 20,
      errorParams: { httpStatus: 500 },
    })
    const merged = store.updateAutomationRunErrorParams(pending.runId, { retryExhausted: true, attempts: 5 })
    expect(merged?.errorParams).toEqual({ httpStatus: 500, retryExhausted: true, attempts: 5 })
    expect(merged?.retryableStartFailure).toBe(true)
    expect(store.updateAutomationRunErrorParams('missing_run', { a: 1 })).toBeNull()
  })

  it('pruneAutomationRuns honors injected clock and cleans folds whose ledger row was pruned', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const nowMs = 10_000_000
    const oldRun = store.recordAutomationRunStart({
      automationId: 'auto_old',
      catId: 'cat_old',
      triggerKind: 'schedule',
      occurrenceAtMs: nowMs - 100_000,
      startedAtMs: nowMs - 100_000,
    })
    const midRun = store.recordAutomationRunStart({
      automationId: 'auto_mid',
      catId: 'cat_old',
      triggerKind: 'schedule',
      occurrenceAtMs: nowMs - 30_000,
      startedAtMs: nowMs - 30_000,
    })
    store.recordSkipFold({
      automationId: 'auto_fold_old',
      catId: 'cat_old',
      reasonKey: 'missedGraceWindow',
      scheduledForMs: nowMs - 200_000,
      nowMs: nowMs - 200_000,
    })
    store.recordSkipFold({
      automationId: 'auto_fold_new',
      catId: 'cat_old',
      reasonKey: 'missedGraceWindow',
      scheduledForMs: nowMs - 1_000,
      nowMs: nowMs - 1_000,
    })
    // cutoff = nowMs - 50_000: old run + old fold ledger removed; mid run + recent fold kept.
    const removed = store.pruneAutomationRuns(50_000, nowMs)
    expect(removed).toBe(2)
    expect(store.getAutomationRunFull(oldRun)).toBeNull()
    expect(store.getAutomationRunFull(midRun)).not.toBeNull()
    expect(store.listAutomationRunsFull({ automationId: 'auto_fold_old' }).length).toBe(0)
    expect(store.listAutomationRunsFull({ automationId: 'auto_fold_new' }).length).toBe(1)
    expect(store.loadAutomationRuntimeFull('auto_fold_old')).not.toBeNull()

    store.close()
    const db = rawOpen(dir)
    try {
      const folds = rawQuery<{ automation_id: string; ledger_run_id: string }>(db, 'SELECT * FROM automation_skip_folds')
      expect(folds.map(fold => fold.automation_id)).toEqual(['auto_fold_new'])
    } finally {
      db.close()
    }
  })
})

describe('P0D WP2: acts_for / permission_settings / tidy_state', () => {
  it('stores acts_for isolated per session and per cat with validation and generation bump', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    expect(store.getActsFor('sess_missing')).toBeNull()
    expect(store.getActsFor('')).toBeNull()

    const a1 = store.upsertActsFor({
      sessionId: 'sess_a',
      catId: 'cat_1',
      actsFor: 'owner',
      triggeredBy: 'local',
      listHolder: 'holder_a',
      source: 'local',
      nowMs: 1_000,
    })
    expect(a1).toMatchObject({
      sessionId: 'sess_a',
      catId: 'cat_1',
      actsFor: 'owner',
      triggeredBy: 'local',
      listHolder: 'holder_a',
      source: 'local',
      createdAt: 1_000,
      updatedAt: 1_000,
      generation: 1,
    })
    const a2 = store.upsertActsFor('sess_a', 'cat_1', 'member:u_123', { nowMs: 2_000 })
    expect(a2.sessionId).toBe('sess_a')
    expect(a2.actsFor).toBe('member:u_123')
    expect(a2.createdAt).toBe(1_000)
    expect(a2.updatedAt).toBe(2_000)
    expect(a2.generation).toBe(2)

    // Backfill mode: ignoreExisting keeps the row untouched.
    const ignored = store.upsertActsFor({
      sessionId: 'sess_a',
      catId: 'cat_other',
      actsFor: 'anyone',
      nowMs: 3_000,
      ignoreExisting: true,
    })
    expect(ignored.catId).toBe('cat_1')
    expect(ignored.actsFor).toBe('member:u_123')
    expect(ignored.generation).toBe(2)

    const b = store.upsertActsFor({ session_id: 'sess_b', cat_id: 'cat_2', acts_for: 'anyone', nowMs: 4_000 })
    expect(b.actsFor).toBe('anyone')
    expect(store.getActsFor('sess_a')?.catId).toBe('cat_1')
    expect(store.getActsFor('sess_b')?.catId).toBe('cat_2')
    expect(store.listActsForByCat('cat_1').map(row => row.sessionId)).toEqual(['sess_a'])
    expect(store.listActsForByCat('cat_2').map(row => row.sessionId)).toEqual(['sess_b'])

    expect(() => store.upsertActsFor({ sessionId: 'sess_c', catId: 'cat_1', actsFor: 'admin' })).toThrow()
    expect(() => store.upsertActsFor({ sessionId: 'sess_c', catId: 'cat_1', actsFor: 'member:' })).toThrow()
    expect(() => store.upsertActsFor({ sessionId: 'sess_c', catId: 'cat_1', actsFor: 'member:a b' })).toThrow()
    expect(() => store.upsertActsFor({ sessionId: '', catId: 'cat_1', actsFor: 'owner' })).toThrow()
    expect(store.getActsFor('sess_c')).toBeNull()

    expect(store.clearActsFor('sess_a')).toBe(true)
    expect(store.clearActsFor('sess_a')).toBe(false)
    expect(store.getActsFor('sess_a')).toBeNull()
    expect(store.getActsFor('sess_b')?.actsFor).toBe('anyone')
    expect(store.clearActsFor('')).toBe(false)
  })

  it('permission_settings defaults to own, merges partial updates, removes "default" overrides and normalizes corrupt reads', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    expect(store.getPermissionSettings()).toEqual({ agentPermissionDefault: 'own', agentPermissionOverrides: {} })
    const set1 = store.setPermissionSettings({
      agentPermissionDefault: 'auto',
      agentPermissionOverrides: { native: 'ask', cloud: 'full-access' },
    })
    expect(set1).toEqual({
      agentPermissionDefault: 'auto',
      agentPermissionOverrides: { native: 'ask', cloud: 'full-access' },
    })
    expect(store.getPermissionSettings()).toEqual(set1)

    const set2 = store.setPermissionSettings({ agentPermissionDefault: 'full-access' })
    expect(set2).toEqual({
      agentPermissionDefault: 'full-access',
      agentPermissionOverrides: { native: 'ask', cloud: 'full-access' },
    })
    const set3 = store.setPermissionSettings({ agentPermissionOverrides: { native: 'default', cloud: 'own' } })
    expect(set3.agentPermissionOverrides).toEqual({ cloud: 'own' })
    expect(() => store.setPermissionSettings({ agentPermissionDefault: 'bogus' as never })).toThrow()
    expect(() =>
      store.setPermissionSettings({ agentPermissionOverrides: { x: 'bogus' as never } })
    ).toThrow()
    expect(() =>
      store.setPermissionSettings({ agentPermissionOverrides: { ['__proto__']: 'own' } as never })
    ).toThrow()
    // Failed writes did not corrupt stored settings.
    expect(store.getPermissionSettings()).toEqual({
      agentPermissionDefault: 'full-access',
      agentPermissionOverrides: { cloud: 'own' },
    })
    const cleared = store.setPermissionSettings({ agentPermissionOverrides: null })
    expect(cleared.agentPermissionOverrides).toEqual({})
    store.close()

    // Corrupt stored rows normalize on read: bad default -> own, bad override dropped.
    const db = rawOpen(dir)
    db.prepare('UPDATE permission_settings SET agent_permission_default = ?, agent_permission_overrides_json = ? WHERE id = 1').run(
      'bogus',
      '{"keep":"ask","drop":"nope","__proto__":"own"}'
    )
    db.close()
    const reopened = makeStore(dir)
    reopened.init()
    expect(reopened.getPermissionSettings()).toEqual({
      agentPermissionDefault: 'own',
      agentPermissionOverrides: { keep: 'ask' },
    })
  })

  it('tidy_state persists runs/through/offeredAt/checkedAt and merges partial updates', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    expect(store.getTidyState('cat_t')).toBeNull()
    const saved = store.setTidyState({
      catId: 'cat_t',
      throughMs: 1_000,
      offeredAtMs: 2_000,
      checkedAtMs: 3_000,
      runs: [{ sessionId: 's1', startedAt: 100, endedAt: 200, scheduledAt: 150 }],
      nowMs: 4_000,
    })
    expect(saved).toEqual({
      catId: 'cat_t',
      throughMs: 1_000,
      offeredAtMs: 2_000,
      checkedAtMs: 3_000,
      runs: [{ sessionId: 's1', startedAt: 100, endedAt: 200, scheduledAt: 150 }],
      updatedAtMs: 4_000,
    })
    const merged = store.setTidyState({ catId: 'cat_t', checkedAtMs: 5_000, nowMs: 6_000 })
    expect(merged.throughMs).toBe(1_000)
    expect(merged.offeredAtMs).toBe(2_000)
    expect(merged.checkedAtMs).toBe(5_000)
    expect(merged.runs).toEqual([{ sessionId: 's1', startedAt: 100, endedAt: 200, scheduledAt: 150 }])
    expect(merged.updatedAtMs).toBe(6_000)
    expect(store.getTidyState('cat_other')).toBeNull()
    expect(() => store.setTidyState({ catId: 'cat_t', runs: 'bad' as never })).toThrow()
  })
})