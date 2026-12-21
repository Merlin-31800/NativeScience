import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  automationRunStatusKey,
  automationRunStatusLabel,
  automationRunTriggerKey,
  automationRunTriggerLabel,
  CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX,
  CATS_AUTOMATION_RUN_HISTORY_LIMIT,
  CATS_AUTOMATION_RUN_MAX_LIMIT,
  filterAutomationRunsForCat,
  formatAutomationRunDuration,
  formatAutomationRunTime,
  normalizeAutomationRunRecords,
  normalizeAutomationRunRecordsCanonical,
  sortAutomationRunsNewestFirst,
  truncateAutomationRunError,
  type CatsAutomationRunRecord,
} from '../../src/shared/catsAutomation'
import { translateCatsText } from '../../src/renderer/src/i18n/cats'

function makeRun(overrides: Partial<CatsAutomationRunRecord> = {}): CatsAutomationRunRecord {
  return {
    runId: 'arun_1',
    automationId: 'auto-daily',
    catId: 'cat-1',
    triggerKind: 'schedule',
    occurrenceAtMs: 1_700_000_000_000,
    status: 'completed',
    httpStatus: 200,
    errorCode: null,
    errorMessage: null,
    startedAtMs: 1_700_000_000_000,
    finishedAtMs: 1_700_000_000_620,
    durationMs: 620,
    ...overrides,
  }
}

describe('D1: catsAutomation shared pure helpers', () => {
  it('exposes read-only limits aligned with the C3 store', () => {
    expect(CATS_AUTOMATION_RUN_MAX_LIMIT).toBe(100)
    expect(CATS_AUTOMATION_RUN_HISTORY_LIMIT).toBe(20)
    expect(CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX).toBe(160)
  })

  it('maps every run status to a stable i18n key and translates cleanly', () => {
    expect(automationRunStatusLabel('running')).toBe('Running')
    expect(automationRunStatusLabel('completed')).toBe('Completed')
    expect(automationRunStatusLabel('failed')).toBe('Failed')
    expect(automationRunStatusLabel('timeout')).toBe('Timeout')
    expect(automationRunStatusLabel('skipped')).toBe('Skipped')
    expect(automationRunStatusLabel('bogus')).toBe('Unknown')
    expect(translateCatsText('zh', automationRunStatusKey('running'))).toBe('运行中')
    expect(translateCatsText('zh', automationRunStatusKey('completed'))).toBe('已完成')
    expect(translateCatsText('zh', automationRunStatusKey('failed'))).toBe('失败')
    expect(translateCatsText('zh', automationRunStatusKey('timeout'))).toBe('超时')
    expect(translateCatsText('zh', automationRunStatusKey('skipped'))).toBe('已跳过')
    expect(translateCatsText('en', automationRunStatusKey('running'))).toBe('Running')
  })

  it('P0B Phase 3: canonical statuses map to stable keys and legacy aliases normalize defensively', () => {
    expect(automationRunStatusKey('pending')).toBe('Pending')
    expect(automationRunStatusKey('dispatching')).toBe('Dispatching')
    expect(automationRunStatusKey('dispatched')).toBe('Dispatched')
    expect(automationRunStatusKey('dispatch_failed')).toBe('DispatchFailed')
    expect(automationRunStatusKey('skipped_precheck')).toBe('SkippedPrecheck')
    expect(automationRunStatusKey('skipped_missed')).toBe('SkippedMissed')
    expect(automationRunStatusKey('skipped_unavailable')).toBe('SkippedUnavailable')
    expect(automationRunStatusKey('skipped_needs_interactive_auth')).toBe('SkippedNeedsInteractiveAuth')
    const canonical = normalizeAutomationRunRecordsCanonical([
      { runId: 'r_running', status: 'running' },
      { runId: 'r_timeout', status: 'timeout' },
      { runId: 'r_failed', status: 'failed', errorCode: 'http_503' },
      { runId: 'r_cancelled', status: 'cancelled' },
      { runId: 'r_pending', status: 'pending', attemptNo: 2, skipReason: 'earlierRunQueued' },
      { runId: 'r_bogus', status: 'bogus' },
    ])
    expect(canonical.map(row => [row.runId, row.status])).toEqual([
      ['r_running', 'dispatching'],
      ['r_timeout', 'dispatch_failed'],
      ['r_failed', 'dispatch_failed'],
      ['r_cancelled', 'skipped_unavailable'],
      ['r_pending', 'pending'],
      ['r_bogus', 'dispatch_failed'],
    ])
    expect(canonical[1]).toMatchObject({ errorCode: 'run_timeout', legacyStatusAlias: true })
    expect(canonical[3]).toMatchObject({ skipReason: 'runCancelled', legacyStatusAlias: true })
    expect(canonical[4]).toMatchObject({ attemptNo: 2, skipReason: 'earlierRunQueued' })
  })

  it('H2B: keeps cancelled status through label mapping and renderer normalization', () => {
    expect(automationRunStatusLabel('cancelled')).toBe('Cancelled')
    expect(translateCatsText('zh', automationRunStatusKey('cancelled'))).toBe('已取消')
    const normalized = normalizeAutomationRunRecords([
      { runId: 'arun_cancelled', automationId: 'auto-1', catId: 'cat-1', status: 'cancelled' },
    ])
    expect(normalized).toHaveLength(1)
    expect(normalized[0]).toMatchObject({
      runId: 'arun_cancelled',
      status: 'cancelled',
    })
  })

  it('maps trigger kinds to stable i18n keys (zh/en translated via cats dictionary)', () => {
    expect(automationRunTriggerLabel('schedule')).toBe('Schedule')
    expect(automationRunTriggerLabel('event')).toBe('Event')
    expect(automationRunTriggerLabel('manual')).toBe('Manual')
    expect(automationRunTriggerLabel('other')).toBe('Unknown')
    expect(translateCatsText('zh', automationRunTriggerKey('schedule'))).toBe('定时')
    expect(translateCatsText('zh', automationRunTriggerKey('event'))).toBe('事件')
    expect(translateCatsText('zh', automationRunTriggerKey('manual'))).toBe('手动')
    expect(translateCatsText('en', automationRunTriggerKey('event'))).toBe('Event')
  })

  it('formats duration with ms/s thresholds and em-dash fallbacks', () => {
    expect(formatAutomationRunDuration(null)).toBe('—')
    expect(formatAutomationRunDuration(undefined)).toBe('—')
    expect(formatAutomationRunDuration(Number.NaN)).toBe('—')
    expect(formatAutomationRunDuration(-5)).toBe('—')
    expect(formatAutomationRunDuration(0)).toBe('0 ms')
    expect(formatAutomationRunDuration(620)).toBe('620 ms')
    expect(formatAutomationRunDuration(999)).toBe('999 ms')
    expect(formatAutomationRunDuration(1000)).toBe('1.0 s')
    expect(formatAutomationRunDuration(1500)).toBe('1.5 s')
  })

  it('formats startedAtMs as UTC YYYY-MM-DD HH:mm:ss', () => {
    expect(formatAutomationRunTime(1_700_000_000_000)).toBe('2023-11-14 22:13:20')
    expect(formatAutomationRunTime(null)).toBe('—')
    expect(formatAutomationRunTime(0)).toBe('—')
    expect(formatAutomationRunTime(Number.NaN)).toBe('—')
  })

  it('truncates long error text with an ellipsis, inclusive of the marker', () => {
    expect(truncateAutomationRunError('boom')).toBe('boom')
    expect(truncateAutomationRunError('  boom  ')).toBe('boom')
    expect(truncateAutomationRunError('abcdefghij', 10)).toBe('abcdefghij')
    expect(truncateAutomationRunError('abcdefghijk', 10)).toBe('abcdefghi…')
    expect(truncateAutomationRunError('abcdefghijk', 10).length).toBe(10)
    expect(truncateAutomationRunError('x'.repeat(500)).length).toBe(CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX)
    expect(truncateAutomationRunError('x'.repeat(500)).endsWith('…')).toBe(true)
    expect(truncateAutomationRunError('abc', 1)).toBe('…')
    expect(truncateAutomationRunError('abc', 0)).toBe('')
  })

  it('normalizes malformed bridge payloads defensively', () => {
    expect(normalizeAutomationRunRecords(null)).toEqual([])
    expect(normalizeAutomationRunRecords('nope')).toEqual([])
    expect(normalizeAutomationRunRecords({ runs: [] })).toEqual([])
    expect(normalizeAutomationRunRecords([null, 42, {}, { runId: '   ' }])).toEqual([])

    const raw = [
      {
        runId: 'arun_a',
        automationId: ' auto-1 ',
        catId: ' cat-1 ',
        triggerKind: 'manual',
        occurrenceAtMs: 1_700_000_000_000,
        status: 'timeout',
        httpStatus: 504,
        errorCode: ' run_timeout ',
        errorMessage: ' deadline exceeded ',
        startedAtMs: 1_700_000_000_000,
        finishedAtMs: 1_700_000_120_000,
        durationMs: 120_000,
      },
      {
        runId: 'arun_b',
        automationId: 'auto-2',
        catId: 'cat-1',
        triggerKind: 'weird',
        status: 'weird',
        startedAtMs: 'not-a-number',
      },
      { runId: 'arun_c', status: 'skipped' },
    ]
    const out = normalizeAutomationRunRecords(raw)
    expect(out).toHaveLength(3)
    expect(out[0]).toEqual({
      runId: 'arun_a',
      automationId: 'auto-1',
      catId: 'cat-1',
      triggerKind: 'manual',
      occurrenceAtMs: 1_700_000_000_000,
      status: 'timeout',
      httpStatus: 504,
      errorCode: 'run_timeout',
      errorMessage: 'deadline exceeded',
      startedAtMs: 1_700_000_000_000,
      finishedAtMs: 1_700_000_120_000,
      durationMs: 120_000,
    })
    expect(out[1]).toMatchObject({
      runId: 'arun_b',
      triggerKind: 'schedule',
      status: 'failed',
      startedAtMs: 0,
      httpStatus: null,
      errorCode: null,
      errorMessage: null,
    })
    expect(out[2]).toMatchObject({
      runId: 'arun_c',
      automationId: '',
      catId: '',
      triggerKind: 'schedule',
      status: 'skipped',
    })
  })

  it('filters by catId without mutating and passes everything through for blank catId', () => {
    const runs = [
      makeRun({ runId: 'r1', catId: 'cat-1' }),
      makeRun({ runId: 'r2', catId: 'cat-2' }),
      makeRun({ runId: 'r3', catId: 'cat-1' }),
    ]
    expect(filterAutomationRunsForCat(runs, 'cat-1').map(r => r.runId)).toEqual(['r1', 'r3'])
    expect(filterAutomationRunsForCat(runs, '  ').map(r => r.runId)).toEqual(['r1', 'r2', 'r3'])
    expect(filterAutomationRunsForCat(runs, null).map(r => r.runId)).toEqual(['r1', 'r2', 'r3'])
    expect(runs).toHaveLength(3)
  })

  it('sorts newest first by startedAtMs, returns a new array and is stable on ties', () => {
    const runs = [
      makeRun({ runId: 'old', startedAtMs: 100 }),
      makeRun({ runId: 'new', startedAtMs: 300 }),
      makeRun({ runId: 'mid-a', startedAtMs: 200 }),
      makeRun({ runId: 'mid-b', startedAtMs: 200 }),
    ]
    const sorted = sortAutomationRunsNewestFirst(runs)
    expect(sorted.map(r => r.runId)).toEqual(['new', 'mid-a', 'mid-b', 'old'])
    expect(runs.map(r => r.runId)).toEqual(['old', 'new', 'mid-a', 'mid-b'])
    expect(sorted).not.toBe(runs)
  })
})

const REPO_ROOT_URL = new URL('../../', import.meta.url)

function readRepoFile(relativePath: string): string {
  return readFileSync(new URL(relativePath, REPO_ROOT_URL), 'utf8')
}

function sliceBetween(source: string, startNeedle: string, endNeedle: string): string {
  const start = source.indexOf(startNeedle)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = source.indexOf(endNeedle, start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('D1: static production wiring (main index.ts + preload)', () => {
  const mainSource = readRepoFile('src/main/index.ts')
  const preloadSource = readRepoFile('src/preload/index.ts')
  const bridgeTypesSource = readRepoFile('src/shared/catsBridgeTypes.ts')

  it('initialises catsHostMeta before constructing CatsAutomationRunner and passes it as runStore', () => {
    const initAt = mainSource.indexOf('catsHostMeta = new CatsHostMetaStore(')
    const initCallAt = mainSource.indexOf('catsHostMeta.init()')
    const runnerAt = mainSource.indexOf('catsAutomationRunner = new CatsAutomationRunner({')
    expect(initAt).toBeGreaterThanOrEqual(0)
    expect(initCallAt).toBeGreaterThan(initAt)
    expect(runnerAt).toBeGreaterThan(initCallAt)

    const runnerBlock = sliceBetween(
      mainSource,
      'catsAutomationRunner = new CatsAutomationRunner({',
      '\n  ipcMain.handle('
    )
    expect(runnerBlock).toMatch(/runStore:\s*catsHostMeta,/)
    // runtimeStore closure must remain wired as before.
    expect(runnerBlock).toContain('loadAll: () => catsHostMeta?.listAutomationRuntime() ?? []')
    expect(runnerBlock).toContain('save: state => catsHostMeta?.saveAutomationRuntime(state)')
    // Only one store init / recovery block should remain in the startup flow.
    expect(mainSource.split('catsHostMeta = new CatsHostMetaStore(').length - 1).toBe(1)
    expect(mainSource.split('catsHostMeta.recoverInterruptedGroupTurns()').length - 1).toBe(1)
  })

  it('registers cats-automation:list-runs as a read-only handler querying catsHostMeta', () => {
    expect(mainSource).toContain("ipcMain.handle('cats-automation:list-runs'")
    const handlerBlock = sliceBetween(
      mainSource,
      "ipcMain.handle('cats-automation:list-runs'",
      '\n  catsGroupRelay = new CatsGroupRelayService('
    )
    expect(handlerBlock).toContain('catsHostMeta?.listAutomationRuns(safeFilter) ?? []')
    expect(handlerBlock).toContain('Array.isArray(runs) ? runs.slice(0, 100) : []')
    // Read-only: the handler must never touch the write/delete/prune surfaces.
    expect(handlerBlock).not.toContain('recordAutomationRunStart')
    expect(handlerBlock).not.toContain('finishAutomationRun')
    expect(handlerBlock).not.toContain('pruneAutomationRuns')
  })

  it('preload exposes only listRuns on catsAutomation via the cats-automation:list-runs channel', () => {
    expect(bridgeTypesSource).toContain('catsAutomation?: CatsAutomationBridgeApi')
    expect(preloadSource).toContain("import type { CatsAutomationRunFilter } from '../shared/catsAutomation'")
    const bridgeBlock = sliceBetween(preloadSource, 'catsAutomation: {', 'workspaceGit: {')
    expect(bridgeBlock).toContain('listRuns:')
    expect(bridgeBlock).toContain("ipcRenderer.invoke('cats-automation:list-runs', filter)")
    // No internal credentials or extra write verbs on the bridge.
    const methodKeys = bridgeBlock.match(/^\s{4}[A-Za-z_$][\w$]*:/gm) ?? []
    expect(methodKeys.map(line => line.trim())).toEqual(['listRuns:'])
    expect(bridgeBlock).not.toMatch(/\btoken\b|secret/i)
    expect(bridgeBlock).not.toContain('recordAutomationRunStart')
    expect(bridgeBlock).not.toContain('finishAutomationRun')
    expect(bridgeBlock).not.toContain('pruneAutomationRuns')
  })
})