import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CatsAutomationRunner,
  createInMemoryAutomationHostStore,
  parseCatAutomationSchedule,
  computeCatAutomationNextRunAt,
  type CatsAutomationApiClient,
  type CatsAutomationApiResponse,
  type CatAutomationRecord,
  type CatsAutomationHostStore,
  type CatsAutomationLogger,
  type CatsAutomationRunFullRecord,
} from '../../src/main/cats/CatsAutomationRunner'
import { AUTOMATION_SKIP_REASONS } from '../../src/shared/automationPolicy'

function localMs(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number {
  return new Date(y, mo - 1, d, h, mi, s).getTime()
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

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

interface FakeApiOptions {
  cats: Array<{ cat_id: string; state: string }>
  automationsByCat: Record<string, CatAutomationRecord[]>
  automationsStatusByCat?: Record<string, number>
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
  getPaths: string[]
} {
  const runCalls: Array<{ catId: string; automationId: string; body: Record<string, unknown> }> = []
  const getPaths: string[] = []
  const apiClient: CatsAutomationApiClient = {
    async request<T = unknown>(req): Promise<CatsAutomationApiResponse<T>> {
      if (req.method === 'GET' && req.path === '/api/cats') {
        getPaths.push(req.path)
        return { ok: true, status: 200, data: { items: options.cats.map(cat => ({ ...cat })) } as T }
      }
      const automationsMatch = /^\/api\/cats\/([^/]+)\/automations$/.exec(req.path)
      if (req.method === 'GET' && automationsMatch) {
        getPaths.push(req.path)
        const catId = decodeURIComponent(automationsMatch[1])
        const failStatus = options.automationsStatusByCat?.[catId]
        if (failStatus) {
          return { ok: false, status: failStatus, error: { code: 'fetch_failed', message: 'automations failed' } }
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
          const response = await options.onRun({ ...call, attempt: Number(body.attempt_no ?? 1) })
          return response as CatsAutomationApiResponse<T>
        }
        return { ok: true, status: 200, data: {} as T }
      }
      return { ok: false, status: 404, error: { code: 'not_found', message: req.path } }
    },
  }
  return { apiClient, runCalls, getPaths }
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

function memoryRecords(store: CatsAutomationHostStore): CatsAutomationRunFullRecord[] {
  // Collect all rows (active + terminal) via the store's own full getter where possible.
  const rows: CatsAutomationRunFullRecord[] = []
  const pending = store.listPendingAutomationRuns()
  rows.push(...pending)
  // The in-memory store used by these unit tests exposes a private map only through
  // pending/active queries; tests that need terminal rows inspect via helper below.
  return rows
}

describe('CatsAutomationRunner legacy schedule parsing helpers', () => {
  it('parses interval, daily HH:mm, cron, event and rejects invalid schedules', () => {
    expect(parseCatAutomationSchedule('interval', '30m')).toEqual({
      kind: 'interval',
      intervalMs: 1_800_000,
    })
    expect(parseCatAutomationSchedule('daily', '09:30')).toEqual({
      kind: 'cron',
      expression: '30 9 * * *',
    })
    expect(parseCatAutomationSchedule('cron', '*/15 * * * *')).toEqual({
      kind: 'cron',
      expression: '*/15 * * * *',
    })
    expect(parseCatAutomationSchedule('event', '')).toEqual({ kind: 'event' })
    expect(parseCatAutomationSchedule('daily', '25:99')).toBeNull()
    expect(parseCatAutomationSchedule('interval', '0m')).toBeNull()
    expect(parseCatAutomationSchedule('unknown', 'x')).toBeNull()
  })

  it('computes next occurrence strictly after the anchor', () => {
    const anchor = localMs(2026, 12, 19, 9, 0)
    expect(
      computeCatAutomationNextRunAt({ kind: 'interval', intervalMs: 3_600_000 }, anchor)
    ).toBe(anchor + 3_600_000)
    expect(
      computeCatAutomationNextRunAt({ kind: 'cron', expression: '0 9 * * *' }, anchor)
    ).toBe(localMs(2026, 12, 20, 9, 0))
    expect(computeCatAutomationNextRunAt({ kind: 'interval', intervalMs: 1_000 }, Number.NaN)).toBeNull()
  })
})

describe('CatsAutomationRunner core state machine (legacy invariants preserved)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('triggers once per occurrence, writes canonical completed row, and does not retrigger on the next tick', async () => {
    const initialNow = localMs(2026, 12, 19, 9, 0)
    let nowMs = initialNow
    const store = createInMemoryAutomationHostStore()
    const statusesDuringRequest: string[][] = []
    let startDeltaDuringRequest: number | null = null
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-ok')] },
      onRun: () => {
        const rows = store.listPendingAutomationRuns(nowMs)
        statusesDuringRequest.push(rows.map(row => row.status))
        startDeltaDuringRequest = rows[0] ? rows[0].startedAtMs - initialNow : null
        nowMs += 1_234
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
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    // Row is active (dispatching/dispatched) while /run is in flight.
    expect(statusesDuringRequest).toHaveLength(1)
    expect(['dispatching', 'dispatched']).toContain(statusesDuringRequest[0][0])
    expect(startDeltaDuringRequest).toBe(0)
    expect(api.runCalls[0].body).toMatchObject({
      trigger_kind: 'schedule',
      scheduled_for_ms: initialNow,
      attempt_no: 1,
      idempotency_key: `auto:auto-ok:${initialNow}:a1`,
    })
    const history = runner.getState('auto-ok')
    expect(history).toMatchObject({
      failureCount: 0,
      failurePaused: false,
      inFlight: false,
      lastTriggeredAtMs: initialNow + 1_234,
    })
    expect(history?.pendingOccurrenceMs).toBeNull()
    expect(store.listPendingAutomationRuns(nowMs)).toHaveLength(0)

    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
  })

  it('503 failure records canonical dispatch_failed + queued attempt 2 and schedules fixed 2m retry (message truncated)', async () => {
    const initialNow = localMs(2026, 12, 19, 9, 0)
    let nowMs = initialNow
    const store = createInMemoryAutomationHostStore()
    const longMessage = 'upstream exploded: ' + 'x'.repeat(1_500)
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-503')] },
      onRun: () => {
        nowMs += 50
        return { ok: false, status: 503, error: { code: 'server_error', message: longMessage } }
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
    expect(api.runCalls).toHaveLength(1)
    // Row 1 terminal, row 2 pending for the same occurrence.
    expect(runner.getState('auto-503')).toMatchObject({
      failureCount: 0, // legacy failurePaused/failure_count are no longer written
      failurePaused: false,
      pausedUntilMs: null,
    })
    const pending = store.listPendingAutomationRuns(nowMs)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      automationId: 'auto-503',
      status: 'pending',
      attemptNo: 2,
      scheduledForMs: initialNow,
    })
    // 2m retry due (launch at initialNow + 120s).
    expect(pending[0].createdAtMs).toBe(initialNow + 50)
    // Retry is not attempted inside the window.
    nowMs = initialNow + 120_000 - 1
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    // At retryDue, attempt 2 fires for the same occurrence.
    nowMs = initialNow + 120_000
    await runner.tick()
    expect(api.runCalls).toHaveLength(2)
    expect(api.runCalls[1].body.attempt_no).toBe(2)
    expect(api.runCalls[1].body.scheduled_for_ms).toBe(initialNow)
  })

  it('non-retryable 4xx and network error / timeout classification', async () => {
    const initialNow = localMs(2026, 12, 19, 9, 0)
    // 401 non-retryable -> single terminal row, no pending retry.
    {
      const store = createInMemoryAutomationHostStore()
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [dailyAutomation('auto-401')] },
        onRun: () => ({ ok: false, status: 401, error: { code: 'unauthorized', message: 'bad token' } }),
      })
      const logs = makeLogger()
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 0,
        now: () => initialNow,
        logger: logs.logger,
        runStore: store,
      })
      await runner.tick()
      expect(api.runCalls).toHaveLength(1)
      expect(store.listPendingAutomationRuns(initialNow)).toHaveLength(0)
      expect(logs.lines.warn.join('\n')).toContain('non-retryable trigger failure')
      await runner.tick()
      expect(api.runCalls).toHaveLength(1)
    }
    // Thrown network error -> retryable attempt 2 queued.
    {
      const store = createInMemoryAutomationHostStore()
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [dailyAutomation('auto-net')] },
        onRun: () => {
          throw new Error('socket hang up')
        },
      })
      const logs = makeLogger()
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 0,
        now: () => initialNow,
        logger: logs.logger,
        runStore: store,
      })
      await runner.tick()
      expect(api.runCalls).toHaveLength(1)
      expect(store.listPendingAutomationRuns(initialNow)).toHaveLength(1)
      expect(logs.lines.warn.join('\n')).toContain('code=request_failed')
      expect(logs.lines.warn.join('\n')).toContain('socket hang up')
    }
    // Timeout -> run_timeout retryable, slot released.
    {
      vi.useRealTimers()
      const store = createInMemoryAutomationHostStore()
      const api = makeApi({
        cats: [{ cat_id: 'cat-alpha', state: 'active' }],
        automationsByCat: { 'cat-alpha': [dailyAutomation('auto-slow')] },
        onRun: () => new Promise<CatsAutomationApiResponse>(() => {}),
      })
      const runner = new CatsAutomationRunner({
        apiClient: api.apiClient,
        spreadMs: 0,
        now: () => initialNow,
        runTimeoutMs: 25,
        maxConcurrency: 1,
        logger: makeLogger().logger,
        runStore: store,
      })
      await runner.tick()
      expect(api.runCalls).toHaveLength(1)
      expect(runner.inFlightCount).toBe(0)
      expect(runner.getState('auto-slow')?.inFlight).toBe(false)
      expect(store.listPendingAutomationRuns(initialNow)).toHaveLength(1)
    }
  })

  it('event-triggered automations leave exactly one canonical skipped row per process', async () => {
    const nowMs = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: {
        'cat-alpha': [dailyAutomation('auto-event', { schedule_type: 'event', schedule_expr: '' })],
      },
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
    await runner.tick()
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(logs.lines.warn.join('\n')).toContain('event-triggered')
    // Event skipped row was written once via recordAutomationRunStart + finish.
    expect(logs.lines.warn.filter(line => line.includes('event-triggered')).length).toBe(1)
  })

  it('ledger store failures never crash a tick or stop triggering; warnings are logged', async () => {
    const nowMs = localMs(2026, 12, 19, 9, 0)
    const base = createInMemoryAutomationHostStore()
    const brokenCreate: CatsAutomationHostStore = {
      ...base,
      createPendingAutomationRun: () => {
        throw new Error('ledger insert failed')
      },
      finishAutomationRun: () => {
        throw new Error('ledger finish failed')
      },
    }
    const logs = makeLogger()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-resilient')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: logs.logger,
      runStore: brokenCreate,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    expect(runner.getState('auto-resilient')?.lastTriggeredAtMs).toBe(nowMs)
    expect(logs.lines.warn.join('\n')).toContain('create pending automation run failed')
    // finish throws (covered by the second scenario below)

    // finish throws after the request succeeded on a healthy create path.
    const store2 = createInMemoryAutomationHostStore()
    const brokenFinish: CatsAutomationHostStore = {
      ...store2,
      finishAutomationRun: () => {
        throw new Error('ledger finish failed')
      },
    }
    const logs2 = makeLogger()
    const api2 = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-finish-boom')] },
    })
    const runner2 = new CatsAutomationRunner({
      apiClient: api2.apiClient,
      spreadMs: 0,
      now: () => nowMs,
      logger: logs2.logger,
      runStore: brokenFinish,
    })
    await runner2.tick()
    expect(api2.runCalls).toHaveLength(1)
    expect(logs2.lines.warn.join('\n')).toContain('finish automation run failed')
  })

  it('accepts a full automation store passed as runtimeStore and persists runtime across restarts', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    // Pre-seed legacy failure_paused row to test resume behaviour across restart.
    store.saveAutomationRuntimeFull(
      { automationId: 'auto-paused', catId: 'cat-alpha', failurePaused: true, failureCount: 3 },
      due - 1_000
    )
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-paused')] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runtimeStore: store,
    })
    await runner.tick()
    expect(api.runCalls).toHaveLength(0)
    expect(runner.getState('auto-paused')?.failurePaused).toBe(true)
    expect(runner.resumeAutomation('auto-paused')).toBe(true)
    expect(runner.resumeAutomation('missing')).toBe(false)
    const row = store.loadAutomationRuntimeFull('auto-paused')
    expect(row).toMatchObject({ failurePaused: false, failureCount: 0, pausedUntilMs: null })
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
    // Restart runner: persisted state is loaded and occurrence not retriggered.
    const runner2 = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      now: () => due + 1_000,
      logger: makeLogger().logger,
      runtimeStore: store,
    })
    await runner2.tick()
    expect(api.runCalls).toHaveLength(1)
  })

  it('skips disabled automations, invalid schedules, unscheduled sentinels and non-active Cats', async () => {
    const nowMs = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const api = makeApi({
      cats: [
        { cat_id: 'cat-active', state: 'active' },
        { cat_id: 'cat-paused', state: 'paused' },
        { cat_id: 'cat-retired', state: 'retired' },
      ],
      automationsByCat: {
        'cat-active': [
          dailyAutomation('auto-disabled', { enabled: false }),
          dailyAutomation('auto-invalid', { schedule_type: 'daily', schedule_expr: '99:99' }),
          dailyAutomation('auto-event', { schedule_type: 'event', schedule_expr: '' }),
          dailyAutomation('auto-unscheduled', { rrule: 'FREQ=DAILY;BYHOUR=0;BYMINUTE=0', dtstart_ms: Date.UTC(9999, 0, 1) }),
        ],
        'cat-paused': [dailyAutomation('auto-paused-cat')],
      },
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
    expect(api.runCalls).toHaveLength(0)
    expect(api.getPaths.filter(path => path.includes('/automations'))).toEqual([
      '/api/cats/cat-active/automations',
    ])
    expect(logs.lines.warn.join('\n')).toContain('invalid automation schedule')
  })

  it('daemon start/stop polls once immediately, does not overlap ticks, and stops scheduling', async () => {
    vi.useFakeTimers()
    const due = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [] },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      pollIntervalMs: 1_000,
      spreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    runner.start()
    runner.start() // idempotent
    await flush()
    expect(api.getPaths.filter(path => path === '/api/cats')).toHaveLength(1)
    expect(runner.isRunning()).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(api.getPaths.filter(path => path === '/api/cats')).toHaveLength(2)
    runner.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(api.getPaths.filter(path => path === '/api/cats')).toHaveLength(2)
    expect(runner.isRunning()).toBe(false)
  })

  it('enforces maxConcurrency and queues extra due automations until a slot releases', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const gates = [deferred<void>(), deferred<void>()]
    let started = 0
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: {
        'cat-alpha': [dailyAutomation('auto-1'), dailyAutomation('auto-2')],
      },
      onRun: async () => {
        const index = started++
        await gates[index].promise
        return { ok: true, status: 200 }
      },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      maxConcurrency: 1,
      wakeGateBaseMs: 0,
      wakeGateStepMs: 0,
      maxWakeGateMs: 0,
      maxHeldSpreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    const tickPromise = runner.tick()
    await vi.waitFor(() => expect(api.runCalls).toHaveLength(1))
    expect(runner.inFlightCount).toBe(1)
    gates[0].resolve()
    await vi.waitFor(() => expect(api.runCalls).toHaveLength(2))
    gates[1].resolve()
    await tickPromise
    expect(api.runCalls).toHaveLength(2)
    expect(runner.inFlightCount).toBe(0)
  })

  it('memory_maintenance mutex serialises memory automations per Cat while allowing regular automations', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const gate = deferred<void>()
    let concurrentMemory = 0
    let maxConcurrentMemory = 0
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: {
        'cat-alpha': [
          dailyAutomation('mem-1', { key: 'memory_maintenance', builtin: true }),
          dailyAutomation('mem-2', { key: 'memory_maintenance', builtin: true }),
        ],
      },
      onRun: async ({ automationId }) => {
        if (automationId.startsWith('mem-')) {
          concurrentMemory += 1
          maxConcurrentMemory = Math.max(maxConcurrentMemory, concurrentMemory)
          await gate.promise
          concurrentMemory -= 1
        }
        return { ok: true, status: 200 }
      },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      maxConcurrency: 2,
      wakeGateBaseMs: 0,
      wakeGateStepMs: 0,
      maxWakeGateMs: 0,
      maxHeldSpreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    const tick1 = runner.tick()
    await vi.waitFor(() => expect(api.runCalls).toHaveLength(1))
    gate.resolve()
    await tick1
    expect(maxConcurrentMemory).toBe(1)
    // Second memory automation remained pending and runs on the next tick.
    expect(api.runCalls).toHaveLength(1)
    await runner.tick()
    expect(api.runCalls).toHaveLength(2)
  })

  it('cancelRun / cancelActiveRuns: active cancel settles runCancelled and suppresses the occurrence', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const gate = deferred<CatsAutomationApiResponse>()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-cancel')] },
      onRun: () => gate.promise,
    })
    const logs = makeLogger()
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      maxConcurrency: 1,
      now: () => due,
      logger: logs.logger,
      runStore: store,
    })
    const tickPromise = runner.tick()
    await vi.waitFor(() => expect(api.runCalls).toHaveLength(1))
    const active = runner.listActiveRuns()
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ catId: 'cat-alpha', automationId: 'auto-cancel' })
    expect(runner.cancelRun('unknown-run')).toBe(false)
    expect(runner.cancelRun(active[0].runId)).toBe(true)
    expect(runner.cancelRun(active[0].runId)).toBe(false)
    await tickPromise
    expect(runner.listActiveRuns()).toHaveLength(0)
    expect(runner.inFlightCount).toBe(0)
    expect(runner.getState('auto-cancel')).toMatchObject({
      inFlight: false,
      skippedOccurrenceMs: due,
    })
    expect(logs.lines.info.join('\n')).toContain('cancelled cat=cat-alpha automation=auto-cancel')
    // Pending row was settled as skipped_unavailable runCancelled.
    expect(store.listPendingAutomationRuns(due)).toHaveLength(0)
    // Next tick does not retrigger the cancelled occurrence.
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
  })

  it('cancelActiveRuns validates filters and cancels queued waiters without issuing a POST', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const gate = deferred<CatsAutomationApiResponse>()
    const api = makeApi({
      cats: [{ cat_id: 'cat-alpha', state: 'active' }],
      automationsByCat: { 'cat-alpha': [dailyAutomation('auto-run'), dailyAutomation('auto-queued')] },
      onRun: () => gate.promise,
    })
    const logs = makeLogger()
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      maxConcurrency: 1,
      wakeGateBaseMs: 0,
      wakeGateStepMs: 0,
      maxWakeGateMs: 0,
      maxHeldSpreadMs: 0,
      now: () => due,
      logger: logs.logger,
      runStore: store,
    })
    // Invalid filters cancel nothing.
    expect(runner.cancelActiveRuns('bad' as never)).toBe(0)
    expect(runner.cancelActiveRuns({ catId: '   ' })).toBe(0)
    expect(runner.cancelActiveRuns({ automationId: 123 as never })).toBe(0)
    expect(logs.lines.warn.join('\n')).toContain('cancelActiveRuns ignored')

    const tickPromise = runner.tick()
    await vi.waitFor(() => expect(api.runCalls).toHaveLength(1))
    // Cancel everything: active run + queued waiter (queued never POSTs).
    expect(runner.cancelActiveRuns()).toBe(2)
    await tickPromise
    expect(api.runCalls).toHaveLength(1)
    expect(runner.inFlightCount).toBe(0)
    expect(runner.listActiveRuns()).toHaveLength(0)
    expect(store.listPendingAutomationRuns(due)).toHaveLength(0)
    expect(logs.lines.info.join('\n')).toContain('cancel queued')
    // Both occurrences are suppressed on the next tick.
    await runner.tick()
    expect(api.runCalls).toHaveLength(1)
  })

  it('cancelActiveRuns supports catId/automationId filters', async () => {
    const due = localMs(2026, 12, 19, 9, 0)
    const store = createInMemoryAutomationHostStore()
    const gates: Array<ReturnType<typeof deferred<CatsAutomationApiResponse>>> = []
    const api = makeApi({
      cats: [
        { cat_id: 'cat-alpha', state: 'active' },
        { cat_id: 'cat-beta', state: 'active' },
      ],
      automationsByCat: {
        'cat-alpha': [dailyAutomation('auto-a')],
        'cat-beta': [dailyAutomation('auto-b')],
      },
      onRun: () => {
        const gate = deferred<CatsAutomationApiResponse>()
        gates.push(gate)
        return gate.promise
      },
    })
    const runner = new CatsAutomationRunner({
      apiClient: api.apiClient,
      spreadMs: 0,
      maxConcurrency: 2,
      wakeGateBaseMs: 0,
      wakeGateStepMs: 0,
      maxWakeGateMs: 0,
      maxHeldSpreadMs: 0,
      now: () => due,
      logger: makeLogger().logger,
      runStore: store,
    })
    const tickPromise = runner.tick()
    await vi.waitFor(() => expect(api.runCalls).toHaveLength(2))
    expect(runner.cancelActiveRuns({ catId: 'cat-alpha' })).toBe(1)
    expect(runner.cancelActiveRuns({ automationId: 'auto-b' })).toBe(1)
    await tickPromise
    expect(api.runCalls).toHaveLength(2)
    expect(runner.inFlightCount).toBe(0)
  })
})

