import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  loadRuns,
  startRun,
  finishRun,
  recordFailureStreak,
  FAIL_STREAK_PAUSE_THRESHOLD,
  runsFile
} from '../src/main/agent/tools/cronRuns'
import { loadCrons, saveCrons, type CronEntry } from '../src/main/agent/tools/cronTools'
import { spawn } from 'child_process'

/**
 * R10 自动化：runs.jsonl 执行记录存储 + 连续失败自动暂停语义。
 * 对应 OpenClaw 语义的最小落地：run 状态可追溯、失败可计数、连续失败自动禁用。
 */

let workspace = ''
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cronruns-'))
})
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe('cronRuns — runs.jsonl 执行记录', () => {
  it('startRun 落盘 running 记录；finishRun 补终态/耗时；loadRuns 新者在前并可按任务过滤', async () => {
    const r1 = startRun(workspace, 'cron_a', 'cron', 'cron-cron_a')
    await new Promise((r) => setTimeout(r, 5)) // startedAt 需可区分先后（ISO 毫秒精度）
    const r2 = startRun(workspace, 'cron_b', 'manual', 'cron-cron_b')
    expect(r1.status).toBe('running')
    expect(r1.sessionId).toBe('cron-cron_a')

    expect(loadRuns(workspace).length).toBe(2)
    expect(loadRuns(workspace, 'cron_a').length).toBe(1)

    // 终态：成功（时间戳由 finishRun 写入；这里手工核对 durationMs 计算）
    const finished = finishRun(workspace, r1.runId, 'succeeded')
    expect(finished?.status).toBe('succeeded')
    expect(finished?.finishedAt).toBeTruthy()
    expect(typeof finished?.durationMs).toBe('number')
    expect(finished?.durationMs).toBeGreaterThanOrEqual(0)

    // 失败带 error（裁剪到 500 字符以内）
    const failed = finishRun(workspace, r2.runId, 'failed', 'x'.repeat(2000))
    expect(failed?.status).toBe('failed')
    expect((failed?.error || '').length).toBeLessThanOrEqual(500)

    const runs = loadRuns(workspace)
    expect(runs.length).toBe(2)
    // 新者在前：cron_b 比 cron_a 晚 start
    expect(runs[0].cronId).toBe('cron_b')
    expect(runs.find((r) => r.runId === r1.runId)?.error).toBeUndefined()
  })

  it('按 cronId 裁剪保留最近 100 条（旧者先淘汰）', () => {
    const runIds: string[] = []
    for (let i = 0; i < FAIL_STREAK_PAUSE_THRESHOLD + 98; i++) {
      const r = startRun(workspace, 'cron_bulk', 'cron', 'cron-cron_bulk')
      runIds.push(r.runId)
      // 逐条 finish 保证 startedAt 单调
      finishRun(workspace, r.runId, 'succeeded')
    }
    const runs = loadRuns(workspace, 'cron_bulk')
    expect(runs.length).toBe(100)
    // 最老的一条被淘汰
    expect(runs.find((r) => r.runId === runIds[0])).toBeUndefined()
    // 最新的一条保留
    expect(runs.find((r) => r.runId === runIds[runIds.length - 1])).toBeTruthy()
  })

  it('finishRun 对不存在 runId 返回 null；空文件 loadRuns 返回 []', () => {
    expect(loadRuns(workspace)).toEqual([])
    expect(finishRun(workspace, 'nope', 'succeeded')).toBeNull()
  })
})

describe('cronRuns — 原子化与崩溃恢复', () => {
  it('并发 start/finish 不丢 run，且临时文件被清理', async () => {
    const worker = path.join(import.meta.dir, 'cronRunsWorker.ts')
    const runWorker = (prefix: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [worker, workspace, prefix, '20'], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (d) => (stderr += d))
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr || `worker exited ${code}`)))
    })
    await Promise.all([runWorker('a'), runWorker('b')])
    expect(loadRuns(workspace)).toHaveLength(40)
    expect(fs.readdirSync(path.join(workspace, '.nexus')).filter((name) => name.includes('runs.jsonl.') && name.endsWith('.tmp'))).toHaveLength(0)
  }, 30000)

  it('旧 host 遗留的 running run 会在启动恢复为 failed 终态', () => {
    const run = startRun(workspace, 'cron_crash', 'cron', 'cron-crash', { ownerPid: 999999999, ownerEpoch: 'dead-host' })
    const recovered = require('../src/main/agent/tools/cronRuns').recoverInterruptedRuns(workspace)
    expect(recovered).toHaveLength(1)
    const saved = loadRuns(workspace)[0]
    expect(saved.runId).toBe(run.runId)
    expect(saved.status).toBe('failed')
    expect(saved.error).toContain('host exited')
    expect(saved.finishedAt).toBeTruthy()
  })
})

describe('cronRuns — 连续失败自动暂停', () => {
  it('失败累计达阈值自动 paused + disabledReason；成功归零并清除原因', () => {
    const entry: CronEntry = {
      id: 'cron_streak',
      title: 'streak 任务',
      prompt: 'p',
      schedule: '* * * * *',
      createdAt: new Date().toISOString()
    }
    saveCrons(workspace, [entry])

    // 连续失败 4 次：未达阈值不暂停
    for (let i = 0; i < FAIL_STREAK_PAUSE_THRESHOLD - 1; i++) {
      const { autoPaused } = recordFailureStreak(workspace, 'cron_streak', false, loadCrons, saveCrons)
      expect(autoPaused).toBe(false)
    }
    // 第 5 次：自动暂停
    const fifth = recordFailureStreak(workspace, 'cron_streak', false, loadCrons, saveCrons)
    expect(fifth.failStreak).toBe(FAIL_STREAK_PAUSE_THRESHOLD)
    expect(fifth.autoPaused).toBe(true)
    const paused = loadCrons(workspace)[0]
    expect(paused.paused).toBe(true)
    expect(paused.disabledReason).toContain('自动暂停')

    // 成功一次：计数归零；paused 保持（恢复是显式操作）。disabledReason 保留——
    // 2026-11-06 Batch B P2-1 修复后语义：成功收割仅清除「非停用条目」的陈旧原因
    // （锚定见 tests/cronOnceFinite.test.ts「recordFailureStreak × 完成停用」组），
    // 停用中条目（失败/完成停用）的原因不再被成功收割抹除，UI 可继续展示停用原因
    const ok = recordFailureStreak(workspace, 'cron_streak', true, loadCrons, saveCrons)
    expect(ok.failStreak).toBe(0)
    expect(ok.autoPaused).toBe(false)
    const cleared = loadCrons(workspace)[0]
    expect(cleared.failStreak).toBe(0)
    expect(cleared.disabledReason).toContain('自动暂停')
    expect(cleared.paused).toBe(true)

    // 不存在的任务：无副作用
    const missing = recordFailureStreak(workspace, 'cron_missing', false, loadCrons, saveCrons)
    expect(missing.failStreak).toBe(0)
    expect(missing.autoPaused).toBe(false)
  })
})
