import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { checkAndFire, registerCronRunner, acquireCronFireLock, releaseCronFireLock, type CronEntry } from '../src/main/agent/tools/cronTools'

/**
 * 跨进程双调度修复（2026-11-01 交接：dev 实例与测试实例对同一 crons.json 同分钟双触发、
 * 旧实例 run 结束时全量回写复活已删任务）：
 * - 触发前 O_EXCL 锁，持有者 pid 存活则跳过，已死则接管
 * - 保存前重读磁盘按 id 合并，只回写本次 lastFiredAt
 */

let workspace = ''

function writeCrons(crons: CronEntry[]): void {
  fs.mkdirSync(path.join(workspace, '.nexus'), { recursive: true })
  fs.writeFileSync(path.join(workspace, '.nexus', 'crons.json'), JSON.stringify({ crons }), 'utf-8')
}

function readCrons(): CronEntry[] {
  return JSON.parse(fs.readFileSync(path.join(workspace, '.nexus', 'crons.json'), 'utf-8')).crons
}

function lockFile(cronId: string): string {
  return path.join(workspace, '.nexus', `cron-${cronId}.fire.lock`)
}

function everyMinuteEntry(id: string): CronEntry {
  return { id, prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() }
}

function seedForeignLock(cronId: string, pid: number): void {
  fs.mkdirSync(path.join(workspace, '.nexus'), { recursive: true })
  fs.mkdirSync(lockFile(cronId), { recursive: true })
  fs.writeFileSync(path.join(lockFile(cronId), 'holder'), JSON.stringify({ pid, acquiredAt: new Date().toISOString() }), 'utf-8')
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cron-lock-'))
})

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe('cron 触发锁 — 跨进程互斥', () => {
  it('同进程重复抢占失败，释放后可再抢；锁文件落在 .nexus 下', () => {
    const t1 = acquireCronFireLock(workspace, 't1')
    expect(t1.ok).toBe(true)
    expect(fs.existsSync(lockFile('t1'))).toBe(true)
    expect(acquireCronFireLock(workspace, 't1').ok).toBe(false)
    releaseCronFireLock(t1.token)
    expect(fs.existsSync(lockFile('t1'))).toBe(false)
    const t2 = acquireCronFireLock(workspace, 't1')
    expect(t2.ok).toBe(true)
    releaseCronFireLock(t2.token)
  })

  it('cronId 含路径分隔符等非法字符时被净化，不逃出 .nexus', () => {
    const te = acquireCronFireLock(workspace, '../evil')
    expect(te.ok).toBe(true)
    expect(fs.existsSync(path.join(workspace, '.nexus', 'cron-___evil.fire.lock'))).toBe(true)
    expect(fs.existsSync(path.join(workspace, '.nexus', 'evil'))).toBe(false)
    releaseCronFireLock(te.token)
  })

  it('持有者为存活的外部进程 → 跳过触发且不写 lastFiredAt', async () => {
    const { spawn } = await import('child_process')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 300))
    writeCrons([everyMinuteEntry('foreign')])
    seedForeignLock('foreign', child.pid!)
    let calls = 0
    registerCronRunner(workspace, async () => { calls++ })
    const fired = await checkAndFire(workspace)
    expect(fired).toEqual([])
    expect(calls).toBe(0)
    expect(readCrons()[0].lastFiredAt).toBeUndefined()
    child.kill()
  })

  it('持有者进程已死 → 接管锁并正常触发', async () => {
    const { spawn } = await import('child_process')
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 500)) // 等子进程退出，pid 复用风险可忽略
    writeCrons([everyMinuteEntry('stale')])
    seedForeignLock('stale', child.pid!)
    let calls = 0
    registerCronRunner(workspace, async () => { calls++ })
    const fired = await checkAndFire(workspace)
    expect(fired).toEqual(['stale'])
    expect(calls).toBe(1)
    expect(readCrons()[0].lastFiredAt).toBeTruthy()
  })
})

describe('checkAndFire 合并保存 — 防复活', () => {
  it('触发期间任务被外部删除 → 不复活；期间新增的任务保留且不误触发', async () => {
    writeCrons([everyMinuteEntry('doomed'), everyMinuteEntry('keep')])
    let calls = 0
    registerCronRunner(workspace, async (_prompt, _schedule, entry) => {
      calls++
      if (entry?.id === 'doomed') {
        // 模拟另一实例/用户在 run 期间删除 doomed、新增 fresh
        writeCrons([everyMinuteEntry('keep'), everyMinuteEntry('fresh')])
      }
    })
    const fired = await checkAndFire(workspace)
    expect(fired.sort()).toEqual(['doomed', 'keep'])
    expect(calls).toBe(2)
    const after = readCrons()
    const ids = after.map((c) => c.id)
    expect(ids).toContain('fresh')
    expect(ids).not.toContain('doomed')
    // keep 仍被本次触发落盘 lastFiredAt（去重语义保持）
    expect(after.find((c) => c.id === 'keep')?.lastFiredAt).toBeTruthy()
    // fresh 是触发开始后新增的，本次不触发
    expect(after.find((c) => c.id === 'fresh')?.lastFiredAt).toBeUndefined()
  })

  it('无触发时不写盘', async () => {
    writeCrons([{ ...everyMinuteEntry('x'), paused: true }])
    registerCronRunner(workspace, async () => {})
    const fired = await checkAndFire(workspace)
    expect(fired).toEqual([])
    expect(readCrons()[0].lastFiredAt).toBeUndefined()
  })
})
