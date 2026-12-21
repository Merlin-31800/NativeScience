import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CatsHostMetaStore } from '../../src/main/cats/CatsHostMetaStore'
import {
  CatsAutomationRunner,
  type CatsAutomationApiClient,
} from '../../src/main/cats/CatsAutomationRunner'

const tempDirs: string[] = []
const stores: CatsHostMetaStore[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cats-automation-migration-wave3-'))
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

function createLegacyDbWithAutomationRows(dir: string): { base: number } {
  const base = new Date(2026, 11, 19, 9, 0, 0).getTime() - 3_600_000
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
     VALUES ('auto_legacy', 'cat-alpha', 2, ?, 1, ?, '2026-01-01T00:00:00.000Z')`
  ).run(base + 9_000, base + 7_777)
  const insertRun = db.prepare(
    `INSERT INTO automation_runs (run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status, http_status, error_code, error_message, started_at_ms, finished_at_ms, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  insertRun.run('rl_completed', 'auto_legacy', 'cat-alpha', 'schedule', base + 1_000, 'completed', 200, null, null, base + 1_100, base + 2_100, 1000)
  insertRun.run('rl_failed_500', 'auto_legacy', 'cat-alpha', 'schedule', base + 2_000, 'failed', 500, 'http_500', 'boom', base + 2_100, base + 3_100, 1000)
  insertRun.run('rl_cancelled', 'auto_legacy', 'cat-alpha', 'schedule', base + 2_500, 'cancelled', null, null, null, base + 2_600, base + 3_600, 1000)
  // Crash-leftover old runner row in legacy `running` status + dirty duplicate pending rows.
  insertRun.run('rl_old_running', 'auto_crash', 'cat-alpha', 'schedule', base + 4_000, 'running', null, null, null, base + 4_000, null, null)
  insertRun.run('rl_pending_old', 'auto_dup', 'cat-alpha', 'schedule', base + 6_000, 'pending', null, null, null, base + 6_100, null, null)
  insertRun.run('rl_pending_new', 'auto_dup', 'cat-alpha', 'schedule', base + 7_000, 'pending', null, null, null, base + 7_100, null, null)
  insertRun.run('rl_dispatching', 'auto_dup', 'cat-alpha', 'schedule', base + 6_500, 'dispatching', null, null, null, base + 6_600, null, null)
  db.close()
  return { base }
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

describe('P0B Phase 3 automation migration compatibility (I-series)', () => {
  it('migrates legacy automation tables: canonical backfills, dedupes pending rows, keeps legacy history readable', () => {
    const dir = makeDir()
    const { base } = createLegacyDbWithAutomationRows(dir)
    const store = makeStore(dir)
    store.init()

    // Columns + backfills present.
    expect(store.loadAutomationRuntimeFull('auto_legacy')).toMatchObject({
      automationId: 'auto_legacy',
      catId: 'cat-alpha',
      failureCount: 2,
      failurePaused: true,
      lastTriggeredAtMs: base + 7_777,
      lastOccurrenceMs: base + 7_777,
      missedGraceMinutes: 720,
      pendingRunId: null,
      retryAttempt: 0,
      retryDueMs: null,
      pendingRetryDueMs: null,
    })

    // Legacy statuses are normalized at read-time without rewriting the persisted rows.
    const history = store.listAutomationRunsFull({ automationId: 'auto_legacy', limit: 20 })
    expect(history.map(row => row.runId).sort()).toEqual(['rl_cancelled', 'rl_completed', 'rl_failed_500'])
    expect(history.find(row => row.runId === 'rl_completed')).toMatchObject({
      status: 'completed',
      scheduledForMs: base + 1_000,
      attemptNo: 1,
      retryableStartFailure: false,
    })
    expect(history.find(row => row.runId === 'rl_failed_500')).toMatchObject({
      status: 'dispatch_failed',
      rawStatus: 'failed',
      retryableStartFailure: true,
    })
    expect(history.find(row => row.runId === 'rl_cancelled')).toMatchObject({
      status: 'skipped_unavailable',
      rawStatus: 'cancelled',
      skipReason: 'runCancelled',
    })

    // Duplicate pending rows: older downgraded to dispatch_failed/migrationEarlierPending, newest kept.
    const dupRows = store.listPendingAutomationRuns(base + 8_000)
    expect(dupRows.map(row => row.runId).sort()).toEqual([
      'rl_dispatching',
      'rl_old_running',
      'rl_pending_new',
    ])
    const oldPending = store.getAutomationRunFull('rl_pending_old')
    expect(oldPending).toMatchObject({
      status: 'dispatch_failed',
      skipReason: 'migrationEarlierPending',
      retryableStartFailure: false,
    })
    expect(oldPending?.errorParams).toMatchObject({ strandReason: 'migrationEarlierPending' })
  })

  it('legacy failure_paused row blocks triggering until resume; old running row recovers as interrupted', async () => {
    const dir = makeDir()
    const { base } = createLegacyDbWithAutomationRows(dir)
    const store = makeStore(dir)
    store.init()

    let nowMs = base + 3_600_000 // 09:00 local: daily occurrence is due
    const requests: Array<{ method: string; path: string; body?: unknown }> = []
    const apiClient: CatsAutomationApiClient = {
      async request(req) {
        requests.push({ method: req.method, path: req.path, body: req.body })
        if (req.method === 'GET' && req.path === '/api/cats') {
          return { ok: true, status: 200, data: { items: [{ cat_id: 'cat-alpha', state: 'active' }] } }
        }
        if (req.method === 'GET' && req.path === '/api/cats/cat-alpha/automations') {
          return {
            ok: true,
            status: 200,
            data: {
              automations: [
                {
                  automation_id: 'auto_legacy',
                  schedule_type: 'daily',
                  schedule_expr: '09:00',
                  enabled: true,
                  created_at: new Date(base).toISOString(),
                  last_run_at: null,
                },
                {
                  automation_id: 'auto_crash',
                  schedule_type: 'daily',
                  schedule_expr: '09:00',
                  enabled: true,
                  created_at: new Date(base).toISOString(),
                  last_run_at: null,
                },
              ],
            },
          }
        }
        if (req.method === 'POST' && req.path.includes('/run')) {
          return { ok: true, status: 200, data: {} }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: req.path } }
      },
    }
    const runner = new CatsAutomationRunner({
      apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      runStore: store,
    })
    await runner.tick()

    // Legacy running row is recovered as host_restarted_in_flight, never auto-resent.
    const crashed = store.getAutomationRunFull('rl_old_running')
    expect(crashed).toMatchObject({
      status: 'dispatch_failed',
      errorCode: 'host_restarted_in_flight',
      skipReason: 'hostRestartedInFlight',
      retryableStartFailure: true,
    })

    // Migrated auto_legacy is skipped on first tick (failure_paused) until resume.
    const legacyRunsBefore = requests.filter(req => req.method === 'POST').map(req => req.path)
    expect(legacyRunsBefore.some(path => path.includes('auto_legacy'))).toBe(false)
    expect(runner.getState('auto_legacy')?.failurePaused).toBe(true)
    expect(runner.resumeAutomation('auto_legacy')).toBe(true)
    expect(store.loadAutomationRuntimeFull('auto_legacy')).toMatchObject({
      failurePaused: false,
      failureCount: 0,
      pausedUntilMs: null,
    })
    await runner.tick()
    const legacyRunsAfter = requests.filter(req => req.method === 'POST').map(req => req.path)
    expect(legacyRunsAfter.some(path => path.includes('auto_legacy'))).toBe(true)
  })

  it('re-opening an already migrated DB is idempotent (no schema/data writes)', () => {
    const dir = makeDir()
    createLegacyDbWithAutomationRows(dir)
    const first = makeStore(dir)
    first.init()
    first.close()
    const db = rawOpen(dir)
    try {
      const beforeVersion = (db.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version
      const beforeCount = (db.prepare('SELECT COUNT(*) AS c FROM automation_runs').get() as { c: number }).c
      const second = new CatsHostMetaStore({ dataDir: dir })
      stores.push(second)
      second.init()
      expect(second.getSchemaVersion()).toBe(2)
      const afterVersion = (db.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version
      const afterCount = (db.prepare('SELECT COUNT(*) AS c FROM automation_runs').get() as { c: number }).c
      expect(afterVersion).toBe(beforeVersion)
      expect(afterCount).toBe(beforeCount)
    } finally {
      db.close()
    }
  })
})