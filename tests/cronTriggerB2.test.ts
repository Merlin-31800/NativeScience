/**
 * Phase 1B Batch 2 定向测试：真实宿主等价生命周期 + 跨进程双 cron + SIGKILL 恢复闭环。
 * 全部真实 OS 进程 + 真实文件系统；等价边界=cronTriggerB2Worker.ts 头注释（submitCronRun 属宿主重依赖）。
 */
import { describe, expect, it } from 'bun:test'
import { spawn, spawnSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { isPidAlive } from '../src/main/automation/lock-primitive/pidLockDir'
import { updateCrons } from '../src/main/agent/tools/cronTools'

const worker = path.join(import.meta.dir, 'cronTriggerB2Worker.ts')
const base = path.join(import.meta.dir, '.tmp', 'p1b-b2')

function spawnWorker(args: string[]) {
  const p = spawn(process.execPath, [worker, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', (d) => (out += String(d)))
  p.stderr.on('data', (d) => (err += String(d)))
  const to = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, 90000)
  const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    p.on('exit', (code) => { clearTimeout(to); resolve({ code, out, err }) })
  })
  return {
    done,
    kill: () => {
      try {
        clearTimeout(to)
        if (process.platform === 'win32' && p.pid) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true })
        else p.kill('SIGKILL')
      } catch {}
    }
  }
}
function waitFile(p: string, timeoutMs = 60000): void {
  const dl = Date.now() + timeoutMs
  while (!fs.existsSync(p)) {
    if (Date.now() > dl) throw new Error('barrier timeout: ' + p)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
}
function fireLockDir(ws: string, cronId: string): string {
  const safe = cronId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(ws, '.nexus', `cron-${safe}.fire.lock`)
}
function lockState(dir: string): 'GONE' | 'EMPTY' | 'NOTEMPTY' | 'UNKNOWN' {
  try { return fs.readdirSync(dir).length === 0 ? 'EMPTY' : 'NOTEMPTY' } catch (err: any) {
    return err?.code === 'ENOENT' ? 'GONE' : 'UNKNOWN'
  }
}
function holderUuid(ws: string, cronId: string): string | null {
  try { return JSON.parse(fs.readFileSync(path.join(fireLockDir(ws, cronId), 'holder'), 'utf-8')).uuid } catch { return null }
}
function freshWs(name: string): string {
  const ws = path.join(base, name)
  fs.rmSync(ws, { recursive: true, force: true })
  fs.mkdirSync(ws, { recursive: true })
  return ws
}
function writeCrons(ws: string, cronId: string | string[], lastFiredAt?: string): void {
  fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
  const crons = (Array.isArray(cronId) ? cronId : [cronId]).map((id) => {
    const e: any = { id, title: id, prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() }
    if (lastFiredAt) e.lastFiredAt = lastFiredAt
    return e
  })
  fs.writeFileSync(path.join(ws, '.nexus', 'crons.json'), JSON.stringify({ crons }, null, 2))
}

describe('Phase 1B Batch 2：触发锁真实生命周期', () => {
  it('C1 done 正常完成（resolve）：受理移交 → 持锁期他进程不可接管 → done.then 释放 → 他进程可接管', async () => {
    const ws = freshWs('c1')
    writeCrons(ws, 'phase1b', new Date(Date.now() - 120000).toISOString())
    const ready = path.join(ws, 'ready'), settle = path.join(ws, 'settle'), marker = path.join(ws, 'marker')
    const w = spawnWorker([ws, 'hostcycle', ready, settle, marker, 'phase1b'])
    waitFile(ready)
    const uuid = holderUuid(ws, 'phase1b')
    expect(uuid).not.toBeNull() // A 已受理并持锁
    // 异步完成前：他进程探针不可接管（holder-alive 拒绝）
    const probeOut = path.join(ws, 'probe.out')
    const probe = spawnWorker([ws, 'probe', 'phase1b', probeOut])
    await probe.done
    expect(fs.readFileSync(probeOut, 'utf-8')).toBe('rejected') // 活锁保护
    // done 正常完成（resolve）→ done.then 经 token 释放
    fs.writeFileSync(settle, 'resolve')
    waitFile(marker)
    expect(fs.readFileSync(marker, 'utf-8')).toBe('released-ok')
    expect(lockState(fireLockDir(ws, 'phase1b'))).toBe('GONE') // 终态：锁已释放
    const wr = await w.done
    expect(wr.out).toContain('HOSTCYCLE_DONE kind=resolve lock=GONE')
    // 释放后他进程可接管受理
    const p2 = spawnWorker([ws, 'probe', 'phase1b', path.join(ws, 'probe2.out')])
    await p2.done
    expect(fs.readFileSync(path.join(ws, 'probe2.out'), 'utf-8')).toContain('acquired')
  }, 120000)

  it('C2 done 异常完成（reject）：done.catch 等价路径释放，终态一致', async () => {
    const ws = freshWs('c2')
    writeCrons(ws, 'phase1b', new Date(Date.now() - 120000).toISOString())
    const ready = path.join(ws, 'ready'), settle = path.join(ws, 'settle'), marker = path.join(ws, 'marker')
    const w = spawnWorker([ws, 'hostcycle', ready, settle, marker, 'phase1b'])
    waitFile(ready)
    expect(holderUuid(ws, 'phase1b')).not.toBeNull()
    fs.writeFileSync(settle, 'reject')
    waitFile(marker)
    expect(fs.readFileSync(marker, 'utf-8')).toBe('released-reject') // done.catch 等价路径
    expect(lockState(fireLockDir(ws, 'phase1b'))).toBe('GONE') // 终态与正常完成一致
    await w.done
  }, 120000)

  it('A1 跨进程双 cron 并发：双 worker 独立持锁、独立释放、互不阻塞', async () => {
    const ws = freshWs('a1')
    // P2-1：父进程单次写双条目（worker 见 preExisting 跳过覆写，启动期零写竞争）。
    // checkAndFire 单 pass 受理全部到期 cron——B 须先带 lastFiredAt 屏蔽（55s 去重），
    // 否则 A 的 pass 会在 B worker 启动前把 B 的锁也取走（实测 3/15 跨取竞争）。
    writeCrons(ws, ['A', 'B'])
    updateCrons(ws, (fresh) => {
      const b = fresh.find((c) => c.id === 'B')
      if (!b) return false
      b.lastFiredAt = new Date().toISOString()
      return true
    })
    const readyA = path.join(ws, 'readyA'), goA = path.join(ws, 'goA'), relA = path.join(ws, 'relA')
    const goB = path.join(ws, 'goB'), relB = path.join(ws, 'relB')
    const wa = spawnWorker([ws, 'singlehold', 'A', readyA, goA, relA])
    waitFile(readyA) // A 已受理持锁；其 pass 快照中 B 仍屏蔽，整轮不会再触碰 B 锁
    // 经注册表锁清 B 屏蔽（与 A 的记账 RMW 串行化）后再派 B：B 的 pass 里 A 已持锁必被 holder-alive 拒
    const shieldDeadline = Date.now() + 10000
    let cleared: boolean | undefined
    while ((cleared = updateCrons(ws, (fresh) => {
      const b = fresh.find((c) => c.id === 'B')
      if (!b) return false
      delete b.lastFiredAt
      return true
    })) === undefined && Date.now() < shieldDeadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
    expect(cleared).toBe(true)
    const readyB = path.join(ws, 'readyB')
    const wb = spawnWorker([ws, 'singlehold', 'B', readyB, goB, relB])
    waitFile(readyB)
    // 双持并存：两把触发锁互不干扰
    expect(lockState(fireLockDir(ws, 'A'))).toBe('NOTEMPTY')
    expect(lockState(fireLockDir(ws, 'B'))).toBe('NOTEMPTY')
    // A 释放后 B 仍持（独立性）
    fs.writeFileSync(goA, '1')
    waitFile(relA)
    expect(lockState(fireLockDir(ws, 'A'))).toBe('GONE')
    expect(lockState(fireLockDir(ws, 'B'))).toBe('NOTEMPTY')
    // B 释放
    fs.writeFileSync(goB, '1')
    waitFile(relB)
    expect(lockState(fireLockDir(ws, 'B'))).toBe('GONE')
    await Promise.all([wa.done, wb.done])
  }, 120000)

  it('B1 SIGKILL 恢复闭环：持锁进程死亡 → 他实例接管受理 → 新 token 正常释放', async () => {
    const ws = freshWs('b1')
    writeCrons(ws, 'phase1b', new Date(Date.now() - 120000).toISOString())
    const ready = path.join(ws, 'ready'), go = path.join(ws, 'go'), marker = path.join(ws, 'marker')
    const victim = spawnWorker([ws, 'singlehold', 'phase1b', ready, go, marker])
    waitFile(ready)
    const deadUuid = holderUuid(ws, 'phase1b')
    expect(deadUuid).not.toBeNull()
    victim.kill() // SIGKILL：token 随进程消亡，holder 残留（死亡 pid）
    // Windows pid 复用会让死 pid 短暂判活 → 恢复者会被 holder-alive 正确拒绝（协议行为非缺陷）
    // → 轮询确认 victim pid 真死后再派恢复者（有界 10s，超时如实失败并给出诊断）
    const vp = victim.pid
    const pdl = Date.now() + 10000
    while (isPidAlive(vp)) { if (Date.now() > pdl) throw new Error('victim pid ' + vp + ' 仍判活（pid 复用），恢复者将被 holder-alive 拒绝'); await new Promise((r) => setTimeout(r, 20)) }
    await new Promise((r) => setTimeout(r, 50))
    expect(holderUuid(ws, 'phase1b')).toBe(deadUuid) // 残留 holder 仍在（等待 RECOVER_DEAD 接管）
    // 他实例经死亡接管链（RV→R1→RV2→R2→rmdir→重建）受理同 cron
    const rec = spawnWorker([ws, 'singlehold', 'phase1b', path.join(ws, 'ready2'), go, marker])
    waitFile(path.join(ws, 'ready2'))
    const newUuid = holderUuid(ws, 'phase1b')
    expect(newUuid).not.toBeNull()
    expect(newUuid).not.toBe(deadUuid) // 新 owner
    // 旧 token（随死进程消亡）无从释放；新 token 正常释放
    fs.writeFileSync(go, '1')
    waitFile(marker)
    expect(lockState(fireLockDir(ws, 'phase1b'))).toBe('GONE')
    await rec.done
  }, 120000)

  it('DUP done 重复完成通知：RL1 no-op，不伤害新 owner', async () => {
    const ws = freshWs('dup')
    const r = await spawnWorker([ws, 'dupsettle']).done
    expect(r.code).toBe(0)
    expect(r.out).toContain('DUPSETTLE_OK holderMatch=true')
  }, 120000)
})
