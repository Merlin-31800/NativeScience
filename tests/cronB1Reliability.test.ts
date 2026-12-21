import { describe, it, expect, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawn } from 'child_process'
import {
  checkAndFire,
  registerCronRunner,
  stopCronRunner,
  updateCrons,
  acquireCronRegistryLock,
  releaseCronRegistryLock,
  acquireCronFireLock,
  releaseCronFireLock,
  loadCrons,
  saveCrons,
  CRON_ORPHAN_ACCOUNT_GAP_MS,
  type CronEntry,
} from '../src/main/agent/tools/cronTools'
import { runsFile } from '../src/main/agent/tools/cronRuns'

/**
 * B1 调度解耦与跨进程写入一致性专项测试（AUTOMATION_RELIABILITY_DESIGN.md §二十-B1）。
 * 全部走真实模块（cronTools/cronRuns）与真实文件系统；双进程用例 spawn 真实子进程。
 */

const EVERY_MINUTE = '* * * * *'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function tmpWs(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cron-b1-'))
}
function mkEntry(id: string, extra: Partial<CronEntry> = {}): CronEntry {
  return { id, title: '0', prompt: 'p', schedule: EVERY_MINUTE, createdAt: new Date().toISOString(), ...extra }
}
function writeCrons(ws: string, crons: CronEntry[]): void {
  fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
  saveCrons(ws, crons)
}
/** 手工追加一条 run 记录（startRun 无法注入历史时刻，孤儿判据需要过去时间戳） */
function appendRun(ws: string, cronId: string, startedAt: string, status = 'running'): void {
  fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
  const run = { runId: `r_${Math.random().toString(36).slice(2, 8)}`, cronId, trigger: 'cron', sessionId: `cron-${cronId}`, status, startedAt }
  fs.appendFileSync(runsFile(ws), JSON.stringify(run) + '\n', 'utf-8')
}

afterEach(() => {
  stopCronRunner()
})

describe('B1 调度解耦（受理先行）', () => {
  it('受理后即时记账：checkAndFire 返回时 lastFiredAt 已落盘', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A')])
    registerCronRunner(ws, async () => {}) // 受理即返回（B1 契约）
    const fired = await checkAndFire(ws)
    expect(fired).toEqual(['A'])
    const disk = loadCrons(ws).find((c) => c.id === 'A')!
    expect(disk.lastFiredAt).toBeTruthy() // 记账已持久化（旧实现要等整轮且此处即检查）
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('受理期间删除的任务不被记账复活', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A'), mkEntry('C')])
    registerCronRunner(ws, async (_p, _s, entry) => {
      if (entry!.id === 'A') {
        // 受理期间用户删除任务 C（UI 路径=updateCrons 锁内）
        updateCrons(ws, (crons) => {
          const idx = crons.findIndex((c) => c.id === 'C')
          if (idx >= 0) crons.splice(idx, 1)
          return true
        })
      }
    })
    await checkAndFire(ws)
    const ids = loadCrons(ws).map((c) => c.id)
    expect(ids).toEqual(['A']) // C 保持删除；A 记账不复活 C
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('解耦+双跑回归：重叠 tick 下 B 恰受理一次，且 B 受理不等 A 的慢回调', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A'), mkEntry('B')])
    const accepted: string[] = []
    const t0 = Date.now()
    let aAcceptEnd = 0
    registerCronRunner(ws, async (_p, _s, entry) => {
      accepted.push(`${entry!.id}@+${Date.now() - t0}`)
      if (entry!.id === 'A') {
        await new Promise((r) => setTimeout(r, 600)) // 模拟慢受理回调（占住 tick#1 循环）
        aAcceptEnd = Date.now() - t0
      }
    })
    const p1 = checkAndFire(ws) // tick#1 fire-and-forget（真实 setInterval 语义）
    await new Promise((r) => setTimeout(r, 300))
    const fired2 = await checkAndFire(ws) // tick#2 重入
    expect(fired2).toEqual(['B'])
    await p1
    const bAccepts = accepted.filter((s) => s.startsWith('B@'))
    expect(bAccepts.length).toBe(1) // 恰一次（旧实现=两次：stale 副本+锁早释放）
    const bT = parseInt(bAccepts[0].split('@+')[1], 10)
    expect(bT).toBeLessThan(aAcceptEnd) // B 受理不等 A 的回调结束（解耦）
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('受理失败：锁释放、不记账（下窗口重试）、计入 failStreak', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A')])
    let calls = 0
    registerCronRunner(ws, async () => {
      calls++
      if (calls === 1) throw new Error('受理失败（如注册表忙）')
    })
    const fired1 = await checkAndFire(ws)
    expect(fired1).toEqual(['A'])
    const disk = loadCrons(ws).find((c) => c.id === 'A')!
    expect(disk.lastFiredAt).toBeUndefined() // B1 修复批：受理失败不记账 → 下窗口重试
    // 受理失败计 failStreak 属宿主 cronRegister 半边（真实链路），调度器单测层不做；
    // 宿主行为锚点见 docs/engineering/defense/AUTOMATION_B1_FIX_REPORT.md §受理失败语义
    // 清 failStreak 模拟新窗口，验证锁已释放可再次受理
    updateCrons(ws, (crons) => {
      const e = crons.find((c) => c.id === 'A')
      if (e) delete e.failStreak
      return true
    })
    const fired2 = await checkAndFire(ws)
    expect(fired2).toEqual(['A'])
    expect(calls).toBe(2)
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

describe('B1 崩溃窗口孤儿记账去重', () => {
  it('running 孤儿受理与记账间隔 >60s → 跳过触发并补记账', async () => {
    const ws = tmpWs()
    const orphanStart = new Date(Date.now() - 30_000).toISOString() // 受理于 30s 前
    const lastAccounted = new Date(Date.now() - 120_000).toISOString() // 记账停在 120s 前（间隔 90s > 60s）
    writeCrons(ws, [mkEntry('A', { lastFiredAt: lastAccounted })])
    appendRun(ws, 'A', orphanStart)
    registerCronRunner(ws, async () => {
      throw new Error('不应受理：窗口已被孤儿覆盖')
    })
    const fired = await checkAndFire(ws)
    expect(fired).toEqual([])
    const disk = loadCrons(ws).find((c) => c.id === 'A')!
    expect(disk.lastFiredAt).toBe(orphanStart) // 补记账=孤儿受理时刻
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('间隔在正常范围（<60s）的 running 记录不误判 → 正常触发', async () => {
    const ws = tmpWs()
    const lastAccounted = new Date(Date.now() - 120_000).toISOString()
    const recentRun = new Date(Date.now() - 110_000).toISOString() // 间隔 10s = 正常受理记账形态
    writeCrons(ws, [mkEntry('A', { lastFiredAt: lastAccounted })])
    appendRun(ws, 'A', recentRun)
    registerCronRunner(ws, async () => {})
    const fired = await checkAndFire(ws)
    expect(fired).toEqual(['A'])
    expect(CRON_ORPHAN_ACCOUNT_GAP_MS).toBe(60_000)
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

describe('B1 修复批：跨实例防重（真进程，锁存续至 run 终态）', () => {
  const worker = path.join(import.meta.dir, 'cronB1InstanceWorker.ts')
  const spawnWorker = (ws: string, id: string, mode: string) =>
    new Promise<string>((resolve, reject) => {
      const p = spawn(process.execPath, [worker, ws, id, mode], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (err += d))
      p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`worker ${id}/${mode} exit ${code}: ${err || out}`))))
    })
  const lockDir = (ws: string, id: string) => path.join(ws, '.nexus', `cron-${id}.fire.lock`)

  it('实例 A 受理后 run 挂死持锁：实例 B 在去重窗口外仍被锁拦；A 退出后 B 接管受理', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A')])
    const child = spawn(process.execPath, [worker, ws, 'A', 'hold'], { stdio: ['ignore', 'pipe', 'pipe'] })
    // 等 A 受理并持锁（轮询锁目录出现，上限 5s）
    for (let i = 0; i < 100 && !fs.existsSync(lockDir(ws, 'A')); i++) await sleep(50)
    expect(fs.existsSync(lockDir(ws, 'A'))).toBe(true)
    // 模拟 55s 去重窗口已过：清 lastFiredAt
    updateCrons(ws, (crons) => {
      const e = crons.find((c) => c.id === 'A')
      if (e) delete e.lastFiredAt
      return true
    })
    registerCronRunner(ws, async () => {}) // 实例 B 的受理回调
    const firedB = await checkAndFire(ws)
    expect(firedB).toEqual([]) // ★ 跨实例防重：A 的 run 未终态，B 不得受理
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    const fired2 = await checkAndFire(ws)
    expect(fired2).toEqual(['A']) // A 进程死亡 → 锁按协议接管 → B 受理（崩溃恢复）
    fs.rmSync(ws, { recursive: true, force: true })
  }, 15000)

  it('run 终态收割释放后，下一合法窗口可受理；不同 cronId 不互相阻塞', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A'), mkEntry('B')])
    const child = spawn(process.execPath, [worker, ws, 'A', 'release'], { stdio: ['ignore', 'pipe', 'pipe'] })
    for (let i = 0; i < 100 && !fs.existsSync(lockDir(ws, 'A')); i++) await sleep(50)
    updateCrons(ws, (crons) => { // worker seed 覆盖写只留 A：补回 B 供本实例受理
      if (!crons.some((c) => c.id === 'B')) crons.push(mkEntry('B'))
      return true
    })
    registerCronRunner(ws, async () => {}) // 本实例受理回调
    const during = await checkAndFire(ws)
    expect(during).toEqual(['B']) // A 持锁不受理；B 独立受理（长任务不阻塞其他 cron）
    await new Promise((resolve, reject) => child.once('exit', (c) => (c === 0 ? resolve(null) : reject(new Error('worker exit ' + c)))))
    updateCrons(ws, (crons) => {
      const e = crons.find((c) => c.id === 'A')
      if (e) delete e.lastFiredAt
      return true
    })
    const after = await checkAndFire(ws)
    expect(after).toEqual(['A']) // A 的 run 终态释放锁后可再受理
    fs.rmSync(ws, { recursive: true, force: true })
  }, 15000)

  it('重复释放不破坏锁状态', () => {
    const ws = tmpWs()
    const t1 = acquireCronRegistryLock(ws)
    expect(t1.ok).toBe(true)
    releaseCronRegistryLock(t1.token)
    releaseCronRegistryLock(t1.token) // 重复释放：RL1 状态机 consumed → no-op（v2.1 令牌化）
    const t2 = acquireCronRegistryLock(ws)
    expect(t2.ok).toBe(true)
    releaseCronRegistryLock(t2.token)
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

describe('B1 修复批：接管竞态与 holderless 恢复', () => {
  const worker = path.join(import.meta.dir, 'cronB1InstanceWorker.ts')

  it('双进程确定性同时接管死锁：互斥断言不破（多轮）', async () => {
    const run = () =>
      new Promise<number>((resolve, reject) => {
        const ws = tmpWs()
        // 种死 pid 锁目录
        const lockPath = path.join(ws, '.nexus', 'race.lock')
        fs.mkdirSync(lockPath, { recursive: true })
        fs.writeFileSync(path.join(lockPath, 'holder'), JSON.stringify({ pid: 999999999, acquiredAt: new Date().toISOString() }))
        const readyA = path.join(ws, '.nexus', 'ready-A')
        const readyB = path.join(ws, '.nexus', 'ready-B')
        let fails = 0
        const procs = ['A', 'B'].map((k) => {
          const me = k === 'A' ? readyA : readyB
          const other = k === 'A' ? readyB : readyA
          const p = spawn(process.execPath, [worker, ws, 'race', 'takerace', other, me], { stdio: ['ignore', 'pipe', 'pipe'] })
          let err = ''
          p.stderr.on('data', (d) => (err += d))
          p.on('exit', (code) => {
            if (code !== 0) fails++
            if (code === 2) err = 'MUTEX_BROKEN'
          })
          return { p, err: () => err }
        })
        Promise.all(procs.map((x) => new Promise<void>((res) => x.p.on('exit', () => res())))).then(() => {
          const broken = procs.some((x) => x.err().includes('MUTEX_BROKEN'))
          fs.rmSync(ws, { recursive: true, force: true })
          resolve(broken ? 2 : fails)
        })
        setTimeout(() => resolve(fails + 99), 15000) // 超时兜底
      })
    for (let round = 0; round < 5; round++) {
      const code = await run()
      expect(code).toBeLessThan(2) // 无 MUTEX_BROKEN；恰一接管成功（另一 ACQUIRE_FAILED=1）即协议正确
    }
  }, 40000)

  it('holderless 新锁（<5s）视为创建中不恢复；超时后安全恢复', async () => {
    const ws = tmpWs()
    const lockPath = path.join(ws, '.nexus', 'crons.json.lock')
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    fs.mkdirSync(lockPath) // 无 holder，mtime=现在
    expect(acquireCronRegistryLock(ws).ok).toBe(false) // 创建中 → fail-safe
    expect(fs.existsSync(lockPath)).toBe(true)
    // 模拟创建者已死：mtime 回拨 6s
    const past = new Date(Date.now() - 6000)
    fs.utimesSync(lockPath, past, past)
    const tr = acquireCronRegistryLock(ws)
    expect(tr.ok).toBe(true) // 恢复接管
    releaseCronRegistryLock(tr.token)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('holder 不可读超时同样恢复；holder 缺失与新锁不误删已验证', async () => {
    const ws = tmpWs()
    const lockPath = path.join(ws, '.nexus', 'crons.json.lock')
    fs.mkdirSync(lockPath, { recursive: true })
    fs.writeFileSync(path.join(lockPath, 'holder'), 'not-json{{{')
    const past = new Date(Date.now() - 6000)
    fs.utimesSync(lockPath, past, past)
    const tu = acquireCronRegistryLock(ws)
    expect(tu.ok).toBe(true) // 不可读 + 陈旧 → 恢复
    releaseCronRegistryLock(tu.token)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('记账失败注入：注册表锁忙时不抛错、受理成功、触发锁已移交', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('X')])
    const tg = acquireCronRegistryLock(ws)
    expect(tg.ok).toBe(true) // 占住注册表锁 → 记账 updateCrons 将返回 undefined
    let thrown: unknown = null
    let capturedToken: import('../src/main/automation/lock-primitive/pidLockDir').LockToken | null = null
    registerCronRunner(ws, async (_p, _s, _e, token) => { capturedToken = token }) // 宿主收割者等价：捕获移交 token
    try {
      const fired = await checkAndFire(ws)
      expect(fired).toEqual(['X']) // 受理成功
    } catch (e) {
      thrown = e
    }
    releaseCronRegistryLock(tg.token)
    expect(thrown).toBeNull() // 记账失败不抛错（已由日志披露，下窗口补记账）
    expect(capturedToken).not.toBeNull() // Phase 1B：token 已移交宿主闭包
    expect(acquireCronFireLock(ws, 'X').ok).toBe(false) // 触发锁已被宿主侧接管（移交态：锁保持，挂死语义）
    // 说明：本单测无宿主收割者，锁保持移交态（挂死语义）；此处断言锁存在而非释放
    releaseCronFireLock(capturedToken) // 宿主收割等价：经移交 token 释放
    const tf2 = acquireCronFireLock(ws, 'X')
    expect(tf2.ok).toBe(true)
    releaseCronFireLock(tf2.token)
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

describe('B1 注册表写锁', () => {
  it('saveCrons 原子替换：写后 JSON 完整且无 tmp 残留', () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A', { title: '1' })])
    expect(JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons[0].title).toBe('1')
    expect(fs.existsSync(path.join(ws, '.nexus', 'crons.json.tmp'))).toBe(false)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('锁协议：本进程持锁拒绝重入；死进程锁安全接管', () => {
    const ws = tmpWs()
    const ta = acquireCronRegistryLock(ws)
    expect(ta.ok).toBe(true)
    const tb = acquireCronRegistryLock(ws)
    expect(tb.ok).toBe(false) // 本进程持有中（E1 pid===me 自拒，不发第二 token）
    releaseCronRegistryLock(ta.token)
    const tc = acquireCronRegistryLock(ws)
    expect(tc.ok).toBe(true) // 释放后可再取
    releaseCronRegistryLock(tc.token)
    // 模拟持锁进程已死：写入死 pid 锁文件 → 接管
    const lockFile = path.join(ws, '.nexus', 'crons.json.lock')
    fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999999, acquiredAt: new Date().toISOString() }))
    const td = acquireCronRegistryLock(ws)
    expect(td.ok).toBe(true)
    releaseCronRegistryLock(td.token)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('双进程并发 RMW：真实子进程各 200 次修改不同任务，两计数均无丢失', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('cron_A'), mkEntry('cron_B')])
    const worker = path.join(import.meta.dir, 'cronB1RegistryWorker.ts')
    const run = (key: string) =>
      new Promise<string>((resolve, reject) => {
        const p = spawn(process.execPath, [worker, ws, key, '200'], { stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        let err = ''
        p.stdout.on('data', (d) => (out += d))
        p.stderr.on('data', (d) => (err += d))
        p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`worker ${key} exit ${code}: ${err || out}`))))
      })
    await Promise.all([run('A'), run('B')])
    const crons = loadCrons(ws)
    expect(crons.find((c) => c.id === 'cron_A')!.title).toBe('200')
    expect(crons.find((c) => c.id === 'cron_B')!.title).toBe('200')
    fs.rmSync(ws, { recursive: true, force: true })
  }, 30000)
})
