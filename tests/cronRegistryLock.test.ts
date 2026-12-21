/**
 * Phase 1A 注册表锁接入验收（真实多进程：spawn 独立 OS 进程，零 Promise 并发模拟）。
 * 覆盖：双进程 RMW 不丢更新 / acquire 失败不进临界区 / 正常释放交接 / 临界区异常释放 /
 *      旧 token 重复释放不伤新 owner / 持有进程 SIGKILL 后按协议恢复 / 活锁不误删。
 */
import { describe, expect, it } from 'bun:test'
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { updateCrons, recordManualFireAccounting, loadCrons, saveCrons, type CronEntry } from '../src/main/agent/tools/cronTools'
import { recordFailureStreak } from '../src/main/agent/tools/cronRuns'

const worker = path.join(import.meta.dir, 'cronRegistryLockWorker.ts')

function spawnWorker(ws: string, mode: string, arg2?: string, arg3?: string) {
  const args = [worker, ws, mode]
  if (arg2 !== undefined) args.push(arg2)
  if (arg3 !== undefined) args.push(arg3)
  const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', (d) => (out += String(d)))
  p.stderr.on('data', (d) => (err += String(d)))
  const to = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, 30000)
  return {
    done: new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      p.on('exit', (code) => { clearTimeout(to); resolve({ code, out, err }) })
    }),
    kill: () => { try { p.kill('SIGKILL') } catch {} },
  }
}

function seedPhase1a(ws: string): void {
  updateCrons(ws, (crons) => {
    if (!crons.find((c) => c.id === 'phase1a')) {
      crons.push({ id: 'phase1a', title: 'p1a', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() } as CronEntry)
    }
  })
}
function readCount(ws: string): number {
  const crons = JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons as Array<any>
  return crons.find((c) => c.id === 'phase1a')?.count ?? 0
}
import { acquireCronRegistryLock, releaseCronRegistryLock } from '../src/main/agent/tools/cronTools'
function holderUuid(ws: string): string {
  return JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json.lock', 'holder'), 'utf-8')).uuid
}

describe('Phase 1A 注册表锁接入（v2.1 原语）', () => {
  it('R1 双进程并发 RMW：更新零丢失', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r1')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const n = 50
    const [a, b] = [spawnWorker(ws, 'rmw', String(n)), spawnWorker(ws, 'rmw', String(n))]
    const [ra, rb] = await Promise.all([a.done, b.done])
    expect(ra.code).toBe(0)
    expect(rb.code).toBe(0)
    expect(readCount(ws)).toBe(n * 2) // 互斥 RMW：恰 100 次自增，零丢失
  }, 30000)

  it('R2 acquire 失败不进临界区 + 正常释放后他人可取', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r2')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const ready = path.join(ws, 'ready'), go = path.join(ws, 'go')
    const holder = spawnWorker(ws, 'hold', ready, go)
    const dl = Date.now() + 15000
    while (!fs.existsSync(ready)) { if (Date.now() > dl) throw new Error('holder not ready'); await new Promise((r) => setTimeout(r, 10)) }
    const fw = await spawnWorker(ws, 'failwrite').done
    expect(fw.out).toContain('UPDATE_UNDEFINED') // 锁被占 → updateCrons 返回 undefined，不写入
    expect(fw.code).toBe(0)
    fs.writeFileSync(go, '1')
    expect((await holder.done).code).toBe(0)
    const nxt = await spawnWorker(ws, 'rmw', '1').done
    expect(nxt.code).toBe(0) // 释放后他人正常 acquire
    expect(readCount(ws)).toBe(1)
  }, 30000)

  it('R3 临界区 fn 抛错：锁经 finally 释放，立即再取成功', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r3')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const r = await spawnWorker(ws, 'throwfn').done
    expect(r.code).toBe(0)
    expect(r.out).toContain('THROW_RELEASED_OK')
  }, 30000)

  it('R4 旧 token 重复释放不破坏新 owner（holder uuid 断言）', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r4')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const r = await spawnWorker(ws, 'dup').done
    expect(r.code).toBe(0)
    expect(r.out).toContain('DUP_OK')
    expect(r.out).not.toContain('DUP_STALE_RELEASED_NEW_OWNER')
  }, 30000)

  it('R5 持有进程 SIGKILL → 其他进程按协议恢复接管', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r5')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const ready = path.join(ws, 'ready')
    const holder = spawnWorker(ws, 'killhold', ready)
    const dl = Date.now() + 15000
    while (!fs.existsSync(ready)) { if (Date.now() > dl) throw new Error('killhold not ready'); await new Promise((r) => setTimeout(r, 10)) }
    expect(holderUuid(ws)).toBeDefined()
    holder.kill()
    await new Promise((r) => setTimeout(r, 150))
    const rec = await spawnWorker(ws, 'rmw', '1').done // 死亡接管链：RV→R1→RV2→R2→R3→重建
    expect(rec.code).toBe(0)
    expect(readCount(ws)).toBe(1)
  }, 30000)

  it('R7 F-1：生产 log sink 实际输出协议事件（WARN release-noop）', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r7')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const captured: string[] = []
    const origWarn = console.warn
    console.warn = (...a: unknown[]) => { captured.push(String(a[0])) }
    try {
      const t = acquireCronRegistryLock(ws)
      expect(t.ok).toBe(true)
      fs.rmSync(path.join(ws, '.nexus', 'crons.json.lock', 'holder')) // 模拟 holder 缺失
      releaseCronRegistryLock((t as any).token) // 生产引擎（F-1 sink）：RL2 ENOENT 重试耗尽 → WARN release-noop
      expect(captured.some((l) => l.includes('cron-lock.release-noop'))).toBe(true) // 事件确实到达日志系统
    } finally {
      console.warn = origWarn
    }
  }, 30000)

  it('R8 F-2：记账 helper 四态——锁忙耗尽/释放后成功/lastFiredAt 落盘', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r8')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const ready = path.join(ws, 'ready'), go = path.join(ws, 'go')
    const holder = spawnWorker(ws, 'hold', ready, go)
    const dl = Date.now() + 15000
    while (!fs.existsSync(ready)) { if (Date.now() > dl) throw new Error('holder not ready'); await new Promise((r) => setTimeout(r, 10)) }
    const write = (crons: CronEntry[]) => { const mine = crons.find((c) => c.id === 'phase1a'); if (mine) (mine as any).lastFiredAt = new Date().toISOString(); return Boolean(mine) }
    expect(recordManualFireAccounting(ws, write, 2, 50)).toBe('busy-exhausted') // 锁忙重试耗尽
    fs.writeFileSync(go, '1')
    await holder.done
    expect(recordManualFireAccounting(ws, write, 2, 50)).toBe('recorded') // 释放后重试成功
    const crons = JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons as Array<any>
    expect(typeof crons.find((c) => c.id === 'phase1a')?.lastFiredAt).toBe('string') // lastFiredAt 落盘=55s 去重锚就位（重复触发保护）
  }, 30000)

  it('R9 F-4：recordFailureStreak 锁忙 WARN 可观测', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r9')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const ready = path.join(ws, 'ready'), go = path.join(ws, 'go')
    const holder = spawnWorker(ws, 'hold', ready, go)
    const dl = Date.now() + 15000
    while (!fs.existsSync(ready)) { if (Date.now() > dl) throw new Error('holder not ready'); await new Promise((r) => setTimeout(r, 10)) }
    const captured: string[] = []
    const origWarn = console.warn
    console.warn = (...a: unknown[]) => { captured.push(String(a[0])) }
    try {
      const r = recordFailureStreak(ws, 'phase1a', false, loadCrons, saveCrons)
      expect(r).toEqual({ failStreak: 0, autoPaused: false }) // 返回形状不变（调用方契约零改动）
      expect(captured.some((l) => l.includes('failStreak 记账失败'))).toBe(true) // WARN 可观测
    } finally {
      console.warn = origWarn
      fs.writeFileSync(go, '1')
    }
    await holder.done
  }, 30000)

  it('R6 活持有者不误删/不接管（holder 字节保持）', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1a-r6')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    seedPhase1a(ws)
    const ready = path.join(ws, 'ready'), go = path.join(ws, 'go')
    const holder = spawnWorker(ws, 'hold', ready, go)
    const dl = Date.now() + 15000
    while (!fs.existsSync(ready)) { if (Date.now() > dl) throw new Error('holder not ready'); await new Promise((r) => setTimeout(r, 10)) }
    const before = holderUuid(ws)
    const failwrite = await spawnWorker(ws, 'failwrite').done
    expect(failwrite.out).toContain('UPDATE_UNDEFINED')
    expect(holderUuid(ws)).toBe(before) // 活 owner holder 字节不变
    fs.writeFileSync(go, '1')
    await holder.done
  }, 30000)
})
