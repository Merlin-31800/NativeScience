/**
 * Phase 1A 注册表锁验收 worker（非 *.test.ts，bun test 不扫描）。
 * 用法：bun tests/cronRegistryLockWorker.ts <ws> <mode> [arg2] [arg3]
 * rmw <n>            ：updateCrons 计数自增 n 次（RMW 互斥验收）
 * hold <ready> <go>  ：acquire → 写 ready → 等 go → release（占锁交接）
 * failwrite          ：锁被占时 updateCrons 必须返回 undefined（不得进入临界区写）
 * dup                ：旧 token 重复释放不得破坏新 owner（holder uuid 断言）
 * throwfn            ：临界区 fn 抛错 → 锁经 finally 释放 → 立即再 acquire 验证
 * killhold           ：acquire 后保活（父进程 SIGKILL，验收接管链）
 * freshdedup <barrier> <cronId>：checkAndFire fresh-read 前屏障，终态报告触发锁 tri-state（BLOCK-1 修复）
 */
import * as fs from 'fs'
import * as path from 'path'
import { acquireCronRegistryLock, releaseCronRegistryLock, updateCrons, checkAndFire, registerCronRunner, type CronEntry } from '../src/main/agent/tools/cronTools'

const [ws, mode, arg2, arg3] = process.argv.slice(2)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const say = (m: string) => process.stdout.write(m + '\n')

function bump(): void {
  updateCrons(ws, (crons) => {
    let e = crons.find((c) => c.id === 'phase1a')
    if (!e) {
      e = { id: 'phase1a', title: 'p1a', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() } as CronEntry
      crons.push(e)
    }
    ;(e as any).count = ((e as any).count ?? 0) + 1
  })
}

async function main(): Promise<number> {
  switch (mode) {
    case 'rmw': {
      // 锁忙时 updateCrons 按设计返回 undefined（让出），worker 重试直到完成 n 次成功自增
      const n = Number(arg2 ?? '50')
      let done = 0, spins = 0
      while (done < n && spins < n * 60) {
        spins++
        const r = updateCrons(ws, (crons) => {
          let e = crons.find((c) => c.id === 'phase1a')
          if (!e) {
            e = { id: 'phase1a', title: 'p1a', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() } as CronEntry
            crons.push(e)
          }
          ;(e as any).count = ((e as any).count ?? 0) + 1
          return e
        })
        if (r !== undefined) done++
        else await sleep(150)
      }
      if (done < n) { say('RMW_INCOMPLETE ' + done + '/' + n); return 1 }
      return 0
    }
    case 'hold': {
      const t = acquireCronRegistryLock(ws)
      if (!t.ok) { say('HOLD_ACQUIRE_FAILED'); return 1 }
      fs.writeFileSync(arg2, '1')
      const dl = Date.now() + 20000
      while (!fs.existsSync(arg3)) { if (Date.now() > dl) { releaseCronRegistryLock(t.token); return 2 } await sleep(5) }
      releaseCronRegistryLock(t.token)
      return 0
    }
    case 'failwrite': {
      const r = updateCrons(ws, (crons) => { crons.push({ id: 'intruder', title: 'x', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() } as CronEntry) })
      if (r === undefined) { say('UPDATE_UNDEFINED'); return 0 }
      say('FAILWRITE_BROKE_MUTEX'); return 1
    }
    case 'dup': {
      const t1 = acquireCronRegistryLock(ws)
      if (!t1.ok) { say('DUP_A1_FAILED'); return 1 }
      releaseCronRegistryLock(t1.token)
      const t2 = acquireCronRegistryLock(ws)
      if (!t2.ok) { say('DUP_A2_FAILED'); return 1 }
      releaseCronRegistryLock(t1.token) // 旧 token 迟到二次释放：RL1 consumed → no-op
      const holder = JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json.lock', 'holder'), 'utf-8'))
      if (holder.uuid !== t2.token.uuid) { say('DUP_STALE_RELEASED_NEW_OWNER'); return 1 }
      releaseCronRegistryLock(t2.token)
      say('DUP_OK')
      return 0
    }
    case 'throwfn': {
      try {
        updateCrons(ws, () => { throw new Error('boom') })
        say('THROW_NOT_PROPAGATED'); return 1
      } catch { /* updateCrons 语义：fn 抛错经 finally 释放后向上传播 */ }
      const t = acquireCronRegistryLock(ws)
      if (!t.ok) { say('THROW_LOCK_NOT_RELEASED'); return 1 }
      releaseCronRegistryLock(t.token)
      say('THROW_RELEASED_OK')
      return 0
    }
    case 'freshdedup': {
      // T-fresh-dedup-exit：worker 端 §8.1 屏障钩子（env 门控）——同进程同步屏障无法跨 await，必须跨进程
      // BLOCK-1 修复：终态改查真实触发锁路径 cron-<sanitized cronId>.fire.lock（arg3=cronId），tri-state 报告
      process.env.NEXUS_CRON_BARRIER_DIR = arg2
      registerCronRunner(ws, async (_p, _s, _e, token) => { say('RUNNER-REACHED-UNEXPECTED') }) // 未注册 runner 时 checkAndFire 直接返回，屏障不可达
      const fired = await checkAndFire(ws)
      const safe = String(arg3 ?? '').replace(/[^a-zA-Z0-9_-]/g, '_') // 与生产 cronLockFile 同款净化
      const fireLockDir = path.join(ws, '.nexus', `cron-${safe}.fire.lock`)
      let state = 'UNKNOWN'
      try {
        state = fs.readdirSync(fireLockDir).length === 0 ? 'EMPTY' : 'NOTEMPTY' // 目录存在（无论空否）=锁未完全释放
      } catch (err) {
        state = err && err.code === 'ENOENT' ? 'GONE' : 'UNKNOWN' // 读取失败不能当成已释放
      }
      say('FIRED ' + JSON.stringify(fired) + ' LOCKSTATE ' + state)
      return 0
    }
    case 'killhold': {
      const t = acquireCronRegistryLock(ws)
      if (!t.ok) { say('KILLHOLD_ACQUIRE_FAILED'); return 1 }
      if (arg2) fs.writeFileSync(arg2, '1') // 通知父进程 holder 已就位
      setInterval(() => {}, 1000) // 保活，等待父进程 SIGKILL
      return -1
    }
    default:
      say('UNKNOWN_MODE ' + mode)
      return 2
  }
}
main().then((code) => process.exit(code)).catch((err) => { say('WORKER_ERROR ' + String(err)); process.exit(3) })
