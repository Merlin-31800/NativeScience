import { describe, expect, it } from 'vitest'
import {
  automationRunStatusKey,
  automationRunStatusLabel,
  automationRunTriggerKey,
  automationRunTriggerLabel,
  CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX,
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
    runId: 'arun_done',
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

describe('D1 model: automation run history view-model helpers (migrated from deleted legacy panel DOM test)', () => {
  const runs = [
    makeRun(),
    makeRun({ runId: 'arun_running', automationId: 'auto-hourly', triggerKind: 'manual', status: 'running', startedAtMs: 1_700_000_010_000 }),
    makeRun({
      runId: 'arun_failed',
      automationId: 'auto-fail',
      triggerKind: 'event',
      status: 'failed',
      httpStatus: 503,
      errorCode: 'upstream_503',
      errorMessage: 'Service temporarily unavailable',
      startedAtMs: 1_700_000_005_000,
      durationMs: 1500,
    }),
    makeRun({ runId: 'arun_other_cat', catId: 'cat-2', startedAtMs: 1_700_000_090_000 }),
  ]

  it('filters this cat only and sorts newest-first without mutating the input array', () => {
    const snapshot = [...runs]
    const view = sortAutomationRunsNewestFirst(filterAutomationRunsForCat(runs, 'cat-1'))
    expect(view.map(r => r.runId)).toEqual(['arun_running', 'arun_failed', 'arun_done'])
    expect(view.map(r => r.status)).toEqual(['running', 'failed', 'completed'])
    expect(runs).toEqual(snapshot)
    expect(filterAutomationRunsForCat(runs, '  ').map(r => r.runId)).toEqual(runs.map(r => r.runId))
    expect(filterAutomationRunsForCat(runs, ' cat-2 ').map(r => r.runId)).toEqual(['arun_other_cat'])
  })

  it('maps status/trigger to stable i18n keys and translates them in zh/en', () => {
    const statusExpectations: Array<[string, string, string]> = [
      ['running', 'Running', '运行中'],
      ['completed', 'Completed', '已完成'],
      ['failed', 'Failed', '失败'],
      ['timeout', 'Timeout', '超时'],
      ['skipped', 'Skipped', '已跳过'],
      ['cancelled', 'Cancelled', '已取消'],
      ['other', 'Unknown', '未知'],
    ]
    for (const [status, key, zhLabel] of statusExpectations) {
      expect(automationRunStatusKey(status)).toBe(key)
      expect(automationRunStatusLabel(status)).toBe(key)
      expect(translateCatsText('zh', automationRunStatusKey(status))).toBe(zhLabel)
      expect(translateCatsText('en', automationRunStatusKey(status))).toBe(key)
    }

    const triggerExpectations: Array<[string, string, string]> = [
      ['schedule', 'Schedule', '定时'],
      ['event', 'Event', '事件'],
      ['manual', 'Manual', '手动'],
      ['other', 'Unknown', '未知'],
    ]
    for (const [trigger, key, zhLabel] of triggerExpectations) {
      expect(automationRunTriggerKey(trigger)).toBe(key)
      expect(automationRunTriggerLabel(trigger)).toBe(key)
      expect(translateCatsText('zh', automationRunTriggerKey(trigger))).toBe(zhLabel)
      expect(translateCatsText('en', automationRunTriggerKey(trigger))).toBe(key)
    }

    expect(formatAutomationRunDuration(null)).toBe('—')
    expect(formatAutomationRunDuration(620)).toBe('620 ms')
    expect(formatAutomationRunDuration(1500)).toBe('1.5 s')
    expect(formatAutomationRunDuration(120_000)).toBe('120.0 s')

    expect(formatAutomationRunTime(1_700_000_000_000)).toBe('2023-11-14 22:13:20')
    expect(formatAutomationRunTime(1_700_000_010_000)).toBe('2023-11-14 22:13:30')
    expect(formatAutomationRunTime(1_700_000_005_000)).toBe('2023-11-14 22:13:25')
    expect(formatAutomationRunTime(null)).toBe('—')
  })

  it('truncates long errorCode/errorMessage to the read-only history limits', () => {
    const longMessage = `E${'x'.repeat(400)}`
    const longCode = `C${'y'.repeat(120)}`
    expect(CATS_AUTOMATION_RUN_ERROR_DISPLAY_MAX).toBe(160)
    const message = truncateAutomationRunError(longMessage)
    expect(message.length).toBe(160)
    expect(message.endsWith('…')).toBe(true)
    expect(message.startsWith(`E${'x'.repeat(100)}`)).toBe(true)
    const code = truncateAutomationRunError(longCode, 80)
    expect(code.length).toBe(80)
    expect(code.endsWith('…')).toBe(true)
    expect(truncateAutomationRunError('short')).toBe('short')
  })

  it('P0B Phase 3: canonical run history rows keep canonical statuses, skipReason and attemptNo', () => {
    const canonicalRows = normalizeAutomationRunRecordsCanonical([
      {
        runId: 'arun_dispatch_failed',
        automationId: 'auto-daily',
        catId: 'cat-1',
        triggerKind: 'schedule',
        status: 'dispatch_failed',
        httpStatus: 503,
        errorCode: 'server_error',
        errorMessage: 'upstream down',
        attemptNo: 5,
        retryableStartFailure: true,
        errorParams: { retryExhausted: true, attempts: 5 },
        startedAtMs: 1_700_000_020_000,
        finishedAtMs: 1_700_000_020_500,
        durationMs: 500,
      },
      {
        runId: 'arun_skipped_missed',
        automationId: 'auto-daily',
        catId: 'cat-1',
        triggerKind: 'schedule',
        status: 'cancelled', // legacy alias -> canonical skipped_unavailable + runCancelled
        startedAtMs: 1_700_000_010_000,
      },
    ])
    expect(canonicalRows.map(row => row.status)).toEqual(['dispatch_failed', 'skipped_unavailable'])
    expect(canonicalRows[0]).toMatchObject({
      attemptNo: 5,
      retryableStartFailure: true,
      errorParams: { retryExhausted: true, attempts: 5 },
    })
    expect(canonicalRows[1]).toMatchObject({ skipReason: 'runCancelled', legacyStatusAlias: true })
    expect(
      sortAutomationRunsNewestFirst(filterAutomationRunsForCat(canonicalRows, 'cat-1')).map(row => row.runId)
    ).toEqual(['arun_dispatch_failed', 'arun_skipped_missed'])
  })

  it('defensively normalizes malformed bridge payloads without throwing', () => {
    expect(normalizeAutomationRunRecords(undefined)).toEqual([])
    expect(normalizeAutomationRunRecords({ runs: [makeRun()] })).toEqual([])
    const normalized = normalizeAutomationRunRecords([
      { runId: '  arun_x  ', status: 'bogus', triggerKind: 'bogus', startedAtMs: 'bad', errorMessage: '   ' },
      { runId: '' },
      null,
    ])
    expect(normalized).toHaveLength(1)
    expect(normalized[0]).toMatchObject({
      runId: 'arun_x',
      status: 'failed',
      triggerKind: 'schedule',
      startedAtMs: 0,
      errorMessage: null,
    })
  })
})