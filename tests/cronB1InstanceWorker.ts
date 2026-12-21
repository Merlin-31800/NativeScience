/**
 * B1 修复批跨实例测试 worker（非 *.test.ts，bun test 不扫描）。
 * hold：受理后触发锁移交本进程且 run 永不终态（模拟挂死 run 的锁存续），进程保活待父进程 kill。
 * release：受理后 500ms 模拟 run 终态收割释放锁，随后退出。
 * takerace：与另一进程以文件屏障同时接管同一死 pid 锁，锁内 marker 互斥断言（exit 2=MUTEX_BROKEN）。
 * 用法：bun tests/cronB1InstanceWorker.ts <ws> <cronId|lockName> <mode>
 */
import * as fs from 'fs'
import * as path from 'path'
import { checkAndFire, registerCronRunner, stopCronRunner, acquireCronRegistryLock, releaseCronRegistryLock, releaseCronFireLock, loadCrons, saveCrons, type CronEntry } from '../src/main/agent/tools/cronTools'

const [ws, id, mode] = process.argv.slice(2)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  if (mode === 'takerace') {
    const lockPath = path.join(ws, '.nexus', `${id}.lock`)
    const other = process.argv[5] // 对方 ready 标记（argv: bun script ws id mode other me）
    const me = process.argv[6]
    // 屏障：双方各自确认死锁可见后写 ready，等对方 ready 再同时 acquire
    fs.writeFileSync(me, '1')
    while (!fs.existsSync(other)) await sleep(2)
    const t = acquireCronRegistryLock(ws)
    if (!t.ok) {
      console.log('ACQUIRE_FAILED')
      process.exit(1)
    }
    // 锁内互斥断言：对方 marker 若存在 = 双持锁
    const marker = path.join(ws, '.nexus', `in-crit-${me.endsWith('ready-A') ? 'A' : 'B'}`)
    const otherMarker = path.join(ws, '.nexus', `in-crit-${me.endsWith('ready-A') ? 'B' : 'A'}`)
    fs.writeFileSync(marker, '1')
    try {
      if (fs.existsSync(otherMarker)) {
        console.error('MUTEX_BROKEN')
        process.exit(2)
      }
    } finally {
      try { fs.unlinkSync(marker) } catch {}
    }
    releaseCronRegistryLock(t.token)
    console.log('TAKEOVER_OK')
    process.exit(0)
  }
  writeCronsSeed()
  let heldToken: import('../src/main/automation/lock-primitive/pidLockDir').LockToken | null = null
  registerCronRunner(ws, async (_p, _s, _e, token) => { heldToken = token }) // 受理即返回并捕获移交的 token（Phase 1B 契约）
  const fired = await checkAndFire(ws)
  if (!fired.includes(id)) {
    console.log('NOT_FIRED')
    process.exit(1)
  }
  if (mode === 'hold') {
    // run 挂死模拟：done 永不 settle，触发锁存续；进程保活
    setInterval(() => {}, 1000)
  } else {
    // run 终态收割：释放触发锁（宿主 done.then 的等价动作）后退出
    await sleep(300)
    if (!heldToken) { console.log('RELEASE_NO_TOKEN'); process.exit(1) }
    releaseCronFireLock(heldToken) // 宿主收割等价：经移交的 token 释放
    console.log('RELEASED')
    process.exit(0)
  }
}
function writeCronsSeed() {
  // 只保留本 worker 的任务：父实例的其他任务不受本 worker 的 checkAndFire 影响
  const entry: CronEntry = { id, title: '0', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString() }
  fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
  saveCrons(ws, [entry])
}
void main().finally(() => stopCronRunner())
