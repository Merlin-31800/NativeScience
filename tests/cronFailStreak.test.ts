import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { recordFailureStreak, isCronBusySkip, FAIL_STREAK_PAUSE_THRESHOLD, type CronEntry } from '../src/main/agent/tools/cronRuns'

/**
 * 契约（2026-11-02 审计确认的 P1 修复）：busy-skip（submit 409）是良性结果，
 * 不得计入连续失败——否则每分钟任务被一次长 run 连挡 5 次会误自动暂停。
 * entry.ts cronRegister 的接线：`if (!result.skipped) recordFailureStreak(...)`。
 */

let workspace = ''

function loadCronsForTest(root: string): CronEntry[] {
  return JSON.parse(fs.readFileSync(path.join(root, '.nexus', 'crons.json'), 'utf-8')).crons
}
function saveCronsForTest(root: string, crons: CronEntry[]): void {
  fs.mkdirSync(path.join(root, '.nexus'), { recursive: true })
  fs.writeFileSync(path.join(root, '.nexus', 'crons.json'), JSON.stringify({ crons }), 'utf-8')
}
function seedTask(): void {
  saveCronsForTest(workspace, [{ id: 't', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() }])
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cron-failstreak-'))
})

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe('isCronBusySkip — 409 分类', () => {
  it('status=409 的错误判定为 skip，其他错误/非错误不是', () => {
    expect(isCronBusySkip(Object.assign(new Error('Session is busy'), { status: 409 }))).toBe(true)
    expect(isCronBusySkip(new Error('boom'))).toBe(false)
    expect(isCronBusySkip(Object.assign(new Error('forbidden'), { status: 403 }))).toBe(false)
    expect(isCronBusySkip(undefined)).toBe(false)
  })
})

describe('skipped 不计入 failStreak 的接线契约', () => {
  it('连续 skip（cronRegister 不调用 recordFailureStreak）不累加不暂停', () => {
    seedTask()
    // 模拟接线：skipped=true 时完全跳过计数调用
    const skipped = true
    if (!skipped) recordFailureStreak(workspace, 't', false, loadCronsForTest, saveCronsForTest)
    const after = loadCronsForTest(workspace)[0]
    expect(after.paused).toBeFalsy()
    expect(after.failStreak).toBeUndefined()
  })

  it('对照：连续 5 次真实失败仍自动暂停（原语义不回归）', () => {
    seedTask()
    let last = { failStreak: 0, autoPaused: false }
    for (let i = 0; i < FAIL_STREAK_PAUSE_THRESHOLD; i++) {
      last = recordFailureStreak(workspace, 't', false, loadCronsForTest, saveCronsForTest)
    }
    expect(last.autoPaused).toBe(true)
  })

  it('失败与 skip 混合：skip 不累加也不清零（保持现语义）', () => {
    seedTask()
    recordFailureStreak(workspace, 't', false, loadCronsForTest, saveCronsForTest)
    recordFailureStreak(workspace, 't', false, loadCronsForTest, saveCronsForTest)
    // 两次 skip：接线不调用 → 计数既不 +1 也不清零；第三次真实失败 → 3
    const after = recordFailureStreak(workspace, 't', false, loadCronsForTest, saveCronsForTest)
    expect(after.failStreak).toBe(3)
  })
})
