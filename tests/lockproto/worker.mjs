// Phase 0 锁原语多进程测试 worker（非 .test. 命名，bun test 不扫描）。
// 用法：<runtime> worker.mjs <wsRoot> <scenarioJSON> <role>
// stdout 每行一个 JSON 结果；剧本步骤 DIE = SIGKILL 自杀（父进程按信号推断状态）。
import * as fs from 'fs'
import * as path from 'path'
import { createLockEngine, fsSupportProbe, isPidAlive } from './.build/pidLockDir.mjs'

const [ws, scenarioJson, role] = process.argv.slice(2)
const scenario = JSON.parse(scenarioJson)
const lockPath = path.join(ws, scenario.lock)
const results = []
let token = null
let ctx = null // steps 模式的 AcquireAttempt
let injs = [] // 注入规格数组：{fn, mode, code, matchPath, seedPid}（支持同时注入多个原语）
let rotN = 0
const say = (obj) => { process.stdout.write(JSON.stringify(obj) + '\n') }

say({ role, ev: 'boot', runtime: { node: process.version, electron: (process.versions).electron ?? null, execPath: process.execPath } })

function buildEngine(opts = {}) {
  const logEvents = []
  const baseIo = {
    mkdirSync: (p, o) => fs.mkdirSync(p, o),
    writeFileSync: (p, d) => fs.writeFileSync(p, d, 'utf-8'),
    readFileSync: (p) => fs.readFileSync(p, 'utf-8'),
    linkSync: (s, d) => fs.linkSync(s, d),
    unlinkSync: (p) => fs.unlinkSync(p),
    renameSync: (s, d) => fs.renameSync(s, d),
    rmdirSync: (p) => fs.rmdirSync(p),
    statSync: (p) => fs.statSync(p),
    rmSync: (p, o) => fs.rmSync(p, o),
    readdirSync: (p) => fs.readdirSync(p),
  }
  let io = baseIo
  if (injs.length) {
    io = {}
    for (const k of Object.keys(baseIo)) {
      io[k] = (...args) => {
        const p = String(args[0] ?? '')
        const spec = injs.find((x) => x.fn === k && (!x.matchPath || p.includes(x.matchPath)))
        if (spec) {
          if (spec.mode === 'rotate') return JSON.stringify({ pid: spec.seedPid, uuid: `rot-${rotN++}`, acquiredAt: new Date().toISOString() })
          if (spec.mode === 'persistent') { const e = new Error('injected'); e.code = spec.code; throw e }
          injs = injs.filter((x) => x !== spec)
          const e = new Error('injected-once'); e.code = spec.code
          throw e
        }
        return baseIo[k](...args)
      }
    }
  }
  const engine = createLockEngine({
    io,
    log: (level, event, fields) => logEvents.push({ level, event, ...fields }),
    ...opts,
  })
  return { engine, logEvents }
}

async function barrier(name, peers) {
  const mine = path.join(ws, `bar.${name}.${role}`)
  fs.writeFileSync(mine, '1')
  for (const p of peers) {
    const f = path.join(ws, `bar.${name}.${p}`)
    const deadline = Date.now() + 30000
    while (!fs.existsSync(f)) {
      if (Date.now() > deadline) throw new Error('barrier timeout: ' + f)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
    }
  }
}

function ledger(ev, uuid) {
  fs.appendFileSync(path.join(ws, 'ledger.jsonl'), JSON.stringify({ pid: process.pid, uuid, ev, lockPath, t: Date.now() }) + '\n')
}

function fabricate(entries) {
  fs.mkdirSync(lockPath, { recursive: true })
  for (const e0 of entries) {
    const e = e0.bytes === 'LEGACY_SELF'
      ? { ...e0, bytes: JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }) }
      : e0.bytes === 'LEGACY_OTHER'
        ? { ...e0, bytes: JSON.stringify({ pid: 999999999, acquiredAt: new Date().toISOString() }) }
        : e0
    const p = path.join(lockPath, e.name)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, e.bytes)
  }
}

function ageAll(ms) {
  const t = new Date(Date.now() - ms)
  try { fs.utimesSync(lockPath, t, t) } catch {}
  for (const e of fs.readdirSync(lockPath)) {
    try { fs.utimesSync(path.join(lockPath, e), t, t) } catch {}
  }
}

async function runOp(op) {
  switch (op.op) {
    case 'acquire': {
      const { engine, logEvents } = cachedEngine({ recoverMs: op.recoverMs, retryBudget: op.budget, aliveLogIntervalMs: op.aliveLogMs })
      const mark = logEvents.length
      const r = engine.acquire(lockPath)
      if (r.ok) { token = r.token; if (op.ledger) ledger('enter', r.uuid) }
      return { ...r, logs: logEvents.slice(mark) }
    }
    case 'release': {
      const { engine, logEvents } = cachedEngine({ recoverMs: op.recoverMs })
      const mark = logEvents.length
      const r = engine.release(token)
      if (r.status === 'released' && op.ledger && token) ledger('exit', token.uuid)
      return { ...r, logs: logEvents.slice(mark) }
    }
    case 'releaseClone': {
      const { engine } = cachedEngine({})
      return engine.release(structuredClone(token))
    }
    case 'forgeRelease': {
      const { engine } = cachedEngine({})
      return engine.release(op.token)
    }
    case 'legacyRelease': {
      const { engine } = cachedEngine({})
      return { result: engine.releaseLegacyForMigration(lockPath) }
    }
    case 'steps': {
      const { engine, logEvents } = buildEngine({ recoverMs: op.recoverMs, aliveLogIntervalMs: op.aliveLogMs, retryBudget: 99 })
      if (!ctx || op.fresh) ctx = engine.beginAcquire(lockPath)
      const out = []
      for (const s of op.list) {
        let r
        switch (s) {
          case 'L1L2': r = engine.tryCreate(ctx); break
          case 'P1': r = engine.p1CreateSession(ctx); break
          case 'P2': r = engine.p2WriteStaged(ctx); break
          case 'P3': r = engine.p3LinkHolder(ctx); break
          case 'GATE': r = engine.gate(ctx); break
          case 'E1': r = engine.e1EvaluateHolder(ctx); break
          case 'E2': r = engine.e2EvaluateDir(ctx); break
          case 'RV': r = engine.recoverVerify(ctx); break
          case 'R1': r = engine.recoverRename(ctx); break
          case 'RV2': r = engine.recoverPostVerify(ctx); break
          case 'RS1': r = engine.restoreLink(ctx); break
          case 'RS2': r = engine.restoreConfirm(ctx); break
          case 'RS3': r = engine.restoreCleanup(ctx); break
          case 'R2': r = engine.recoverCleanup(ctx); break
          case 'H1': r = engine.holderlessCleanup(ctx); break
          case 'R3': case 'H2': r = engine.rmdirLockPath(ctx); break
          case 'MINT':
            token = engine.mintToken(lockPath, ctx.uuid)
            r = 'minted'
            break
          case 'LEDGER_ENTER': ledger('enter', ctx.uuid); r = 'ok'; break
          case 'LEDGER_EXIT': ledger('exit', ctx.uuid); r = 'ok'; break
          case 'DIE':
            say({ ev: 'dying', at: 'DIE' })
            process.kill(process.pid, 'SIGKILL')
            r = 'unreachable'
            break
          default: throw new Error('unknown step ' + s)
        }
        out.push({ s, r })
        say({ ev: 'step', s, r })
      }
      return { steps: out, logs: logEvents, uuid: ctx.uuid }
    }
    case 'fabricate': fabricate(op.entries); return { ok: true }
    case 'replaceHolder': fs.writeFileSync(path.join(lockPath, 'holder'), op.bytes); return { ok: true }
    case 'age': ageAll(op.ms); return { ok: true }
    case 'failIo': injs.push({ fn: op.fn, mode: op.mode, code: op.code, matchPath: op.matchPath, seedPid: op.seedPid }); return { ok: true }
    case 'clearIo': injs = []; return { ok: true }
    case 'barrier': await barrier(op.name, op.peers); return { ok: true }
    case 'waitFile': {
      // 相对路径相对 ws 解析：场景 JSON 传递绝对 Windows 路径会经命令行 argv 反斜杠转义破坏参数边界
      const target = path.isAbsolute(op.path) ? op.path : path.join(ws, op.path)
      const deadline = Date.now() + 30000
      while (!fs.existsSync(target)) {
        if (Date.now() > deadline) throw new Error('waitFile timeout: ' + target)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
      }
      return { ok: true }
    }
    case 'releaseWhenFile': {
      const deadline = Date.now() + 30000
      while (!fs.existsSync(op.path)) {
        if (Date.now() > deadline) throw new Error('releaseWhenFile timeout')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
      }
      const { engine, logEvents } = cachedEngine({ recoverMs: op.recoverMs })
      const r = engine.release(token)
      if (op.ledger && r.status === 'released' && token) ledger('exit', token.uuid)
      return { ...r, logs: logEvents }
    }
    case 'snapshot': {
      let entries = []
      try { entries = fs.readdirSync(lockPath).sort() } catch {}
      let holder = null
      try { holder = fs.readFileSync(path.join(lockPath, 'holder'), 'utf-8') } catch {}
      return { entries, holder }
    }
    case 'sleep': Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, op.ms); return { ok: true }
    case 'pid': return { pid: process.pid }
    case 'exit': process.exit(op.code ?? 0)
    default: throw new Error('unknown op ' + op.op)
  }
}

// 引擎缓存：同 opts + 同注入态复用同一实例（holder-alive 限频的 Map 状态必须跨 op 存续）。
// 注意：failIo 注入后 opts+inj 的 key 变化 → 自动换新引擎（包装新注入）；clearIo 同理。
const engineCache = new Map()
function cachedEngine(opts = {}) {
  const key = JSON.stringify([opts, injs])
  if (!engineCache.has(key)) engineCache.set(key, buildEngine(opts))
  return engineCache.get(key)
}

try {
  for (const op of scenario.ops) {
    const r = await runOp(op)
    results.push({ op: op.op, r })
    say({ role, ev: 'op', op: op.op, r: JSON.parse(JSON.stringify(r ?? null)) })
  }
  say({ role, ev: 'done' })
  process.exit(0)
} catch (err) {
  say({ role, ev: 'error', message: String(err && err.message || err) })
  process.exit(3)
}

