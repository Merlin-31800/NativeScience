import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  CatsAutomationRunner,
  type CatsAutomationApiClient,
  type CatsAutomationApiResponse,
  type CatAutomationRecord,
  type CatsAutomationLogger,
} from '../../src/main/cats/CatsAutomationRunner'
import { CatsHostMetaStore } from '../../src/main/cats/CatsHostMetaStore'
import { RETRY_LADDER_MS, AUTOMATION_SKIP_REASONS, DEFAULT_MISSED_RUN_POLICY } from '../../src/shared/automationPolicy'
import { parseAutomationSchedule } from '../../src/shared/automationSchedule'

const tempDirs: string[] = []
const stores: CatsHostMetaStore[] = []

function makeStore(): { store: CatsHostMetaStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'cats-automation-parity-'))
  tempDirs.push(dir)
  const store = new CatsHostMetaStore({ dataDir: dir })
  store.init()
  stores.push(store)
  return { store, dir }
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

function localMs(y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0): number {
  return new Date(y, mo - 1, d, h, mi, s, ms).getTime()
}

function localIso(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): string {
  return new Date(localMs(y, mo, d, h, mi, s)).toISOString()
}

function makeLogger(): { logger: CatsAutomationLogger; lines: { info: string[]; warn: string[]; error: string[] } } {
  const lines = { info: [] as string[], warn: [] as string[], error: [] as string[] }
  return {
    lines,
    logger: {
      info: message => lines.info.push(message),
      warn: message => lines.warn.push(message),
      error: message => lines.error.push(message),
    },
  }
}

interface FakeApiOptions {
  cats: Array<{ cat_id: string; state: string }>
  automationsByCat: Record<string, CatAutomationRecord[]>
  failAutomationsFor?: Set<string>
  onRun?: (call: {
    catId: string
    automationId: string
    body: Record<string, unknown>
    attempt: number
  }) => CatsAutomationApiResponse | Promise<CatsAutomationApiResponse>
}

function makeApi(options: FakeApiOptions): {
  apiClient: CatsAutomationApiClient
  runCalls: Array<{ catId: string; automationId: string; body: Record<string, unknown> }>
  requests: Array<{ method: string; path: string }>
} {
  const runCalls: Array<{ catId: string; automationId: string; body: Record<string, unknown> }> = []
  const requests: Array<{ method: string; path: string }> = []
  const apiClient: CatsAutomationApiClient = {
    async request<T = unknown>(req): Promise<CatsAutomationApiResponse<T>> {
      requests.push({ method: req.method, path: req.path })
      if (req.method === 'GET' && req.path === '/api/cats') {
        return {
          ok: true,
          status: 200,
          data: { items: options.cats.map(cat => ({ ...cat })) } as T,
        }
      }
      const automationsMatch = /^\/api\/cats\/([^/]+)\/automations$/.exec(req.path)
      if (req.method === 'GET' && automationsMatch) {
        const catId = decodeURIComponent(automationsMatch[1])
        if (options.failAutomationsFor?.has(catId)) {
          return { ok: false, status: 503, error: { code: 'sidecar_down', message: 'automations unavailable' } }
        }
        return {
          ok: true,
          status: 200,
          data: {
            automations: (options.automationsByCat[catId] ?? []).map(item => ({ ...item })),
          } as T,
        }
      }
      const runMatch = /^\/api\/cats\/([^/]+)\/automations\/([^/]+)\/run$/.exec(req.path)
      if (req.method === 'POST' && runMatch) {
        const catId = decodeURIComponent(runMatch[1])
        const automationId = decodeURIComponent(runMatch[2])
        const body = (req.body ?? {}) as Record<string, unknown>
        const call = { catId, automationId, body }
        runCalls.push(call)
        if (options.onRun) {
          const response = await options.onRun({
            ...call,
            attempt: Number(body.attempt_no ?? 1),
          })
          return response as CatsAutomationApiResponse<T>
        }
        return { ok: true, status: 200, data: {} as T }
      }
      return { ok: false, status: 404, error: { code: 'not_found', message: req.path } }
    },
  }
  return { apiClient, runCalls, requests }
}

function dailyAutomation(
  automationId: string,
  overrides: Partial<CatAutomationRecord> = {}
): CatAutomationRecord {
  return {
    automation_id: automationId,
    schedule_type: 'daily',
    schedule_expr: '09:00',
    enabled: true,
    created_at: localIso(2026, 12, 18, 8, 0),
    last_run_at: localIso(2026, 12, 18, 9, 0),
    ...overrides,
  }
}

function onceAutomation(
  automationId: string,
  onceByMs: number,
  overrides: Partial<CatAutomationRecord> = {}
): CatAutomationRecord {
  return {
    automation_id: automationId,
    schedule_type: 'once',
    schedule_expr: '',
    once_by_ms: onceByMs,
    enabled: true,
    created_at: localIso(2026, 12, 18, 8, 0),
    ...overrides,
  }
}

function hourlyAutomation(
  automationId: string,
  overrides: Partial<CatAutomationRecord> = {}
): CatAutomationRecord {
  return {
    automation_id: automationId,
    schedule_type: 'interval',
    schedule_expr: '1h',
    enabled: true,
    created_at: localIso(2026, 12, 19, 8, 0),
    ...overrides,
  }
}

function fingerprintOf(automation: CatAutomationRecord): string {
  const createdMs = Date.parse(String(automation.created_at))
  const parsed = parseAutomationSchedule(automation, createdMs)
  if (!parsed.ok) throw new Error(`invalid test schedule: ${parsed.message}`)
  const grace = Number(automation.missed_run_grace_minutes ?? 720)
  const policy =
    typeof automation.missed_run_policy === 'string' && automation.missed_run_policy.trim()
      ? automation.missed_run_policy.trim()
      : DEFAULT_MISSED_RUN_POLICY
  return `${parsed.schedule.fingerprint}|${policy}:${grace}`
}

describe('P0B Phase 3 parity: grace window (B2/B3/B4/B6/B8)', () => {
  it('B2/B3: lateness equal to grace+slack (and exactly at grace) is still within grace and launches', async () => {
    const initialNow = localMs(2026, 12, 19, 9, 0)
    const cases = [
      initialNow + 720 * 60_000, // exactly grace
      initialNow + 720 * 60_000 + 120_000, // exactly grace + slack (strict >)
    ]
    for (const nowMs of cases) {
      const { store } = makeStore()
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [dailyAutomation('auto-grace')] },
      })
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 0,
        now: () => nowMs,
        logger: makeLogger().logger,
        runStore: store,
      })
      await runner.tick()
      expect(api.runCalls).toHaveLength(1)
      const rows = store.listAutomationRunsFull({ limit: 10 })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        status: 'completed',
        occurrenceAtMs: initialNow,
      })
      store.close()
      stores.splice(stores.indexOf(store), 1)
    }
  })

  it('B4: grace + slack + 1ms is missed -> skipped_missed fold with latenessMs, anchor advances, P=0', async () => {
    const scheduled = localMs(2026, 12, 19, 9, 0)
    const nowMs = scheduled + 720 * 60_000 + 120_000 + 1
    const { store } = makeStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-missed')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      status: 'skipped_missed',
      skipReason: AUTOMATION_SKIP_REASONS.missedGraceWindow,
      occurrenceAtMs: scheduled,
    })
    expect(rows[0].errorParams).toMatchObject({
      latenessMs: 720 * 60_000 + 120_000 + 1,
      graceMinutes: 720,
      occurrenceCount: 1,
    })
    const runtime = store.loadAutomationRuntimeFull('auto-missed')
    expect(runtime?.lastOccurrenceMs).toBe(scheduled)
    expect(runtime?.repeatSkipReason).toBe(AUTOMATION_SKIP_REASONS.missedGraceWindow)

    // Second tick at same time: anchor advanced -> no second skipped row / no POST.
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(1)
  })

  it('B6: after 72h downtime only the latest occurrence is considered (within grace -> one run)', async () => {
    const nowMs = localMs(2026, 12, 21, 9, 0)
    const { store } = makeStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-late')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0].occurrenceAtMs).toBe(localMs(2026, 12, 21, 9, 0))
  })

  it('B8: server last_run_at already >= latest occurrence prevents any new pending/POST', async () => {
    const nowMs = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: {
        'cat-alpha': [
          dailyAutomation('auto-done', { last_run_at: localIso(2026, 12, 19, 9, 0) }),
        ],
      },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(0)
  })
})

describe('P0B Phase 3 parity: restart four-state reconcile (C-R*)', () => {
  it('C-R1: pending row persisted before restart launches once with same idempotency key', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const automation = dailyAutomation('auto-restart')
    store.saveAutomationRuntimeFull(
      {
        automationId: 'auto-restart',
        catId: 'cat-alpha',
        lastOccurrenceMs: localMs(2026, 12, 18, 9, 0),
        pendingRunId: 'run_pending_1',
        pendingScheduledForMs: due,
        pendingHeldSpreadMs: 0,
        scheduleFingerprint: fingerprintOf(automation),
      },
      due
    )
    const pending = store.createPendingAutomationRun({
      automationId: 'auto-restart',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: due,
      occurrenceAtMs: due,
      attemptNo: 1,
      createdAtMs: due,
      idempotencyKey: `auto:auto-restart:${due}:a1`,
    })
    expect(pending.created).toBe(true)
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [automation] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(api.runCalls[0].body.idempotency_key).toBe(`auto:auto-restart:${due}:a1`)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'completed', runId: pending.runId })
  })

  it('C-R2: interrupted dispatching row settles dispatch_failed host_restarted_in_flight, no auto-resend', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const automation = dailyAutomation('auto-crash')
    store.saveAutomationRuntimeFull(
      {
        automationId: 'auto-crash',
        catId: 'cat-alpha',
        lastOccurrenceMs: localMs(2026, 12, 18, 9, 0),
        pendingRunId: 'run_crash_1',
        pendingScheduledForMs: due,
        pendingHeldSpreadMs: 0,
        scheduleFingerprint: fingerprintOf(automation),
      },
      due
    )
    const pending = store.createPendingAutomationRun({
      automationId: 'auto-crash',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: due,
      occurrenceAtMs: due,
      attemptNo: 1,
      createdAtMs: due,
      idempotencyKey: `auto:auto-crash:${due}:a1`,
    })
    expect(store.transitionPendingToDispatching(pending.runId, due, due)).toBe(true)
    expect(store.markDispatched(pending.runId, due)).toBe(true)
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [automation] },
    })
    const logs = makeLogger()
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due + 1_000,
      logger: logs.logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      runId: pending.runId,
      status: 'dispatch_failed',
      errorCode: 'host_restarted_in_flight',
      retryableStartFailure: true,
      skipReason: 'hostRestartedInFlight',
    })
    expect(rows[0].errorParams).toMatchObject({ interrupted: true })
    expect(logs.lines.warn.join('\n')).toContain('automation dispatch interrupted')
    // No new pending row and no retry POST on a later tick either.
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(1)
  })

  it('C-R3: duplicate pending rows keep the newest and supersede earlier as skipped_unavailable earlierRunQueued', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store, dir } = makeStore()
    const automation = dailyAutomation('auto-dup')
    // Temporarily drop the one-pending unique index to simulate a corrupt/legacy duplicate state.
    const raw = new DatabaseSync(join(dir, 'host_meta.db'))
    raw.exec('DROP INDEX IF EXISTS idx_automation_runs_one_pending')
    raw.close()
    const raw2 = new DatabaseSync(join(dir, 'host_meta.db'))
    const insertPending = raw2.prepare(
      `INSERT INTO automation_runs (
         run_id, automation_id, cat_id, trigger_kind, occurrence_at_ms, status,
         started_at_ms, attempt_no, scheduled_for_ms, created_at_ms
       ) VALUES (?, 'auto-dup', 'cat-alpha', 'schedule', ?, 'pending', ?, 1, ?, ?)`
    )
    insertPending.run('run_dup_old', due - 3_600_000, due - 3_600_000, due - 3_600_000, due - 3_600_000)
    insertPending.run('run_dup_new', due, due - 1_000, due, due - 1_000)
    raw2.close()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [automation] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    const rows = store.listAutomationRunsFull({ limit: 10 })
    const oldFinal = rows.find(row => row.runId === 'run_dup_old')
    expect(oldFinal).toMatchObject({
      status: 'skipped_unavailable',
      errorCode: 'earlier_pending_superseded',
      skipReason: AUTOMATION_SKIP_REASONS.earlierRunQueued,
    })
    expect(api.runCalls).toHaveLength(1)
    const newFinal = rows.find(row => row.runId === 'run_dup_new')
    expect(newFinal).toMatchObject({ status: 'completed' })
  })

  it('C-R4: pending row for a deleted automation strands as dispatch_failed strandedOnRestart, P=0', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const pending = store.createPendingAutomationRun({
      automationId: 'auto-deleted',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: due,
      attemptNo: 1,
      createdAtMs: due,
      idempotencyKey: 'auto:auto-deleted:a1',
    })
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [] },
    })
    const logs = makeLogger()
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due,
      logger: logs.logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      runId: pending.runId,
      status: 'dispatch_failed',
      skipReason: AUTOMATION_SKIP_REASONS.strandedOnRestart,
      retryableStartFailure: false,
    })
    expect(logs.lines.error.join('\n')).toContain('stranded after restart')
  })

  it('C-R6: sidecar automations GET failure keeps pending row pending (no strand, no POST)', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const pending = store.createPendingAutomationRun({
      automationId: 'auto-transient',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: due,
      attemptNo: 1,
      createdAtMs: due,
    })
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: {},
      failAutomationsFor: new Set(['cat-alpha']),
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    const row = store.getAutomationRunFull(pending.runId)
    expect(row?.status).toBe('pending')
  })

  it('C-R7: once pending beyond grace still launches immediately (once precedes grace)', async () => {
    const by = localMs(2026, 12, 19, 9, 0)
    const nowMs = by + 30 * 86_400_000
    const { store } = makeStore()
    const onceDef = onceAutomation('auto-once-restart', by)
    const pending = store.createPendingAutomationRun({
      automationId: 'auto-once-restart',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: by,
      attemptNo: 1,
      createdAtMs: by,
      idempotencyKey: `auto:auto-once-restart:${by}:a1`,
    })
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [onceDef] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(store.getAutomationRunFull(pending.runId)?.status).toBe('completed')
  })

  it('C-R8: pending retry in the future stays due (no POST) until retryDue, then launches', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const retryDue = due + RETRY_LADDER_MS[0]
    const { store } = makeStore()
    let nowMs = due
    store.saveAutomationRuntimeFull(
      {
        automationId: 'auto-retry-restart',
        catId: 'cat-alpha',
        lastOccurrenceMs: localMs(2026, 12, 18, 9, 0),
        pendingRunId: 'run_retry_2',
        pendingScheduledForMs: due,
        pendingHeldSpreadMs: 0,
        pendingRetryDueMs: retryDue,
        retryAttempt: 1,
        retryDueMs: retryDue,
      },
      due
    )
    const pending = store.createPendingAutomationRun({
      automationId: 'auto-retry-restart',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: due,
      occurrenceAtMs: due,
      attemptNo: 2,
      createdAtMs: due,
      idempotencyKey: `auto:auto-retry-restart:${due}:a2`,
    })
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-retry-restart')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(store.getAutomationRunFull(pending.runId)?.status).toBe('pending')
    nowMs = retryDue
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(api.runCalls[0].body.idempotency_key).toBe(`auto:auto-retry-restart:${due}:a2`)
    expect(store.getAutomationRunFull(pending.runId)?.status).toBe('completed')
  })
})

describe('P0B Phase 3 parity: retry ladder (D1/D5/D6/D9)', () => {
  it('fixed ladder 2/5/15/30m, 5 attempts total, retryExhausted on attempt 5, never attempt 6', async () => {
    const initialNow = localMs(2026, 12, 19, 9, 0)
    let nowMs = initialNow
    const { store } = makeStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [hourlyAutomation('auto-fail')] },
      onRun: () => ({
        ok: false,
        status: 503,
        error: { code: 'server_error', message: 'upstream down' },
      }),
    })
    const logs = makeLogger()
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: logs.logger,
      runStore: store,
    })

    await runner.tick() // attempt 1 fails
    expect(api.runCalls).toHaveLength(1)
    let runtime = store.loadAutomationRuntimeFull('auto-fail')
    expect(runtime?.retryAttempt).toBe(1)
    expect(runtime?.failurePaused).toBe(false)
    const expectedDue = [initialNow + 120_000, initialNow + 120_000 + 300_000]
    expect(runtime?.retryDueMs).toBe(expectedDue[0])
    expect(runtime?.pendingRetryDueMs).toBe(expectedDue[0])
    const firstRows = store.listAutomationRunsFull({ limit: 10 })
    expect(firstRows.filter(row => row.attemptNo === 1)).toHaveLength(1)
    expect(firstRows.find(row => row.attemptNo === 2)?.status).toBe('pending')
    expect(firstRows.find(row => row.attemptNo === 1)).toMatchObject({
      status: 'dispatch_failed',
      httpStatus: 503,
      errorCode: 'server_error',
      attemptNo: 1,
      retryableStartFailure: true,
      idempotencyKey: `auto:auto-fail:${initialNow}:a1`,
    })

    // Before retryDue: no POST.
    nowMs = expectedDue[0] - 1
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)

    // Attempt 2 at retryDue; fails -> next due += 5m from this launch.
    nowMs = expectedDue[0]
    await runner.tick()
    expect(api.runCalls).toHaveLength(2)
    expect(api.runCalls[1].body.attempt_no).toBe(2)
    expect(api.runCalls[1].body.idempotency_key).toBe(`auto:auto-fail:${initialNow}:a2`)
    runtime = store.loadAutomationRuntimeFull('auto-fail')
    expect(runtime?.retryAttempt).toBe(2)
    expect(runtime?.retryDueMs).toBe(nowMs + 300_000)

    // Attempt 3 -> +15m
    nowMs = runtime!.retryDueMs!
    await runner.tick()
    expect(api.runCalls).toHaveLength(3)
    runtime = store.loadAutomationRuntimeFull('auto-fail')
    expect(runtime?.retryAttempt).toBe(3)
    expect(runtime?.retryDueMs).toBe(nowMs + 900_000)

    // Attempt 4 -> +30m
    nowMs = runtime!.retryDueMs!
    await runner.tick()
    expect(api.runCalls).toHaveLength(4)
    runtime = store.loadAutomationRuntimeFull('auto-fail')
    expect(runtime?.retryAttempt).toBe(4)
    expect(runtime?.retryDueMs).toBe(nowMs + 1_800_000)

    // Attempt 5 fails -> exhausted terminal, anchor advances, no attempt 6.
    nowMs = runtime!.retryDueMs!
    await runner.tick()
    expect(api.runCalls).toHaveLength(5)
    expect(api.runCalls[4].body.attempt_no).toBe(5)
    expect(api.runCalls[4].body.idempotency_key).toBe(`auto:auto-fail:${initialNow}:a5`)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(5)
    const last = rows.find(row => row.attemptNo === 5)
    expect(last).toMatchObject({
      status: 'dispatch_failed',
      retryableStartFailure: true,
      attemptNo: 5,
    })
    expect(last?.errorParams).toMatchObject({ retryExhausted: true, attempts: 5 })
    runtime = store.loadAutomationRuntimeFull('auto-fail')
    expect(runtime?.failurePaused).toBe(false)
    expect(runtime?.pendingRunId).toBeNull()
    expect(runtime?.retryAttempt).toBe(0)
    expect(logs.lines.error.join('\n')).toContain('automation retry exhausted attempts=5')

    // Later tick: occurrence already settled; no POST.
    nowMs += 1_000
    await runner.tick()
    expect(api.runCalls).toHaveLength(5)
    expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(5)
  })

  it('D6: 4xx is non-retryable -> dispatch_failed retryable=false, no retry pending, anchor advances', async () => {
    const nowMs = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [hourlyAutomation('auto-401', { created_at: localIso(2026, 12, 19, 8, 0) })] },
      onRun: () => ({ ok: false, status: 401, error: { code: 'unauthorized', message: 'bad token' } }),
    })
    const logs = makeLogger()
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: logs.logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      status: 'dispatch_failed',
      httpStatus: 401,
      errorCode: 'unauthorized',
      retryableStartFailure: false,
      skipReason: 'nonRetryableStartFailure',
    })
    const runtime = store.loadAutomationRuntimeFull('auto-401')
    expect(runtime?.pendingRunId).toBeNull()
    expect(runtime?.failurePaused).toBe(false)
    expect(runtime?.failureCount).toBe(0)
    expect(logs.lines.warn.join('\n')).toContain('non-retryable trigger failure')
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(1)
  })

  it('D9: timed-out run -> dispatch_failed run_timeout, retry pending created, slot released', async () => {
    const nowMs = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [hourlyAutomation('auto-timeout')] },
      onRun: () => new Promise<CatsAutomationApiResponse>(() => {}),
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      runTimeoutMs: 25,
      maxConcurrency: 1,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(runner.inFlightCount).toBe(0)
    const rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(2)
    const failed = rows.find(row => row.attemptNo === 1)
    expect(failed).toMatchObject({
      status: 'dispatch_failed',
      httpStatus: null,
      errorCode: 'run_timeout',
      retryableStartFailure: true,
    })
    expect(failed?.errorMessage).toContain('timed out')
    expect(rows.find(row => row.attemptNo === 2)?.status).toBe('pending')
    const runtime = store.loadAutomationRuntimeFull('auto-timeout')
    expect(runtime?.pendingRetryDueMs).toBe(nowMs + RETRY_LADDER_MS[0])
  })
})

describe('P0B Phase 3 parity: double tick, pause/disable/once (E1/G)', () => {
  it('E1: concurrent double tick creates only one pending row and one POST', async () => {
    const nowMs = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    let release: (() => void) | null = null
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-double')] },
      onRun: async () => {
        await gate
        return { ok: true, status: 200 }
      },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    const first = runner.tick()
    const second = runner.tick()
    await Promise.resolve()
    await Promise.resolve()
    release?.()
    await Promise.all([first, second])
    expect(api.runCalls).toHaveLength(1)
    expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(1)
  })

  it('G1/G2: disabled automation creates no row; disabling while pending strands it automationDisabled', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    {
      const { store } = makeStore()
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [dailyAutomation('auto-off', { enabled: false })] },
      })
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 0,
        now: () => due,
        logger: makeLogger().logger,
        runStore: store,
      })
      await runner.tick()
      expect(api.runCalls).toHaveLength(0)
      expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(0)
    }
    {
      const { store } = makeStore()
      let nowMs = due
      const automation = dailyAutomation('auto-toggle')
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [automation] },
      })
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 60_000,
        rng: () => 0.5,
        now: () => nowMs,
        logger: makeLogger().logger,
        runStore: store,
      })
      await runner.tick() // creates pending waiting 30s spread
      expect(api.runCalls).toHaveLength(0)
      const pendingRow = store.listPendingAutomationRuns(nowMs).find(row => row.automationId === 'auto-toggle')
      expect(pendingRow?.status).toBe('pending')
      api.requests.length = 0
      // Definition now disabled.
      automation.enabled = false
      nowMs = due + 10_000
      await runner.tick()
      expect(api.runCalls).toHaveLength(0)
      const row = store.getAutomationRunFull(pendingRow!.runId)
      expect(row).toMatchObject({
        status: 'dispatch_failed',
        skipReason: AUTOMATION_SKIP_REASONS.automationDisabled,
      })
    }
  })

  it('G5/G7/G8: once fires at by within grace; beyond grace is skipped_missed; settled never refires', async () => {
    const created = localMs(2026, 12, 18, 8, 0)
    const by = localMs(2026, 12, 19, 9, 0)
    {
      const { store } = makeStore()
      let nowMs = by - 60_000
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [onceAutomation('auto-once', by, { created_at: new Date(created).toISOString() })] },
      })
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 0,
        now: () => nowMs,
        logger: makeLogger().logger,
        runStore: store,
      })
      await runner.tick()
      expect(api.runCalls).toHaveLength(0)
      expect(runner.getState('auto-once')?.nextRunAtMs).toBe(by)
      nowMs = by
      await runner.tick()
      expect(api.runCalls).toHaveLength(1)
      expect(store.loadAutomationRuntimeFull('auto-once')?.onceSettledMs).toBe(by)
      nowMs = by + 60_000
      await runner.tick()
      expect(api.runCalls).toHaveLength(1)
      expect(store.listAutomationRunsFull({ limit: 10 })).toHaveLength(1)
    }
    {
      const { store } = makeStore()
      const nowMs = by + 720 * 60_000 + 120_000 + 1
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [onceAutomation('auto-once-missed', by, { created_at: new Date(created).toISOString() })] },
      })
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 0,
        now: () => nowMs,
        logger: makeLogger().logger,
        runStore: store,
      })
      await runner.tick()
      expect(api.runCalls).toHaveLength(0)
      const rows = store.listAutomationRunsFull({ limit: 10 })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ status: 'skipped_missed', skipReason: AUTOMATION_SKIP_REASONS.missedGraceWindow })
      expect(store.loadAutomationRuntimeFull('auto-once-missed')?.onceSettledMs).toBe(by)
    }
  })
})

describe('P0B Phase 3 parity: repeatSkip folding (F)', () => {
  it('F1/F4/F5: consecutive missed occurrences fold into one skipped ledger row, restart continues fold, success closes it', async () => {
    const day1 = localMs(2026, 12, 19, 9, 0)
    const day2 = localMs(2026, 12, 20, 9, 0)
    const day3 = localMs(2026, 12, 21, 9, 0)
    const day4 = localMs(2026, 12, 22, 9, 0)
    const { store } = makeStore()
    let nowMs = day1 + 13 * 3_600_000 // 22:00 -> missed grace
    let runOk = false
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-fold')] },
      onRun: () => (runOk ? { ok: true, status: 200 } : { ok: false, status: 500 }),
    })
    let runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    let rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      status: 'skipped_missed',
      skipReason: AUTOMATION_SKIP_REASONS.missedGraceWindow,
    })
    expect(rows[0].errorParams).toMatchObject({ occurrenceCount: 1 })
    const foldId1 = store.loadAutomationRuntimeFull('auto-fold')?.repeatSkipFoldId
    expect(foldId1).toBeTruthy()

    // Restart with a fresh runner: day2 missed occurrence continues the same fold.
    nowMs = day2 + 13 * 3_600_000
    runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(1) // still one folded ledger row
    expect(rows[0].errorParams).toMatchObject({ occurrenceCount: 2 })
    expect(store.loadAutomationRuntimeFull('auto-fold')?.repeatSkipFoldId).toBe(foldId1)

    // Day3 within grace -> actual run succeeds, fold closes (runtime repeat fields cleared).
    runOk = true
    nowMs = day3
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(2)
    expect(rows.find(row => row.status === 'completed')).toBeTruthy()
    expect(store.loadAutomationRuntimeFull('auto-fold')?.repeatSkipReason).toBeNull()

    // Day4 missed again -> opens a new fold (new ledger row).
    nowMs = day4 + 13 * 3_600_000
    await runner.tick()
    rows = store.listAutomationRunsFull({ limit: 10 })
    expect(rows).toHaveLength(3)
    expect(store.loadAutomationRuntimeFull('auto-fold')?.repeatSkipFoldId).not.toBe(foldId1)
  })

  it('F3: skip reason change seals the old fold and opens a new one', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const automation = dailyAutomation('auto-reason', {
      created_at: localIso(2026, 12, 18, 8, 0),
      last_run_at: localIso(2026, 12, 19, 8, 0),
    })
    let nowMs = due - 30 * 60_000
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [automation] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    // Warm-up tick: marks startup recovery complete while no occurrence is due.
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    // Simulate another in-flight dispatch for the same automation (different occurrence)
    // so our due pending is skipped as earlierRunQueued.
    const otherRun = store.createPendingAutomationRun({
      automationId: 'auto-reason',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: due - 60_000,
      attemptNo: 1,
      createdAtMs: due - 60_000,
      idempotencyKey: 'other-in-flight',
    })
    expect(store.transitionPendingToDispatching(otherRun.runId, due - 3_600_000, due - 3_600_000)).toBe(true)

    nowMs = due
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    const queuedSkipRow = store
      .listAutomationRunsFull({ limit: 20 })
      .find(row => row.status === 'skipped_unavailable' && row.skipReason === AUTOMATION_SKIP_REASONS.earlierRunQueued)
    expect(queuedSkipRow).toBeTruthy()
    const fold1 = store.loadAutomationRuntimeFull('auto-reason')?.repeatSkipFoldId
    expect(fold1).toBeTruthy()

    // Finish the blocking run, then jump beyond grace for a missed occurrence:
    // reason changes earlierRunQueued -> missedGraceWindow -> new fold.
    store.finishAutomationRun(otherRun.runId, { status: 'completed', finishedAtMs: due + 1_000, durationMs: 1_000 })
    nowMs = due + 2 * 86_400_000 + 14 * 3_600_000
    await runner.tick()
    const runtime = store.loadAutomationRuntimeFull('auto-reason')
    expect(runtime?.repeatSkipReason).toBe(AUTOMATION_SKIP_REASONS.missedGraceWindow)
    expect(runtime?.repeatSkipFoldId).not.toBe(fold1)
  })
})

describe('P0B Phase 3 parity: wake gate / held spread (H)', () => {
  it('H1/H3: jitter computed once per new pending, persisted, and launch waits until scheduled+held', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    let rngCalls = 0
    let nowMs = due
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-held')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 30_000,
      rng: () => {
        rngCalls += 1
        return 0.5
      },
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(rngCalls).toBe(1)
    expect(api.runCalls).toHaveLength(0)
    expect(runner.getState('auto-held')).toMatchObject({
      pendingOccurrenceMs: due,
      pendingJitterMs: 15_000,
    })
    const runtime = store.loadAutomationRuntimeFull('auto-held')
    expect(runtime?.pendingHeldSpreadMs).toBe(15_000)
    expect(runtime?.pendingScheduledForMs).toBe(due)

    nowMs = due + 14_999
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(rngCalls).toBe(1)

    nowMs = due + 15_000
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(rngCalls).toBe(1)
    expect(runner.getState('auto-held')?.pendingJitterMs).toBeNull()
  })

  it('H2: another enabled unsettled automation adds wake gate hold, capped at maxHeldSpreadMs, then launches', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    let nowMs = due - 10 * 60_000
    const api = makeApi({
      cats: [
        { cat_id: 'cat-alpha', state: 'active' },
        { cat_id: 'cat-other', state: 'active' },
      ],
      automationsByCat: {
        'cat-alpha': [dailyAutomation('auto-wake')],
        'cat-other': [
          hourlyAutomation('auto-other', {
            created_at: localIso(2026, 12, 18, 8, 0),
            last_run_at: localIso(2026, 12, 18, 8, 0),
          }),
        ],
      },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      wakeGateBaseMs: 5_000,
      wakeGateStepMs: 5_000,
      maxWakeGateMs: 8_000,
      maxHeldSpreadMs: 8_000,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    // Warm-up tick completes startup recovery before seeding the other active dispatch.
    await runner.tick()
    // Other enabled automation still dispatching (different occurrence, not yet past grace).
    const otherPending = store.createPendingAutomationRun({
      automationId: 'auto-other',
      catId: 'cat-other',
      triggerKind: 'schedule',
      scheduledForMs: due - 60_000,
      attemptNo: 1,
      createdAtMs: due - 60_000,
    })
    store.transitionPendingToDispatching(otherPending.runId, due - 60_000, due - 60_000)
    nowMs = due
    await runner.tick()
    const state = runner.getState('auto-wake')
    expect(state?.pendingJitterMs).toBe(8_000)
    expect(api.runCalls.filter(call => call.automationId === 'auto-wake')).toHaveLength(0)

    nowMs = due + 7_999
    await runner.tick()
    expect(api.runCalls.filter(call => call.automationId === 'auto-wake')).toHaveLength(0)

    nowMs = due + 8_000
    await runner.tick()
    expect(api.runCalls.filter(call => call.automationId === 'auto-wake')).toHaveLength(1)
  })

  it('H5: surfaceSettling applies wake gate hold once on startup tick, not to later occurrences', async () => {
    const day1 = localMs(2026, 12, 19, 9, 0)
    const day2 = localMs(2026, 12, 20, 9, 0)
    const { store } = makeStore()
    let nowMs = day1
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-settling')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      surfaceSettling: true,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(runner.getState('auto-settling')?.pendingJitterMs).toBe(5_000)

    nowMs = day1 + 5_000
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)

    nowMs = day2
    await runner.tick()
    expect(api.runCalls).toHaveLength(2)
    expect(runner.getState('auto-settling')?.pendingJitterMs).toBeNull()
  })
})

describe('P0B Phase 3 parity: overlap guard (E6)', () => {
  it('overlap with another active dispatch skips pending as skipped_unavailable earlierRunQueued and advances anchor', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    let nowMs = due - 10 * 60_000
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-overlap')] },
      onRun: () => ({ ok: true, status: 200 }),
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick() // warm-up tick completes startup recovery
    const other = store.createPendingAutomationRun({
      automationId: 'auto-overlap',
      catId: 'cat-alpha',
      triggerKind: 'schedule',
      scheduledForMs: due - 3_600_000,
      attemptNo: 1,
      createdAtMs: due - 3_600_000,
    })
    store.transitionPendingToDispatching(other.runId, due - 3_600_000, due - 3_600_000)
    nowMs = due
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    const rows = store.listAutomationRunsFull({ limit: 20 })
    const skipRow = rows.find(
      row => row.status === 'skipped_unavailable' && row.errorCode === AUTOMATION_SKIP_REASONS.earlierRunQueued
    )
    expect(skipRow).toMatchObject({
      skipReason: AUTOMATION_SKIP_REASONS.earlierRunQueued,
      errorCode: AUTOMATION_SKIP_REASONS.earlierRunQueued,
      scheduledForMs: due,
      retryableStartFailure: false,
    })
    expect(skipRow?.errorParams).toMatchObject({ earlierRunId: other.runId })
    expect(store.loadAutomationRuntimeFull('auto-overlap')?.lastOccurrenceMs).toBe(due)
    // Next tick at same time: anchor advanced -> no new pending/POST.
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
  })
})

describe('P0B Phase 3 parity: schedule fingerprint changes (G9/G10)', () => {
  it('G10: schedule/grace change strands the old pending as scheduleChanged and resets retry/once state', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    let nowMs = due
    const automation = dailyAutomation('auto-fp')
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [automation] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 60_000,
      rng: () => 0.5,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick() // creates pending waiting 30s
    expect(api.runCalls).toHaveLength(0)
    const pending = store.listPendingAutomationRuns(nowMs).find(row => row.automationId === 'auto-fp')
    expect(pending?.status).toBe('pending')
    const fp1 = store.loadAutomationRuntimeFull('auto-fp')?.scheduleFingerprint
    expect(fp1).toBeTruthy()

    // Change the schedule time: fingerprint changes -> pending stranded.
    automation.schedule_expr = '10:00'
    nowMs = due + 10_000
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    const row = store.getAutomationRunFull(pending!.runId)
    expect(row).toMatchObject({
      status: 'dispatch_failed',
      skipReason: AUTOMATION_SKIP_REASONS.scheduleChanged,
      retryableStartFailure: false,
    })
    const fp2 = store.loadAutomationRuntimeFull('auto-fp')?.scheduleFingerprint
    expect(fp2).not.toBe(fp1)
  })

  it('G9: once_by change clears once_settled_ms and fires the new occurrence once', async () => {
    const created = localMs(2026, 12, 18, 8, 0)
    const by1 = localMs(2026, 12, 19, 9, 0)
    const by2 = localMs(2026, 12, 20, 9, 0)
    const { store } = makeStore()
    let nowMs = by1
    const automation = onceAutomation('auto-once-fp', by1, {
      created_at: new Date(created).toISOString(),
    })
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [automation] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(store.loadAutomationRuntimeFull('auto-once-fp')?.onceSettledMs).toBe(by1)

    automation.once_by_ms = by2
    nowMs = by2 - 60_000
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(store.loadAutomationRuntimeFull('auto-once-fp')?.onceSettledMs).toBeNull()
    expect(runner.getState('auto-once-fp')?.nextRunAtMs).toBe(by2)

    nowMs = by2
    await runner.tick()
    expect(api.runCalls).toHaveLength(2)
    expect(store.loadAutomationRuntimeFull('auto-once-fp')?.onceSettledMs).toBe(by2)
  })
})

describe('P0B Phase 3 parity: static wiring guards (J4/J10)', () => {
  it('J4: CatsAutomationRunner source has no new Date.now() calls beyond the constructor clock default', async () => {
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(
      join(process.cwd(), 'src/main/cats/CatsAutomationRunner.ts'),
      'utf8'
    )
    const calls = source.match(/Date\.now\s*\(/g) ?? []
    expect(calls).toHaveLength(0) // constructor stores bare Date.now reference, never calls it
    expect(source).not.toContain('nextFailureLifecycle')
    expect(source).not.toContain('scheduleLifecycle')
  })

  it('J10: run request body carries idempotency_key, trigger_kind, scheduled_for_ms and attempt_no', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const { store } = makeStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-body')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(api.runCalls[0].body).toMatchObject({
      idempotency_key: `auto:auto-body:${due}:a1`,
      client_message_id: `auto:auto-body:${due}:a1`,
      trigger_kind: 'schedule',
      scheduled_for_ms: due,
      attempt_no: 1,
    })
  })
})
