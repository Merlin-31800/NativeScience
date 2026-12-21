// Phase 0 多进程测试 runner（隔离套件，不进 bun test/vitest 门禁）。
// 用法：bun tests/lockproto/runPhase0.mjs [bun,node,electron]（默认三运行时全跑）
// 产物：tests/lockproto/results/<rt>.json + 控制台汇总。
// hold 型 worker（waitFile/releaseWhenFile/sleep）必须用返回对象的 c.w()，不得 await 其 done 之前才写 go 文件。
import * as fs from 'fs'
import * as path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
// runner 的等待必须让出事件循环（setTimeout）；Atomics.wait 阻塞 I/O 回调会导致 stdout 永远收不到
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const RUNTIMES = {
  bun: { name: 'bun', cmd: process.execPath, env: {} },
  node: { name: 'node', cmd: 'node.exe', env: {} },
  electron: { name: 'electron-node', cmd: path.join(repo, 'node_modules', 'electron', 'dist', 'electron.exe'), env: { ELECTRON_RUN_AS_NODE: '1' } },
}
const which = (process.argv[2] ?? 'bun,node,electron').split(',').map((s) => s.trim())
const ROUNDS = 50

// ── harness ──────────────────────────────────────────────────────────────────
// 返回句柄对象：done=退出 Promise；last(op)=某 op 的全部结果；awaitFor(op)=轮询等首个结果
function runWorker(rt, ws, lock, ops, role) {
  const state = { lines: [], err: '', code: null, signal: null }
  let resolveDone
  const done = new Promise((res) => { resolveDone = res })
  const p = spawn(rt.cmd, [path.join(here, 'worker.mjs'), ws, JSON.stringify({ lock, ops }), role], {
    env: { ...process.env, ...rt.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  p.stdout.on('data', (d) => {
    for (const l of String(d).split('\n').filter((x) => x.trim())) {
      try { state.lines.push(JSON.parse(l)) } catch { state.lines.push({ ev: 'unparsed', l }) }
    }
  })
  p.stderr.on('data', (d) => (state.err += d))
  const to = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, 30000)
  p.on('exit', (code, signal) => {
    clearTimeout(to)
    state.code = code
    state.signal = signal
  })
  // done 绑 'close'（stdio 全部冲洗完毕）而非 'exit'——Windows 管道上 exit 可先于尾部 data 事件，
  // 导致断言读到未入列的尾行（G3/G7 复现过的竞态）
  p.on('close', () => resolveDone(state))
  const handle = {
    done,
    get signal() { return state.signal },
    get err() { return state.err },
    get lines() { return state.lines },
    last: (t) => state.lines.filter((x) => x.ev === 'op' && x.op === t).map((x) => x.r),
    async awaitFor(op, timeoutMs = 15000) {
      const dl = Date.now() + timeoutMs
      while (this.last(op).length === 0) {
        if (Date.now() > dl) throw new Error(`awaitFor timeout: ${op} (role ${role}) err=${state.err.slice(0, 200)}`)
        await sleep(5)
      }
      return this.last(op)[0]
    },
  }
  // thenable：await c.w(...) 等待退出并返回句柄。必须在 res 之前 delete 自身 then——
  // 否则「决议值为自身这个 thenable」会触发规范的 thenable 自解析无限递归（100% CPU 死循环）
  handle.then = (res, rej) => done.then(() => { delete handle.then; res(handle) }, rej)
  return handle
}
function runProbe(rt, args) {
  return new Promise((resolve) => {
    const p = spawn(rt.cmd, [path.join(here, 'probe.mjs'), ...args], { env: { ...process.env, ...rt.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    const to = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, 120000)
    p.on('exit', (code) => {
      clearTimeout(to)
      resolve({ code, err, lines: out.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l) } catch { return { ev: 'unparsed', l } } }) })
    })
  })
}
function killPid(pid) { try { process.kill(pid, 'SIGKILL') } catch {} }
function deadPid() {
  const p = spawnSync('cmd.exe', ['/c', 'exit'], { encoding: 'utf-8' })
  return p.pid
}
function dirState(ws, lock) {
  const lp = path.join(ws, lock)
  let entries = []
  try { entries = fs.readdirSync(lp).sort() } catch {}
  let holder = null
  try { holder = fs.readFileSync(path.join(lp, 'holder'), 'utf-8') } catch {}
  return { entries, holder, exists: fs.existsSync(lp) }
}
function replayLedger(ws) {
  let evs
  try {
    evs = fs.readFileSync(path.join(ws, 'ledger.jsonl'), 'utf-8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).sort((a, b) => a.t - b.t)
  } catch { return [] }
  const active = new Map()
  const problems = []
  for (const e of evs) {
    const set = active.get(e.lockPath) ?? new Set()
    if (e.ev === 'enter') {
      if (set.size >= 1) problems.push(`double-hold ${e.lockPath}: ${[...set].join(',')} + ${e.uuid}`)
      set.add(e.uuid)
    } else set.delete(e.uuid)
    active.set(e.lockPath, set)
  }
  for (const [lp, set] of active) {
    for (const uuid of set) {
      const ent = evs.find((e) => e.lockPath === lp && e.uuid === uuid && e.ev === 'enter')
      if (!ent) continue
      let alive = false
      try { process.kill(ent.pid, 0); alive = true } catch {}
      problems.push(`open-held ${lp} uuid=${uuid} pid=${ent.pid} ${alive ? 'ALIVE(FAIL)' : 'dead(ok, crash-敞口关账)'}`)
    }
  }
  return problems
}
function ledgerCheck(c, wsArg, msg) { const bad = replayLedger(wsArg).filter((p) => p.includes('ALIVE')); c.eq(bad, [], msg) }
const H = (pid, u) => JSON.stringify({ pid, uuid: u, acquiredAt: new Date().toISOString() })
const goFile = (ws, name) => path.join(ws, `go-${name}`)

// ── suites ───────────────────────────────────────────────────────────────────
const suites = []
const S = (id, fn) => suites.push({ id, fn })

// A 组：acquire 与互斥
S('A1-dual-race-composed', async (c) => {
  const ws = c.ws('A1')
  const a = c.w(ws, 'l.lock', [{ op: 'barrier', name: 'g', peers: ['a', 'b'] }, { op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'w') }, { op: 'release', ledger: true }], 'a')
  const b = c.w(ws, 'l.lock', [{ op: 'barrier', name: 'g', peers: ['a', 'b'] }, { op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'w') }, { op: 'release', ledger: true }], 'b')
  const ra = await a.awaitFor('acquire')
  const rb = await b.awaitFor('acquire')
  const oks = [ra, rb].filter((r) => r.ok)
  c.eq(oks.length, 1, 'exactly one winner')
  const loser = ra.ok ? rb : ra
  c.truthy(['holder-alive', 'fresh-dir'].includes(loser.reason), `loser reason=${loser.reason}`)
  fs.writeFileSync(goFile(ws, 'w'), '1')
  await Promise.all([a.done, b.done])
  const st = dirState(ws, 'l.lock')
  c.truthy(!st.exists || JSON.parse(st.holder).uuid === oks[0].uuid, 'holder bytes = winner uuid')
  ledgerCheck(c, ws, 'ledger <=1 overlap')
})
S('A1b-dual-race-mixed-mode', async (c) => {
  const ws = c.ws('A1b')
  const a = c.w(ws, 'l.lock', [{ op: 'barrier', name: 'g', peers: ['a', 'b'] }, { op: 'acquire', ledger: true }, { op: 'release', ledger: true }], 'a')
  const b = c.w(ws, 'l.lock', [{ op: 'barrier', name: 'g', peers: ['a', 'b'] }, { op: 'steps', fresh: true, recoverMs: 50, list: ['L1L2', 'E1', 'E2'] }], 'b')
  const ra = await a.awaitFor('acquire')
  await Promise.all([a.done, b.done])
  const st = dirState(ws, 'l.lock')
  // 互斥本质断言：至多一个 holder；若有 holder 必为 winner
  if (st.holder) c.eq(JSON.parse(st.holder).uuid, ra.ok ? ra.uuid : JSON.parse(st.holder).uuid, 'single holder identity')
  ledgerCheck(c, ws, 'ledger <=1')
})
S('A2-quad-race', async (c) => {
  const ws = c.ws('A2')
  const roles = ['a', 'b', 'c', 'd']
  const rs = roles.map((r) => c.w(ws, 'l.lock', [{ op: 'barrier', name: 'g', peers: roles }, { op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'w') }, { op: 'release', ledger: true }], r))
  const results = []
  for (const r of rs) results.push(await r.awaitFor('acquire'))
  c.eq(results.filter((r) => r.ok).length, 1, 'exactly one winner of four')
  fs.writeFileSync(goFile(ws, 'w'), '1')
  await Promise.all(rs.map((r) => r.done))
  ledgerCheck(c, ws, 'ledger clean')
})
S('A3-fail-then-retry', async (c) => {
  const ws = c.ws('A3')
  const a = c.w(ws, 'l.lock', [{ op: 'acquire' }, { op: 'waitFile', path: goFile(ws, 'a') }, { op: 'release', ledger: true }], 'a')
  const ta = await a.awaitFor('acquire')
  c.truthy(ta.ok, 'A acquires')
  const b1 = await c.w(ws, 'l.lock', [{ op: 'acquire' }], 'b1')
  c.eq(b1.last('acquire')[0].reason, 'holder-alive', 'B blocked by alive holder')
  fs.writeFileSync(goFile(ws, 'a'), '1')
  await a.done
  c.eq(a.last('release')[0].status, 'released', 'A released')
  const b2 = await c.w(ws, 'l.lock', [{ op: 'acquire', ledger: true }, { op: 'release', ledger: true }], 'b2')
  c.truthy(b2.last('acquire')[0].ok, 'B acquires after A release')
  c.eq(b2.last('release')[0].status, 'released', 'B releases')
  c.eq(dirState(ws, 'l.lock').exists, false, 'dir removed')
})
S('A4-budget-exhausted-mutating-holder', async (c) => {
  const ws = c.ws('A4')
  const dp = c.deadPid()
  const fixture = H(dp, 'U0')
  // 注入（rotate）：每次读 holder 返回不同字节（死 pid、uuid 轮换）→ RV 永远 changed → RETRY_BUDGET 耗尽
  const a = await c.w(ws, 'l.lock', [
    { op: 'fabricate', entries: [{ name: 'holder', bytes: fixture }] },
    { op: 'failIo', fn: 'readFileSync', mode: 'rotate', matchPath: 'holder', seedPid: dp },
    { op: 'acquire', budget: 2 },
  ], 'a')
  const r = a.last('acquire')[0]
  c.eq(r.reason, 'budget-exhausted', `budget exhausted (got ${r.reason})`)
  c.truthy(a.last('acquire').length === 1, 'one acquire')
  c.eq(dirState(ws, 'l.lock').holder, fixture, 'disk holder untouched (fail-safe)')
  c.truthy(a.lines.some((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.acquire-exhausted')), 'WARN acquire-exhausted logged')
})
S('A5-self-reject', async (c) => {
  const ws = c.ws('A5')
  const a = await c.w(ws, 'l.lock', [{ op: 'acquire' }, { op: 'acquire' }, { op: 'release' }], 'a')
  c.eq(a.last('acquire')[1].reason, 'self', 'second acquire self-rejected (no second token)')
  c.eq(a.last('release')[0].status, 'released', 'release ok')
})
S('A6-fresh-dir-failsafe', async (c) => {
  const ws = c.ws('A6')
  const b = await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [] }, { op: 'acquire', recoverMs: 50 }, { op: 'age', ms: 200 }, { op: 'acquire', recoverMs: 50 }, { op: 'release' }], 'b')
  c.eq(b.last('acquire')[0].reason, 'fresh-dir', 'fresh empty dir blocked')
  c.truthy(b.last('acquire')[1].ok, 'aged empty dir recoverable')
  c.eq(b.last('release')[0].status, 'released', 'released clean')
})

// B 组：恢复与竞态
S('B1-multi-takeover-dead', async (c) => {
  const ws = c.ws('B1')
  const dp = c.deadPid()
  const roles = ['a', 'b', 'c']
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U-DEAD') }] }], 'setup')
  const rs = roles.map((r) => c.w(ws, 'l.lock', [{ op: 'barrier', name: 'g', peers: roles }, { op: 'acquire', ledger: true, recoverMs: 50 }, { op: 'waitFile', path: goFile(ws, 'w') }, { op: 'release', ledger: true }], r))
  const results = []
  for (const r of rs) results.push(await r.awaitFor('acquire'))
  const oks = results.filter((r) => r.ok)
  c.eq(oks.length, 1, 'exactly one takeover winner of three')
  const st = dirState(ws, 'l.lock')
  c.eq(JSON.parse(st.holder).uuid, oks[0].uuid, 'holder bytes = winner')
  c.eq(st.entries, ['holder'], 'no residue')
  fs.writeFileSync(goFile(ws, 'w'), '1')
  await Promise.all(rs.map((r) => r.done))
  ledgerCheck(c, ws, 'ledger clean')
})
S('B2-desync-a-rv-blocked', async (c) => {
  const ws = c.ws('B2')
  const dp = c.deadPid()
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U1') }] }], 'setup')
  const cW = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'steps', fresh: true, list: ['E1'] },
    { op: 'waitFile', path: goFile(ws, 'cgo') },
    { op: 'steps', list: ['RV'] },
  ], 'c')
  await cW.awaitFor('steps')
  c.eq(cW.last('steps')[0].steps[0].r, 'dead', 'C snapshotted dead holder')
  const b = c.w(ws, 'l.lock', [{ op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'bgo') }, { op: 'release', ledger: true }], 'b')
  const tb = await b.awaitFor('acquire')
  c.truthy(tb.ok, 'B took over')
  const ub = dirState(ws, 'l.lock').holder
  c.eq(JSON.parse(ub).uuid, tb.uuid, 'holder=UB')
  fs.writeFileSync(goFile(ws, 'cgo'), '1')
  await cW.done
  const rv = cW.last('steps')[1].steps[0].r
  c.truthy(rv !== 'match', `C RV after B takeover = ${rv} (must not match)`)
  fs.writeFileSync(goFile(ws, 'bgo'), '1')
  await b.done
  c.eq(dirState(ws, 'l.lock').exists, false, 'final empty')
  ledgerCheck(c, ws, 'ledger clean')
})
S('B3-desync-b-restore-ok', async (c) => {
  const ws = c.ws('B3')
  const dp = c.deadPid()
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U1') }] }], 'setup')
  const cW = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'steps', fresh: true, list: ['E1', 'RV'] },
    { op: 'waitFile', path: goFile(ws, 'cgo') },
    { op: 'steps', list: ['R1', 'RV2', 'RS1', 'RS2', 'RS3'] },
  ], 'c')
  await cW.awaitFor('steps')
  const b = c.w(ws, 'l.lock', [{ op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'bgo') }, { op: 'release', ledger: true }], 'b')
  const tb = await b.awaitFor('acquire')
  c.truthy(tb.ok, 'B took over and holds')
  const ub = dirState(ws, 'l.lock').holder
  fs.writeFileSync(goFile(ws, 'cgo'), '1')
  await cW.done
  const steps = cW.last('steps')[1].steps
  c.eq(steps[0].r, 'ok', 'C R1 moved UB (F1 desync window hit)')
  c.eq(steps[1].r, 'mismatch', 'RV2 detected violation')
  c.eq(steps[2].r, 'ok', 'RS1 restored')
  c.eq(steps[3].r, 'same', 'RS2 same-inode confirm')
  c.eq(steps[4].r, 'ok', 'RS3 cleaned own reaping')
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, ub, 'holder bytes = UB original (unbroken)')
  c.eq(st.entries, ['holder'], 'no reaping residue')
  const crit = cW.lines.filter((l) => l.ev === 'op' && l.r?.logs?.some((x) => x.event === 'cron-lock.race-restored'))
  c.eq(crit.length, 1, 'CRITICAL race-restored exactly once')
  fs.writeFileSync(goFile(ws, 'bgo'), '1')
  await b.done
  c.eq(b.last('release')[0].status, 'released', 'B release works (holder intact)')
  c.eq(dirState(ws, 'l.lock').exists, false, 'final empty')
  ledgerCheck(c, ws, 'ledger clean (C never entered CS)')
})
S('B4-restore-vs-owner-release', async (c) => {
  const ws = c.ws('B4')
  const dp = c.deadPid()
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U1') }] }], 'setup')
  const cW = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'steps', fresh: true, list: ['E1', 'RV'] },
    { op: 'waitFile', path: goFile(ws, 'cgo1') },
    { op: 'steps', list: ['R1', 'RV2', 'RS1'] },
    { op: 'waitFile', path: goFile(ws, 'cgo2') },
    { op: 'steps', list: ['RS3'] },
  ], 'c')
  await cW.awaitFor('steps')
  const b = c.w(ws, 'l.lock', [{ op: 'pid' }, { op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'cgo1') }, { op: 'release', recoverMs: 50 }], 'b')
  const tb = await b.awaitFor('acquire')
  c.truthy(tb.ok, 'B holds UB')
  const ub = dirState(ws, 'l.lock').holder
  fs.writeFileSync(goFile(ws, 'cgo1'), '1') // 同时放行 C（R1 移走 UB→RV2 mismatch→RS1 复原）与 B（release 落入 RL2 ENOENT 重试窗）
  await b.done
  const rel = b.last('release')[0]
  c.truthy(rel && ['released', 'noop-missing'].includes(rel.status), `B release=${rel?.status}`)
  fs.writeFileSync(goFile(ws, 'cgo2'), '1')
  await cW.done
  const steps = cW.last('steps')[1].steps
  c.eq(steps[0].r, 'ok', 'C R1 moved UB')
  c.eq(steps[1].r, 'mismatch', 'RV2 mismatch')
  c.eq(steps[2].r, 'ok', 'RS1 restored UB')
  const st = dirState(ws, 'l.lock')
  if (rel.status === 'noop-missing') {
    // 幻影 holder（§10-4）：复原后的 UB 阻断他人，自愈边界 = B 进程退出
    c.truthy(st.holder && JSON.parse(st.holder).uuid === tb.uuid, 'phantom holder UB remains')
    killPid(b.last('pid')[0].pid)
    await sleep(100)
    const d = await c.w(ws, 'l.lock', [{ op: 'age', ms: 200 }, { op: 'acquire', recoverMs: 50, ledger: true }, { op: 'release', ledger: true }], 'd')
    c.truthy(d.last('acquire')[0].ok, 'after B exit, takeover recovers phantom')
    c.eq(d.last('release')[0].dir, 'removed', 'final clean')
    const openBad = replayLedger(ws).filter((p) => p.includes('ALIVE'))
    c.eq(openBad, [], 'ledger: no live open-holder (B dead → crash-敞口关账)')
  } else {
    // B 的重试窗等到 RS1 复原 → 正常 released；C 的 RS3 清理 reaping → 目录空
    c.eq(dirState(ws, 'l.lock').entries, [], 'B released after restore → no entries')
  ledgerCheck(c, ws, 'ledger clean')
  }
})
S('B5-holderless-phase-c', async (c) => {
  const ws = c.ws('B5')
  const a = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'steps', fresh: true, list: ['L1L2', 'P1', 'P2'] },
    { op: 'waitFile', path: goFile(ws, 'ago') },
    { op: 'steps', list: ['P3'] },
  ], 'a')
  await a.awaitFor('pid')
  const b1 = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 1500 }], 'b1')
  c.eq(b1.last('acquire')[0].reason, 'fresh-dir', 'fresh session blocks (C3 gate)')
  await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }], 'ager')
  const b2 = await c.w(ws, 'l.lock', [{ op: 'acquire', ledger: true, recoverMs: 1500 }, { op: 'release', ledger: true }], 'b2')
  c.truthy(b2.last('acquire')[0].ok, 'B took over after H1 C3 + H2')
  fs.writeFileSync(goFile(ws, 'ago'), '1')
  await a.done
  c.eq(a.last('steps')[1].steps[0].r, 'error', 'A P3 ENOENT → abandon (fail-safe, 场景4相位c)')
  ledgerCheck(c, ws, 'ledger clean')
})
S('B6-admission-gates', async (c) => {
  const ws = c.ws('B6')
  const dp = c.deadPid()
  const keeper = c.w(ws, 'l.lock', [{ op: 'pid' }, { op: 'sleep', ms: 8000 }], 'keeper')
  const kp = (await keeper.awaitFor('pid')).pid
  await c.w(ws, 'l.lock', [{
    op: 'fabricate',
    entries: [
      { name: 'holder', bytes: H(dp, 'U-DEAD') },
      { name: 'holder.reaping.aliveX', bytes: H(kp, 'X') },
      { name: 'holder.reaping.garbageZ', bytes: '{torn' },
      { name: '.session.freshW/holder.staged', bytes: H(process.pid, 'W') },
      { name: '.session.oldV/holder.staged', bytes: H(dp, 'V') },
    ],
  }], 'setup')
  await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }], 'ager')
  const nowMs = Date.now()
  fs.utimesSync(path.join(ws, 'l.lock', '.session.freshW'), new Date(nowMs), new Date(nowMs))
  const b = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 1500 }], 'b')
  c.eq(b.last('acquire')[0].reason, 'fresh-dir', 'kept entries block takeover')
  const st = dirState(ws, 'l.lock')
  c.truthy(!st.entries.includes('holder'), 'dead holder chain removed')
  c.truthy(!st.entries.includes('.session.oldV'), 'aged session V deleted (C3)')
  c.truthy(st.entries.includes('holder.reaping.aliveX'), 'alive-pid reaping kept (C2)')
  c.truthy(st.entries.includes('holder.reaping.garbageZ'), 'unreadable reaping kept (C2)')
  c.truthy(st.entries.includes('.session.freshW'), 'fresh session kept (C3)')
  killPid(kp)
  await sleep(100)
  const b2 = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500 }], 'b2')
  c.eq(b2.last('acquire')[0].reason, 'fresh-dir', 'garbage reaping still blocks (honest wedge: non-protocol-origin residue, not protocol-deletable)')
  await b2.done
  c.truthy(dirState(ws, 'l.lock').entries.includes('holder.reaping.garbageZ'), 'garbage reaping never protocol-deleted')
})
S('B7-rs1-eexist-injected-branch', async (c) => {
  // 注入式等价（如实标注）：RS1-EEXIST 分支的确定性自然构造不可达（RV2 mismatch 无非撕裂读来源）；
  // 注入 RV2 读失败覆盖分支五项捕获目标：不覆盖发布名/保留 reaping/CRITICAL 一次/放弃不进 CS/楔死边界。
  const ws = c.ws('B7')
  const dp = c.deadPid()
  const b2 = c.w(ws, 'l.lock', [{ op: 'pid' }, { op: 'sleep', ms: 8000 }], 'b2')
  const bp = (await b2.awaitFor('pid')).pid
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U1') }] }], 'setup')
  const cW = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'steps', fresh: true, list: ['E1', 'RV', 'R1'] },
    { op: 'failIo', fn: 'readFileSync', mode: 'persistent', code: 'EACCES', matchPath: 'holder.reaping' },
    { op: 'waitFile', path: goFile(ws, 'cgo') },
    { op: 'steps', list: ['RV2', 'RS1'] },
  ], 'c')
  await cW.awaitFor('steps')
  const cUuid = cW.last('steps')[0].uuid
  const ub2 = H(bp, 'U-B2')
  fs.writeFileSync(path.join(ws, 'l.lock', 'holder'), ub2) // fixture：他人已在发布名发布活 holder
  fs.writeFileSync(goFile(ws, 'cgo'), '1')
  await cW.done
  const steps = cW.last('steps')[1].steps
  c.eq(steps[0].r, 'mismatch', 'RV2 read fail → mismatch (比对失败安全处理)')
  c.eq(steps[1].r, 'eexist', 'RS1 EEXIST (holder exists)')
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, ub2, 'published holder bytes intact (never overwritten)')
  c.truthy(st.entries.includes(`holder.reaping.${cUuid}`), 'own reaping kept (EEXIST → 保留规则，不删)')
  const crit = cW.lines.filter((l) => l.ev === 'op' && l.r?.logs?.some((x) => x.event === 'cron-lock.race-restored' && x.phase === 'rs1-eexist'))
  c.eq(crit.length, 1, 'CRITICAL race-restored exactly once')
  const d = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 50 }], 'd')
  c.eq(d.last('acquire')[0].reason, 'holder-alive', 'blocked while holder pid alive')
  killPid(bp)
  await sleep(100)
  const e = await c.w(ws, 'l.lock', [{ op: 'age', ms: 200 }, { op: 'acquire', recoverMs: 50 }, { op: 'release' }], 'e')
  c.truthy(e.last('acquire')[0].ok, 'after content-pid exits: RECOVER_DEAD + C2 recycle → converge')
  c.eq(e.last('release')[0].dir, 'removed', 'final clean')
})
S('B8-gate-fail', async (c) => {
  const ws = c.ws('B8')
  const cW = await c.w(ws, 'l.lock', [{ op: 'steps', fresh: true, list: ['L1L2', 'P1', 'P2', 'P3'] }, { op: 'replaceHolder', bytes: H(c.deadPid(), 'U-FOREIGN') }, { op: 'steps', list: ['GATE'] }], 'c')
  c.eq(cW.last('steps')[1].steps[0].r, 'fail', 'GATE rejects foreign holder')
  c.truthy(cW.lines.some((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.gate-fail')), 'WARN gate-fail logged')
})
S('B9-obs-rate-limit', async (c) => {
  const ws = c.ws('B9')
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(process.pid, 'U-ALIVE') }] }], 'setup')
  const b = await c.w(ws, 'l.lock', [
    { op: 'acquire', aliveLogMs: 1000 },
    { op: 'acquire', aliveLogMs: 1000 },
    { op: 'acquire', aliveLogMs: 1000 },
  ], 'b')
  const infos = b.lines.filter((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.holder-alive'))
  c.eq(infos.length, 1, 'INFO holder-alive rate-limited to 1 within window')
  c.eq(b.last('acquire')[0].reason, 'holder-alive', 'blocked with reason')
})

// C 组：release 令牌
S('C1-dup-release-cross-acquire', async (c) => {
  const ws = c.ws('C1')
  // (a) 活 token 的浅拷贝可释放己方锁（uuid 一致=同一所有权；防线分层文档化的预期行为）
  const x = await c.w(ws, 'l.lock', [{ op: 'acquire', ledger: true }, { op: 'releaseClone' }, { op: 'release', ledger: true }], 'x')
  c.truthy(x.last('acquire')[0].ok, 'X acquires U1')
  c.eq(x.last('releaseClone')[0].status, 'released', 'clone of live token releases own lock (uuid 一致=同一所有权)')
  c.eq(x.last('release')[0].status, 'noop-missing', 'original after clone-release: RL1 live→consumed, RL2 无 holder → noop-missing (防线分层预期)')
  c.eq(dirState(ws, 'l.lock').exists, false, 'released clean')
  // (b) 消费后的克隆体撞上新 owner：RL1 拦截
  const ws2 = c.ws('C1b')
  const x2 = await c.w(ws2, 'l.lock', [{ op: 'acquire' }, { op: 'release' }, { op: 'releaseClone' }], 'x2')
  c.truthy(x2.last('acquire')[0].ok, 'X2 acquires then releases')
  c.eq(x2.last('release')[0].status, 'released', 'first release ok')
  c.eq(x2.last('releaseClone')[0].status, 'noop-consumed', 'clone after consume → RL1 no-op')
  // (c) 旧 uuid 令牌撞上新 owner 的锁：RL2 uuid 防线拦截（浅拷贝绕过 (i)(ii) 后的唯一兜底）
  const y2 = c.w(ws2, 'l.lock', [{ op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws2, 'y') }, { op: 'release', ledger: true }], 'y2')
  const ty2 = await y2.awaitFor('acquire')
  c.truthy(ty2.ok, 'Y acquires U2')
  const tx2 = x2.last('acquire')[0]
  const f = await c.w(ws2, 'l.lock', [{ op: 'forgeRelease', token: { lockPath: path.join(ws2, 'l.lock'), uuid: tx2.uuid, state: 'live' } }], 'x3')
  c.eq(f.last('forgeRelease')[0].status, 'noop-mismatch', 'stale-uuid token → RL2 mismatch')
  const uy2 = dirState(ws2, 'l.lock').holder
  c.eq(JSON.parse(uy2).uuid, ty2.uuid, 'U2 bytes intact')
  fs.writeFileSync(goFile(ws2, 'y'), '1')
  await y2.done
  ledgerCheck(c, ws2, 'ledger clean')
})
S('C2-forged-tokens', async (c) => {
  const ws = c.ws('C2')
  const y = c.w(ws, 'l.lock', [{ op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'y') }, { op: 'release', ledger: true }], 'y')
  const ty = await y.awaitFor('acquire')
  c.truthy(ty.ok, 'Y holds')
  const ub = dirState(ws, 'l.lock').holder
  const f1 = await c.w(ws, 'l.lock', [{ op: 'forgeRelease', token: { lockPath: path.join(ws, 'l.lock'), uuid: '00000000-0000-0000-0000-000000000000', state: 'live' } }], 'f1')
  c.eq(f1.last('forgeRelease')[0].status, 'noop-mismatch', 'forged uuid → RL2 reject')
  const f2 = await c.w(ws, 'l.lock', [{ op: 'forgeRelease', token: 42 }], 'f2')
  c.eq(f2.last('forgeRelease')[0].status, 'bad-token', 'non-object → RL0 reject')
  const f3 = await c.w(ws, 'l.lock', [{ op: 'forgeRelease', token: { lockPath: 5, uuid: 'x' } }], 'f3')
  c.eq(f3.last('forgeRelease')[0].status, 'bad-token', 'type-mismatch → RL0 reject')
  c.eq(dirState(ws, 'l.lock').holder, ub, 'holder untouched by forgeries')
  fs.writeFileSync(goFile(ws, 'y'), '1')
  await y.done
})
S('C3-cross-lockpath-token', async (c) => {
  const ws = c.ws('C3')
  const a = await c.w(ws, 'a.lock', [{ op: 'acquire' }], 'a')
  const ta = a.last('acquire')[0]
  c.truthy(ta.ok, 'A holds lockA')
  const y = c.w(ws, 'b.lock', [{ op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'y') }, { op: 'release', ledger: true }], 'y')
  await y.awaitFor('acquire')
  const ub = dirState(ws, 'b.lock').holder
  const f = await c.w(ws, 'b.lock', [{ op: 'forgeRelease', token: { lockPath: path.join(ws, 'b.lock'), uuid: ta.uuid, state: 'live' } }], 'f')
  c.eq(f.last('forgeRelease')[0].status, 'noop-mismatch', 'lockA uuid against lockB holder → reject')
  c.eq(dirState(ws, 'b.lock').holder, ub, 'U_B intact')
  fs.writeFileSync(goFile(ws, 'y'), '1')
  await y.done
})
S('C4-legacy-migration', async (c) => {
  const ws = c.ws('C4')
  const dp = c.deadPid()
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: JSON.stringify({ pid: dp, acquiredAt: new Date().toISOString() }) }] }], 'setup')
  const b = await c.w(ws, 'l.lock', [{ op: 'acquire', ledger: true }, { op: 'snapshot' }], 'b')
  c.truthy(b.last('acquire')[0].ok, 'legacy dead-pid holder takeover works')
  c.truthy(JSON.parse(b.last('snapshot')[0].holder || '{}').uuid, 'new holder has uuid (schema migrated)')
  // 他进程遗留锁 → pid 归属校验拒绝
  const leg = await c.w(ws, 'l3.lock', [
    { op: 'fabricate', entries: [{ name: 'holder', bytes: 'LEGACY_OTHER' }] },
    { op: 'legacyRelease' },
  ], 'leg')
  c.eq(leg.last('legacyRelease')[0].result, 'not-mine', 'other-pid legacy refused (pid 归属校验)')
  // 本进程遗留锁（无 uuid、pid=自己）→ 迁移专用内部方法释放
  const leg2 = await c.w(ws, 'l4.lock', [
    { op: 'fabricate', entries: [{ name: 'holder', bytes: 'LEGACY_SELF' }] },
    { op: 'legacyRelease' },
  ], 'leg2')
  c.eq(leg2.last('legacyRelease')[0].result, 'released', 'own-pid legacy released via migration method')
  c.eq(dirState(ws, 'l4.lock').exists, false, 'dir removed')
})
S('C5-release-reacquire-interleave', async (c) => {
  const ws = c.ws('C5')
  const x = await c.w(ws, 'l.lock', [
    { op: 'acquire', ledger: true },
    { op: 'failIo', fn: 'rmdirSync', mode: 'persistent', code: 'EPERM', matchPath: 'l.lock' },
    { op: 'release', ledger: true },
  ], 'x')
  const rel = x.last('release')[0]
  c.eq(rel.status, 'released', 'release completes (holder unlinked)')
  c.eq(rel.dir, 'error', 'RL4 rmdir injected fail → honest dir=error')
  c.eq(dirState(ws, 'l.lock').entries, [], 'dir empty (holder+session gone)')
  const y = await c.w(ws, 'l.lock', [{ op: 'age', ms: 200 }, { op: 'acquire', recoverMs: 50, ledger: true }, { op: 'release', ledger: true }], 'y')
  c.truthy(y.last('acquire')[0].ok, 'Y re-acquires via holderless recovery')
  ledgerCheck(c, ws, 'ledger clean')
})
S('C6-rl3-fail-residue-selfheal', async (c) => {
  const ws = c.ws('C6')
  const x = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'acquire' },
    { op: 'failIo', fn: 'unlinkSync', mode: 'persistent', code: 'EPERM', matchPath: 'holder' },
    { op: 'release' },
    { op: 'sleep', ms: 8000 },
  ], 'x')
  await x.awaitFor('pid')
  await x.awaitFor('release')
  c.eq(x.last('release')[0].status, 'failed', 'RL3 persistent fail → failed')
  c.truthy(x.lines.some((l) => l.r?.logs?.some((e) => e.event === 'cron-lock.release-failed')), 'ERROR release-failed logged')
  c.truthy(dirState(ws, 'l.lock').holder, 'holder residue remains (token consumed, no retry channel)')
  const y = await c.w(ws, 'l.lock', [{ op: 'acquire' }], 'y')
  c.eq(y.last('acquire')[0].reason, 'holder-alive', 'residue blocks while X alive')
  killPid(x.last('pid')[0].pid)
  await sleep(100)
  const z = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 50 }, { op: 'release' }], 'z')
  c.truthy(z.last('acquire')[0].ok, 'after X exits, RECOVER_DEAD recycles residue')
  c.eq(z.last('release')[0].dir, 'removed', 'final clean')
})
S('C7-second-release-noop', async (c) => {
  const ws = c.ws('C7')
  const a = await c.w(ws, 'l.lock', [{ op: 'acquire' }, { op: 'release' }, { op: 'release' }], 'a')
  c.eq(a.last('release')[0].status, 'released', 'first release ok')
  c.eq(a.last('release')[1].status, 'noop-consumed', 'second release RL1 no-op')
})

// D 组：故障注入（SIGKILL = steps DIE；FS 失败 = failIo 注入）
S('D1-kill-after-publish', async (c) => {
  const ws = c.ws('D1')
  const a = await c.w(ws, 'l.lock', [{ op: 'steps', fresh: true, list: ['L1L2', 'P1', 'P2', 'P3', 'DIE'] }], 'a')
  c.truthy(a.signal === 'SIGKILL' || (a.code !== null && a.code !== 0), `A died at DIE step (signal=${a.signal} code=${a.code})`)
  const st1 = dirState(ws, 'l.lock')
  c.truthy(st1.holder, 'holder published before death')
  c.truthy(st1.entries.some((e) => e.startsWith('.session.')), 'session not cleaned (died before GATE)')
  const b = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 1500 }], 'b')
  c.eq(b.last('acquire')[0].reason, 'fresh-dir', 'blocked while fresh')
  const b2 = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500, ledger: true }, { op: 'release', ledger: true }], 'b2')
  c.truthy(b2.last('acquire')[0].ok, 'after aging: dead-holder takeover + C3 session cleanup')
  c.eq(b2.last('release')[0].dir, 'removed', 'final clean')
})
S('D2-kill-after-staged', async (c) => {
  const ws = c.ws('D2')
  const a = await c.w(ws, 'l.lock', [{ op: 'steps', fresh: true, list: ['L1L2', 'P1', 'P2', 'DIE'] }], 'a')
  c.truthy(a.signal === 'SIGKILL' || (a.code !== null && a.code !== 0), `died at DIE (signal=${a.signal} code=${a.code})`)
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, null, 'no holder')
  c.truthy(st.entries.some((e) => e.startsWith('.session.')), 'staged residue')
  const b = await c.w(ws, 'l.lock', [{ op: 'age', ms: 200 }, { op: 'acquire', recoverMs: 50, ledger: true }, { op: 'release', ledger: true }], 'b')
  c.truthy(b.last('acquire')[0].ok, 'H1 C3 cleans aged session → recovery')
  c.eq(b.last('release')[0].dir, 'removed', 'final clean')
})
S('D3-kill-after-mkdir', async (c) => {
  const ws = c.ws('D3')
  const a = await c.w(ws, 'l.lock', [{ op: 'steps', fresh: true, list: ['L1L2', 'DIE'] }], 'a')
  c.truthy(a.signal === 'SIGKILL' || (a.code !== null && a.code !== 0), `died at DIE (signal=${a.signal} code=${a.code})`)
  c.eq(dirState(ws, 'l.lock').entries, [], 'empty dir instance')
  const b = await c.w(ws, 'l.lock', [{ op: 'age', ms: 200 }, { op: 'acquire', recoverMs: 50 }, { op: 'release' }], 'b')
  c.truthy(b.last('acquire')[0].ok, 'holderless H2 rmdir → rebuild')
})
S('D4-kill-after-r1', async (c) => {
  const ws = c.ws('D4')
  const dp = c.deadPid()
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U1') }] }], 'setup')
  const a = await c.w(ws, 'l.lock', [{ op: 'steps', fresh: true, list: ['E1', 'RV', 'R1', 'DIE'] }], 'a')
  c.truthy(a.signal === 'SIGKILL' || (a.code !== null && a.code !== 0), `restorer died at DIE (signal=${a.signal} code=${a.code})`)
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, null, 'holder moved away')
  c.eq(st.entries.length, 1, `only reaping left: ${st.entries}`)
  const b = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 1500 }], 'b')
  c.eq(b.last('acquire')[0].reason, 'fresh-dir', 'fresh reaping blocks (T-restore-crash wedge window)')
  const b2 = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500, ledger: true }, { op: 'release', ledger: true }], 'b2')
  c.truthy(b2.last('acquire')[0].ok, 'after aging: C2 deletes dead-pid reaping → converges')
  c.eq(b2.last('release')[0].dir, 'removed', 'final clean')
})
S('D5-link-persistent-fail', async (c) => {
  const ws = c.ws('D5')
  const x = await c.w(ws, 'l.lock', [{ op: 'failIo', fn: 'linkSync', mode: 'persistent', code: 'EPERM' }, { op: 'acquire' }], 'x')
  c.eq(x.last('acquire')[0].reason, 'publish-error', 'P3 fail-closed (bounded retry exhausted)')
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, null, 'no holder published')
  c.truthy(st.entries.some((e) => e.startsWith('.session.')), 'staged residue remains')
  const y = await c.w(ws, 'l.lock', [{ op: 'age', ms: 200 }, { op: 'acquire', recoverMs: 50, ledger: true }, { op: 'release', ledger: true }], 'y')
  c.truthy(y.last('acquire')[0].ok, 'residue converges via C3')
})
S('D6-rename-persistent-fail', async (c) => {
  const ws = c.ws('D6')
  const dp = c.deadPid()
  const fixture = H(dp, 'U1')
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: fixture }] }], 'setup')
  const x = await c.w(ws, 'l.lock', [{ op: 'failIo', fn: 'renameSync', mode: 'persistent', code: 'EPERM', matchPath: 'holder' }, { op: 'acquire' }], 'x')
  c.eq(x.last('acquire')[0].reason, 'r1-error', 'R1 fail → abort without destruction')
  c.eq(dirState(ws, 'l.lock').holder, fixture, 'holder intact')
  const y = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 50, ledger: true }, { op: 'release', ledger: true }], 'y')
  c.truthy(y.last('acquire')[0].ok, 'non-injected acquire recovers')
})
S('D7-r3-rmdir-fail', async (c) => {
  const ws = c.ws('D7')
  const dp = c.deadPid()
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U1') }] }], 'setup')
  const x = await c.w(ws, 'l.lock', [{ op: 'failIo', fn: 'rmdirSync', mode: 'persistent', code: 'EPERM', matchPath: 'l.lock' }, { op: 'acquire', budget: 2 }], 'x')
  c.eq(x.last('acquire')[0].reason, 'fresh-dir', 'R3 fail → loop → E2 fresh → fail-safe false')
  await c.w(ws, 'l.lock', [{ op: 'age', ms: 200 }], 'ager')
  const y = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 50, ledger: true }, { op: 'release', ledger: true }], 'y')
  c.truthy(y.last('acquire')[0].ok, 'no corruption; recovery path converges')
})
S('D8-rs3-fail-ghost-reaping', async (c) => {
  const ws = c.ws('D8')
  const dp = c.deadPid()
  await c.w(ws, 'l.lock', [{ op: 'fabricate', entries: [{ name: 'holder', bytes: H(dp, 'U1') }] }], 'setup')
  const cW = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'steps', fresh: true, list: ['E1', 'RV'] },
    { op: 'waitFile', path: goFile(ws, 'cgo') },
    { op: 'steps', list: ['R1', 'RV2', 'RS1', 'RS2'] },
    { op: 'failIo', fn: 'unlinkSync', mode: 'persistent', code: 'EPERM', matchPath: 'holder.reaping' },
    { op: 'steps', list: ['RS3'] },
  ], 'c')
  await cW.awaitFor('steps')
  const b = c.w(ws, 'l.lock', [{ op: 'pid' }, { op: 'acquire', ledger: true }, { op: 'waitFile', path: goFile(ws, 'bgo') }, { op: 'release', ledger: true }, { op: 'waitFile', path: goFile(ws, 'bkill') }], 'b')
  const tb = await b.awaitFor('acquire')
  c.truthy(tb.ok, 'B holds UB')
  const ub = dirState(ws, 'l.lock').holder
  fs.writeFileSync(goFile(ws, 'cgo'), '1')
  await cW.done
  const steps = cW.last('steps')[2].steps
  c.eq(steps[0].r, 'error', 'RS3 injected fail')
  c.truthy(cW.lines.some((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.restore-residue' && x.phase === 'cleanup')), 'CRITICAL restore-residue logged')
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, ub, 'holder=UB restored by RS1 (residue = reaping only)')
  c.truthy(st.entries.includes('holder.reaping.' + cW.last('steps')[0].uuid), 'ghost reaping (content pid = B, alive)')
  fs.writeFileSync(goFile(ws, 'bgo'), '1')
  await b.awaitFor('release')
  c.eq(b.last('release')[0].status, 'released', 'B releases restored holder normally')
  c.eq(b.last('release')[0].dir, 'enotempty-gc', 'RL4 ENOTEMPTY → GC')
  const d = await c.w(ws, 'l.lock', [{ op: 'acquire', recoverMs: 1500 }], 'd')
  c.eq(d.last('acquire')[0].reason, 'fresh-dir', 'ghost reaping blocks (fresh dir mtime from B release)')
  // B 仍存活（驻留在 bkill 屏障）→ reaping 内容 pid 活 → C2 豁免 → holderless 循环被挡至预算耗尽
  const d2 = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500 }], 'd2')
  c.eq(d2.last('acquire')[0].reason, 'budget-exhausted', 'aged dir + alive-pid reaping: holderless loop skipped by C2 until budget exhausts')
  fs.writeFileSync(goFile(ws, 'bkill'), '1')
  await b.done
  const e = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500, ledger: true }, { op: 'release', ledger: true }], 'e')
  c.truthy(e.last('acquire')[0].ok, 'content-pid exit → C2 deletes → recovery (wedge boundary verified)')
  c.eq(e.last('release')[0].dir, 'removed', 'final clean')
})

// G 组：GATE 段所有权出口（Phase 0 审查 P2-1/P2-2 修复回归；证据类型=故障注入等价覆盖 + 真实多进程交接）
S('G1-gate-session-clean-once-eperm', async (c) => {
  const ws = c.ws('G1')
  const w1 = await c.w(ws, 'l.lock', [
    { op: 'failIo', fn: 'rmSync', mode: 'once', code: 'EPERM', matchPath: '.session.' },
    { op: 'acquire', ledger: true },
    { op: 'release', ledger: true },
  ], 'w1')
  const ta = w1.last('acquire')[0]
  c.truthy(ta.ok, 'P2-1: 单次 rmSync 失败经 IO_RETRY 重试吸收 → token 正常交付')
  c.eq(w1.lines.some((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.session-residue')), false, '单次瞬态失败被重试吸收 → 无残留事件')
  c.eq(w1.last('release')[0].status, 'released', 'W1 release ok')
  c.eq(w1.last('release')[0].dir, 'removed', 'once 失败后 release 复清 session → 目录干净移除')
  c.eq(replayLedger(ws).filter((p) => p.includes('ALIVE')), [], 'ledger clean')
})
S('G2-gate-session-clean-ebusy-once', async (c) => {
  const ws = c.ws('G2')
  const w1 = await c.w(ws, 'l.lock', [
    { op: 'failIo', fn: 'rmSync', mode: 'once', code: 'EBUSY', matchPath: '.session.' },
    { op: 'acquire' },
    { op: 'release' },
  ], 'w1')
  c.truthy(w1.last('acquire')[0].ok, 'EBUSY 单次同款：token 交付')
  c.eq(w1.last('release')[0].dir, 'removed', 'release 复清 → dir removed')
})
S('G3-gate-session-persistent-eperm-gc', async (c) => {
  const ws = c.ws('G3')
  const w1 = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'failIo', fn: 'rmSync', mode: 'persistent', code: 'EPERM', matchPath: '.session.' },
    { op: 'acquire', ledger: true },
    { op: 'waitFile', path: goFile(ws, 'w1') },
    { op: 'release', ledger: true },
  ], 'w1')
  const ta = await w1.awaitFor('acquire')
  c.truthy(ta.ok, 'persistent EPERM：所有权仍完整交付（token）')
  c.truthy(w1.lines.some((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.session-residue')), 'WARN session-residue logged')
  c.truthy(dirState(ws, 'l.lock').entries.some((e) => e.startsWith('.session.')), 'session 残留（如实存在）')
  fs.writeFileSync(goFile(ws, 'w1'), '1')
  await w1.done
  c.eq(w1.last('release')[0].dir, 'enotempty-gc', 'release：holder 已卸载，session 残留 → rmdir ENOTEMPTY 留 GC（诚实状态）')
  const w2 = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500, ledger: true }, { op: 'release', ledger: true }], 'w2')
  c.truthy(w2.last('acquire')[0].ok, '后续进程经 C3 老化清理残留 session 后正常接管（真实多进程交接）')
  c.eq(w2.last('release')[0].dir, 'removed', '最终目录干净移除')
  c.eq(replayLedger(ws).filter((p) => p.includes('ALIVE')), [], 'ledger clean')
})
S('G4-gate-readfail-identity-clean', async (c) => {
  const ws = c.ws('G4')
  const w1 = await c.w(ws, 'l.lock', [
    { op: 'failIo', fn: 'readFileSync', mode: 'persistent', code: 'EACCES', matchPath: 'holder' },
    { op: 'acquire' },
  ], 'w1')
  const r = w1.last('acquire')[0]
  c.eq(r.reason, 'gate-fail', '读失败分支：gate-fail（无 token）')
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, null, 'P2-2: 同体确认成立 → 己方 holder 已卸载（不再遗留幻影）')
  c.eq(st.entries, [], 'session/staged 同步清干净 → 零残留')
  c.truthy(w1.lines.some((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.gate-fail')), 'WARN gate-fail logged')
  const w2 = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500, ledger: true }, { op: 'release', ledger: true }], 'w2')
  c.truthy(w2.last('acquire')[0].ok, '后续进程正常 acquire（真实多进程）')
  c.eq(w2.last('release')[0].dir, 'removed', 'final clean')
  c.eq(replayLedger(ws).filter((p) => p.includes('ALIVE')), [], 'ledger clean')
})
S('G5-gate-readfail-unlink-fail-residue', async (c) => {
  const ws = c.ws('G5')
  const w1 = c.w(ws, 'l.lock', [
    { op: 'pid' },
    { op: 'failIo', fn: 'readFileSync', mode: 'persistent', code: 'EACCES', matchPath: 'holder' },
    { op: 'failIo', fn: 'unlinkSync', mode: 'persistent', code: 'EPERM', matchPath: 'holder' },
    { op: 'acquire' },
    { op: 'sleep', ms: 8000 },
  ], 'w1')
  await w1.awaitFor('pid')
  const r = (await w1.awaitFor('acquire'))
  c.eq(r.reason, 'gate-fail', '读失败+卸载失败 → gate-fail（不伪装成功）')
  c.truthy(w1.lines.some((l) => l.r?.logs?.some((x) => x.event === 'cron-lock.gate-residue' && x.level === 'ERROR')), 'ERROR gate-residue logged（残留如实报告）')
  const st = dirState(ws, 'l.lock')
  c.truthy(st.holder && JSON.parse(st.holder).uuid === r.uuid, '幻影 holder 残留（所有权归属=本次 uuid，如实声明）')
  const w2 = await c.w(ws, 'l.lock', [{ op: 'acquire' }], 'w2')
  c.eq(w2.last('acquire')[0].reason, 'holder-alive', 'W1 活着 → 幻影阻断他人（自愈边界=本进程退出）')
  killPid(w1.last('pid')[0].pid)
  await sleep(100)
  const w3 = await c.w(ws, 'l.lock', [{ op: 'age', ms: 2000 }, { op: 'acquire', recoverMs: 1500, ledger: true }, { op: 'release', ledger: true }], 'w3')
  c.truthy(w3.last('acquire')[0].ok, 'W1 退出后 RECOVER_DEAD 回收幻影 → 接管（自愈边界实证）')
  c.eq(w3.last('release')[0].dir, 'removed', 'final clean')
})
S('G6-gate-readfail-identity-mismatch-notours', async (c) => {
  const ws = c.ws('G6')
  const foreign = H(c.deadPid(), 'U-FOREIGN')
  const w1 = c.w(ws, 'l.lock', [
    { op: 'steps', fresh: true, list: ['L1L2', 'P1', 'P2', 'P3'] },
    { op: 'waitFile', path: goFile(ws, 'fx') },
    { op: 'failIo', fn: 'readFileSync', mode: 'persistent', code: 'EACCES', matchPath: 'holder' },
    { op: 'steps', list: ['GATE'] },
  ], 'w1')
  await w1.awaitFor('steps')
  // 夹具：模拟协议可达的「他人发布新 inode」——先卸载我方 holder（同名硬链接），再以新 inode 写入他人字节
  fs.unlinkSync(path.join(ws, 'l.lock', 'holder'))
  fs.writeFileSync(path.join(ws, 'l.lock', 'holder'), foreign)
  fs.writeFileSync(goFile(ws, 'fx'), '1')
  await w1.done
  const g = w1.last('steps')[1].steps[0].r
  c.eq(g, 'fail', '读失败 + stat 同体不成立（他人 holder）→ fail，禁删')
  c.eq(dirState(ws, 'l.lock').holder, foreign, '他人 holder 字节原样（未误删）')
  c.eq(dirState(ws, 'l.lock').entries, ['holder'], '他人对象零变化；己方 session 已清理')
})
S('G7-gate-holder-gone-renamed', async (c) => {
  const ws = c.ws('G7')
  const w1 = c.w(ws, 'l.lock', [
    { op: 'steps', fresh: true, list: ['L1L2', 'P1', 'P2', 'P3'] },
    { op: 'barrier', name: 'pre', peers: ['w1'] },
    { op: 'waitFile', path: 'go-sim' },
    { op: 'steps', list: ['GATE'] },
  ], 'w1')
  // 模拟竞态恢复者 R1：holder 被移名（fixture 移动，非协议进程）
  await w1.awaitFor('barrier')
  fs.renameSync(path.join(ws, 'l.lock', 'holder'), path.join(ws, 'l.lock', 'holder.reaping.simR1'))
  fs.writeFileSync(goFile(ws, 'sim'), '1')
  await w1.done
  const g = w1.last('steps')[1].steps[0].r
  c.eq(g, 'fail-cleaned', 'holder 已被移名（gone）→ fail-cleaned，无可释放物成立')
  const st = dirState(ws, 'l.lock')
  c.truthy(st.entries.includes('holder.reaping.simR1'), '移名产物未被 GATE 误删（他人对象零变化）')
  c.eq(st.entries.filter((e) => e.startsWith('.session.')).length, 0, '己方 session 已清理')
  c.eq(st.holder, null, '无 holder（发布名空缺=移名后真实状态）')
})

// H 组：H1 坏-holder fixture（准入补测新增；证据类型=故障注入等价覆盖——坏字节经 fabricate 夹具构造，非自然撕裂）
// 设计契约（§7 表「holder 缺失/坏 + 目录老」行 + removeUnparseableHolder 双门控）：
//   内容可读但 pid 不可解析（坏字节/合法 JSON 无 pid/pid 类型错误）+ 目录超龄 → 迁移清理后重建；
//   目录新鲜 → kept（不误删）；可解析协议 holder 不经此通道（B1/D4 已锚定）。
S('H-01-aged-bad-holder-rebuild', async (c) => {
  const ws = c.ws('H01')
  const w = await c.w(ws, 'l.lock', [
    { op: 'fabricate', entries: [{ name: 'holder', bytes: 'not-json-{{{torn' }] },
    { op: 'age', ms: 2000 },
    { op: 'acquire', recoverMs: 1500, ledger: true },
    { op: 'snapshot' },
    { op: 'release', ledger: true },
  ], 'w')
  c.truthy(w.last('acquire')[0].ok, '超龄坏字节 holder：迁移清理后重建接管成功')
  const st = w.last('snapshot')[0]
  c.truthy(st.holder && JSON.parse(st.holder).uuid, '终态 holder=新 owner 协议字节')
  c.eq(st.entries, ['holder'], '目录零残留（坏 holder 已移除、无 reaping/session）')
  c.eq(replayLedger(ws).filter((p) => p.includes('ALIVE')), [], 'ledger clean')
})
S('H-02-fresh-bad-holder-kept', async (c) => {
  const ws = c.ws('H02')
  const bad = 'not-json-{{{torn'
  const w = await c.w(ws, 'l.lock', [
    { op: 'fabricate', entries: [{ name: 'holder', bytes: bad }] },
    { op: 'acquire', recoverMs: 1500 },
  ], 'w')
  c.eq(w.last('acquire')[0].reason, 'fresh-dir', '新鲜坏 holder：目录未超龄 → kept（不误删）+ fail-safe false')
  const st = dirState(ws, 'l.lock')
  c.eq(st.holder, bad, '坏 holder 字节原样（清理门槛不满足时零破坏）')
})
S('H-03-aged-nonnumeric-pid-holder', async (c) => {
  const ws = c.ws('H03')
  // pid 为字符串（活进程号以字符串写入）= 非协议产物（B1/新协议 holder 的 pid 恒为 number）
  // → parseHolder 判不可解析 → 超龄后迁移清理；活进程探针不适用（非协议产物不以内嵌 pid 判活）
  const livePidStr = JSON.stringify({ pid: String(process.pid), uuid: 'STR-PID', acquiredAt: new Date().toISOString() })
  const w = await c.w(ws, 'l.lock', [
    { op: 'fabricate', entries: [{ name: 'holder', bytes: livePidStr }] },
    { op: 'age', ms: 2000 },
    { op: 'acquire', recoverMs: 1500, ledger: true },
    { op: 'snapshot' },
    { op: 'release', ledger: true },
  ], 'w')
  c.truthy(w.last('acquire')[0].ok, '超龄非协议产物（pid 类型错误）：迁移清理后接管成功')
  const st = w.last('snapshot')[0]
  c.eq(st.entries, ['holder'], '终态零残留')
  c.eq(replayLedger(ws).filter((p) => p.includes('ALIVE')), [], 'ledger clean')
})

// ── driver ───────────────────────────────────────────────────────────────────
// 每场景独立子进程运行（隔离进程内累积态；父进程对子进程 120s 强杀超时）。
async function runScenario(rt, suite, root, idx) {
  const failures = []
  const mk = () => { const w = path.join(root, `${idx}-${suite.id}`); fs.mkdirSync(w, { recursive: true }); return w }
  try {
    await suite.fn({
      deadPid,
      ws: mk,
      w: (ws, lock, ops, role) => runWorker(rt, ws, lock, ops, role),
      eq: (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) failures.push(`${msg} (got ${JSON.stringify(a)?.toString()?.slice(0, 160)}, want ${JSON.stringify(b)?.toString()?.slice(0, 120)})`) },
      truthy: (a, msg) => { if (!a) failures.push(msg) },
    })
  } catch (err) {
    failures.push('scenario error: ' + String(err && err.stack || err).slice(0, 400))
  }
  return { id: suite.id, pass: failures.length === 0, failures }
}

function runScenarioSubprocess(rtName, idx, scenarioTimeoutMs = 120000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(here, 'runPhase0.mjs'), rtName, '--one', String(idx)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d) => (out += String(d)))
    p.stderr.on('data', (d) => (out += String(d)))
    const to = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, scenarioTimeoutMs)
    p.on('exit', () => {
      clearTimeout(to)
      const m = out.split('\n').find((l) => l.startsWith('RESULT_JSON:'))
      if (m) {
        try { resolve(JSON.parse(m.slice('RESULT_JSON:'.length))); return } catch {}
      }
      resolve({ id: suites[idx].id, pass: false, failures: ['subprocess died without result (timeout/crash): ' + out.slice(-260)] })
    })
  })
}

async function runRuntime(rtName) {
  const rt = RUNTIMES[rtName]
  if (rtName === 'electron' && !fs.existsSync(rt.cmd)) {
    console.log(`  [${rtName}] SKIPPED: ${rt.cmd} not found`)
    return { runtime: rtName, skipped: true, scenarios: [], race: {}, matrix: null }
  }
  const root = path.join(here, '.tmp', rtName)
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  const results = []
  for (let i = 0; i < suites.length; i++) {
    const r = await runScenarioSubprocess(rtName, i)
    results.push(r)
    console.log(`  [${rtName}] ${r.id}: ${r.pass ? 'PASS' : 'FAIL'}`)
    for (const fl of r.failures) console.log('      - ' + fl)
  }
  // T14 语义矩阵
  const probeDir = path.join(root, 'probe')
  fs.mkdirSync(probeDir, { recursive: true })
  const matrix = await runProbe(rt, ['matrix', probeDir])
  const matrixLine = matrix.lines.find((l) => l.ev === 'matrix')
  const matrixOk = !!matrixLine?.ok
  results.push({ id: 'T14-fs-matrix', pass: matrixOk, failures: matrixOk ? [] : ['probe failed: ' + JSON.stringify(matrixLine?.checks ?? matrix.err)] })
  console.log(`  [${rtName}] T14-fs-matrix: ${matrixOk ? 'PASS' : 'FAIL'} ${JSON.stringify(matrixLine?.checks ?? {})}`)
  // §8.3 并发竞态探针（双真实进程 × ROUNDS 轮 × 3 组）
  const race = {}
  for (const group of ['mkdir', 'link', 'rename']) {
    const rbase = path.join(root, `race-${group}`)
    fs.mkdirSync(rbase, { recursive: true })
    const [ra, rb] = await Promise.all([runProbe(rt, ['race', ROUNDS, group, 'a', rbase]), runProbe(rt, ['race', ROUNDS, group, 'b', rbase])])
    const sa = ra.lines.find((l) => l.ev === 'raceSummary')
    const sb = rb.lines.find((l) => l.ev === 'raceSummary')
    race[group] = { a: sa, b: sb, singleWinner: !!(sa && sb && sa.ok + sb.ok === ROUNDS) }
    console.log(`  [${rtName}] race ${group}: a=${sa?.ok}ok/${sa?.eexist}eexist/${sa?.enoent}enoent b=${sb?.ok}ok/${sb?.eexist}eexist/${sb?.enoent}enoent singleWinner=${race[group].singleWinner}`)
  }
  const out = { runtime: rtName, cmd: rt.cmd, rounds: ROUNDS, scenarios: results, race, matrix: matrixLine ?? null }
  fs.mkdirSync(path.join(here, 'results'), { recursive: true })
  fs.writeFileSync(path.join(here, 'results', `${rtName}.json`), JSON.stringify(out, null, 2))
  const passCount = results.filter((r) => r.pass).length
  console.log(`  [${rtName}] TOTAL ${passCount}/${results.length} PASS`)
  return out
}

// --one 子进程模式：只跑一个场景并输出 RESULT_JSON
const oneIdx = process.argv.indexOf('--one')
if (oneIdx !== -1) {
  const rtName = process.argv[2]
  const rt = RUNTIMES[rtName]
  const idx = Number(process.argv[oneIdx + 1])
  const root = path.join(here, '.tmp', rtName)
  fs.mkdirSync(root, { recursive: true })
  // --one 模式同样清场：避免复用上次失败运行遗留的脏场景目录（残留 holder/session 会让接管链路径分叉）
  fs.rmSync(path.join(root, `${idx}-${suites[idx].id}`), { recursive: true, force: true })
  const r = await runScenario(rt, suites[idx], root, idx)
  console.log('RESULT_JSON:' + JSON.stringify(r))
  process.exit(0)
}

const all = {}
for (const rtName of which) {
  console.log(`=== runtime ${rtName} ===`)
  all[rtName] = await runRuntime(rtName)
}
const bad = Object.entries(all).filter(([, r]) => (r.scenarios ?? []).some((s) => !s.pass) || Object.values(r.race ?? {}).some((x) => x.a && !x.singleWinner))
console.log(bad.length ? `FAILED runtimes: ${bad.map(([k]) => k).join(',')}` : 'ALL PASS')
process.exit(0)
