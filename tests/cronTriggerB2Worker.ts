/**
 * Phase 1B Batch 2 宿主等价生命周期 worker（非 *.test.ts，bun test 不扫描）。
 * 等价边界声明：entry.ts 的 submitCronRun/startRun 属宿主重依赖，本 worker 以受控 done Promise
 * 等价模拟「受理即返回 + run 异步执行 + 终态收割」契约；checkAndFire/registerCronRunner/
 * acquireCronFireLock/releaseCronFireLock 均为真实生产函数。
 * 用法：bun tests/cronTriggerB2Worker.ts <ws> <mode> [args...]
 * hostcycle <ready> <settle> <marker> <cronId>：受理捕获 token → 等 settle 文件（resolve|reject）
 *   → done settle → 经 token 释放 → 写 marker
 * dualhold <readyA> <goB> <relA> <relB>：受理两个 cron（A/B）→ 各捕获 token → 写 readyA
 *   → 等 goA → 释放 A → 写 relA → 等 goB → 释放 B
 * dupsettle：受理 → 释放 → 新 owner 接管 → 旧 token 迟到释放 → 断言新 owner holder 无损
 */
import * as fs from 'fs'
import * as path from 'path'
import { checkAndFire, registerCronRunner, acquireCronFireLock, releaseCronFireLock, stopCronRunner, type CronEntry, type LockToken } from '../src/main/agent/tools/cronTools'

const [ws, mode, ...args] = process.argv.slice(2)
const say = (m: string) => process.stdout.write(m + '\n')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function fireLockDir(cronId: string): string {
  const safe = cronId.replace(/[^a-zA-Z0-9_-]/g, '_') // 与生产 cronLockFile 同款净化
  return path.join(ws, '.nexus', `cron-${safe}.fire.lock`)
}
function lockState(dir: string): 'GONE' | 'EMPTY' | 'NOTEMPTY' | 'UNKNOWN' {
  try { return fs.readdirSync(dir).length === 0 ? 'EMPTY' : 'NOTEMPTY' } catch (err: any) {
    return err?.code === 'ENOENT' ? 'GONE' : 'UNKNOWN'
  }
}
function writeCrons(cronIds: string[], lastFiredAt?: string): void {
  fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
  const crons = cronIds.map((id) => {
    const e: CronEntry = { id, title: id, prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() }
    return lastFiredAt ? ({ ...e, lastFiredAt } as CronEntry) : e
  })
  fs.writeFileSync(path.join(ws, '.nexus', 'crons.json'), JSON.stringify({ crons }, null, 2))
}

async function main(): Promise<number> {
  switch (mode) {
    case 'hostcycle': {
      const [ready, settle, marker, cronId] = args
      let held: LockToken | null = null
      registerCronRunner(ws, async (_p, _s, e, token) => {
        held = token
        fs.writeFileSync(ready, '1') // 受理即返回（entry 契约）：token 移交本闭包
      })
      const fired = await checkAndFire(ws)
      if (!fired.includes(cronId) || !held) { say('HOSTCYCLE_NOT_FIRED'); return 1 }
      say('ACCEPTED uuid=' + held.uuid)
      // 宿主等价：受理返回后 run 异步执行，done settle 由外部文件控制
      const dl = Date.now() + 60000
      while (!fs.existsSync(settle)) { if (Date.now() > dl) { say('SETTLE_TIMEOUT'); return 2 } await sleep(10) }
      const kind = fs.readFileSync(settle, 'utf-8').trim()
      const done = kind === 'reject' ? Promise.reject(new Error('run failed')) : Promise.resolve('ok')
      void done.then(() => {
        releaseCronFireLock(held!) // entry.ts cronRegister done.then 等价
        fs.writeFileSync(marker, 'released-ok')
      }, () => {
        releaseCronFireLock(held!) // entry.ts cronRegister done.catch 等价
        fs.writeFileSync(marker, 'released-reject')
      })
      const dl2 = Date.now() + 60000
      while (!fs.existsSync(marker)) { if (Date.now() > dl2) { say('MARKER_TIMEOUT'); return 3 } await sleep(10) }
      say('HOSTCYCLE_DONE kind=' + kind + ' lock=' + lockState(fireLockDir(cronId)))
      stopCronRunner()
      process.exit(0)
    }
    case 'dualhold': {
      const [readyA, goA, relA, goB, relB] = args
      const tokens = new Map<string, LockToken>()
      registerCronRunner(ws, async (_p, _s, e, token) => { tokens.set(e.id, token) })
      const fired = await checkAndFire(ws)
      if (!fired.includes('A') || !fired.includes('B')) { say('DUAL_NOT_FIRED ' + JSON.stringify(fired)); return 1 }
      const dl = Date.now() + 60000
      while (!fs.existsSync(goA)) { if (Date.now() > dl) { say('GOA_TIMEOUT'); return 2 } await sleep(10) }
      releaseCronFireLock(tokens.get('A')!) // 先释放 A
      fs.writeFileSync(relA, '1')
      // 等 goB（父进程在「A 已释放、B 仍持」窗口做独立性断言）
      while (!fs.existsSync(goB)) { if (Date.now() > dl) { say('GOB_TIMEOUT'); return 2 } await sleep(10) }
      releaseCronFireLock(tokens.get('B')!)
      fs.writeFileSync(relB, '1')
      return 0
    }
    case 'singlehold': {
      // B2-B：单 cron 持锁/释放 worker（SIGKILL 恢复闭环用）
      const [cronId, ready, go, marker] = args
      // P2-1 修复：目标 cron 已存在于夹具时跳过覆写（防双 worker 启动期互相覆写 crons.json）
      let preExisting = false
      try { preExisting = JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons.some((c) => c.id === cronId) } catch {}
      if (!preExisting) writeCrons([cronId])
      let held: LockToken | null = null
      registerCronRunner(ws, async (_p, _s, e, token) => {
        held = token
        fs.writeFileSync(ready, '1')
        // Keep the callback pending after the ready barrier. This models an
        // in-flight accepted run and prevents lastFiredAt accounting before
        // the parent can SIGKILL the owner in the recovery scenario.
        const dl = Date.now() + 60000
        while (!fs.existsSync(go)) {
          if (Date.now() > dl) throw new Error('GO_TIMEOUT')
          await sleep(10)
        }
      })
      const fired = await checkAndFire(ws)
      if (!fired.includes(cronId)) { say('SINGLE_NOT_FIRED'); return 1 }
      releaseCronFireLock(held!)
      fs.writeFileSync(marker, '1')
      return 0
    }
    case 'probe': {
      // 探针：尝试 acquire 指定 cron，落盘结果（不得吞错）
      const [cronId, outFile] = args
      const r = acquireCronFireLock(ws, cronId)
      fs.writeFileSync(outFile, r.ok ? 'acquired:' + r.token.uuid : 'rejected')
      if (r.ok) releaseCronFireLock(r.token) // 探针不长期持锁
      return 0
    }
    case 'dupsettle': {
      writeCrons(['phase1b'])
      const t1 = acquireCronFireLock(ws, 'phase1b')
      if (!t1.ok) { say('DUP_A1_FAILED'); return 1 }
      releaseCronFireLock(t1.token) // 正常释放
      const t2 = acquireCronFireLock(ws, 'phase1b')
      if (!t2.ok) { say('DUP_A2_FAILED'); return 1 }
      releaseCronFireLock(t1.token) // 旧 token 迟到二次释放（模拟 done 重复通知）
      const holder = JSON.parse(fs.readFileSync(path.join(fireLockDir('phase1b'), 'holder'), 'utf-8'))
      const okHolder = holder.uuid === t2.token.uuid
      releaseCronFireLock(t2.token)
      say('DUPSETTLE_OK holderMatch=' + okHolder)
      return okHolder ? 0 : 1
    }
    default:
      say('UNKNOWN_MODE ' + mode)
      return 2
  }
}

main().then((code) => process.exit(code)).catch((err) => { say('WORKER_ERROR ' + String(err && err.stack || err).slice(0, 300)); process.exit(3) })
