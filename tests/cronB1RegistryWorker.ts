/**
 * B1 双进程注册表写锁测试 worker（非 *.test.ts，bun test 不扫描）。
 * 用真实 updateCrons（跨进程锁内 RMW）对同一 crons.json 的各自任务计数；
 * 互斥断言在锁内 fn：进入时写本进程标记并检查对方标记——若对方标记存在，
 * 说明锁协议允许双进程同时处于临界区（互斥失效），留证退出。
 * 用法：bun tests/cronB1RegistryWorker.ts <workspaceRoot> <A|B> <次数>
 */
import * as fs from 'fs'
import * as path from 'path'
import { updateCrons } from '../src/main/agent/tools/cronTools'

const [ws, key, nArg] = process.argv.slice(2)
const n = parseInt(nArg, 10)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const marker = (k: string) => path.join(ws, '.nexus', `in-critical-${k}`)
for (let i = 0; i < n; i++) {
  let r: unknown = undefined
  while (r === undefined) {
    r = updateCrons(ws, (crons) => {
      const other = key === 'A' ? 'B' : 'A'
      fs.writeFileSync(marker(key), String(i))
      try {
        if (fs.existsSync(marker(other))) {
          console.error(`MUTEX_BROKEN at iter ${i}: ${other} marker present while ${key} in critical section`)
          process.exit(2)
        }
      } finally {
        try { fs.unlinkSync(marker(key)) } catch {}
      }
      const e = crons.find((c) => c.id === `cron_${key}`)
      if (!e) return false
      e.title = String((parseInt(e.title, 10) || 0) + 1)
      return true
    })
    if (r === undefined) await sleep(1)
  }
  if (r === false) {
    console.error('TASK_MISSING')
    process.exit(1)
  }
}
console.log('done')
