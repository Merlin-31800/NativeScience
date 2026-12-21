// T14 顺序语义矩阵 + §8.3 并发竞态探针（每运行时一份独立进程执行）。
// 用法：<runtime> probe.mjs matrix <parentDir> | probe.mjs race <rounds> <group> <role> <barrierBase>
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { fsSupportProbe } from './.build/pidLockDir.mjs'

const mode = process.argv[2]
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

if (mode === 'matrix') {
  const parent = process.argv[3]
  fs.mkdirSync(parent, { recursive: true })
  const r = fsSupportProbe(parent)
  say({ ev: 'matrix', ...r })
  process.exit(0)
}

if (mode === 'race') {
  const rounds = Number(process.argv[3])
  const group = process.argv[4] // mkdir | link | rename
  const role = process.argv[5]
  const base = process.argv[6]
  let ok = 0, eexist = 0, enoent = 0, other = 0
  for (let i = 0; i < rounds; i++) {
    // 仅 a 方预置本轮竞争源（b 方预写会人为制造 rename 双成功）；预置完成后才写 ready（b 方不得早于预置进入）
    const dir = path.join(base, `r${i}`)
    if (role === 'a') {
      try { fs.mkdirSync(dir) } catch {}
      fs.writeFileSync(path.join(dir, 'src'), 'R' + i)
    }
    fs.writeFileSync(path.join(base, `${i}.${role}.ready`), '1')
    const peer = role === 'a' ? 'b' : 'a'
    while (!fs.existsSync(path.join(base, `${i}.${peer}.ready`))) sleep(2)
    const src = path.join(dir, 'src')
    let res
    try {
      if (group === 'mkdir') {
        fs.mkdirSync(path.join(dir, 'lock'))
        res = 'OK'
      } else if (group === 'link') {
        fs.linkSync(src, path.join(dir, 'holder'))
        res = 'OK'
      } else {
        fs.renameSync(src, path.join(dir, 'moved'))
        res = 'OK'
      }
      ok++
    } catch (err) {
      res = err.code
      if (err.code === 'EEXIST') eexist++
      else if (err.code === 'ENOENT') enoent++
      else other++
    }
    say({ ev: 'round', i, role, group, res })
    fs.writeFileSync(path.join(base, `${i}.${role}.done`), res)
    // 不做轮末清理：目录按轮唯一命名，避免一方清理踩掉另一方下一轮的预置（.tmp 根由 runner 整体删除）
  }
  say({ ev: 'raceSummary', role, group, rounds, ok, eexist, enoent, other })
  process.exit(0)
}
say({ ev: 'error', message: 'unknown mode ' + mode })
process.exit(2)
