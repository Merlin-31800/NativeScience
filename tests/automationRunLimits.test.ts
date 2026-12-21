import { describe, it, expect } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { clampMaxTurns, clampTimeoutMs } from '../src/shared/cronLimits'
import { finishRun, startRun, shouldCountFailure, raceTurnOutcome, loadRuns } from '../src/main/agent/tools/cronRuns'

/**
 * Batch 2 回归：任务级执行限制（maxTurns/timeoutMs）与 Run 状态语义。
 * - 状态：新增 cancelled/timed_out 终态；skipped/cancelled 不计连续失败，timed_out 计失败。
 * - 旧 runs.jsonl（无新状态）必须可读；同一 run 只有一行。
 */

describe('clampMaxTurns / clampTimeoutMs — 边界与缺省', () => {
  it('缺省语义：空串/0/负数/非数值 → undefined（回落默认）', () => {
    for (const v of [undefined, null, '', 'abc', 0, -5, NaN]) {
      expect(clampMaxTurns(v)).toBeUndefined()
      expect(clampTimeoutMs(v)).toBeUndefined()
    }
  })
  it('合法值透传、越界钳入界、字符串数字接受', () => {
    expect(clampMaxTurns(25)).toBe(25)
    expect(clampMaxTurns('30')).toBe(30)
    expect(clampMaxTurns(250)).toBe(100)
    expect(clampMaxTurns(0.5)).toBe(1) // 正分数取整后钳入下界
    expect(clampTimeoutMs(60_000)).toBe(60_000)
    expect(clampTimeoutMs('15000')).toBe(15_000)
    expect(clampTimeoutMs(5_000)).toBe(10_000) // 越下界钳到 10s
    expect(clampTimeoutMs(99 * 3_600_000)).toBe(7_200_000)
  })
})

describe('shouldCountFailure — skipped/cancelled 良性不计失败', () => {
  it('skipped/cancelled → false；普通失败/timed_out 形态 → true', () => {
    expect(shouldCountFailure({ skipped: true })).toBe(false)
    expect(shouldCountFailure({ cancelled: true })).toBe(false)
    expect(shouldCountFailure({})).toBe(true)
    expect(shouldCountFailure({ skipped: false, cancelled: false })).toBe(true)
  })
})

describe('raceTurnOutcome — 墙钟超时真实触发 onTimeout', () => {
  it('底层先完成 → 透传且不触发 onTimeout', async () => {
    let called = 0
    const r = await raceTurnOutcome(Promise.resolve({ reason: 'completed' }), 5_000, () => called++)
    expect(r).toEqual({ reason: 'completed' })
    await new Promise((r2) => setTimeout(r2, 20))
    expect(called).toBe(0)
  })
  it('到点触发 onTimeout（宿主在此真实 abort）并返回 timeout 终态', async () => {
    let called = 0
    let aborted = false
    const never = new Promise<{ reason: string }>(() => {})
    const r = await raceTurnOutcome(never, 30, () => {
      called++
      aborted = true // entry.ts 在此回调里 turn.cancelled=true + manager.abort(sessionId)
    })
    expect(r.reason).toBe('timeout')
    expect(called).toBe(1)
    expect(aborted).toBe(true)
  })
})

describe('finishRun — summary 摘要持久化（Batch 6 邮件数据源）', () => {
  it('summary 落盘并在 loadRuns 读出；无 summary 不加字段', () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sum-'))
    const r = startRun(wsA, 't', 'cron', 'cron-t')
    finishRun(wsA, r.runId, 'succeeded', undefined, '今日简报：…')
    expect(loadRuns(wsA, 't')[0].summary).toBe('今日简报：…')
    fs.rmSync(wsA, { recursive: true, force: true })
  })
})

describe('finishRun — 新终态持久化与旧数据兼容', () => {
  let ws = ''
  const row = (line: string) => JSON.parse(line)

  it('timed_out/cancelled 落盘可读；同 runId 只有一行；旧行（无新字段）兼容', () => {
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runlimits-'))
    // 模拟旧版 runs.jsonl：一条旧格式 succeeded 记录
    const legacy = { runId: 'legacy-1', cronId: 't', trigger: 'cron', sessionId: 'cron-t', status: 'succeeded', startedAt: '2026-10-01T00:00:00.000Z' }
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    fs.writeFileSync(path.join(ws, '.nexus', 'runs.jsonl'), JSON.stringify(legacy) + '\n', 'utf-8')

    const r1 = startRun(ws, 't', 'cron', 'cron-t')
    expect(finishRun(ws, r1.runId, 'timed_out', '执行超时（15000ms），已中止')?.status).toBe('timed_out')

    const r2 = startRun(ws, 't', 'cron', 'cron-t')
    expect(finishRun(ws, r2.runId, 'cancelled')?.status).toBe('cancelled')

    const runs = loadRuns(ws, 't')
    // legacy-1 + r1 + r2 = 3 行；每 runId 仅一行
    expect(runs.length).toBe(3)
    expect(new Set(runs.map((x) => x.runId)).size).toBe(3)
    // 旧行无 durationMs/error 等新字段，照常读出
    expect(runs.find((x) => x.runId === 'legacy-1')?.status).toBe('succeeded')
    expect(runs.find((x) => x.runId === r1.runId)?.error).toContain('执行超时')
    fs.rmSync(ws, { recursive: true, force: true })
  })
})
