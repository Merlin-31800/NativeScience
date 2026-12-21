import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import type { CronRun } from '../../../shared/types'
import { FAIL_STREAK_PAUSE_THRESHOLD } from '../../../shared/cronLimits'
import { advanceCronFailureStreak } from '../../../shared/scheduleLifecycle'
import { acquireCronRegistryLock, releaseCronRegistryLock } from './cronTools'

export { FAIL_STREAK_PAUSE_THRESHOLD }

/**
 * 自动化任务执行记录(<workspace>/.nexus/runs.jsonl):
 * host 进程通常是写者；多实例场景通过注册表锁串行化 ledger 写入。按 cronId 裁剪保留最近 100 条。
 * 存 JSONL 而非 SQLite,与"JSONL 为权威、SQLite 仅可重建投影"的会话架构原则一致。
 */

const MAX_RUNS_PER_CRON = 100
// One competing Windows host can spend ~500 ms recording a batch of 20
// starts and finishes. Keep retries bounded while allowing that batch to drain.
const LEDGER_LOCK_ATTEMPTS = 41
const LEDGER_LOCK_DELAY_MS = 25
const LEGACY_RUNNING_RECOVERY_MS = 60_000

export interface CronRunStartMeta {
  workspaceId?: string
  scheduledAt?: string
  ownerPid?: number
  ownerEpoch?: string
}

export function runsFile(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.nexus', 'runs.jsonl')
}

export function loadRuns(workspaceRoot: string, cronId?: string, limit?: number): CronRun[] {
  let lines: string[]
  try {
    lines = fs.readFileSync(runsFile(workspaceRoot), 'utf-8').split('\n')
  } catch {
    return []
  }
  const runs: CronRun[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const run = JSON.parse(line) as CronRun
      if (!cronId || run.cronId === cronId) runs.push(run)
    } catch {}
  }
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  return typeof limit === 'number' ? runs.slice(0, limit) : runs
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function withLedgerLock<T>(workspaceRoot: string, fn: () => T): T {
  for (let attempt = 0; attempt < LEDGER_LOCK_ATTEMPTS; attempt++) {
    const token = acquireCronRegistryLock(workspaceRoot)
    if (token.ok) {
      try {
        return fn()
      } finally {
        releaseCronRegistryLock(token.token)
      }
    }
    if (attempt < LEDGER_LOCK_ATTEMPTS - 1) sleepSync(LEDGER_LOCK_DELAY_MS)
  }
  throw Object.assign(new Error('Automation run ledger is busy; retry shortly'), { code: 'CRON_LEDGER_BUSY' })
}

function parseRuns(raw: string): CronRun[] {
  const runs: CronRun[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { runs.push(JSON.parse(line) as CronRun) } catch { /* malformed historical line is discarded on next atomic rewrite */ }
  }
  return runs
}

function readRunsUnlocked(workspaceRoot: string): CronRun[] {
  try { return parseRuns(fs.readFileSync(runsFile(workspaceRoot), 'utf-8')) } catch { return [] }
}

function writeRunsAtomic(workspaceRoot: string, runs: CronRun[]): void {
  const dir = path.join(workspaceRoot, '.nexus')
  fs.mkdirSync(dir, { recursive: true })
  const file = runsFile(workspaceRoot)
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, runs.map((r) => JSON.stringify(r)).join('\n') + (runs.length ? '\n' : ''), 'utf-8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

export function startRun(workspaceRoot: string, cronId: string, trigger: 'cron' | 'manual', sessionId: string, meta: CronRunStartMeta = {}): CronRun {
  const run: CronRun = {
    runId: randomUUID(),
    cronId,
    trigger,
    sessionId,
    status: 'running',
    startedAt: new Date().toISOString(),
    ...meta
  }
  withLedgerLock(workspaceRoot, () => writeRunsAtomic(workspaceRoot, [...readRunsUnlocked(workspaceRoot), run]))
  return run
}

/** 写入终态并按 cronId 裁剪;返回落盘后的完整记录。runId 不存在时返回 null。 */
export function finishRun(
  workspaceRoot: string,
  runId: string,
  status: 'succeeded' | 'failed' | 'skipped' | 'cancelled' | 'timed_out',
  error?: string,
  summary?: string
): CronRun | null {
  return withLedgerLock(workspaceRoot, () => {
    let finished: CronRun | null = null
    const next: CronRun[] = []
    for (const run of readRunsUnlocked(workspaceRoot)) {
      if (run.runId === runId) {
        finished = {
          ...run,
          status,
          ...(error ? { error: String(error).slice(0, 500) } : {}),
          ...(summary ? { summary: String(summary).slice(0, 2000) } : {}),
          finishedAt: new Date().toISOString()
        }
        finished.durationMs = new Date(finished.finishedAt!).getTime() - new Date(run.startedAt).getTime()
        next.push(finished)
      } else {
        next.push(run)
      }
    }
    if (!finished) return null
    // 每 cronId 只留最近 MAX_RUNS_PER_CRON 条(startedAt 新者保留)
    const keep = new Map<string, CronRun[]>()
    for (const run of [...next].sort((a, b) => b.startedAt.localeCompare(a.startedAt))) {
      const list = keep.get(run.cronId) ?? []
      if (list.length < MAX_RUNS_PER_CRON) list.push(run)
      keep.set(run.cronId, list)
    }
    const merged = [...keep.values()].flat().sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    writeRunsAtomic(workspaceRoot, merged)
    return finished
  })
}

/** 错过的一次性计划不进入 agent 会话，但必须留下可审计的 skipped run。 */
export function createSkippedRun(cronId: string, sessionId: string, scheduledAt: string, reason: string, now = new Date().toISOString()): CronRun {
  return {
    runId: randomUUID(), cronId, trigger: 'cron', sessionId, status: 'skipped',
    scheduledAt, startedAt: now, finishedAt: now, durationMs: 0, error: reason.slice(0, 500)
  }
}

/** 调用方已持有 cron registry lock 时追加一条 run；用于跨 crons.json + runs.jsonl 的事务。 */
export function appendRunRecordLocked(workspaceRoot: string, run: CronRun): void {
  const existing = readRunsUnlocked(workspaceRoot)
  if (existing.some((item) => item.runId === run.runId)) return
  withRunRetention(workspaceRoot, [...existing, run])
}

function withRunRetention(workspaceRoot: string, next: CronRun[]): void {
  const keep = new Map<string, CronRun[]>()
  for (const item of [...next].sort((a, b) => b.startedAt.localeCompare(a.startedAt))) {
    const list = keep.get(item.cronId) ?? []
    if (list.length < MAX_RUNS_PER_CRON) list.push(item)
    keep.set(item.cronId, list)
  }
  writeRunsAtomic(workspaceRoot, [...keep.values()].flat().sort((a, b) => a.startedAt.localeCompare(b.startedAt)))
}

export function recordSkippedRun(workspaceRoot: string, cronId: string, sessionId: string, scheduledAt: string, reason: string): CronRun {
  const run = createSkippedRun(cronId, sessionId, scheduledAt, reason)
  withLedgerLock(workspaceRoot, () => appendRunRecordLocked(workspaceRoot, run))
  return run
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException)?.code === 'EPERM' }
}

/** Host 启动时把上一个已死亡 host 遗留的 running run 收敛为失败终态。 */
export function recoverInterruptedRuns(workspaceRoot: string, now = Date.now(), currentEpoch?: string): CronRun[] {
  return withLedgerLock(workspaceRoot, () => {
    const recovered: CronRun[] = []
    const runs = readRunsUnlocked(workspaceRoot)
    for (const run of runs) {
      if (run.status !== 'running') continue
      const started = Date.parse(run.startedAt)
      const age = Number.isFinite(started) ? now - started : Number.POSITIVE_INFINITY
      const sameHostGeneration = Boolean(currentEpoch && run.ownerEpoch && run.ownerEpoch === currentEpoch)
      const ownerDead = sameHostGeneration
        ? false
        : typeof run.ownerPid === 'number'
          ? !isPidAlive(run.ownerPid)
          : age >= LEGACY_RUNNING_RECOVERY_MS
      if (!ownerDead) continue
      const finishedAt = new Date(now).toISOString()
      run.status = 'failed'
      run.error = 'Agent host exited before the scheduled run completed'
      run.finishedAt = finishedAt
      run.durationMs = Number.isFinite(started) ? Math.max(0, now - started) : undefined
      recovered.push({ ...run })
    }
    if (recovered.length) writeRunsAtomic(workspaceRoot, runs)
    return recovered
  })
}

/** 连续失败计数与自动暂停(OpenClaw 语义):ok 归零,失败 +1,达阈值置 paused。 */
// FAIL_STREAK_PAUSE_THRESHOLD is shared via ../../../shared/cronLimits and re-exported above.

/** busy-skip(会话忙,submit 409)是良性结果:不应计入连续失败,否则长 run 连挡 5 次会误自动暂停任务 */
export function isCronBusySkip(err: unknown): boolean {
  return (err as { status?: number } | null)?.status === 409
}

/**
 * 失败计数闸门（Batch 2 状态语义）：skipped（忙时跳过）与 cancelled（用户/停机中止）
 * 是良性结果不计连续失败；timed_out 属真实失败（ok=false 已计入）。
 */
export function shouldCountFailure(result: { skipped?: boolean; cancelled?: boolean }): boolean {
  return !result.skipped && !result.cancelled
}

/**
 * turn 终态收割 + 墙钟超时竞速（Batch 2）：timeoutMs>0 时到点回调 onTimeout
 * （宿主侧真实 abort 该回合）并以 {reason:'timeout'} 结束；否则透传底层结果。
 */
export function raceTurnOutcome<T extends { reason: string }>(
  turnOutcome: Promise<T>,
  timeoutMs: number | undefined,
  onTimeout: () => void
): Promise<T | { reason: 'timeout'; error?: undefined }> {
  if (!timeoutMs || timeoutMs <= 0) return turnOutcome
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        onTimeout()
      } catch {}
      resolve({ reason: 'timeout', error: undefined })
    }, timeoutMs)
    ;(timer as any).unref?.()
    turnOutcome.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (v) => {
        clearTimeout(timer)
        resolve(v)
      }
    )
  })
}

export function recordFailureStreak(
  workspaceRoot: string,
  cronId: string,
  ok: boolean,
  loadCrons: (root: string) => Array<{ id: string; paused?: boolean; failStreak?: number; disabledReason?: string }>,
  saveCrons: (root: string, crons: any[]) => void
): { failStreak: number; autoPaused: boolean } {
  // Phase 1A：crons.json 写者统一走注册表跨进程锁（v2.1 token 化；本函数 RMW 由调用方异步收割并发触发）
  const t = acquireCronRegistryLock(workspaceRoot)
  if (!t.ok) {
    // F-4：锁忙与「成功归零」返回形状相同（调用方仅消费 autoPaused，契约不动），此处以 WARN 弥补可观测性——
    // 该次失败计数不会被补记（收割回调只触发一次），极端连续锁忙可推迟 auto-pause
    console.warn('[cron] failStreak 记账失败（注册表锁忙），该次失败计数未补记：' + cronId)
    return { failStreak: 0, autoPaused: false }
  }
  try {
    const crons = loadCrons(workspaceRoot)
    const entry = crons.find((c) => c.id === cronId)
    if (!entry) return { failStreak: 0, autoPaused: false }
    const advance = advanceCronFailureStreak(entry.failStreak, ok)
    entry.failStreak = advance.failStreak
    let autoPaused = false
    if (!ok && advance.reachedPauseThreshold && !entry.paused) {
      entry.paused = true
      entry.disabledReason = `连续失败 ${entry.failStreak} 次，已自动暂停`
      autoPaused = true
    }
    // 成功清除的是「失败自动暂停」的陈旧原因（手动恢复后首跑）；完成停用（AUTO-001：
    // accountScheduledFire 的 paused+reason）发生在受理与收割之间，不得被成功收割清除
    if (ok && !entry.paused) delete entry.disabledReason
    saveCrons(workspaceRoot, crons)
    return { failStreak: entry.failStreak, autoPaused }
  } finally {
    releaseCronRegistryLock(t.token) // 所有权出口唯一收口
  }
}
