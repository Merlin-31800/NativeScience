/**
 * Phase 1B Batch 1 定向测试：Cron 触发锁 token 化接入（真实入口 checkAndFire，进程内 + 确定性文件屏障）。
 * entry.ts done.then/catch 的异步完成路径与 SIGKILL 恢复属 Batch 2 多进程集成范围（报告 §9 声明）。
 */
import { describe, expect, it } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import { spawn } from 'child_process'
import {
  acquireCronFireLock,
  releaseCronFireLock,
  registerCronRunner,
  checkAndFire,
  updateCrons,
  type CronEntry,
} from '../src/main/agent/tools/cronTools'
import { createRequire } from 'module'
import type { LockToken } from '../src/main/automation/lock-primitive/pidLockDir'
const reqFs = createRequire(import.meta.url)('fs')
const worker = path.join(import.meta.dir, 'cronRegistryLockWorker.ts')

const ws = path.join(import.meta.dir, '.tmp', 'p1b-b1')
const lockDir = path.join(ws, '.nexus', 'cron-phase1b.fire.lock')
const barrier = path.join(import.meta.dir, '.tmp', 'p1b-b1-barrier')

function seed(ws: string, lastFiredAt?: string): void {
  // 夹具直写文件（不走 updateCrons）：锁忙会让 updateCrons 静默返回 undefined，夹具不确定性已实测坑
  const e: CronEntry = { id: 'phase1b', title: 'p1b', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() }
  const entry = lastFiredAt ? ({ ...e, lastFiredAt } as CronEntry) : e
  fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
  fs.writeFileSync(path.join(ws, '.nexus', 'crons.json'), JSON.stringify({ crons: [entry] }, null, 2))
}
function lockEmpty(): boolean {
  try { return fs.readdirSync(lockDir).length === 0 } catch { return true }
}
function spawnWorker2(ws: string, mode: string, arg2?: string, arg3?: string) {
  const p = spawn(process.execPath, [worker, ws, mode, arg2, arg3].filter(Boolean), { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', (d) => (out += String(d)))
  p.stderr.on('data', (d) => (err += String(d)))
  const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    p.on('exit', (code) => resolve({ code, out, err }))
  })
  return { done }
}
function holderUuid(): string {
  return JSON.parse(fs.readFileSync(path.join(lockDir, 'holder'), 'utf-8')).uuid
}
function waitFile(p: string, timeoutMs = 15000): void {
  const dl = Date.now() + timeoutMs
  while (!fs.existsSync(p)) {
    if (Date.now() > dl) throw new Error('barrier timeout: ' + p)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
}

describe('Phase 1B Batch 1：触发锁 token 化（真实入口 checkAndFire）', () => {
  it('F1 正常触发：受理成功 → token 移交宿主闭包 → holder 存在；经 token 释放后目录清空', async () => {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    seed(ws)
    let captured: LockToken | null = null
    registerCronRunner(ws, async (_p, _s, _e, token) => { captured = token }) // 宿主收割者等价
    const fired = await checkAndFire(ws)
    expect(fired).toEqual(['phase1b'])
    expect(captured).not.toBeNull()
    expect(holderUuid()).toBe((captured as LockToken).uuid) // 所有权移交：holder 与宿主 token 一致
    releaseCronFireLock(captured as LockToken) // 宿主收割等价释放
    expect(lockEmpty()).toBe(true) // 目录清空
    const t2 = acquireCronFireLock(ws, 'phase1b')
    expect(t2.ok).toBe(true) // 释放后可再取
    releaseCronFireLock(t2.token)
  }, 30000)

  it('F2 fresh-dedup：barrier 确定性命中 → finally 释放（B1 :359 泄漏修复）', async () => {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(barrier, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })
    fs.mkdirSync(barrier, { recursive: true })
    seed(ws, new Date(Date.now() - 120000).toISOString())
    // 屏障只能跨进程（同进程同步屏障会饿死轮询）：worker 持锁停在 fresh-read 前屏障，父进程窗内补记账
    const w = spawnWorker2(ws, 'freshdedup', barrier, 'phase1b')
    waitFile(path.join(barrier, 'acquired-phase1b'))
    updateCrons(ws, (crons) => {
      const mine = crons.find((c) => c.id === 'phase1b')
      if (mine) mine.lastFiredAt = new Date().toISOString()
      return Boolean(mine)
    })
    fs.writeFileSync(path.join(barrier, 'go-phase1b'), '1')
    const r = await w.done
    expect(r.out).toContain('FIRED []') // fresh-dedup 命中，未触发
    expect(r.out).toContain('LOCKSTATE GONE') // ★ BLOCK-1 修复：终态断言改查真实触发锁 cron-phase1b.fire.lock（已释放删除）
    try { fs.rmSync(ws, { recursive: true, force: true }); fs.rmSync(barrier, { recursive: true, force: true }) } catch {}
  }, 30000)

  it('F3 受理失败（callback 同步抛错）：所有权仍 local → finally 释放', async () => {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    seed(ws)
    registerCronRunner(ws, async () => { throw new Error('submit failed') })
    const fired = await checkAndFire(ws)
    expect(fired).toEqual(['phase1b']) // 受理失败仍计入 fired（既有语义）
    expect(lockEmpty()).toBe(true) // 受理失败 → 立即释放
  }, 30000)

  it('F2R 泄漏态红对照：新断言捕获泄漏（旧注册表锁口径恒真对比）', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1b-f2red')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    fs.mkdirSync(path.join(ws, '.nexus', 'crons.json.lock'), { recursive: true }) // 旧口径检的注册表锁目录（空）
    seed(ws, new Date(Date.now() - 120000).toISOString())
    const barrier = path.join(import.meta.dir, '.tmp', 'p1b-f2red-barrier')
    fs.mkdirSync(barrier, { recursive: true })
    // 泄漏构造：父进程持有触发锁不释放（真实触发锁协议，非 mock）
    const leak = acquireCronFireLock(ws, 'phase1b')
    expect(leak.ok).toBe(true)
    const w = spawnWorker2(ws, 'freshdedup', barrier, 'phase1b')
    const r = await w.done
    expect(r.out).toContain('FIRED []') // worker acquire 失败（父进程活持有）→ 未触发
    expect(r.out).toContain('LOCKSTATE NOTEMPTY') // ★ 新断言在泄漏态为 NOTEMPTY=false（必红，红对照成立）
    const oldStyleVacuous = (() => { try { return fs.readdirSync(path.join(ws, '.nexus', 'crons.json.lock')).length === 0 } catch { return true } })()
    expect(oldStyleVacuous).toBe(true) // 旧口径同一泄漏态下仍报 true（恒真实证）
    releaseCronFireLock(leak.token) // 清理泄漏态
    try { fs.rmSync(ws, { recursive: true, force: true }); fs.rmSync(barrier, { recursive: true, force: true }) } catch {}
  }, 30000)

  it('F5 旧 token 迟到释放不伤新 owner（holder uuid 断言）', async () => {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    seed(ws)
    let captured: LockToken | null = null
    registerCronRunner(ws, async (_p, _s, _e, token) => { captured = token })
    await checkAndFire(ws)
    releaseCronFireLock(captured as LockToken) // 旧 owner 正常释放
    const t2 = acquireCronFireLock(ws, 'phase1b')
    expect(t2.ok).toBe(true) // 新 owner
    releaseCronFireLock(captured as LockToken) // 旧 token 迟到二次释放：RL1 consumed → no-op
    expect(holderUuid()).toBe(t2.token.uuid) // 新 owner holder 字节无损
    releaseCronFireLock(t2.token)
  }, 30000)

  it('E4 孤儿分支：补记账生效 + 触发锁 finally 释放（终态断言）', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1b-e4')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    seed(ws) // lastFiredAt 缺失 → lastAccounted=0
    // 孤儿 fixture：runs.jsonl 中 status=running 且 startedAt 早于 now-60s（GAP=60s）
    const startedAt = new Date(Date.now() - 90000).toISOString()
    fs.writeFileSync(path.join(ws, '.nexus', 'runs.jsonl'), JSON.stringify({ runId: 'r1', cronId: 'phase1b', status: 'running', startedAt }) + '\n')
    registerCronRunner(ws, async () => { throw new Error('orphan 分支不得进入 callback') })
    const fired = await checkAndFire(ws)
    expect(fired).toEqual([]) // 孤儿分支：跳过受理
    const crons = JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons as Array<any>
    expect(crons.find((c) => c.id === 'phase1b')?.lastFiredAt).toBe(startedAt) // 补记账生效（分支确实执行）
    expect(lockEmpty()).toBe(true) // ★ E4：触发锁经 finally 释放（终态=目录不存在）
  }, 30000)

  it('E5 孤儿记账 EISDIR 注入：异常传播 + token 不泄漏 + 原数据不破坏', async () => {
    const ws = path.join(import.meta.dir, '.tmp', 'p1b-e5')
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    seed(ws) // lastFiredAt 缺失 → lastAccounted=0
    const startedAt = new Date(Date.now() - 90000).toISOString()
    fs.writeFileSync(path.join(ws, '.nexus', 'runs.jsonl'), JSON.stringify({ runId: 'r1', cronId: 'phase1b', status: 'running', startedAt }) + '\n')
    fs.mkdirSync(path.join(ws, '.nexus', 'crons.json.tmp'), { recursive: true }) // 真实 FS 注入：saveCrons 写 tmp → EISDIR
    let threw = false
    try {
      await checkAndFire(ws) // 孤儿记账抛错 → 冲出 checkAndFire（既有传播语义）→ finally 释放
    } catch {
      threw = true
    }
    expect(threw).toBe(true) // 记账异常显式传播（不吞）
    expect(lockEmpty()).toBe(true) // ★ E5：token 经 finally 释放，无泄漏（终态=目录不存在）
    const crons = JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons as Array<any>
    expect(crons.find((c) => c.id === 'phase1b')?.lastFiredAt).toBeUndefined() // 记账未落盘（原数据未破坏）
    fs.rmSync(path.join(ws, '.nexus', 'crons.json.tmp'), { recursive: true, force: true }) // 清理注入对象
  }, 30000)

  it('F6 updateCrons 记账抛错（已移交态）：token 不被原调用方消费，宿主持有', async () => {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    seed(ws)
    let captured: LockToken | null = null
    registerCronRunner(ws, async (_p, _s, _e, token) => { captured = token })
    // 真实 FS 注入：saveCrons 的 tmp 落点预建为目录 → 写入时 EISDIR 抛错（不 mock，不 patch fs）
    fs.mkdirSync(path.join(ws, '.nexus', 'crons.json.tmp'), { recursive: true })
    let threw = false
    try {
      await checkAndFire(ws) // 已移交态下记账抛错 → 异常冲出（既有传播语义），token 归宿主
    } catch {
      threw = true
    }
    expect(threw).toBe(true) // 记账异常显式传播（不吞）
    expect(captured).not.toBeNull()
    expect(holderUuid()).toBe((captured as LockToken).uuid) // 移交态保持：原调用方未消费令牌
    releaseCronFireLock(captured as LockToken) // 宿主收割等价释放
    expect(lockEmpty()).toBe(true)
  }, 30000)
})
